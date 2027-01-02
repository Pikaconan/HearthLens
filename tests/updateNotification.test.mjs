import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import {
  autoUpdateProgressLabel,
  canApplyAutoUpdate,
  canStartAutoUpdate,
  computeUpdatePercent,
  createUpdateCheckScheduler,
  formatUpdatePublishedAt,
  formatUpdateSize,
  friendlyUpdateError,
  isUpdateVersionIgnored,
  mergeAppUpdateProgress,
  normalizeAppUpdateProgress,
  shouldAutoCheckUpdates,
  shouldShowUpdateBanner,
  shouldShowUpdateDot,
} from "../src/lib/update.ts";

const update = {
  hasUpdate: true,
  latestVersion: "0.9.2",
};

function makeInfo(overrides = {}) {
  return {
    currentVersion: "0.9.1",
    latestVersion: "0.9.2",
    latestTag: "v0.9.2",
    hasUpdate: true,
    publishedAt: null,
    notes: null,
    downloadUrl: "https://data.hearthlens.cn/dl/v0.9.2",
    downloadFilename: "HearthLens-v0.9.2.exe",
    downloadSize: 1234,
    releaseUrl: "https://github.com/Pikaconan/HearthLens/releases/tag/v0.9.2",
    platform: "windows",
    checkedAt: 1,
    ...overrides,
  };
}

