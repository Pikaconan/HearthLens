import { memo, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Compass, Layers, Pin, X } from "lucide-react";
import {
  DISCOVER_POOL_WIDTH_PX,
  PINNED_POOL_MAX_HEIGHT_CSS,
  PREVIEW_CARD_WIDTH_PX,
  PREVIEW_GAP_PX,
  VIEWPORT_MARGIN_PX,
  computePreviewPosition,
  getClassShortZh,
  getCounterPoolFooterHint,
  getDiscoverPoolFooterHint,
  getVisibleCounterPoolCards,
  getVisibleDiscoverCandidates,
  isPoolCounter,
} from "../lib/pinnedDiscoverPreview";
import {
  CLASS_META,
  cardRenderUrl,
  cardTileUrl,
  type CardInfo,
  type CounterCardEntry,
  type DiscoverPoolPreview,
  type MechanicCounter,
} from "../types/tracker";
import { type HoverItem, type OverlayTargets, ORIGIN_META } from "./targets";

export type PreviewDetailCard = {
  cardId: string;
  name: string;
  cost: number;
  text: string;
};

interface HoverPreviewProps {
  hovered: HoverItem;
  locale: string;
  cachedRenderSrc?: Record<string, string>;
  relatedCards: CardInfo[];
  hoveredDiscoverInfo: DiscoverPoolPreview | null;
  showRelatedCards: boolean;
  pinned?: boolean;
  hoveredCandidate?: PreviewDetailCard | null;
  onCandidateHover?: (card: PreviewDetailCard | null) => void;
  throttleHoverOnScroll?: boolean;
  onUnpin?: () => void;
  registerInteractiveTarget?: OverlayTargets["registerInteractiveTarget"];
  registerScrollContainer?: OverlayTargets["registerScrollContainer"];
}

