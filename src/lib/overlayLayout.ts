import type {
  OverlayLayout,
  OverlayPanelKey,
  OverlayPanelLayout,
  PanelPosition,
} from "../types/tracker";

export const OVERLAY_REFERENCE_WIDTH = 1920;
export const OVERLAY_REFERENCE_HEIGHT = 1080;
export const OVERLAY_MIN_AUTO_SCALE = 0.65;
export const OVERLAY_MAX_AUTO_SCALE = 1.35;
export const OVERLAY_VIEWPORT_MARGIN = 8;

export const OVERLAY_PANEL_KEYS: OverlayPanelKey[] = [
  "playerDeck",
  "opponentPanel",
  "secretPanel",
  "turnTimer",
  "playerAttack",
  "opponentAttack",
  "recordingIndicator",
  "fpsMonitor",
  "playerCounters",
  "opponentCounters",
  "discoverPool",
  "mulliganGuide",
  "hearthpilotPanel",
  "aiAdvisorPanel",
  "liveCard",
];

export interface OverlayPanelSize {
  width: number;
  height: number;
}

/** Representative unscaled panel sizes used for anchor mapping and viewport clamping. */
export const OVERLAY_PANEL_SIZES: Record<OverlayPanelKey, OverlayPanelSize> = {
  playerDeck: { width: 240, height: 520 },
  opponentPanel: { width: 240, height: 468 },
  secretPanel: { width: 224, height: 280 },
  turnTimer: { width: 228, height: 300 },
  playerAttack: { width: 140, height: 38 },
  opponentAttack: { width: 140, height: 38 },
  recordingIndicator: { width: 220, height: 38 },
  fpsMonitor: { width: 260, height: 38 },
  playerCounters: { width: 360, height: 300 },
  opponentCounters: { width: 360, height: 300 },
  discoverPool: { width: 288, height: 300 },
  mulliganGuide: { width: 264, height: 360 },
  hearthpilotPanel: { width: 360, height: 420 },
  aiAdvisorPanel: { width: 360, height: 420 },
  liveCard: { width: 380, height: 260 },
};

/** Default layout positions for the 1920x1080 reference viewport. */
export const DEFAULT_OVERLAY_PANEL_POSITIONS: OverlayPanelLayout = {
  playerDeck: { x: 1664, y: 40 },
  opponentPanel: { x: 16, y: 40 },
  secretPanel: { x: 268, y: 40 },
  turnTimer: { x: 846, y: 14 },
  playerAttack: { x: 1512, y: 713 },
  opponentAttack: { x: 1512, y: 238 },
  recordingIndicator: { x: 610, y: 14 },
  fpsMonitor: { x: 16, y: 14 },
  playerCounters: { x: 268, y: 799 },
  opponentCounters: { x: 268, y: 151 },
  discoverPool: { x: 268, y: 281 },
  mulliganGuide: { x: 828, y: 173 },
  hearthpilotPanel: { x: 268, y: 238 },
  aiAdvisorPanel: { x: 1292, y: 180 },
  liveCard: { x: 8, y: -1 },
};

const CENTER_ANCHORED_KEYS: ReadonlySet<OverlayPanelKey> = new Set([
  "turnTimer",
  "recordingIndicator",
  "mulliganGuide",
]);

export type OverlayAnchorMode = "left" | "right" | "center";

export interface OverlayViewport {
  width: number;
  height: number;
}

export interface ResolveOverlayLayoutOptions {
  viewportWidth: number;
  viewportHeight: number;
  overlayScale?: number;
  overlayAutoScale?: boolean;
  panelSizes?: Partial<Record<OverlayPanelKey, OverlayPanelSize>>;
}

export interface ResolvedOverlayLayout {
  layout: OverlayPanelLayout;
  scale: number;
  referenceWidth: number;
  referenceHeight: number;
}

