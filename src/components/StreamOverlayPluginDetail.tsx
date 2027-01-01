import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Info,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trophy,
} from "lucide-react";
import { AppleSelect } from "./AppleSelect";
import { api, events } from "../lib/tauri";
import {
  DEFAULT_STREAM_OVERLAY_CONFIG,
  STREAM_OVERLAY_ASPECT_OPTIONS,
  STREAM_OVERLAY_MEDIA_FIT_OPTIONS,
  STREAM_OVERLAY_SCOPE_OPTIONS,
  buildCameraDeviceOptions,
  describeCameraError,
  formatStreamRankLabel,
  formatStreamSessionRecord,
  formatStreamWinRate,
  normalizeStreamOverlayConfig,
  resolveStreamOverlayBadge,
  stopMediaStreamTracks,
} from "../lib/streamOverlay";
import type {
  AppSettings,
  StreamOverlayConfig,
  StreamOverlayState,
} from "../types/tracker";

interface StreamOverlayPluginDetailProps {
  settings: AppSettings | null;
  onSettingsChanged: (s: AppSettings) => void;
  onStateChange?: (state: StreamOverlayState) => void;
  /** macOS has no window-capture support: hide auto capture and keep manual. */
  supportsAutoCapture?: boolean;
}

type Notice = { kind: "ok" | "err" | "info"; text: string };

