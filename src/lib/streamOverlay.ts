// Pure helpers for the native in-game "直播浮窗" plugin. There is intentionally
// no local HTTP server, browser-source URL builder or port configuration here:
// the live card is a native transparent overlay panel rendered by HearthLens.
import type {
  StreamOverlayCameraAspect,
  StreamOverlayConfig,
  StreamOverlayMediaFit,
  StreamOverlayMediaMode,
  StreamOverlayState,
} from "../types/tracker";

export const STREAM_OVERLAY_RANK_MODES = ["auto_capture", "manual"] as const;
export const STREAM_OVERLAY_STATS_SCOPES = ["session", "today", "active_deck"] as const;
export const STREAM_OVERLAY_CAMERA_ASPECTS: StreamOverlayCameraAspect[] = ["4:3", "16:9"];
export const STREAM_OVERLAY_MEDIA_MODES: StreamOverlayMediaMode[] = ["off", "camera", "video", "image"];
export const STREAM_OVERLAY_MEDIA_FIT_OPTIONS: Array<{
  id: StreamOverlayMediaFit;
  label: string;
}> = [
  { id: "cover", label: "铺满裁剪" },
  { id: "contain", label: "完整显示" },
];

export const STREAM_OVERLAY_SCOPE_OPTIONS: Array<{
  id: "session" | "today" | "active_deck";
  label: string;
}> = [
  { id: "session", label: "本场" },
  { id: "today", label: "今日" },
  { id: "active_deck", label: "当前卡组" },
];

export const STREAM_OVERLAY_SCOPE_LABELS: Record<string, string> = {
  session: "本场",
  today: "今日",
  active_deck: "当前卡组",
};

export const STREAM_OVERLAY_ASPECT_OPTIONS: Array<{
  id: StreamOverlayCameraAspect;
  label: string;
}> = [
  { id: "4:3", label: "4:3 标准" },
  { id: "16:9", label: "16:9 宽屏" },
];

export const DEFAULT_STREAM_OVERLAY_CONFIG: StreamOverlayConfig = {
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
};

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, numeric));
}

function truncateChars(raw: unknown, max: number): string {
  return Array.from(typeof raw === "string" ? raw : "").slice(0, max).join("");
}

