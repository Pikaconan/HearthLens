import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  DEFAULT_STREAM_OVERLAY_CONFIG,
  STREAM_OVERLAY_ASPECT_OPTIONS,
  STREAM_OVERLAY_MEDIA_FIT_OPTIONS,
  STREAM_OVERLAY_MEDIA_MODES,
  STREAM_OVERLAY_RANK_MODES,
  STREAM_OVERLAY_SCOPE_LABELS,
  STREAM_OVERLAY_SCOPE_OPTIONS,
  STREAM_OVERLAY_STATS_SCOPES,
  buildCameraDeviceOptions,
  cameraAspectClass,
  describeCameraError,
  formatStreamRankLabel,
  formatStreamSessionRecord,
  formatStreamWinRate,
  isDisplayableMediaPath,
  normalizeStreamOverlayConfig,
  resolveLiveCardRankDisplay,
  resolveStreamOverlayBadge,
  resolveStreamOverlayScopeLabel,
  stopMediaStreamTracks,
  subscribeOverlayVisibility,
} from "../src/lib/streamOverlay.ts";

const FORBIDDEN_SERVER = ["Tcp", "Listener"].join("");
const FORBIDDEN_ROUTE = "/" + "obs/";

test("native live overlay defaults match the new config contract and ignore legacy keys", () => {
  assert.deepEqual(DEFAULT_STREAM_OVERLAY_CONFIG, {
    alwaysVisible: false,
    rankMode: "auto_capture",
    manualRank: 2009,
    manualRankLabel: "传说排名",
    rankCaptureX: 0.002,
    rankCaptureY: 0.805,
    rankCaptureSize: 0.088,
    statsScope: "session",
    streamerName: "",
    tagline: "",
    cardWidth: 356,
    opaqueBackground: true,
    mediaMode: "off",
    mediaFilePath: "",
    mediaFit: "cover",
    cameraEnabled: false,
    cameraMirror: true,
    cameraDeviceId: "",
    cameraAspect: "4:3",
  });
  assert.deepEqual(STREAM_OVERLAY_MEDIA_MODES, ["off", "camera", "video", "image"]);
  assert.deepEqual(
    STREAM_OVERLAY_MEDIA_FIT_OPTIONS.map((item) => [item.id, item.label]),
    [["cover", "铺满裁剪"], ["contain", "完整显示"]]
  );
  for (const removed of ["port", "theme", "announcements", "middleSlotMode", "showWatermark", "leaderboardTitle"]) {
    assert.equal(removed in DEFAULT_STREAM_OVERLAY_CONFIG, false, `removed legacy field ${removed}`);
  }
  assert.deepEqual(STREAM_OVERLAY_RANK_MODES, ["auto_capture", "manual"]);
  assert.deepEqual(STREAM_OVERLAY_STATS_SCOPES, ["session", "today", "active_deck"]);
  assert.deepEqual(
    STREAM_OVERLAY_SCOPE_OPTIONS.map((item) => [item.id, item.label]),
    [
      ["session", "本场"],
      ["today", "今日"],
      ["active_deck", "当前卡组"],
    ]
  );
  assert.deepEqual(STREAM_OVERLAY_SCOPE_LABELS, {
    session: "本场",
    today: "今日",
    active_deck: "当前卡组",
  });
  assert.deepEqual(
    STREAM_OVERLAY_ASPECT_OPTIONS.map((item) => item.id),
    ["4:3", "16:9"]
  );
  assert.deepEqual(normalizeStreamOverlayConfig(null), DEFAULT_STREAM_OVERLAY_CONFIG);
  assert.deepEqual(normalizeStreamOverlayConfig({}), DEFAULT_STREAM_OVERLAY_CONFIG);

  // Legacy OBS-era fields are ignored without errors or leaked into the new object.
  const legacy = normalizeStreamOverlayConfig({
    port: 12345,
    theme: "hearthlens_dark",
    announcements: ["old"],
    rankMode: "cutout",
    statsScope: "session_all",
    streamerName: "旧主播",
  });
  assert.equal("port" in legacy, false);
  assert.equal("theme" in legacy, false);
  assert.equal("announcements" in legacy, false);
  assert.equal(legacy.rankMode, "auto_capture");
  assert.equal(legacy.statsScope, "session");
  assert.equal(legacy.streamerName, "旧主播");

  // Legacy JSON missing mediaMode migrates cameraEnabled=true -> camera.
  const migrated = normalizeStreamOverlayConfig({
    cameraEnabled: true,
    cardWidth: 999,
    opaqueBackground: false,
    mediaFilePath: "  C:\\avatar.png  ",
    mediaFit: "contain",
  });
  assert.equal(migrated.mediaMode, "camera");
  assert.equal(migrated.cameraEnabled, true);
  assert.equal(migrated.cardWidth, 440);
  assert.equal(migrated.opaqueBackground, false);
  assert.equal(migrated.mediaFilePath, "C:\\avatar.png");
  assert.equal(migrated.mediaFit, "contain");
  assert.equal(normalizeStreamOverlayConfig({ cameraEnabled: false }).mediaMode, "off");
  const explicitVideo = normalizeStreamOverlayConfig({
    mediaMode: "video",
    cameraEnabled: true,
  });
  assert.equal(explicitVideo.mediaMode, "video");
  assert.equal(explicitVideo.cameraEnabled, false);
});

test("normalizeStreamOverlayConfig clamps ranges, truncates text, and falls back safely", () => {
  const normalized = normalizeStreamOverlayConfig({
    alwaysVisible: true,
    rankMode: "cutout",
    manualRank: 0,
    manualRankLabel: `  ${"签".repeat(40)}  `,
    rankCaptureX: -1,
    rankCaptureY: 99,
    rankCaptureSize: 9,
    statsScope: "session_all",
    streamerName: `  ${"名".repeat(40)}  `,
    tagline: "标".repeat(90),
    cardWidth: 10,
    opaqueBackground: false,
    mediaMode: "video",
    mediaFilePath: `C:\\bad\u0000path${"x".repeat(1200)}`,
    mediaFit: "stretch",
    cameraEnabled: true,
    cameraMirror: false,
    cameraDeviceId: "d".repeat(400),
    cameraAspect: "1:1",
  });
  assert.equal(normalized.alwaysVisible, true);
  assert.equal(normalized.rankMode, "auto_capture");
  assert.equal(normalized.manualRank, 1);
  assert.equal(Array.from(normalized.manualRankLabel).length, 20);
  assert.equal(normalized.rankCaptureX, -0.05);
  assert.equal(normalized.rankCaptureY, 0.98);
  assert.equal(normalized.rankCaptureSize, 0.25);
  assert.equal(normalized.statsScope, "session");
  assert.equal(Array.from(normalized.streamerName).length, 24);
  assert.equal(Array.from(normalized.tagline).length, 48);
  assert.equal(normalized.cardWidth, 240);
  assert.equal(normalized.opaqueBackground, false);
  assert.equal(normalized.mediaMode, "video");
  assert.equal(normalized.mediaFilePath, "");
  assert.equal(normalized.mediaFit, "cover");
  assert.equal(normalized.cameraEnabled, false);
  assert.equal(normalized.cameraMirror, false);
  assert.equal(Array.from(normalized.cameraDeviceId).length, 256);
  assert.equal(normalized.cameraAspect, "4:3");

  const upper = normalizeStreamOverlayConfig({
    rankMode: "manual",
    manualRank: 999999,
    manualRankLabel: "   ",
    streamerName: "   ",
    tagline: "   ",
    statsScope: "today",
    cameraAspect: "16:9",
    cameraMirror: true,
  });
  assert.equal(upper.rankMode, "manual");
  assert.equal(upper.manualRank, 99999);
  assert.equal(upper.manualRankLabel, "传说排名");
  assert.equal(upper.streamerName, "");
  assert.equal(upper.tagline, "");
  assert.equal(upper.statsScope, "today");
  assert.equal(upper.cameraAspect, "16:9");
  assert.equal(upper.cameraMirror, true);
  assert.equal(normalizeStreamOverlayConfig({ statsScope: "active_deck" }).statsScope, "active_deck");
  assert.equal(normalizeStreamOverlayConfig({ cameraAspect: "16:9" }).cameraAspect, "16:9");
});

test("isDisplayableMediaPath strictly validates trusted managed directory and lowercase filename", () => {
  const managedDir = "C:/Demo/AppLocalData/cache/stream_overlay_media";
  const validVideo = `${managedDir}/media-1-0123456789abcdef0123456789abcdef.mp4`;
  const validImage = `${managedDir}/media-2-fedcba9876543210fedcba9876543210.png`;
  assert.equal(isDisplayableMediaPath("video", validVideo, managedDir), true);
  assert.equal(isDisplayableMediaPath("image", validImage, managedDir), true);
  // Windows backslashes and trailing slash are normalized; drive path dir compare is case-insensitive.
  assert.equal(
    isDisplayableMediaPath(
      "video",
      `C:\\Demo\\AppLocalData\\cache\\stream_overlay_media\\media-1-0123456789abcdef0123456789abcdef.mp4`,
      "c:\\demo\\applocaldata\\cache\\stream_overlay_media\\"
    ),
    true
  );
  // POSIX absolute paths are supported too.
  assert.equal(
    isDisplayableMediaPath(
      "image",
      "/home/demo/.local/share/com.hearthlens.tracker/cache/stream_overlay_media/media-3-0123456789abcdef0123456789abcdef.webp",
      "/home/demo/.local/share/com.hearthlens.tracker/cache/stream_overlay_media"
    ),
    true
  );
  for (const bad of [
    `${managedDir}/media-1-AB123456AB123456AB123456AB123456.mp4`,
    "cache/stream_overlay_media/media-1-0123456789abcdef0123456789abcdef.mp4",
    "C:/Demo/AppLocalData/replays/cache/stream_overlay_media/media-1-0123456789abcdef0123456789abcdef.mp4",
    "C:/Demo/AppLocalData/replays/private.mp4",
    `${managedDir}/media-1-a.mp4`,
    `${managedDir}/media-1-${"a".repeat(31)}.mp4`,
    `${managedDir}/media-1-${"a".repeat(33)}.mp4`,
    `${managedDir}/media-1-0123456789abcdef0123456789abcdef.png`,
    `${managedDir}/nested/media-1-0123456789abcdef0123456789abcdef.mp4`,
    `${managedDir}/./media-1-0123456789abcdef0123456789abcdef.mp4`,
    `${managedDir}/../stream_overlay_media/media-1-0123456789abcdef0123456789abcdef.mp4`,
    `${managedDir}/media-1-0123456789abcdef0123456789abcdef.mp4\u0000`,
    "",
    null,
  ]) {
    assert.equal(
      isDisplayableMediaPath("video", bad, managedDir),
      false,
      `must reject ${String(bad)}`
    );
  }
  assert.equal(
    isDisplayableMediaPath("image", validVideo, managedDir),
    false,
    "extension must match mode"
  );
  assert.equal(isDisplayableMediaPath("off", validVideo, managedDir), false);
  assert.equal(isDisplayableMediaPath("video", validVideo, ""), false, "managed dir required");
  assert.equal(isDisplayableMediaPath("video", validVideo, null), false);
});