function Segmented<T extends string>({
  value,
  options,
  onChange,
  disabled,
}: {
  value: T;
  options: Array<{ id: T; label: string }>;
  onChange: (id: T) => void;
  disabled?: boolean;
}) {
  return (
    <div className="inline-flex flex-wrap rounded-xl border border-[var(--border)] bg-[var(--bg-elevated)] p-0.5 text-[11px]">
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          disabled={disabled}
          aria-pressed={value === option.id}
          onClick={() => onChange(option.id)}
          className={`rounded-lg px-2.5 py-1 font-medium transition cursor-pointer disabled:opacity-50 ${
            value === option.id
              ? "bg-[var(--accent)] text-white shadow-sm"
              : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          }`}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function Switch({
  checked,
  onChange,
  disabled,
  label,
}: {
  checked: boolean;
  onChange: () => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={onChange}
      className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
        checked ? "bg-[var(--accent)]" : "bg-[var(--border-strong)]"
      }`}
    >
      <span
        className={`inline-block h-4.5 w-4.5 transform rounded-full bg-white shadow-sm transition-transform ${
          checked ? "translate-x-5.5" : "translate-x-1"
        }`}
      />
    </button>
  );
}

function FieldHint({ children }: { children: React.ReactNode }) {
  return <p className="text-[11px] leading-relaxed text-[var(--text-tertiary)]">{children}</p>;
}

export const StreamOverlayPluginDetail: React.FC<StreamOverlayPluginDetailProps> = ({
  settings,
  onSettingsChanged,
  onStateChange,
  supportsAutoCapture = true,
}) => {
  const config = useMemo(
    () => normalizeStreamOverlayConfig(settings?.streamOverlay),
    [settings?.streamOverlay]
  );
  const enabled = Boolean(settings?.streamOverlayEnabled);

  const [state, setState] = useState<StreamOverlayState | null>(null);
  const [busyToggle, setBusyToggle] = useState(false);
  const [mockBusy, setMockBusy] = useState(false);
  const [resetBusy, setResetBusy] = useState(false);
  const [captureBusy, setCaptureBusy] = useState(false);
  const [refreshingDevices, setRefreshingDevices] = useState(false);
  const [mediaBusy, setMediaBusy] = useState(false);
  const [mediaClearNeedRetry, setMediaClearNeedRetry] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [cameraNotice, setCameraNotice] = useState<Notice | null>(null);
  const [cameraOptions, setCameraOptions] = useState<Array<{ value: string; label: string }>>(
    () => buildCameraDeviceOptions([])
  );

  const [alwaysVisible, setAlwaysVisible] = useState(config.alwaysVisible);
  const [streamerName, setStreamerName] = useState(config.streamerName);
  const [tagline, setTagline] = useState(config.tagline);
  const [rankMode, setRankMode] = useState(() =>
    supportsAutoCapture ? config.rankMode : "manual"
  );
  const [manualRankInput, setManualRankInput] = useState(String(config.manualRank));
  const [manualRankLabel, setManualRankLabel] = useState(config.manualRankLabel);
  const [captureX, setCaptureX] = useState(config.rankCaptureX);
  const [captureY, setCaptureY] = useState(config.rankCaptureY);
  const [captureSize, setCaptureSize] = useState(config.rankCaptureSize);
  const [statsScope, setStatsScope] = useState(config.statsScope);
  const [cardWidth, setCardWidth] = useState(config.cardWidth);
  const [opaqueBackground, setOpaqueBackground] = useState(config.opaqueBackground);
  const [mediaMode, setMediaMode] = useState(config.mediaMode);
  const [mediaFilePath, setMediaFilePath] = useState(config.mediaFilePath);
  const [mediaPathInput, setMediaPathInput] = useState(config.mediaFilePath);
  const [mediaFit, setMediaFit] = useState(config.mediaFit);
  const [cameraMirror, setCameraMirror] = useState(config.cameraMirror);
  const [cameraDeviceId, setCameraDeviceId] = useState(config.cameraDeviceId);
  const [cameraAspect, setCameraAspect] = useState(config.cameraAspect);

  const onStateChangeRef = useRef(onStateChange);
  onStateChangeRef.current = onStateChange;
  const mountedRef = useRef(true);
  const latestConfigRef = useRef(config);
  latestConfigRef.current = config;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      void api.setStreamOverlayCameraProbe(false).catch(() => {});
    };
  }, []);

  const applyState = useCallback((next: StreamOverlayState) => {
    setState(next);
    onStateChangeRef.current?.(next);
  }, []);

  const refreshState = useCallback(async () => {
    try {
      const next = await api.getStreamOverlayState();
      applyState(next);
      return next;
    } catch {
      return null;
    }
  }, [applyState]);

  const applyConfigToLocal = useCallback((next: StreamOverlayConfig) => {
    setAlwaysVisible(next.alwaysVisible);
    setStreamerName(next.streamerName);
    setTagline(next.tagline);
    setRankMode(supportsAutoCapture ? next.rankMode : "manual");
    setManualRankInput(String(next.manualRank));
    setManualRankLabel(next.manualRankLabel);
    setCaptureX(next.rankCaptureX);
    setCaptureY(next.rankCaptureY);
    setCaptureSize(next.rankCaptureSize);
    setStatsScope(next.statsScope);
    setCardWidth(next.cardWidth);
    setOpaqueBackground(next.opaqueBackground);
    setMediaMode(next.mediaMode);
    setMediaFilePath(next.mediaFilePath);
    setMediaPathInput(next.mediaFilePath);
    setMediaFit(next.mediaFit);
    setCameraMirror(next.cameraMirror);
    setCameraDeviceId(next.cameraDeviceId);
    setCameraAspect(next.cameraAspect);
  }, [supportsAutoCapture]);

  useEffect(() => {
    applyConfigToLocal(config);
  }, [applyConfigToLocal, config]);

  useEffect(() => {
    if (!supportsAutoCapture && rankMode !== "manual") setRankMode("manual");
  }, [supportsAutoCapture, rankMode]);

  useEffect(() => {
    if (!enabled) {
      setState(null);
      return;
    }
    let active = true;
    void refreshState();
    const unlisten = events.onStreamOverlayState((next) => {
      if (active) applyState(next);
    });
    return () => {
      active = false;
      void unlisten.then((fn) => fn());
    };
  }, [enabled, refreshState, applyState]);

  useEffect(() => {
    let active = true;
    if (!navigator.mediaDevices?.enumerateDevices) return;
    navigator.mediaDevices
      .enumerateDevices()
      .then((devices) => {
        if (active) setCameraOptions(buildCameraDeviceOptions(devices));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const persistOverlay = useCallback(
    async (patch: Partial<StreamOverlayConfig>) => {
      const saved = await api.patchSettings({ streamOverlay: patch });
      latestConfigRef.current = normalizeStreamOverlayConfig(saved.streamOverlay);
      onSettingsChanged(saved);
      return saved;
    },
    [onSettingsChanged]
  );

  const rollbackPatch = useCallback((patch: Partial<StreamOverlayConfig>) => {
    const cfg = latestConfigRef.current;
    if ("alwaysVisible" in patch) setAlwaysVisible(cfg.alwaysVisible);
    if ("streamerName" in patch) setStreamerName(cfg.streamerName);
    if ("tagline" in patch) setTagline(cfg.tagline);
    if ("rankMode" in patch) setRankMode(cfg.rankMode);
    if ("manualRank" in patch) setManualRankInput(String(cfg.manualRank));
    if ("manualRankLabel" in patch) setManualRankLabel(cfg.manualRankLabel);
    if ("rankCaptureX" in patch) setCaptureX(cfg.rankCaptureX);
    if ("rankCaptureY" in patch) setCaptureY(cfg.rankCaptureY);
    if ("rankCaptureSize" in patch) setCaptureSize(cfg.rankCaptureSize);
    if ("statsScope" in patch) setStatsScope(cfg.statsScope);
    if ("cardWidth" in patch) setCardWidth(cfg.cardWidth);
    if ("opaqueBackground" in patch) setOpaqueBackground(cfg.opaqueBackground);
    if ("mediaMode" in patch) setMediaMode(cfg.mediaMode);
    if ("mediaFilePath" in patch) {
      setMediaFilePath(cfg.mediaFilePath);
      setMediaPathInput(cfg.mediaFilePath);
    }
    if ("mediaFit" in patch) setMediaFit(cfg.mediaFit);
    if ("cameraMirror" in patch) setCameraMirror(cfg.cameraMirror);
    if ("cameraDeviceId" in patch) setCameraDeviceId(cfg.cameraDeviceId);
    if ("cameraAspect" in patch) setCameraAspect(cfg.cameraAspect);
    // cameraEnabled is driven directly by authoritative config.cameraEnabled.
  }, []);

  const saveConfig = useCallback(
    async (patch: Partial<StreamOverlayConfig>, okText?: string) => {
      try {
        await persistOverlay(patch);
        if (okText) setNotice({ kind: "info", text: okText });
        return true;
      } catch (err) {
        // Roll back only fields touched by this failed patch from the latest
        // authoritative config; never clobber unrelated fields such as cameraEnabled.
        rollbackPatch(patch);
        setNotice({ kind: "err", text: `保存直播浮窗配置失败：${String(err)}` });
        return false;
      }
    },
    [persistOverlay, rollbackPatch]
  );

  const handleToggleEnabled = async () => {
    if (!settings || busyToggle) return;
    const nextEnabled = !enabled;
    setBusyToggle(true);
    setNotice(null);
    try {
      const saved = await api.patchSettings({ streamOverlayEnabled: nextEnabled });
      onSettingsChanged(saved);
      const next = await refreshState();
      if (!nextEnabled) {
        setNotice({
          kind: "info",
          text: "已关闭直播浮窗：零抓帧线程、零监听、零摄像头请求，游戏内浮窗立即隐藏。",
        });
      } else if (next?.lastError) {
        setNotice({
          kind: "err",
          text: `直播浮窗已开启，但存在提示：${next.lastError}`,
        });
      } else {
        setNotice({
          kind: "ok",
          text: "已开启原生直播浮窗：仅在需要时同步脱敏状态，零端口、零额外服务。",
        });
      }
    } catch (err) {
      setNotice({ kind: "err", text: `切换直播浮窗开关失败：${String(err)}` });
    } finally {
      setBusyToggle(false);
    }
  };

  const handleResetSession = async () => {
    if (resetBusy) return;
    setResetBusy(true);
    setNotice(null);
    try {
      const next = await api.resetStreamOverlaySession();
      applyState(next);
      setNotice({
        kind: "info",
        text: "已重置本场战绩：仅归零本场内存统计，不会删除本地 SQLite 历史对局库。",
      });
    } catch (err) {
      setNotice({ kind: "err", text: `重置本场战绩失败：${String(err)}` });
    } finally {
      setResetBusy(false);
    }
  };

  const handleToggleMock = async () => {
    if (mockBusy || !enabled) return;
    const nextMock = !(state?.mockMode ?? false);
    setMockBusy(true);
    setNotice(null);
    try {
      const next = await api.setStreamOverlayMockMode(nextMock);
      applyState(next);
      setNotice({
        kind: "info",
        text: nextMock
          ? "已开启模拟演示数据：仅覆盖输出层显示 9胜-3负与传说 #2009，不写入真实战绩或历史库。"
          : "已关闭模拟演示数据：立即切回真实对局与真实战绩口径。",
      });
    } catch (err) {
      setNotice({ kind: "err", text: `切换模拟演示数据失败：${String(err)}` });
    } finally {
      setMockBusy(false);
    }
  };

  const handleCaptureNow = async () => {
    if (captureBusy || !enabled) return;
    setCaptureBusy(true);
    setNotice(null);
    try {
      const next = await api.captureStreamOverlayRankBadge();
      applyState(next);
      if (next.lastError) {
        setNotice({ kind: "err", text: `试截失败：${next.lastError}` });
      } else {
        setNotice({
          kind: "ok",
          text: "试截成功：已更新排名徽章 Data URI 并推送到游戏内直播浮窗。",
        });
      }
    } catch (err) {
      setNotice({ kind: "err", text: `试截失败：${String(err)}` });
    } finally {
      setCaptureBusy(false);
    }
  };

  const refreshRankBadgeIfAuto = async () => {
    if (!supportsAutoCapture || !enabled || rankMode !== "auto_capture") return;
    setCaptureBusy(true);
    try {
      const next = await api.captureStreamOverlayRankBadge();
      if (mountedRef.current) applyState(next);
    } catch {
      // Preview refresh is best-effort; the next manual/capture cycle will retry.
    } finally {
      if (mountedRef.current) setCaptureBusy(false);
    }
  };

  const saveCapturePatchAndRefresh = async (
    patch: Partial<StreamOverlayConfig>,
    optimistic?: () => void
  ) => {
    optimistic?.();
    const ok = await saveConfig(patch);
    if (ok) await refreshRankBadgeIfAuto();
  };

  const restoreDefaultCalibration = async () => {
    await saveCapturePatchAndRefresh(
      {
        rankCaptureX: DEFAULT_STREAM_OVERLAY_CONFIG.rankCaptureX,
        rankCaptureY: DEFAULT_STREAM_OVERLAY_CONFIG.rankCaptureY,
        rankCaptureSize: DEFAULT_STREAM_OVERLAY_CONFIG.rankCaptureSize,
      },
      () => {
        setCaptureX(DEFAULT_STREAM_OVERLAY_CONFIG.rankCaptureX);
        setCaptureY(DEFAULT_STREAM_OVERLAY_CONFIG.rankCaptureY);
        setCaptureSize(DEFAULT_STREAM_OVERLAY_CONFIG.rankCaptureSize);
      }
    );
  };

  const syncLatestSettingsAfterClear = async () => {
    const latest = await api.getSettings().catch(() => null);
    if (latest && mountedRef.current) {
      latestConfigRef.current = normalizeStreamOverlayConfig(latest.streamOverlay);
      onSettingsChanged(latest);
      const mediaPath = latest.streamOverlay?.mediaFilePath ?? "";
      setMediaFilePath(mediaPath);
      setMediaPathInput(mediaPath);
    }
  };

  const handlePickMedia = async () => {
    if (mediaBusy) return;
    const kind = mediaMode === "video" ? "video" : "image";
    setMediaClearNeedRetry(false);
    setMediaBusy(true);
    setCameraNotice(null);
    try {
      const picked = await api.pickStreamMediaFile(kind);
      if (picked && mountedRef.current) {
        setMediaFilePath(picked);
        setMediaPathInput(picked);
        await saveConfig({ mediaFilePath: picked });
      }
    } catch (err) {
      if (mountedRef.current) {
        setCameraNotice({ kind: "err", text: `选择媒体文件失败：${String(err)}` });
      }
    } finally {
      if (mountedRef.current) setMediaBusy(false);
    }
  };

  const handleImportMediaPath = async () => {
    if (mediaBusy) return;
    const raw = mediaPathInput.trim();
    if (!raw) {
      setCameraNotice({ kind: "err", text: "请输入本地媒体文件路径" });
      return;
    }
    const kind = mediaMode === "video" ? "video" : "image";
    setMediaClearNeedRetry(false);
    setMediaBusy(true);
    setCameraNotice(null);
    try {
      const cached = await api.importStreamMediaFile(kind, raw);
      if (mountedRef.current) {
        setMediaFilePath(cached);
        setMediaPathInput(cached);
        await saveConfig({ mediaFilePath: cached });
      }
    } catch (err) {
      if (mountedRef.current) {
        setCameraNotice({ kind: "err", text: `导入媒体文件失败：${String(err)}` });
      }
    } finally {
      if (mountedRef.current) setMediaBusy(false);
    }
  };

  const handleClearMedia = async () => {
    if (mediaBusy) return;
    setMediaBusy(true);
    setCameraNotice(null);
    setNotice(null);
    try {
      await api.clearStreamMediaFile();
      if (!mountedRef.current) return;
      setMediaClearNeedRetry(false);
      setMediaFilePath("");
      setMediaPathInput("");
      await syncLatestSettingsAfterClear();
      if (mountedRef.current) {
        setNotice({ kind: "info", text: "已清除本地媒体缓存文件。" });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setMediaClearNeedRetry(true);
      // Backend may have committed media_file_path="" before disk cleanup failed:
      // refresh authoritative settings while keeping a visible retry entry.
      await syncLatestSettingsAfterClear();
      if (mountedRef.current) {
        setCameraNotice({
          kind: "err",
          text: `清理媒体缓存失败：${String(err)}（请重试清理）`,
        });
      }
    } finally {
      if (mountedRef.current) setMediaBusy(false);
    }
  };

  const commitManualRank = async (raw: number) => {
    const safe = Number.isFinite(raw)
      ? Math.max(1, Math.min(99999, Math.round(raw)))
      : config.manualRank;
    setManualRankInput(String(safe));
    await saveConfig({ manualRank: safe });
  };

  const adjustManualRank = (delta: number) => {
    const currentRaw = Number(manualRankInput);
    const current = Number.isFinite(currentRaw) ? Math.round(currentRaw) : config.manualRank;
    void commitManualRank(current + delta);
  };

  const refreshCameraDevices = async () => {
    if (refreshingDevices) return;
    setRefreshingDevices(true);
    setCameraNotice(null);
    let probeStream: MediaStream | null = null;
    try {
      await api.setStreamOverlayCameraProbe(true);
      // Component may have unmounted while the probe flag was being enabled:
      // abort before ever touching getUserMedia, and still revoke the probe below.
      if (!mountedRef.current) return;
      if (!navigator.mediaDevices?.getUserMedia) {
        throw Object.assign(new Error("mediaDevices unavailable"), { name: "NotFoundError" });
      }
      try {
        probeStream = await navigator.mediaDevices.getUserMedia({ audio: false, video: true });
      } finally {
        stopMediaStreamTracks(probeStream);
        probeStream = null;
      }
      if (!mountedRef.current) return;
      const devices = await navigator.mediaDevices.enumerateDevices();
      if (!mountedRef.current) return;
      const options = buildCameraDeviceOptions(devices);
      setCameraOptions(options);
      if (options.length <= 1) {
        setCameraNotice({ kind: "info", text: "未发现可用摄像头，请检查设备连接后重试。" });
      } else {
        setCameraNotice({
          kind: "ok",
          text: `已刷新摄像头设备列表，共发现 ${options.length - 1} 个摄像头。`,
        });
      }
    } catch (err) {
      try {
        if (mountedRef.current && navigator.mediaDevices?.enumerateDevices) {
          const devices = await navigator.mediaDevices.enumerateDevices();
          if (mountedRef.current) setCameraOptions(buildCameraDeviceOptions(devices));
        }
      } catch {
        // ignore secondary enumeration failure
      }
      if (mountedRef.current) {
        setCameraNotice({ kind: "err", text: describeCameraError(err) });
      }
    } finally {
      stopMediaStreamTracks(probeStream);
      await api.setStreamOverlayCameraProbe(false).catch(() => {});
      if (mountedRef.current) setRefreshingDevices(false);
    }
  };

  const deviceOptions = useMemo(() => {
    if (!cameraDeviceId || cameraOptions.some((option) => option.value === cameraDeviceId)) {
      return cameraOptions;
    }
    return [...cameraOptions, { value: cameraDeviceId, label: "当前已保存的摄像头" }];
  }, [cameraOptions, cameraDeviceId]);

  const badge = resolveStreamOverlayBadge(state, enabled);
  const badgeCls =
    badge.tone === "ok"
      ? "border-emerald-500/35 bg-emerald-500/12 text-emerald-600 dark:text-emerald-300"
      : badge.tone === "err"
        ? "border-rose-500/35 bg-rose-500/12 text-rose-600 dark:text-rose-300"
        : badge.tone === "warn"
          ? "border-amber-500/35 bg-amber-500/12 text-amber-600 dark:text-amber-300"
          : "border-[var(--border)] bg-[var(--bg-subtle)] text-[var(--text-tertiary)]";

  const mockMode = Boolean(state?.mockMode);
  const wins = state?.wins ?? 0;
  const losses = state?.losses ?? 0;
  const ties = state?.ties ?? 0;
  const winRate = state?.winRate ?? 0;

  return (
    <section className="apple-card rounded-2xl p-5 space-y-5">
      {/* Header + master switch */}
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[var(--border)] pb-4">
        <div className="flex items-start gap-3 min-w-0">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-[var(--accent-soft)] text-[var(--accent)] border border-[var(--accent-border)]">
            <Camera className="h-5 w-5" />
          </div>
          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-bold text-[var(--text-primary)]">直播浮窗</h2>
              <span className="rounded-full border border-[var(--border)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                Native Overlay · Zero Port
              </span>
              <span className="rounded-full border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-[10px] font-medium text-sky-600 dark:text-sky-300">
                原生透明浮窗
              </span>
              <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-300">
                零端口开销
              </span>
            </div>
            <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
              游戏内原生透明浮窗展示段位徽章、自动战绩与可选摄像头，继承炉镜毛玻璃主题与浮窗拖拽/穿透体系。
              关闭时零抓帧线程、零监听、零摄像头请求；状态仅包含脱敏对局与统计字段。
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2.5 shrink-0">
          <span className="text-xs font-medium text-[var(--text-secondary)]">
            {enabled ? "已开启" : "已关闭"}
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-label="直播浮窗总开关"
            disabled={busyToggle || !settings}
            onClick={() => void handleToggleEnabled()}
            className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full transition-colors ${
              enabled ? "bg-[var(--accent)]" : "bg-[var(--border-strong)]"
            } disabled:opacity-50`}
          >
            <span
              className={`inline-block h-4.5 w-4.5 transform rounded-full bg-white shadow-sm transition-transform ${
                enabled ? "translate-x-5.5" : "translate-x-1"
              }`}
            />
          </button>
        </div>
      </div>

      {notice && (
        <div
          role={notice.kind === "err" ? "alert" : "status"}
          className={`flex items-center gap-2 rounded-xl border px-3.5 py-2.5 text-xs ${
            notice.kind === "ok"
              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-200"
              : notice.kind === "err"
                ? "border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-200"
                : "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]"
          }`}
        >
          {notice.kind === "ok" ? (
            <CheckCircle2 className="h-4 w-4 shrink-0" />
          ) : notice.kind === "err" ? (
            <AlertTriangle className="h-4 w-4 shrink-0" />
          ) : (
            <Sparkles className="h-4 w-4 shrink-0" />
          )}
          <span className="break-words">{notice.text}</span>
        </div>
      )}

      {/* Group 1: master quick controls */}
      <div className="rounded-2xl border border-[var(--border)] bg-[var(--bg-subtle)]/55 p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${badgeCls}`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${badge.dotClass}`} />
              {badge.text}
            </span>
            <span className="text-[11px] text-[var(--text-secondary)]">
              {enabled
                ? `当前显示 ${formatStreamSessionRecord({ wins, losses, ties })} · 胜率 ${formatStreamWinRate(winRate)}`
                : "关闭状态：零抓帧线程、零监听、零摄像头请求"}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={resetBusy}
              onClick={() => void handleResetSession()}
              className="apple-btn-secondary inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium cursor-pointer disabled:opacity-50"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              {resetBusy ? "正在重置…" : "重置本场战绩"}
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border)] bg-[var(--bg-elevated)] px-3.5 py-3">
          <div className="space-y-1">
            <div className="text-xs font-semibold text-[var(--text-primary)]">
              非对局时保持显示（方便调位置与摄像头）
            </div>
            <FieldHint>
              开启后即使在游戏大厅/主菜单也会显示直播浮窗，便于拖动对齐与调试摄像头；不影响对局内自动显隐。
            </FieldHint>
          </div>
          <Switch
            checked={alwaysVisible}
            disabled={busyToggle}
            label="非对局时保持显示"
            onChange={() => {
              const next = !alwaysVisible;
              setAlwaysVisible(next);
              void saveConfig({ alwaysVisible: next });
            }}
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border)] bg-[var(--bg-elevated)] px-3.5 py-3">
          <div className="space-y-1">
            <div className="text-xs font-semibold text-[var(--text-primary)]">模拟演示数据</div>
            <FieldHint>
              输出演示状态（传说 #2009、9胜 - 3负、75%、🔥 3连胜、演示卡组与标语），绝不污染真实战绩或本地历史库；关闭后立即切回真实数据。
            </FieldHint>
          </div>
          <Switch
            checked={mockMode}
            disabled={!enabled || mockBusy}
            label="模拟演示数据"
            onChange={() => void handleToggleMock()}
          />
        </div>
      </div>

      {/* Group 1.5: layout & appearance */}
      <div className="space-y-3 rounded-2xl border border-[var(--border)] bg-[var(--bg-subtle)]/45 p-4">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
          <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
          布局与外观
        </div>
        <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-elevated)] px-3.5 py-3">
          <div className="flex items-center justify-between text-[11px] font-medium text-[var(--text-secondary)]">
            <span>卡片宽度</span>
            <span className="font-mono text-[10px] text-[var(--text-tertiary)]">{cardWidth}px</span>
          </div>
          <input
            type="range"
            min={240}
            max={440}
            step={2}
            value={cardWidth}
            onChange={(e) => setCardWidth(Number(e.target.value))}
            onPointerUp={(e) => void saveConfig({ cardWidth: Number(e.currentTarget.value) })}
            onKeyUp={(e) => void saveConfig({ cardWidth: Number(e.currentTarget.value) })}
            className="mt-1 w-full accent-[var(--accent)] cursor-pointer"
            aria-label="卡片宽度"
          />
        </div>
        <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border)] bg-[var(--bg-elevated)] px-3.5 py-3">
          <div className="space-y-1">
            <div className="text-xs font-semibold text-[var(--text-primary)]">
              实心不透明底板（遮挡底层昵称与按钮）
            </div>
            <FieldHint>
              开启后浮窗使用实心不透明底板，彻底遮挡底层炉石文字与按钮；关闭时回退标准半透明毛玻璃。
            </FieldHint>
          </div>
          <Switch
            checked={opaqueBackground}
            disabled={busyToggle}
            label="实心不透明底板"
            onChange={() => {
              const next = !opaqueBackground;
              setOpaqueBackground(next);
              void saveConfig({ opaqueBackground: next });
            }}
          />
        </div>
      </div>

      {/* Group 2: rank & stats */}
      <div className="space-y-4 rounded-2xl border border-[var(--border)] bg-[var(--bg-subtle)]/45 p-4">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
          <Trophy className="h-3.5 w-3.5 text-[var(--accent)]" />
          段位与战绩设置
        </div>

        <div className="space-y-2.5">
          <div className="text-[11px] font-medium text-[var(--text-secondary)]">段位模式</div>
          <Segmented
            value={supportsAutoCapture ? rankMode : "manual"}
            options={
              supportsAutoCapture
                ? [
                    { id: "auto_capture", label: "自动抓取左下角" },
                    { id: "manual", label: "手动数字" },
                  ]
                : [{ id: "manual", label: "手动段位" }]
            }
            onChange={(id) => {
              if (!supportsAutoCapture && id !== "manual") return;
              setRankMode(id);
              void saveConfig({ rankMode: id });
            }}
          />
        </div>

        {supportsAutoCapture && rankMode === "auto_capture" && (
          <div className="space-y-3 rounded-xl border border-[var(--border)] bg-[var(--bg-elevated)] p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-[11px] font-semibold text-[var(--text-primary)]">
                  自动抓取左下角排名徽章
                </div>
                <FieldHint>
                  仅在对局中且炉石窗口存在、未最小化并处于前台时每 2.5 秒低频裁剪左下角区域；退出对局/回主菜单/最小化/切后台时定格保留最后一张有效清晰徽章。
                </FieldHint>
              </div>
              <div className="flex items-center gap-2.5">
                <div className="flex h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-full border border-[var(--accent-border)] bg-[var(--bg-subtle)] shadow-[0_0_0_3px_var(--accent-soft)]">
                  {state?.rankBadgeDataUri ? (
                    <img
                      src={state.rankBadgeDataUri}
                      alt="排名徽章抓取缩略预览"
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <span className="px-1.5 text-center text-[9px] leading-tight text-[var(--text-tertiary)]">
                      尚未抓到徽章
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  disabled={captureBusy || !enabled}
                  title={enabled ? undefined : "请先开启直播浮窗后再试截"}
                  onClick={() => void handleCaptureNow()}
                  className="apple-btn-secondary inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {captureBusy ? (
                    <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Camera className="h-3.5 w-3.5" />
                  )}
                  {captureBusy ? "正在试截…" : "试截一次"}
                </button>
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-3">
              <label className="space-y-1 block">
                <div className="flex items-center justify-between text-[11px] font-medium text-[var(--text-secondary)]">
                  <span>横向位置 X</span>
                  <span className="font-mono text-[10px] text-[var(--text-tertiary)]">
                    {(captureX * 100).toFixed(1)}%
                  </span>
                </div>
                <input
                  type="range"
                  min={-0.05}
                  max={0.4}
                  step={0.001}
                  value={captureX}
                  onChange={(e) => setCaptureX(Number(e.target.value))}
                  onPointerUp={(e) =>
                    void saveCapturePatchAndRefresh({
                      rankCaptureX: Number(e.currentTarget.value),
                    })
                  }
                  onKeyUp={(e) =>
                    void saveCapturePatchAndRefresh({
                      rankCaptureX: Number(e.currentTarget.value),
                    })
                  }
                  className="w-full accent-[var(--accent)] cursor-pointer"
                  aria-label="横向位置 X"
                />
              </label>
              <label className="space-y-1 block">
                <div className="flex items-center justify-between text-[11px] font-medium text-[var(--text-secondary)]">
                  <span>纵向位置 Y</span>
                  <span className="font-mono text-[10px] text-[var(--text-tertiary)]">
                    {(captureY * 100).toFixed(1)}%
                  </span>
                </div>
                <input
                  type="range"
                  min={0.5}
                  max={0.98}
                  step={0.001}
                  value={captureY}
                  onChange={(e) => setCaptureY(Number(e.target.value))}
                  onPointerUp={(e) =>
                    void saveCapturePatchAndRefresh({
                      rankCaptureY: Number(e.currentTarget.value),
                    })
                  }
                  onKeyUp={(e) =>
                    void saveCapturePatchAndRefresh({
                      rankCaptureY: Number(e.currentTarget.value),
                    })
                  }
                  className="w-full accent-[var(--accent)] cursor-pointer"
                  aria-label="纵向位置 Y"
                />
              </label>
              <label className="space-y-1 block">
                <div className="flex items-center justify-between text-[11px] font-medium text-[var(--text-secondary)]">
                  <span>抓取缩放（按窗口高度）</span>
                  <span className="font-mono text-[10px] text-[var(--text-tertiary)]">
                    {(captureSize * 100).toFixed(1)}%
                  </span>
                </div>
                <input
                  type="range"
                  min={0.04}
                  max={0.25}
                  step={0.001}
                  value={captureSize}
                  onChange={(e) => setCaptureSize(Number(e.target.value))}
                  onPointerUp={(e) =>
                    void saveCapturePatchAndRefresh({
                      rankCaptureSize: Number(e.currentTarget.value),
                    })
                  }
                  onKeyUp={(e) =>
                    void saveCapturePatchAndRefresh({
                      rankCaptureSize: Number(e.currentTarget.value),
                    })
                  }
                  className="w-full accent-[var(--accent)] cursor-pointer"
                  aria-label="抓取缩放"
                />
              </label>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <FieldHint>
                松手后自动保存并在开启状态下立即试截刷新缩略预览；抓取结果以 PNG Data URI 缓存并在退对局时定格保留。
              </FieldHint>
              <button
                type="button"
                onClick={() => void restoreDefaultCalibration()}
                className="apple-btn-secondary inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-medium cursor-pointer"
              >
                <RotateCcw className="h-3 w-3" />
                恢复默认校准
              </button>
            </div>
          </div>
        )}

        {(!supportsAutoCapture || rankMode === "manual") && (
          <div className="space-y-3 rounded-xl border border-[var(--border)] bg-[var(--bg-elevated)] p-3.5">
            <div className="flex flex-wrap items-end gap-3">
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-[var(--text-secondary)]">
                  传说排名数字（1–99999，回车秒更）
                </label>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => adjustManualRank(-1)}
                    className="apple-btn-secondary rounded-lg px-2.5 py-1.5 font-mono text-xs font-semibold cursor-pointer"
                  >
                    -1
                  </button>
                  <input
                    type="number"
                    min={1}
                    max={99999}
                    value={manualRankInput}
                    onChange={(e) => setManualRankInput(e.target.value)}
                    onBlur={() => void commitManualRank(Number(manualRankInput))}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void commitManualRank(Number(manualRankInput));
                        e.currentTarget.blur();
                      }
                    }}
                    className="w-28 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => adjustManualRank(1)}
                    className="apple-btn-secondary rounded-lg px-2.5 py-1.5 font-mono text-xs font-semibold cursor-pointer"
                  >
                    +1
                  </button>
                  <span className="font-mono text-xs font-bold text-[var(--accent-text)]">
                    {formatStreamRankLabel(
                      Number.isFinite(Number(manualRankInput))
                        ? Number(manualRankInput)
                        : config.manualRank
                    )}
                  </span>
                </div>
              </div>
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-[var(--text-secondary)]">
                  排名标签文字（最多 20 字符）
                </label>
                <input
                  type="text"
                  value={manualRankLabel}
                  maxLength={20}
                  onChange={(e) => setManualRankLabel(e.target.value.slice(0, 20))}
                  onBlur={() => void saveConfig({ manualRankLabel: manualRankLabel.trim() })}
                  placeholder="传说排名"
                  className="w-48 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:border-[var(--accent)] focus:outline-none"
                />
              </div>
            </div>
            <FieldHint>
              手动模式使用柔和矢量传说宝石 + 清晰大字排名数字，不触发任何屏幕抓帧。
            </FieldHint>
          </div>
        )}

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <div className="text-[11px] font-medium text-[var(--text-secondary)]">战绩统计口径</div>
            <Segmented
              value={statsScope}
              options={STREAM_OVERLAY_SCOPE_OPTIONS}
              onChange={(id) => {
                setStatsScope(id);
                void saveConfig({ statsScope: id });
              }}
            />
            <FieldHint>
              本场为内存累计（可重置），今日按本地自然日汇总，当前卡组按追踪卡组汇总含当前连胜。
            </FieldHint>
          </div>
          <div className="space-y-1.5">
            <div className="text-[11px] font-medium text-[var(--text-secondary)]">
              极简标语
            </div>
            <input
              type="text"
              value={tagline}
              maxLength={48}
              onChange={(e) => setTagline(e.target.value.slice(0, 48))}
              onBlur={() => void saveConfig({ tagline: tagline.trim() })}
              placeholder="可选极简标语（留空则完全不占位）"
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:border-[var(--accent)] focus:outline-none"
            />
          </div>
        </div>
      </div>

      {/* Group 3: media source */}
      <div className="space-y-3 rounded-2xl border border-[var(--border)] bg-[var(--bg-subtle)]/45 p-4">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
          <Camera className="h-3.5 w-3.5 text-[var(--accent)]" />
          底部形象 / 视频
        </div>

        <Segmented
          value={mediaMode}
          options={[
            { id: "off", label: "关闭" },
            { id: "camera", label: "摄像头·虚拟镜头" },
            { id: "video", label: "本地视频" },
            { id: "image", label: "虚拟形象·动图" },
          ]}
          onChange={(id) => {
            setMediaMode(id);
            void saveConfig({ mediaMode: id });
          }}
        />

        {mediaMode === "camera" && (
          <div className="space-y-2.5 rounded-xl border border-[var(--border)] bg-[var(--bg-elevated)] p-3.5">
            <FieldHint>
              支持 VTube Studio / Warudo / OBS 虚拟摄像头；切换到关闭/视频/图片模式会立即停止并释放摄像头轨道。
            </FieldHint>
            <div className="flex items-center justify-between gap-2">
              <label className="text-[11px] font-medium text-[var(--text-secondary)]">
                摄像头设备
              </label>
              <button
                type="button"
                disabled={refreshingDevices}
                onClick={() => void refreshCameraDevices()}
                className="apple-btn-secondary inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-medium cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${refreshingDevices ? "animate-spin" : ""}`} />
                {refreshingDevices ? "刷新中…" : "刷新设备"}
              </button>
            </div>
            <AppleSelect<string>
              value={cameraDeviceId}
              onChange={(value) => {
                setCameraDeviceId(value);
                void saveConfig({ cameraDeviceId: value });
              }}
              options={deviceOptions}
              disabled={refreshingDevices}
              aria-label="选择摄像头设备"
              className="w-full"
            />
            <FieldHint>
              刷新列表时会临时探测一次摄像头并立即释放全部轨道（track.stop）；若设备被占用，可选择虚拟摄像头或关闭占用。
            </FieldHint>
          </div>
        )}

        {(mediaMode === "video" || mediaMode === "image") && (
          <div className="space-y-2.5 rounded-xl border border-[var(--border)] bg-[var(--bg-elevated)] p-3.5">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={mediaBusy}
                onClick={() => void handlePickMedia()}
                className="apple-btn-secondary inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium cursor-pointer disabled:opacity-50"
              >
                {mediaBusy ? (
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Camera className="h-3.5 w-3.5" />
                )}
                {mediaMode === "video"
                  ? "选择 MP4 / WebM 视频"
                  : "选择 PNG / GIF / WebP / JPG 图片"}
              </button>
              <button
                type="button"
                disabled={mediaBusy || (!mediaFilePath && !mediaClearNeedRetry)}
                onClick={() => void handleClearMedia()}
                className="apple-btn-secondary inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium cursor-pointer disabled:opacity-50"
              >
                {mediaClearNeedRetry ? "重试清理" : "清除媒体"}
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={mediaPathInput}
                onChange={(e) => setMediaPathInput(e.target.value)}
                placeholder="或手动粘贴本地文件路径后点击导入"
                className="min-w-0 flex-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:border-[var(--accent)] focus:outline-none"
              />
              <button
                type="button"
                disabled={mediaBusy || !mediaPathInput.trim()}
                onClick={() => void handleImportMediaPath()}
                className="apple-btn-secondary inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium cursor-pointer disabled:opacity-50"
              >
                导入路径
              </button>
            </div>
            <FieldHint>
              当前文件：
              {mediaFilePath
                ? mediaFilePath.split(/[\\/]/).pop() || mediaFilePath
                : "尚未选择媒体文件"}
              （仅校验白名单格式、大小与文件头魔数后缓存副本，绝不改动原文件）
            </FieldHint>
          </div>
        )}

        {mediaMode !== "off" && (
          <div className="space-y-3 rounded-xl border border-[var(--border)] bg-[var(--bg-elevated)] p-3.5">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border)] bg-[var(--bg-subtle)]/40 px-3 py-2.5">
                <div>
                  <div className="text-xs font-semibold text-[var(--text-primary)]">
                    水平镜像翻转
                  </div>
                  <FieldHint>像照镜子一样翻转画面，主播观察更自然。</FieldHint>
                </div>
                <Switch
                  checked={cameraMirror}
                  disabled={busyToggle}
                  label="水平镜像翻转"
                  onChange={() => {
                    const next = !cameraMirror;
                    setCameraMirror(next);
                    void saveConfig({ cameraMirror: next });
                  }}
                />
              </div>
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-[var(--text-secondary)]">
                  主播铭牌
                </label>
                <input
                  type="text"
                  value={streamerName}
                  maxLength={24}
                  onChange={(e) => setStreamerName(e.target.value.slice(0, 24))}
                  onBlur={() => void saveConfig({ streamerName: streamerName.trim() })}
                  placeholder="主播铭牌（留空则不显示）"
                  className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:border-[var(--accent)] focus:outline-none"
                />
              </div>
            </div>
            <div className="flex flex-wrap gap-4">
              <div className="space-y-1.5">
                <div className="text-[11px] font-medium text-[var(--text-secondary)]">
                  画幅比例
                </div>
                <Segmented
                  value={cameraAspect}
                  options={STREAM_OVERLAY_ASPECT_OPTIONS}
                  onChange={(id) => {
                    setCameraAspect(id);
                    void saveConfig({ cameraAspect: id });
                  }}
                />
              </div>
              <div className="space-y-1.5">
                <div className="text-[11px] font-medium text-[var(--text-secondary)]">
                  缩放模式
                </div>
                <Segmented
                  value={mediaFit}
                  options={STREAM_OVERLAY_MEDIA_FIT_OPTIONS}
                  onChange={(id) => {
                    setMediaFit(id);
                    void saveConfig({ mediaFit: id });
                  }}
                />
              </div>
            </div>
          </div>
        )}

        {cameraNotice && (
          <div
            role={cameraNotice.kind === "err" ? "alert" : "status"}
            className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-[11px] ${
              cameraNotice.kind === "ok"
                ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-200"
                : cameraNotice.kind === "err"
                  ? "border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-200"
                  : "border-[var(--border)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]"
            }`}
          >
            {cameraNotice.kind === "err" && (
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            )}
            <span className="break-words">{cameraNotice.text}</span>
          </div>
        )}
      </div>

      {/* Group 4: tips */}
      <div className="flex items-start gap-2 rounded-2xl border border-[var(--border)] bg-[var(--bg-subtle)]/45 p-4">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent)]" />
        <div className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
          <span className="font-semibold text-[var(--text-primary)]">小贴士：</span>
          关闭「锁定浮窗位置」后可直接在游戏画面内拖动直播浮窗调整位置；开启炉石录屏或使用 OBS
          捕获桌面/游戏画面即可将直播浮窗与游戏同框收录。关闭浮窗或关闭摄像头开关会自动停止并释放摄像头硬件。
        </div>
      </div>
    </section>
  );
};