function safePositive(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

export function resolveReferenceViewport(layout?: Partial<OverlayLayout> | null): OverlayViewport {
  return {
    width: safePositive(layout?.referenceWidth, OVERLAY_REFERENCE_WIDTH),
    height: safePositive(layout?.referenceHeight, OVERLAY_REFERENCE_HEIGHT),
  };
}

export function normalizeOverlayScale(scale: unknown): number {
  return typeof scale === "number" && Number.isFinite(scale) && scale > 0 ? scale : 1;
}

export function computeEffectiveOverlayScale(
  viewportHeight: number,
  overlayScale: number | null | undefined,
  overlayAutoScale: boolean
): number {
  const base = normalizeOverlayScale(overlayScale);
  if (!overlayAutoScale) return base;
  const height = safePositive(viewportHeight, OVERLAY_REFERENCE_HEIGHT);
  const autoFactor = clamp(
    height / OVERLAY_REFERENCE_HEIGHT,
    OVERLAY_MIN_AUTO_SCALE,
    OVERLAY_MAX_AUTO_SCALE
  );
  return autoFactor * base;
}

export function resolvePanelSize(
  key: OverlayPanelKey,
  panelSizes?: Partial<Record<OverlayPanelKey, OverlayPanelSize>>
): OverlayPanelSize {
  const base = OVERLAY_PANEL_SIZES[key];
  const custom = panelSizes?.[key];
  if (
    custom &&
    Number.isFinite(custom.width) &&
    custom.width > 0 &&
    Number.isFinite(custom.height) &&
    custom.height > 0
  ) {
    return custom;
  }
  return base;
}

export function resolvePanelAnchor(
  key: OverlayPanelKey,
  pos: PanelPosition,
  referenceWidth: number,
  referenceScale: number,
  panelSize: OverlayPanelSize
): OverlayAnchorMode {
  if (CENTER_ANCHORED_KEYS.has(key)) return "center";
  const refVisualWidth = panelSize.width * referenceScale;
  const centerX = pos.x + refVisualWidth / 2;
  return centerX > referenceWidth / 2 ? "right" : "left";
}

export function clampPanelPosition(
  key: OverlayPanelKey,
  pos: PanelPosition,
  viewportWidth: number,
  viewportHeight: number,
  scale: number,
  panelSize: OverlayPanelSize,
  margin: number = OVERLAY_VIEWPORT_MARGIN
): PanelPosition {
  const vw = safePositive(viewportWidth, OVERLAY_REFERENCE_WIDTH);
  const vh = safePositive(viewportHeight, OVERLAY_REFERENCE_HEIGHT);
  const effectiveScale = normalizeOverlayScale(scale);
  const visualWidth = Math.min(panelSize.width * effectiveScale, Math.max(1, vw - margin * 2));
  const maxX = Math.max(margin, vw - visualWidth - margin);
  const x = clamp(pos.x, margin, maxX);
  if (key === "liveCard" && pos.y < 0) {
    // Bottom-anchored panels (e.g. live card overlay) keep their negative y sentinel
    // rendered via `bottom: 8px`; only clamp horizontally.
    return { x: Math.round(x), y: Math.round(pos.y) };
  }
  const maxVisualHeight = Math.max(1, vh - margin * 2);
  const visualHeight = Math.min(panelSize.height * effectiveScale, maxVisualHeight);
  const maxY = Math.max(margin, vh - visualHeight - margin);
  const y = clamp(pos.y, margin, maxY);
  return { x: Math.round(x), y: Math.round(y) };
}

export function mapPanelPosition(
  key: OverlayPanelKey,
  pos: PanelPosition,
  options: {
    referenceWidth: number;
    referenceHeight: number;
    viewportWidth: number;
    viewportHeight: number;
    scale: number;
    referenceScale?: number;
    panelSize: OverlayPanelSize;
  }
): PanelPosition {
  const refW = safePositive(options.referenceWidth, OVERLAY_REFERENCE_WIDTH);
  const refH = safePositive(options.referenceHeight, OVERLAY_REFERENCE_HEIGHT);
  const vw = safePositive(options.viewportWidth, refW);
  const vh = safePositive(options.viewportHeight, refH);
  const scale = normalizeOverlayScale(options.scale);
  const referenceScale = normalizeOverlayScale(options.referenceScale ?? options.scale);
  const referenceVisualWidth = options.panelSize.width * referenceScale;
  const visualWidth = options.panelSize.width * scale;
  const anchor = resolvePanelAnchor(key, pos, refW, referenceScale, options.panelSize);

  let x: number;
  if (anchor === "right") {
    const rightMargin = refW - (pos.x + referenceVisualWidth);
    x = vw - rightMargin - visualWidth;
  } else if (anchor === "center") {
    const centerRatio = (pos.x + referenceVisualWidth / 2) / refW;
    x = centerRatio * vw - visualWidth / 2;
  } else {
    x = pos.x;
  }

  let y: number;
  if (key === "liveCard" && pos.y < 0) {
    y = pos.y;
  } else {
    y = pos.y < 0 ? 0 : (pos.y / refH) * vh;
  }

  return clampPanelPosition(
    key,
    { x, y },
    vw,
    vh,
    scale,
    options.panelSize
  );
}

export function resolveOverlayLayout(
  layout: Partial<OverlayLayout> | null | undefined,
  options: ResolveOverlayLayoutOptions
): ResolvedOverlayLayout {
  const reference = resolveReferenceViewport(layout);
  const vw = safePositive(options.viewportWidth, reference.width);
  const vh = safePositive(options.viewportHeight, reference.height);
  const autoScale = options.overlayAutoScale ?? true;
  const scale = computeEffectiveOverlayScale(vh, options.overlayScale, autoScale);
  const referenceScale = computeEffectiveOverlayScale(
    reference.height,
    options.overlayScale,
    autoScale
  );
  const resolved = {} as OverlayPanelLayout;
  const rawPositions = {} as OverlayPanelLayout;
  const panelSizes = {} as Record<OverlayPanelKey, OverlayPanelSize>;
  for (const key of OVERLAY_PANEL_KEYS) {
    const fallback = DEFAULT_OVERLAY_PANEL_POSITIONS[key];
    const raw = layout?.[key];
    const pos =
      raw && Number.isFinite(raw.x) && Number.isFinite(raw.y) ? raw : fallback;
    rawPositions[key] = pos;
    const size = resolvePanelSize(key, options.panelSizes);
    panelSizes[key] = size;
    resolved[key] = mapPanelPosition(key, pos, {
      referenceWidth: reference.width,
      referenceHeight: reference.height,
      viewportWidth: vw,
      viewportHeight: vh,
      scale,
      referenceScale,
      panelSize: size,
    });
  }

  const scaleRatio = scale / referenceScale;
  const margin = OVERLAY_VIEWPORT_MARGIN;
  const maxXFor = (visualWidth: number) =>
    Math.max(margin, vw - Math.min(visualWidth, Math.max(1, vw - margin * 2)) - margin);

  // ---- Attack panels must stay left of the (potentially widened) player deck ----
  const rawDeck = rawPositions.playerDeck;
  const deckSize = panelSizes.playerDeck;
  const refDeckLeft = rawDeck.x;
  const resolvedDeckLeft = resolved.playerDeck.x;
  for (const key of ["playerAttack", "opponentAttack"] as const) {
    const raw = rawPositions[key];
    const size = panelSizes[key];
    const refVisualWidth = size.width * referenceScale;
    const rawRight = raw.x + refVisualWidth;
    const rawCenterX = raw.x + refVisualWidth / 2;
    const wasLeftAndRightSide =
      rawRight <= refDeckLeft + 1 &&
      rawCenterX > reference.width / 2 &&
      raw.y >= rawDeck.y - 120;
    if (!wasLeftAndRightSide) continue;
    const originalGap = Math.max(0, refDeckLeft - rawRight);
    const gap = Math.max(12, originalGap * scaleRatio);
    const currentVisualWidth = size.width * scale;
    const currentRight = resolved[key].x + currentVisualWidth;
    const maxRight = resolvedDeckLeft - gap;
    if (currentRight > maxRight) {
      const shiftedX = clamp(
        maxRight - currentVisualWidth,
        margin,
        maxXFor(currentVisualWidth)
      );
      resolved[key] = { x: Math.round(shiftedX), y: resolved[key].y };
    }
  }

  // ---- Recording indicator must stay left of the centered turn timer ----
  const rawTimer = rawPositions.turnTimer;
  const rawRec = rawPositions.recordingIndicator;
  const timerSize = panelSizes.turnTimer;
  const recSize = panelSizes.recordingIndicator;
  const refTimerLeft = rawTimer.x;
  const refRecRight = rawRec.x + recSize.width * referenceScale;
  const recordingLeftOfTimerInReference =
    rawRec.x < refTimerLeft &&
    rawRec.y >= rawTimer.y - 40 &&
    rawRec.y <= rawTimer.y + 80;
  if (recordingLeftOfTimerInReference) {
    const originalGap = Math.max(0, refTimerLeft - refRecRight);
    const gap = Math.max(12, originalGap * scaleRatio);
    const currentRecWidth = recSize.width * scale;
    const currentRecRight = resolved.recordingIndicator.x + currentRecWidth;
    const timerLeft = resolved.turnTimer.x;
    const maxRight = timerLeft - gap;
    if (currentRecRight > maxRight) {
      const opponentRight =
        resolved.opponentPanel.x + panelSizes.opponentPanel.width * scale;
      const minLeft = Math.max(margin, opponentRight + 8);
      const shiftedX = clamp(
        Math.max(minLeft, maxRight - currentRecWidth),
        margin,
        maxXFor(currentRecWidth)
      );
      resolved.recordingIndicator = {
        x: Math.round(shiftedX),
        y: resolved.recordingIndicator.y,
      };
    }
  }

  return {
    layout: resolved,
    scale,
    referenceWidth: reference.width,
    referenceHeight: reference.height,
  };
}

/**
 * Build a sensible default layout for the current viewport. Anchor points are
 * computed directly in viewport coordinates so small windows never reset off-screen.
 */
export function buildDefaultOverlayLayout(
  viewportWidth: number,
  viewportHeight: number,
  scale: number,
  panelSizes?: Partial<Record<OverlayPanelKey, OverlayPanelSize>>
): OverlayLayout {
  const vw = safePositive(viewportWidth, OVERLAY_REFERENCE_WIDTH);
  const vh = safePositive(viewportHeight, OVERLAY_REFERENCE_HEIGHT);
  const s = normalizeOverlayScale(scale);
  const margin = 16;
  const topBase = 40;
  const positions = {} as OverlayPanelLayout;
  const visual = (key: OverlayPanelKey) => {
    const size = resolvePanelSize(key, panelSizes);
    return { w: size.width * s, h: size.height * s, size };
  };

  const playerDeck = visual("playerDeck");
  positions.playerDeck = {
    x: vw - margin - playerDeck.w,
    y: topBase,
  };
  const opponent = visual("opponentPanel");
  positions.opponentPanel = { x: margin, y: topBase };
  positions.secretPanel = {
    x: margin + opponent.w + 12,
    y: topBase,
  };
  const timer = visual("turnTimer");
  positions.turnTimer = {
    x: (vw - timer.w) / 2,
    y: 14,
  };
  const pAtk = visual("playerAttack");
  const oAtk = visual("opponentAttack");
  const playerDeckX = positions.playerDeck.x;
  const attackX = Math.max(margin, playerDeckX - pAtk.w - 12);
  positions.playerAttack = {
    x: attackX,
    y: (713 / OVERLAY_REFERENCE_HEIGHT) * vh,
  };
  positions.opponentAttack = {
    x: attackX,
    y: (238 / OVERLAY_REFERENCE_HEIGHT) * vh,
  };
  const rec = visual("recordingIndicator");
  const recGap = Math.max(12, 16 * s);
  positions.recordingIndicator = {
    x: Math.max(margin, positions.turnTimer.x - recGap - rec.w),
    y: 14,
  };
  positions.fpsMonitor = { x: margin, y: 14 };
  positions.playerCounters = {
    x: positions.secretPanel.x,
    y: (799 / OVERLAY_REFERENCE_HEIGHT) * vh,
  };
  positions.opponentCounters = {
    x: positions.secretPanel.x,
    y: (151 / OVERLAY_REFERENCE_HEIGHT) * vh,
  };
  positions.discoverPool = {
    x: positions.secretPanel.x,
    y: (281 / OVERLAY_REFERENCE_HEIGHT) * vh,
  };
  const mulligan = visual("mulliganGuide");
  positions.mulliganGuide = {
    x: (vw - mulligan.w) / 2,
    y: (173 / OVERLAY_REFERENCE_HEIGHT) * vh,
  };
  positions.hearthpilotPanel = {
    x: positions.secretPanel.x,
    y: (238 / OVERLAY_REFERENCE_HEIGHT) * vh,
  };
  const ai = visual("aiAdvisorPanel");
  positions.aiAdvisorPanel = {
    x: Math.max(margin, attackX - ai.w - 12),
    y: (180 / OVERLAY_REFERENCE_HEIGHT) * vh,
  };
  positions.liveCard = { x: 8, y: -1 };

  for (const key of OVERLAY_PANEL_KEYS) {
    positions[key] = clampPanelPosition(
      key,
      positions[key],
      vw,
      vh,
      s,
      resolvePanelSize(key, panelSizes)
    );
  }

  return {
    ...positions,
    referenceWidth: vw,
    referenceHeight: vh,
  };
}

function scaleForMaxHeight(scale: number | null | undefined): number {
  if (typeof scale !== "number" || !Number.isFinite(scale) || scale <= 0) return 1;
  return Math.min(10, Math.max(0.5, scale));
}

/**
 * Remaining-viewport max-height for a scrollable panel located at `topY`.
 * Guarantees `topY + visualHeight <= viewportHeight - margin` after transform.
 */
export function buildPanelAvailableMaxHeightCss(
  topY: number,
  viewportHeight: number,
  scale: number | null | undefined = 1,
  margin: number = OVERLAY_VIEWPORT_MARGIN,
  reservedHeaderPx: number = 0
): string {
  const s = normalizeOverlayScale(scale);
  const vh = safePositive(viewportHeight, OVERLAY_REFERENCE_HEIGHT);
  const top = typeof topY === "number" && Number.isFinite(topY) ? Math.max(0, topY) : 0;
  const reserved =
    typeof reservedHeaderPx === "number" && Number.isFinite(reservedHeaderPx)
      ? Math.max(0, reservedHeaderPx)
      : 0;
  const remainingVisual = Math.max(0, vh - margin - top);
  const preTransform = remainingVisual / s - reserved;
  return `${Math.max(0, Math.floor(preTransform))}px`;
}

/** Dynamic pre-transform max-height for the player deck scroll area. */
export function buildPlayerPanelMaxHeightCss(
  scale: number | null | undefined = 1,
  offsetPx: number = 170
): string {
  const s = Number(scaleForMaxHeight(scale).toFixed(4));
  return `max(180px, calc((100vh - ${offsetPx}px) / ${s}))`;
}

/** Dynamic pre-transform max-height for the integrated timer counters area. */
export function buildCounterPanelMaxHeightCss(
  scale: number | null | undefined = 1
): string {
  const s = Number(scaleForMaxHeight(scale).toFixed(4));
  return `max(120px, calc((100vh - 260px) / ${s}))`;
}

/** Dynamic pre-transform max-height for scrollable side panels (secrets/discover/plugins). */
export function buildScrollablePanelMaxHeightCss(
  scale: number | null | undefined = 1,
  offsetPx: number = 160
): string {
  const s = Number(scaleForMaxHeight(scale).toFixed(4));
  return `max(140px, calc((100vh - ${offsetPx}px) / ${s}))`;
}
