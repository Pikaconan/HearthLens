import React, { useEffect, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import {
  cameraAspectClass,
  describeCameraError,
  formatStreamRankLabel,
  formatStreamSessionRecord,
  formatStreamWinRate,
  isDisplayableMediaPath,
  normalizeStreamOverlayConfig,
  resolveLiveCardRankDisplay,
  resolveStreamOverlayScopeLabel,
  stopMediaStreamTracks,
} from "../lib/streamOverlay";
import type { AppSettings, StreamOverlayState } from "../types/tracker";
import { DraggablePanel, type PanelControls } from "./DraggablePanel";

interface LiveCardPanelProps {
  controls: PanelControls;
  settings: AppSettings | null;
  liveState: StreamOverlayState | null;
  showGameplayPanels: boolean;
  overlayWindowVisible: boolean;
  managedMediaDir: string;
}

function RankGemIcon({ className }: { className: string }) {
  return (
    <svg className={className} viewBox="0 0 64 64" aria-hidden="true">
      <defs>
        <linearGradient id="live-card-rank-gem" x1="0" y1="0" x2="0.8" y2="1">
          <stop offset="0" stopColor="#8cc8ff" />
          <stop offset="0.55" stopColor="#2997ff" />
          <stop offset="1" stopColor="#0b5ed7" />
        </linearGradient>
      </defs>
      <path
        d="M32 4 L55 19 L48 52 L32 61 L16 52 L9 19 Z"
        fill="url(#live-card-rank-gem)"
        stroke="rgba(255,255,255,0.45)"
        strokeWidth="1.5"
      />
      <path d="M32 4 L38 22 L32 61 L26 22 Z" fill="rgba(255,255,255,0.22)" />
      <path d="M9 19 L26 22 L16 52 Z" fill="rgba(0,0,0,0.14)" />
      <path d="M55 19 L38 22 L48 52 Z" fill="rgba(0,0,0,0.10)" />
    </svg>
  );
}

function StreamerBadge({ streamerName }: { streamerName: string }) {
  if (!streamerName) return null;
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center bg-gradient-to-t from-black/75 via-black/35 to-transparent px-2.5 pb-1.5 pt-5">
      <span className="truncate text-[11px] font-semibold tracking-wide text-white/95">
        {streamerName}
      </span>
    </div>
  );
}

function fitClassName(fit: string): string {
  return fit === "contain" ? "object-contain" : "object-cover";
}

interface LiveCameraProps {
  deviceId: string;
  mirror: boolean;
  aspect: string;
  fit: string;
  streamerName: string;
}

function LiveCamera({ deviceId, mirror, aspect, fit, streamerName }: LiveCameraProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let activeStream: MediaStream | null = null;
    const video = videoRef.current;

    const attachStream = (stream: MediaStream) => {
      if (cancelled) {
        // getUserMedia resolved after hide/close/unmount: release hardware immediately.
        stopMediaStreamTracks(stream);
        return;
      }
      activeStream = stream;
      const target = videoRef.current;
      if (target) {
        target.srcObject = stream;
        const playPromise = target.play?.();
        if (playPromise && typeof playPromise.catch === "function") {
          playPromise.catch(() => {});
        }
      } else {
        stopMediaStreamTracks(stream);
        activeStream = null;
      }
    };

    setError(null);
    setNotice(null);

    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices || typeof mediaDevices.getUserMedia !== "function") {
      setError("当前环境不支持摄像头捕获，无法打开视频设备。");
      return () => {
        cancelled = true;
      };
    }

    const requestCamera = async (constraints: MediaStreamConstraints) => {
      const stream = await mediaDevices.getUserMedia(constraints);
      attachStream(stream);
    };

    const run = async () => {
      try {
        if (deviceId) {
          try {
            await requestCamera({ audio: false, video: { deviceId: { exact: deviceId } } });
            return;
          } catch (err) {
            if (cancelled) return;
            const name =
              err && typeof err === "object" && "name" in err
                ? String((err as { name?: unknown }).name ?? "")
                : "";
            if (
              name === "NotFoundError" ||
              name === "DevicesNotFoundError" ||
              name === "OverconstrainedError" ||
              name === "ConstraintNotSatisfiedError"
            ) {
              // Saved device disappeared: fall back to the system default camera.
              if (cancelled) return;
              setNotice("已保存的摄像头不可用，已回退到默认摄像头");
              await requestCamera({ audio: false, video: true });
              return;
            }
            throw err;
          }
        }
        await requestCamera({ audio: false, video: true });
      } catch (err) {
        if (cancelled) return;
        setError(describeCameraError(err));
      }
    };
    void run();

    return () => {
      cancelled = true;
      stopMediaStreamTracks(activeStream);
      activeStream = null;
      const target = videoRef.current ?? video;
      if (target) target.srcObject = null;
    };
  }, [deviceId]);

  return (
    <div className="px-3 pb-3">
      <div
        className={`relative w-full overflow-hidden rounded-xl border border-white/10 bg-slate-900/70 ${cameraAspectClass(aspect)}`}
      >
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted
          className={`h-full w-full ${fitClassName(fit)} ${error ? "opacity-0" : ""}`}
          style={mirror ? { transform: "scaleX(-1)" } : undefined}
        />
        {error && (
          <div className="absolute inset-0 flex items-center justify-center px-3 pb-4 text-center text-[10px] leading-relaxed text-rose-200">
            {error}
          </div>
        )}
        {!error && notice && (
          <div className="absolute right-1.5 top-1.5 max-w-[85%] truncate rounded bg-black/60 px-1.5 py-0.5 text-[9px] font-medium text-amber-100">
            {notice}
          </div>
        )}
        <StreamerBadge streamerName={streamerName} />
      </div>
    </div>
  );
}