test("formatting helpers cover scopes, records, win rate, rank and aspect classes", () => {
  assert.equal(resolveStreamOverlayScopeLabel("session"), "本场");
  assert.equal(resolveStreamOverlayScopeLabel("today"), "今日");
  assert.equal(resolveStreamOverlayScopeLabel("active_deck"), "当前卡组");
  assert.equal(resolveStreamOverlayScopeLabel("unknown"), "本场");
  assert.equal(formatStreamSessionRecord({ wins: 9, losses: 3 }), "9胜 - 3负");
  assert.equal(formatStreamSessionRecord({ wins: 3, losses: 1, ties: 2 }), "3胜 - 1负 - 2平");
  assert.equal(formatStreamSessionRecord(null), "0胜 - 0负");
  assert.equal(formatStreamWinRate(75), "75%");
  assert.equal(formatStreamWinRate(66.7), "67%");
  assert.equal(formatStreamWinRate(Number.NaN), "0%");
  assert.equal(formatStreamRankLabel(2009), "#2009");
  assert.equal(formatStreamRankLabel(0), "#1");
  assert.equal(cameraAspectClass("4:3"), "aspect-[4/3]");
  assert.equal(cameraAspectClass("16:9"), "aspect-video");
  assert.equal(cameraAspectClass(null), "aspect-[4/3]");
});

test("status badge resolver handles mock, capture error, enabled and disabled", () => {
  const base = {
    enabled: true,
    mockMode: false,
    inGame: false,
    scene: "UNKNOWN",
    playerClass: "NEUTRAL",
    rankMode: "auto_capture",
    manualRank: 2009,
    manualRankLabel: "传说排名",
    statsScope: "session",
    wins: 0,
    losses: 0,
    ties: 0,
    winRate: 0,
    winStreak: 0,
    sessionWins: 0,
    sessionLosses: 0,
    sessionTies: 0,
    sessionStreak: 0,
    streamerName: "",
    tagline: "",
  };
  assert.equal(resolveStreamOverlayBadge(null, false).text, "未启用");
  assert.equal(resolveStreamOverlayBadge(null, true).text, "已开启");
  assert.equal(resolveStreamOverlayBadge(base).text, "已开启");
  assert.equal(resolveStreamOverlayBadge({ ...base, mockMode: true }).text, "模拟演示中");
  const failed = resolveStreamOverlayBadge({ ...base, lastError: "未检测到炉石窗口" });
  assert.equal(failed.text, "抓帧异常");
  assert.equal(failed.tone, "err");
});

test("camera error messages are clear Chinese guidance for all common failures", () => {
  assert.match(describeCameraError({ name: "NotAllowedError" }), /权限被拒绝/);
  assert.match(describeCameraError({ name: "PermissionDeniedError" }), /权限被拒绝/);
  const occupied = describeCameraError({ name: "NotReadableError" });
  assert.match(occupied, /OBS/);
  assert.match(occupied, /占用/);
  assert.match(occupied, /虚拟摄像头/);
  assert.match(describeCameraError({ name: "TrackStartError" }), /占用/);
  assert.match(describeCameraError({ name: "NotFoundError" }), /未检测到可用摄像头/);
  assert.match(describeCameraError({ name: "OverconstrainedError" }), /画幅或参数/);
  assert.match(describeCameraError({ name: "ConstraintNotSatisfiedError" }), /画幅或参数/);
  assert.match(describeCameraError(new Error("boom")), /无法打开摄像头/);
  assert.match(describeCameraError(null), /无法打开摄像头/);
});

test("camera track release and device option helpers are pure and safe", () => {
  const calls = [];
  const stream = {
    getTracks: () => [
      { stop: () => calls.push("a") },
      { stop: () => calls.push("b") },
    ],
  };
  assert.equal(stopMediaStreamTracks(stream), 2);
  assert.deepEqual(calls, ["a", "b"]);
  assert.equal(stopMediaStreamTracks(null), 0);
  assert.equal(stopMediaStreamTracks(undefined), 0);

  const options = buildCameraDeviceOptions([
    { deviceId: "mic-1", kind: "audioinput", label: "麦克风" },
    { deviceId: "cam-a", kind: "videoinput", label: "  USB Camera  " },
    { deviceId: "cam-a", kind: "videoinput", label: "Duplicate" },
    { deviceId: "cam-b", kind: "videoinput", label: "" },
    { deviceId: "", kind: "videoinput", label: "empty" },
  ]);
  assert.deepEqual(options, [
    { value: "", label: "默认摄像头（自动）" },
    { value: "cam-a", label: "USB Camera" },
    { value: "cam-b", label: "摄像头 2" },
  ]);
  assert.deepEqual(buildCameraDeviceOptions(null), [{ value: "", label: "默认摄像头（自动）" }]);
});

test("LiveCardPanel renders native panel with camera lifecycle and visibility gating", () => {
  const src = readFileSync("src/overlay/LiveCardPanel.tsx", "utf8");
  assert.match(src, /<DraggablePanel[\s\S]{0,120}panelKey="liveCard"/);
  assert.match(src, /title="直播浮窗"/);
  assert.match(src, /opaque=\{opaqueBackground\}/);
  assert.match(src, /style=\{\{ width: `\$\{cardWidth\}px` \}\}/);
  assert.match(src, /h-\[84px\] w-\[84px\]/);
  assert.match(src, /text-xl/);
  assert.match(src, /if \(!enabled\) return null;/);
  assert.match(src, /if \(!\(!locked \|\| showGameplayPanels \|\| alwaysVisible \|\| mockMode\)\) return null;/);
  assert.match(src, /rankBadgeDataUri/);
  assert.match(src, /manualRank/);
  assert.match(src, /formatStreamSessionRecord/);
  assert.match(src, /formatStreamWinRate/);
  assert.match(src, /winStreak >= 2/);
  assert.match(src, /🔥 \{winStreak\}连胜/);
  assert.match(src, /resolveStreamOverlayScopeLabel/);
  assert.match(src, /tagline &&/);
  assert.match(src, /if \(!overlayWindowVisible\) return null;/);
  assert.match(src, /resolveLiveCardRankDisplay/);
  assert.match(src, /等待抓帧/);
  assert.match(src, /convertFileSrc/);
  assert.match(src, /mediaMode === "camera"/);
  assert.match(src, /mediaMode === "video"/);
  assert.match(src, /mediaMode === "image"/);
  assert.match(src, /mediaMode === "off"/);
  assert.match(src, /object-contain/);
  assert.match(src, /object-cover/);
  assert.match(src, /loop/);
  assert.match(src, /autoPlay/);
  assert.match(src, /本地视频加载失败/);
  assert.match(src, /图片加载失败/);
  assert.match(src, /尚未选择本地视频/);
  assert.match(src, /尚未选择虚拟形象图片/);
  assert.match(src, /isDisplayableMediaPath/);
  assert.match(src, /请重新选择本地视频/);
  assert.match(src, /请重新选择本地图片/);
  assert.match(src, /<LiveCamera/);
  assert.match(src, /autoPlay/);
  assert.match(src, /playsInline/);
  assert.match(src, /muted/);
  assert.match(src, /scaleX\(-1\)/);
  assert.match(src, /object-cover/);
  assert.match(src, /cameraAspectClass\(aspect\)/);
  assert.match(src, /describeCameraError/);
  assert.match(src, /getUserMedia/);
  assert.match(src, /audio: false/);
  assert.match(src, /stopMediaStreamTracks/);
  assert.match(src, /target\.srcObject = null/);
  assert.match(src, /if \(cancelled\)[\s\S]{0,160}stopMediaStreamTracks\(stream\)/);
  assert.match(src, /deviceId: \{ exact: deviceId \}/);
  assert.match(src, /已保存的摄像头不可用，已回退到默认摄像头/);
  assert.equal(src.includes("dangerouslySetInnerHTML"), false);
  assert.equal(src.includes("window.open"), false);
  assert.equal(src.includes("iframe"), false);
});

test("DraggablePanel bottom-anchors y<0 panels and switches to top coordinates without jumping", () => {
  const src = readFileSync("src/overlay/DraggablePanel.tsx", "utf8");
  assert.match(src, /const bottomAnchored = pos\.y < 0;/);
  assert.match(src, /bottom: "8px"/);
  assert.match(src, /transformOrigin: bottomAnchored \? "bottom left" : "top left"/);
  assert.match(src, /y: bottomAnchored \? rect\.top : pos\.y/);
  assert.match(src, /getBoundingClientRect\(\)/);
});

