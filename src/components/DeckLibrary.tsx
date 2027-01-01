import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeftRight,
  BarChart3,
  Check,
  CheckCircle2,
  ClipboardPaste,
  Copy,
  Hammer,
  Plus,
  Search,
  Sparkles,
  Star,
  Trash2,
  X,
} from "lucide-react";
import { api } from "../lib/tauri";
import { formatDeckRecord } from "../lib/deckRecord";
import { AppleSelect } from "./AppleSelect";
import { DeckCompareView, type CompareOpenRequest } from "./DeckCompareView";
import { DeckBuilderView } from "./DeckBuilderView";
import { CardPreviewPopover, computeCardHoverPosition } from "./CardPreviewPopover";
import {
  CLASS_META,
  cardTileUrl,
  rarityAccent,
  type AppSettings,
  type Deck,
  type DeckStatSummary,
  type DecodedDeckPreview,
  type MetaCompareRequest,
  type ResolvedDeckCard,
  type ResolvedDeckDetail,
} from "../types/tracker";

interface Props {
  decks: Deck[];
  initialDeckId?: string | null;
  onInitialDeckConsumed?: () => void;
  settings: AppSettings | null;
  deckStats: DeckStatSummary[];
  onSettingsChanged: (s: AppSettings) => void;
  onAnalyze: (deck: Deck) => void;
  activeDeckId?: string | null;
  inGame?: boolean;
  clipboardPreview?: DecodedDeckPreview | null;
  onDismissClipboard: () => void;
  onDecksChanged: () => void;
  compareRequest?: MetaCompareRequest | null;
  onCompareRequestConsumed?: () => void;
}

