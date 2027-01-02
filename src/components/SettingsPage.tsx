import React, { useEffect, useState } from "react";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Database,
  FileCog,
  Film,
  FolderOpen,
  Lock,
  Monitor,
  Moon,
  Palette,
  RefreshCw,
  Save,
  ShieldCheck,
  Sliders,
  Sparkles,
  Sun,
  Unlock,
  X,
} from "lucide-react";
import { OverlayProfiles } from "./OverlayProfiles";
import { CounterSettingsModal } from "./CounterSettingsModal";
import { AppleSelect } from "./AppleSelect";
import { countEnabledCounters } from "../lib/counters";
import {
  DEFAULT_OVERLAY_TOGGLE_HOTKEY,
  hotkeyFromKeyboardEvent,
} from "../lib/hotkey";
import { api, events } from "../lib/tauri";
import {
  hotkeyAltLabel,
  normalizePlatformCapabilities,
  showsRecordingUi,
} from "../lib/platform";
import {
  normalizeOverlayThemeMode,
  normalizeThemeMode,
} from "../lib/theme";
import type {
  AppSettings,
  CardDbStatus,
  CounterDefinition,
  FfmpegDetectResult,
  LogConfigStatus,
  OverlayThemeMode,
  PlatformCapabilities,
  RecordingCodec,
  RecordingQuality,
  RecordingStorageSummary,
  ThemeMode,
} from "../types/tracker";
import { formatBytes } from "./ReplayVideoModal";

interface Props {
  settings: AppSettings | null;
  logConfig: LogConfigStatus | null;
  cardDb: CardDbStatus | null;
  storageSummary: RecordingStorageSummary | null;
  platformCapabilities?: PlatformCapabilities;
  onSettingsChanged: (s: AppSettings) => void;
  onLogConfigChanged: (c: LogConfigStatus) => void;
  onCardDbChanged: (c: CardDbStatus) => void;
  onStorageSummaryRefresh: () => void;
}

const QUALITY_OPTIONS: {
  id: RecordingQuality;
  title: string;
  specH264: string;
  specHevc: string;
  badge?: string;
}[] = [
  {
    id: "ultra60",
    title: "极高画质",
    specH264: "原生分辨率 · 60fps · 上限 35Mbps (High)",
    specHevc: "原生分辨率 · 60fps · 上限 24Mbps (HEVC)",
  },
  {
    id: "native60",
    title: "原生画质",
    specH264: "原生分辨率 · 60fps · 上限 12Mbps",
    specHevc: "原生分辨率 · 60fps · 上限 8.5Mbps (HEVC)",
    badge: "默认",
  },
  {
    id: "1080p60",
    title: "1080p 流畅",
    specH264: "1080p · 60fps · 上限 8Mbps",
    specHevc: "1080p · 60fps · 上限 5.5Mbps (HEVC)",
  },
];

const CODEC_OPTIONS: {
  id: RecordingCodec;
  title: string;
  desc: string;
  badge: string;
}[] = [
  {
    id: "h264",
    title: "H.264 (AVC)",
    desc: "最佳兼容性，所有系统与内置播放器直接流畅回放",
    badge: "默认",
  },
  {
    id: "hevc",
    title: "HEVC (H.265)",
    desc: "同画质体积小约 30%，若本机不支持硬编将自动回退 H.264",
    badge: "更省体积",
  },
];

const GLOBAL_THEME_CARDS: {
  id: ThemeMode;
  title: string;
  desc: string;
  icon: React.ReactNode;
}[] = [
  {
    id: "light",
    title: "浅色模式",
    desc: "纯净浅灰白画布与柔和卡片阴影，日间清晰通透",
    icon: <Sun className="h-4 w-4" />,
  },
  {
    id: "system",
    title: "跟随系统",
    desc: "自动同步 Windows 浅色与深色外观设置",
    icon: <Monitor className="h-4 w-4" />,
  },
  {
    id: "dark",
    title: "深色模式",
    desc: "纯黑底色与石墨灰卡片层次，夜间沉浸护眼",
    icon: <Moon className="h-4 w-4" />,
  },
];

const OVERLAY_THEME_OPTIONS: { id: OverlayThemeMode; label: string }[] = [
  { id: "dark", label: "深色毛玻璃（默认）" },
  { id: "light", label: "浅色毛玻璃" },
  { id: "follow", label: "跟随主窗口" },
];

interface ToggleProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  accent?: "blue" | "rose" | "emerald";
  disabled?: boolean;
}

const ToggleSwitch: React.FC<ToggleProps> = ({
  checked,
  onChange,
  accent = "blue",
  disabled = false,
}) => {
  const activeBg =
    accent === "rose"
      ? "bg-rose-500"
      : accent === "emerald"
        ? "bg-emerald-500"
        : "bg-[var(--accent)]";
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => !disabled && onChange(!checked)}
      className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full transition-colors ${
        checked ? activeBg : "bg-black/15 dark:bg-white/15"
      } ${disabled ? "opacity-40 cursor-not-allowed" : ""}`}
    >
      <span
        className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow-sm transition-transform ${
          checked ? "translate-x-[18px]" : "translate-x-[3px]"
        }`}
      />
    </button>
  );
};

interface SettingRowProps {
  title: string;
  description?: string;
  right: React.ReactNode;
  indent?: boolean;
}

const SettingRow: React.FC<SettingRowProps> = ({ title, description, right, indent }) => (
  <div
    className={`flex items-center justify-between gap-4 py-3 ${
      indent ? "pl-4 border-l-2 border-[var(--border-strong)] ml-1" : ""
    }`}
  >
    <div className="min-w-0 space-y-0.5">
      <div className="text-xs font-medium text-[var(--text-primary)]">{title}</div>
      {description && (
        <div className="text-[11px] text-[var(--text-secondary)] leading-relaxed">
          {description}
        </div>
      )}
    </div>
    <div className="shrink-0">{right}</div>
  </div>
);

