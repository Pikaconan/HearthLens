export interface CardPreviewData {
  cardId: string;
  name: string;
  cost: number;
  rarity: string;
  cardClass?: string;
  text?: string;
  attack?: number | null;
  health?: number | null;
  spellSchool?: string | null;
  races?: string[];
}

export interface CardHoverState {
  card: CardPreviewData;
  left: number;
  top: number;
}

export interface PopoverSize {
  width: number;
  height: number;
}

export interface PopoverViewport {
  width: number;
  height: number;
}

export interface PopoverAnchorRect {
  left: number;
  right: number;
  top: number;
}

export const POPOVER_WIDTH = 248;
export const POPOVER_EST_HEIGHT = 380;
export const POPOVER_VIEWPORT_MARGIN = 12;
export const POPOVER_GAP = 12;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}

function viewportSize(viewport?: PopoverViewport): PopoverViewport {
  if (viewport) return viewport;
  return {
    width: typeof window !== "undefined" ? window.innerWidth : 1280,
    height: typeof window !== "undefined" ? window.innerHeight : 800,
  };
}

/**
 * Initial hover position: prefer the blank side opposite the hovered row
 * (left column -> pop out right; right column -> pop out left) and stay in viewport.
 */
export function computeCardHoverPosition(
  rect: PopoverAnchorRect,
  popoverW: number = POPOVER_WIDTH,
  estH: number = POPOVER_EST_HEIGHT,
  viewport?: PopoverViewport
): { left: number; top: number } {
  const { width: vw, height: vh } = viewportSize(viewport);
  const margin = POPOVER_VIEWPORT_MARGIN;
  let left = rect.left - popoverW - POPOVER_GAP;
  if (left < margin) {
    left = Math.min(rect.right + POPOVER_GAP, vw - popoverW - margin);
  }
  const maxLeft = Math.max(margin, vw - popoverW - margin);
  const top = clamp(rect.top - 40, margin, Math.max(margin, vh - estH - margin));
  return { left: clamp(left, margin, maxLeft), top };
}

/**
 * Re-clamp a desired position against the popover's real rendered size so it
 * never overflows any viewport edge and never jumps when image loads change height.
 */
export function clampPopoverPosition(
  desired: { left: number; top: number },
  size: PopoverSize,
  viewport?: PopoverViewport,
  margin: number = POPOVER_VIEWPORT_MARGIN
): { left: number; top: number } {
  const { width: vw, height: vh } = viewportSize(viewport);
  const maxLeft = Math.max(margin, vw - size.width - margin);
  const maxTop = Math.max(margin, vh - size.height - margin);
  return {
    left: clamp(desired.left, margin, maxLeft),
    top: clamp(desired.top, margin, maxTop),
  };
}