export const DeckLibrary: React.FC<Props> = ({
  decks,
  initialDeckId,
  onInitialDeckConsumed,
  settings,
  deckStats,
  onSettingsChanged,
  onAnalyze,
  activeDeckId,
  inGame = false,
  clipboardPreview,
  onDismissClipboard,
  onDecksChanged,
  compareRequest,
  onCompareRequestConsumed,
}) => {
  const [selected, setSelectedId] = useState<string | null>(initialDeckId ?? null);
  const [viewMode, setViewMode] = useState<"library" | "compare" | "builder">("library");
  const [compareOpen, setCompareOpen] = useState<CompareOpenRequest | null>(null);
  const lastCompareNonceRef = useRef<number | null>(null);
  const [search, setSearch] = useState("");
  const [format, setFormat] = useState("ALL");
  const [onlyStars, setOnlyStars] = useState(false);
  const [sorting, setSorting] = useState("recent");
  const [busyDeck, setBusyDeck] = useState(false);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const importInputRef = useRef<HTMLTextAreaElement | null>(null);
  const previewSeqRef = useRef(0);

  useEffect(() => {
    if (!initialDeckId) return;
    setFormat("ALL");
    setOnlyStars(false);
    setSearch("");
    setSelectedId(initialDeckId);
    onInitialDeckConsumed?.();
  }, [initialDeckId, onInitialDeckConsumed]);

  const favorites = useMemo(() => new Set(settings?.favoriteDeckIds), [settings?.favoriteDeckIds]);
  const statsById = useMemo(() => new Map(deckStats.map((s) => [s.deckId, s])), [deckStats]);
  const visibleDecks = useMemo(() => {
    const words = search.trim().toLowerCase().split(/\s+/);
    const games = (id: string) => {
      const s = statsById.get(id);
      return s ? s.wins + s.losses + s.ties : 0;
    };
    return decks.filter((d) => {
      if (onlyStars && !favorites.has(d.id)) return false;
      if (format !== "ALL" && d.format !== Number(format)) return false;
      const text = [d.name, d.heroClass, CLASS_META[d.heroClass]?.zh, d.deckCode].join(" ").toLowerCase();
      return words.every((word) => text.includes(word));
    }).sort((a, b) => {
      const starred = Number(favorites.has(b.id)) - Number(favorites.has(a.id));
      if (starred && sorting === "recent") return starred;
      if (sorting === "name") return a.name.localeCompare(b.name, "zh-CN");
      if (sorting === "games") return games(b.id) - games(a.id);
      return b.updatedAt - a.updatedAt;
    });
  }, [decks, favorites, format, onlyStars, search, sorting, statsById]);
  const selectedDeck = visibleDecks.find((d) => d.id === selected) ?? visibleDecks[0] ?? null;
  const selectedId = selectedDeck?.id ?? null;
  const resetFilters = () => { setFormat("ALL"); setOnlyStars(false); setSearch(""); };
  const toggleStar = async (id: string) => {
    const next = new Set(favorites);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setBusyDeck(true);
    setError(null);
    try {
      onSettingsChanged(await api.patchSettings({ favoriteDeckIds: [...next] }));
    } catch {
      setError("收藏保存失败，请重试");
    } finally {
      setBusyDeck(false);
    }
  };
  const [selectedDetail, setSelectedDetail] = useState<ResolvedDeckDetail | null>(null);
  const resolvedCards = useMemo(
    () => selectedDetail?.resolvedCards ?? [],
    [selectedDetail]
  );
  const sideboards = useMemo(
    () => selectedDetail?.sideboards ?? [],
    [selectedDetail]
  );
  const sideboardTotal = sideboards.reduce(
    (sum, group) => sum + group.cards.reduce((s, c) => s + c.count, 0),
    0
  );
  const [rawCode, setRawCode] = useState("");
  const [customName, setCustomName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const [preview, setPreview] = useState<DecodedDeckPreview | null>(null);
  // Modal-only error state, completely isolated from the library page `error` banner.
  const [importError, setImportError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [hoveredCard, setHoveredCard] = useState<{
    card: ResolvedDeckCard;
    left: number;
    top: number;
  } | null>(null);
  const [copiedDeckId, setCopiedDeckId] = useState<string | null>(null);
  const cardsReqSeqRef = useRef(0);

  useEffect(() => {
    setHoveredCard(null);
  }, [selectedId, decks]);

  const handleCardMouseEnter = (
    card: ResolvedDeckCard,
    e: React.MouseEvent<HTMLDivElement>
  ) => {
    const pos = computeCardHoverPosition(e.currentTarget.getBoundingClientRect());
    setHoveredCard({ card, ...pos });
  };

  useEffect(() => {
    setDeleteId(null);
  }, [search, format, onlyStars, sorting, inGame]);

  useEffect(() => {
    const seq = ++cardsReqSeqRef.current;
    setSelectedDetail(null);
    if (!selectedId) return;
    api
      .resolveDeckDetail({ deckId: selectedId })
      .then((detail) => {
        if (seq !== cardsReqSeqRef.current) return;
        setSelectedDetail(detail);
      })
      .catch(() => {
        if (seq !== cardsReqSeqRef.current) return;
        setSelectedDetail(null);
      });
  }, [selectedId, decks]);

  useEffect(() => {
    if (!compareRequest) return;
    if (lastCompareNonceRef.current === compareRequest.nonce) return;
    lastCompareNonceRef.current = compareRequest.nonce;
    setCompareOpen({
      nonce: compareRequest.nonce,
      aDeckId: null,
      bSource: {
        name: compareRequest.name,
        deckCode: compareRequest.deckCode,
        heroClass: compareRequest.heroClass,
        format: compareRequest.format,
      },
    });
    setViewMode("compare");
    onCompareRequestConsumed?.();
  }, [compareRequest, onCompareRequestConsumed]);

  const closeImportModal = () => {
    previewSeqRef.current += 1;
    setImportOpen(false);
    setRawCode("");
    setCustomName("");
    setNameTouched(false);
    setPreview(null);
    setImportError(null);
  };

  // Reset + autofocus the import dialog whenever it opens.
  useEffect(() => {
    if (!importOpen) return;
    setRawCode("");
    setCustomName("");
    setNameTouched(false);
    setPreview(null);
    setImportError(null);
    const timer = window.setTimeout(() => importInputRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [importOpen]);

  // Closing the modal immediately clears the form, drops in-flight decode results
  // (via previewSeqRef) and never leaks modal errors into the library page.
  useEffect(() => {
    if (importOpen) return;
    previewSeqRef.current += 1;
    setRawCode("");
    setCustomName("");
    setNameTouched(false);
    setPreview(null);
    setImportError(null);
  }, [importOpen]);

  useEffect(() => {
    if (!importOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeImportModal();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [importOpen]);

  const manaCurve = useMemo(() => {
    const buckets = [0, 0, 0, 0, 0, 0, 0, 0]; // 0,1,2,3,4,5,6,7+
    for (const c of resolvedCards) {
      const idx = Math.min(Math.max(c.cost, 0), 7);
      buckets[idx] += c.count;
    }
    const max = Math.max(...buckets, 1);
    return buckets.map((count, cost) => ({
      label: cost === 7 ? "7+" : `${cost}`,
      count,
      heightPct: Math.round((count / max) * 100),
    }));
  }, [resolvedCards]);

  const handlePreviewCode = async (text: string) => {
    const seq = ++previewSeqRef.current;
    setRawCode(text);
    // Clear any previous preview/error synchronously so replacing the code can never
    // keep importing (or showing an error from) the old deck while decode is pending.
    setPreview(null);
    setImportError(null);
    if (!text.trim()) {
      if (!nameTouched) setCustomName("");
      return;
    }
    try {
      const p = await api.decodeDeckPreview(text);
      if (seq !== previewSeqRef.current) return;
      setPreview(p);
      if (!nameTouched) {
        setCustomName(p.suggestedName);
      }
    } catch (e) {
      if (seq !== previewSeqRef.current) return;
      setPreview(null);
      setImportError(String(e));
    }
  };

  const handleImport = async (codeText?: string, nameOverride?: string) => {
    const src = codeText ?? rawCode;
    if (!src.trim()) return;
    setImporting(true);
    if (importOpen) setImportError(null);
    else setError(null);
    try {
      const created = await api.importDeck(src, nameOverride ?? customName);
      closeImportModal();
      setError(null);
      resetFilters();
      setSelectedId(created.id);
      onDecksChanged();
    } catch (e) {
      if (importOpen) setImportError(String(e));
      else setError(String(e));
    } finally {
      setImporting(false);
    }
  };

  const handleDelete = async (id: string) => {
    setError(null);
    try {
      setBusyDeck(true);
      await api.deleteDeck(id);
      setDeleteId(null);
      onDecksChanged();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusyDeck(false);
    }
  };

  if (viewMode === "builder") {
    return (
      <div className="space-y-5 lg:space-y-0 lg:flex lg:flex-col lg:gap-4 lg:flex-1 lg:min-h-0">
        <DeckBuilderView
          onBack={() => setViewMode("library")}
          onDecksChanged={onDecksChanged}
          onSaved={(saved) => {
            resetFilters();
            setSelectedId(saved.id);
            setViewMode("library");
          }}
        />
      </div>
    );
  }

  if (viewMode === "compare") {
    return (
      <div className="space-y-5 lg:space-y-0 lg:flex lg:flex-col lg:gap-4 lg:flex-1 lg:min-h-0">
        <DeckCompareView
          decks={decks}
          activeDeckId={activeDeckId}
          request={compareOpen}
          onBack={() => setViewMode("library")}
        />
      </div>
    );
  }

  return (
    <div className="space-y-4 lg:space-y-0 lg:flex lg:flex-col lg:gap-3 lg:flex-1 lg:min-h-0">
      {/* Unified page header (matches CardBrowser / MetaBrowser) */}
      <div className="flex shrink-0 flex-wrap items-end justify-between gap-3 border-b border-[var(--border)] pb-3">
        <div className="min-w-0">
          <h1 className="text-lg font-bold tracking-tight text-[var(--text-primary)]">卡组库</h1>
          <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
            管理、导入、对比与构筑你的套牌
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 text-xs text-[var(--text-secondary)]">
          <button
            type="button"
            onClick={() => setImportOpen(true)}
            className="apple-btn-primary inline-flex h-8 items-center gap-1.5 rounded-xl px-3 text-xs font-semibold"
          >
            <Plus className="h-3.5 w-3.5" /> 导入代码
          </button>
          <button
            type="button"
            onClick={() => setViewMode("builder")}
            className="apple-btn-secondary inline-flex h-8 items-center gap-1.5 rounded-xl px-3 text-xs font-medium"
          >
            <Hammer className="h-3.5 w-3.5" /> 构筑新套牌
          </button>
          <button
            type="button"
            onClick={() => {
              setCompareOpen({
                nonce: Date.now(),
                aDeckId: selectedDeck?.id ?? selectedId ?? null,
                bSource: null,
              });
              setViewMode("compare");
            }}
            className="apple-btn-secondary inline-flex h-8 items-center gap-1.5 rounded-xl px-3 text-xs font-medium"
          >
            <ArrowLeftRight className="h-3.5 w-3.5" /> 卡组对比
          </button>
        </div>
      </div>

      {error && (
        <div className="shrink-0 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
          {error}
        </div>
      )}

      {/* Clipboard auto-detected banner */}
      {clipboardPreview && (
        <div className="flex shrink-0 items-center justify-between gap-4 rounded-2xl border border-[var(--accent-border)] bg-[var(--accent-soft)] px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-3">
            <ClipboardPaste className="h-5 w-5 shrink-0 text-[var(--accent)]" />
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold text-[var(--text-primary)]">
                检测到剪贴板卡组代码：{clipboardPreview.suggestedName}
              </div>
              <div className="text-xs text-[var(--text-secondary)]">
                {CLASS_META[clipboardPreview.heroClass]?.zh ?? clipboardPreview.heroClass} ·{" "}
                {clipboardPreview.format === 2 ? "标准" : "狂野"} · 共{" "}
                {clipboardPreview.totalCards} 张牌
              </div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              onClick={async () => {
                await handleImport(clipboardPreview.deckCode, clipboardPreview.suggestedName);
                onDismissClipboard();
              }}
              className="apple-btn-secondary inline-flex h-7 items-center rounded-lg px-2.5 text-[11px] font-medium"
            >
              一键导入
            </button>
            <button
              onClick={onDismissClipboard}
              className="apple-btn-secondary inline-flex h-7 items-center rounded-lg px-2.5 text-[11px]"
            >
              忽略
            </button>
          </div>
        </div>
      )}

      {/* Main Split: Deck List + Selected Deck Detail */}
      <div className="flex flex-col gap-4 lg:flex-1 lg:min-h-0 lg:flex-row">
        {/* Left: Deck List */}
        <div className="flex min-w-0 flex-1 flex-col gap-2 lg:min-h-0">
          {decks.length > 0 && (
            <div className="shrink-0 space-y-1.5">
              <label className="apple-input flex h-8 items-center gap-2 rounded-xl px-3 text-xs">
                <Search className="h-3.5 w-3.5 text-[var(--text-tertiary)]" />
                <input type="search" aria-label="搜索卡组" value={search} onChange={(e) => setSearch(e.target.value)}
                  placeholder="名称、职业或卡组代码" className="min-w-0 flex-1 bg-transparent outline-none" />
              </label>
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <AppleSelect
                  aria-label="卡组模式"
                  value={format}
                  onChange={setFormat}
                  options={[
                    { value: "ALL", label: "全部模式" },
                    { value: "2", label: "标准" },
                    { value: "1", label: "狂野" },
                  ]}
                  className="h-7 rounded-lg px-2.5 text-[11px]"
                />
                <AppleSelect
                  aria-label="卡组排序"
                  value={sorting}
                  onChange={setSorting}
                  options={[
                    { value: "recent", label: "收藏优先 · 最近更新" },
                    { value: "games", label: "对局最多" },
                    { value: "name", label: "名称排序" },
                  ]}
                  className="h-7 rounded-lg px-2.5 text-[11px]"
                />
                <button
                  type="button"
                  aria-pressed={onlyStars}
                  onClick={() => setOnlyStars(!onlyStars)}
                  className={`apple-btn-secondary inline-flex h-7 items-center gap-1 rounded-lg px-2.5 text-[11px] font-medium ${
                    onlyStars ? "text-[var(--accent-text)] ring-1 ring-[var(--accent-border)]" : ""
                  }`}
                >
                  <Star className={`h-3 w-3 ${onlyStars ? "fill-amber-400 text-amber-500" : ""}`} /> 只看收藏
                </button>
              </div>
            </div>
          )}
          {decks.length === 0 ? (
            <div className="apple-card flex flex-1 flex-col items-center justify-center gap-3 rounded-2xl border-dashed p-6 text-center">
              <div className="text-xs text-[var(--text-tertiary)]">
                还没有保存的卡组，导入卡组代码或直接构筑新套牌开始吧
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={() => setImportOpen(true)}
                  className="apple-btn-secondary inline-flex h-8 items-center gap-1.5 rounded-xl px-3 text-xs font-medium"
                >
                  <Plus className="h-3.5 w-3.5" /> 导入代码
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode("builder")}
                  className="apple-btn-secondary inline-flex h-8 items-center gap-1.5 rounded-xl px-3 text-xs font-medium"
                >
                  <Hammer className="h-3.5 w-3.5" /> 构筑新套牌
                </button>
              </div>
            </div>
          ) : !visibleDecks.length ? (
            <div className="apple-card rounded-xl p-5 text-center text-xs text-[var(--text-secondary)]">
              暂无匹配卡组
              <button className="ml-2 text-[var(--accent-text)]" onClick={resetFilters}>清空筛选</button>
            </div>
          ) : (
            <div className="lg:flex-1 lg:min-h-0 lg:overflow-y-auto lg:pr-1">
              <div className="grid grid-cols-[repeat(auto-fill,minmax(250px,1fr))] gap-2.5 content-start">
                {visibleDecks.map((d) => {
                const summary = statsById.get(d.id);
                const deckRecord = formatDeckRecord(summary);
                const starred = favorites.has(d.id);
                const cls = CLASS_META[d.heroClass] ?? CLASS_META.NEUTRAL;
                const isSelected = d.id === selectedId;
                const isActive = d.id === activeDeckId;
                return (
                  <div
                    key={d.id}
                    onClick={() => { setSelectedId(d.id); setDeleteId(null); }}
                    className={`group cursor-pointer rounded-2xl border p-3 transition-all ${
                      isSelected
                        ? "border-[var(--accent)] bg-[var(--bg-elevated)] shadow-[var(--shadow-hover)] ring-1 ring-[var(--accent-border)]"
                        : "apple-card apple-card-hover"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span
                          className="h-8 w-1.5 rounded-full shrink-0"
                          style={{ backgroundColor: cls.color }}
                        />
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-sm font-semibold text-[var(--text-primary)]">
                              {d.name}
                            </span>
                            {isActive && (
                              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300 border border-emerald-500/30 shrink-0">
                                <CheckCircle2 className="h-3 w-3" /> 当前追踪
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 flex items-center gap-2 text-[11px] text-[var(--text-secondary)]">
                            <span>{cls.zh}</span>
                            <span>·</span>
                            <span>{d.format === 2 ? "标准模式" : "狂野模式"}</span>
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button type="button" aria-pressed={starred} disabled={busyDeck || !settings}
                          title={starred ? "取消收藏卡组" : "收藏卡组"}
                          onClick={(e) => { e.stopPropagation(); void toggleStar(d.id); }}
                          className="rounded-lg p-1.5 text-[var(--text-tertiary)] hover:text-amber-500">
                          <Star className={`h-3.5 w-3.5 ${starred ? "fill-amber-400 text-amber-500" : ""}`} />
                        </button>
                        <button
                          disabled={busyDeck || (inGame && isActive)}
                          onClick={(e) => {
                            e.stopPropagation();
                            setDeleteId(deleteId === d.id ? null : d.id);
                          }}
                          className="rounded-lg p-1.5 text-[var(--text-tertiary)] hover:bg-rose-500/12 hover:text-rose-500 disabled:opacity-35 disabled:cursor-not-allowed transition"
                          title={inGame && isActive ? "对局中不可删除正在追踪的卡组" : "删除卡组"}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                    <div className="mt-2 flex items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
                      {deckRecord ? (
                        <div
                          title={deckRecord.libraryTitle}
                          className="flex min-w-0 items-center gap-1.5 whitespace-nowrap text-[11px] font-mono leading-none tabular-nums"
                        >
                          <span className="inline-flex h-5 items-center rounded-full border border-[var(--border)] bg-[var(--bg-subtle)] px-2 font-semibold leading-none">
                            <span className="text-emerald-700 dark:text-emerald-300">
                              {deckRecord.wins}
                            </span>
                            <span className="text-[var(--text-tertiary)]">-</span>
                            <span className="text-rose-700 dark:text-rose-300">
                              {deckRecord.losses}
                            </span>
                            {deckRecord.ties > 0 && (
                              <>
                                <span className="text-[var(--text-tertiary)]">-</span>
                                <span className="text-[var(--text-secondary)]">
                                  {deckRecord.ties}
                                </span>
                              </>
                            )}
                          </span>
                          <span
                            className={`inline-flex h-5 items-center rounded-full border px-2 font-semibold leading-none ${
                              deckRecord.isWinning
                                ? "border-emerald-500/25 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                                : "border-rose-500/25 bg-rose-500/12 text-rose-700 dark:text-rose-300"
                            }`}
                          >
                            {deckRecord.winRateText}
                          </span>
                        </div>
                      ) : (
                        <span className="text-[var(--text-tertiary)]">暂无战绩</span>
                      )}
                      <button
                        type="button"
                        className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[var(--accent-text)] hover:underline"
                        onClick={(e) => { e.stopPropagation(); onAnalyze(d); }}
                      >
                        <BarChart3 className="h-3 w-3" /> 对阵分析
                      </button>
                    </div>
                    {deleteId === d.id && (
                      <div className="mt-2 flex flex-wrap items-center gap-3 border-t border-[var(--border)] pt-2 text-[11px]"
                        onClick={(e) => e.stopPropagation()}>
                        <span className="flex-1 text-[var(--text-secondary)]">删除后保留历史对局，解除卡组关联。</span>
                        <button disabled={busyDeck} onClick={() => setDeleteId(null)}>取消</button>
                        <button disabled={busyDeck || (inGame && isActive)} onClick={() => handleDelete(d.id)}
                          className="font-semibold text-rose-500">确认删除</button>
                      </div>
                    )}
                  </div>
                );
              })}
              </div>
            </div>
          )}
        </div>

        {/* Right: Mana Curve & Card List */}
        <div className="apple-card flex shrink-0 flex-col rounded-2xl p-4 lg:h-full lg:min-h-0 lg:w-[520px] xl:w-[560px] 2xl:w-[600px] lg:max-w-[calc(100%-266px)]">
          {selectedDeck ? (
            <div className="flex flex-col gap-4 lg:min-h-0 lg:flex-1">
              <div className="shrink-0 space-y-1.5 border-b border-[var(--border)] pb-3">
                <div className="flex min-w-0 items-center gap-2">
                  <h3 className="min-w-0 flex-1 truncate text-base font-bold text-[var(--text-primary)]">
                    {selectedDeck.name}
                  </h3>
                  {selectedDeck.id === activeDeckId && (
                    <span className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/12 px-2.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                      <CheckCircle2 className="h-3 w-3" /> 当前追踪
                    </span>
                  )}
                </div>
                <div className="flex min-w-0 items-center gap-2 text-xs text-[var(--text-secondary)]">
                  <span className="inline-flex h-7 shrink-0 items-center">
                    {CLASS_META[selectedDeck.heroClass]?.zh ?? selectedDeck.heroClass} ·{" "}
                    {selectedDeck.format === 2 ? "标准" : "狂野"} · 共{" "}
                    {resolvedCards.reduce((s, c) => s + c.count, 0)} 张
                    {sideboards.length > 0 && ` · 备牌 ${sideboardTotal} 张`}
                  </span>
                  <div
                    title={selectedDeck.deckCode}
                    className="apple-subtle flex h-7 min-w-0 flex-1 items-center rounded-lg px-2.5 font-mono text-[11px] text-[var(--text-tertiary)]"
                  >
                    <span className="truncate">{selectedDeck.deckCode}</span>
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        await api.metaCopyDeck(selectedDeck.deckCode, selectedDeck.name);
                        setCopiedDeckId(selectedDeck.id);
                        window.setTimeout(() => {
                          setCopiedDeckId((cur) => (cur === selectedDeck.id ? null : cur));
                        }, 2000);
                      } catch (e) {
                        setError(String(e));
                      }
                    }}
                    title="复制卡组代码到剪贴板"
                    className="apple-btn-secondary inline-flex h-7 w-[84px] shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-lg px-2.5 text-[11px] font-medium"
                  >
                    {copiedDeckId === selectedDeck.id ? (
                      <>
                        <Check className="h-3 w-3 text-emerald-500" />
                        已复制
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3" />
                        复制代码
                      </>
                    )}
                  </button>
                </div>
              </div>

              {/* Mana Curve */}
              <div className="apple-subtle rounded-xl p-3 shrink-0">
                <div className="mb-2 text-[11px] font-medium text-[var(--text-secondary)]">
                  法力曲线
                </div>
                <div className="grid grid-cols-8 gap-2 h-20 items-end">
                  {manaCurve.map((b) => (
                    <div
                      key={b.label}
                      className="flex flex-col items-center gap-1 h-full justify-end"
                    >
                      <span className="text-[10px] text-[var(--text-secondary)]">
                        {b.count || ""}
                      </span>
                      <div className="w-full flex-1 flex items-end">
                        <div
                          className="w-full rounded-t-md bg-[var(--accent)] opacity-85 transition-all"
                          style={{ height: `${Math.max(b.heightPct, b.count > 0 ? 12 : 4)}%` }}
                        />
                      </div>
                      <span className="text-[10px] font-semibold text-[var(--text-primary)]">
                        {b.label}
                      </span>
                    </div>
                  ))}
                </div>
              </div>

              {/* Cards */}
              <div
                onScroll={() => setHoveredCard(null)}
                onMouseLeave={() => setHoveredCard(null)}
                className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 auto-rows-max max-h-[340px] overflow-y-auto pr-1 content-start lg:flex-1 lg:min-h-0 lg:max-h-none"
              >
                {resolvedCards.map((c) => {
                  return (
                    <div
                      key={`${c.cardId}-${c.dbfId}`}
                      onMouseEnter={(e) => handleCardMouseEnter(c, e)}
                      onMouseLeave={() =>
                        setHoveredCard((cur) => (cur?.card.cardId === c.cardId ? null : cur))
                      }
                      className="relative flex items-center justify-between overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--bg-elevated)] px-2.5 py-1.5 hover:border-[var(--accent-border)] transition-colors cursor-default"
                    >
                      <div
                        className="pointer-events-none absolute inset-y-0 right-0 w-3/5 opacity-30 dark:opacity-40 bg-cover bg-center"
                        style={{ backgroundImage: `url(${cardTileUrl(c.cardId)})` }}
                      />
                      <div className="card-row-fade pointer-events-none absolute inset-0" />
                      <div className="relative flex items-center gap-2 min-w-0">
                        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-[var(--accent)] text-xs font-bold text-white shadow-xs">
                          {c.cost}
                        </span>
                        <span
                          className="h-2 w-2 rounded-full shrink-0 ring-1 ring-black/10 dark:ring-white/15"
                          style={{ backgroundColor: rarityAccent(c.rarity) }}
                        />
                        <span className="truncate text-xs font-medium text-[var(--text-primary)]">
                          {c.name}
                        </span>
                      </div>
                      <div className="relative ml-2 flex items-center gap-1 shrink-0">
                        <span
                          className={`rounded-md border border-[var(--border)] bg-[var(--bg-elevated)]/90 px-1.5 py-0.5 text-[11px] font-bold backdrop-blur-xs ${
                            c.rarity === "LEGENDARY"
                              ? "text-amber-500"
                              : "text-[var(--text-primary)]"
                          }`}
                        >
                          {c.rarity === "LEGENDARY" ? "★" : `×${c.count}`}
                        </span>
                      </div>
                    </div>
                  );
                })}
                {sideboards.length > 0 && (
                  <div className="col-span-full mt-1 space-y-1.5 rounded-xl border border-purple-500/25 bg-purple-500/8 p-2.5">
                    <div className="text-[11px] font-semibold text-purple-700 dark:text-purple-300">
                      备牌（{sideboardTotal} 张）
                    </div>
                    {sideboards.map((group) => (
                      <div key={group.ownerDbfId} className="space-y-1">
                        <div className="text-[10px] font-medium text-purple-700/90 dark:text-purple-200/90">
                          {group.ownerName}
                        </div>
                        <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                          {group.cards.map((c) => (
                            <div
                              key={`${group.ownerDbfId}-${c.cardId}-${c.dbfId}`}
                              onMouseEnter={(e) => handleCardMouseEnter(c, e)}
                              onMouseLeave={() =>
                                setHoveredCard((cur) => (cur?.card.cardId === c.cardId ? null : cur))
                              }
                              className="flex items-center justify-between rounded-lg border border-purple-500/20 bg-[var(--bg-elevated)] px-2 py-1 text-[11px]"
                            >
                              <div className="flex min-w-0 items-center gap-1.5">
                                <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-purple-500/20 text-[10px] font-bold text-purple-700 dark:text-purple-200">
                                  {c.cost}
                                </span>
                                <span className="truncate text-[var(--text-primary)]">{c.name}</span>
                              </div>
                              <span className="ml-1 shrink-0 rounded-md border border-[var(--border)] bg-[var(--bg-elevated)]/90 px-1.5 py-0.5 text-[10px] font-bold text-[var(--text-primary)]">
                                ×{c.count}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="flex h-full min-h-[260px] items-center justify-center text-xs text-[var(--text-tertiary)] lg:min-h-0 lg:flex-1">
              选择左侧卡组查看法力曲线与卡牌明细
            </div>
          )}
        </div>
      </div>

      {/* Centered import modal (blurred backdrop, click outside / Esc to close) */}
      {importOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-sm"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) closeImportModal();
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="导入炉石卡组代码"
            className="apple-card w-full max-w-lg space-y-4 rounded-2xl p-5 shadow-2xl"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                <Sparkles className="h-4 w-4 text-[var(--accent)]" />
                导入炉石卡组代码（Deck String）
              </div>
              <button
                type="button"
                aria-label="关闭导入窗口"
                onClick={() => closeImportModal()}
                className="rounded-lg p-1 text-[var(--text-tertiary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <textarea
              ref={importInputRef}
              value={rawCode}
              onChange={(e) => void handlePreviewCode(e.target.value)}
              placeholder="直接粘贴炉石游戏内复制的卡组代码（支持带 ### 注释的多行文本或纯 AAE... 代码）"
              rows={4}
              className="apple-input w-full rounded-xl px-3 py-2 text-xs"
            />
            {preview && (
              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/12 px-2.5 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                已识别：{CLASS_META[preview.heroClass]?.zh ?? preview.heroClass} ·{" "}
                {preview.format === 2 ? "标准" : "狂野"} · {preview.totalCards} 张
              </span>
            )}
            <input
              value={customName}
              onChange={(e) => {
                setCustomName(e.target.value);
                setNameTouched(true);
              }}
              placeholder="卡组名称（可选）"
              className="apple-input h-8 w-full rounded-xl px-3 text-xs"
            />
            {importError && (
              <p role="alert" className="break-words text-xs text-rose-600 dark:text-rose-400">{importError}</p>
            )}
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => closeImportModal()}
                className="apple-btn-secondary inline-flex h-8 items-center rounded-xl px-3 text-xs font-medium"
              >
                取消
              </button>
              <button
                type="button"
                disabled={!preview || importing}
                onClick={() => void handleImport()}
                className="apple-btn-primary inline-flex h-8 items-center justify-center gap-1.5 rounded-xl px-3 text-xs font-semibold shadow-sm disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Sparkles className="h-3.5 w-3.5" />
                {importing ? "导入中…" : "导入卡组"}
              </button>
            </div>
          </div>
        </div>
      )}

      <CardPreviewPopover hovered={hoveredCard} onDismiss={() => setHoveredCard(null)} />
    </div>
  );
};
