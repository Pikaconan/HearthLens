import React, { startTransition, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Minus,
  Plus,
  RefreshCw,
  Save,
  Search,
  X,
} from "lucide-react";
import { api, events } from "../lib/tauri";
import {
  CLASS_META,
  cardRenderUrl,
  rarityAccent,
  type CardBrowserItem,
  type CardPageResult,
  type CardQueryFilter,
  type Deck,
  type DeckBuilderMeta,
} from "../types/tracker";
import {
  CONSTRUCTED_CLASSES,
  BEATRIX_DBF_ID,
  BEATRIX_SIDEBOARD_SIZE,
  ETC_DBF_ID,
  ETC_SIDEBOARD_SIZE,
  ZILLIAX_DBF_ID,
  ZILLIAX_MODULE_COUNT,
  addBeatrixSideboardCard,
  addCardToMain,
  addEtcSideboardCard,
  addFabledPackageCards,
  buildCombinedCopyMap,
  canonicalCardKey,
  canonicalKeyForDbf,
  findFabledCompanionOwner,
  findFabledPackageByCard,
  getBeatrixAddBlockReason,
  getEtcAddBlockReason,
  getMainAddBlockReason,
  isBeatrixCard,
  isEtcCard,
  isSideboardOwnerCard,
  isZilliaxCard,
  isZilliaxModuleCard,
  mergeBuilderLookup,
  normalizeBuilderCards,
  removeCardFromMain,
  removeIllegalCards,
  removeSideboardCard,
  toggleZilliaxModule,
  validateBuilderDeck,
  zilliaxModuleCardInfo,
  type BuilderCardEntry,
  type BuilderCardInfo,
  type BuilderDeckState,
  type BuilderFabledPackage,
} from "../lib/deckBuilder";
import { AppleSelect } from "./AppleSelect";
import {
  CardPreviewPopover,
  computeCardHoverPosition,
  type CardHoverState,
  type CardPreviewData,
} from "./CardPreviewPopover";

const RARITY_OPTIONS = [
  { value: "ALL", label: "全部稀有度" },
  { value: "COMMON", label: "普通" },
  { value: "RARE", label: "稀有" },
  { value: "EPIC", label: "史诗" },
  { value: "LEGENDARY", label: "传说" },
];

const TYPE_OPTIONS = [
  { value: "ALL", label: "全部类型" },
  { value: "MINION", label: "随从" },
  { value: "SPELL", label: "法术" },
  { value: "WEAPON", label: "武器" },
  { value: "LOCATION", label: "地标" },
  { value: "HERO", label: "英雄牌" },
];

const COST_OPTIONS = [
  { value: "ALL", label: "全部费用" },
  ...Array.from({ length: 8 }, (_, cost) => ({
    value: String(cost),
    label: cost === 7 ? "7+ 费" : `${cost} 费`,
  })),
];

const RUNE_OPTIONS = [
  { value: "ALL", label: "全部符文" },
  { value: "BLOOD", label: "鲜血符文" },
  { value: "FROST", label: "冰霜符文" },
  { value: "UNHOLY", label: "邪恶符文" },
];

export const PAGE_SIZE = 60;

const RARITY_ZH: Record<string, string> = {
  LEGENDARY: "传说",
  EPIC: "史诗",
  RARE: "稀有",
  COMMON: "普通",
  FREE: "免费",
};

function previewFromInfo(dbfId: number, info?: BuilderCardInfo): CardPreviewData {
  return {
    cardId: info?.cardId ?? `DBF_${dbfId}`,
    name: info?.name ?? `卡牌 #${dbfId}`,
    cost: info?.cost ?? 0,
    rarity: info?.rarity ?? "COMMON",
    cardClass: info?.cardClass,
    text: info?.text,
    attack: info?.attack,
    health: info?.health,
    spellSchool: info?.spellSchool,
    races: info?.races,
  };
}

interface PickerCardPoolProps {
  layout: "images" | "list";
  items: CardBrowserItem[];
  pickerTarget: "main" | "etc" | "beatrix";
  deckState: Pick<BuilderDeckState, "heroClass" | "format" | "cards">;
  lookup: ReadonlyMap<number, BuilderCardInfo>;
  fabledPackages: BuilderFabledPackage[];
  mainCountMap: ReadonlyMap<number, number>;
  combinedCopyMap: ReadonlyMap<string, { total: number; maxEntry: number; legendary: boolean; dbfId: number; name: string }>;
  etcSelectedDbfIds: ReadonlySet<number>;
  beatrixSelectedDbfIds: ReadonlySet<number>;
  failedCardImages: Record<string, boolean>;
  onActivate: (item: BuilderCardInfo) => void;
  onRemove: (item: BuilderCardInfo) => void;
  onImageError: (cardId: string) => void;
}

