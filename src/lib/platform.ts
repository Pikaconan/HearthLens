import type { PlatformCapabilities } from "../types/tracker";

/**
 * Safe Windows-compatible defaults. Used before the backend capability probe
 * resolves and as a fallback in tests/mocks where the command is unavailable,
 * so the full-featured Windows experience never regresses.
 */
export const DEFAULT_PLATFORM_CAPABILITIES: PlatformCapabilities = {
  os: "windows",
  supportsRecording: true,
  supportsFpsMonitor: true,
  supportsStreamRankAutoCapture: true,
  supportsBnetAccountSwitch: true,
  macosAccessibilityGranted: true,
  macosScreenRecordingGranted: true,
};

function asBool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

/**
 * Normalize a possibly partial backend payload into a complete capability
 * object. Missing fields fall back to the Windows-compatible defaults so old
 * backends or test mocks never crash or hide features unexpectedly.
 */
export function normalizePlatformCapabilities(
  raw: Partial<PlatformCapabilities> | null | undefined
): PlatformCapabilities {
  const os =
    raw?.os === "macos" || raw?.os === "linux" || raw?.os === "windows"
      ? raw.os
      : DEFAULT_PLATFORM_CAPABILITIES.os;
  const base = os === "macos" ? macosFallback() : DEFAULT_PLATFORM_CAPABILITIES;
  return {
    os,
    supportsRecording: asBool(raw?.supportsRecording, base.supportsRecording),
    supportsFpsMonitor: asBool(raw?.supportsFpsMonitor, base.supportsFpsMonitor),
    supportsStreamRankAutoCapture: asBool(
      raw?.supportsStreamRankAutoCapture,
      base.supportsStreamRankAutoCapture
    ),
    supportsBnetAccountSwitch: asBool(
      raw?.supportsBnetAccountSwitch,
      base.supportsBnetAccountSwitch
    ),
    macosAccessibilityGranted: asBool(
      raw?.macosAccessibilityGranted,
      base.macosAccessibilityGranted
    ),
    macosScreenRecordingGranted: asBool(
      raw?.macosScreenRecordingGranted,
      base.macosScreenRecordingGranted
    ),
  };
}

/** Conservative macOS profile when only `os: "macos"` is known. */
export function macosFallback(): PlatformCapabilities {
  return {
    os: "macos",
    supportsRecording: false,
    supportsFpsMonitor: false,
    supportsStreamRankAutoCapture: false,
    supportsBnetAccountSwitch: false,
    macosAccessibilityGranted: false,
    macosScreenRecordingGranted: false,
  };
}

export type MainTabId =
  | "decks"
  | "cards"
  | "meta"
  | "stats"
  | "accounts"
  | "plugins"
  | "settings"
  | "about";

/** Resolve a requested main tab against platform capabilities. */
export function resolveMainTab(tab: MainTabId, caps: PlatformCapabilities): MainTabId {
  if (tab === "accounts" && !caps.supportsBnetAccountSwitch) return "decks";
  return tab;
}

/** Visible sidebar navigation items for the current platform. */
export function visibleNavTabs<T extends { id: MainTabId }>(
  items: T[],
  caps: PlatformCapabilities
): T[] {
  return items.filter(
    (item) => item.id !== "accounts" || caps.supportsBnetAccountSwitch
  );
}

/** First-launch onboarding steps: macOS without recording skips step 2. */
export function onboardingStepCount(caps: PlatformCapabilities): 1 | 2 {
  return caps.supportsRecording ? 2 : 1;
}

/** Hotkey modifier label shown in settings help text. */
export function hotkeyAltLabel(caps: PlatformCapabilities): string {
  return caps.os === "macos" ? "Alt / Option" : "Alt";
}

/** Whether the stats page shows the recordings tab and recording status banner. */
export function showsRecordingUi(caps: PlatformCapabilities): boolean {
  return caps.supportsRecording;
}
