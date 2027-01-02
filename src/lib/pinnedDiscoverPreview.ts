import type {
  CardInfo,
  CounterCardEntry,
  DiscoverPoolPreview,
  GameStateSnapshot,
  MechanicCounter,
} from "../types/tracker.ts";
import type { HoverMeta } from "../overlay/targets.ts";

export const MAX_HOVER_POOL_CARDS = 24;
export const MAX_HOVER_COUNTER_POOL_CARDS = 12;
export const PREVIEW_CARD_WIDTH_PX = 208;
export const DISCOVER_POOL_WIDTH_PX = 272;
export const PREVIEW_GAP_PX = 8;
export const VIEWPORT_MARGIN_PX = 12;
export const PINNED_POOL_MAX_HEIGHT_VH = 72;
export const PINNED_POOL_MAX_HEIGHT_CAP_PX = 560;
export const PINNED_POOL_MAX_HEIGHT_CSS = `min(${PINNED_POOL_MAX_HEIGHT_VH}vh, ${PINNED_POOL_MAX_HEIGHT_CAP_PX}px)`;

export interface PreviewAnchorRect {
  left: number;
  right: number;
  top: number;
  bottom?: number;
  width?: number;
  height?: number;
}

export interface PreviewLayoutParams {
  anchorRect: PreviewAnchorRect;
  viewportWidth: number;
  viewportHeight: number;
  totalWidth: number;
  estHeight: number;
  pinned: boolean;
}

export interface PreviewLayoutPosition {
  openLeft: boolean;
  leftPx: number;
  topPx: number;
  pinnedMaxHeightPx: number;
}

export type PinToggleAction = "pin" | "unpin" | "switch";
export type EscapeAction = "unpin_preview" | "lock_overlay" | "none";

export function isPoolCounter(counter: MechanicCounter | null | undefined): boolean {
  if (!counter) return false;
  return counter.poolTitle != null || counter.cards !== undefined;
}

export function isDiscoverPinnableTarget(
  meta: HoverMeta | null | undefined,
  pool: DiscoverPoolPreview | null | undefined
): boolean {
  if (!meta) return false;
  if (meta.kind === "counter") {
    return isPoolCounter(meta.counter);
  }
  if (!pool) return false;
  if (meta.kind === "card") {
    return meta.discoverOwner === "player" || Boolean(meta.isHandCard);
  }
  if (meta.kind === "oppHand") {
    return !meta.hand.revealedCardId && Boolean(meta.hand.creatorCardId);
  }
  return false;
}

export function resolvePinToggleAction(
  currentPinnedKey: string | null | undefined,
  clickedKey: string
): PinToggleAction {
  if (!currentPinnedKey) return "pin";
  if (currentPinnedKey === clickedKey) return "unpin";
  return "switch";
}

export function resolveEscapeAction(options: {
  hasPinnedPreview: boolean;
  overlayLocked: boolean;
}): EscapeAction {
  if (options.hasPinnedPreview) return "unpin_preview";
  if (!options.overlayLocked) return "lock_overlay";
  return "none";
}

export function getVisibleDiscoverCandidates(
  candidates: CardInfo[],
  pinned: boolean
): { shown: CardInfo[]; hiddenCount: number } {
  if (pinned) {
    return { shown: candidates, hiddenCount: 0 };
  }
  const shown = candidates.slice(0, MAX_HOVER_POOL_CARDS);
  return {
    shown,
    hiddenCount: Math.max(0, candidates.length - shown.length),
  };
}

export function getDiscoverPoolFooterHint(
  totalCandidates: number,
  pinned: boolean
): string | null {
  if (pinned) return null;
  const hiddenCount = Math.max(0, totalCandidates - MAX_HOVER_POOL_CARDS);
  if (hiddenCount > 0) {
    return `池中另有 ${hiddenCount} 张 · 双击该牌锁定并滚动查看全部`;
  }
  return "双击该牌可锁定并查看候选卡详情";
}