function normalizeChoice<T extends string>(
  raw: unknown,
  allowed: readonly T[],
  fallback: T
): T {
  const value = typeof raw === "string" ? raw.trim() : "";
  return (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

export function normalizeStreamOverlayConfig(
  raw: Partial<StreamOverlayConfig> | null | undefined
): StreamOverlayConfig {
  const input = raw && typeof raw === "object" ? raw : {};
  const manualRank = Math.round(
    clampNumber(input.manualRank, 1, 99999, DEFAULT_STREAM_OVERLAY_CONFIG.manualRank)
  );
  const manualRankLabel =
    truncateChars(
      typeof input.manualRankLabel === "string" ? input.manualRankLabel.trim() : "",
      20
    ) || DEFAULT_STREAM_OVERLAY_CONFIG.manualRankLabel;
  const streamerName = truncateChars(
    typeof input.streamerName === "string" ? input.streamerName.trim() : "",
    24
  );
  const tagline = truncateChars(
    typeof input.tagline === "string" ? input.tagline.trim() : "",
    48
  );
  const cameraDeviceId = truncateChars(
    typeof input.cameraDeviceId === "string" ? input.cameraDeviceId.trim() : "",
    256
  );
  const rawMediaMode =
    typeof input.mediaMode === "string" ? input.mediaMode.trim() : "";
  const mediaMode = rawMediaMode
    ? normalizeChoice(rawMediaMode, STREAM_OVERLAY_MEDIA_MODES, "off")
    : input.cameraEnabled === true
      ? "camera"
      : "off";
  const rawMediaPath =
    typeof input.mediaFilePath === "string" ? input.mediaFilePath.trim() : "";
  const mediaFilePath = /[\u0000-\u001f\u007f]/.test(rawMediaPath)
    ? ""
    : truncateChars(rawMediaPath, 1024);
  return {
    alwaysVisible: typeof input.alwaysVisible === "boolean" ? input.alwaysVisible : false,
    rankMode: normalizeChoice(input.rankMode, STREAM_OVERLAY_RANK_MODES, "auto_capture"),
    manualRank,
    manualRankLabel,
    rankCaptureX: clampNumber(
      input.rankCaptureX,
      -0.05,
      0.4,
      DEFAULT_STREAM_OVERLAY_CONFIG.rankCaptureX
    ),
    rankCaptureY: clampNumber(
      input.rankCaptureY,
      0.5,
      0.98,
      DEFAULT_STREAM_OVERLAY_CONFIG.rankCaptureY
    ),
    rankCaptureSize: clampNumber(
      input.rankCaptureSize,
      0.04,
      0.25,
      DEFAULT_STREAM_OVERLAY_CONFIG.rankCaptureSize
    ),
    statsScope: normalizeChoice(
      input.statsScope,
      STREAM_OVERLAY_STATS_SCOPES,
      "session"
    ),
    streamerName,
    tagline,
    cardWidth: Math.round(
      clampNumber(
        input.cardWidth,
        240,
        440,
        DEFAULT_STREAM_OVERLAY_CONFIG.cardWidth
      )
    ),
    opaqueBackground:
      typeof input.opaqueBackground === "boolean" ? input.opaqueBackground : true,
    mediaMode,
    mediaFilePath,
    mediaFit: normalizeChoice(input.mediaFit, ["cover", "contain"], "cover"),
    cameraEnabled: mediaMode === "camera",
    cameraMirror: typeof input.cameraMirror === "boolean" ? input.cameraMirror : true,
    cameraDeviceId,
    cameraAspect: normalizeChoice(
      input.cameraAspect,
      STREAM_OVERLAY_CAMERA_ASPECTS,
      "4:3"
    ),
  };
}

export function resolveStreamOverlayScopeLabel(scope: string | null | undefined): string {
  return STREAM_OVERLAY_SCOPE_LABELS[String(scope ?? "session")] ?? "本场";
}

export function formatStreamSessionRecord(
  session: { wins: number; losses: number; ties?: number } | null | undefined
): string {
  const wins = Math.max(0, Math.trunc(Number(session?.wins) || 0));
  const losses = Math.max(0, Math.trunc(Number(session?.losses) || 0));
  const ties = Math.max(0, Math.trunc(Number(session?.ties) || 0));
  return ties > 0 ? `${wins}胜 - ${losses}负 - ${ties}平` : `${wins}胜 - ${losses}负`;
}

export function formatStreamWinRate(winRate: number | null | undefined): string {
  const value = Number(winRate);
  if (!Number.isFinite(value)) return "0%";
  return `${Math.round(Math.max(0, Math.min(100, value)))}%`;
}

export function formatStreamRankLabel(rank: number | null | undefined): string {
  const safe = Math.trunc(Number(rank) || 1);
  return `#${Math.max(1, Math.min(99999, safe))}`;
}

export function cameraAspectClass(aspect: string | null | undefined): string {
  return String(aspect ?? "4:3") === "16:9" ? "aspect-video" : "aspect-[4/3]";
}

export interface OverlayVisibilityBridge {
  getOverlayVisible: () => Promise<boolean>;
  onOverlayVisibilityChanged: (cb: (visible: boolean) => void) => Promise<() => void>;
}

/**
 * Subscribe to real-time overlay window visibility BEFORE querying the initial
 * value. Any event received while the initial query is in flight wins over the
 * late query reply; cleanup always resets visibility to false and unlistens.
 */
export function subscribeOverlayVisibility(
  bridge: OverlayVisibilityBridge,
  onVisible: (visible: boolean) => void
): () => void {
  let active = true;
  let unlistenFn: (() => void) | null = null;
  let eventReceived = false;
  const registered = bridge
    .onOverlayVisibilityChanged((visible) => {
      if (!active) return;
      eventReceived = true;
      onVisible(Boolean(visible));
    })
    .then((fn) => {
      if (!active) {
        fn();
        return;
      }
      unlistenFn = fn;
      // Only query the initial visibility after the realtime listener is registered.
      return bridge.getOverlayVisible().then((visible) => {
        if (active && !eventReceived) onVisible(Boolean(visible));
      });
    })
    .catch(() => {
      // Registration or query failure keeps the overlay hidden and never leaks rejections.
      if (active) onVisible(false);
    });
  return () => {
    active = false;
    onVisible(false);
    if (unlistenFn) {
      const fn = unlistenFn;
      unlistenFn = null;
      fn();
    }
    void registered;
  };
}

const MANAGED_MEDIA_FILE_RE =
  /^media-\d+-[0-9a-f]{32}\.(mp4|webm|png|jpg|jpeg|webp|gif)$/;

/**
 * Frontend defense-in-depth validation for local media paths received from the
 * backend: must be an absolute path directly inside the trusted backend-derived
 * `<appLocalDataDir>/cache/stream_overlay_media` directory, use a strict lowercase
 * managed filename, and match the current media_mode extension.
 */
export function isDisplayableMediaPath(
  mode: string | null | undefined,
  rawPath: string | null | undefined,
  managedMediaDir: string | null | undefined
): boolean {
  if (mode !== "video" && mode !== "image") return false;
  if (typeof rawPath !== "string" || typeof managedMediaDir !== "string") return false;
  const trimmed = rawPath.trim();
  const dirRaw = managedMediaDir.trim();
  if (!trimmed || !dirRaw) return false;
  if (/[\u0000-\u001f\u007f]/.test(trimmed) || /[\u0000-\u001f\u007f]/.test(dirRaw)) {
    return false;
  }
  const rawNormalized = trimmed.replace(/\\/g, "/");
  const dirNormalized = dirRaw.replace(/\\/g, "/").replace(/\/+$/, "");
  const isAbsolute = (value: string) =>
    /^[A-Za-z]:\//.test(value) || value.startsWith("/");
  if (!isAbsolute(rawNormalized) || !isAbsolute(dirNormalized)) return false;
  const rawSegments = rawNormalized.split("/");
  const dirSegments = dirNormalized.split("/");
  if (
    rawSegments.some((segment) => segment === "." || segment === "..") ||
    dirSegments.some((segment) => segment === "." || segment === "..")
  ) {
    return false;
  }
  const pathNoTrail = rawNormalized.replace(/\/+$/, "");
  const lastSlash = pathNoTrail.lastIndexOf("/");
  if (lastSlash <= 0) return false;
  const fileName = pathNoTrail.slice(lastSlash + 1);
  const parentDir = pathNoTrail.slice(0, lastSlash);
  if (!MANAGED_MEDIA_FILE_RE.test(fileName)) return false;
  const ext = fileName.slice(fileName.lastIndexOf(".") + 1);
  const allowed =
    mode === "video" ? ["mp4", "webm"] : ["png", "jpg", "jpeg", "webp", "gif"];
  if (!allowed.includes(ext)) return false;
  const windowsAbsolute = /^[A-Za-z]:\//.test(parentDir);
  if (windowsAbsolute) {
    if (!/^[A-Za-z]:\//.test(dirNormalized)) return false;
    return parentDir.toLowerCase() === dirNormalized.toLowerCase();
  }
  return parentDir === dirNormalized;
}

export type LiveCardRankDisplay = "badge" | "number" | "waiting";

export function resolveLiveCardRankDisplay(
  rankMode: string | null | undefined,
  mockMode: boolean,
  hasRankBadge: boolean
): LiveCardRankDisplay {
  if (rankMode === "auto_capture" && hasRankBadge && !mockMode) return "badge";
  if (rankMode === "manual" || mockMode) return "number";
  return "waiting";
}

export type StreamOverlayBadgeTone = "ok" | "warn" | "err" | "off";

export function resolveStreamOverlayBadge(
  state?: StreamOverlayState | null,
  enabled?: boolean
): { text: string; tone: StreamOverlayBadgeTone; dotClass: string } {
  if (state?.mockMode) {
    return { text: "模拟演示中", tone: "ok", dotClass: "bg-emerald-500" };
  }
  if (state?.lastError) {
    return { text: "抓帧异常", tone: "err", dotClass: "bg-rose-500" };
  }
  const isEnabled = state ? state.enabled : Boolean(enabled);
  if (isEnabled) {
    return { text: "已开启", tone: "ok", dotClass: "bg-emerald-500" };
  }
  return { text: "未启用", tone: "off", dotClass: "bg-slate-400" };
}

export function describeCameraError(error: unknown): string {
  const name =
    error && typeof error === "object" && "name" in error
      ? String((error as { name?: unknown }).name ?? "")
      : "";
  switch (name) {
    case "NotAllowedError":
    case "PermissionDeniedError":
    case "SecurityError":
      return "摄像头权限被拒绝，请在系统隐私设置中允许 HearthLens 访问摄像头后重试。";
    case "NotReadableError":
    case "TrackStartError":
    case "AbortError":
      return "摄像头可能被 OBS 等其他软件占用，可改选虚拟摄像头或关闭占用后重试。";
    case "NotFoundError":
    case "DevicesNotFoundError":
      return "未检测到可用摄像头，请检查设备连接或刷新设备列表。";
    case "OverconstrainedError":
    case "ConstraintNotSatisfiedError":
      return "所选摄像头不支持当前请求的画幅或参数，请切换设备或画幅后重试。";
    default:
      return "无法打开摄像头，请检查设备连接、权限与占用情况后重试。";
  }
}

export function stopMediaStreamTracks(
  stream: Pick<MediaStream, "getTracks"> | null | undefined
): number {
  if (!stream || typeof stream.getTracks !== "function") return 0;
  let stopped = 0;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore already-ended tracks; hardware release is best-effort idempotent.
    }
    stopped++;
  }
  return stopped;
}

export function buildCameraDeviceOptions(
  devices: ReadonlyArray<Pick<MediaDeviceInfo, "deviceId" | "kind" | "label">> | null | undefined
): Array<{ value: string; label: string }> {
  const options = [{ value: "", label: "默认摄像头（自动）" }];
  const seen = new Set<string>([""]);
  let videoIndex = 0;
  for (const device of devices ?? []) {
    if (!device || device.kind !== "videoinput") continue;
    const id = String(device.deviceId ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    videoIndex += 1;
    const label = String(device.label ?? "").trim() || `摄像头 ${videoIndex}`;
    options.push({ value: id, label });
  }
  return options;
}