test("OverlayApp fetches/subscribes live state only when enabled and tracks liveCard layout", () => {
  const src = readFileSync("src/overlay/OverlayApp.tsx", "utf8");
  assert.match(src, /import \{ LiveCardPanel \} from "\.\/LiveCardPanel";/);
  assert.match(src, /<LiveCardPanel/);
  assert.match(src, /liveState=\{liveState\}/);
  assert.match(src, /showGameplayPanels=\{showGameplayPanels\}/);
  assert.match(src, /import \{ appLocalDataDir \} from "@tauri-apps\/api\/path";/);
  assert.match(src, /if \(!streamOverlayEnabled\) \{\s*setManagedMediaDir\(""\);\s*return;\s*\}/);
  assert.match(src, /appLocalDataDir\(\)/);
  assert.match(src, /cache\/stream_overlay_media/);
  assert.match(src, /managedMediaDir=\{managedMediaDir\}/);
  assert.match(src, /const streamOverlayEnabled = Boolean\(settings\?\.streamOverlayEnabled\);/);
  assert.match(src, /if \(!streamOverlayEnabled\) \{\s*setLiveState\(null\);\s*return;\s*\}/);
  assert.match(src, /api\s*\n?\s*\.getStreamOverlayState\(\)/);
  assert.match(src, /events\.onStreamOverlayState\(\(next\) => \{/);
  assert.match(src, /const defaultLiveCardPos: PanelPosition = \{\s*x: 8,\s*y: -1,\s*\};/);
  assert.match(src, /liveCard: settings\.layout\.liveCard \?\? defaultLiveCardPos/);
  assert.match(src, /liveCard: defaultLiveCardPos/);
  assert.match(src, /liveCard: \{\s*x: 8,\s*y: -1,\s*\}/);
});

test("plugin detail is a concise 4-group native console with camera device probing and no old server UI", () => {
  const src = readFileSync("src/components/StreamOverlayPluginDetail.tsx", "utf8");
  for (const needle of [
    "非对局时保持显示（方便调位置与摄像头）",
    "模拟演示数据",
    "重置本场战绩",
    "段位与战绩设置",
    "自动抓取左下角",
    "手动数字",
    "试截一次",
    "rankBadgeDataUri",
    "布局与外观",
    "卡片宽度",
    "实心不透明底板（遮挡底层昵称与按钮）",
    "底部形象 / 视频",
    "摄像头·虚拟镜头",
    "本地视频",
    "虚拟形象·动图",
    "选择 MP4 / WebM 视频",
    "选择 PNG / GIF / WebP / JPG 图片",
    "清除媒体",
    "导入路径",
    "恢复默认校准",
    "VTube Studio / Warudo / OBS 虚拟摄像头",
    "缩放模式",
    "主播铭牌",
    "水平镜像翻转",
    "刷新设备",
    "AppleSelect",
    "setStreamOverlayCameraProbe",
    "stopMediaStreamTracks",
    "describeCameraError",
    "buildCameraDeviceOptions",
    "摄像头设备",
    "画幅比例",
    "STREAM_OVERLAY_ASPECT_OPTIONS",
    "STREAM_OVERLAY_SCOPE_OPTIONS",
    "今日",
    "当前卡组",
    "小贴士",
    "锁定浮窗位置",
    "onStateChange",
    "mountedRef",
    "applyConfigToLocal",
    "latestConfigRef",
    "rollbackPatch",
  ]) {
    assert.ok(src.includes(needle), `detail should include ${needle}`);
  }
  assert.match(src, /role="switch"/);
  assert.match(src, /disabled=\{captureBusy \|\| !enabled\}/);
  assert.match(src, /setStreamOverlayCameraProbe\(true\)/);
  assert.match(src, /setStreamOverlayCameraProbe\(false\)/);
  assert.match(src, /getUserMedia\(\{ audio: false, video: true \}\)/);
  assert.match(src, /pickStreamMediaFile/);
  assert.match(src, /importStreamMediaFile/);
  assert.match(src, /clearStreamMediaFile/);
  assert.match(src, /min=\{-0\.05\}/);
  assert.match(src, /max=\{0\.4\}/);
  assert.match(src, /min=\{0\.04\}/);
  assert.match(src, /max=\{0\.25\}/);
  assert.match(src, /step=\{0\.001\}/);
  assert.match(src, /重试清理/);
  assert.match(src, /清理媒体缓存失败/);
  assert.match(src, /syncLatestSettingsAfterClear/);
  assert.match(src, /captureStreamOverlayRankBadge/);
  assert.match(src, /value=\{mediaMode\}/);
  assert.match(src, /value=\{mediaFit\}/);
  assert.equal(src.includes("iframe"), false);
  assert.equal(src.includes("287" + "65"), false);
  assert.equal(src.includes(FORBIDDEN_ROUTE), false);
  assert.equal(src.includes("OBS 浏览器源"), false);
  assert.equal(src.includes("三步"), false);
  assert.equal(src.includes("3 步 OBS"), false);
});

test("rank display never falls back to fake #2009 before auto-capture lands", () => {
  assert.equal(resolveLiveCardRankDisplay("auto_capture", false, false), "waiting");
  assert.equal(resolveLiveCardRankDisplay("auto_capture", false, true), "badge");
  assert.equal(resolveLiveCardRankDisplay("auto_capture", true, false), "number");
  assert.equal(resolveLiveCardRankDisplay("auto_capture", true, true), "number");
  assert.equal(resolveLiveCardRankDisplay("manual", false, false), "number");
  assert.equal(resolveLiveCardRankDisplay("manual", false, true), "number");
});

test("overlay visibility waits for listener registration before querying and rejects late replies", async () => {
  const calls = [];
  let listener = null;
  let unlistenCalls = 0;
  let resolveInitial;
  let resolveSubscribe;
  const values = [];
  const cleanup = subscribeOverlayVisibility(
    {
      onOverlayVisibilityChanged: (cb) => {
        calls.push("subscribe");
        listener = cb;
        return new Promise((resolve) => {
          resolveSubscribe = () =>
            resolve(() => {
              // Count only when the real unlisten callback is actually invoked.
              unlistenCalls += 1;
            });
        });
      },
      getOverlayVisible: () => {
        calls.push("query");
        return new Promise((resolve) => {
          resolveInitial = resolve;
        });
      },
    },
    (visible) => values.push(visible)
  );
  // Registration still pending: must not query yet and must stay hidden.
  assert.deepEqual(calls, ["subscribe"], "must wait for listener registration before querying");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(calls, ["subscribe"]);
  assert.deepEqual(values, [], "must stay hidden while listener registration is pending");
  resolveSubscribe();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(calls, ["subscribe", "query"], "query only after registration resolves");
  // Real-time event arrives before the late initial query resolution: event wins.
  listener(true);
  listener(false);
  resolveInitial(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(values, [true, false], "late initial query must not overwrite latest event");
  cleanup();
  assert.equal(values[values.length - 1], false, "cleanup resets visibility to false");
  assert.equal(unlistenCalls, 1, "cleanup invokes the real unlisten callback once");
  listener(true);
  assert.equal(values[values.length - 1], false, "listener disabled after cleanup");

  // Cleanup before registration completes: getVisible never runs, unlisten still runs.
  const lateCalls = [];
  let lateUnlisten = 0;
  let resolveLateSubscribe;
  const lateValues = [];
  const lateCleanup = subscribeOverlayVisibility(
    {
      onOverlayVisibilityChanged: () => {
        lateCalls.push("subscribe");
        return new Promise((resolve) => {
          resolveLateSubscribe = () => resolve(() => { lateUnlisten += 1; });
        });
      },
      getOverlayVisible: () => {
        lateCalls.push("query");
        return Promise.resolve(true);
      },
    },
    (visible) => lateValues.push(visible)
  );
  lateCleanup();
  resolveLateSubscribe();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(lateCalls, ["subscribe"], "cancelled registration must not query");
  assert.equal(lateUnlisten, 1, "resolved unlisten must run even after cleanup");
  assert.equal(lateValues[lateValues.length - 1], false);

  // Initial hidden state query resolves false and stays hidden.
  const initialValues = [];
  const cleanup2 = subscribeOverlayVisibility(
    {
      onOverlayVisibilityChanged: async () => () => {},
      getOverlayVisible: async () => false,
    },
    (visible) => initialValues.push(visible)
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(initialValues, [false]);
  cleanup2();
  assert.equal(initialValues[initialValues.length - 1], false);
});

test("overlay visibility subscribe or query rejection stays hidden with no unhandled rejection", async () => {
  let unhandled = null;
  const onUnhandled = (reason) => {
    unhandled = reason;
  };
  process.once("unhandledRejection", onUnhandled);
  try {
    // Subscription registration rejects: never query, stay hidden.
    let queryCalls = 0;
    const rejectedValues = [];
    const cleanup = subscribeOverlayVisibility(
      {
        onOverlayVisibilityChanged: () => Promise.reject(new Error("listen denied")),
        getOverlayVisible: () => {
          queryCalls += 1;
          return Promise.resolve(true);
        },
      },
      (visible) => rejectedValues.push(visible)
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(queryCalls, 0, "failed registration must not query initial visibility");
    assert.deepEqual(rejectedValues, [false], "failed registration keeps overlay hidden");
    cleanup();
    assert.equal(rejectedValues[rejectedValues.length - 1], false);

    // Initial query rejects after registration: keep hidden and swallow rejection.
    const queryRejectedValues = [];
    const cleanup2 = subscribeOverlayVisibility(
      {
        onOverlayVisibilityChanged: async () => () => {},
        getOverlayVisible: () => Promise.reject(new Error("query failed")),
      },
      (visible) => queryRejectedValues.push(visible)
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(queryRejectedValues.length >= 1, "query failure should force hidden state");
    assert.equal(queryRejectedValues[queryRejectedValues.length - 1], false);
    cleanup2();
    assert.equal(unhandled, null, "no unhandled promise rejection may escape");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

async function withStreamOverlayBundle(contents, run) {
  const { build } = await import("esbuild");
  const { chromium } = await import("playwright-core");
  const bundle = await build({
    stdin: {
      contents,
      loader: "tsx",
      resolveDir: process.cwd(),
    },
    bundle: true,
    jsx: "automatic",
    write: false,
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const browser = await chromium.launch({
    channel:
      process.env.HEARTHLENS_TEST_BROWSER || process.env.HSBUDDY_TEST_BROWSER || "chrome",
  });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await run(page, errors);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

test("LiveCardPanel stays camera-free while overlay window is hidden and stops tracks on hide", async () => {
  const fixture = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import { LiveCardPanel } from "./src/overlay/LiveCardPanel";
    window.__gumCalls = 0;
    window.__stops = 0;
    window.__srcObjectLog = [];
    const fakeStream = { getTracks: () => [{ stop: () => { window.__stops += 1; } }] };
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => { window.__gumCalls += 1; return fakeStream; },
      },
    });
    Object.defineProperty(HTMLMediaElement.prototype, "srcObject", {
      configurable: true,
      get() { return this.__srcObject ?? null; },
      set(value) { this.__srcObject = value; window.__srcObjectLog.push(value === null ? null : "stream"); },
    });
    HTMLMediaElement.prototype.play = () => Promise.resolve();
    const settings = {
      streamOverlayEnabled: true,
      streamOverlay: {
        alwaysVisible: true,
        cameraEnabled: true,
        cameraMirror: true,
        cameraDeviceId: "",
        cameraAspect: "4:3",
      },
    };
    const controls = {
      layout: { liveCard: { x: 0, y: 0 } },
      locked: false,
      positionLocked: false,
      scale: 1,
      onMove: () => {},
    };
    const root = createRoot(document.body);
    window.renderLiveCard = (visible) => {
      flushSync(() => root.render(
        <LiveCardPanel
          controls={controls}
          settings={settings}
          liveState={null}
          showGameplayPanels={true}
          overlayWindowVisible={visible}
          managedMediaDir="C:/Demo/AppLocalData/cache/stream_overlay_media"
        />
      ));
    };
    window.renderLiveCard(false);
  `;
  await withStreamOverlayBundle(fixture, async (page) => {
    await page.waitForTimeout(80);
    assert.equal(await page.evaluate(() => window.__gumCalls), 0, "hidden window must not request camera");
    assert.equal(await page.locator("video").count(), 0);
    await page.evaluate(() => window.renderLiveCard(true));
    await page.waitForFunction(() => window.__gumCalls === 1 && window.__stops === 0);
    await page.waitForSelector("video");
    assert.ok((await page.evaluate(() => window.__srcObjectLog)).includes("stream"));
    // Hide event: panel unmounts immediately, tracks stop and srcObject clears.
    await page.evaluate(() => window.renderLiveCard(false));
    await page.waitForFunction(() => window.__stops >= 1);
    await page.waitForFunction(() => {
      const log = window.__srcObjectLog;
      return log.length > 0 && log[log.length - 1] === null;
    });
    assert.equal(await page.locator("video").count(), 0);
    assert.equal(await page.evaluate(() => window.__gumCalls), 1, "no further camera request after hide");
  });
});

test("detail aborts late camera probe after unmount and rolls back failed media mode toggle", async () => {
  const fixture = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import { StreamOverlayPluginDetail } from "./src/components/StreamOverlayPluginDetail";
    import { api, events } from "./src/lib/tauri";
    window.__probeCalls = [];
    window.__gumCalls = 0;
    window.__failPatch = true;
    window.__deferreds = [];
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => { window.__gumCalls += 1; return { getTracks: () => [] }; },
        enumerateDevices: async () => [],
      },
    });
    events.onStreamOverlayState = async () => () => {};
    const baseState = {
      enabled: true, mockMode: false, inGame: false, scene: "UNKNOWN", playerClass: "NEUTRAL",
      rankMode: "auto_capture", manualRank: 2009, manualRankLabel: "传说排名", statsScope: "session",
      wins: 0, losses: 0, ties: 0, winRate: 0, winStreak: 0,
      sessionWins: 0, sessionLosses: 0, sessionTies: 0, sessionStreak: 0,
      streamerName: "", tagline: "", rankBadgeDataUri: null, lastError: null,
    };
    api.getStreamOverlayState = async () => baseState;
    window.__settings = {
      streamOverlayEnabled: true,
      streamOverlay: {
        alwaysVisible: false, rankMode: "auto_capture", manualRank: 2009, manualRankLabel: "传说排名",
        rankCaptureX: 0.015, rankCaptureY: 0.81, rankCaptureSize: 0.115,
        statsScope: "session", streamerName: "", tagline: "",
        cameraEnabled: true, cameraMirror: true, cameraDeviceId: "", cameraAspect: "4:3",
      },
    };
    api.setStreamOverlayCameraProbe = (active) => {
      window.__probeCalls.push(active);
      if (!active) return Promise.resolve();
      return new Promise((resolve) => {
        window.__deferreds.push(resolve);
      });
    };
    api.patchSettings = async () => { throw new Error("SQLite busy"); };
    const root = createRoot(document.body);
    window.mountProbe = () => {
      flushSync(() => root.render(
        <StreamOverlayPluginDetail
          settings={window.__settings}
          onSettingsChanged={(next) => { window.__settings = next; }}
        />
      ));
    };
    window.unmountProbe = () => { root.unmount(); };
    window.mountProbe();
  `;
  await withStreamOverlayBundle(fixture, async (page) => {
    // First exercise the deferred probe from the mounted detail page.
    await page.getByRole("button", { name: /刷新设备/ }).click();
    await page.waitForFunction(() => window.__probeCalls.includes(true));
    await page.evaluate(() => window.unmountProbe());
    await page.waitForFunction(() => window.__probeCalls.includes(false));
    await page.evaluate(() => window.__deferreds.forEach((resolve) => resolve()));
    await page.waitForTimeout(80);
    assert.equal(await page.evaluate(() => window.__gumCalls), 0, "late probe must never call getUserMedia");
    const probeCalls = await page.evaluate(() => window.__probeCalls);
    assert.equal(probeCalls[0], true);
    assert.ok(probeCalls.slice(1).every((value) => value === false), "probe must be revoked after unmount");
  });
  // Second page: media mode write fails to persist, UI must roll back to authoritative camera mode.
  await withStreamOverlayBundle(fixture, async (page) => {
    const cameraMode = page.getByRole("button", { name: "摄像头·虚拟镜头" });
    const videoMode = page.getByRole("button", { name: "本地视频" });
    assert.equal(await cameraMode.getAttribute("aria-pressed"), "true");
    await videoMode.click();
    await page.getByRole("alert").filter({ hasText: "保存直播浮窗配置失败" }).waitFor();
    assert.equal(await cameraMode.getAttribute("aria-pressed"), "true", "failed save must not fake-switch mode");
    assert.equal(await videoMode.getAttribute("aria-pressed"), "false");
  });
});

test("serialized settings writes roll back only the failed field and never fake-close camera", async () => {
  const fixture = `
    import React, { useState } from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import { StreamOverlayPluginDetail } from "./src/components/StreamOverlayPluginDetail";
    import { api, events } from "./src/lib/tauri";
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => ({ getTracks: () => [] }),
        enumerateDevices: async () => [],
      },
    });
    events.onStreamOverlayState = async () => () => {};
    const baseState = {
      enabled: true, mockMode: false, inGame: false, scene: "UNKNOWN", playerClass: "NEUTRAL",
      rankMode: "auto_capture", manualRank: 2009, manualRankLabel: "传说排名", statsScope: "session",
      wins: 0, losses: 0, ties: 0, winRate: 0, winStreak: 0,
      sessionWins: 0, sessionLosses: 0, sessionTies: 0, sessionStreak: 0,
      streamerName: "", tagline: "", rankBadgeDataUri: null, lastError: null,
    };
    api.getStreamOverlayState = async () => baseState;
    window.__settings = {
      revision: 1,
      streamOverlayEnabled: true,
      streamOverlay: {
        alwaysVisible: false, rankMode: "auto_capture", manualRank: 2009, manualRankLabel: "传说排名",
        rankCaptureX: 0.002, rankCaptureY: 0.805, rankCaptureSize: 0.088,
        statsScope: "session", streamerName: "", tagline: "",
        cardWidth: 356, opaqueBackground: true, mediaMode: "off", mediaFilePath: "", mediaFit: "cover",
        cameraEnabled: false, cameraMirror: true, cameraDeviceId: "", cameraAspect: "4:3",
      },
    };
    window.__patchCalls = [];
    window.__TAURI_INTERNALS__ = {
      invoke: async (cmd, args) => {
        if (cmd === "patch_settings") {
          const patch = args.patch;
          window.__patchCalls.push(patch);
          // First write (enable camera) is held pending; second (mirror) is queued
          // behind it by tauri.ts writeSettings and fails with SQLite busy.
          if (window.__patchCalls.length === 1) {
            return await new Promise((resolve) => {
              window.__resolveFirstPatch = () => {
                const patchStream = patch.streamOverlay ?? {};
                const mergedStream = {
                  ...window.__settings.streamOverlay,
                  ...patchStream,
                };
                if (typeof patchStream.mediaMode === "string") {
                  mergedStream.cameraEnabled = patchStream.mediaMode === "camera";
                }
                const next = {
                  ...window.__settings,
                  revision: (window.__settings.revision ?? 1) + 1,
                  streamOverlay: mergedStream,
                };
                resolve(next);
              };
            });
          }
          throw new Error("SQLite busy");
        }
        return undefined;
      },
    };
    function Harness() {
      const [settings, setSettings] = useState(window.__settings);
      return (
        <StreamOverlayPluginDetail
          settings={settings}
          onSettingsChanged={(next) => {
            window.__settings = next;
            setSettings(next);
          }}
        />
      );
    }
    flushSync(() => createRoot(document.body).render(<Harness />));
  `;
  await withStreamOverlayBundle(fixture, async (page) => {
    const cameraMode = page.getByRole("button", { name: "摄像头·虚拟镜头" });
    const mirror = page.getByRole("switch", { name: "水平镜像翻转" });
    assert.equal(await cameraMode.getAttribute("aria-pressed"), "false");
    await cameraMode.click();
    await mirror.waitFor();
    assert.equal(await mirror.getAttribute("aria-checked"), "true");
    await mirror.click();
    await page.waitForFunction(() => window.__patchCalls.length === 1);
    assert.equal(await page.evaluate(() => window.__patchCalls.length), 1, "second write queued behind first");
    await page.evaluate(() => window.__resolveFirstPatch());
    await page.waitForFunction(() => window.__patchCalls.length === 2);
    await page
      .getByRole("alert")
      .filter({ hasText: "保存直播浮窗配置失败" })
      .waitFor();
    assert.equal(await cameraMode.getAttribute("aria-pressed"), "true", "successful first write keeps camera mode ON");
    assert.equal(await mirror.getAttribute("aria-checked"), "true", "failed mirror write rolls back to authoritative true");
    assert.equal(await page.evaluate(() => window.__settings.streamOverlay.mediaMode), "camera");
    assert.equal(await page.evaluate(() => window.__settings.streamOverlay.cameraEnabled), true);
    assert.equal(await page.evaluate(() => window.__settings.streamOverlay.cameraMirror), true);
  });
});

test("LiveCardPanel supports 4 media modes, opaque/width styles and releases camera on mode switch", async () => {
  const fixture = `
    import React, { useState } from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import { LiveCardPanel } from "./src/overlay/LiveCardPanel";
    window.__convertCalls = 0;
    window.__TAURI_INTERNALS__ = {
      convertFileSrc: (filePath) => { window.__convertCalls += 1; return "asset://" + filePath; },
      invoke: async (cmd) => {
        if (cmd === "plugin:path|resolve_directory") return "C:/Demo/AppLocalData";
        return undefined;
      },
    };
    window.__gumCalls = 0;
    window.__stops = 0;
    const fakeStream = { getTracks: () => [{ stop: () => { window.__stops += 1; } }] };
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: async () => { window.__gumCalls += 1; return fakeStream; } },
    });
    Object.defineProperty(HTMLMediaElement.prototype, "srcObject", {
      configurable: true,
      get() { return this.__srcObject ?? null; },
      set(value) { this.__srcObject = value; },
    });
    HTMLMediaElement.prototype.play = () => Promise.resolve();
    const initialSettings = {
      streamOverlayEnabled: true,
      streamOverlay: {
        alwaysVisible: true,
        rankMode: "auto_capture",
        manualRank: 2009,
        manualRankLabel: "传说排名",
        rankCaptureX: 0.002,
        rankCaptureY: 0.805,
        rankCaptureSize: 0.088,
        statsScope: "session",
        streamerName: "测试主播",
        tagline: "",
        cardWidth: 356,
        opaqueBackground: true,
        mediaMode: "camera",
        mediaFilePath: "",
        mediaFit: "cover",
        cameraEnabled: true,
        cameraMirror: false,
        cameraDeviceId: "",
        cameraAspect: "4:3",
      },
    };
    const controls = {
      layout: { liveCard: { x: 0, y: 0 } },
      locked: false,
      positionLocked: false,
      scale: 1,
      onMove: () => {},
    };
    let update = null;
    let updateLive = null;
    function Harness() {
      const [settings, setSettings] = useState(initialSettings);
      const [liveState, setLiveState] = useState(null);
      update = setSettings;
      updateLive = setLiveState;
      return (
        <LiveCardPanel
          controls={controls}
          settings={settings}
          liveState={liveState}
          showGameplayPanels={true}
          overlayWindowVisible={true}
          managedMediaDir="C:/Demo/AppLocalData/cache/stream_overlay_media"
        />
      );
    }
    flushSync(() => createRoot(document.body).render(<Harness />));
    window.updatePanel = (patch) => {
      flushSync(() => update((prev) => ({
        ...prev,
        streamOverlay: { ...prev.streamOverlay, ...patch },
      })));
    };
    window.updateLiveState = (next) => {
      flushSync(() => updateLive(next));
    };
  `;
  await withStreamOverlayBundle(fixture, async (page) => {
    const managedVideo =
      "C:\\Demo\\AppLocalData\\cache\\stream_overlay_media\\media-100-0123456789abcdef0123456789abcdef.mp4";
    const managedImage =
      "C:\\Demo\\AppLocalData\\cache\\stream_overlay_media\\media-101-0123456789abcdef0123456789abcdef.png";
    await page.waitForFunction(() => window.__gumCalls === 1);
    await page.waitForSelector("video");
    assert.equal(await page.locator(".opaque-panel").count(), 1);
    assert.equal(await page.locator(".glass-panel").count(), 0);
    assert.equal(
      await page.evaluate(() =>
        [...document.querySelectorAll("div")].some((el) => el.style.width === "356px")
      ),
      true,
      "default card width style must be 356px"
    );

    // camera -> video: LiveCamera unmounts immediately and releases tracks.
    await page.evaluate(() =>
      window.updatePanel({
        mediaMode: "video",
        cameraEnabled: false,
        mediaFilePath: "C:\\media\\clip.mp4",
        opaqueBackground: false,
        cardWidth: 300,
      })
    );
    await page.evaluate((path) => window.updateLiveState({ mediaFilePath: path }), managedVideo);
    await page.waitForFunction(() => window.__stops >= 1);
    await page.waitForSelector("video[src]");
    assert.equal(await page.evaluate(() => window.__gumCalls), 1, "video mode must not reopen camera");
    assert.equal(await page.locator(".glass-panel").count(), 1);
    assert.equal(await page.locator(".opaque-panel").count(), 0);
    assert.equal(
      await page.evaluate(() =>
        [...document.querySelectorAll("div")].some((el) => el.style.width === "300px")
      ),
      true,
      "card width style must follow cardWidth"
    );
    const videoSrc = await page.locator("video").getAttribute("src");
    assert.match(videoSrc, /media-100-0123456789abcdef0123456789abcdef\.mp4$/);
    const afterVideoConverts = await page.evaluate(() => window.__convertCalls);
    assert.ok(afterVideoConverts > 0);

    // video -> image: local image renders with asset protocol; no camera.
    await page.evaluate(
      (path) => window.updatePanel({ mediaMode: "image", mediaFilePath: path }),
      managedImage
    );
    await page.evaluate((path) => window.updateLiveState({ mediaFilePath: path }), managedImage);
    await page.waitForSelector("img[src]", { state: "attached" });
    assert.equal(await page.locator("video").count(), 0);
    assert.match(await page.locator("img").getAttribute("src"), /media-101-0123456789abcdef0123456789abcdef\.png$/);
    assert.equal(await page.evaluate(() => window.__gumCalls), 1);
    assert.ok((await page.evaluate(() => window.__convertCalls)) > afterVideoConverts);

    // Empty local media shows concise guidance placeholder.
    await page.evaluate(() => window.updateLiveState({ mediaFilePath: "" }));
    await page.getByText("尚未选择虚拟形象图片 / 动图").waitFor();
    await page.evaluate(() => window.updatePanel({ mediaMode: "video" }));
    await page.getByText("尚未选择本地视频").waitFor();

    // Missing liveState path must NOT fall back to unvalidated settings path.
    const converts = await page.evaluate(() => window.__convertCalls);
    await page.evaluate(() =>
      window.updatePanel({ mediaMode: "video", mediaFilePath: "C:\\Demo\\AppLocalData\\replays\\private.mp4" })
    );
    await page.evaluate(() => window.updateLiveState(null));
    await page.waitForTimeout(40);
    assert.equal(
      await page.evaluate(() => window.__convertCalls),
      converts,
      "missing liveState path must never call convertFileSrc"
    );
    await page.getByText("请重新选择本地视频").waitFor();

    // Unmanaged directory and short-id filenames must also never reach convertFileSrc.
    await page.evaluate(() =>
      window.updateLiveState({ mediaFilePath: "C:/Demo/AppLocalData/replays/private.mp4" })
    );
    await page.waitForTimeout(40);
    assert.equal(await page.evaluate(() => window.__convertCalls), converts);
    await page.evaluate(() =>
      window.updateLiveState({ mediaFilePath: "C:/Demo/AppLocalData/cache/stream_overlay_media/media-1-a.mp4" })
    );
    await page.waitForTimeout(40);
    assert.equal(await page.evaluate(() => window.__convertCalls), converts);
    await page.getByText("请重新选择本地视频").waitFor();

    // Uppercase hex ID, relative path, and nested same-name dir all stay zero-call.
    for (const badPath of [
      "C:/Demo/AppLocalData/cache/stream_overlay_media/media-1-AB123456AB123456AB123456AB123456.mp4",
      "cache/stream_overlay_media/media-1-0123456789abcdef0123456789abcdef.mp4",
      "C:/Demo/AppLocalData/replays/cache/stream_overlay_media/media-1-0123456789abcdef0123456789abcdef.mp4",
    ]) {
      await page.evaluate((path) => window.updateLiveState({ mediaFilePath: path }), badPath);
      await page.waitForTimeout(30);
      assert.equal(
        await page.evaluate(() => window.__convertCalls),
        converts,
        `invalid live path must not call convertFileSrc: ${badPath}`
      );
      await page.getByText("请重新选择本地视频").waitFor();
    }
    // Canonical managed path renders normally.
    const canonicalPath =
      "C:/Demo/AppLocalData/cache/stream_overlay_media/media-1-0123456789abcdef0123456789abcdef.mp4";
    await page.evaluate((path) => window.updateLiveState({ mediaFilePath: path }), canonicalPath);
    await page.waitForSelector("video[src]");
    const canonicalSrc = await page.locator("video").getAttribute("src");
    assert.match(canonicalSrc, /media-1-0123456789abcdef0123456789abcdef\.mp4$/);
    assert.ok(
      (await page.evaluate(() => window.__convertCalls)) > converts,
      "valid managed path must render via convertFileSrc"
    );

    // off: compact card with zero media nodes.
    await page.evaluate(
      (path) => window.updatePanel({ mediaMode: "off", mediaFilePath: path }),
      managedVideo
    );
    await page.evaluate((path) => window.updateLiveState({ mediaFilePath: path }), managedVideo);
    await page.waitForTimeout(50);
    assert.equal(await page.locator("video").count(), 0);
    assert.equal(await page.locator("img").count(), 0);
    assert.equal(await page.getByText("尚未选择本地视频").count(), 0);
    assert.equal(await page.locator(".glass-panel").count(), 1);
  });});

test("detail restore calibration saves defaults and immediately refreshes rank badge preview", async () => {
  const fixture = `
    import React, { useState } from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import { StreamOverlayPluginDetail } from "./src/components/StreamOverlayPluginDetail";
    import { api, events } from "./src/lib/tauri";
    window.__patchStreams = [];
    window.__captures = 0;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: async () => ({ getTracks: () => [] }), enumerateDevices: async () => [] },
    });
    events.onStreamOverlayState = async () => () => {};
    const baseState = {
      enabled: true, mockMode: false, inGame: false, scene: "UNKNOWN", playerClass: "NEUTRAL",
      rankMode: "auto_capture", manualRank: 2009, manualRankLabel: "传说排名", statsScope: "session",
      wins: 0, losses: 0, ties: 0, winRate: 0, winStreak: 0,
      sessionWins: 0, sessionLosses: 0, sessionTies: 0, sessionStreak: 0,
      streamerName: "", tagline: "", rankBadgeDataUri: "data:image/png;base64,AA==", lastError: null,
    };
    api.getStreamOverlayState = async () => baseState;
    api.setStreamOverlayCameraProbe = async () => undefined;
    api.captureStreamOverlayRankBadge = async () => {
      window.__captures += 1;
      return baseState;
    };
    const initial = {
      streamOverlayEnabled: true,
      streamOverlay: {
        alwaysVisible: false, rankMode: "auto_capture", manualRank: 2009, manualRankLabel: "传说排名",
        rankCaptureX: 0.2, rankCaptureY: 0.6, rankCaptureSize: 0.2,
        statsScope: "session", streamerName: "", tagline: "",
        cardWidth: 356, opaqueBackground: true, mediaMode: "off", mediaFilePath: "", mediaFit: "cover",
        cameraEnabled: false, cameraMirror: true, cameraDeviceId: "", cameraAspect: "4:3",
      },
    };
    api.patchSettings = async (patch) => {
      window.__patchStreams.push(patch.streamOverlay);
      return {
        ...window.__settings,
        revision: (window.__settings.revision ?? 1) + 1,
        streamOverlay: { ...window.__settings.streamOverlay, ...(patch.streamOverlay ?? {}) },
      };
    };
    window.__settings = initial;
    function Harness() {
      const [settings, setSettings] = useState(initial);
      return (
        <StreamOverlayPluginDetail
          settings={settings}
          onSettingsChanged={(next) => { window.__settings = next; setSettings(next); }}
        />
      );
    }
    flushSync(() => createRoot(document.body).render(<Harness />));
  `;
  await withStreamOverlayBundle(fixture, async (page) => {
    await page.getByRole("button", { name: /恢复默认校准/ }).click();
    await page.waitForFunction(() => window.__captures === 1);
    const patches = await page.evaluate(() => window.__patchStreams);
    const joined = JSON.stringify(patches);
    assert.match(joined, /"rankCaptureX":0.002/);
    assert.match(joined, /"rankCaptureY":0.805/);
    assert.match(joined, /"rankCaptureSize":0.088/);
  });
});

test("LiveCardPanel bottom-anchors at 720p/1080p/1440p in all media states and drags smoothly", async () => {
  const fixture = `
    import React, { useState } from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import { LiveCardPanel } from "./src/overlay/LiveCardPanel";
    const layoutStyle = document.createElement("style");
    layoutStyle.textContent = \`
      .fixed { position: fixed; }
      .relative { position: relative; }
      .w-full { width: 100%; }
      .h-full { height: 100%; }
      .overflow-hidden { overflow: hidden; }
      .aspect-\\[4\\/3\\] { aspect-ratio: 4 / 3; }
      .aspect-video { aspect-ratio: 16 / 9; }
      .h-\\[84px\\] { height: 84px; }
      .w-\\[84px\\] { width: 84px; }
      .w-\\[92px\\] { width: 92px; }
    \`;
    document.head.appendChild(layoutStyle);
    window.__TAURI_INTERNALS__ = {
      convertFileSrc: (filePath) => "asset://" + filePath,
      invoke: async (cmd) => {
        if (cmd === "plugin:path|resolve_directory") return "C:/Demo/AppLocalData";
        return undefined;
      },
    };
    window.__gumCalls = 0;
    window.__moves = [];
    const fakeStream = { getTracks: () => [{ stop: () => {} }] };
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: async () => { window.__gumCalls += 1; return fakeStream; } },
    });
    Object.defineProperty(HTMLMediaElement.prototype, "srcObject", {
      configurable: true,
      get() { return this.__srcObject ?? null; },
      set(value) { this.__srcObject = value; },
    });
    HTMLMediaElement.prototype.play = () => Promise.resolve();
    const initialSettings = {
      streamOverlayEnabled: true,
      streamOverlay: {
        alwaysVisible: true,
        rankMode: "auto_capture",
        manualRank: 2009,
        manualRankLabel: "传说排名",
        rankCaptureX: 0.002,
        rankCaptureY: 0.805,
        rankCaptureSize: 0.088,
        statsScope: "session",
        streamerName: "",
        tagline: "",
        cardWidth: 356,
        opaqueBackground: true,
        mediaMode: "off",
        mediaFilePath: "",
        mediaFit: "cover",
        cameraEnabled: false,
        cameraMirror: false,
        cameraDeviceId: "",
        cameraAspect: "4:3",
      },
    };
    let updateSettings = null;
    let updateLive = null;
    function Harness() {
      const [settings, setSettings] = useState(initialSettings);
      const [liveState, setLiveState] = useState(null);
      const [layout, setLayout] = useState({ liveCard: { x: 8, y: -1 } });
      updateSettings = setSettings;
      updateLive = setLiveState;
      const controls = {
        layout,
        locked: false,
        positionLocked: false,
        scale: 1,
        onDragEnd: () => { window.__ends = (window.__ends ?? 0) + 1; },
        onMove: (key, pos) => {
          window.__moves.push([key, pos]);
          setLayout((prev) => ({ ...prev, [key]: pos }));
        },
      };
      return (
        <LiveCardPanel
          controls={controls}
          settings={settings}
          liveState={liveState}
          showGameplayPanels={true}
          overlayWindowVisible={true}
          managedMediaDir="C:/Demo/AppLocalData/cache/stream_overlay_media"
        />
      );
    }
    flushSync(() => createRoot(document.body).render(<Harness />));
    window.updatePanel = (patch) => {
      flushSync(() => updateSettings((prev) => ({
        ...prev,
        streamOverlay: { ...prev.streamOverlay, ...patch },
      })));
    };
    window.updateLiveState = (next) => {
      flushSync(() => updateLive(next));
    };
    window.measurePanel = () => {
      const el = document.querySelector(".opaque-panel") || document.querySelector(".glass-panel");
      const rect = el.getBoundingClientRect();
      return {
        top: rect.top,
        bottom: rect.bottom,
        height: rect.height,
        left: rect.left,
        innerHeight: window.innerHeight,
      };
    };
  `;
  await withStreamOverlayBundle(fixture, async (page) => {
    const viewports = [
      [1280, 720],
      [1920, 1080],
      [2560, 1440],
    ];
    const checkAllViewports = async (label) => {
      for (const [width, height] of viewports) {
        await page.setViewportSize({ width, height });
        await page.waitForTimeout(60);
        const m = await page.evaluate(() => window.measurePanel());
        assert.ok(m.top >= 0, `${label} ${height}p top must stay inside viewport: ${JSON.stringify(m)}`);
        assert.ok(m.bottom <= height + 0.5, `${label} ${height}p must not clip bottom: ${JSON.stringify(m)}`);
        assert.ok(
          Math.abs(m.bottom - (height - 8)) <= 2,
          `${label} ${height}p must hug bottom 8px: ${JSON.stringify(m)}`
        );
        assert.ok(Math.abs(m.left - 8) <= 1, `${label} ${height}p left must be 8px`);
      }
    };

    await checkAllViewports("off");

    await page.evaluate(() =>
      window.updatePanel({
        mediaMode: "video",
        mediaFilePath: "C:\\Demo\\AppLocalData\\cache\\stream_overlay_media\\media-100-0123456789abcdef0123456789abcdef.mp4",
      })
    );
    await page.evaluate(() =>
      window.updateLiveState({
        mediaFilePath: "C:\\Demo\\AppLocalData\\cache\\stream_overlay_media\\media-100-0123456789abcdef0123456789abcdef.mp4",
      })
    );
    await page.waitForSelector("video[src]");
    await checkAllViewports("video");

    await page.evaluate(() =>
      window.updatePanel({ mediaMode: "camera", cameraEnabled: true })
    );
    await page.evaluate(() => window.updateLiveState(null));
    await page.waitForSelector("video");
    await page.waitForFunction(() => window.__gumCalls === 1);
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.waitForTimeout(60);
    const cameraMeasure = await page.evaluate(() => window.measurePanel());
    assert.ok(Math.abs(cameraMeasure.bottom - (720 - 8)) <= 2, "camera state hugs bottom 8px");

    // Dragging a bottom-anchored panel switches smoothly to normal top coordinates.
    await page.evaluate(() => window.updatePanel({ mediaMode: "off", mediaFilePath: "", cameraEnabled: false }));
    await page.waitForTimeout(50);
    const box = await page.locator(".opaque-panel").boundingBox();
    assert.ok(box, "panel bounding box available");
    const startX = box.x + box.width / 2;
    const startY = box.y + 10;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX, startY - 20, { steps: 6 });
    await page.waitForFunction(() => document.querySelector(".opaque-panel").style.transform.startsWith("translate3d"));
    assert.equal(await page.evaluate(() => window.__moves.length), 0);
    const during = await page.locator(".opaque-panel").boundingBox();
    assert.ok(
      Math.abs(during.y - (box.y - 20)) <= 8,
      `drag start must not jump: before=${box.y}, during=${during.y}`
    );
    await page.mouse.move(startX + 40, startY + 20);
    await page.mouse.up();
    await page.waitForTimeout(30);
    const moves = await page.evaluate(() => window.__moves);
    assert.equal(moves.length, 1);
    assert.equal(await page.evaluate(() => window.__ends), 1);
    const final = await page.evaluate(() => window.measurePanel());
    assert.ok(final.bottom <= final.innerHeight + 0.5, "bottom edge must stay inside");
    const [key, pos] = moves[moves.length - 1];
    assert.equal(key, "liveCard");
    assert.ok(pos.y > 0, "dragged panel leaves bottom-anchored y<0 mode");
    const style = await page.locator(".opaque-panel").evaluate((el) => ({
      top: el.style.top,
      bottom: el.style.bottom,
      transformOrigin: el.style.transformOrigin,
    }));
    assert.ok(style.top.endsWith("px") && style.top !== "");
    assert.equal(style.bottom, "", "dragged panel uses top coordinates");
    assert.ok(
      style.transformOrigin === "top left" || style.transformOrigin === "left top",
      `dragged panel uses top-left transform origin, got ${style.transformOrigin}`
    );
  });
});

test("detail clear media failure shows error, keeps retry button and retries successfully", async () => {
  const fixture = `
    import React, { useState } from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import { StreamOverlayPluginDetail } from "./src/components/StreamOverlayPluginDetail";
    import { api, events } from "./src/lib/tauri";
    const mediaPath = "C:\\cache\\stream_overlay_media\\media-100-abcdef.png";
    window.__clearCalls = 0;
    window.__failClear = true;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: async () => ({ getTracks: () => [] }), enumerateDevices: async () => [] },
    });
    events.onStreamOverlayState = async () => () => {};
    const baseState = {
      enabled: true, mockMode: false, inGame: false, scene: "UNKNOWN", playerClass: "NEUTRAL",
      rankMode: "auto_capture", manualRank: 2009, manualRankLabel: "传说排名", statsScope: "session",
      wins: 0, losses: 0, ties: 0, winRate: 0, winStreak: 0,
      sessionWins: 0, sessionLosses: 0, sessionTies: 0, sessionStreak: 0,
      streamerName: "", tagline: "", rankBadgeDataUri: null, lastError: null,
    };
    api.getStreamOverlayState = async () => baseState;
    api.setStreamOverlayCameraProbe = async () => undefined;
    window.__settings = {
      revision: 1,
      streamOverlayEnabled: true,
      streamOverlay: {
        alwaysVisible: false, rankMode: "auto_capture", manualRank: 2009, manualRankLabel: "传说排名",
        rankCaptureX: 0.002, rankCaptureY: 0.805, rankCaptureSize: 0.088,
        statsScope: "session", streamerName: "", tagline: "",
        cardWidth: 356, opaqueBackground: true, mediaMode: "image", mediaFilePath: mediaPath, mediaFit: "cover",
        cameraEnabled: false, cameraMirror: true, cameraDeviceId: "", cameraAspect: "4:3",
      },
    };
    api.getSettings = async () => window.__settings;
    api.patchSettings = async (patch) => {
      window.__settings = {
        ...window.__settings,
        revision: (window.__settings.revision ?? 1) + 1,
        streamOverlay: { ...window.__settings.streamOverlay, ...(patch.streamOverlay ?? {}) },
      };
      return window.__settings;
    };
    api.clearStreamMediaFile = async () => {
      window.__clearCalls += 1;
      // Backend commits media_file_path="" before attempting disk cleanup.
      window.__settings = {
        ...window.__settings,
        revision: (window.__settings.revision ?? 1) + 1,
        streamOverlay: { ...window.__settings.streamOverlay, mediaFilePath: "" },
      };
      if (window.__failClear) throw new Error("磁盘清理被占用");
    };
    function Harness() {
      const [settings, setSettings] = useState(window.__settings);
      return (
        <StreamOverlayPluginDetail
          settings={settings}
          onSettingsChanged={(next) => { window.__settings = next; setSettings(next); }}
        />
      );
    }
    flushSync(() => createRoot(document.body).render(<Harness />));
  `;
  await withStreamOverlayBundle(fixture, async (page) => {
    await page.getByRole("button", { name: "清除媒体" }).click();
    await page.getByRole("alert").filter({ hasText: "清理媒体缓存失败" }).waitFor();
    const alertText = await page.getByRole("alert").innerText();
    assert.match(alertText, /请重试清理/);
    assert.equal(await page.getByText("已清除本地媒体缓存文件。").count(), 0);
    const retry = page.getByRole("button", { name: "重试清理" });
    assert.equal(await retry.isDisabled(), false, "retry button must stay enabled after failure");
    assert.equal(await page.evaluate(() => window.__clearCalls), 1);
    assert.equal(
      await page.evaluate(() => window.__settings.streamOverlay.mediaFilePath),
      "",
      "authoritative settings refreshed after backend committed clear"
    );

    await page.evaluate(() => { window.__failClear = false; });
    await retry.click();
    await page.getByText("已清除本地媒体缓存文件。").waitFor();
    await page.getByRole("button", { name: "清除媒体" }).waitFor();
    assert.equal(await page.evaluate(() => window.__clearCalls), 2);
    assert.equal(await page.getByRole("alert").count(), 0, "error cleared after successful retry");
  });
});

test("plugins page exposes the new native live overlay card in the 2-card grid", () => {
  const src = readFileSync("src/components/PluginsPage.tsx", "utf8");
  const start = src.indexOf("{/* Peer plugin selector cards */}");
  const end = src.indexOf("{/* Selected plugin detail panel */}");
  assert.ok(start >= 0 && end > start);
  const cards = src.slice(start, end);
  assert.match(cards, /grid grid-cols-1 gap-4 md:grid-cols-2/);
  assert.equal(cards.includes("AI 军师与战后复盘"), false);
  assert.equal(cards.includes("BrainCircuit"), false);
  assert.match(cards, /HearthPilot/);
  assert.match(cards, />\s*直播浮窗\s*</);
  assert.match(cards, /Native Overlay · Zero Port/);
  assert.match(cards, /\["原生浮窗", "零端口开销", "段位·战绩·镜头"\]/);
  assert.equal(cards.includes("直播间 UI（OBS 套件）"), false);
  assert.equal(cards.includes(["OBS", "Browser", "Source"].join(" ")), false);
  assert.equal((cards.match(/>\s*当前\s*</g) ?? []).length, 2);
  assert.equal((cards.match(/rounded-full border border-\[var\(--border\)\] bg-\[var\(--bg-subtle\)\] px-2 py-0\.5 text-\[10px\] font-medium text-\[var\(--text-secondary\)\]"/g) ?? []).length, 2);
  assert.equal(cards.includes("ring-2"), false);
  assert.equal(cards.includes("inset-y-0 left-0"), false);
  assert.equal(cards.includes("bg-[var(--accent)] text-white"), false);
  assert.match(src, /getStreamOverlayState\(\)/);
  assert.match(src, /events\.onStreamOverlayState/);
  assert.match(src, /resolveStreamOverlayBadge\(streamState, streamEnabled\)/);
  assert.match(src, /onStateChange=\{setStreamState\}/);
  assert.match(src, /const enabledCount = \[hpEnabled, streamEnabled\]\.filter\(Boolean\)\.length;/);
  assert.match(src, /setSelected\(PLUGIN_TAB_HP\);\s*\}\s*\}, \[settings, selected, hpEnabled, streamEnabled\]\);/);
  assert.equal(src.includes("PLUGIN_TAB_AI"), false);
  assert.equal(src.includes("getStreamOverlay" + "Status"), false);
  assert.equal(src.includes("StreamOverlay" + "Status"), false);
});

test("tauri client exposes exactly the new native command/event surface", () => {
  const src = readFileSync("src/lib/tauri.ts", "utf8");
  assert.match(src, /getStreamOverlayState: \(\) =>\s*invoke<StreamOverlayState>\("get_stream_overlay_state"\)/);
  assert.match(src, /resetStreamOverlaySession: \(\) =>\s*invoke<StreamOverlayState>\("reset_stream_overlay_session"\)/);
  assert.match(src, /setStreamOverlayMockMode: \(enabled: boolean\) =>\s*invoke<StreamOverlayState>\("set_stream_overlay_mock_mode", \{ enabled \}\)/);
  assert.match(src, /captureStreamOverlayRankBadge: \(\) =>\s*invoke<StreamOverlayState>\("capture_stream_overlay_rank_badge"\)/);
  assert.match(src, /setStreamOverlayCameraProbe: \(active: boolean\) =>\s*invoke<void>\("set_stream_overlay_camera_probe", \{ active \}\)/);
  assert.match(src, /pickStreamMediaFile: \(kind: string\) =>\s*invoke<string \| null>\("pick_stream_media_file", \{ kind \}\)/);
  assert.match(src, /importStreamMediaFile: \(kind: string, sourcePath: string\) =>\s*invoke<string>\("import_stream_media_file", \{ kind, sourcePath \}\)/);
  assert.match(src, /clearStreamMediaFile: \(\) => invoke<void>\("clear_stream_media_file"\)/);
  assert.match(src, /onStreamOverlayState:[\s\S]{0,200}listen<StreamOverlayState>\("stream-overlay-state-updated"/);
  assert.equal(src.includes("get_stream_overlay_status"), false);
  assert.equal(src.includes("StreamOverlay" + "Status"), false);

  const types = readFileSync("src/types/tracker.ts", "utf8");
  assert.match(types, /export interface StreamOverlayConfig/);
  const nativeStateStart = types.indexOf("export interface StreamOverlayState");
  const nativeStateEnd = types.indexOf("export interface AppSettings", nativeStateStart);
  const nativeState = types.slice(nativeStateStart, nativeStateEnd);
  assert.equal(/\n\s*baseUrl\??:/.test(nativeState), false);
  assert.equal(nativeState.includes("boundPort"), false);
  assert.match(types, /rankBadgeDataUri\?: string \| null;/);
  assert.match(types, /liveCard\?: PanelPosition;/);
  assert.equal(types.includes("StreamOverlay" + "Status"), false);
  assert.equal(types.includes("boundPort"), false);
});

test("backend has zero local HTTP/SSE server remnants and keeps hardened native capture", () => {
  const rust = readFileSync("src-tauri/src/stream_overlay.rs", "utf8");
  const detail = readFileSync("src/components/StreamOverlayPluginDetail.tsx", "utf8");
  const lib = readFileSync("src/lib/streamOverlay.ts", "utf8");
  for (const text of [rust, detail, lib]) {
    assert.equal(text.includes(FORBIDDEN_SERVER), false);
    assert.equal(text.includes(FORBIDDEN_ROUTE), false);
    assert.equal(text.includes("287" + "65"), false);
    assert.equal(text.includes("287" + "85"), false);
    assert.equal(text.includes(["text", "event-stream"].join("/")), false);
    assert.equal(text.includes(["HTTP", "1.1"].join("/")), false);
  }
  for (const removedField of ["pub port:", "pub theme:", "pub announcements:", "pub middle_slot_mode:"]) {
    assert.equal(rust.includes(removedField), false, `legacy field ${removedField}`);
  }
  assert.equal(rust.includes("deny_unknown_fields"), false);
  assert.equal(rust.includes("hyper"), false);
  assert.equal(rust.includes("inner" + "HTML"), false);
  for (const required of [
    "pub struct StreamOverlayConfig",
    "pub struct StreamOverlayState",
    "rank_badge_data_uri",
    "data:image/png;base64,",
    "stream-overlay-state-updated",
    "evaluate_webview_permission",
    "PermissionKind::Camera",
    "PermissionResponse::Deny",
    "pub fn is_own_webview_origin",
    "pub fn compute_rank_capture_region",
    "-> Option<(i64, i64, usize)>",
    "is_managed_media_filename",
    "validate_managed_media_path",
    "sanitize_stream_overlay_media_path",
    "cleanup_replaced_managed_media",
    "is_managed_media_filename",
    "32",
    "stream_overlay_media",
    "extract_rank_region_from_bgra",
    "validate_stream_media_file",
    "import_stream_media_to_cache",
    "clear_stream_media_cache",
    "pick_and_import_stream_media",
    "GetOpenFileNameW",
    "media_mode",
    "card_width",
    "opaque_background",
    "if width < 16 || height < 16",
    "drop(selected);",
    "print_window(hwnd, mem_dc.0, 3)",
    "GetDIBits",
    "BitBlt",
    "encode_png_rgb",
    "encode_png_rgba",
    "encode_png_data_uri",
    "AtomicBool",
    "is_enabled",
    "RANK_CAPTURE_INTERVAL_MS: u64 = 2500",
    "live.in_game",
    "!live.mock_mode",
  ]) {
    assert.ok(rust.includes(required), `backend should contain ${required}`);
  }
  assert.ok((rust.match(/drop\(selected\);/g) ?? []).length >= 2);
  // State payload struct only exposes sanitized fields.
  const stateStart = rust.indexOf("pub struct StreamOverlayState");
  const stateEnd = rust.indexOf("impl Default for StreamOverlayState");
  const stateStruct = rust.slice(stateStart, stateEnd);
  for (const forbidden of ["player_name", "opponent_name", "email", "api_key", "mulligan", "discover", "ai_advisor"]) {
    assert.equal(stateStruct.includes(forbidden), false, `state must not expose ${forbidden}`);
  }
  assert.match(stateStruct, /pub media_file_path: String/);
  assert.equal((stateStruct.match(/_path/g) ?? []).length, 1, "only managed media_file_path may be exposed");
});

test("native integration hooks, permissions, profiles and overlay visibility are wired", () => {
  const rust = readFileSync("src-tauri/src/stream_overlay.rs", "utf8");
  const lib = readFileSync("src-tauri/src/lib.rs", "utf8");
  const pending = readFileSync("src-tauri/src/pending.rs", "utf8");
  const settings = readFileSync("src-tauri/src/commands/settings.rs", "utf8");
  const profiles = readFileSync("src-tauri/src/overlay_profiles.rs", "utf8");
  const background = readFileSync("src-tauri/src/background/overlay.rs", "utf8");

  assert.match(lib, /\.on_permission_request\(\|webview, kind\| \{/);
  assert.match(lib, /evaluate_webview_permission_with_dev\(/);
  assert.match(lib, /cfg!\(debug_assertions\)/);
  assert.match(lib, /state\.stream_overlay\.attach_app\(/);
  assert.match(lib, /StreamOverlayManager::new\(\s*stream_overlay_config,\s*storage,\s*\)/);
  assert.match(lib, /if self\.stream_overlay\.is_enabled\(\)\s*\{\s*self\.stream_overlay\.sync_game\(&snap\);/);
  assert.match(lib, /commands::stream_overlay::get_stream_overlay_state/);
  assert.match(lib, /commands::stream_overlay::reset_stream_overlay_session/);
  assert.match(lib, /commands::stream_overlay::set_stream_overlay_mock_mode/);
  assert.match(lib, /commands::stream_overlay::capture_stream_overlay_rank_badge/);
  assert.match(lib, /commands::stream_overlay::set_stream_overlay_camera_probe/);
  assert.match(pending, /if state\.stream_overlay\.is_enabled\(\)\s*\{\s*state\.stream_overlay\.record_match\(&rec\);/);
  assert.match(settings, /state\s*\n?\s*\.stream_overlay\s*\n?\s*\.apply_settings\(merged\.stream_overlay_enabled, &merged\.stream_overlay\);/);
  assert.match(settings, /seed_stream_overlay_snapshot\(&state\)\.await/);
  assert.ok((settings.match(/seed_stream_overlay_snapshot\(&state\)\.await/g) ?? []).length >= 3);
  assert.match(profiles, /stream_overlay_enabled: Option<bool>/);
  assert.match(profiles, /stream_overlay_enabled: Some\(settings\.stream_overlay_enabled\)/);
  assert.match(profiles, /if let Some\(enabled\) = self\.stream_overlay_enabled/);
  assert.match(background, /show_live_card_standalone = stream_overlay_enabled/);
  assert.match(background, /stream_overlay_always_visible \|\| stream_overlay_mock/);
  assert.match(background, /show_fps_standalone\s*[\s\S]{0,140}show_live_card_standalone/);
  // Commands return the new native state and probe command is registered.
  const cmd = readFileSync("src-tauri/src/commands/stream_overlay.rs", "utf8");
  assert.match(cmd, /get_stream_overlay_state/);
  assert.match(cmd, /set_stream_overlay_camera_probe/);
  assert.match(cmd, /StreamOverlayState/);
  assert.equal(cmd.includes("StreamOverlay" + "Status"), false);
  // Permission helper source remains present with strict deny branches.
  assert.match(rust, /if !matches!\(kind, PermissionKind::Camera\)\s*\{\s*return PermissionResponse::Deny;/);
  assert.match(rust, /"overlay" =>[\s\S]{0,180}PermissionResponse::Allow[\s\S]{0,80}PermissionResponse::Deny/);
  assert.match(rust, /"main" =>[\s\S]{0,200}camera_probe_allowed \|\| settings_allow/);
  assert.match(lib, /settings\.stream_overlay\.media_mode == "camera"/);
  assert.match(rust, /STREAM_OVERLAY_MEDIA_MODES/);
  assert.match(cmd, /pick_stream_media_file/);
  assert.match(cmd, /import_stream_media_file/);
  assert.match(cmd, /clear_stream_media_file/);
  assert.match(rust, /_ => PermissionResponse::Deny/);
});