function createFakeTimers() {
  let nextId = 1;
  const active = new Map();
  const recorded = [];
  return {
    setTimer(callback, ms) {
      const id = nextId++;
      const entry = { id, callback, ms };
      active.set(id, entry);
      recorded.push(entry);
      return id;
    },
    clearTimer(id) {
      active.delete(id);
    },
    runActive() {
      const entries = [...active.values()];
      active.clear();
      for (const entry of entries) entry.callback();
    },
    runAllRecorded() {
      const entries = [...recorded];
      recorded.length = 0;
      for (const entry of entries) entry.callback();
    },
    pendingCount() {
      return active.size;
    },
    delays() {
      return [...active.values()].map((entry) => entry.ms);
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("update ignore matching is exact and handles empty values", () => {
  assert.equal(isUpdateVersionIgnored("0.9.2", "0.9.2"), true);
  assert.equal(isUpdateVersionIgnored("0.9.2", " 0.9.2 "), true);
  assert.equal(isUpdateVersionIgnored("0.9.2", "0.9.1"), false);
  assert.equal(isUpdateVersionIgnored("0.9.2", "v0.9.2"), false);
  assert.equal(isUpdateVersionIgnored("0.9.2", null), false);
  assert.equal(isUpdateVersionIgnored("0.9.2", ""), false);
  assert.equal(isUpdateVersionIgnored("", ""), false);
});

test("top banner and sidebar dot respect ignored versions and onboarding", () => {
  assert.equal(shouldShowUpdateBanner(update, null, false), true);
  assert.equal(shouldShowUpdateBanner(update, "0.9.2", false), false);
  assert.equal(shouldShowUpdateBanner(update, null, true), false);
  assert.equal(shouldShowUpdateBanner({ hasUpdate: false, latestVersion: "0.9.2" }, null, false), false);
  assert.equal(shouldShowUpdateBanner(null, null, false), false);

  assert.equal(shouldShowUpdateDot(update, null), true);
  assert.equal(shouldShowUpdateDot(update, "0.9.2"), false);
  assert.equal(shouldShowUpdateDot({ hasUpdate: false, latestVersion: "0.9.2" }, null), false);
  assert.equal(shouldShowUpdateDot(undefined, null), false);
});

test("startup auto-check gate only runs once when enabled", () => {
  assert.equal(shouldAutoCheckUpdates({ autoCheckUpdates: true }, false), true);
  assert.equal(shouldAutoCheckUpdates({}, false), true);
  assert.equal(shouldAutoCheckUpdates({ autoCheckUpdates: false }, false), false);
  assert.equal(shouldAutoCheckUpdates({ autoCheckUpdates: true }, true), false);
  assert.equal(shouldAutoCheckUpdates(null, false), false);
});

test("update formatting and sanitized errors stay user friendly", () => {
  assert.equal(formatUpdateSize(null), "");
  assert.equal(formatUpdateSize(512), "512 B");
  assert.equal(formatUpdateSize(1536), "1.5 KB");
  assert.equal(formatUpdateSize(12 * 1024 * 1024), "12.0 MB");
  assert.equal(formatUpdateSize(2 * 1024 * 1024 * 1024), "2.00 GB");
  assert.equal(formatUpdatePublishedAt(""), "");
  assert.equal(formatUpdatePublishedAt("not-a-date"), "not-a-date");
  assert.match(formatUpdatePublishedAt("2027-01-02T08:00:00Z"), /2027/);

  assert.equal(
    friendlyUpdateError("连接更新服务超时，请稍后重试"),
    "连接更新服务超时，请稍后重试"
  );
  assert.equal(
    friendlyUpdateError("failed to fetch https://data.hearthlens.cn/v1/release.json"),
    "检查更新失败，请稍后重试"
  );
  assert.equal(
    friendlyUpdateError(new Error("data.hearthlens.cn refused connection")),
    "检查更新失败，请稍后重试"
  );
  assert.equal(friendlyUpdateError(""), "检查更新失败，请稍后重试");
});

test("startup scheduler waits 3000ms and auto-check disable cancels pending timer and double-checks", async () => {
  const timers = createFakeTimers();
  let calls = 0;
  const results = [];
  const scheduler = createUpdateCheckScheduler({
    check: async () => {
      calls += 1;
      return makeInfo();
    },
    onResult: (info) => results.push(info),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  scheduler.scheduleStartup(true);
  assert.equal(timers.pendingCount(), 1);
  assert.deepEqual(timers.delays(), [3000]);
  // Disabling auto-check during the countdown cancels the pending timer.
  scheduler.setAutoCheckEnabled(false);
  assert.equal(timers.pendingCount(), 0);
  // Even a stale retained callback must not send a request after disabling.
  timers.runAllRecorded();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls, 0);
  assert.equal(results.length, 0);

  // Startup consumed when initially disabled; enabling later never reschedules.
  const timers2 = createFakeTimers();
  let calls2 = 0;
  const scheduler2 = createUpdateCheckScheduler({
    check: async () => {
      calls2 += 1;
      return makeInfo();
    },
    setTimer: timers2.setTimer,
    clearTimer: timers2.clearTimer,
  });
  scheduler2.scheduleStartup(false);
  scheduler2.setAutoCheckEnabled(true);
  assert.equal(timers2.pendingCount(), 0);
  timers2.runAllRecorded();
  await Promise.resolve();
  assert.equal(calls2, 0);

  // Normal timer fire after 3000ms sends exactly one request.
  const timers3 = createFakeTimers();
  let calls3 = 0;
  const results3 = [];
  const scheduler3 = createUpdateCheckScheduler({
    check: async () => {
      calls3 += 1;
      return makeInfo({ latestVersion: "0.9.3", latestTag: "v0.9.3" });
    },
    onResult: (info) => results3.push(info),
    setTimer: timers3.setTimer,
    clearTimer: timers3.clearTimer,
  });
  scheduler3.scheduleStartup(true);
  timers3.runActive();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls3, 1);
  assert.equal(results3.length, 1);
  assert.equal(results3[0].latestVersion, "0.9.3");
});

test("early manual check cancels the pending startup timer and stale callbacks cannot overwrite", async () => {
  const timers = createFakeTimers();
  let calls = 0;
  const manual = deferred();
  const applied = [];
  const scheduler = createUpdateCheckScheduler({
    check: () => {
      calls += 1;
      return manual.promise;
    },
    onResult: (info) => applied.push(info),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  scheduler.scheduleStartup(true);
  assert.equal(timers.pendingCount(), 1);
  const pending = scheduler.checkManually();
  assert.equal(timers.pendingCount(), 0, "manual check must clear pending timer immediately");
  assert.equal(scheduler.isStartupConsumed(), true);
  // Stale startup callback firing later must not launch another request.
  timers.runAllRecorded();
  assert.equal(calls, 1);

  manual.resolve(makeInfo({ latestVersion: "0.9.3", latestTag: "v0.9.3" }));
  const result = await pending;
  assert.equal(result.latestVersion, "0.9.3");
  assert.equal(applied.length, 1);
  assert.equal(applied[0].latestVersion, "0.9.3");
  await Promise.resolve();
  timers.runAllRecorded();
  assert.equal(calls, 1);
  assert.equal(applied.length, 1, "no stale response may overwrite the newer result");
});

test("manual check during in-flight startup request shares one promise and surfaces errors", async () => {
  const timers = createFakeTimers();
  let calls = 0;
  const request = deferred();
  const applied = [];
  const scheduler = createUpdateCheckScheduler({
    check: () => {
      calls += 1;
      return request.promise;
    },
    onResult: (info) => applied.push(info),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  scheduler.scheduleStartup(true);
  timers.runActive(); // startup request now in flight
  assert.equal(calls, 1);

  const manual1 = scheduler.checkManually();
  const manual2 = scheduler.checkManually();
  assert.strictEqual(manual1, manual2, "concurrent manual calls share the in-flight promise");
  assert.equal(calls, 1, "manual check while startup is in flight must not send a second request");

  request.reject(new Error("连接更新服务超时，请稍后重试"));
  await assert.rejects(manual1, /连接更新服务超时/);
  assert.equal(friendlyUpdateError(new Error("连接更新服务超时，请稍后重试")), "连接更新服务超时，请稍后重试");
  assert.equal(applied.length, 0, "startup failure must not apply a result or clear manual state");
  assert.equal(calls, 1);
});

test("manual check during in-flight startup request shares a successful result once", async () => {
  const timers = createFakeTimers();
  let calls = 0;
  const request = deferred();
  const applied = [];
  const scheduler = createUpdateCheckScheduler({
    check: () => {
      calls += 1;
      return request.promise;
    },
    onResult: (info) => applied.push(info),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  scheduler.scheduleStartup(true);
  timers.runActive();
  const manual = scheduler.checkManually();
  assert.equal(calls, 1);
  request.resolve(makeInfo({ latestVersion: "0.9.4", latestTag: "v0.9.4" }));
  const result = await manual;
  assert.equal(result.latestVersion, "0.9.4");
  assert.equal(applied.length, 1);
  assert.equal(applied[0].latestVersion, "0.9.4");
  await Promise.resolve();
  assert.equal(calls, 1);
});

test("App wires one-shot silent startup check, banner, sidebar dot, ignore and shared About state", () => {
  const app = readFileSync("src/App.tsx", "utf8");
  const updateLib = readFileSync("src/lib/update.ts", "utf8");
  // Scheduler lives in the shared lib and is actually used by App.
  assert.match(updateLib, /delayMs = options\.delayMs \?\? 3000/);
  assert.match(updateLib, /if \(inFlight\) return inFlight/);
  assert.match(updateLib, /if \(!autoCheckEnabled\) return/);
  assert.match(updateLib, /requestSeq === latestStartedSeq/);
  assert.match(app, /createUpdateCheckScheduler\(\{[\s\S]{0,160}check: \(\) => api\.checkAppUpdate\(\)/);
  assert.match(app, /updateSchedulerRef\.current\?\.scheduleStartup\(autoCheckUpdatesEnabled\)/);
  assert.match(app, /updateSchedulerRef\.current\?\.setAutoCheckEnabled\(autoCheckUpdatesEnabled\)/);
  assert.match(app, /updateSchedulerRef\.current\?\.checkManually\(\)/);
  assert.match(app, /updateSchedulerRef\.current\?\.dispose\(\)/);
  // Manual checks guard against duplicate UI clicks and surface sanitized errors.
  assert.match(app, /updateCheckInFlight/);
  assert.match(app, /setCheckingUpdate\(true\)/);
  assert.match(app, /friendlyUpdateError\(err\)/);
  // Banner action failures are shown inline and dismissible.
  assert.match(app, /updateActionError/);
  assert.match(app, /无法打开系统浏览器，请稍后重试。/);
  assert.match(app, /暂时无法保存忽略状态，请稍后重试。/);
  assert.match(app, /onClick=\{\(\) => setUpdateActionError\(null\)\}/);
  // Compact banner controls.
  assert.match(app, /发现新版本 v\{updateInfo\.latestVersion\}/);
  assert.match(app, /查看更新/);
  assert.match(app, /高速下载/);
  assert.match(app, /忽略此版本/);
  assert.match(app, /ignoredUpdateVersion:\s*updateInfo\.latestVersion/);
  // Sidebar dot is gated by non-ignored update.
  assert.match(app, /item\.id === "about" && showUpdateDot/);
  assert.match(app, /bg-rose-500/);
  // Shared update state passed into AboutPage and modal rendered in main window.
  assert.match(app, /<AboutPage[\s\S]{0,260}updateInfo=\{updateInfo\}[\s\S]{0,260}checkingUpdate=\{checkingUpdate\}[\s\S]{0,260}onCheckUpdate=\{checkUpdateManually\}/);
  assert.match(app, /<UpdateModal[\s\S]{0,200}info=\{updateInfo\}/);
});

test("About update controls use scheme 1 merged single-control states on the title row", () => {
  const about = readFileSync("src/components/AboutPage.tsx", "utf8");
  // Version pill and every state control share the same strict h-6 leading-none capsule geometry.
  assert.match(
    about,
    /className="apple-subtle inline-flex h-6 items-center rounded-full px-2\.5 font-mono text-\[11px\] font-medium leading-none text-\[var\(--text-secondary\)\]"/
  );
  assert.ok((about.match(/inline-flex h-6 items-center/g) ?? []).length >= 4);
  assert.ok((about.match(/rounded-full px-2\.5 text-\[11px\]/g) ?? []).length >= 4);
  assert.ok((about.match(/leading-none/g) ?? []).length >= 5);
  // Status control sits directly next to the version pill (never pushed to far right via ml-auto).
  assert.match(about, /<span className="inline-flex flex-wrap items-center gap-1">/);
  assert.equal(about.includes("ml-auto inline-flex flex-wrap items-center gap-1"), false);

  // 1. Checking state: disabled soft capsule with spinning h-3 w-3 icon and ellipsis text.
  assert.match(about, /disabled[\s\S]{0,360}RefreshCw className="h-3 w-3 animate-spin"[\s\S]{0,120}检查中…/);
  assert.equal(about.includes("检查中..."), false);

  // 2. Unchecked state: light icon+text button wired to onCheckUpdate.
  assert.match(
    about,
    /onClick=\{\(\) => void onCheckUpdate\(\)\}\s*className="inline-flex h-6 items-center gap-1 rounded-full px-2\.5 text-\[11px\] leading-none text-\[var\(--text-secondary\)\] transition-colors hover:bg-\[var\(--bg-hover\)\] hover:text-\[var\(--text-primary\)\]"[\s\S]{0,140}RefreshCw className="h-3 w-3"[\s\S]{0,40}检查更新/
  );

  // 3. Latest state is itself a re-check button, with inner role=status and faint refresh hint.
  assert.match(about, /title=\{`当前已是最新版 v\$\{updateInfo\.currentVersion \|\| updateInfo\.latestVersion\}，点击重新检查`\}/);
  assert.match(about, /aria-label="已是最新版，点击重新检查更新"/);
  assert.match(about, /text-emerald-700\/80[\s\S]{0,120}dark:text-emerald-400\/85/);
  assert.match(about, /<Check className="h-3 w-3 shrink-0" \/>\s*<span role="status">已是最新版<\/span>/);
  assert.match(about, /RefreshCw className="h-2\.5 w-2\.5 opacity-55 group-hover:opacity-100"/);
  assert.match(about, /group inline-flex h-6 items-center gap-1 rounded-full/);

  // 4. Discover state: merged highlight capsule with ignored variant plus light icon-only re-check.
  assert.match(about, /onClick=\{onOpenUpdateModal\}[\s\S]{0,520}发现新版本 v\{updateInfo\.latestVersion\}/);
  assert.match(about, /新版本 v\{updateInfo\.latestVersion\}（已忽略）/);
  assert.match(about, /title="重新检查更新"\s*aria-label="重新检查更新"/);
  assert.match(about, /inline-flex h-6 w-6 items-center justify-center rounded-full[\s\S]{0,320}<RefreshCw className="h-3 w-3" \/>/);

  // 5. Error state is itself the retry button, with tooltip detail and light version entry.
  assert.match(about, /onClick=\{\(\) => void onCheckUpdate\(\)\}\s*title=\{updateError\}/);
  assert.match(about, /RefreshCw className="h-3 w-3 shrink-0" \/>\s*<span role="alert">检查失败，点此重试<\/span>/);
  assert.match(about, /updateInfo\?\.hasUpdate && \([\s\S]{0,420}onClick=\{onOpenUpdateModal\}[\s\S]{0,320}>\s*v\{updateInfo\.latestVersion\}\s*<\/button>/);

  // No legacy standalone white-button + parallel status stack, no download helper, no inner HTML.
  assert.equal(about.includes("handleOpenDownload"), false);
  assert.equal(about.includes("已忽略此版本（仍可查看与下载）"), false);
  assert.equal(about.includes("上次检查结果："), false);
  assert.equal(about.includes("检查更新失败：{updateError}"), false);
  assert.equal(about.includes("高速下载"), false);
  assert.equal(about.includes("apple-btn-primary inline-flex items-center rounded-full"), false);
  assert.equal(about.includes("apple-btn-secondary inline-flex items-center gap-1.5 rounded-full"), false);
  assert.doesNotMatch(about, /dangerouslySetInnerHTML/);
});

test("UpdateModal renders plain-text notes, browser actions, ignore state and macOS hint", () => {
  const modal = readFileSync("src/components/UpdateModal.tsx", "utf8");
  assert.equal(modal.includes("dangerouslySetInnerHTML"), false);
  assert.match(modal, /发现新版本 v\{info\.latestVersion\}/);
  assert.match(modal, /v\{info\.currentVersion\}/);
  assert.match(modal, /高速下载（浏览器）/);
  assert.match(modal, /前往 GitHub Releases/);
  assert.match(modal, /忽略此版本/);
  assert.match(modal, /已忽略此版本/);
  assert.match(modal, /本次更新未附带精简说明，可前往 GitHub Releases 查看完整更新日志/);
  assert.match(modal, /xattr -cr \/Applications\/HearthLens\.app/);
  assert.match(modal, /info\.platform === "macos"/);
  assert.match(modal, /api\.openExternalUrl/);
  assert.match(modal, /role="alert"/);
  assert.match(modal, /info\.autoUpdateFilename/);
  assert.match(modal, /info\.autoUpdateSize/);
  assert.match(modal, /formatUpdateSize\(packageSize\)/);
});

test("Settings exposes automatic update check switch and Tauri registers check_app_update", () => {
  const settings = readFileSync("src/components/SettingsPage.tsx", "utf8");
  assert.match(settings, /启动时自动检查更新/);
  assert.match(settings, /启动后静默检查一次新版本；发现新版本时仅提醒，点击「立即更新」后才会在验签通过时下载并替换重启/);
  assert.equal(
    settings.includes("仅提醒并通过系统浏览器打开下载链接，不会自动下载或替换程序"),
    false
  );
  assert.match(settings, /autoCheckUpdates/);
  const tauri = readFileSync("src/lib/tauri.ts", "utf8");
  assert.match(tauri, /checkAppUpdate: \(\) => invoke<UpdateCheckResult>\("check_app_update"\)/);
  const lib = readFileSync("src-tauri/src/lib.rs", "utf8");
  assert.match(lib, /updater::check_app_update/);
  assert.match(lib, /pub mod updater;/);
});

test("update UI never touches overlay sources", () => {
  for (const name of readdirSync("src/overlay")) {
    const file = `src/overlay/${name}`;
    const src = readFileSync(file, "utf8");
    assert.equal(src.includes("UpdateModal"), false, `${file} must not reference UpdateModal`);
    assert.equal(src.includes("checkAppUpdate"), false, `${file} must not call update checks`);
  }
});

test("frontend auto-update state machine normalizes progress and gates actions", () => {
  assert.equal(computeUpdatePercent(50, 100), 50);
  assert.equal(computeUpdatePercent(200, 100), 100);
  assert.equal(computeUpdatePercent(10, 0), 0);

  const normalized = normalizeAppUpdateProgress({
    phase: "downloading",
    downloadedBytes: 123,
    totalBytes: 456,
    percent: 150,
    version: "0.9.2",
    error: "",
  });
  assert.equal(normalized.phase, "downloading");
  assert.equal(normalized.downloadedBytes, 123);
  assert.equal(normalized.totalBytes, 456);
  assert.equal(normalized.percent, 100);
  assert.equal(normalized.version, "0.9.2");
  assert.equal(normalized.error, null);
  assert.equal(normalized.seq, 0);
  assert.equal(normalized.transactionId, 0);

  const sequenced = normalizeAppUpdateProgress({
    phase: "cancelled",
    downloadedBytes: 10,
    totalBytes: 100,
    percent: 10,
    seq: 5,
    transactionId: 2,
  });
  assert.equal(sequenced.seq, 5);
  assert.equal(sequenced.transactionId, 2);

  const fallback = normalizeAppUpdateProgress(null);
  assert.equal(fallback.phase, "idle");
  assert.equal(fallback.percent, 0);
  assert.equal(fallback.downloadedBytes, 0);
  assert.equal(fallback.seq, 0);

  // Late/out-of-order downloading snapshot (seq=4) must never roll back cancelled (seq=5).
  const merged = mergeAppUpdateProgress(sequenced, {
    phase: "downloading",
    downloadedBytes: 80,
    totalBytes: 100,
    percent: 80,
    seq: 4,
    transactionId: 2,
  });
  assert.equal(merged.phase, "cancelled");
  assert.equal(merged.seq, 5);
  assert.equal(merged.downloadedBytes, 10);
  // Same/newer seq is accepted.
  const advanced = mergeAppUpdateProgress(sequenced, {
    phase: "downloading",
    downloadedBytes: 80,
    totalBytes: 100,
    percent: 80,
    seq: 6,
    transactionId: 3,
  });
  assert.equal(advanced.phase, "downloading");
  assert.equal(advanced.seq, 6);
  assert.equal(advanced.transactionId, 3);

  assert.equal(canStartAutoUpdate({ phase: "idle" }), true);
  assert.equal(canStartAutoUpdate({ phase: "cancelled" }), true);
  assert.equal(canStartAutoUpdate({ phase: "error" }), true);
  assert.equal(canStartAutoUpdate({ phase: "downloading" }), false);
  assert.equal(canStartAutoUpdate({ phase: "verifying" }), false);
  assert.equal(canStartAutoUpdate({ phase: "applying" }), false);

  assert.equal(canApplyAutoUpdate({ phase: "ready" }, false, false), true);
  assert.equal(canApplyAutoUpdate({ phase: "ready" }, true, false), false);
  assert.equal(canApplyAutoUpdate({ phase: "ready" }, false, true), false);
  assert.equal(canApplyAutoUpdate({ phase: "downloading" }, false, false), false);

  assert.equal(autoUpdateProgressLabel({ phase: "downloading", percent: 42.6 }), "43%");
  assert.equal(autoUpdateProgressLabel({ phase: "verifying", percent: 100 }), "正在校验数字签名…");
  assert.equal(autoUpdateProgressLabel({ phase: "ready", percent: 100 }), "已就绪");
  assert.equal(autoUpdateProgressLabel({ phase: "applying", percent: 100 }), "正在准备重启…");
  assert.equal(autoUpdateProgressLabel({ phase: "idle", percent: 0 }), "");
});

test("App and UpdateModal wire in-app auto-update progress, actions and busy protection", () => {
  const app = readFileSync("src/App.tsx", "utf8");
  assert.match(app, /api\s*\.getAppUpdateState\(\)/);
  assert.match(app, /events\s*\n?\s*\.onAppUpdateProgress/);
  assert.match(app, /mergeAppUpdateProgress/);
  // Mount effect must subscribe before fetching the initial authoritative state.
  const effectStart = app.lastIndexOf("useEffect(() => {", app.indexOf("onAppUpdateProgress"));
  const effectEnd = app.indexOf("}, []);", effectStart);
  const mountEffect = app.slice(effectStart, effectEnd);
  const subscribeIdx = mountEffect.indexOf("onAppUpdateProgress");
  const stateIdx = mountEffect.indexOf("getAppUpdateState");
  assert.ok(
    subscribeIdx >= 0 && stateIdx > subscribeIdx,
    "mount effect must subscribe before getAppUpdateState"
  );
  assert.match(app, /api\.startAppUpdateDownload\(\)/);
  assert.match(app, /api\.cancelAppUpdateDownload\(\)/);
  assert.match(app, /api\.applyAppUpdateAndRestart\(\)/);
  assert.match(app, /<UpdateModal[\s\S]{0,520}progress=\{updateProgress\}/);
  assert.match(app, /isInGame=\{Boolean\(gameState\?\.inGame\)\}/);
  assert.match(app, /isRecording=\{Boolean\(recorderStatus\?\.recording\)\}/);
  assert.match(app, /onStartAutoUpdate=\{startAutoUpdate\}/);
  assert.match(app, /onCancelAutoUpdate=\{cancelAutoUpdate\}/);
  assert.match(app, /onApplyUpdateAndRestart=\{applyUpdateAndRestart\}/);

  const modal = readFileSync("src/components/UpdateModal.tsx", "utf8");
  assert.match(modal, /const canAutoUpdate = info\.canAutoUpdate === true/);
  assert.match(modal, /phase === "downloading"/);
  assert.match(modal, /style=\{\{ width: `\$\{percent\}%` \}\}/);
  assert.match(modal, /formatBytes\(progress\.downloadedBytes\)/);
  assert.match(modal, /onCancelAutoUpdate/);
  assert.match(modal, /正在校验数字签名…/);
  assert.match(modal, /phase === "ready"/);
  assert.match(modal, /重启并完成更新/);
  assert.match(modal, /当前正在对局或录屏，本局结束后可一键重启更新/);
  assert.match(modal, /const isBusy = isInGame \|\| isRecording/);
  assert.match(modal, /\{isBusy && \(/);
  assert.match(modal, /更新重启后如辅助功能权限失效，在「系统设置 → 隐私与安全性」重新勾选一次即可/);
  assert.match(modal, /phase === "applying"/);
  assert.match(modal, /正在准备重启并完成更新…/);
  assert.match(modal, /立即更新/);
  assert.match(modal, /浏览器下载/);
  assert.match(modal, /info\.autoUpdateUnavailableReason/);
  assert.match(modal, /disabled=\{!applyAllowed \|\| autoAction !== null\}/);
  assert.match(modal, /const active = \["downloading", "verifying", "ready", "applying"\]\.includes\(phase\)/);
  assert.match(modal, /active \|\| canAutoUpdate \? \(/);
  assert.match(modal, /更新版本 v\{progress.version\}/);
  assert.match(modal, /const readyVersion = progress\.version \|\| info\.latestVersion/);
  assert.match(modal, /const readyMatchesLatest = readyVersion === info\.latestVersion/);
  assert.match(modal, /已就绪的是 v\{readyVersion\}，当前最新版本为 v\{info\.latestVersion\}/);
  assert.match(modal, /下载最新 v\{info\.latestVersion\}/);
  assert.match(modal, /重启并安装 v\$\{readyVersion\}/);
  const tauri = readFileSync("src/lib/tauri.ts", "utf8");
  for (const cmd of [
    "start_app_update_download",
    "cancel_app_update_download",
    "get_app_update_state",
    "apply_app_update_and_restart",
  ]) {
    assert.ok(tauri.includes(`"${cmd}"`), `missing tauri command ${cmd}`);
  }
  assert.match(tauri, /onAppUpdateProgress[\s\S]{0,120}app-update-progress/);
});

test("modal keeps A controls when recheck B has no automatic update", async () => {
  const ts = await import("typescript");
  const React = await import("react");
  const {renderToStaticMarkup} = await import("react-dom/server");
  const {createRequire} = await import("node:module");
  const require = createRequire(import.meta.url);
  const source = readFileSync("src/components/UpdateModal.tsx", "utf8");
  const {outputText} = ts.transpileModule(source, {compilerOptions: {
    module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022,
  }});
  const dependencies = {
    "lucide-react": new Proxy({}, {get: () => () => null}),
    "../lib/tauri": {api: {}},
    "../lib/update": await import("../src/lib/update.ts"),
    "./ReplayVideoModal": {formatBytes: String},
  };
  const exports = {};
  new Function("require", "exports", outputText)(id => dependencies[id] ?? require(id), exports);
  for (const [phase, label] of [["downloading", "取消"], ["ready", "重启并安装"], ["verifying", "正在校验"], ["applying", "正在准备"]]) {
    const html = renderToStaticMarkup(React.createElement(exports.UpdateModal, {
      info: {currentVersion:"0.9.1", latestVersion:"0.9.3", canAutoUpdate:false},
      progress: {phase, version:"0.9.2", downloadedBytes:1, totalBytes:2, percent:50},
    }));
    assert.ok(html.includes("v0.9.2") && html.includes(label), phase);
    assert.ok(!html.includes("立即更新"));
  }
});
