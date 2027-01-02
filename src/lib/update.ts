import type { AppSettings, AppUpdateProgress, UpdateCheckResult } from "../types/tracker.ts";

/** Exact match between a release version (no leading v) and the ignored version. */
export function isUpdateVersionIgnored(
  latestVersion?: string | null,
  ignoredVersion?: string | null
): boolean {
  const latest = (latestVersion ?? "").trim();
  const ignored = (ignoredVersion ?? "").trim();
  return Boolean(latest && ignored && latest === ignored);
}

/** Startup / auto-check gate: settings loaded, not yet triggered, auto-check enabled. */
export function shouldAutoCheckUpdates(
  settings: Pick<AppSettings, "autoCheckUpdates"> | null | undefined,
  alreadyTriggered: boolean
): boolean {
  return Boolean(settings && !alreadyTriggered && settings.autoCheckUpdates !== false);
}

/** Main-window top update bar visibility (hidden during first-launch onboarding). */
export function shouldShowUpdateBanner(
  info: Pick<UpdateCheckResult, "hasUpdate" | "latestVersion"> | null | undefined,
  ignoredVersion: string | null | undefined,
  showFirstLaunchWizard: boolean
): boolean {
  return Boolean(
    info?.hasUpdate &&
      info.latestVersion &&
      !isUpdateVersionIgnored(info.latestVersion, ignoredVersion) &&
      !showFirstLaunchWizard
  );
}

/** Sidebar "About" dot visibility: any non-ignored newer release. */
export function shouldShowUpdateDot(
  info: Pick<UpdateCheckResult, "hasUpdate" | "latestVersion"> | null | undefined,
  ignoredVersion: string | null | undefined
): boolean {
  return Boolean(
    info?.hasUpdate &&
      info.latestVersion &&
      !isUpdateVersionIgnored(info.latestVersion, ignoredVersion)
  );
}

export function formatUpdateSize(bytes?: number | null): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export function formatUpdatePublishedAt(raw?: string | null): string {
  const text = (raw ?? "").trim();
  if (!text) return "";
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) return text;
  return date.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

/**
 * Convert a backend/IPC update-check failure into a gentle Chinese message.
 * Never leaks URLs, domains or internal stack traces into the UI.
 */
export function friendlyUpdateError(err: unknown): string {
  const raw =
    typeof err === "string"
      ? err
      : err instanceof Error
        ? err.message
        : "";
  const text = raw.replace(/\s+/g, " ").trim();
  if (!text) return "检查更新失败，请稍后重试";
  if (
    /https?:\/\/|data\.hearthlens\.cn|workers\.dev|github\.com|stack backtrace|panicked/i.test(text) ||
    !/[\u4e00-\u9fff]/.test(text)
  ) {
    return "检查更新失败，请稍后重试";
  }
  return text;
}

export interface UpdateCheckSchedulerOptions {
  check: () => Promise<UpdateCheckResult>;
  onResult?: (info: UpdateCheckResult) => void;
  delayMs?: number;
  setTimer?: (callback: () => void, ms: number) => number;
  clearTimer?: (id: number) => void;
}

export interface UpdateCheckScheduler {
  /** Arm the one-shot startup check (idempotent per session). */
  scheduleStartup: (autoCheckEnabled: boolean) => void;
  /** Track the latest auto-check setting; disabling cancels a pending timer. */
  setAutoCheckEnabled: (enabled: boolean) => void;
  /** Manual check: cancels any pending startup timer and shares an in-flight request. */
  checkManually: () => Promise<UpdateCheckResult>;
  /** Clear any pending startup timer on unmount. */
  dispose: () => void;
  isStartupConsumed: () => boolean;
  hasPendingStartupTimer: () => boolean;
}

const defaultSetTimer = (callback: () => void, ms: number): number =>
  Number(globalThis.setTimeout(callback, ms));

const defaultClearTimer = (id: number): void => {
  globalThis.clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
};

/**
 * Coordinate the one-shot startup update check with manual checks from the
 * About page. Guarantees:
 * - only one in-flight request; manual checks share it (and receive its error);
 * - a manual check cancels the pending 3000ms startup timer and consumes startup;
 * - disabling auto-check cancels a pending timer and is re-checked right before
 *   the timer callback fires;
 * - results are applied monotonically so a stale response can never overwrite a
 *   newer one;
 * - startup failures are silent (the caller attaches no error UI).
 */