const PickerCardPool = React.memo(function PickerCardPool({
  layout,
  items,
  pickerTarget,
  deckState,
  lookup,
  fabledPackages,
  mainCountMap,
  combinedCopyMap,
  etcSelectedDbfIds,
  beatrixSelectedDbfIds,
  failedCardImages,
  onActivate,
  onRemove,
  onImageError,
}: PickerCardPoolProps) {
  const etcSelectedCanonicalKeys = new Set<string>();
  for (const dbfId of etcSelectedDbfIds) {
    etcSelectedCanonicalKeys.add(canonicalKeyForDbf(dbfId, lookup));
  }
  const beatrixSelectedCanonicalKeys = new Set<string>();
  for (const dbfId of beatrixSelectedDbfIds) {
    beatrixSelectedCanonicalKeys.add(canonicalKeyForDbf(dbfId, lookup));
  }
  const getTileState = (item: CardBrowserItem) => {
    const info = item as BuilderCardInfo;
    const reason =
      pickerTarget === "etc"
        ? getEtcAddBlockReason(deckState, info, lookup, fabledPackages)
        : pickerTarget === "beatrix"
          ? getBeatrixAddBlockReason(deckState, info, lookup, fabledPackages)
          : getMainAddBlockReason(deckState, info, lookup, fabledPackages);
    const ownCount = mainCountMap.get(info.dbfId) ?? 0;
    const canonical = canonicalCardKey(info.cardId, info.name);
    const quota = combinedCopyMap.get(canonical);
    const current = quota?.total ?? 0;
    const limit =
      quota?.legendary || info.rarity?.toUpperCase() === "LEGENDARY" ? 1 : 2;
    const inEtc =
      etcSelectedDbfIds.has(info.dbfId) || etcSelectedCanonicalKeys.has(canonical);
    const inBeatrix =
      beatrixSelectedDbfIds.has(info.dbfId) || beatrixSelectedCanonicalKeys.has(canonical);
    const inSideboard = pickerTarget === "etc" ? inEtc : pickerTarget === "beatrix" ? inBeatrix : false;
    const badge =
      pickerTarget === "etc" || pickerTarget === "beatrix"
        ? inSideboard
          ? "1/1"
          : "0/1"
        : `${current}/${limit}`;
    const canRemove =
      pickerTarget === "etc" || pickerTarget === "beatrix" ? inSideboard : ownCount > 0;
    const fabledPkg = findFabledPackageByCard(info, fabledPackages);
    return {
      info,
      reason,
      disabled: Boolean(reason),
      current,
      limit,
      inSideboard,
      badge,
      canRemove,
      isFabledMain: Boolean(fabledPkg),
    };
  };

  if (layout === "images") {
    return (
      <div className="grid grid-cols-[repeat(auto-fill,minmax(156px,1fr))] gap-2">
        {items.map((item) => {
          const { info, reason, disabled, current, inSideboard, badge, canRemove, isFabledMain } =
            getTileState(item);
          const imageFailed = Boolean(failedCardImages[info.cardId]);
          const highlighted =
            pickerTarget === "etc" || pickerTarget === "beatrix" ? inSideboard : current > 0;
          return (
            <div
              key={`${info.dbfId}-${info.cardId}`}
              onClick={() => onActivate(info)}
              onContextMenu={(e) => {
                e.preventDefault();
                onRemove(info);
              }}
              title={reason ?? undefined}
              className={`relative flex flex-col overflow-hidden rounded-xl border bg-[var(--bg-elevated)] transition-all ${
                disabled
                  ? "cursor-not-allowed border-[var(--border)] opacity-55 saturate-50"
                  : "cursor-pointer hover:border-[var(--accent-border)]"
              } ${
                highlighted
                  ? "border-[var(--accent)] ring-2 ring-[var(--accent-border)]"
                  : ""
              }`}
            >
              <div className="relative aspect-[5/7] w-full overflow-hidden bg-[var(--bg-subtle)]">
                {!imageFailed && info.cardId ? (
                  <img
                    src={cardRenderUrl(info.cardId)}
                    alt={info.name}
                    loading="lazy"
                    draggable={false}
                    className="h-full w-full object-contain"
                    onError={() => onImageError(info.cardId)}
                  />
                ) : (
                  <div className="flex h-full w-full flex-col justify-between gap-1 p-2 text-left">
                    <div className="flex items-center justify-between gap-1">
                      <span className="flex h-5 w-5 items-center justify-center rounded-md bg-[var(--accent)] text-[11px] font-bold text-white">
                        {info.cost}
                      </span>
                      <span
                        className="h-2 w-2 rounded-full"
                        style={{ backgroundColor: rarityAccent(info.rarity) }}
                      />
                    </div>
                    <div className="truncate text-[11px] font-semibold text-[var(--text-primary)]">
                      {info.name}
                    </div>
                    <div className="line-clamp-3 text-[9px] leading-snug text-[var(--text-secondary)]">
                      {info.text || "—"}
                    </div>
                    <div className="flex items-center justify-between text-[9px] font-mono text-[var(--text-tertiary)]">
                      <span>{RARITY_ZH[info.rarity?.toUpperCase()] ?? info.rarity}</span>
                      <span>
                        {info.attack != null && info.health != null
                          ? `${info.attack}/${info.health}`
                          : ""}
                      </span>
                    </div>
                  </div>
                )}
                {isFabledMain && (
                  <span className="absolute left-1.5 top-1.5 rounded-md bg-purple-600/90 px-1.5 py-0.5 text-[9px] font-bold leading-none text-white shadow">
                    奇闻
                  </span>
                )}
                {highlighted && (
                  <span className="absolute right-1.5 top-1.5 rounded-md bg-[var(--accent)] px-1.5 py-0.5 text-[10px] font-bold leading-none text-white shadow">
                    ×{pickerTarget === "etc" || pickerTarget === "beatrix" ? 1 : current}
                  </span>
                )}
                {disabled && reason && (
                  <span
                    className="absolute inset-x-1 bottom-1 truncate rounded bg-rose-600/85 px-1 py-0.5 text-center text-[9px] font-medium leading-tight text-white"
                    title={reason}
                  >
                    {reason}
                  </span>
                )}
              </div>
              <div className="flex items-center justify-between gap-1 px-1.5 py-1">
                <span className="flex min-w-0 items-center gap-1">
                  <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded bg-[var(--accent)] text-[9px] font-bold text-white">
                    {info.cost}
                  </span>
                  <span className="truncate text-[10px] font-medium text-[var(--text-primary)]">
                    {info.name}
                  </span>
                  <span className="shrink-0 text-[9px] font-mono text-[var(--text-tertiary)]">
                    {badge}
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    title={reason ?? "加入 1 张"}
                    disabled={disabled}
                    onClick={(e) => {
                      e.stopPropagation();
                      onActivate(info);
                    }}
                    className="flex h-5 w-5 items-center justify-center rounded-md border border-[var(--border)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Plus className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    title="移除 1 张"
                    disabled={!canRemove}
                    onClick={(e) => {
                      e.stopPropagation();
                      onRemove(info);
                    }}
                    className="flex h-5 w-5 items-center justify-center rounded-md border border-[var(--border)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Minus className="h-3 w-3" />
                  </button>
                </span>
              </div>
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(230px,1fr))] gap-2">
      {items.map((item) => {
        const { info, reason, disabled, badge, canRemove, isFabledMain } =
          getTileState(item);
        return (
          <div
            key={`${info.dbfId}-${info.cardId}`}
            onClick={() => onActivate(info)}
            onContextMenu={(e) => {
              e.preventDefault();
              onRemove(info);
            }}
            title={reason ?? undefined}
            className={`relative flex flex-col gap-1.5 rounded-xl border p-2.5 transition-colors ${
              disabled
                ? "cursor-not-allowed border-[var(--border)] bg-[var(--bg-subtle)]/50 opacity-55 grayscale"
                : "cursor-pointer border-[var(--border)] bg-[var(--bg-elevated)] hover:border-[var(--accent-border)]"
            }`}
          >
            <div className="flex items-center justify-between gap-1.5">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[var(--accent)] text-[11px] font-bold text-white">
                  {info.cost}
                </span>
                {item.setNameZh && (
                  <span className="truncate rounded-md border border-[var(--border)] bg-[var(--bg-subtle)] px-1 py-0.5 text-[9px] text-[var(--text-tertiary)]">
                    {item.setNameZh}
                  </span>
                )}
                {isFabledMain && (
                  <span className="shrink-0 rounded-md border border-purple-500/30 bg-purple-500/12 px-1 py-0.5 text-[9px] font-semibold text-purple-700 dark:text-purple-300">
                    奇闻
                  </span>
                )}
              </div>
              <span className="shrink-0 text-[10px] font-mono text-[var(--text-tertiary)]">
                {info.attack != null && info.health != null
                  ? `${info.attack}/${info.health}`
                  : ""}
              </span>
            </div>
            <div className="min-w-0">
              <div className="truncate text-xs font-semibold text-[var(--text-primary)]">
                {info.name}
              </div>
              <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-[var(--text-tertiary)]">
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full"
                  style={{ backgroundColor: rarityAccent(info.rarity) }}
                />
                <span>{RARITY_ZH[info.rarity?.toUpperCase()] ?? info.rarity}</span>
              </div>
              <div className="mt-1 line-clamp-2 text-[10px] leading-snug text-[var(--text-secondary)]">
                {info.text || "—"}
              </div>
            </div>
            <div className="mt-auto flex items-center justify-between gap-1.5">
              <span className="shrink-0 rounded-md border border-[var(--border)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10px] font-bold text-[var(--text-primary)]">
                {badge}
              </span>
              {reason && (
                <span className="min-w-0 flex-1 truncate text-[10px] text-rose-600 dark:text-rose-400" title={reason}>
                  {reason}
                </span>
              )}
              <span className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  title={reason ?? "加入 1 张"}
                  disabled={disabled}
                  onClick={(e) => {
                    e.stopPropagation();
                    onActivate(info);
                  }}
                  className="flex h-6 w-6 items-center justify-center rounded-md border border-[var(--border)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] transition hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Plus className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  title="移除 1 张"
                  disabled={!canRemove}
                  onClick={(e) => {
                    e.stopPropagation();
                    onRemove(info);
                  }}
                  className="flex h-6 w-6 items-center justify-center rounded-md border border-[var(--border)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] transition hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Minus className="h-3 w-3" />
                </button>
              </span>
            </div>
          </div>
        );
      })}
    </div>
  );
});

interface Props {
  onBack: () => void;
  onDecksChanged: () => void;
  onSaved?: (deck: Deck) => void;
}

export const DeckBuilderView: React.FC<Props> = ({
  onBack,
  onDecksChanged,
  onSaved,
}) => {
  const [step, setStep] = useState<"setup" | "build">("setup");
  const [selectedClass, setSelectedClass] = useState<string | null>(null);
  const [pendingClassChange, setPendingClassChange] = useState<string | null>(null);
  const [heroClass, setHeroClass] = useState("MAGE");
  const [format, setFormat] = useState<number>(2);
  const [deckName, setDeckName] = useState("");
  const [cards, setCards] = useState<BuilderCardEntry[]>([]);
  const [lookup, setLookup] = useState<Map<number, BuilderCardInfo>>(new Map());
  const [builderMeta, setBuilderMeta] = useState<DeckBuilderMeta | null>(null);
  const [pickerTarget, setPickerTarget] = useState<"main" | "etc" | "beatrix">("main");
  const [pickerLayout, setPickerLayout] = useState<"images" | "list">("list");
  const [failedCardImages, setFailedCardImages] = useState<Record<string, boolean>>({});
  const [issuesExpanded, setIssuesExpanded] = useState(true);
  const [saving, setSaving] = useState(false);
  const [buildingCode, setBuildingCode] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  // Left card picker state
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [costFilter, setCostFilter] = useState("ALL");
  const [rarityFilter, setRarityFilter] = useState("ALL");
  const [typeFilter, setTypeFilter] = useState("ALL");
  const [classScope, setClassScope] = useState<"all" | "class" | "neutral">("all");
  const [runeFilter, setRuneFilter] = useState("ALL");
  const [page, setPage] = useState(1);
  const [pageData, setPageData] = useState<CardPageResult | null>(null);
  const [queryLoading, setQueryLoading] = useState(false);
  const [queryError, setQueryError] = useState<string | null>(null);
  const [dbTick, setDbTick] = useState(0);
  const querySeqRef = useRef(0);
  const [hovered, setHovered] = useState<CardHoverState | null>(null);

  const deckState = useMemo(
    () => ({ heroClass, format, cards }),
    [heroClass, format, cards]
  );

  // Builder metadata (real Zilliax modules / standard sets / hero dbf ids)
  useEffect(() => {
    let cancelled = false;
    api
      .getDeckBuilderMeta()
      .then((meta) => {
        if (!cancelled) setBuilderMeta(meta);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [dbTick]);

  const fabledPackages = useMemo<BuilderFabledPackage[]>(
    () => (builderMeta?.fabledPackages ?? []) as BuilderFabledPackage[],
    [builderMeta]
  );
  const fabledCompanionOwnerMap = useMemo(() => {
    const map = new Map<number, BuilderFabledPackage>();
    for (const pkg of fabledPackages) {
      for (const companion of pkg.companions) map.set(companion.dbfId, pkg);
    }
    return map;
  }, [fabledPackages]);
  const fabledMainMap = useMemo(() => {
    const map = new Map<number, BuilderFabledPackage>();
    for (const pkg of fabledPackages) map.set(pkg.mainDbfId, pkg);
    return map;
  }, [fabledPackages]);

  useEffect(() => {
    if (!builderMeta) return;
    const moduleInfos = builderMeta.zilliaxModules.map((module) =>
      zilliaxModuleCardInfo(module)
    );
    const fabledInfos = (builderMeta.fabledPackages ?? []).flatMap(
      (pkg) => pkg.companions as BuilderCardInfo[]
    );
    setLookup((prev) => mergeBuilderLookup(prev, [...moduleInfos, ...fabledInfos]));
  }, [builderMeta]);

  useEffect(() => {
    let dispose: (() => void) | null = null;
    let cancelled = false;
    events.onCardDbUpdated(() => setDbTick((t) => t + 1)).then((fn) => {
      if (cancelled) fn();
      else dispose = fn;
    });
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(search);
      setPage(1);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [search]);

  // Fetch selectable cards (always collectible, current class + neutral, current format)
  useEffect(() => {
    if (step !== "build") return;
    const seq = ++querySeqRef.current;
    let cancelled = false;
    setQueryLoading(true);
    setQueryError(null);
    const classes =
      classScope === "class"
        ? [heroClass]
        : classScope === "neutral"
          ? ["NEUTRAL"]
          : [heroClass, "NEUTRAL"];
    const filter: CardQueryFilter = {
      format: format === 2 ? "standard" : "wild",
      includeUncollectible: false,
      classes,
      page,
      pageSize: PAGE_SIZE,
      sortBy: "cost",
      sortDir: "asc",
      ...(debouncedSearch.trim() ? { search: debouncedSearch.trim() } : {}),
      ...(pickerTarget === "beatrix"
        ? { costs: [2] }
        : costFilter !== "ALL"
          ? { costs: [Number(costFilter)] }
          : {}),
      ...(rarityFilter !== "ALL" ? { rarities: [rarityFilter] } : {}),
      ...(pickerTarget === "beatrix"
        ? { cardTypes: ["MINION"] }
        : typeFilter !== "ALL"
          ? { cardTypes: [typeFilter] }
          : {}),
      ...(heroClass === "DEATHKNIGHT" && runeFilter !== "ALL"
        ? { runes: [runeFilter] }
        : {}),
    };
    api
      .queryCards(filter)
      .then((res) => {
        if (cancelled || seq !== querySeqRef.current) return;
        startTransition(() => {
          setPageData(res);
          setQueryLoading(false);
        });
      })
      .catch((err) => {
        if (cancelled || seq !== querySeqRef.current) return;
        setQueryError(String(err));
        setQueryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    debouncedSearch,
    costFilter,
    rarityFilter,
    typeFilter,
    classScope,
    runeFilter,
    heroClass,
    format,
    page,
    pickerTarget,
    dbTick,
    step,
  ]);

  const validation = useMemo(
    () => validateBuilderDeck(deckState, lookup, fabledPackages),
    [deckState, lookup, fabledPackages]
  );

  const mainCountMap = useMemo(() => {
    const map = new Map<number, number>();
    for (const entry of cards) {
      if (entry.sideboardOwner != null || !(entry.count > 0)) continue;
      map.set(entry.dbfId, (map.get(entry.dbfId) ?? 0) + entry.count);
    }
    return map;
  }, [cards]);

  const etcOwnerDbfId = useMemo(() => {
    for (const dbfId of mainCountMap.keys()) {
      if (dbfId === ETC_DBF_ID) return dbfId;
      const info = lookup.get(dbfId);
      if (info && isEtcCard(info)) return dbfId;
    }
    return null;
  }, [mainCountMap, lookup]);

  const zilliaxOwnerDbfId = useMemo(() => {
    for (const dbfId of mainCountMap.keys()) {
      if (dbfId === ZILLIAX_DBF_ID) return dbfId;
      const info = lookup.get(dbfId);
      if (info && isZilliaxCard(info)) return dbfId;
    }
    return null;
  }, [mainCountMap, lookup]);

  const beatrixOwnerDbfId = useMemo(() => {
    for (const dbfId of mainCountMap.keys()) {
      if (dbfId === BEATRIX_DBF_ID) return dbfId;
      const info = lookup.get(dbfId);
      if (info && isBeatrixCard(info)) return dbfId;
    }
    return null;
  }, [mainCountMap, lookup]);

  useEffect(() => {
    if (pickerTarget === "etc" && etcOwnerDbfId == null) setPickerTarget("main");
    if (pickerTarget === "beatrix" && beatrixOwnerDbfId == null) setPickerTarget("main");
  }, [pickerTarget, etcOwnerDbfId, beatrixOwnerDbfId]);

  const etcRows = useMemo(
    () =>
      etcOwnerDbfId == null
        ? []
        : cards.filter(
            (entry) =>
              entry.sideboardOwner === etcOwnerDbfId && entry.count > 0
          ),
    [cards, etcOwnerDbfId]
  );
  const etcSelectedDbfIds = useMemo(
    () => new Set(etcRows.map((entry) => entry.dbfId)),
    [etcRows]
  );
  const etcSelectedCanonicalKeys = useMemo(() => {
    const set = new Set<string>();
    for (const entry of etcRows) set.add(canonicalKeyForDbf(entry.dbfId, lookup));
    return set;
  }, [etcRows, lookup]);
  const combinedCopyMap = useMemo(
    () => buildCombinedCopyMap(cards, lookup),
    [cards, lookup]
  );
  const etcCount = etcRows.reduce((sum, entry) => sum + entry.count, 0);

  const beatrixRows = useMemo(
    () =>
      beatrixOwnerDbfId == null
        ? []
        : cards.filter(
            (entry) =>
              entry.sideboardOwner === beatrixOwnerDbfId && entry.count > 0
          ),
    [cards, beatrixOwnerDbfId]
  );
  const beatrixSelectedDbfIds = useMemo(
    () => new Set(beatrixRows.map((entry) => entry.dbfId)),
    [beatrixRows]
  );
  const beatrixSelectedCanonicalKeys = useMemo(() => {
    const set = new Set<string>();
    for (const entry of beatrixRows) set.add(canonicalKeyForDbf(entry.dbfId, lookup));
    return set;
  }, [beatrixRows, lookup]);
  const mainCanonicalKeys = useMemo(() => {
    const set = new Set<string>();
    for (const dbfId of mainCountMap.keys()) set.add(canonicalKeyForDbf(dbfId, lookup));
    return set;
  }, [mainCountMap, lookup]);
  const beatrixCount = beatrixRows.reduce((sum, entry) => sum + entry.count, 0);

  const zilliaxRows = useMemo(
    () =>
      zilliaxOwnerDbfId == null
        ? []
        : cards.filter(
            (entry) =>
              entry.sideboardOwner === zilliaxOwnerDbfId && entry.count > 0
          ),
    [cards, zilliaxOwnerDbfId]
  );
  const zilliaxSelectedIds = useMemo(
    () => new Set(zilliaxRows.map((entry) => entry.dbfId)),
    [zilliaxRows]
  );

  const mainRows = useMemo(() => {
    return [...mainCountMap.entries()]
      .map(([dbfId, count]) => ({ dbfId, count, info: lookup.get(dbfId) }))
      .sort((a, b) => {
        const ac = a.info?.cost ?? 0;
        const bc = b.info?.cost ?? 0;
        if (ac !== bc) return ac - bc;
        const an = a.info?.name ?? `卡牌 #${a.dbfId}`;
        const bn = b.info?.name ?? `卡牌 #${b.dbfId}`;
        return an.localeCompare(bn, "zh-CN") || a.dbfId - b.dbfId;
      });
  }, [mainCountMap, lookup]);

  const mainRowIssues = useMemo(() => {
    const map = new Map<number, string[]>();
    for (const issue of validation.errors) {
      if (issue.ownerDbfId != null || issue.dbfId == null) continue;
      const list = map.get(issue.dbfId) ?? [];
      list.push(issue.message);
      map.set(issue.dbfId, list);
    }
    return map;
  }, [validation]);

  const etcRowIssues = useMemo(() => {
    const map = new Map<number, string[]>();
    for (const issue of validation.errors) {
      if (issue.ownerDbfId == null || issue.dbfId == null) continue;
      if (etcOwnerDbfId != null && issue.ownerDbfId !== etcOwnerDbfId) continue;
      const list = map.get(issue.dbfId) ?? [];
      list.push(issue.message);
      map.set(issue.dbfId, list);
    }
    return map;
  }, [validation, etcOwnerDbfId]);

  const beatrixRowIssues = useMemo(() => {
    const map = new Map<number, string[]>();
    for (const issue of validation.errors) {
      if (issue.ownerDbfId == null || issue.dbfId == null) continue;
      if (beatrixOwnerDbfId != null && issue.ownerDbfId !== beatrixOwnerDbfId) continue;
      const list = map.get(issue.dbfId) ?? [];
      list.push(issue.message);
      map.set(issue.dbfId, list);
    }
    return map;
  }, [validation, beatrixOwnerDbfId]);

  const zilliaxRowIssues = useMemo(() => {
    const map = new Map<number, string[]>();
    for (const issue of validation.errors) {
      if (issue.ownerDbfId == null || issue.dbfId == null) continue;
      if (zilliaxOwnerDbfId != null && issue.ownerDbfId !== zilliaxOwnerDbfId) continue;
      const list = map.get(issue.dbfId) ?? [];
      list.push(issue.message);
      map.set(issue.dbfId, list);
    }
    return map;
  }, [validation, zilliaxOwnerDbfId]);

  const zilliaxModuleList = useMemo(() => {
    const list = builderMeta?.zilliaxModules ?? [];
    const extras = zilliaxRows
      .filter((entry) => !list.some((m) => m.dbfId === entry.dbfId))
      .map((entry) => {
        const info = lookup.get(entry.dbfId);
        return {
          dbfId: entry.dbfId,
          cardId: info?.cardId ?? "",
          name: info?.name ?? `模块 #${entry.dbfId}`,
          cost: info?.cost ?? 0,
          attack: info?.attack ?? null,
          health: info?.health ?? null,
          text: info?.text ?? "",
        };
      });
    return [...list, ...extras];
  }, [builderMeta, zilliaxRows, lookup]);

  // Ghost-popover guard: if the hovered card leaves the right main/sideboard (including
  // cascade removals) or the step changes, clear hover immediately. Zilliax modules stay
  // valid while their owner is still in the mainboard (the module picker remains mounted).
  useEffect(() => {
    if (!hovered) return;
    if (step !== "build") {
      setHovered(null);
      return;
    }
    const hoveredCardId = hovered.card.cardId;
    const cardIdFor = (dbfId: number) => lookup.get(dbfId)?.cardId ?? `DBF_${dbfId}`;
    const hoveredStillExists = cards.some(
      (entry) => entry.count > 0 && cardIdFor(entry.dbfId) === hoveredCardId
    );
    const zilliaxPickerStillOpen =
      zilliaxOwnerDbfId != null &&
      cards.some(
        (entry) =>
          entry.sideboardOwner == null &&
          entry.dbfId === zilliaxOwnerDbfId &&
          entry.count > 0
      ) &&
      zilliaxModuleList.some(
        (module) => (module.cardId || cardIdFor(module.dbfId)) === hoveredCardId
      );
    if (!hoveredStillExists && !zilliaxPickerStillOpen) {
      setHovered(null);
    }
  }, [cards, step, zilliaxOwnerDbfId, zilliaxModuleList, hovered]);

  const rememberCard = useCallback((card: BuilderCardInfo) => {
    setLookup((prev) => mergeBuilderLookup(prev, [card]));
  }, []);

  const rememberCards = useCallback((list: BuilderCardInfo[]) => {
    setLookup((prev) => mergeBuilderLookup(prev, list));
  }, []);

  const showHover = (card: CardPreviewData, element: HTMLElement) => {
    setHovered({ card, ...computeCardHoverPosition(element.getBoundingClientRect()) });
  };

  const handleTileActivate = useCallback(
    (item: BuilderCardInfo) => {
      const reason =
        pickerTarget === "etc"
          ? getEtcAddBlockReason(deckState, item, lookup, fabledPackages)
          : pickerTarget === "beatrix"
            ? getBeatrixAddBlockReason(deckState, item, lookup, fabledPackages)
            : getMainAddBlockReason(deckState, item, lookup, fabledPackages);
      if (reason) return;
      if (pickerTarget === "etc") {
        rememberCard(item);
        if (etcOwnerDbfId == null) return;
        setCards((prev) => addEtcSideboardCard(prev, item.dbfId, etcOwnerDbfId));
        return;
      }
      if (pickerTarget === "beatrix") {
        rememberCard(item);
        if (beatrixOwnerDbfId == null) return;
        setCards((prev) => addBeatrixSideboardCard(prev, item.dbfId, beatrixOwnerDbfId));
        return;
      }
      const fabledPkg = findFabledPackageByCard(item, fabledPackages);
      if (fabledPkg) {
        rememberCards([item, ...fabledPkg.companions]);
        setCards((prev) => addFabledPackageCards(prev, fabledPkg));
      } else {
        rememberCard(item);
        setCards((prev) => addCardToMain(prev, item));
      }
    },
    [
      pickerTarget,
      deckState,
      lookup,
      fabledPackages,
      rememberCard,
      rememberCards,
      etcOwnerDbfId,
      beatrixOwnerDbfId,
    ]
  );

  const handleTileRemove = useCallback(
    (item: BuilderCardInfo) => {
      setHovered(null);
      if (pickerTarget === "etc") {
        if (etcOwnerDbfId == null) return;
        setCards((prev) => removeSideboardCard(prev, item.dbfId, etcOwnerDbfId));
      } else if (pickerTarget === "beatrix") {
        if (beatrixOwnerDbfId == null) return;
        setCards((prev) => removeSideboardCard(prev, item.dbfId, beatrixOwnerDbfId));
      } else {
        setCards((prev) => removeCardFromMain(prev, item.dbfId, fabledPackages));
      }
    },
    [pickerTarget, etcOwnerDbfId, beatrixOwnerDbfId, fabledPackages]
  );

  const handleCardImageError = useCallback((cardId: string) => {
    setFailedCardImages((prev) =>
      prev[cardId] ? prev : { ...prev, [cardId]: true }
    );
  }, []);

  const handleMainAddByDbf = (dbfId: number) => {
    const info = lookup.get(dbfId);
    if (!info) return;
    if (getMainAddBlockReason(deckState, info, lookup, fabledPackages)) return;
    const fabledPkg = findFabledPackageByCard(info, fabledPackages);
    if (fabledPkg) {
      rememberCards(fabledPkg.companions as BuilderCardInfo[]);
      setCards((prev) => addFabledPackageCards(prev, fabledPkg));
    } else {
      setCards((prev) => addCardToMain(prev, info));
    }
  };

  const handleEtcRemove = (dbfId: number) => {
    if (etcOwnerDbfId == null) return;
    setHovered(null);
    setCards((prev) => removeSideboardCard(prev, dbfId, etcOwnerDbfId));
  };

  const handleBeatrixRemove = (dbfId: number) => {
    if (beatrixOwnerDbfId == null) return;
    setHovered(null);
    setCards((prev) => removeSideboardCard(prev, dbfId, beatrixOwnerDbfId));
  };

  const handleToggleModule = (moduleDbfId: number) => {
    if (zilliaxOwnerDbfId == null) return;
    setHovered(null);
    const module = zilliaxModuleList.find((item) => item.dbfId === moduleDbfId);
    if (module) rememberCard(zilliaxModuleCardInfo(module));
    setCards((prev) =>
      toggleZilliaxModule(
        prev,
        zilliaxOwnerDbfId,
        moduleDbfId,
        builderMeta?.maxZilliaxModules ?? ZILLIAX_MODULE_COUNT
      )
    );
  };

  const handleRemoveIllegal = () => {
    setHovered(null);
    setCards(removeIllegalCards(deckState, lookup, fabledPackages));
    setPickerTarget("main");
    setNotice({ kind: "ok", text: "已移除当前模式下的不合法卡牌" });
  };

  const handleFormatChange = (next: number) => {
    if (next === format) return;
    setPage(1);
    setFormat(next);
    setNotice(null);
  };

  const applyHeroClassChange = (next: string) => {
    setHovered(null);
    setPage(1);
    setHeroClass(next);
    setCards([]);
    setPickerTarget("main");
    setPendingClassChange(null);
    setNotice(null);
  };

  const handleHeroClassChange = (next: string) => {
    if (next === heroClass) return;
    if (cards.length > 0) {
      setPendingClassChange(next);
      return;
    }
    applyHeroClassChange(next);
  };

  const confirmPendingClassChange = () => {
    if (pendingClassChange) applyHeroClassChange(pendingClassChange);
  };

  const startBuilding = (clsOverride?: string) => {
    const target = clsOverride ?? selectedClass;
    if (!target) return;
    setHovered(null);
    setPage(1);
    setHeroClass(target);
    setCards([]);
    setPickerTarget("main");
    setPendingClassChange(null);
    setNotice(null);
    setStep("build");
  };

  const handleSave = async () => {
    if (!validation.valid) {
      setNotice({ kind: "err", text: "套牌不合法，请先修正待修正项后再保存" });
      return;
    }
    setSaving(true);
    setNotice(null);
    try {
      const saved = await api.saveBuiltDeck({
        deckId: null,
        name: deckName,
        heroClass,
        format,
        cards: normalizeBuilderCards(cards),
      });
      onDecksChanged();
      setSaving(false);
      if (onSaved) {
        onSaved(saved);
      } else {
        setNotice({ kind: "ok", text: `已保存新卡组《${saved.name}》` });
      }
    } catch (err) {
      setSaving(false);
      setNotice({ kind: "err", text: String(err) });
    }
  };

  const handleCopyCode = async () => {
    if (!validation.valid) {
      setNotice({ kind: "err", text: "套牌不合法，无法生成卡组代码" });
      return;
    }
    setBuildingCode(true);
    setNotice(null);
    try {
      const built = await api.encodeBuiltDeck({
        name: deckName,
        heroClass,
        format,
        cards: normalizeBuilderCards(cards),
      });
      await api.copyToClipboard(built.deckText);
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 2000);
      setNotice({ kind: "ok", text: `已复制官方卡组代码（${built.totalCards} 张）` });
    } catch (err) {
      setNotice({ kind: "err", text: String(err) });
    } finally {
      setBuildingCode(false);
    }
  };

  const canCleanupIllegal = validation.errors.some((issue) =>
    [
      "card_missing",
      "module_in_main",
      "default_hero_card",
      "card_not_collectible",
      "card_type_invalid",
      "card_class_illegal",
      "card_set_illegal",
      "card_copy_limit",
      "orphan_sideboard",
      "sideboard_nested_owner",
      "sideboard_module_token",
      "zilliax_invalid_module",
      "unsupported_sideboard_owner",
      "sideboard_card_count",
      "beatrix_not_minion",
      "beatrix_invalid_cost",
      "beatrix_main_conflict",
      "fabled_orphan_companion",
      "fabled_companion_count",
      "fabled_in_sideboard",
    ].includes(issue.code)
  );

  const rawItems = pageData?.items ?? [];
  const visibleItems = useMemo(() => {
    if (pickerTarget === "etc") {
      return rawItems.filter(
        (item) =>
          !isSideboardOwnerCard(item) &&
          !isZilliaxModuleCard(item) &&
          !findFabledPackageByCard(item, fabledPackages) &&
          !findFabledCompanionOwner(item.dbfId, fabledPackages) &&
          !etcSelectedDbfIds.has(item.dbfId) &&
          !etcSelectedCanonicalKeys.has(canonicalCardKey(item.cardId, item.name))
      );
    }
    if (pickerTarget === "beatrix") {
      return rawItems.filter((item) => {
        const canonical = canonicalCardKey(item.cardId, item.name);
        return (
          (item.cardType ?? "").trim().toUpperCase() === "MINION" &&
          item.cost === 2 &&
          !isSideboardOwnerCard(item) &&
          !isZilliaxModuleCard(item) &&
          !findFabledPackageByCard(item, fabledPackages) &&
          !findFabledCompanionOwner(item.dbfId, fabledPackages) &&
          !beatrixSelectedDbfIds.has(item.dbfId) &&
          !beatrixSelectedCanonicalKeys.has(canonical) &&
          !mainCanonicalKeys.has(canonical)
        );
      });
    }
    return rawItems;
  }, [
    rawItems,
    pickerTarget,
    etcSelectedDbfIds,
    etcSelectedCanonicalKeys,
    beatrixSelectedDbfIds,
    beatrixSelectedCanonicalKeys,
    mainCanonicalKeys,
    fabledPackages,
  ]);

  const maxCurve = Math.max(1, ...validation.manaCurve);
  const targetSize = validation.targetSize;
  const totalPages = pageData?.totalPages ?? 1;

  // Keyboard page navigation (ignored while typing in inputs/selects/contenteditable or with modifiers).
  useEffect(() => {
    if (step !== "build") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      // Never page the background list while an AppleSelect dropdown or confirm dialog is open.
      if (pendingClassChange || document.querySelector('[role="alertdialog"]')) return;
      if (document.querySelector('[role="listbox"]')) return;
      const target = e.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        if (
          tag === "INPUT" ||
          tag === "TEXTAREA" ||
          tag === "SELECT" ||
          target.isContentEditable
        ) {
          return;
        }
      }
      e.preventDefault();
      setPage((current) => {
        const next = e.key === "ArrowLeft" ? current - 1 : current + 1;
        return Math.max(1, Math.min(totalPages, next));
      });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [totalPages, step, pendingClassChange]);

  if (step === "setup") {
    return (
      <div className="flex flex-col gap-4 lg:flex-1 lg:min-h-0 lg:overflow-y-auto lg:pr-1">
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onBack}
              className="apple-btn-secondary h-8 inline-flex items-center gap-1.5 rounded-xl px-3 text-xs font-medium"
            >
              <ArrowLeft className="h-3.5 w-3.5" /> 返回卡组库
            </button>
            <h2 className="text-base font-bold text-[var(--text-primary)]">构筑新套牌</h2>
          </div>
          <span className="text-[11px] text-[var(--text-secondary)]">
            先选择模式与职业，再开始构筑
          </span>
        </div>
        <div className="apple-card shrink-0 space-y-5 rounded-2xl px-5 py-2.5">
          <div className="space-y-2">
            <h3 className="text-sm font-semibold text-[var(--text-primary)]">1. 选择模式</h3>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {[
                { value: 2, label: "标准模式", desc: "仅可使用当前标准系列卡牌，天梯主流环境" },
                { value: 1, label: "狂野模式", desc: "可使用全部扩展系列卡牌，自由构筑" },
              ].map((modeOption) => {
                const active = format === modeOption.value;
                return (
                  <button
                    type="button"
                    key={modeOption.value}
                    aria-pressed={active}
                    onClick={() => {
                      setPage(1);
                      setFormat(modeOption.value);
                      setNotice(null);
                    }}
                    className={`flex flex-col items-start gap-1 rounded-2xl border p-4 text-left transition-all ${
                      active
                        ? "border-[var(--accent)] bg-[var(--accent-soft)] shadow-[var(--shadow-hover)] ring-2 ring-[var(--accent-border)]"
                        : "border-[var(--border)] bg-[var(--bg-elevated)] hover:border-[var(--accent-border)]"
                    }`}
                  >
                    <span className="flex w-full items-center justify-between gap-2">
                      <span className="text-sm font-bold text-[var(--text-primary)]">
                        {modeOption.label}
                      </span>
                      {active && (
                        <span className="flex h-5 w-5 items-center justify-center rounded-full bg-[var(--accent)] text-white">
                          <Check className="h-3 w-3" />
                        </span>
                      )}
                    </span>
                    <span className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
                      {modeOption.desc}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
          <div className="space-y-2">
            <h3 className="text-sm font-semibold text-[var(--text-primary)]">2. 选择职业</h3>
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-4">
              {CONSTRUCTED_CLASSES.map((cls) => {
                const meta = CLASS_META[cls] ?? CLASS_META.NEUTRAL;
                const selected = selectedClass === cls;
                return (
                  <button
                    type="button"
                    key={cls}
                    aria-pressed={selected}
                    onClick={() => setSelectedClass(cls)}
                    onDoubleClick={() => {
                      setSelectedClass(cls);
                      startBuilding(cls);
                    }}
                    title="单击选择，双击直接进入构筑"
                    className={`group relative flex flex-col items-start gap-1.5 overflow-hidden rounded-2xl border p-3.5 text-left transition-all ${
                      selected
                        ? "border-[var(--accent)] bg-[var(--bg-elevated)] shadow-[var(--shadow-hover)] ring-2 ring-[var(--accent-border)]"
                        : "apple-card apple-card-hover"
                    }`}
                  >
                    <span
                      className="mt-1 flex h-9 w-9 items-center justify-center rounded-xl text-xs font-bold text-white shadow-sm"
                      style={{ backgroundColor: meta.color }}
                    >
                      {meta.zh.slice(0, 1)}
                    </span>
                    <span className="text-sm font-semibold text-[var(--text-primary)]">
                      {meta.zh}
                    </span>
                    <span className="text-[10px] text-[var(--text-tertiary)]">
                      单击选择 · 双击直接进入
                    </span>
                    {selected && (
                      <span className="absolute right-2.5 top-3 flex h-5 w-5 items-center justify-center rounded-full bg-[var(--accent)] text-white">
                        <Check className="h-3 w-3" />
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] pt-3">
            <span className="text-[11px] text-[var(--text-secondary)]">
              {selectedClass
                ? `已选择：${CLASS_META[selectedClass]?.zh ?? selectedClass} · ${
                    format === 2 ? "标准模式" : "狂野模式"
                  }`
                : "请选择一个职业"}
            </span>
            <button
              type="button"
              disabled={!selectedClass}
              onClick={() => startBuilding()}
              className="apple-btn-primary inline-flex h-8 items-center gap-1.5 rounded-xl px-4 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-40"
            >
              开始构筑
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3 lg:flex-1 lg:min-h-0">
      {/* Header */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onBack}
            className="apple-btn-secondary h-8 inline-flex items-center gap-1.5 rounded-xl px-3 text-xs font-medium"
          >
            <ArrowLeft className="h-3.5 w-3.5" /> 返回卡组库
          </button>
          <h2 className="text-base font-bold text-[var(--text-primary)]">构筑新套牌</h2>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-secondary)]">
          <span className="rounded-full border border-[var(--border)] bg-[var(--bg-subtle)] px-2.5 py-0.5">
            左键 +1 / 右键 -1
          </span>
        </div>
      </div>

      {pendingClassChange && (
        <div
          role="alertdialog"
          aria-label="清空套牌确认"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-500/12 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
        >
          <span className="font-medium">
            {`切换职业为「${CLASS_META[pendingClassChange]?.zh ?? pendingClassChange}」将清空当前已选的 ${validation.totalCards} 张卡牌，确认切换？`}
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={confirmPendingClassChange}
              className="apple-btn-primary inline-flex h-7 items-center rounded-lg px-2.5 text-[11px] font-semibold"
            >
              确认清空
            </button>
            <button
              type="button"
              onClick={() => setPendingClassChange(null)}
              className="apple-btn-secondary inline-flex h-7 items-center rounded-lg px-2.5 text-[11px]"
            >
              取消
            </button>
          </span>
        </div>
      )}

      {notice && (
        <div
          role={notice.kind === "err" ? "alert" : "status"}
          className={`shrink-0 rounded-xl border px-3 py-2 text-xs ${
            notice.kind === "err"
              ? "border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300"
              : "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
          }`}
        >
          {notice.text}
        </div>
      )}

      {/* Main split */}
      <div className="flex flex-col gap-4 lg:flex-1 lg:min-h-0 lg:flex-row">
        {/* Left: card picker */}
        <div className="apple-card flex min-w-0 flex-1 flex-col gap-3 rounded-2xl p-4 lg:min-h-0 lg:overflow-hidden">
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
              <Search className="h-4 w-4 text-[var(--accent)]" />
              {pickerTarget === "etc"
                ? "选择乐队备牌"
                : pickerTarget === "beatrix"
                  ? "选择指挥官碧阿崔克丝内置随从"
                  : "选择卡牌"}
              <span className="text-[11px] font-normal text-[var(--text-tertiary)]">
                {CLASS_META[heroClass]?.zh ?? heroClass} · {format === 2 ? "标准模式" : "狂野模式"}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {pageData && (
                <span className="text-[11px] text-[var(--text-tertiary)]">
                  当前范围共 {pageData.total} 张
                </span>
              )}
              <div
                className="flex items-center gap-0.5 rounded-xl border border-[var(--border)] bg-[var(--bg-subtle)] p-0.5 text-[11px]"
                role="group"
                aria-label="选卡显示方式"
              >
                <button
                  type="button"
                  aria-pressed={pickerLayout === "list"}
                  onClick={() => setPickerLayout("list")}
                  className={`rounded-lg px-2 py-0.5 font-medium transition ${
                    pickerLayout === "list"
                      ? "bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-sm ring-1 ring-[var(--border-strong)]"
                      : "text-[var(--text-secondary)]"
                  }`}
                >
                  列表
                </button>
                <button
                  type="button"
                  aria-pressed={pickerLayout === "images"}
                  onClick={() => setPickerLayout("images")}
                  className={`rounded-lg px-2 py-0.5 font-medium transition ${
                    pickerLayout === "images"
                      ? "bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-sm ring-1 ring-[var(--border-strong)]"
                      : "text-[var(--text-secondary)]"
                  }`}
                >
                  卡图
                </button>
              </div>
            </div>
          </div>

          {pickerTarget === "etc" && (
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-2 text-xs text-[var(--accent-text)]">
              <div className="min-w-0">
                <div className="font-semibold">正在为牛头人挑选备牌（{etcCount}/{ETC_SIDEBOARD_SIZE}）</div>
                <div className="text-[11px] opacity-85">
                  点击卡片直接加入乐队备牌（每张限 1 张，已自动过滤备牌拥有者/奇利亚斯模块/已选卡）
                </div>
              </div>
              <button
                type="button"
                onClick={() => setPickerTarget("main")}
                className="apple-btn-secondary shrink-0 rounded-lg px-2.5 py-1 text-[11px] font-medium"
              >
                返回主牌库选卡
              </button>
            </div>
          )}

          {pickerTarget === "beatrix" && (
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-500/12 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
              <div className="min-w-0">
                <div className="font-semibold">
                  正在为指挥官碧阿崔克丝挑选随从（{beatrixCount}/{builderMeta?.maxBeatrixSideboard ?? BEATRIX_SIDEBOARD_SIZE}）
                </div>
                <div className="text-[11px] opacity-85">
                  选择 1 张 2 费随从，对局开始洗入 10 张复制，主牌库不可重复携带
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setPickerTarget("main");
                  setPage(1);
                }}
                className="apple-btn-secondary shrink-0 rounded-lg px-2.5 py-1 text-[11px] font-medium"
              >
                返回主牌库选卡
              </button>
            </div>
          )}

          {/* Filters */}
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <label className="apple-input flex min-w-[150px] flex-1 items-center gap-2 rounded-xl px-2.5 py-1.5 text-xs">
              <Search className="h-3.5 w-3.5 text-[var(--text-tertiary)]" />
              <input
                type="search"
                aria-label="搜索卡牌"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索卡牌名称、描述或英文名"
                className="min-w-0 flex-1 bg-transparent outline-none"
              />
            </label>
            <AppleSelect
              aria-label="法力费用筛选"
              value={costFilter}
              onChange={(value) => {
                setCostFilter(value);
                setPage(1);
              }}
              options={COST_OPTIONS}
              className="rounded-xl px-2 py-1.5 text-[11px]"
            />
            <AppleSelect
              aria-label="稀有度筛选"
              value={rarityFilter}
              onChange={(value) => {
                setRarityFilter(value);
                setPage(1);
              }}
              options={RARITY_OPTIONS}
              className="rounded-xl px-2 py-1.5 text-[11px]"
            />
            <AppleSelect
              aria-label="卡牌类型筛选"
              value={typeFilter}
              onChange={(value) => {
                setTypeFilter(value);
                setPage(1);
              }}
              options={TYPE_OPTIONS}
              className="rounded-xl px-2 py-1.5 text-[11px]"
            />
            <AppleSelect
              aria-label="职业范围筛选"
              value={classScope}
              onChange={(value) => {
                setClassScope(value as "all" | "class" | "neutral");
                setPage(1);
              }}
              options={[
                { value: "all", label: "全部可选（本职业+中立）" },
                { value: "class", label: "仅本职业/多职业" },
                { value: "neutral", label: "仅纯中立" },
              ]}
              className="rounded-xl px-2 py-1.5 text-[11px]"
            />
            {heroClass === "DEATHKNIGHT" && (
              <AppleSelect
                aria-label="死亡骑士符文筛选"
                value={runeFilter}
                onChange={(value) => {
                  setRuneFilter(value);
                  setPage(1);
                }}
                options={RUNE_OPTIONS}
                className="rounded-xl px-2 py-1.5 text-[11px]"
              />
            )}
          </div>

          {/* Card list */}
          <div
            onScroll={() => setHovered(null)}
            className="min-h-[180px] max-h-[520px] overflow-y-auto pr-1 lg:max-h-none lg:min-h-0 lg:flex-1"
          >
            {queryError && (
              <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
                卡牌加载失败：{queryError}
              </div>
            )}
            {queryLoading && visibleItems.length === 0 && !queryError && (
              <div className="flex items-center justify-center gap-2 py-10 text-xs text-[var(--text-secondary)]">
                <RefreshCw className="h-4 w-4 animate-spin" /> 正在加载卡牌…
              </div>
            )}
            {!queryLoading && !queryError && visibleItems.length === 0 && (
              <div className="rounded-xl border border-dashed border-[var(--border)] py-8 text-center text-xs text-[var(--text-tertiary)]">
                {pickerTarget === "etc"
                  ? "没有可加入乐队备牌的候选卡"
                  : pickerTarget === "beatrix"
                    ? "没有可放入指挥官碧阿崔克丝的 2 费随从（需与主牌库互斥）"
                    : "没有符合条件的卡牌"}
              </div>
            )}

            <PickerCardPool
              layout={pickerLayout}
              items={visibleItems}
              pickerTarget={pickerTarget}
              deckState={deckState}
              lookup={lookup}
              fabledPackages={fabledPackages}
              mainCountMap={mainCountMap}
              combinedCopyMap={combinedCopyMap}
              etcSelectedDbfIds={etcSelectedDbfIds}
              beatrixSelectedDbfIds={beatrixSelectedDbfIds}
              failedCardImages={failedCardImages}
              onActivate={handleTileActivate}
              onRemove={handleTileRemove}
              onImageError={handleCardImageError}
            />
          </div>

          {/* Pagination */}
          <div className="flex shrink-0 items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
            <span>
              第 {pageData?.page ?? page} / {totalPages} 页
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={page <= 1 || queryLoading}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="apple-btn-secondary rounded-lg px-2.5 py-1 font-medium disabled:opacity-40"
              >
                上一页
              </button>
              <button
                type="button"
                disabled={page >= totalPages || queryLoading}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                className="apple-btn-secondary rounded-lg px-2.5 py-1 font-medium disabled:opacity-40"
              >
                下一页
              </button>
            </div>
          </div>
        </div>

        {/* Right: live deck panel */}
        <div className="apple-card flex shrink-0 flex-col rounded-2xl p-4 lg:min-h-0 lg:w-[320px] xl:w-[340px]">
          <div className="flex flex-1 flex-col gap-3 overflow-y-auto pr-1 lg:min-h-0">
            {/* Name / class / format */}
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <input
                  aria-label="套牌名称"
                  value={deckName}
                  onChange={(e) => setDeckName(e.target.value)}
                  placeholder="套牌名称"
                  className="apple-input min-w-0 flex-1 rounded-xl px-3 py-1.5 text-xs"
                />
                <AppleSelect
                  aria-label="选择职业"
                  value={heroClass}
                  onChange={handleHeroClassChange}
                  options={CONSTRUCTED_CLASSES.map((cls) => ({
                    value: cls,
                    label: CLASS_META[cls]?.zh ?? cls,
                  }))}
                  className="rounded-xl px-2.5 py-1.5 text-xs"
                />
              </div>
              <div className="grid w-full grid-cols-2 gap-1 rounded-xl border border-[var(--border)] bg-[var(--bg-subtle)] p-0.5 text-[11px]">
                <button
                  type="button"
                  aria-pressed={format === 2}
                  onClick={() => handleFormatChange(2)}
                  className={`w-full rounded-lg px-2 py-1 text-center font-medium ${
                    format === 2
                      ? "bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-sm ring-1 ring-[var(--border-strong)]"
                      : "text-[var(--text-secondary)]"
                  }`}
                >
                  标准模式
                </button>
                <button
                  type="button"
                  aria-pressed={format === 1}
                  onClick={() => handleFormatChange(1)}
                  className={`w-full rounded-lg px-2 py-1 text-center font-medium ${
                    format === 1
                      ? "bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-sm ring-1 ring-[var(--border-strong)]"
                      : "text-[var(--text-secondary)]"
                  }`}
                >
                  狂野模式
                </button>
              </div>
            </div>

            {/* Progress + stats */}
            <div className="grid grid-cols-3 gap-2">
              <div
                className={`apple-subtle rounded-xl p-2.5 ${
                  validation.totalCards !== targetSize ? "ring-1 ring-amber-500/40" : ""
                }`}
              >
                <div className="text-[10px] text-[var(--text-tertiary)]">主牌张数</div>
                <div
                  className={`font-mono text-sm font-bold ${
                    validation.totalCards === targetSize
                      ? "text-emerald-700 dark:text-emerald-300"
                      : validation.totalCards > targetSize
                        ? "text-rose-600 dark:text-rose-300"
                        : "text-amber-600 dark:text-amber-300"
                  }`}
                >
                  {validation.totalCards} / {targetSize}
                </div>
              </div>
              <div className="apple-subtle rounded-xl p-2.5">
                <div className="text-[10px] text-[var(--text-tertiary)]">平均费用</div>
                <div className="font-mono text-sm font-bold text-[var(--text-primary)]">
                  {validation.averageCost.toFixed(2)}
                </div>
              </div>
              <div
                className="apple-subtle rounded-xl p-2.5"
                title="估算口径：普通 40 / 稀有 100 / 史诗 400 / 传说 1600；免费（FREE）与核心系列（CORE）按 0 估算"
              >
                <div className="text-[10px] text-[var(--text-tertiary)]">估算尘耗</div>
                <div className="font-mono text-sm font-bold text-[var(--text-primary)]">
                  {validation.dust.toLocaleString()}
                </div>
              </div>
            </div>

            {(heroClass === "DEATHKNIGHT" || validation.runeTotal > 0) && (
              <div
                className={`flex flex-wrap items-center gap-2 rounded-xl border px-2.5 py-2 text-[11px] ${
                  validation.runeTotal > 3
                    ? "border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-300"
                    : "border-[var(--border)] bg-[var(--bg-subtle)] text-[var(--text-secondary)]"
                }`}
              >
                <span className="font-semibold">死亡骑士符文占用</span>
                <span className="rounded-md border border-rose-500/25 bg-rose-500/10 px-1.5 py-0.5 font-mono font-bold">
                  血 {validation.runes.blood}
                </span>
                <span className="rounded-md border border-sky-500/25 bg-sky-500/10 px-1.5 py-0.5 font-mono font-bold">
                  冰 {validation.runes.frost}
                </span>
                <span className="rounded-md border border-emerald-600/25 bg-emerald-600/10 px-1.5 py-0.5 font-mono font-bold">
                  邪 {validation.runes.unholy}
                </span>
                <span className="font-mono">
                  合计 {validation.runeTotal} / 3（取全牌组各维度最大值）
                </span>
              </div>
            )}

            {/* Mana curve */}
            <div className="apple-subtle rounded-xl p-2.5">
              <div className="mb-1.5 text-[10px] font-medium text-[var(--text-secondary)]">法力曲线</div>
              <div className="grid h-16 grid-cols-8 items-end gap-1.5">
                {validation.manaCurve.map((count, cost) => (
                  <div key={cost} className="flex h-full flex-col items-center justify-end gap-1">
                    <span className="text-[9px] text-[var(--text-secondary)]">{count || ""}</span>
                    <div className="flex w-full flex-1 items-end">
                      <div
                        className="w-full rounded-t-md bg-[var(--accent)] opacity-85"
                        style={{ height: `${Math.max((count / maxCurve) * 100, count > 0 ? 10 : 3)}%` }}
                      />
                    </div>
                    <span className="text-[10px] font-semibold text-[var(--text-primary)]">
                      {cost === 7 ? "7+" : cost}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            {/* Validation checklist */}
            {validation.errors.length > 0 && (
              <div className="space-y-1.5 rounded-xl border border-amber-500/35 bg-amber-500/10 p-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setIssuesExpanded((v) => !v)}
                    className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300"
                  >
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    待修正项（{validation.errors.length}）
                    {issuesExpanded ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                  </button>
                  {canCleanupIllegal && (
                    <button
                      type="button"
                      onClick={handleRemoveIllegal}
                      className="apple-btn-secondary rounded-lg px-2 py-0.5 text-[10px] font-medium text-rose-600 dark:text-rose-300"
                    >
                      一键移除不合法卡
                    </button>
                  )}
                </div>
                {issuesExpanded && (
                  <ul className="max-h-32 list-disc space-y-0.5 overflow-y-auto pl-4 text-[11px] leading-relaxed text-amber-800 dark:text-amber-200">
                    {validation.errors.map((issue, index) => (
                      <li key={`${issue.code}-${issue.dbfId ?? "x"}-${issue.ownerDbfId ?? "x"}-${index}`} className="break-words">
                        {issue.message}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {/* Main list */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-semibold text-[var(--text-primary)]">
                  主牌库（{mainRows.length} 种）
                </h4>
                <span className="text-[10px] text-[var(--text-tertiary)]">单击条目 -1</span>
              </div>
              {mainRows.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--border)] py-4 text-center text-[11px] text-[var(--text-tertiary)]">
                  还没有卡牌，请在左侧选卡
                </div>
              ) : (
                <div
                  onScroll={() => setHovered(null)}
                  onMouseLeave={() => setHovered(null)}
                  className="space-y-1"
                >
                  {mainRows.map((row) => {
                    const info = row.info;
                    const issues = mainRowIssues.get(row.dbfId) ?? [];
                    const illegal = issues.length > 0;
                    const companionPkg = fabledCompanionOwnerMap.get(row.dbfId);
                    const isCompanion = Boolean(companionPkg);
                    const isFabledMain = fabledMainMap.has(row.dbfId);
                    const addReason = info
                      ? getMainAddBlockReason(deckState, info, lookup, fabledPackages)
                      : "缺少卡牌元数据";
                    const rowQuota = combinedCopyMap.get(
                      canonicalKeyForDbf(row.dbfId, lookup)
                    );
                    const rowCombined = rowQuota?.total ?? row.count;
                    const rowLimit =
                      rowQuota?.legendary ||
                      (info?.rarity ?? "").toUpperCase() === "LEGENDARY"
                        ? 1
                        : 2;
                    const lockTitle = isCompanion
                      ? `奇闻配套牌：随「${companionPkg?.mainName ?? "奇闻主卡"}」自动加入 / 移除`
                      : illegal
                        ? issues.join("；")
                        : "单击条目 -1";
                    return (
                      <div
                        key={row.dbfId}
                        onMouseEnter={(e) => showHover(previewFromInfo(row.dbfId, info), e.currentTarget)}
                        onMouseLeave={() => setHovered(null)}
                        onClick={() => {
                          if (isCompanion) return;
                          setHovered(null);
                          setCards((prev) =>
                            removeCardFromMain(prev, row.dbfId, fabledPackages)
                          );
                        }}
                        title={lockTitle}
                        className={`flex items-center justify-between gap-2 rounded-xl border px-2 py-1.5 transition-colors ${
                          illegal
                            ? "border-rose-500/35 bg-rose-500/10"
                            : isCompanion
                              ? "border-purple-500/30 bg-purple-500/8"
                              : "cursor-pointer border-[var(--border)] bg-[var(--bg-elevated)] hover:border-[var(--accent-border)]"
                        }`}
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[var(--accent)] text-[11px] font-bold text-white">
                            {info?.cost ?? 0}
                          </span>
                          <span
                            className="h-2 w-2 shrink-0 rounded-full"
                            style={{ backgroundColor: rarityAccent(info?.rarity ?? "COMMON") }}
                          />
                          <span className="truncate text-xs font-medium text-[var(--text-primary)]">
                            {info?.name ?? `卡牌 #${row.dbfId}`}
                          </span>
                          {(isCompanion || isFabledMain) && (
                            <span className="shrink-0 rounded-md border border-purple-500/30 bg-purple-500/12 px-1 py-0.5 text-[9px] font-semibold text-purple-700 dark:text-purple-300">
                              {isCompanion ? "奇闻" : "奇闻主卡"}
                            </span>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <span className="rounded-md border border-[var(--border)] bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10px] font-bold text-[var(--text-primary)]">
                            ×{row.count}
                          </span>
                          {rowCombined !== row.count && (
                            <span
                              title="主牌与乐队备牌按重印归并统计"
                              className="rounded-md border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-700 dark:text-amber-300"
                            >
                              合计 {rowCombined}/{rowLimit}
                            </span>
                          )}
                          <button
                            type="button"
                            title={
                              isCompanion
                                ? "奇闻配套牌随奇闻主卡自动加入，不可加至 2 张"
                                : addReason ?? "加 1 张"
                            }
                            disabled={Boolean(addReason)}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleMainAddByDbf(row.dbfId);
                            }}
                            className="rounded-md border border-[var(--border)] bg-[var(--bg-subtle)] p-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <Plus className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            title={isCompanion ? "奇闻配套牌随奇闻主卡自动移除" : "减 1 张"}
                            disabled={isCompanion}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (isCompanion) return;
                              setHovered(null);
                              setCards((prev) =>
                                removeCardFromMain(prev, row.dbfId, fabledPackages)
                              );
                            }}
                            className="rounded-md border border-[var(--border)] bg-[var(--bg-subtle)] p-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <Minus className="h-3 w-3" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* ETC band sideboard */}
            {etcOwnerDbfId != null && (
              <div className="space-y-1.5 rounded-xl border border-purple-500/25 bg-purple-500/8 p-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-purple-700 dark:text-purple-300">
                    乐队备牌（{etcCount}/{ETC_SIDEBOARD_SIZE}）
                    <span className="text-[10px] font-normal opacity-80">需 3 张互不相同的合法卡</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setPickerTarget(pickerTarget === "etc" ? "main" : "etc")}
                    className={
                      pickerTarget === "etc"
                        ? "apple-btn-primary rounded-lg px-2.5 py-1 text-[11px] font-semibold"
                        : "apple-btn-secondary rounded-lg px-2.5 py-1 text-[11px] font-medium"
                    }
                  >
                    {pickerTarget === "etc" ? "返回主牌库选卡" : "挑选备牌"}
                  </button>
                </div>
                {etcRows.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-purple-500/30 py-3 text-center text-[11px] text-[var(--text-tertiary)]">
                    尚未选择乐队备牌（点击“挑选备牌”并从左侧选卡）
                  </div>
                ) : (
                  <div className="space-y-1">
                    {etcRows.map((entry) => {
                      const info = lookup.get(entry.dbfId);
                      const issues = etcRowIssues.get(entry.dbfId) ?? [];
                      return (
                        <div
                          key={`etc-${entry.dbfId}`}
                          onMouseEnter={(e) => showHover(previewFromInfo(entry.dbfId, info), e.currentTarget)}
                          onMouseLeave={() => setHovered(null)}
                          title={issues.join("；")}
                          className={`flex items-center justify-between gap-2 rounded-lg border px-2 py-1 text-[11px] ${
                            issues.length > 0
                              ? "border-rose-500/35 bg-rose-500/10"
                              : "border-purple-500/20 bg-[var(--bg-elevated)]"
                          }`}
                        >
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-purple-500/20 text-[10px] font-bold text-purple-700 dark:text-purple-200">
                              {info?.cost ?? 0}
                            </span>
                            <span className="truncate text-[var(--text-primary)]">
                              {info?.name ?? `卡牌 #${entry.dbfId}`}
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={() => handleEtcRemove(entry.dbfId)}
                            title="移除该备牌"
                            className="rounded-md p-1 text-[var(--text-tertiary)] hover:text-rose-500"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* Commander Beatrix sideboard */}
            {beatrixOwnerDbfId != null && (
              <div className="space-y-1.5 rounded-xl border border-amber-500/30 bg-amber-500/8 p-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-800 dark:text-amber-300">
                      指挥官碧阿崔克丝 ({beatrixCount}/{builderMeta?.maxBeatrixSideboard ?? BEATRIX_SIDEBOARD_SIZE})
                    </div>
                    <div className="text-[10px] text-amber-700/80 dark:text-amber-200/75">
                      选择 1 张 2 费随从，对局开始洗入 10 张复制，主牌库不可重复携带
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setPickerTarget(pickerTarget === "beatrix" ? "main" : "beatrix");
                      setPage(1);
                    }}
                    className={
                      pickerTarget === "beatrix"
                        ? "apple-btn-primary shrink-0 rounded-lg px-2.5 py-1 text-[11px] font-semibold"
                        : "apple-btn-secondary shrink-0 rounded-lg px-2.5 py-1 text-[11px] font-medium"
                    }
                  >
                    {pickerTarget === "beatrix" ? "返回主牌库选卡" : "挑选随从"}
                  </button>
                </div>
                {beatrixRows.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-amber-500/30 py-3 text-center text-[11px] text-[var(--text-tertiary)]">
                    尚未选择 2 费随从（点击“挑选随从”并从左侧选卡）
                  </div>
                ) : (
                  <div className="space-y-1">
                    {beatrixRows.map((entry) => {
                      const info = lookup.get(entry.dbfId);
                      const issues = beatrixRowIssues.get(entry.dbfId) ?? [];
                      return (
                        <div
                          key={`beatrix-${entry.dbfId}`}
                          onMouseEnter={(e) => showHover(previewFromInfo(entry.dbfId, info), e.currentTarget)}
                          onMouseLeave={() => setHovered(null)}
                          title={issues.join("；")}
                          className={`flex items-center justify-between gap-2 rounded-lg border px-2 py-1 text-[11px] ${
                            issues.length > 0
                              ? "border-rose-500/35 bg-rose-500/10"
                              : "border-amber-500/25 bg-[var(--bg-elevated)]"
                          }`}
                        >
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-amber-500/20 text-[10px] font-bold text-amber-800 dark:text-amber-200">
                              {info?.cost ?? 0}
                            </span>
                            <span className="truncate text-[var(--text-primary)]">
                              {info?.name ?? `卡牌 #${entry.dbfId}`}
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={() => handleBeatrixRemove(entry.dbfId)}
                            title="移除该内置随从"
                            className="rounded-md p-1 text-[var(--text-tertiary)] hover:text-rose-500"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* Zilliax modules */}
            {zilliaxOwnerDbfId != null && (
              <div className="space-y-1.5 rounded-xl border border-amber-500/30 bg-amber-500/8 p-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-700 dark:text-amber-300">
                    奇利亚斯模块（{zilliaxSelectedIds.size}/{builderMeta?.maxZilliaxModules ?? ZILLIAX_MODULE_COUNT}）
                    <span className="text-[10px] font-normal opacity-80">选择 2 个不同真实模块</span>
                  </div>
                </div>
                {zilliaxModuleList.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-amber-500/30 py-3 text-center text-[11px] text-[var(--text-tertiary)]">
                    当前卡牌库未找到奇利亚斯模块，请先同步全量卡牌数据库
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-1.5">
                    {zilliaxModuleList.map((module) => {
                      const selected = zilliaxSelectedIds.has(module.dbfId);
                      const maxModules = builderMeta?.maxZilliaxModules ?? ZILLIAX_MODULE_COUNT;
                      const full = zilliaxSelectedIds.size >= maxModules && !selected;
                      const issues = zilliaxRowIssues.get(module.dbfId) ?? [];
                      return (
                        <button
                          type="button"
                          key={module.dbfId}
                          disabled={full}
                          aria-pressed={selected}
                          title={
                            full
                              ? "已选择 2 个模块，请先取消一个"
                              : issues.length > 0
                                ? issues.join("；")
                                : selected
                                  ? "点击取消该模块"
                                  : "点击选择该模块"
                          }
                          onClick={() => handleToggleModule(module.dbfId)}
                          onMouseEnter={(e) =>
                            showHover(
                              {
                                cardId: module.cardId || `DBF_${module.dbfId}`,
                                name: module.name,
                                cost: module.cost,
                                rarity: "LEGENDARY",
                                cardClass: "NEUTRAL",
                                text: module.text,
                                attack: module.attack,
                                health: module.health,
                              },
                              e.currentTarget
                            )
                          }
                          onMouseLeave={() => setHovered(null)}
                          className={`flex flex-col gap-1 rounded-lg border p-2 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                            selected
                              ? "border-[var(--accent)] bg-[var(--accent-soft)] ring-1 ring-[var(--accent-border)]"
                              : issues.length > 0
                                ? "border-rose-500/35 bg-rose-500/10"
                                : "border-[var(--border)] bg-[var(--bg-elevated)] hover:border-[var(--accent-border)]"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="flex min-w-0 items-center gap-1.5 text-[11px] font-semibold text-[var(--text-primary)]">
                              <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded bg-[var(--accent)] text-[9px] font-bold text-white">
                                {module.cost}
                              </span>
                              <span className="truncate">{module.name}</span>
                            </span>
                            <span className="flex items-center gap-1 text-[10px] font-mono text-[var(--text-secondary)]">
                              {module.attack != null && module.health != null
                                ? `${module.attack}/${module.health}`
                                : ""}
                              {selected && <Check className="h-3 w-3 text-[var(--accent)]" />}
                            </span>
                          </div>
                          <div className="line-clamp-2 text-[10px] leading-snug text-[var(--text-secondary)]">
                            {module.text || "—"}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {validation.orphanOwners.length > 0 && (
              <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-2.5 py-2 text-[11px] text-rose-700 dark:text-rose-300">
                检测到孤儿备牌，请移除不合法卡或重新选择备牌拥有者。
              </div>
            )}
          </div>

          {/* Bottom action bar */}
          <div className="mt-3 shrink-0 border-t border-[var(--border)] pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleSave()}
                disabled={!validation.valid || saving}
                title={!validation.valid ? "请先修正所有不合法条目后再保存" : "保存为新卡组"}
                className="apple-btn-primary inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Save className="h-3.5 w-3.5" /> 保存为新卡组
              </button>
              <button
                type="button"
                onClick={() => void handleCopyCode()}
                disabled={!validation.valid || buildingCode}
                title={!validation.valid ? "套牌不合法，无法生成卡组代码" : "生成官方卡组代码并复制"}
                className="apple-btn-secondary inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-40"
              >
                {copiedCode ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-500" /> 已复制代码
                  </>
                ) : buildingCode ? (
                  <>
                    <RefreshCw className="h-3.5 w-3.5 animate-spin" /> 生成中…
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" /> 复制卡组代码
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      </div>

      <CardPreviewPopover hovered={hovered} onDismiss={() => setHovered(null)} />
    </div>
  );
};