interface LocalMediaProps {
  mediaFilePath: string;
  mirror: boolean;
  aspect: string;
  fit: string;
  streamerName: string;
}

function LocalVideoMedia({
  mediaFilePath,
  mirror,
  aspect,
  fit,
  streamerName,
}: LocalMediaProps) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [mediaFilePath]);
  const hasFile = Boolean(mediaFilePath);
  const src = hasFile ? convertFileSrc(mediaFilePath) : "";
  return (
    <div className="px-3 pb-3">
      <div
        className={`relative w-full overflow-hidden rounded-xl border border-white/10 bg-slate-900/70 ${cameraAspectClass(aspect)}`}
      >
        {hasFile ? (
          <video
            key={src}
            src={src}
            loop
            autoPlay
            muted
            playsInline
            onError={() => setFailed(true)}
            className={`h-full w-full ${fitClassName(fit)} ${failed ? "opacity-0" : ""}`}
            style={mirror ? { transform: "scaleX(-1)" } : undefined}
          />
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center gap-1 px-4 text-center">
            <span className="text-[11px] font-medium text-slate-200">
              尚未选择本地视频
            </span>
            <span className="text-[10px] leading-relaxed text-slate-400">
              请重新选择本地视频（MP4 / WebM）
            </span>
          </div>
        )}
        {hasFile && failed && (
          <div className="absolute inset-0 flex items-center justify-center px-3 text-center text-[10px] leading-relaxed text-rose-200">
            本地视频加载失败，请检查文件格式或在设置中重新选择
          </div>
        )}
        <StreamerBadge streamerName={streamerName} />
      </div>
    </div>
  );
}

function LocalImageMedia({
  mediaFilePath,
  mirror,
  aspect,
  fit,
  streamerName,
}: LocalMediaProps) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [mediaFilePath]);
  const hasFile = Boolean(mediaFilePath);
  const src = hasFile ? convertFileSrc(mediaFilePath) : "";
  return (
    <div className="px-3 pb-3">
      <div
        className={`relative w-full overflow-hidden rounded-xl border border-white/10 bg-slate-900/70 ${cameraAspectClass(aspect)}`}
      >
        {hasFile ? (
          <img
            key={src}
            src={src}
            alt=""
            onError={() => setFailed(true)}
            className={`h-full w-full ${fitClassName(fit)} ${failed ? "opacity-0" : ""}`}
            style={mirror ? { transform: "scaleX(-1)" } : undefined}
          />
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center gap-1 px-4 text-center">
            <span className="text-[11px] font-medium text-slate-200">
              尚未选择虚拟形象图片 / 动图
            </span>
            <span className="text-[10px] leading-relaxed text-slate-400">
              请重新选择本地图片（PNG / GIF / WebP / JPG）
            </span>
          </div>
        )}
        {hasFile && failed && (
          <div className="absolute inset-0 flex items-center justify-center px-3 text-center text-[10px] leading-relaxed text-rose-200">
            图片加载失败，请检查文件格式或在设置中重新选择
          </div>
        )}
        <StreamerBadge streamerName={streamerName} />
      </div>
    </div>
  );
}

