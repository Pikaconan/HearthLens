import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CLASS_META, cardRenderUrl, rarityAccent } from "../types/tracker";
import {
  computeCardHoverPosition,
  clampPopoverPosition,
  POPOVER_EST_HEIGHT,
  POPOVER_WIDTH,
  type CardHoverState,
  type CardPreviewData,
} from "../lib/cardPopover";

export { computeCardHoverPosition, clampPopoverPosition };
export type { CardHoverState, CardPreviewData };

const RARITY_ZH: Record<string, string> = {
  LEGENDARY: "传说",
  EPIC: "史诗",
  RARE: "稀有",
  COMMON: "普通",
  FREE: "免费",
};

const SPELL_SCHOOL_ZH: Record<string, string> = {
  FIRE: "火焰",
  FROST: "冰霜",
  ARCANE: "奥术",
  NATURE: "自然",
  SHADOW: "暗影",
  HOLY: "神圣",
  FEL: "邪能",
};

const RACE_ZH: Record<string, string> = {
  BEAST: "野兽",
  MURLOC: "鱼人",
  MECHANICAL: "机械",
  DRAGON: "龙",
  DEMON: "恶魔",
  ELEMENTAL: "元素",
  PIRATE: "海盗",
  TOTEM: "图腾",
  UNDEAD: "亡灵",
  NAGA: "纳迦",
  QUILBOAR: "野猪人",
  DRAENEI: "德莱尼",
  ALL: "全部",
};

interface Props {
  hovered: CardHoverState | null;
  /** Called when the page / any scroll container scrolls or the viewport resizes. */
  onDismiss?: () => void;
}

export const CardPreviewPopover: React.FC<Props> = ({ hovered, onDismiss }) => {
  const [failedRenderIds, setFailedRenderIds] = useState<Record<string, boolean>>({});
  const [measureTick, setMeasureTick] = useState(0);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;

  const isOpen = Boolean(hovered);
  useEffect(() => {
    if (!isOpen) return;
    const onScrollOrResize = () => dismissRef.current?.();
    // Capture-phase scroll catches scrolling in any nested scroll container too.
    window.addEventListener("scroll", onScrollOrResize, { capture: true, passive: true });
    window.addEventListener("resize", onScrollOrResize);
    return () => {
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
    };
  }, [isOpen]);

  // Measure the real rendered size (after image load/error changes height) and clamp
  // before paint; this prevents bottom-edge overflow and hover jitter.
  useLayoutEffect(() => {
    if (!hovered) return;
    const el = popoverRef.current;
    if (!el) return;
    const realWidth = el.offsetWidth || POPOVER_WIDTH;
    const realHeight = el.offsetHeight || POPOVER_EST_HEIGHT;
    const viewport = {
      width: typeof window !== "undefined" ? window.innerWidth : 1280,
      height: typeof window !== "undefined" ? window.innerHeight : 800,
    };
    const next = clampPopoverPosition(
      { left: hovered.left, top: hovered.top },
      { width: realWidth, height: realHeight },
      viewport
    );
    setPosition((prev) =>
      prev && prev.left === next.left && prev.top === next.top ? prev : next
    );
  }, [hovered, measureTick]);

  if (!hovered) return null;

  const { card } = hovered;
  const left = position?.left ?? hovered.left;
  const top = position?.top ?? hovered.top;
  const clsMeta = CLASS_META[(card.cardClass ?? "NEUTRAL").toUpperCase()] ?? CLASS_META.NEUTRAL;
  const rarityLabel = RARITY_ZH[(card.rarity ?? "").toUpperCase()] ?? card.rarity ?? "";
  const schoolLabel = card.spellSchool
    ? SPELL_SCHOOL_ZH[card.spellSchool.toUpperCase()] ?? card.spellSchool
    : null;
  const raceLabels = (card.races ?? [])
    .map((r) => RACE_ZH[r.toUpperCase()] ?? r)
    .filter(Boolean);
  const showRender =
    Boolean(card.cardId) &&
    !card.cardId.startsWith("DBF_") &&
    !failedRenderIds[card.cardId];

  const popover = (
    <div
      ref={popoverRef}
      className="pointer-events-none fixed z-50 w-[248px] space-y-2 rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-elevated)]/95 p-3 shadow-2xl backdrop-blur-md"
      style={{ left, top }}
    >
      {showRender && (
        <div className="-mb-1 -mt-2 flex justify-center">
          <img
            src={cardRenderUrl(card.cardId)}
            alt={card.name}
            className="h-[236px] w-auto object-contain drop-shadow-lg"
            onLoad={() => setMeasureTick((t) => t + 1)}
            onError={() => {
              setFailedRenderIds((prev) => ({ ...prev, [card.cardId]: true }));
              setMeasureTick((t) => t + 1);
            }}
          />
        </div>
      )}
      <div
        className={
          showRender ? "space-y-1.5 border-t border-[var(--border)] pt-2" : "space-y-1.5"
        }
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[var(--accent)] text-[11px] font-bold text-white">
              {card.cost}
            </span>
            <span className="truncate text-xs font-bold text-[var(--text-primary)]">
              {card.name}
            </span>
          </div>
          {rarityLabel && (
            <span
              className="shrink-0 text-[10px] font-semibold"
              style={{ color: rarityAccent(card.rarity) }}
            >
              {rarityLabel}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
          <span
            className="rounded-md border border-[var(--border)] bg-[var(--bg-subtle)] px-1.5 py-0.5 font-medium"
            style={{ color: clsMeta.color }}
          >
            {clsMeta.zh}
          </span>
          {card.attack != null && card.health != null && (
            <span className="rounded-md border border-[var(--border)] bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono font-semibold text-[var(--text-primary)]">
              {card.attack} 攻 / {card.health} 血
            </span>
          )}
          {schoolLabel && (
            <span className="rounded-md bg-purple-500/12 px-1.5 py-0.5 font-medium text-purple-600 dark:text-purple-300">
              {schoolLabel}
            </span>
          )}
          {raceLabels.map((race) => (
            <span
              key={race}
              className="rounded-md bg-amber-500/12 px-1.5 py-0.5 font-medium text-amber-700 dark:text-amber-300"
            >
              {race}
            </span>
          ))}
        </div>
        {card.text && (
          <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
            {card.text}
          </p>
        )}
      </div>
    </div>
  );

  // SSR / non-DOM test fallback: render inline without portal.
  if (typeof document === "undefined") return popover;
  return createPortal(popover, document.body);
};