function PreviewImage({
  src,
  alt,
  className,
}: {
  src: string;
  alt: string;
  className?: string;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  useEffect(() => {
    setFailedSrc(null);
  }, [src]);
  if (failedSrc === src) return null;
  return (
    <img
      src={src}
      alt={alt}
      decoding="async"
      className={className}
      onError={() => setFailedSrc(src)}
    />
  );
}

function CandidateDetailPanel({
  card,
  locale,
  cachedRenderSrc,
}: {
  card: { cardId: string; name: string; cost: number; text: string };
  locale: string;
  cachedRenderSrc: Record<string, string>;
}) {
  const src = cachedRenderSrc[card.cardId] || cardRenderUrl(card.cardId, locale);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  useEffect(() => {
    setFailedSrc(null);
  }, [src]);
  const failed = failedSrc === src;
  return (
    <div className="w-52 rounded-2xl glass-panel p-2.5 shadow-2xl">
      <div className="aspect-[512/717] w-full flex items-center justify-center">
        <img
          key={card.cardId}
          src={src}
          alt={card.name}
          decoding="async"
          hidden={failed}
          className="h-full w-full rounded-xl object-contain"
          onError={() => setFailedSrc(src)}
        />
      </div>
      <div className="mt-1.5 space-y-0.5 px-1">
        <div className="flex items-center justify-between text-xs font-bold text-slate-100">
          <span className="truncate">{card.name}</span>
          <span className="shrink-0 text-sky-300">{card.cost} 费</span>
        </div>
        {card.text && (
          <p className="text-[10px] leading-snug text-slate-300">{card.text}</p>
        )}
      </div>
    </div>
  );
}

// macOS only: hovering cards while the pinned list is scrolling would bounce
// the whole overlay on every cross. Hold candidate hovers until scrolling
// settles, and debounce stationary hover intent. Windows keeps 0-delay hover.
const SCROLL_HOVER_COOLDOWN_MS = 220;
const HOVER_INTENT_DELAY_MS = 80;

interface DiscoverSelectionStore {
  getActiveCardId: () => string | null;
  subscribe: (listener: () => void) => () => void;
  setActiveCardId: (cardId: string | null) => void;
}

function createDiscoverSelectionStore(): DiscoverSelectionStore {
  let activeCardId: string | null = null;
  const listeners = new Set<() => void>();
  return {
    getActiveCardId: () => activeCardId,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setActiveCardId: (cardId) => {
      const next = cardId ?? null;
      if (next === activeCardId) return;
      activeCardId = next;
      for (const listener of listeners) listener();
    },
  };
}

function useDiscoverSelection(
  store: DiscoverSelectionStore,
  cardId: string
): boolean {
  const getSnapshot = useCallback(
    () => store.getActiveCardId() === cardId,
    [store, cardId]
  );
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}

const DiscoverPoolRow = memo(function DiscoverPoolRow({
  card,
  selectionStore,
  onEnter,
  onLeave,
}: {
  card: CardInfo;
  selectionStore: DiscoverSelectionStore;
  onEnter: (card: CardInfo) => void;
  onLeave: (card: CardInfo) => void;
}) {
  const isSelected = useDiscoverSelection(selectionStore, card.cardId);
  return (
    <div
      onMouseEnter={() => onEnter(card)}
      onMouseLeave={() => onLeave(card)}
      className={`relative flex items-center gap-1 overflow-hidden rounded-lg border px-1.5 py-1 text-[10px] cursor-pointer transition ${
        isSelected
          ? "border-amber-300/75 bg-slate-800/95 ring-1 ring-amber-400/35 brightness-110"
          : "border-white/10 bg-slate-900/75 hover:border-sky-300/60 hover:brightness-110"
      }`}
    >
      <div
        className="pointer-events-none absolute inset-y-0 right-0 w-2/3 opacity-35 bg-cover bg-center"
        style={{
          backgroundImage: `linear-gradient(to right, var(--ov-card-fade-from, rgba(20,20,24,0.96)) 5%, var(--ov-card-fade-to, rgba(20,20,24,0.16)) 100%), url(${cardTileUrl(card.cardId)})`,
        }}
      />
      <span className="relative flex h-4 w-4 shrink-0 items-center justify-center rounded bg-sky-500/30 text-[9px] font-bold text-sky-200">
        {card.cost}
      </span>
      <span className="relative truncate font-medium text-slate-100">
        {card.name}
      </span>
    </div>
  );
});

const DiscoverPoolCard = memo(function DiscoverPoolCard({
  pool,
  isOpponent,
  pinned,
  selectionStore,
  onCandidateHover,
  onUnpin,
  registerScrollContainer,
  throttleHoverOnScroll,
}: {
  pool: DiscoverPoolPreview;
  isOpponent: boolean;
  pinned: boolean;
  selectionStore: DiscoverSelectionStore;
  onCandidateHover?: (card: CardInfo | null) => void;
  onUnpin?: () => void;
  registerScrollContainer?: OverlayTargets["registerScrollContainer"];
  throttleHoverOnScroll: boolean;
}) {
  const { shown } = getVisibleDiscoverCandidates(pool.candidates, pinned);
  const footerHint = getDiscoverPoolFooterHint(pool.candidates.length, pinned);

  const onCandidateHoverRef = useRef(onCandidateHover);
  onCandidateHoverRef.current = onCandidateHover;
  const pointerInsideListRef = useRef(false);
  const pendingCardRef = useRef<CardInfo | null>(null);
  const scrollCooldownRef = useRef(false);
  const scrollCooldownTimerRef = useRef<number | null>(null);
  const hoverIntentTimerRef = useRef<number | null>(null);
  const leaveClearTimerRef = useRef<number | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const lastScrollTopRef = useRef(0);

  const clearTimer = (timerRef: { current: number | null }) => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  // Unmount, pin toggle, pool switch or a throttle change must never leak a
  // timer or a stale pending card.
  useEffect(() => {
    lastScrollTopRef.current = scrollContainerRef.current?.scrollTop ?? 0;
    return () => {
      clearTimer(scrollCooldownTimerRef);
      clearTimer(hoverIntentTimerRef);
      clearTimer(leaveClearTimerRef);
      scrollCooldownRef.current = false;
      pointerInsideListRef.current = false;
      pendingCardRef.current = null;
      lastScrollTopRef.current = scrollContainerRef.current?.scrollTop ?? 0;
    };
  }, [pinned, pool.candidates, throttleHoverOnScroll]);

  const setScrollContainerNode = useCallback(
    (el: HTMLDivElement | null) => {
      scrollContainerRef.current = el;
      lastScrollTopRef.current = el?.scrollTop ?? 0;
      registerScrollContainer?.("discover-pool-pinned")?.(el);
    },
    [registerScrollContainer]
  );

  const startScrollCooldown = () => {
    if (!throttleHoverOnScroll) return;
    clearTimer(hoverIntentTimerRef);
    clearTimer(leaveClearTimerRef);
    scrollCooldownRef.current = true;
    clearTimer(scrollCooldownTimerRef);
    scrollCooldownTimerRef.current = window.setTimeout(() => {
      scrollCooldownTimerRef.current = null;
      scrollCooldownRef.current = false;
      const pending = pendingCardRef.current;
      pendingCardRef.current = null;
      if (pointerInsideListRef.current && pending) {
        onCandidateHoverRef.current?.(pending);
      }
    }, SCROLL_HOVER_COOLDOWN_MS);
  };

  // Chromium updates scrollTop first and can deliver the cross-card
  // mouseout/mouseover ~0.1ms before the scroll event, so compare scrollTop
  // directly before deciding whether a card hover is a real hover.
  const detectScrollShift = () => {
    if (!throttleHoverOnScroll) return;
    const top = scrollContainerRef.current?.scrollTop;
    if (top === undefined || top === lastScrollTopRef.current) return;
    lastScrollTopRef.current = top;
    startScrollCooldown();
  };

  const handlePinnedListScroll = () => {
    lastScrollTopRef.current = scrollContainerRef.current?.scrollTop ?? lastScrollTopRef.current;
    startScrollCooldown();
  };

  const handlePinnedListMouseLeave = () => {
    if (!throttleHoverOnScroll) {
      pointerInsideListRef.current = false;
      return;
    }
    clearTimer(scrollCooldownTimerRef);
    clearTimer(hoverIntentTimerRef);
    clearTimer(leaveClearTimerRef);
    pointerInsideListRef.current = false;
    pendingCardRef.current = null;
    scrollCooldownRef.current = false;
    lastScrollTopRef.current = scrollContainerRef.current?.scrollTop ?? 0;
    onCandidateHoverRef.current?.(null);
  };

  const handleCandidateMouseEnter = (c: CardInfo) => {
    pointerInsideListRef.current = true;
    if (!throttleHoverOnScroll) {
      onCandidateHoverRef.current?.(c);
      return;
    }
    detectScrollShift();
    if (scrollCooldownRef.current) {
      clearTimer(hoverIntentTimerRef);
      clearTimer(leaveClearTimerRef);
      pendingCardRef.current = c;
      return;
    }
    clearTimer(leaveClearTimerRef);
    pendingCardRef.current = c;
    clearTimer(hoverIntentTimerRef);
    hoverIntentTimerRef.current = window.setTimeout(() => {
      hoverIntentTimerRef.current = null;
      if (scrollCooldownRef.current || !pointerInsideListRef.current) return;
      const pending = pendingCardRef.current;
      pendingCardRef.current = null;
      if (pending) onCandidateHoverRef.current?.(pending);
    }, HOVER_INTENT_DELAY_MS);
  };

  const handleCandidateMouseLeave = (c: CardInfo) => {
    if (!throttleHoverOnScroll) {
      onCandidateHoverRef.current?.(null);
      return;
    }
    detectScrollShift();
    clearTimer(hoverIntentTimerRef);
    if (pendingCardRef.current?.cardId === c.cardId) {
      pendingCardRef.current = null;
    }
    if (scrollCooldownRef.current) return;
    clearTimer(leaveClearTimerRef);
    leaveClearTimerRef.current = window.setTimeout(() => {
      leaveClearTimerRef.current = null;
      if (scrollCooldownRef.current || !pointerInsideListRef.current) return;
      pendingCardRef.current = null;
      onCandidateHoverRef.current?.(null);
    }, HOVER_INTENT_DELAY_MS);
  };

  return (
    <div
      style={pinned ? { maxHeight: PINNED_POOL_MAX_HEIGHT_CSS } : undefined}
      className={`w-[272px] rounded-2xl glass-panel p-2.5 shadow-2xl ${
        pinned ? "flex flex-col overflow-hidden" : "space-y-1.5"
      }`}
    >
      <div className="border-b border-white/10 pb-1.5 shrink-0">
        <div className="flex items-center justify-between gap-1.5">
          <div
            className={`flex min-w-0 items-center gap-1.5 text-[11px] font-bold ${
              isOpponent ? "text-purple-300" : "text-sky-300"
            }`}
          >
            <Compass className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">
              {isOpponent ? "对手可能发现的候选池" : "发现候选池预览"}
            </span>
          </div>
          {pinned && (
            <div className="flex shrink-0 items-center gap-1">
              <span className="inline-flex items-center gap-0.5 rounded-md border border-amber-400/35 bg-amber-500/20 px-1.5 py-0.5 text-[9px] font-semibold text-amber-200">
                <Pin className="h-2.5 w-2.5" />
                已锁定
              </span>
              <button
                type="button"
                onClick={onUnpin}
                title="关闭并解锁发现池 (Esc)"
                aria-label="关闭并解锁发现池"
                className="rounded-md p-0.5 text-slate-300 hover:bg-white/15 hover:text-white transition cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[10px] text-slate-300">
          <span>{pool.ruleLabel}</span>
          <span>·</span>
          <span>{pool.isStandardPool ? "标准池" : "狂野池"}</span>
          <span>·</span>
          <span className="font-semibold text-amber-300">
            {pool.totalCount} 张 (命中 {pool.hitRatePercent.toFixed(1)}%)
          </span>
        </div>
      </div>

      {shown.length > 0 &&
        (pinned ? (
          <div
            ref={setScrollContainerNode}
            data-discover-pool-scroll="pinned"
            onScroll={handlePinnedListScroll}
            onMouseEnter={() => {
              pointerInsideListRef.current = true;
            }}
            onMouseLeave={handlePinnedListMouseLeave}
            className="mt-1.5 flex-1 min-h-0 overflow-y-auto pr-0.5"
          >
            <div className="grid grid-cols-2 gap-1">
              {shown.map((c) => (
                <DiscoverPoolRow
                  key={`hdp-${c.cardId}`}
                  card={c}
                  selectionStore={selectionStore}
                  onEnter={handleCandidateMouseEnter}
                  onLeave={handleCandidateMouseLeave}
                />
              ))}
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-1">
            {shown.map((c) => (
              <div
                key={`hdp-${c.cardId}`}
                className="relative flex items-center gap-1 overflow-hidden rounded-lg border border-white/10 bg-slate-900/75 px-1.5 py-1 text-[10px]"
              >
                <div
                  className="pointer-events-none absolute inset-y-0 right-0 w-2/3 opacity-35 bg-cover bg-center"
                  style={{
                    backgroundImage: `linear-gradient(to right, var(--ov-card-fade-from, rgba(20,20,24,0.96)) 5%, var(--ov-card-fade-to, rgba(20,20,24,0.16)) 100%), url(${cardTileUrl(c.cardId)})`,
                  }}
                />
                <span className="relative flex h-4 w-4 shrink-0 items-center justify-center rounded bg-sky-500/30 text-[9px] font-bold text-sky-200">
                  {c.cost}
                </span>
                <span className="relative truncate font-medium text-slate-100">
                  {c.name}
                </span>
              </div>
            ))}
          </div>
        ))}

      {footerHint && (
        <div className="text-center text-[9px] text-slate-400">
          {footerHint}
        </div>
      )}
    </div>
  );
});

const CounterPoolRow = memo(function CounterPoolRow({
  card,
  selectionStore,
  pinned,
  onEnter,
  onLeave,
}: {
  card: CounterCardEntry;
  selectionStore: DiscoverSelectionStore;
  pinned: boolean;
  onEnter: (card: CounterCardEntry) => void;
  onLeave: (card: CounterCardEntry) => void;
}) {
  const isSelected = useDiscoverSelection(selectionStore, card.cardId);
  const classList =
    card.classes && card.classes.length > 0
      ? card.classes
      : card.cardClass
        ? [card.cardClass]
        : [];
  const primaryClass = (classList[0] || card.cardClass || "NEUTRAL").toUpperCase();
  const classMeta = CLASS_META[primaryClass] ?? CLASS_META.NEUTRAL;
  const classTitle = classList
    .map((cls) => CLASS_META[cls.toUpperCase()]?.zh ?? cls)
    .join(" / ");
  const classShort = getClassShortZh(primaryClass);

  return (
    <div
      onMouseEnter={pinned ? () => onEnter(card) : undefined}
      onMouseLeave={pinned ? () => onLeave(card) : undefined}
      title={classTitle ? `${card.name}（${classTitle}）` : card.name}
      className={`relative flex items-center gap-1 overflow-hidden rounded-lg border px-1.5 py-1 text-[10px] transition ${
        pinned ? "cursor-pointer " : ""
      }${
        isSelected
          ? "border-amber-300/75 bg-slate-800/95 ring-1 ring-amber-400/35 brightness-110"
          : pinned
            ? "border-white/10 bg-slate-900/75 hover:border-sky-300/60 hover:brightness-110"
            : "border-white/10 bg-slate-900/75"
      }`}
    >
      <div
        className="pointer-events-none absolute inset-y-0 right-0 w-2/3 opacity-35 bg-cover bg-center"
        style={{
          backgroundImage: `linear-gradient(to right, var(--ov-card-fade-from, rgba(20,20,24,0.96)) 5%, var(--ov-card-fade-to, rgba(20,20,24,0.16)) 100%), url(${cardTileUrl(card.cardId)})`,
        }}
      />
      <span className="relative flex h-4 w-4 shrink-0 items-center justify-center rounded bg-sky-500/30 text-[9px] font-bold text-sky-200 tabular-nums">
        {card.cost}
      </span>
      <span
        className="relative inline-flex shrink-0 items-center gap-0.5 rounded px-0.5 py-px text-[8px] font-bold leading-none text-slate-100"
        style={{ backgroundColor: `${classMeta.color}33`, border: `1px solid ${classMeta.color}66` }}
      >
        <span
          className="h-1.5 w-1.5 rounded-full shrink-0"
          style={{ backgroundColor: classMeta.color }}
        />
        <span>{classShort}</span>
      </span>
      <span className="relative min-w-0 flex-1 truncate font-medium text-slate-100">
        {card.name}
      </span>
      {card.count > 1 && (
        <span className="relative shrink-0 rounded bg-amber-500/25 px-1 text-[9px] font-bold text-amber-200 tabular-nums">
          ×{card.count}
        </span>
      )}
    </div>
  );
});

const CounterPoolCard = memo(function CounterPoolCard({
  counter,
  side,
  pinned,
  selectionStore,
  onCandidateHover,
  onUnpin,
  registerScrollContainer,
  throttleHoverOnScroll,
}: {
  counter: MechanicCounter;
  side?: "player" | "opponent";
  pinned: boolean;
  selectionStore: DiscoverSelectionStore;
  onCandidateHover?: (card: PreviewDetailCard | null) => void;
  onUnpin?: () => void;
  registerScrollContainer?: OverlayTargets["registerScrollContainer"];
  throttleHoverOnScroll: boolean;
}) {
  const cards = counter.cards ?? [];
  const { shown } = getVisibleCounterPoolCards(cards, pinned);
  const footerHint = getCounterPoolFooterHint(cards, pinned);
  const isOpponent = side === "opponent" || counter.label.startsWith("敌方");
  const titleText = counter.poolTitle
    ? `${isOpponent ? "敌方" : "我方"} · ${counter.poolTitle}`
    : counter.label;

  const onCandidateHoverRef = useRef(onCandidateHover);
  onCandidateHoverRef.current = onCandidateHover;
  const pointerInsideListRef = useRef(false);
  const pendingCardRef = useRef<CounterCardEntry | null>(null);
  const scrollCooldownRef = useRef(false);
  const scrollCooldownTimerRef = useRef<number | null>(null);
  const hoverIntentTimerRef = useRef<number | null>(null);
  const leaveClearTimerRef = useRef<number | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const lastScrollTopRef = useRef(0);

  const clearTimer = (timerRef: { current: number | null }) => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  useEffect(() => {
    lastScrollTopRef.current = scrollContainerRef.current?.scrollTop ?? 0;
    return () => {
      clearTimer(scrollCooldownTimerRef);
      clearTimer(hoverIntentTimerRef);
      clearTimer(leaveClearTimerRef);
      scrollCooldownRef.current = false;
      pointerInsideListRef.current = false;
      pendingCardRef.current = null;
      lastScrollTopRef.current = scrollContainerRef.current?.scrollTop ?? 0;
    };
  }, [pinned, counter.id, throttleHoverOnScroll]);

  const setScrollContainerNode = useCallback(
    (el: HTMLDivElement | null) => {
      scrollContainerRef.current = el;
      lastScrollTopRef.current = el?.scrollTop ?? 0;
      registerScrollContainer?.("discover-pool-pinned")?.(el);
    },
    [registerScrollContainer]
  );

  const startScrollCooldown = () => {
    if (!throttleHoverOnScroll) return;
    clearTimer(hoverIntentTimerRef);
    clearTimer(leaveClearTimerRef);
    scrollCooldownRef.current = true;
    clearTimer(scrollCooldownTimerRef);
    scrollCooldownTimerRef.current = window.setTimeout(() => {
      scrollCooldownTimerRef.current = null;
      scrollCooldownRef.current = false;
      const pending = pendingCardRef.current;
      pendingCardRef.current = null;
      if (pointerInsideListRef.current && pending) {
        onCandidateHoverRef.current?.(pending);
      }
    }, SCROLL_HOVER_COOLDOWN_MS);
  };

  const detectScrollShift = () => {
    if (!throttleHoverOnScroll) return;
    const top = scrollContainerRef.current?.scrollTop;
    if (top === undefined || top === lastScrollTopRef.current) return;
    lastScrollTopRef.current = top;
    startScrollCooldown();
  };

  const handlePinnedListScroll = () => {
    lastScrollTopRef.current = scrollContainerRef.current?.scrollTop ?? lastScrollTopRef.current;
    startScrollCooldown();
  };

  const handlePinnedListMouseLeave = () => {
    if (!throttleHoverOnScroll) {
      pointerInsideListRef.current = false;
      return;
    }
    clearTimer(scrollCooldownTimerRef);
    clearTimer(hoverIntentTimerRef);
    clearTimer(leaveClearTimerRef);
    pointerInsideListRef.current = false;
    pendingCardRef.current = null;
    scrollCooldownRef.current = false;
    lastScrollTopRef.current = scrollContainerRef.current?.scrollTop ?? 0;
    onCandidateHoverRef.current?.(null);
  };

  const handleCardMouseEnter = useCallback(
    (c: CounterCardEntry) => {
      pointerInsideListRef.current = true;
      if (!throttleHoverOnScroll) {
        onCandidateHoverRef.current?.(c);
        return;
      }
      detectScrollShift();
      if (scrollCooldownRef.current) {
        clearTimer(hoverIntentTimerRef);
        clearTimer(leaveClearTimerRef);
        pendingCardRef.current = c;
        return;
      }
      clearTimer(leaveClearTimerRef);
      pendingCardRef.current = c;
      clearTimer(hoverIntentTimerRef);
      hoverIntentTimerRef.current = window.setTimeout(() => {
        hoverIntentTimerRef.current = null;
        if (scrollCooldownRef.current || !pointerInsideListRef.current) return;
        const pending = pendingCardRef.current;
        pendingCardRef.current = null;
        if (pending) onCandidateHoverRef.current?.(pending);
      }, HOVER_INTENT_DELAY_MS);
    },
    [throttleHoverOnScroll]
  );

  const handleCardMouseLeave = useCallback(
    (c: CounterCardEntry) => {
      if (!throttleHoverOnScroll) {
        onCandidateHoverRef.current?.(null);
        return;
      }
      detectScrollShift();
      clearTimer(hoverIntentTimerRef);
      if (pendingCardRef.current?.cardId === c.cardId) {
        pendingCardRef.current = null;
      }
      if (scrollCooldownRef.current) return;
      clearTimer(leaveClearTimerRef);
      leaveClearTimerRef.current = window.setTimeout(() => {
        leaveClearTimerRef.current = null;
        if (scrollCooldownRef.current || !pointerInsideListRef.current) return;
        pendingCardRef.current = null;
        onCandidateHoverRef.current?.(null);
      }, HOVER_INTENT_DELAY_MS);
    },
    [throttleHoverOnScroll]
  );

  return (
    <div
      style={pinned ? { maxHeight: PINNED_POOL_MAX_HEIGHT_CSS } : undefined}
      className={`w-[272px] rounded-2xl glass-panel p-2.5 shadow-2xl ${
        pinned ? "flex flex-col overflow-hidden" : "space-y-1.5"
      }`}
    >
      <div className="border-b border-white/10 pb-1.5 shrink-0">
        <div className="flex items-center justify-between gap-1.5">
          <div
            className={`flex min-w-0 items-center gap-1.5 text-[11px] font-bold ${
              counter.tone === "purple"
                ? "text-purple-300"
                : isOpponent
                  ? "text-rose-300"
                  : "text-sky-300"
            }`}
          >
            <Layers className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{titleText}</span>
          </div>
          {pinned && (
            <div className="flex shrink-0 items-center gap-1">
              <span className="inline-flex items-center gap-0.5 rounded-md border border-amber-400/35 bg-amber-500/20 px-1.5 py-0.5 text-[9px] font-semibold text-amber-200">
                <Pin className="h-2.5 w-2.5" />
                已锁定
              </span>
              <button
                type="button"
                onClick={onUnpin}
                title="关闭并解锁牌池 (Esc)"
                aria-label="关闭并解锁牌池"
                className="rounded-md p-0.5 text-slate-300 hover:bg-white/15 hover:text-white transition cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
        {counter.poolSubtitle && (
          <div className="mt-0.5 text-[10px] text-slate-300 leading-snug">
            {counter.poolSubtitle}
          </div>
        )}
      </div>

      {shown.length === 0 ? (
        <div className="mt-1.5 rounded-xl border border-dashed border-white/15 bg-slate-900/50 px-2.5 py-3 text-center space-y-1">
          <div className="text-[11px] font-semibold text-slate-200">
            当前复读池为空（0 张）
          </div>
          {counter.details.slice(0, 2).map((line, i) => (
            <div key={i} className="text-[10px] text-slate-400 leading-snug">
              {line}
            </div>
          ))}
        </div>
      ) : pinned ? (
        <div
          ref={setScrollContainerNode}
          data-discover-pool-scroll="pinned"
          onScroll={handlePinnedListScroll}
          onMouseEnter={() => {
            pointerInsideListRef.current = true;
          }}
          onMouseLeave={handlePinnedListMouseLeave}
          className="mt-1.5 flex-1 min-h-0 overflow-y-auto pr-0.5"
        >
          <div className="grid grid-cols-2 gap-1">
            {shown.map((c) => (
              <CounterPoolRow
                key={`cp-${c.cardId}`}
                card={c}
                selectionStore={selectionStore}
                pinned
                onEnter={handleCardMouseEnter}
                onLeave={handleCardMouseLeave}
              />
            ))}
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-1">
          {shown.map((c) => (
            <CounterPoolRow
              key={`cp-${c.cardId}`}
              card={c}
              selectionStore={selectionStore}
              pinned={false}
              onEnter={handleCardMouseEnter}
              onLeave={handleCardMouseLeave}
            />
          ))}
        </div>
      )}

      {footerHint && (
        <div className="text-center text-[9px] text-slate-400 shrink-0">
          {footerHint}
        </div>
      )}
    </div>
  );
});

export function HoverPreview({
  hovered,
  locale,
  cachedRenderSrc = {},
  relatedCards,
  hoveredDiscoverInfo,
  showRelatedCards,
  pinned = false,
  hoveredCandidate,
  onCandidateHover,
  throttleHoverOnScroll = false,
  onUnpin,
  registerInteractiveTarget,
  registerScrollContainer,
}: HoverPreviewProps) {
  const [internalHoveredCandidate, setInternalHoveredCandidate] =
    useState<PreviewDetailCard | null>(null);
  const selectionStoreRef = useRef<DiscoverSelectionStore | null>(null);
  if (!selectionStoreRef.current) {
    selectionStoreRef.current = createDiscoverSelectionStore();
  }
  const selectionStore = selectionStoreRef.current;

  // A new pinned target, pin toggle or pool invalidates any previewed candidate.
  useEffect(() => {
    setInternalHoveredCandidate(null);
  }, [pinned, hovered.targetKey, hoveredDiscoverInfo]);

  // If a live-updating pinned counter pool removes the currently hovered card
  // (including when the pool becomes empty and Rust omits `cards` from JSON),
  // clear the stale detail preview so it never sticks permanently.
  const isHoveredPoolCounter =
    hovered.kind === "counter" && isPoolCounter(hovered.counter);
  const hoveredCounterCards = isHoveredPoolCounter ? hovered.counter.cards : undefined;
  useEffect(() => {
    if (!isHoveredPoolCounter) return;
    const currentCards = hoveredCounterCards ?? [];
    setInternalHoveredCandidate((prev) => {
      if (!prev) return null;
      return currentCards.some((c) => c.cardId === prev.cardId) ? prev : null;
    });
  }, [isHoveredPoolCounter, hoveredCounterCards]);

  const activeHoveredCandidate = pinned
    ? hoveredCandidate !== undefined
      ? hoveredCandidate
      : internalHoveredCandidate
    : null;
  const activeCandidateId = activeHoveredCandidate?.cardId ?? null;

  // Keep the lightweight row-subscription store in sync with external/reset state.
  useEffect(() => {
    selectionStore.setActiveCardId(activeCandidateId);
  }, [selectionStore, activeCandidateId]);

  const handleCandidateHoverChange = useCallback(
    (card: PreviewDetailCard | null) => {
      selectionStore.setActiveCardId(card?.cardId ?? null);
      setInternalHoveredCandidate(card);
      onCandidateHover?.(card);
    },
    [selectionStore, onCandidateHover]
  );

  const mergedRenderSrc = cachedRenderSrc;

  const openLeftDefault = hovered.rect.left > window.innerWidth / 2;

  if (hovered.kind === "counter") {
    if (isPoolCounter(hovered.counter)) {
      const cards = hovered.counter.cards ?? [];
      const estHeight = cards.length > 0 ? 360 : 180;
      const { openLeft, leftPx, topPx } = computePreviewPosition({
        anchorRect: hovered.rect,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        totalWidth: DISCOVER_POOL_WIDTH_PX,
        estHeight,
        pinned,
      });
      const canPlaceRight =
        leftPx + DISCOVER_POOL_WIDTH_PX + PREVIEW_GAP_PX + PREVIEW_CARD_WIDTH_PX <=
        window.innerWidth - VIEWPORT_MARGIN_PX;
      const canPlaceLeft =
        leftPx - PREVIEW_GAP_PX - PREVIEW_CARD_WIDTH_PX >= VIEWPORT_MARGIN_PX;
      const detailOnLeft = openLeft ? canPlaceLeft : !canPlaceRight && canPlaceLeft;

      return (
        <div
          ref={pinned ? registerInteractiveTarget?.("pinned-discover-preview") : undefined}
          data-pinned-discover={pinned ? "true" : undefined}
          data-counter-pool-preview="true"
          style={{ left: `${leftPx}px`, top: `${topPx}px` }}
          className={`${
            pinned ? "pointer-events-auto" : "pointer-events-none"
          } fixed z-50`}
        >
          <CounterPoolCard
            counter={hovered.counter}
            side={hovered.side}
            pinned={pinned}
            selectionStore={selectionStore}
            onCandidateHover={handleCandidateHoverChange}
            onUnpin={onUnpin}
            registerScrollContainer={registerScrollContainer}
            throttleHoverOnScroll={throttleHoverOnScroll}
          />
          {pinned && activeHoveredCandidate && (
            <div
              className="pointer-events-none absolute top-0"
              style={
                detailOnLeft
                  ? { right: `${DISCOVER_POOL_WIDTH_PX + PREVIEW_GAP_PX}px` }
                  : { left: `${DISCOVER_POOL_WIDTH_PX + PREVIEW_GAP_PX}px` }
              }
            >
              <CandidateDetailPanel
                card={activeHoveredCandidate}
                locale={locale}
                cachedRenderSrc={mergedRenderSrc}
              />
            </div>
          )}
        </div>
      );
    }

    const leftPx = openLeftDefault
      ? Math.max(12, hovered.rect.left - 268)
      : Math.min(window.innerWidth - 268, hovered.rect.right + 10);
    return (
      <div
        style={{ left: `${leftPx}px`, top: `${Math.max(12, hovered.rect.top - 8)}px` }}
        className="pointer-events-none fixed z-50 w-64 rounded-xl glass-panel p-2.5 shadow-2xl space-y-1"
      >
        <div className="text-xs font-bold text-slate-100">
          {hovered.counter.label} · {hovered.counter.value}
        </div>
        {hovered.counter.details.map((line, i) => (
          <div key={i} className="text-[10px] text-slate-300 leading-snug">
            • {line}
          </div>
        ))}
      </div>
    );
  }

  if (hovered.kind === "oppHand") {
    const h = hovered.hand;
    const origin =
      ORIGIN_META[
        h.originKind ||
          (h.isCoin
            ? "COIN"
            : h.isGenerated
              ? "GENERATED"
              : h.isMulligan
                ? "MULLIGAN"
                : "DRAW")
      ] ?? ORIGIN_META.DRAW;
    const showOppPool = !h.revealedCardId && Boolean(hoveredDiscoverInfo);
    const totalWidth =
      PREVIEW_CARD_WIDTH_PX + (showOppPool ? DISCOVER_POOL_WIDTH_PX + PREVIEW_GAP_PX : 0);
    const estHeight = showOppPool ? 380 : 330;
    const { openLeft, leftPx, topPx } = computePreviewPosition({
      anchorRect: hovered.rect,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      totalWidth,
      estHeight,
      pinned,
    });

    return (
      <div
        ref={pinned ? registerInteractiveTarget?.("pinned-discover-preview") : undefined}
        data-pinned-discover={pinned ? "true" : undefined}
        style={{ left: `${leftPx}px`, top: `${topPx}px` }}
        className={`${
          pinned ? "pointer-events-auto" : "pointer-events-none"
        } fixed z-50 flex items-start gap-2 ${openLeft ? "flex-row-reverse" : "flex-row"}`}
      >
        {pinned && activeHoveredCandidate ? (
          <CandidateDetailPanel
            card={activeHoveredCandidate}
            locale={locale}
            cachedRenderSrc={mergedRenderSrc}
          />
        ) : (
          <div className="w-52 rounded-2xl glass-panel p-2.5 shadow-2xl space-y-1.5">
            {h.revealedCardId ? (
              <PreviewImage
                src={
                  mergedRenderSrc[h.revealedCardId] ||
                  cardRenderUrl(h.revealedCardId, locale)
                }
                alt={h.revealedName || h.revealedCardId}
                className="w-full rounded-xl object-contain"
              />
            ) : (
              <div className="flex items-center justify-between border-b border-white/10 pb-1.5">
                <span className="text-xs font-bold text-slate-100">未知对手手牌</span>
                <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] text-amber-300">
                  第 {h.turnAcquired} 回合
                </span>
              </div>
            )}

            <div className="space-y-1 text-[10px] text-slate-300">
              <div className="flex items-center justify-between">
                <span className="text-slate-400">入手方式</span>
                <span className="font-semibold text-slate-100">
                  {origin.label} · T{h.turnAcquired}
                </span>
              </div>

              {h.creatorName && (
                <div className="rounded-lg border border-purple-400/25 bg-purple-500/15 p-1.5 space-y-1">
                  <div className="text-[10px] text-purple-200 font-medium">
                    {h.originKind === "BOUNCED" ? "原衍生来源：" : "衍生来源："}
                    {h.creatorName}
                  </div>
                  {!h.revealedCardId && h.creatorCardId && (
                    <PreviewImage
                      src={cardTileUrl(h.creatorCardId)}
                      alt={h.creatorName}
                      className="h-9 w-full rounded object-cover opacity-90"
                    />
                  )}
                </div>
              )}

              {h.currentCost != null && (
                <div className="flex items-center justify-between">
                  <span className="text-slate-400">费用变化</span>
                  <span className="font-mono font-semibold text-sky-300">
                    {h.baseCost != null && h.baseCost !== h.currentCost
                      ? `${h.baseCost} → ${h.currentCost} 费`
                      : `${h.currentCost} 费`}
                  </span>
                </div>
              )}

              {((h.buffAttack ?? 0) !== 0 || (h.buffHealth ?? 0) !== 0) && (
                <div className="flex items-center justify-between">
                  <span className="text-slate-400">手牌身材 Buff</span>
                  <span className="font-mono font-bold text-emerald-300">
                    {(h.buffAttack ?? 0) >= 0 ? `+${h.buffAttack ?? 0}` : h.buffAttack}/
                    {(h.buffHealth ?? 0) >= 0 ? `+${h.buffHealth ?? 0}` : h.buffHealth}
                  </span>
                </div>
              )}

              {h.enchantmentNames && h.enchantmentNames.length > 0 && (
                <div className="space-y-0.5 pt-0.5 border-t border-white/10">
                  <div className="text-[9px] text-emerald-300 font-semibold">手牌附魔</div>
                  {h.enchantmentNames.slice(0, 4).map((en, i) => (
                    <div key={i} className="truncate text-[10px] text-slate-200">
                      ✦ {en}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {showOppPool && hoveredDiscoverInfo && (
          <DiscoverPoolCard
            pool={hoveredDiscoverInfo}
            isOpponent
            pinned={pinned}
            selectionStore={selectionStore}
            onCandidateHover={handleCandidateHoverChange}
            onUnpin={onUnpin}
            registerScrollContainer={registerScrollContainer}
            throttleHoverOnScroll={throttleHoverOnScroll}
          />
        )}
      </div>
    );
  }

  // Default: kind === "card" (with optional Related Cards strip + Pre-play Discover Pool panel)
  const relToShow = !pinned && showRelatedCards ? relatedCards.slice(0, 4) : [];
  const showPoolPanel = Boolean(hoveredDiscoverInfo);
  const relWidth = relToShow.length > 0 ? Math.min(relToShow.length, 2) * 144 + 8 : 0;
  const poolWidth = showPoolPanel ? DISCOVER_POOL_WIDTH_PX + PREVIEW_GAP_PX : 0;
  const totalWidth = PREVIEW_CARD_WIDTH_PX + Math.max(relWidth, poolWidth);
  const estHeight = showPoolPanel ? 400 : 330;
  const { openLeft, leftPx, topPx } = computePreviewPosition({
    anchorRect: hovered.rect,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    totalWidth,
    estHeight,
    pinned,
  });

  const activeCard = pinned && activeHoveredCandidate ? activeHoveredCandidate : hovered;

  return (
    <div
      ref={pinned ? registerInteractiveTarget?.("pinned-discover-preview") : undefined}
      data-pinned-discover={pinned ? "true" : undefined}
      style={{ left: `${leftPx}px`, top: `${topPx}px` }}
      className={`${
        pinned ? "pointer-events-auto" : "pointer-events-none"
      } fixed z-50 flex items-start gap-2 ${openLeft ? "flex-row-reverse" : "flex-row"}`}
    >
      <CandidateDetailPanel
        card={activeCard}
        locale={locale}
        cachedRenderSrc={mergedRenderSrc}
      />

      {(showPoolPanel || relToShow.length > 0) && (
        <div className="flex flex-col gap-2">
          {hoveredDiscoverInfo && (
            <DiscoverPoolCard
              pool={hoveredDiscoverInfo}
              isOpponent={false}
              pinned={pinned}
              selectionStore={selectionStore}
              onCandidateHover={handleCandidateHoverChange}
              onUnpin={onUnpin}
              registerScrollContainer={registerScrollContainer}
              throttleHoverOnScroll={throttleHoverOnScroll}
            />
          )}

          {relToShow.length > 0 && (
            <div className="grid grid-cols-2 gap-1.5 max-w-[292px]">
              {relToShow.map((rc) => (
                <div
                  key={rc.cardId}
                  className="w-36 rounded-xl glass-panel p-1.5 shadow-xl space-y-1"
                >
                  <PreviewImage
                    src={cardRenderUrl(rc.cardId, locale)}
                    alt={rc.name}
                    className="w-full rounded-lg object-contain"
                  />
                  <div className="flex items-center justify-between text-[10px] font-semibold text-slate-100 px-0.5">
                    <span className="truncate">{rc.name}</span>
                    <span className="shrink-0 text-sky-300">{rc.cost}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