export const SettingsPage: React.FC<Props> = ({
  settings,
  logConfig,
  cardDb,
  storageSummary,
  platformCapabilities,
  onSettingsChanged,
  onLogConfigChanged,
  onCardDbChanged,
  onStorageSummaryRefresh,
}) => {
  const [syncing, setSyncing] = useState(false);
  const [fixingLog, setFixingLog] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [recordingDirDraft, setRecordingDirDraft] = useState(settings?.recordingDir ?? "");
  const [ffmpegPathDraft, setFfmpegPathDraft] = useState(settings?.ffmpegPath ?? "");
  const [ffmpegDetect, setFfmpegDetect] = useState<FfmpegDetectResult | null>(null);
  const [detectingFfmpeg, setDetectingFfmpeg] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [appLogPath, setAppLogPath] = useState<string>("");
  const [counterDefs, setCounterDefs] = useState<CounterDefinition[]>([]);
  const [counterModalOpen, setCounterModalOpen] = useState(false);
  const [hotkeyRecording, setHotkeyRecording] = useState(false);
  const [hotkeyPreview, setHotkeyPreview] = useState<string | null>(null);
  const [hotkeyError, setHotkeyError] = useState<string | null>(null);
  const [overlayTempHidden, setOverlayTempHidden] = useState(false);
  const [capabilities, setCapabilities] = useState<PlatformCapabilities>(() =>
    normalizePlatformCapabilities(platformCapabilities)
  );
  const [refreshingCapabilities, setRefreshingCapabilities] = useState(false);

  useEffect(() => {
    setCapabilities(normalizePlatformCapabilities(platformCapabilities));
  }, [platformCapabilities]);

  const refreshCapabilities = async () => {
    setRefreshingCapabilities(true);
    try {
      const next = await api.getPlatformCapabilities();
      if (!capabilities.macosAccessibilityGranted && next.macosAccessibilityGranted) {
        setMsg("已检测到辅助功能授权，全局滚轮监听已自动恢复");
      }
      setCapabilities(next);
    } finally {
      setRefreshingCapabilities(false);
    }
  };

  useEffect(() => {
    api
      .getAppLogPath()
      .then(setAppLogPath)
      .catch(() => {});
  }, []);

  useEffect(() => {
    let active = true;
    api
      .getOverlayTempHidden()
      .then((hidden) => {
        if (active) setOverlayTempHidden(Boolean(hidden));
      })
      .catch(() => {});
    const unlisten = events.onOverlayTempHiddenChanged((hidden) => {
      if (active) setOverlayTempHidden(Boolean(hidden));
    });
    return () => {
      active = false;
      void unlisten.then((fn) => fn());
    };
  }, []);

  useEffect(() => {
    let active = true;
    api
      .listCounterDefinitions()
      .then((defs) => {
        if (active) setCounterDefs(Array.isArray(defs) ? defs : []);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    setRecordingDirDraft(settings?.recordingDir ?? "");
    setFfmpegPathDraft(settings?.ffmpegPath ?? "");
  }, [settings?.recordingDir, settings?.ffmpegPath]);

  // Self-heal if settings hasn't loaded yet (never silently render blank!)
  useEffect(() => {
    if (settings) {
      setLoadError(null);
      return;
    }
    let active = true;
    api
      .getSettings()
      .then((s) => {
        if (active) {
          onSettingsChanged(s);
          setLoadError(null);
        }
      })
      .catch((err) => {
        if (active) setLoadError(String(err));
      });
    return () => {
      active = false;
    };
  }, [settings, onSettingsChanged]);

  if (!settings) {
    return (
      <div className="mx-auto max-w-4xl py-16 text-center space-y-3">
        <div className="text-sm font-medium text-[var(--text-secondary)]">
          {loadError ? "读取系统设置失败" : "正在加载系统设置..."}
        </div>
        {loadError && (
          <div className="mx-auto max-w-md rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-700 dark:text-rose-200 font-mono">
            {loadError}
          </div>
        )}
        <button
          type="button"
          onClick={() => {
            setLoadError(null);
            api
              .getSettings()
              .then(onSettingsChanged)
              .catch((e) => setLoadError(String(e)));
          }}
          className="apple-btn-primary rounded-xl px-4 py-2 text-xs font-semibold"
        >
          重新加载设置
        </button>
      </div>
    );
  }

  const activeThemeMode = normalizeThemeMode(settings.themeMode);
  const activeOverlayTheme = normalizeOverlayThemeMode(settings.overlayTheme);

  const activeQuality: RecordingQuality = (["ultra60", "native60", "1080p60"] as const).includes(
    settings.recordingQuality
  )
    ? settings.recordingQuality
    : "native60";

  const activeCodec: RecordingCodec = settings.recordingCodec === "hevc" ? "hevc" : "h264";

  const dirDirty = recordingDirDraft.trim() !== (settings.recordingDir ?? "").trim();
  const ffmpegDirty = ffmpegPathDraft.trim() !== (settings.ffmpegPath ?? "").trim();

  const updateSettings = async (patch: Partial<AppSettings>) => {
    const saved = await api.patchSettings(patch);
    onSettingsChanged(saved);
  };

  const saveHotkeySettings = async (patch: Partial<AppSettings>) => {
    try {
      const saved = await api.patchSettings(patch);
      onSettingsChanged(saved);
      setHotkeyError(null);
      try {
        const status = await api.getOverlayHotkeyStatus();
        if (status.error) setHotkeyError(status.error);
      } catch {
        // Status probe is advisory only; settings save already succeeded.
      }
    } catch (err) {
      setHotkeyError(typeof err === "string" ? err : String((err as Error)?.message ?? err));
    }
  };

  useEffect(() => {
    let active = true;
    api
      .getOverlayHotkeyStatus()
      .then((status) => {
        if (active && status.error) setHotkeyError(status.error);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [settings?.overlayToggleHotkeyEnabled, settings?.overlayToggleHotkey]);

  useEffect(() => {
    if (!hotkeyRecording) return;
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        setHotkeyRecording(false);
        setHotkeyPreview(null);
        return;
      }
      const result = hotkeyFromKeyboardEvent({
        key: event.key,
        code: event.code,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        metaKey: event.metaKey,
      });
      if (result.error) {
        setHotkeyError(result.error);
        if (result.preview) setHotkeyPreview(result.preview);
        return;
      }
      if (result.preview) {
        setHotkeyPreview(result.preview);
        return;
      }
      if (result.value) {
        setHotkeyRecording(false);
        setHotkeyPreview(null);
        void saveHotkeySettings({
          overlayToggleHotkey: result.value,
          overlayToggleHotkeyEnabled: true,
        });
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [hotkeyRecording]);

  const enabledCounterCount = countEnabledCounters(
    counterDefs,
    settings?.disabledCounters ?? []
  );
  const totalCounterCount = counterDefs.length;
  const someCountersDisabled =
    totalCounterCount > 0 && enabledCounterCount < totalCounterCount;

  const handleSaveRecordingDir = async () => {
    await updateSettings({ recordingDir: recordingDirDraft.trim() });
    onStorageSummaryRefresh();
    setMsg("已保存录像存放目录（旧录像仍可正常播放）");
  };

  const handleSaveFfmpegPath = async () => {
    await updateSettings({ ffmpegPath: ffmpegPathDraft.trim() });
    setMsg("已保存 FFmpeg 路径配置");
  };

  const handleDetectFfmpeg = async () => {
    setDetectingFfmpeg(true);
    try {
      const res = await api.detectFfmpegPath(ffmpegPathDraft.trim());
      setFfmpegDetect(res);
      if (res.found) {
        setMsg(`检测成功：${res.version ?? "FFmpeg 可用"}`);
      } else {
        setMsg("未检测到 FFmpeg：请填写本机 ffmpeg.exe 完整路径或将其加入系统 PATH");
      }
    } catch (e) {
      setMsg(`检测失败：${String(e)}`);
    } finally {
      setDetectingFfmpeg(false);
    }
  };

  const handleApplyLogConfig = async () => {
    setFixingLog(true);
    setMsg(null);
    try {
      const status = await api.applyLogConfig();
      onLogConfigChanged(status);
      setMsg("已备份原配置并成功写入 log.config（若炉石正在运行请重启游戏生效）");
    } catch (e) {
      setMsg(`配置失败：${String(e)}`);
    } finally {
      setFixingLog(false);
    }
  };

  const handleSyncCardDb = async (locale?: string) => {
    setSyncing(true);
    setMsg(null);
    try {
      const targetLocale = locale ?? settings.locale;
      const status = await api.syncCardDb(targetLocale);
      onCardDbChanged(status);
      if (locale && locale !== settings.locale) {
        await updateSettings({ locale });
      }
      setMsg(`已同步 HearthstoneJSON（${status.locale}），共缓存 ${status.cardCount} 张卡牌数据`);
    } catch (e) {
      setMsg(`同步失败（将使用本地缓存/内置数据）：${String(e)}`);
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div className="mx-auto max-w-4xl space-y-6 pb-8">
      {/* Page Header */}
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-[var(--border)] pb-3">
        <div>
          <h1 className="text-lg font-bold tracking-tight text-[var(--text-primary)]">系统设置</h1>
          <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
            管理外观主题、对局录屏、透明浮窗、性能监测以及炉石日志环境
          </p>
        </div>
      </div>

      {/* Feedback Banner */}
      {msg && (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] px-4 py-2.5 text-xs text-[var(--accent-text)]">
          <span>{msg}</span>
          <button
            onClick={() => setMsg(null)}
            className="rounded p-0.5 text-[var(--accent-text)] hover:bg-[var(--bg-hover)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* macOS system permission status */}
      {capabilities.os === "macos" && (
        <section className="apple-card rounded-2xl overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] px-5 py-4">
            <div className="flex items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent)]">
                <ShieldCheck className="h-4 w-4" />
              </div>
              <div>
                <div className="text-sm font-semibold text-[var(--text-primary)]">macOS 系统权限状态</div>
                <div className="text-[11px] text-[var(--text-secondary)]">
                  未授权不影响核心记牌、浮窗置顶与 Ctrl+Shift+H 快捷键。
                </div>
              </div>
            </div>
            <button
              type="button"
              disabled={refreshingCapabilities}
              onClick={() => void refreshCapabilities()}
              className="apple-btn-secondary inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshingCapabilities ? "animate-spin" : ""}`} />
              刷新状态
            </button>
          </div>
          <div className="p-5 space-y-3">
            <div
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border)] bg-[var(--bg-elevated)] px-3.5 py-3"
            >
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
                  {capabilities.macosAccessibilityGranted ? (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                  ) : (
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                  )}
                  <span>辅助功能权限（可选）</span>
                  <span
                    className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                      capabilities.macosAccessibilityGranted
                        ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                        : "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                    }`}
                  >
                    {capabilities.macosAccessibilityGranted ? "已授权" : "未授权"}
                  </span>
                </div>
                <div className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
                  仅用于锁定穿透状态下使用滚轮滚动长牌库。
                </div>
              </div>
              <button
                type="button"
                onClick={() =>
                  void api.openMacosPrivacySettings("accessibility").catch((err) => setMsg(String(err)))
                }
                className="apple-btn-secondary inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium"
              >
                打开系统设置
              </button>
            </div>
            <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-elevated)] px-3.5 py-3 text-[11px] leading-relaxed text-[var(--text-secondary)]">
              <span className="font-semibold text-[var(--text-primary)]">全屏「游戏模式」提示：</span>
              全屏模式下 macOS 会自动开启「游戏模式」并限制后台浮窗帧率；若遇到浮窗拖动卡顿，可在屏幕顶部菜单栏点击游戏手柄图标关闭「游戏模式」，或将炉石切为窗口模式。
            </div>
            <p className="text-[11px] leading-relaxed text-[var(--text-tertiary)]">
              授权后请返回本页点击「刷新状态」。
            </p>
          </div>
        </section>
      )}

      {/* 0. Appearance & Theme */}
      <section className="apple-card rounded-2xl overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent)]">
              <Palette className="h-4 w-4" />
            </div>
            <div>
              <div className="text-sm font-semibold text-[var(--text-primary)]">外观主题</div>
              <div className="text-[11px] text-[var(--text-secondary)]">
                主窗口同步适配 Windows 原生标题栏，游戏内浮窗可独立选择毛玻璃深浅
              </div>
            </div>
          </div>
        </div>

        <div className="p-5 space-y-4">
          {/* Global Theme Mode Cards */}
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            {GLOBAL_THEME_CARDS.map((opt) => {
              const selected = activeThemeMode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => updateSettings({ themeMode: opt.id })}
                  className={`group flex flex-col items-start rounded-xl border p-3.5 text-left transition-all ${
                    selected
                      ? "border-[var(--accent)] bg-[var(--accent-soft)] ring-1 ring-[var(--accent-border)]"
                      : "border-[var(--border)] bg-[var(--bg-subtle)] hover:border-[var(--border-strong)]"
                  }`}
                >
                  {/* Mini Visual Swatch Preview */}
                  <div className="mb-2.5 flex w-full items-center justify-between">
                    <div
                      className={`flex h-7 w-7 items-center justify-center rounded-lg transition-colors ${
                        selected
                          ? "bg-[var(--accent)] text-white"
                          : "bg-[var(--bg-elevated)] text-[var(--text-secondary)] border border-[var(--border)]"
                      }`}
                    >
                      {opt.icon}
                    </div>
                    <div className="flex h-5 w-11 overflow-hidden rounded-md border border-black/15 dark:border-white/15">
                      {opt.id === "light" && (
                        <>
                          <div className="w-3.5 bg-[#fbfbfd] border-r border-black/10" />
                          <div className="flex-1 bg-[#f5f5f7] p-0.5 flex items-center justify-center">
                            <div className="h-2 w-4 rounded-sm bg-[#ffffff] border border-black/10" />
                          </div>
                        </>
                      )}
                      {opt.id === "dark" && (
                        <>
                          <div className="w-3.5 bg-[#121214] border-r border-white/10" />
                          <div className="flex-1 bg-[#000000] p-0.5 flex items-center justify-center">
                            <div className="h-2 w-4 rounded-sm bg-[#141416] border border-white/15" />
                          </div>
                        </>
                      )}
                      {opt.id === "system" && (
                        <>
                          <div className="w-1/2 bg-[#f5f5f7] border-r border-black/15" />
                          <div className="w-1/2 bg-[#0a0a0c]" />
                        </>
                      )}
                    </div>
                  </div>
                  <div
                    className={`text-xs font-semibold ${
                      selected ? "text-[var(--accent-text)]" : "text-[var(--text-primary)]"
                    }`}
                  >
                    {opt.title}
                  </div>
                  <div className="mt-0.5 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                    {opt.desc}
                  </div>
                </button>
              );
            })}
          </div>

          {/* Independent Overlay Theme Selector */}
          <div className="apple-subtle rounded-xl px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-0.5">
                <div className="text-xs font-medium text-[var(--text-primary)]">
                  游戏内透明浮窗外观
                </div>
                <div className="text-[11px] text-[var(--text-secondary)]">
                  炉石棋盘色彩明亮，默认推荐深色毛玻璃以保持最高文字对比度
                </div>
              </div>
              <div className="inline-flex rounded-xl bg-[var(--bg)] p-1 border border-[var(--border)]">
                {OVERLAY_THEME_OPTIONS.map((opt) => {
                  const active = activeOverlayTheme === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => updateSettings({ overlayTheme: opt.id })}
                      className={`rounded-lg px-2.5 py-1 text-[11px] font-medium transition-all ${
                        active
                          ? "bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-sm ring-1 ring-[var(--border-strong)] font-semibold"
                          : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      </section>

      {showsRecordingUi(capabilities) && (
        <>
      {/* 1. Video Recording & Replay */}
      <section className="apple-card rounded-2xl overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-rose-500/12 text-rose-500">
              <Film className="h-4 w-4" />
            </div>
            <div>
              <div className="text-sm font-semibold text-[var(--text-primary)]">对局录屏与回放</div>
              <div className="text-[11px] text-[var(--text-secondary)]">
                原生窗口捕获 + 全 GPU 零拷贝硬编 + 游戏进程独占音频，画面不含记牌器浮窗
              </div>
            </div>
          </div>

          <div className="flex items-center gap-3">
            {storageSummary && (
              <span className="apple-subtle rounded-full px-2.5 py-1 text-[11px] text-[var(--text-secondary)]">
                已存{" "}
                <strong className="text-[var(--text-primary)]">
                  {storageSummary.totalCount}
                </strong>{" "}
                局 ·{" "}
                <strong className="text-[var(--text-primary)]">
                  {formatBytes(storageSummary.totalBytes)}
                </strong>
              </span>
            )}
            <div className="flex items-center gap-2">
              <span className="text-xs text-[var(--text-secondary)]">
                {settings.recordingEnabled ? "自动录屏已开启" : "自动录屏已关闭"}
              </span>
              <ToggleSwitch
                checked={settings.recordingEnabled}
                onChange={(v) => updateSettings({ recordingEnabled: v })}
                accent="rose"
              />
            </div>
          </div>
        </div>

        <div className="p-5 space-y-5">
          {/* Quality Preset Cards */}
          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-[var(--text-primary)]">录制画质档位</span>
              <span className="text-[11px] text-[var(--text-secondary)]">
                对局开始自动录制，结算后延录 4 秒，低于 15 秒短局自动丢弃
              </span>
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              {QUALITY_OPTIONS.map((opt) => {
                const selected = activeQuality === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => updateSettings({ recordingQuality: opt.id })}
                    className={`flex flex-col items-start rounded-xl border p-3 text-left transition-all ${
                      selected
                        ? "border-[var(--accent)] bg-[var(--accent-soft)] ring-1 ring-[var(--accent-border)]"
                        : "border-[var(--border)] bg-[var(--bg-subtle)] hover:border-[var(--border-strong)]"
                    }`}
                  >
                    <div className="flex w-full items-center justify-between">
                      <span
                        className={`text-xs font-semibold ${
                          selected ? "text-[var(--accent-text)]" : "text-[var(--text-primary)]"
                        }`}
                      >
                        {opt.title}
                      </span>
                      {opt.badge && (
                        <span className="rounded bg-[var(--bg-elevated)] border border-[var(--border)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                          {opt.badge}
                        </span>
                      )}
                    </div>
                    <span className="mt-1 text-[11px] text-[var(--text-secondary)]">
                      {activeCodec === "hevc" ? opt.specHevc : opt.specH264}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Video Codec Selector (H.264 / HEVC) */}
          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-[var(--text-primary)]">视频编码格式</span>
              <span className="text-[11px] text-[var(--text-secondary)]">
                默认优先走 DXGI 全 GPU 零拷贝硬件编码，不兼容显卡自动回退
              </span>
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              {CODEC_OPTIONS.map((opt) => {
                const selected = activeCodec === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => updateSettings({ recordingCodec: opt.id })}
                    className={`flex flex-col items-start rounded-xl border p-3 text-left transition-all ${
                      selected
                        ? "border-[var(--accent)] bg-[var(--accent-soft)] ring-1 ring-[var(--accent-border)]"
                        : "border-[var(--border)] bg-[var(--bg-subtle)] hover:border-[var(--border-strong)]"
                    }`}
                  >
                    <div className="flex w-full items-center justify-between">
                      <span
                        className={`text-xs font-semibold ${
                          selected ? "text-[var(--accent-text)]" : "text-[var(--text-primary)]"
                        }`}
                      >
                        {opt.title}
                      </span>
                      <span className="rounded bg-[var(--bg-elevated)] border border-[var(--border)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                        {opt.badge}
                      </span>
                    </div>
                    <span className="mt-1 text-[11px] text-[var(--text-secondary)] leading-relaxed">
                      {opt.desc}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Retention Policy Row */}
          <div className="apple-subtle rounded-xl px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-0.5">
                <div className="text-xs font-medium text-[var(--text-primary)]">
                  自动保留最近录像局数
                </div>
                <div className="text-[11px] text-[var(--text-secondary)]">
                  超出时自动清理最早的未收藏 MP4（仅删视频，保留文字战绩）
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                {[5, 10, 20, 50].map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => updateSettings({ recordingMaxCount: n })}
                    className={`rounded-lg px-2.5 py-1.5 text-[11px] font-medium transition ${
                      settings.recordingMaxCount === n
                        ? "apple-btn-primary"
                        : "apple-btn-secondary"
                    }`}
                  >
                    {n} 局
                  </button>
                ))}
                <input
                  type="number"
                  min={1}
                  max={200}
                  value={settings.recordingMaxCount}
                  onChange={(e) => {
                    const v = Math.max(1, Math.min(200, Number(e.target.value) || 10));
                    updateSettings({ recordingMaxCount: v });
                  }}
                  className="apple-input ml-1 w-16 rounded-lg px-2.5 py-1.5 text-center text-xs"
                  title="自定义保留局数"
                />
              </div>
            </div>
          </div>

          {/* Storage Directory & FFmpeg Path */}
          <div className="apple-subtle divide-y divide-[var(--border)] rounded-xl px-4">
            <div className="py-3.5 space-y-2">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-medium text-[var(--text-primary)]">录像存放目录</span>
                <button
                  type="button"
                  onClick={() => api.openRecordingsRoot()}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--accent-text)] hover:underline"
                >
                  <FolderOpen className="h-3.5 w-3.5" /> 打开当前目录
                </button>
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={recordingDirDraft}
                  onChange={(e) => setRecordingDirDraft(e.target.value)}
                  placeholder="留空默认保存到系统「视频/HearthLens」，或填写自定义目录如 D:\HearthLensReplays"
                  className="apple-input min-w-0 flex-1 rounded-lg bg-[var(--bg-elevated)] px-3 py-2 text-xs"
                />
                <button
                  type="button"
                  disabled={!dirDirty}
                  onClick={handleSaveRecordingDir}
                  className={`inline-flex items-center gap-1 rounded-lg px-3.5 py-2 text-xs font-semibold transition ${
                    dirDirty
                      ? "apple-btn-primary"
                      : "border border-[var(--border)] bg-[var(--bg-elevated)] text-[var(--text-tertiary)] cursor-not-allowed"
                  }`}
                >
                  <Save className="h-3.5 w-3.5" /> 保存
                </button>
              </div>
              {storageSummary && (
                <div className="text-[11px] text-[var(--text-tertiary)] truncate">
                  当前生效：
                  <span className="font-mono text-[var(--text-secondary)]">
                    {storageSummary.effectiveDir}
                  </span>
                </div>
              )}
            </div>

            <div className="py-3.5 space-y-2">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-medium text-[var(--text-primary)]">
                  本机 FFmpeg 路径（可选）
                </span>
                <span className="text-[11px] text-[var(--text-tertiary)]">
                  仅在单局录像手动点击「压缩」时调用
                </span>
              </div>
              <div className="flex flex-wrap gap-2">
                <input
                  type="text"
                  value={ffmpegPathDraft}
                  onChange={(e) => setFfmpegPathDraft(e.target.value)}
                  placeholder="留空自动从系统 PATH 查找，或填完整路径如 C:\tools\ffmpeg.exe"
                  className="apple-input min-w-[220px] flex-1 rounded-lg bg-[var(--bg-elevated)] px-3 py-2 text-xs"
                />
                <button
                  type="button"
                  disabled={detectingFfmpeg}
                  onClick={handleDetectFfmpeg}
                  className="rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-2 text-xs font-medium text-[var(--accent-text)] hover:brightness-105 disabled:opacity-50 transition"
                >
                  {detectingFfmpeg ? "检测中..." : "检测"}
                </button>
                <button
                  type="button"
                  disabled={!ffmpegDirty}
                  onClick={handleSaveFfmpegPath}
                  className={`inline-flex items-center gap-1 rounded-lg px-3.5 py-2 text-xs font-semibold transition ${
                    ffmpegDirty
                      ? "apple-btn-primary"
                      : "border border-[var(--border)] bg-[var(--bg-elevated)] text-[var(--text-tertiary)] cursor-not-allowed"
                  }`}
                >
                  <Save className="h-3.5 w-3.5" /> 保存
                </button>
              </div>
              {ffmpegDetect && (
                <div
                  className={`text-[11px] font-medium ${
                    ffmpegDetect.found
                      ? "text-emerald-600 dark:text-emerald-400"
                      : "text-amber-600 dark:text-amber-400"
                  }`}
                >
                  {ffmpegDetect.found
                    ? `已就绪：${ffmpegDetect.version}`
                    : "未检测到 FFmpeg，可在需要手动二次压缩时再配置"}
                </div>
              )}
            </div>
          </div>
        </div>
      </section>
        </>
      )}
      {/* 2. Overlay Visuals, Interaction & FPS Monitor */}
      <section className="apple-card rounded-2xl overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent)]">
              <Sliders className="h-4 w-4" />
            </div>
            <div>
              <div className="text-sm font-semibold text-[var(--text-primary)]">
                透明浮窗与性能监测
              </div>
              <div className="text-[11px] text-[var(--text-secondary)]">
                调节游戏内浮窗尺寸、窗口跟随行为及帧率监测小条
              </div>
            </div>
          </div>

          <div className="flex flex-col items-end gap-1">
            <button
              type="button"
              disabled={overlayTempHidden}
              title={
                overlayTempHidden
                  ? "浮窗已临时隐藏，请先恢复显示后再解锁布局"
                  : undefined
              }
              onClick={async () => {
                if (overlayTempHidden) {
                  setHotkeyError("浮窗已临时隐藏，请先恢复显示后再解锁布局");
                  return;
                }
                try {
                  const next = await api.setOverlayLocked(!settings.overlayLocked);
                  onSettingsChanged(next);
                } catch (err) {
                  setHotkeyError(
                    typeof err === "string" ? err : String((err as Error)?.message ?? err)
                  );
                }
              }}
              className={`flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-semibold transition ${
                settings.overlayLocked ? "apple-btn-secondary" : "apple-btn-primary"
              } ${overlayTempHidden ? "opacity-45 cursor-not-allowed" : ""}`}
            >
              {settings.overlayLocked ? (
                <>
                  <Lock className="h-3.5 w-3.5" /> 浮窗已锁定（鼠标穿透）
                </>
              ) : (
                <>
                  <Unlock className="h-3.5 w-3.5" /> 已解锁拖拽布局
                </>
              )}
            </button>
            {overlayTempHidden && (
              <div
                role="status"
                className="rounded-lg border border-amber-500/35 bg-amber-500/12 px-2 py-1 text-[10px] text-amber-700 dark:text-amber-200"
              >
                浮窗已临时隐藏，请先恢复显示后再解锁布局
              </div>
            )}
          </div>
        </div>

        <div className="p-5 space-y-4">
          <OverlayProfiles settings={settings} onChanged={onSettingsChanged} />
          {/* Appearance Sliders */}
          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <label className="apple-subtle rounded-xl p-3 space-y-2 text-xs">
              <div className="flex justify-between text-[var(--text-secondary)]">
                <span>整体缩放</span>
                <span className="font-mono font-semibold text-[var(--accent-text)]">
                  {Math.round(settings.overlayScale * 100)}%
                </span>
              </div>
              <input
                type="range"
                min={0.75}
                max={1.35}
                step={0.05}
                value={settings.overlayScale}
                onChange={(e) => updateSettings({ overlayScale: Number(e.target.value) })}
                className="w-full accent-[var(--accent)]"
              />
            </label>

            <label className="apple-subtle rounded-xl p-3 space-y-2 text-xs">
              <div className="flex justify-between text-[var(--text-secondary)]">
                <span>面板不透明度</span>
                <span className="font-mono font-semibold text-[var(--accent-text)]">
                  {Math.round(settings.overlayOpacity * 100)}%
                </span>
              </div>
              <input
                type="range"
                min={0.35}
                max={0.95}
                step={0.01}
                value={settings.overlayOpacity}
                onChange={(e) => updateSettings({ overlayOpacity: Number(e.target.value) })}
                className="w-full accent-[var(--accent)]"
              />
            </label>

            <label className="apple-subtle rounded-xl p-3 space-y-2 text-xs">
              <div className="flex justify-between text-[var(--text-secondary)]">
                <span>毛玻璃模糊度</span>
                <span className="font-mono font-semibold text-[var(--accent-text)]">
                  {settings.overlayBlur}px
                </span>
              </div>
              <input
                type="range"
                min={4}
                max={28}
                step={2}
                value={settings.overlayBlur}
                onChange={(e) => updateSettings({ overlayBlur: Number(e.target.value) })}
                className="w-full accent-[var(--accent)]"
              />
            </label>
          </div>

          {/* Behavior & FPS Monitor Rows */}
          <div className="apple-subtle divide-y divide-[var(--border)] rounded-xl px-4">
            <SettingRow
              title="锁定浮窗位置"
              description="开启后固定各浮窗位置并恢复完全鼠标穿透，防止对局中误拖；关闭时可直接按住任意浮窗实时移动"
              right={
                <ToggleSwitch
                  checked={settings.overlayPositionLocked ?? false}
                  onChange={(v) => updateSettings({ overlayPositionLocked: v })}
                />
              }
            />
            <SettingRow
              title="自动跟随炉石传说窗口"
              description="自动对齐炉石客户端坐标与尺寸，切出游戏或非对局场景时自动隐藏浮窗"
              right={
                <ToggleSwitch
                  checked={settings.autoFollowHearthstone}
                  onChange={(v) => updateSettings({ autoFollowHearthstone: v })}
                />
              }
            />
            <SettingRow
              title="自动监听剪贴板卡组代码"
              description="复制炉石卡组代码（AAE...）时在主界面顶部弹出快捷导入提示"
              right={
                <ToggleSwitch
                  checked={settings.clipboardWatch}
                  onChange={(v) => updateSettings({ clipboardWatch: v })}
                />
              }
            />
            {capabilities.supportsFpsMonitor && (
              <>
                <SettingRow
                  title="显示游戏帧率监测浮窗"
                  description="在游戏内显示实时游戏 FPS、1% 低帧及录屏编码帧率（不会被录进视频）"
                  right={
                    <div className="flex items-center gap-2">
                      <Activity className="h-3.5 w-3.5 text-emerald-500" />
                      <ToggleSwitch
                        checked={settings.fpsMonitorEnabled}
                        onChange={(v) =>
                          updateSettings({
                            fpsMonitorEnabled: v,
                            ...(v ? {} : { fpsMonitorAlwaysVisible: false }),
                          })
                        }
                        accent="emerald"
                      />
                    </div>
                  }
                />
                <SettingRow
                  indent
                  title="非对局时单独常驻显示帧率浮窗"
                  description="开启后在大厅、收藏、选牌界面也会单独显示左上角帧率条（记牌器面板仍保持隐藏）"
                  right={
                    <ToggleSwitch
                      checked={settings.fpsMonitorAlwaysVisible}
                      onChange={(v) =>
                        updateSettings({
                          fpsMonitorAlwaysVisible: v,
                          ...(v ? { fpsMonitorEnabled: true } : {}),
                        })
                      }
                      accent="emerald"
                    />
                  }
                />
              </>
            )}
            <SettingRow
              title="自适应游戏窗口缩放"
              description="根据当前游戏窗口高度自动缩放浮窗（0.65×–1.35× 再乘整体缩放），并自动映射锚点坐标与防越界兜底"
              right={
                <ToggleSwitch
                  checked={settings.overlayAutoScale ?? true}
                  onChange={(v) => updateSettings({ overlayAutoScale: v })}
                />
              }
            />
            <SettingRow
              title="全局快捷键隐藏 / 恢复所有浮窗"
              description={`按下快捷键立即隐藏或恢复全部浮窗（含直播浮窗），新一局开始时自动解除隐藏；支持 Ctrl / ${hotkeyAltLabel(capabilities)} / Shift + 字母 / 数字 / F1-F12`}
              right={
                <div className="flex flex-col items-end gap-1.5">
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <ToggleSwitch
                      checked={settings.overlayToggleHotkeyEnabled ?? true}
                      onChange={(v) => void saveHotkeySettings({ overlayToggleHotkeyEnabled: v })}
                    />
                    <button
                      type="button"
                      aria-label="快捷键录制器"
                      onClick={() => {
                        setHotkeyError(null);
                        setHotkeyPreview(null);
                        setHotkeyRecording(true);
                      }}
                      className={`rounded-lg border px-2.5 py-1 font-mono text-[11px] font-semibold transition cursor-pointer ${
                        hotkeyRecording
                          ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent-text)]"
                          : "border-[var(--border)] bg-[var(--bg-subtle)] text-[var(--text-primary)] hover:border-[var(--border-strong)]"
                      }`}
                    >
                      {hotkeyRecording
                        ? hotkeyPreview || "请按下快捷键…"
                        : settings.overlayToggleHotkey?.trim() || "未设置快捷键"}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setHotkeyRecording(false);
                        setHotkeyPreview(null);
                        void saveHotkeySettings({ overlayToggleHotkey: "" });
                      }}
                      className="apple-btn-secondary rounded-lg px-2 py-1 text-[11px] font-medium cursor-pointer"
                    >
                      清空
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setHotkeyRecording(false);
                        setHotkeyPreview(null);
                        void saveHotkeySettings({
                          overlayToggleHotkey: DEFAULT_OVERLAY_TOGGLE_HOTKEY,
                          overlayToggleHotkeyEnabled: true,
                        });
                      }}
                      className="apple-btn-secondary rounded-lg px-2 py-1 text-[11px] font-medium cursor-pointer"
                    >
                      恢复默认
                    </button>
                  </div>
                  {hotkeyError && (
                    <div
                      role="alert"
                      className="max-w-[360px] rounded-lg border border-rose-500/35 bg-rose-500/12 px-2 py-1 text-right text-[10px] leading-relaxed text-rose-700 dark:text-rose-200"
                    >
                      {hotkeyError}
                    </div>
                  )}
                </div>
              }
            />
          </div>
        </div>
      </section>

      {/* 2.5 Pure-Log Gameplay Enhancement Toggles */}
      <section className="apple-card rounded-2xl overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent)]">
              <Sparkles className="h-4 w-4" />
            </div>
            <div>
              <div className="text-sm font-semibold text-[var(--text-primary)]">
                对局纯日志辅助模块
              </div>
              <div className="text-[11px] text-[var(--text-secondary)]">
                所有增强模块均遵循“有状态才出现、无状态自动隐藏”，保持牌桌视野清爽
              </div>
            </div>
          </div>
        </div>

        <div className="p-5">
          <div className="apple-subtle divide-y divide-[var(--border)] rounded-xl px-4">
            <SettingRow
              title="对手手牌深度信息"
              description="追踪衍生来源卡、回手显形记忆、手牌附魔列表及费用/身材 Buff，穿透悬停查看详情"
              right={
                <ToggleSwitch
                  checked={settings.showOpponentHandDetails ?? true}
                  onChange={(v) => updateSettings({ showOpponentHandDetails: v })}
                />
              }
            />
            <SettingRow
              title="宇宙套牌牌库重复提醒"
              description="识别宇宙套牌后在牌库顶部实时提示当前牌库有无重复牌（供实时检测牌库的宇宙效果参考，构筑时判定的宇宙牌不受局内塞牌影响）"
              right={
                <ToggleSwitch
                  checked={settings.showHighlanderAlert ?? true}
                  onChange={(v) => updateSettings({ showHighlanderAlert: v })}
                />
              }
            />
            <SettingRow
              title="牌库顶 / 底顺序追踪"
              description="追踪探底、置顶、沉底卡牌位置，收到洗牌事件时自动重置清空"
              right={
                <ToggleSwitch
                  checked={settings.showDeckOrder ?? true}
                  onChange={(v) => updateSettings({ showDeckOrder: v })}
                />
              }
            />
            <SettingRow
              title="墓地 / 复活池 / 弃牌与爆牌追踪"
              description="在敌我浮窗顶部提供一键切换「墓地」标签，按死亡随从、已施放法术、弃牌、爆牌四类展示"
              right={
                <ToggleSwitch
                  checked={settings.showGraveyardTab ?? true}
                  onChange={(v) => updateSettings({ showGraveyardTab: v })}
                />
              }
            />
            <SettingRow
              title="关联衍生牌与侧板展示"
              description="在牌库内树状展示乐队经理/奇利亚斯侧板余量，悬停卡牌时并排展开衍生物与技能卡图"
              right={
                <ToggleSwitch
                  checked={settings.showRelatedCards ?? true}
                  onChange={(v) => updateSettings({ showRelatedCards: v })}
                />
              }
            />
            <SettingRow
              title="机制专属计数器（整合于回合计时条）"
              description="按需在回合计时浮窗下方整合展示克苏恩、兆示、死亡之翼减费、灌注、延系、亚煞极随从法力及疲劳伤害"
              right={
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setCounterModalOpen(true)}
                    title="逐个管理机制计数器开关"
                    className="apple-btn-secondary inline-flex h-5 items-center gap-1 rounded-lg px-2 text-[10px] font-medium leading-none whitespace-nowrap cursor-pointer"
                  >
                    <Sliders className="h-3 w-3" />
                    管理单项 (
                    <span
                      className={
                        someCountersDisabled
                          ? "font-semibold text-amber-600 dark:text-amber-300"
                          : "font-semibold"
                      }
                    >
                      {totalCounterCount > 0
                        ? `${enabledCounterCount}/${totalCounterCount}`
                        : "—/—"}
                    </span>
                    )
                  </button>
                  <ToggleSwitch
                    checked={settings.showCounters ?? true}
                    onChange={(v) => updateSettings({ showCounters: v })}
                  />
                </div>
              }
            />
            <SettingRow
              title="发现 / 随机衍生池预览"
              description="出牌前悬停我方手牌/牌库中的发现牌查看候选池与命中率，悬停对手发现衍生的未知手牌也可查看对手可能的候选池"
              right={
                <ToggleSwitch
                  checked={settings.showDiscoverPool ?? true}
                  onChange={(v) => updateSettings({ showDiscoverPool: v })}
                />
              }
            />
            <SettingRow
              title="换牌阶段起手留牌建议（驴子网数据）"
              description="换牌阶段自动展示手牌的起手胜率影响与保留建议，优先秒开本地缓存并后台静默同步当前对阵职业数据"
              right={
                <ToggleSwitch
                  checked={settings.showMulliganGuide ?? true}
                  onChange={(v) => updateSettings({ showMulliganGuide: v })}
                />
              }
            />
          </div>
        </div>
      </section>

      {/* 3. Environment: log.config & Card Database */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        {/* log.config Status */}
        <section className="apple-card flex flex-col justify-between rounded-2xl p-5 space-y-4">
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                <FileCog className="h-4 w-4 text-[var(--accent)]" />
                炉石日志配置 (log.config)
              </div>
              {logConfig?.configured ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/12 px-2.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                  <CheckCircle2 className="h-3 w-3" /> 已就绪
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/35 bg-amber-500/12 px-2.5 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                  <AlertTriangle className="h-3 w-3" /> 待配置
                </span>
              )}
            </div>

            <div className="apple-subtle rounded-xl p-3 text-[11px] text-[var(--text-secondary)] space-y-1.5">
              <div className="truncate" title={logConfig?.path ?? "-"}>
                <span className="text-[var(--text-tertiary)]">配置路径：</span>
                <span className="font-mono text-[var(--text-primary)]">
                  {logConfig?.path ?? "-"}
                </span>
              </div>
              <div className="truncate" title={logConfig?.latestLogFile || ""}>
                <span className="text-[var(--text-tertiary)]">最新日志：</span>
                <span className="font-mono text-[var(--text-primary)]">
                  {logConfig?.latestLogFile || "暂未检测到（启动炉石后自动生成）"}
                </span>
              </div>
              {logConfig && logConfig.missingSections.length > 0 && (
                <div className="text-amber-600 dark:text-amber-400">
                  缺失节点：{logConfig.missingSections.join(", ")}
                </div>
              )}
            </div>
          </div>

          <button
            type="button"
            disabled={fixingLog}
            onClick={handleApplyLogConfig}
            className="apple-btn-primary w-full rounded-xl px-4 py-2 text-xs font-semibold disabled:opacity-50"
          >
            {fixingLog ? "正在配置..." : "一键安全备份并合并配置 log.config"}
          </button>
        </section>

        {/* CardDB HearthstoneJSON */}
        <section className="apple-card flex flex-col justify-between rounded-2xl p-5 space-y-4">
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                <Database className="h-4 w-4 text-[var(--accent)]" />
                卡牌数据库 (HearthstoneJSON)
              </div>
              <span className="apple-subtle rounded-full px-2.5 py-0.5 text-[11px] text-[var(--text-secondary)]">
                <strong className="text-[var(--text-primary)]">{cardDb?.cardCount ?? 0}</strong>{" "}
                张（{cardDb?.source ?? "builtin"}）
              </span>
            </div>

            <div className="apple-subtle rounded-xl p-3 text-xs">
              <div className="flex items-center justify-between gap-3">
                <span className="text-[var(--text-secondary)]">卡牌显示语言</span>
                <AppleSelect
                  aria-label="卡牌显示语言"
                  value={settings.locale}
                  onChange={(v) => handleSyncCardDb(v)}
                  options={[
                    { value: "zhCN", label: "简体中文 (zhCN)" },
                    { value: "zhTW", label: "繁體中文 (zhTW)" },
                    { value: "enUS", label: "English (enUS)" },
                  ]}
                  className="rounded-lg bg-[var(--bg-elevated)] px-3 py-1.5 text-xs"
                />
              </div>
            </div>
          </div>

          <button
            type="button"
            disabled={syncing}
            onClick={() => handleSyncCardDb()}
            className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] px-4 py-2 text-xs font-semibold text-[var(--accent-text)] hover:brightness-105 disabled:opacity-50 transition"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`} />
            {syncing ? "正在拉取最新数据..." : "立即同步最新卡牌数据"}
          </button>
        </section>
      </div>

      {/* 4. Update Preferences */}
      <section className="apple-card rounded-2xl px-5 py-1">
        <SettingRow
          title="启动时自动检查更新"
          description="启动后静默检查一次新版本；发现新版本时仅提醒，点击「立即更新」后才会在验签通过时下载并替换重启"
          right={
            <ToggleSwitch
              checked={settings.autoCheckUpdates !== false}
              onChange={(v) => updateSettings({ autoCheckUpdates: v })}
            />
          }
        />
      </section>

      {/* 5. Runtime Diagnostic Log */}
      <section className="apple-card rounded-2xl p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
              <Activity className="h-4 w-4 text-[var(--accent)]" />
              HearthLens 运行诊断日志
            </div>
            <p className="text-[11px] text-[var(--text-secondary)]">
              自动记录后端错误、Panic 及前端未捕获/初始化异常（单文件上限 2MB 自动轮转，Release 版同样生效）
            </p>
            {appLogPath && (
              <div
                className="truncate font-mono text-[11px] text-[var(--text-tertiary)]"
                title={appLogPath}
              >
                {appLogPath}
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() =>
              api.openLogsFolder().catch((e) => setMsg(`打开日志目录失败：${String(e)}`))
            }
            className="apple-btn-secondary inline-flex shrink-0 items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-medium"
          >
            <FolderOpen className="h-3.5 w-3.5" />
            打开日志目录
          </button>
        </div>
      </section>

      {counterModalOpen && (
        <CounterSettingsModal
          settings={settings}
          definitions={counterDefs}
          onClose={() => setCounterModalOpen(false)}
          onSettingsChanged={onSettingsChanged}
        />
      )}
    </div>
  );
};