export function createUpdateCheckScheduler(
  options: UpdateCheckSchedulerOptions
): UpdateCheckScheduler {
  const delayMs = options.delayMs ?? 3000;
  const setTimer = options.setTimer ?? defaultSetTimer;
  const clearTimer = options.clearTimer ?? defaultClearTimer;
  let startupConsumed = false;
  let autoCheckEnabled = true;
  let timerId: number | null = null;
  let timerGeneration = 0;
  let disposed = false;
  let inFlight: Promise<UpdateCheckResult> | null = null;
  let nextSeq = 0;
  let latestStartedSeq = 0;
  let lastAppliedSeq = 0;

  const clearPendingTimer = () => {
    timerGeneration += 1;
    if (timerId !== null) {
      clearTimer(timerId);
      timerId = null;
    }
  };

  const startCheck = (): Promise<UpdateCheckResult> => {
    if (inFlight) return inFlight;
    const requestSeq = ++nextSeq;
    latestStartedSeq = requestSeq;
    let base: Promise<UpdateCheckResult>;
    try {
      base = Promise.resolve(options.check());
    } catch (err) {
      base = Promise.reject(err);
    }
    let tracked: Promise<UpdateCheckResult>;
    tracked = base
      .then((info) => {
        if (
          !disposed &&
          requestSeq === latestStartedSeq &&
          requestSeq > lastAppliedSeq
        ) {
          lastAppliedSeq = requestSeq;
          options.onResult?.(info);
        }
        return info;
      })
      .finally(() => {
        if (inFlight === tracked) inFlight = null;
      });
    inFlight = tracked;
    return tracked;
  };

  return {
    scheduleStartup(autoCheckEnabledInitial: boolean) {
      if (startupConsumed) return;
      disposed = false;
      startupConsumed = true;
      autoCheckEnabled = autoCheckEnabledInitial;
      if (!autoCheckEnabled) return;
      const generation = ++timerGeneration;
      timerId = setTimer(() => {
        if (generation !== timerGeneration) return;
        timerId = null;
        if (disposed || !autoCheckEnabled) return;
        // Startup failures stay strictly silent.
        void startCheck().catch(() => {});
      }, delayMs);
    },
    setAutoCheckEnabled(enabled: boolean) {
      autoCheckEnabled = enabled;
      if (!enabled) clearPendingTimer();
    },
    checkManually() {
      clearPendingTimer();
      startupConsumed = true;
      disposed = false;
      return startCheck();
    },
    dispose() {
      disposed = true;
      clearPendingTimer();
    },
    isStartupConsumed() {
      return startupConsumed;
    },
    hasPendingStartupTimer() {
      return timerId !== null;
    },
  };
}

export const IDLE_APP_UPDATE_PROGRESS: AppUpdateProgress = {
  phase: "idle",
  downloadedBytes: 0,
  totalBytes: 0,
  percent: 0,
  version: null,
  error: null,
  seq: 0,
  transactionId: 0,
};

export function normalizeAppUpdateProgress(raw: unknown): AppUpdateProgress {
  const value = (raw ?? {}) as Partial<AppUpdateProgress>;
  const phase =
    typeof value.phase === "string" && value.phase.trim()
      ? value.phase
      : "idle";
  const downloadedBytes =
    typeof value.downloadedBytes === "number" && Number.isFinite(value.downloadedBytes)
      ? Math.max(0, value.downloadedBytes)
      : 0;
  const totalBytes =
    typeof value.totalBytes === "number" && Number.isFinite(value.totalBytes)
      ? Math.max(0, value.totalBytes)
      : 0;
  const rawPercent =
    typeof value.percent === "number" && Number.isFinite(value.percent)
      ? value.percent
      : computeUpdatePercent(downloadedBytes, totalBytes);
  const seq =
    typeof value.seq === "number" && Number.isFinite(value.seq) && value.seq >= 0
      ? Math.floor(value.seq)
      : 0;
  const transactionId =
    typeof value.transactionId === "number" &&
    Number.isFinite(value.transactionId) &&
    value.transactionId >= 0
      ? Math.floor(value.transactionId)
      : 0;
  return {
    phase,
    downloadedBytes,
    totalBytes,
    percent: Math.min(100, Math.max(0, rawPercent)),
    version: typeof value.version === "string" ? value.version : null,
    error: typeof value.error === "string" && value.error.trim() ? value.error : null,
    seq,
    transactionId,
  };
}

/**
 * Monotonic progress merge: reject out-of-order/older snapshots and events so
 * a lagging downloading snapshot can never revert an authoritative cancelled
 * or ready state.
 */
export function mergeAppUpdateProgress(
  current: AppUpdateProgress | null | undefined,
  incoming: unknown
): AppUpdateProgress {
  const next = normalizeAppUpdateProgress(incoming);
  const currentNormalized = current
    ? normalizeAppUpdateProgress(current)
    : { ...IDLE_APP_UPDATE_PROGRESS };
  if (next.seq < currentNormalized.seq) {
    return currentNormalized;
  }
  return next;
}

export function computeUpdatePercent(downloadedBytes: number, totalBytes: number): number {
  if (!Number.isFinite(downloadedBytes) || !Number.isFinite(totalBytes) || totalBytes <= 0) {
    return 0;
  }
  return Math.min(100, Math.max(0, (downloadedBytes / totalBytes) * 100));
}

export function canStartAutoUpdate(progress: Pick<AppUpdateProgress, "phase"> | null | undefined): boolean {
  const phase = progress?.phase ?? "idle";
  return phase !== "downloading" && phase !== "verifying" && phase !== "applying";
}

export function canApplyAutoUpdate(
  progress: Pick<AppUpdateProgress, "phase"> | null | undefined,
  isInGame: boolean,
  isRecording: boolean
): boolean {
  return (progress?.phase ?? "idle") === "ready" && !isInGame && !isRecording;
}

export function autoUpdateProgressLabel(
  progress: Pick<AppUpdateProgress, "percent" | "phase"> | null | undefined
): string {
  const phase = progress?.phase ?? "idle";
  if (phase === "downloading") return `${Math.round(progress?.percent ?? 0)}%`;
  if (phase === "verifying") return "正在校验数字签名…";
  if (phase === "ready") return "已就绪";
  if (phase === "applying") return "正在准备重启…";
  return "";
}
