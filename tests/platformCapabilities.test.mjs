import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  DEFAULT_PLATFORM_CAPABILITIES,
  hotkeyAltLabel,
  macosFallback,
  normalizePlatformCapabilities,
  onboardingStepCount,
  resolveMainTab,
  showsRecordingUi,
  visibleNavTabs,
} from "../src/lib/platform.ts";
import { normalizeHotkey } from "../src/lib/hotkey.ts";

test("Windows default capabilities keep every desktop feature enabled", () => {
  const caps = normalizePlatformCapabilities(null);
  assert.deepEqual(caps, DEFAULT_PLATFORM_CAPABILITIES);
  assert.equal(caps.os, "windows");
  assert.equal(caps.supportsRecording, true);
  assert.equal(caps.supportsFpsMonitor, true);
  assert.equal(caps.supportsStreamRankAutoCapture, true);
  assert.equal(caps.supportsBnetAccountSwitch, true);
  assert.equal(caps.macosAccessibilityGranted, true);
  assert.equal(caps.macosScreenRecordingGranted, true);
  assert.equal(onboardingStepCount(caps), 2);
  assert.equal(hotkeyAltLabel(caps), "Alt");
  assert.equal(showsRecordingUi(caps), true);
  assert.equal(resolveMainTab("accounts", caps), "accounts");
  assert.equal(visibleNavTabs([{ id: "accounts", label: "战网账号" }], caps).length, 1);
});

test("macOS capability profile hides Windows-only features and skips recording onboarding", () => {
  const caps = normalizePlatformCapabilities({
    os: "macos",
    supportsRecording: false,
    supportsFpsMonitor: false,
    supportsStreamRankAutoCapture: false,
    supportsBnetAccountSwitch: false,
    macosAccessibilityGranted: true,
    macosScreenRecordingGranted: false,
  });
  assert.equal(caps.os, "macos");
  assert.equal(caps.supportsRecording, false);
  assert.equal(caps.supportsFpsMonitor, false);
  assert.equal(caps.supportsStreamRankAutoCapture, false);
  assert.equal(caps.supportsBnetAccountSwitch, false);
  assert.equal(caps.macosAccessibilityGranted, true);
  assert.equal(caps.macosScreenRecordingGranted, false);

  assert.equal(onboardingStepCount(caps), 1, "macOS skips the recording onboarding step");
  assert.equal(showsRecordingUi(caps), false);
  assert.equal(hotkeyAltLabel(caps), "Alt / Option");
  assert.equal(resolveMainTab("accounts", caps), "decks", "accounts route falls back safely");
  assert.equal(resolveMainTab("decks", caps), "decks");
  const tabs = visibleNavTabs(
    [
      { id: "decks", label: "卡组库" },
      { id: "accounts", label: "战网账号" },
      { id: "settings", label: "系统设置" },
    ],
    caps
  );
  assert.deepEqual(
    tabs.map((t) => t.id),
    ["decks", "settings"],
    "macOS sidebar hides 战网账号"
  );
});

test("partial capability payloads fall back safely by OS", () => {
  // Missing fields on a macos payload must not re-enable Windows-only features.
  const partialMac = normalizePlatformCapabilities({ os: "macos" });
  assert.deepEqual(partialMac, macosFallback());
  assert.equal(partialMac.supportsRecording, false);
  assert.equal(partialMac.supportsBnetAccountSwitch, false);
  // Unknown OS values fall back to the Windows-compatible defaults.
  const unknown = normalizePlatformCapabilities({ os: "plan9" });
  assert.equal(unknown.os, "windows");
  assert.equal(unknown.supportsRecording, true);
  // Explicit booleans are preserved.
  const custom = normalizePlatformCapabilities({
    os: "windows",
    supportsBnetAccountSwitch: false,
    macosAccessibilityGranted: false,
  });
  assert.equal(custom.supportsBnetAccountSwitch, false);
  assert.equal(custom.macosAccessibilityGranted, false);
});

test("frontend hotkey parser accepts macOS Option/Opt aliases and normalizes to Alt", () => {
  assert.equal(normalizeHotkey("Option+Shift+H").value, "Alt+Shift+H");
  assert.equal(normalizeHotkey("opt+ctrl+F5").value, "Ctrl+Alt+F5");
  assert.equal(normalizeHotkey("Alt+Opt+H").value, null);
});

