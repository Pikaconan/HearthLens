import React, { useState } from "react";
import {
  ArrowRight,
  CheckCircle2,
  Download,
  ExternalLink,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  X,
} from "lucide-react";
import { api } from "../lib/tauri";
import {
  canApplyAutoUpdate,
  canStartAutoUpdate,
  formatUpdatePublishedAt,
  formatUpdateSize,
  friendlyUpdateError,
} from "../lib/update";
import type { AppUpdateProgress, UpdateCheckResult } from "../types/tracker";
import { formatBytes } from "./ReplayVideoModal";

interface Props {
  info: UpdateCheckResult;
  ignored: boolean;
  progress: AppUpdateProgress;
  isInGame: boolean;
  isRecording: boolean;
  onClose: () => void;
  onIgnore: () => Promise<void> | void;
  onStartAutoUpdate: () => Promise<void> | void;
  onCancelAutoUpdate: () => Promise<void> | void;
  onApplyUpdateAndRestart: () => Promise<void> | void;
}

export const UpdateModal: React.FC<Props> = ({
  info,
  ignored,
  progress,
  isInGame,
  isRecording,
  onClose,
  onIgnore,
  onStartAutoUpdate,
  onCancelAutoUpdate,
  onApplyUpdateAndRestart,
}) => {
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState<"download" | "release" | null>(null);
  const [ignoring, setIgnoring] = useState(false);
  const [autoAction, setAutoAction] = useState<"start" | "cancel" | "apply" | null>(null);

  const canAutoUpdate = info.canAutoUpdate === true;
  const phase = progress.phase || "idle";
  const isBusy = isInGame || isRecording;
  const percent = Math.min(100, Math.max(0, Number.isFinite(progress.percent) ? progress.percent : 0));
  const totalBytes = progress.totalBytes > 0 ? progress.totalBytes : info.autoUpdateSize ?? 0;
  const applyAllowed = canApplyAutoUpdate(progress, isInGame, isRecording);
  const shownError = error || (phase === "error" ? progress.error ?? null : null);
  const active = ["downloading", "verifying", "ready", "applying"].includes(phase);
  const readyVersion = progress.version || info.latestVersion;
  const readyMatchesLatest = readyVersion === info.latestVersion;

  const openUrl = async (target: "download" | "release") => {
    setError(null);
    setOpening(target);
    try {
      await api.openExternalUrl(target === "download" ? info.downloadUrl : info.releaseUrl);
    } catch {
      setError("无法打开系统浏览器，请稍后重试或检查默认浏览器设置。");
    } finally {
      setOpening(null);
    }
  };

  const handleIgnore = async () => {
    if (ignored || ignoring) return;
    setError(null);
    setIgnoring(true);
    try {
      await onIgnore();
    } catch {
      setError("暂时无法保存忽略状态，请稍后重试。");
    } finally {
      setIgnoring(false);
    }
  };

  const runAutoAction = async (
    kind: "start" | "cancel" | "apply",
    action: () => Promise<void> | void
  ) => {
    if (autoAction !== null) return;
    setError(null);
    setAutoAction(kind);
    try {
      await action();
    } catch (err) {
      setError(friendlyUpdateError(err));
    } finally {
      setAutoAction(null);
    }
  };

  const published = formatUpdatePublishedAt(info.publishedAt);
  const packageName =
    canAutoUpdate && info.autoUpdateFilename
      ? info.autoUpdateFilename
      : info.downloadFilename;
  const packageSize =
    canAutoUpdate && info.autoUpdateSize != null
      ? info.autoUpdateSize
      : info.downloadSize;
  const size = formatUpdateSize(packageSize);
  const metadataParts = [packageName || "", size || ""].filter(Boolean);

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="发现新版本"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="apple-card max-h-[calc(100vh-2rem)] w-full max-w-lg overflow-y-auto rounded-2xl p-6 shadow-2xl space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-[var(--accent-soft)] text-[var(--accent)]">
              <Sparkles className="h-5 w-5" />
            </div>
            <div className="space-y-1">
              <h2 className="text-base font-bold tracking-tight text-[var(--text-primary)]">
                发现新版本 v{info.latestVersion}
              </h2>
              <div className="flex flex-wrap items-center gap-1.5 text-xs text-[var(--text-secondary)]">
                <span className="apple-subtle rounded-full px-2 py-0.5 font-mono">
                  v{info.currentVersion}
                </span>
                <ArrowRight className="h-3 w-3" />
                <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 font-mono font-semibold text-[var(--accent-text)]">
                  v{info.latestVersion}
                </span>
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-[var(--text-tertiary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            aria-label="关闭更新详情"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {(published || metadataParts.length > 0 || ignored) && (
          <div className="apple-subtle flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl px-3.5 py-2.5 text-[11px] text-[var(--text-secondary)]">
            {published && <span>发布时间：{published}</span>}
            {metadataParts.length > 0 && <span>安装包：{metadataParts.join(" · ")}</span>}
            {ignored && (
              <span className="font-medium text-[var(--text-tertiary)]">已忽略此版本</span>
            )}
          </div>
        )}

        <div className="space-y-1.5">
          <div className="text-xs font-semibold text-[var(--text-primary)]">更新要点</div>
          {info.notes ? (
            <div className="apple-subtle max-h-56 overflow-y-auto whitespace-pre-wrap break-words rounded-xl px-3.5 py-3 text-xs leading-relaxed text-[var(--text-secondary)]">
              {info.notes}
            </div>
          ) : (
            <div className="apple-subtle rounded-xl px-3.5 py-3 text-xs leading-relaxed text-[var(--text-secondary)]">
              本次更新未附带精简说明，可前往 GitHub Releases 查看完整更新日志。
            </div>
          )}
        </div>

        {(active || canAutoUpdate) && (
          <div className="apple-subtle space-y-2.5 rounded-xl px-3.5 py-3">
            {active && <div className="text-xs">更新版本 v{progress.version}</div>}
            {phase === "downloading" && (
              <>
                <div className="flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
                  <span>正在下载更新包…</span>
                  <span className="font-mono font-semibold text-[var(--text-primary)]">
                    {Math.round(percent)}%
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg)]">
                  <div
                    className="h-full rounded-full bg-[var(--accent)] transition-[width] duration-150"
                    style={{ width: `${percent}%` }}
                  />
                </div>
                <div className="flex items-center justify-between text-[11px] text-[var(--text-tertiary)]">
                  <span>
                    {formatBytes(progress.downloadedBytes)} / {formatBytes(totalBytes)}
                  </span>
                  <button
                    type="button"
                    disabled={autoAction !== null}
                    onClick={() => void runAutoAction("cancel", onCancelAutoUpdate)}
                    className="apple-btn-secondary rounded-lg px-2.5 py-1 text-[11px] font-medium disabled:opacity-50"
                  >
                    取消
                  </button>
                </div>
              </>
            )}
            {phase === "verifying" && (
              <div className="flex items-center gap-2 text-xs font-medium text-[var(--text-secondary)]">
                <RefreshCw className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                正在校验数字签名…
              </div>
            )}
            {phase === "ready" && (
              <div className="space-y-2">
                <div className="flex items-center gap-2 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                  {readyMatchesLatest
                    ? "更新包已下载并通过数字签名校验"
                    : `已就绪版本 v${readyVersion} 已通过数字签名校验`}
                </div>
                {!readyMatchesLatest && (
                  <div
                    role="status"
                    className="rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-[11px] leading-relaxed text-[var(--text-secondary)]"
                  >
                    已就绪的是 v{readyVersion}，当前最新版本为 v{info.latestVersion}：可重启安装已就绪版本。
                  </div>
                )}
                {isBusy && (
                  <div
                    role="status"
                    className="rounded-lg border border-amber-500/35 bg-amber-500/12 px-2.5 py-1.5 text-[11px] leading-relaxed text-amber-700 dark:text-amber-200"
                  >
                    当前正在对局或录屏，本局结束后可一键重启更新
                  </div>
                )}
                {info.platform === "macos" && (
                  <div className="text-[11px] leading-relaxed text-[var(--text-tertiary)]">
                    更新重启后如辅助功能权限失效，在「系统设置 → 隐私与安全性」重新勾选一次即可
                  </div>
                )}
              </div>
            )}
            {phase === "applying" && (
              <div className="flex items-center gap-2 text-xs font-medium text-[var(--text-secondary)]">
                <RefreshCw className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                正在准备重启并完成更新…
              </div>
            )}
          </div>
        )}

        {!active && !canAutoUpdate &&
          info.platform === "macos" && (
            <div className="flex items-start gap-2 rounded-xl border border-[var(--border)] bg-[var(--bg-subtle)] px-3.5 py-2.5 text-[11px] leading-relaxed text-[var(--text-secondary)]">
              <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" />
              <span>
                下载 .dmg 替换后如遇系统安全提示，可在终端执行{" "}
                <code className="rounded bg-[var(--bg-elevated)] px-1 py-0.5 font-mono text-[10px] text-[var(--text-primary)]">
                  xattr -cr /Applications/HearthLens.app
                </code>
              </span>
            </div>
          )}

        {!active && !canAutoUpdate && info.autoUpdateUnavailableReason && (
          <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-subtle)] px-3.5 py-2.5 text-[11px] leading-relaxed text-[var(--text-tertiary)]">
            {info.autoUpdateUnavailableReason}
          </div>
        )}

        {shownError && (
          <div
            role="alert"
            className="rounded-xl border border-amber-500/35 bg-amber-500/12 px-3.5 py-2.5 text-xs text-amber-700 dark:text-amber-200"
          >
            {shownError}
          </div>
        )}

        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-between">
          <button
            type="button"
            disabled={ignored || ignoring}
            onClick={() => void handleIgnore()}
            className="apple-btn-secondary rounded-xl px-3.5 py-2 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50"
          >
            {ignored ? "已忽略此版本" : ignoring ? "正在保存..." : "忽略此版本"}
          </button>
          <div className="flex flex-col gap-2 sm:flex-row">
            <button
              type="button"
              disabled={opening !== null}
              onClick={() => void openUrl("release")}
              className="apple-btn-secondary inline-flex items-center justify-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-medium disabled:opacity-50"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              前往 GitHub Releases
            </button>
            {active || canAutoUpdate ? (
              <>
                <button
                  type="button"
                  disabled={opening !== null || phase === "downloading" || phase === "verifying" || phase === "applying"}
                  onClick={() => void openUrl("download")}
                  className="apple-btn-secondary inline-flex items-center justify-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-medium disabled:opacity-50"
                >
                  <Download className="h-3.5 w-3.5" />
                  浏览器下载
                </button>
                {phase === "ready" ? (
                  <>
                    {canAutoUpdate && !readyMatchesLatest && (
                      <button
                        type="button"
                        disabled={!canStartAutoUpdate(progress) || autoAction !== null}
                        onClick={() => void runAutoAction("start", onStartAutoUpdate)}
                        className="apple-btn-secondary inline-flex items-center justify-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <Download className="h-3.5 w-3.5" />
                        下载最新 v{info.latestVersion}
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={!applyAllowed || autoAction !== null}
                      onClick={() => void runAutoAction("apply", onApplyUpdateAndRestart)}
                      className="apple-btn-primary inline-flex items-center justify-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`h-3.5 w-3.5 ${autoAction === "apply" ? "animate-spin" : ""}`}
                      />
                      {readyMatchesLatest ? "重启并完成更新" : `重启并安装 v${readyVersion}`}
                    </button>
                  </>
                ) : phase === "applying" ? (
                  <button
                    type="button"
                    disabled
                    className="apple-btn-primary inline-flex items-center justify-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                    正在准备重启并完成更新…
                  </button>
                ) : phase === "downloading" || phase === "verifying" ? (
                  <button
                    type="button"
                    disabled
                    className="apple-btn-primary inline-flex items-center justify-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                    {phase === "verifying" ? "正在校验…" : "正在下载…"}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={!canStartAutoUpdate(progress) || autoAction !== null}
                    onClick={() => void runAutoAction("start", onStartAutoUpdate)}
                    className="apple-btn-primary inline-flex items-center justify-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <Download
                      className={`h-3.5 w-3.5 ${autoAction === "start" ? "animate-pulse" : ""}`}
                    />
                    {autoAction === "start" ? "正在启动下载…" : "立即更新"}
                  </button>
                )}
              </>
            ) : (
              <button
                type="button"
                disabled={opening !== null}
                onClick={() => void openUrl("download")}
                className="apple-btn-primary inline-flex items-center justify-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold disabled:opacity-50"
              >
                <Download className="h-3.5 w-3.5" />
                高速下载（浏览器）
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