export function LiveCardPanel({
  controls,
  settings,
  liveState,
  showGameplayPanels,
  overlayWindowVisible,
  managedMediaDir,
}: LiveCardPanelProps) {
  const enabled = Boolean(settings?.streamOverlayEnabled);
  const locked = controls.locked;
  const alwaysVisible = Boolean(settings?.streamOverlay?.alwaysVisible);
  const mockMode = Boolean(liveState?.mockMode);

  // Disabled or window hidden: zero DOM, zero camera requests, tracks released via unmount.
  if (!enabled) return null;
  if (!overlayWindowVisible) return null;
  if (!(!locked || showGameplayPanels || alwaysVisible || mockMode)) return null;

  const config = normalizeStreamOverlayConfig(settings?.streamOverlay);
  const state = liveState;
  const rankMode = state?.rankMode || config.rankMode;
  const manualRank = state?.manualRank ?? config.manualRank;
  const manualRankLabel = state?.manualRankLabel || config.manualRankLabel;
  const rankBadgeDataUri = state?.rankBadgeDataUri ?? null;
  const wins = state?.wins ?? 0;
  const losses = state?.losses ?? 0;
  const ties = state?.ties ?? 0;
  const winRate = state?.winRate ?? 0;
  const winStreak = state?.winStreak ?? 0;
  const statsScope = state?.statsScope ?? config.statsScope;
  const streamerName = (state?.streamerName ?? config.streamerName).trim();
  const tagline = (state?.tagline ?? config.tagline).trim();
  const cardWidth = config.cardWidth;
  const opaqueBackground = config.opaqueBackground;
  const mediaMode = config.mediaMode;
  const configuredMediaPath =
    typeof state?.mediaFilePath === "string" ? state.mediaFilePath : "";
  const mediaFilePath = isDisplayableMediaPath(
    mediaMode,
    configuredMediaPath,
    managedMediaDir
  )
    ? configuredMediaPath.trim()
    : "";
  const mediaFit = config.mediaFit;
  const cameraMirror = config.cameraMirror;
  const cameraDeviceId = config.cameraDeviceId;
  const cameraAspect = config.cameraAspect;

  const rankDisplay = resolveLiveCardRankDisplay(
    rankMode,
    mockMode,
    Boolean(rankBadgeDataUri)
  );
  const showBadgeImage = rankDisplay === "badge";
  const showRankNumber = rankDisplay === "number";
  const showRankWaiting = rankDisplay === "waiting";
  const recordTextClass = cardWidth < 300 ? "text-lg" : "text-xl";

  return (
    <DraggablePanel
      panelKey="liveCard"
      {...controls}
      title="直播浮窗"
      opaque={opaqueBackground}
    >
      <div
        style={{ width: `${cardWidth}px` }}
        className={mediaMode === "off" ? "pb-1" : ""}
      >
        <div className="flex items-start gap-3 px-3 pt-3 pb-2.5">
          <div className="flex w-[92px] shrink-0 flex-col items-center gap-1.5">
            <div className="relative flex h-[84px] w-[84px] items-center justify-center overflow-hidden rounded-full border border-[#2997ff]/45 bg-white/5 shadow-[0_0_0_3px_rgba(41,151,255,0.14)]">
              {showBadgeImage ? (
                <img
                  src={rankBadgeDataUri ?? undefined}
                  alt=""
                  className="h-full w-full object-cover"
                />
              ) : (
                <div className="flex flex-col items-center justify-center gap-0.5">
                  <RankGemIcon
                    className={
                      showRankNumber && rankMode === "manual" ? "h-10 w-10" : "h-12 w-12"
                    }
                  />
                  {showRankNumber && (
                    <span
                      className={`font-black leading-none ${
                        rankMode === "manual"
                          ? "text-xl text-white"
                          : "text-sm font-bold text-sky-200"
                      }`}
                    >
                      {rankMode === "manual"
                        ? manualRank
                        : formatStreamRankLabel(manualRank)}
                    </span>
                  )}
                  {showRankWaiting && (
                    <span className="px-1 text-center text-[10px] font-semibold leading-tight text-sky-200/85">
                      等待抓帧
                    </span>
                  )}
                </div>
              )}
            </div>
            <span className="max-w-full truncate text-[11px] font-semibold text-slate-300">
              {manualRankLabel}
            </span>
          </div>

          <div className="min-w-0 flex-1 space-y-1.5 pt-0.5">
            <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">
              战绩 · {resolveStreamOverlayScopeLabel(statsScope)}
            </div>
            <div
              className={`whitespace-nowrap ${recordTextClass} font-bold leading-tight tracking-tight text-slate-100`}
            >
              {formatStreamSessionRecord({ wins, losses, ties })}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="inline-flex items-center rounded-full bg-sky-500/15 px-2 py-0.5 text-[11px] font-bold text-sky-200">
                胜率 {formatStreamWinRate(winRate)}
              </span>
              {winStreak >= 2 && (
                <span className="inline-flex items-center rounded-full bg-amber-500/20 px-2 py-0.5 text-[11px] font-bold text-amber-200">
                  🔥 {winStreak}连胜
                </span>
              )}
            </div>
          </div>
        </div>

        {tagline && (
          <div className="mx-3 mb-2.5 truncate rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 text-center text-[11px] font-medium text-slate-200">
            {tagline}
          </div>
        )}

        {mediaMode === "camera" && (
          <LiveCamera
            deviceId={cameraDeviceId}
            mirror={cameraMirror}
            aspect={cameraAspect}
            fit={mediaFit}
            streamerName={streamerName}
          />
        )}
        {mediaMode === "video" && (
          <LocalVideoMedia
            mediaFilePath={mediaFilePath}
            mirror={cameraMirror}
            aspect={cameraAspect}
            fit={mediaFit}
            streamerName={streamerName}
          />
        )}
        {mediaMode === "image" && (
          <LocalImageMedia
            mediaFilePath={mediaFilePath}
            mirror={cameraMirror}
            aspect={cameraAspect}
            fit={mediaFit}
            streamerName={streamerName}
          />
        )}
      </div>
    </DraggablePanel>
  );
}