test("frontend and backend wire platform capability commands and macOS pruning", () => {
  const tauri = readFileSync("src/lib/tauri.ts", "utf8");
  assert.match(tauri, /invoke<PlatformCapabilities>\("get_platform_capabilities"\)/);
  assert.match(tauri, /normalizePlatformCapabilities/);
  assert.match(tauri, /\.catch\(\(\) => normalizePlatformCapabilities\(null\)\)/);
  assert.match(tauri, /invoke<void>\("open_macos_privacy_settings", \{ pane \}\)/);

  const lib = readFileSync("src-tauri/src/lib.rs", "utf8");
  assert.match(lib, /commands::platform::get_platform_capabilities/);
  assert.match(lib, /commands::platform::open_macos_privacy_settings/);
  assert.match(lib, /configure_overlay_window\(&overlay\)/);

  const platform = readFileSync("src-tauri/src/platform.rs", "utf8");
  assert.match(platform, /Privacy_Accessibility/);
  assert.match(platform, /Privacy_ScreenCapture/);
  assert.match(platform, /"accessibility"/);
  assert.match(platform, /"screen_recording"/);
  const overlayWin32 = readFileSync("src-tauri/src/overlay_win32.rs", "utf8");
  assert.match(overlayWin32, /AXIsProcessTrusted\(\)/);
  assert.match(overlayWin32, /CGPreflightScreenCaptureAccess\(\)/);
  assert.match(overlayWin32, /CGWindowListCopyWindowInfo/);
  assert.match(overlayWin32, /map_global_point_to_overlay_logical/);
  assert.match(overlayWin32, /configure_overlay_window/);
  assert.match(overlayWin32, /select_macos_hearthstone_window/);
  assert.match(overlayWin32, /proc_listallpids/);
  assert.match(overlayWin32, /objc_autoreleasePoolPush/);
  assert.match(overlayWin32, /ensure_mouse_wheel_observer_running/);
  const hotkey = readFileSync("src-tauri/src/hotkey.rs", "utf8");
  assert.match(hotkey, /fn InstallEventHandler\(/);
  assert.doesNotMatch(hotkey, /fn InstallApplicationEventHandler\(/);
  assert.match(hotkey, /run_on_main_thread_sync/);
  assert.match(hotkey, /pthread_main_np/);
  assert.match(hotkey, /EVENT_HOT_KEY_EXCLUSIVE/);
  const platformRs = readFileSync("src-tauri/src/platform.rs", "utf8");
  assert.match(platformRs, /ensure_mouse_wheel_observer_running\(\)/);
  const recordings = readFileSync("src-tauri/src/commands/recordings.rs", "utf8");
  assert.match(recordings, /args\(\["-R", "--"\]\)/);
  const hearthpilot = readFileSync("src-tauri/src/hearthpilot.rs", "utf8");
  assert.match(hearthpilot, /item 1 of argv/);
  assert.match(hearthpilot, /\.arg\(init_arg\)/);
  const secret = readFileSync("src-tauri/src/secret.rs", "utf8");
  assert.match(secret, /cleanup_refs_for_transition/);
  assert.match(secret, /cleanup_reference/);
  assert.doesNotMatch(secret, /&kSecClass as/);
  const app = readFileSync("src/App.tsx", "utf8");
  assert.match(app, /api\.getPlatformCapabilities\(\)/);
  assert.match(app, /onboardingStepCount/);
  assert.match(app, /visibleNavTabs\(navItems, platformCapabilities\)/);
  assert.match(app, /tab === "accounts" && supportsBnetAccountSwitch/);
  assert.match(app, /supportsRecording=\{showsRecordingUi\(platformCapabilities\)\}/);
  assert.match(app, /platformCapabilities=\{platformCapabilities\}/);

  const settings = readFileSync("src/components/SettingsPage.tsx", "utf8");
  assert.match(settings, /showsRecordingUi\(capabilities\) &&/);
  assert.match(settings, /capabilities\.supportsFpsMonitor &&/);
  assert.match(settings, /capabilities\.os === "macos"/);
  assert.match(settings, /macOS 系统权限状态/);
  assert.match(settings, /api\.openMacosPrivacySettings/);
  assert.match(settings, /hotkeyAltLabel\(capabilities\)/);
  assert.match(settings, /全局滚轮监听已自动恢复/);
  assert.match(settings, /api\.openMacosPrivacySettings\("accessibility"\)/);

  const matchStats = readFileSync("src/components/MatchStats.tsx", "utf8");
  assert.match(matchStats, /supportsRecording\?: boolean/);
  assert.match(matchStats, /\{supportsRecording && \(/);
  assert.match(matchStats, /supportsRecording && \(recorderStatus\?\.recording \|\| subTab === "matches"\)/);
  assert.match(matchStats, /supportsRecording && <th className="py-2 pr-3">录像回放<\/th>/);
  assert.match(matchStats, /supportsRecording && \(\s*<td/);

  const streamDetail = readFileSync("src/components/StreamOverlayPluginDetail.tsx", "utf8");
  assert.match(streamDetail, /supportsAutoCapture\?: boolean/);
  assert.match(streamDetail, /label: "手动段位"/);
  assert.match(streamDetail, /supportsAutoCapture && rankMode === "auto_capture"/);
  assert.match(streamDetail, /!supportsAutoCapture \|\| rankMode === "manual"/);

  const overlay = readFileSync("src/overlay/OverlayApp.tsx", "utf8");
  assert.match(overlay, /api[\s\S]{0,80}getPlatformCapabilities\(\)/);
  assert.match(overlay, /supportsRecording=\{platformCapabilities\.supportsRecording\}/);
  assert.match(overlay, /supportsFpsMonitor=\{platformCapabilities\.supportsFpsMonitor\}/);

  const statusPanels = readFileSync("src/overlay/StatusPanels.tsx", "utf8");
  assert.match(statusPanels, /supportsRecording && \(recorderStatus/);
  assert.match(statusPanels, /supportsFpsMonitor &&/);
});