export function getVisibleCounterPoolCards(
  cards: CounterCardEntry[],
  pinned: boolean
): { shown: CounterCardEntry[]; hiddenCount: number } {
  if (pinned) {
    return { shown: cards, hiddenCount: 0 };
  }
  const shown = cards.slice(0, MAX_HOVER_COUNTER_POOL_CARDS);
  return {
    shown,
    hiddenCount: Math.max(0, cards.length - shown.length),
  };
}

export function getCounterPoolFooterHint(
  cards: CounterCardEntry[],
  pinned: boolean
): string | null {
  if (pinned) return null;
  if (cards.length === 0) {
    return "双击锁定可随出牌与变身实时更新";
  }
  const totalCards = cards.reduce((sum, c) => sum + (c.count ?? 1), 0);
  return `双击锁定可滚动查看全部 ${totalCards} 张并悬停看卡图`;
}

export function resolveLivePinnedCounter(
  state: GameStateSnapshot | null | undefined,
  side: "player" | "opponent",
  counterId: string,
  disabledCounters?: string[] | null
): MechanicCounter | null {
  if (!state || !state.inGame) return null;
  if (disabledCounters?.includes(counterId)) return null;
  const list = side === "player" ? state.playerCounters ?? [] : state.opponentCounters ?? [];
  const found = list.find((c) => c.id === counterId);
  if (!found || !isPoolCounter(found)) return null;
  return {
    ...found,
    label: `${side === "player" ? "我方" : "敌方"} · ${found.label}`,
  };
}

export function getClassShortZh(classId: string | null | undefined): string {
  switch ((classId ?? "").trim().toUpperCase()) {
    case "MAGE":
      return "法";
    case "HUNTER":
      return "猎";
    case "WARRIOR":
      return "战";
    case "DRUID":
      return "德";
    case "PALADIN":
      return "骑";
    case "PRIEST":
      return "牧";
    case "ROGUE":
      return "贼";
    case "SHAMAN":
      return "萨";
    case "WARLOCK":
      return "术";
    case "DEMONHUNTER":
      return "恶";
    case "DEATHKNIGHT":
      return "死";
    default:
      return "中";
  }
}

export function computePinnedPoolMaxHeightPx(viewportHeight: number): number {
  const safeH =
    typeof viewportHeight === "number" && Number.isFinite(viewportHeight) && viewportHeight > 0
      ? viewportHeight
      : 720;
  return Math.min(
    PINNED_POOL_MAX_HEIGHT_CAP_PX,
    Math.max(200, Math.ceil((safeH * PINNED_POOL_MAX_HEIGHT_VH) / 100))
  );
}

export function computePreviewPosition(params: PreviewLayoutParams): PreviewLayoutPosition {
  const { anchorRect, viewportWidth, viewportHeight, totalWidth, estHeight, pinned } = params;
  const safeW =
    typeof viewportWidth === "number" && Number.isFinite(viewportWidth) && viewportWidth > 0
      ? viewportWidth
      : 1280;
  const safeH =
    typeof viewportHeight === "number" && Number.isFinite(viewportHeight) && viewportHeight > 0
      ? viewportHeight
      : 720;

  const pinnedMaxHeightPx = computePinnedPoolMaxHeightPx(safeH);
  const effectiveHeight = pinned ? Math.max(estHeight, pinnedMaxHeightPx) : estHeight;
  const openLeft = anchorRect.left > safeW / 2;

  const maxTop = Math.max(VIEWPORT_MARGIN_PX, safeH - effectiveHeight - VIEWPORT_MARGIN_PX);
  const topPx = Math.max(VIEWPORT_MARGIN_PX, Math.min(maxTop, anchorRect.top - 40));

  const rawLeft = openLeft
    ? anchorRect.left - totalWidth - VIEWPORT_MARGIN_PX
    : anchorRect.right + VIEWPORT_MARGIN_PX;
  const maxLeft = Math.max(VIEWPORT_MARGIN_PX, safeW - totalWidth - VIEWPORT_MARGIN_PX);
  const leftPx = Math.max(VIEWPORT_MARGIN_PX, Math.min(maxLeft, rawLeft));

  return {
    openLeft,
    leftPx,
    topPx,
    pinnedMaxHeightPx,
  };
}
