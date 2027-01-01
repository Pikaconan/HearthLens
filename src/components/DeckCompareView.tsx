import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowLeftRight,
  Check,
  Copy,
  RefreshCw,
} from "lucide-react";
import { api } from "../lib/tauri";
import {
  CLASS_META,
  type Deck,
  type ResolvedDeckDetail,
} from "../types/tracker";
import {
  diffDecks,
  diffSideFromDeckDetail,
  pickDefaultCompareADeck,
} from "../lib/deckDiff";
import { DeckDiffContent } from "./DeckDiffContent";
import { AppleSelect } from "./AppleSelect";

export interface CompareSideSource {
  name?: string;
  deckCode: string;
  heroClass?: string;
  format?: number;
}

export interface CompareOpenRequest {
  nonce: number;
  aDeckId?: string | null;
  bSource?: CompareSideSource | null;
}

interface SideState {
  mode: "library" | "code";
  deckId: string | null;
  codeText: string;
  nameOverride: string | null;
  fromMeta: boolean;
  detail: ResolvedDeckDetail | null;
  loading: boolean;
  error: string | null;
}

function emptyLibrarySide(): SideState {
  return {
    mode: "library",
    deckId: null,
    codeText: "",
    nameOverride: null,
    fromMeta: false,
    detail: null,
    loading: false,
    error: null,
  };
}

function useCompareSide(initial: SideState) {
  const [side, setSide] = useState<SideState>(initial);
  const seqRef = useRef(0);
  useEffect(() => {
    const seq = ++seqRef.current;
    if (side.mode === "library") {
      if (!side.deckId) {
        setSide((cur) =>
          cur.detail === null && !cur.loading && !cur.error
            ? cur
            : { ...cur, detail: null, loading: false, error: null }
        );
        return;
      }
      setSide((cur) => ({ ...cur, detail: null, loading: true, error: null }));
      api
        .resolveDeckDetail({ deckId: side.deckId })
        .then((detail) => {
          if (seq !== seqRef.current) return;
          setSide((cur) => ({ ...cur, detail, loading: false, error: null }));
        })
        .catch((e) => {
          if (seq !== seqRef.current) return;
          setSide((cur) => ({
            ...cur,
            detail: null,
            loading: false,
            error: String(e),
          }));
        });
      return;
    }
    const text = side.codeText.trim();
    if (!text) {
      setSide((cur) =>
        cur.detail === null && !cur.loading && !cur.error
          ? cur
          : { ...cur, detail: null, loading: false, error: null }
      );
      return;
    }
    setSide((cur) => ({ ...cur, detail: null, loading: true, error: null }));
    const timer = window.setTimeout(() => {
      api
        .resolveDeckDetail({ rawText: text })
        .then((detail) => {
          if (seq !== seqRef.current) return;
          setSide((cur) => ({ ...cur, detail, loading: false, error: null }));
        })
        .catch((e) => {
          if (seq !== seqRef.current) return;
          setSide((cur) => ({
            ...cur,
            detail: null,
            loading: false,
            error: String(e),
          }));
        });
    }, 320);
    return () => window.clearTimeout(timer);
  }, [side.mode, side.deckId, side.codeText]);
  return [side, setSide] as const;
}

const SidePanel: React.FC<{
  label: "A" | "B";
  side: SideState;
  decks: Deck[];
  copied: boolean;
  onUpdate: (patch: Partial<SideState>, userAction?: boolean) => void;
  onCopy: () => void;
}> = ({ label, side, decks, copied, onUpdate, onCopy }) => {
  const deckOptions = useMemo(
    () => [
      { value: "", label: "选择卡组…" },
      ...decks.map((deck) => ({
        value: deck.id,
        label: `${deck.name} · ${CLASS_META[deck.heroClass]?.zh ?? deck.heroClass} · ${
          deck.format === 2 ? "标准" : "狂野"
        }`,
      })),
    ],
    [decks]
  );
  const detail = side.detail;
  const displayName =
    side.nameOverride ?? detail?.name ?? (side.mode === "library" ? "未选择卡组" : "粘贴的卡组代码");
  const heroClass = detail?.heroClass ?? "";
  const classMeta = CLASS_META[heroClass] ?? CLASS_META.NEUTRAL;

  return (
    <div className="apple-card flex flex-col gap-2.5 rounded-2xl p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-[var(--accent)] text-xs font-bold text-white">
            {label}
          </span>
          <span className="truncate text-sm font-semibold text-[var(--text-primary)]">
            {displayName}
          </span>
          {detail && (
            <span className={`shrink-0 rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${classMeta.bg}`}>
              {classMeta.zh} · {detail.format === 2 ? "标准" : "狂野"}
            </span>
          )}
        </div>
        <div className="flex items-center gap-0.5 rounded-xl border border-[var(--border)] bg-[var(--bg-subtle)] p-0.5 text-[11px]">
          <button
            type="button"
            aria-pressed={side.mode === "library"}
            onClick={() => {
              if (side.mode === "library") return;
              onUpdate(
                { mode: "library", detail: null, error: null, nameOverride: null },
                true
              );
            }}
            className={`rounded-lg px-2 py-1 font-medium transition ${
              side.mode === "library"
                ? "bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-sm ring-1 ring-[var(--border-strong)]"
                : "text-[var(--text-secondary)]"
            }`}
          >
            我的卡组库
          </button>
          <button
            type="button"
            aria-pressed={side.mode === "code"}
            onClick={() => {
              if (side.mode === "code") return;
              onUpdate({ mode: "code", detail: null, error: null }, true);
            }}
            className={`rounded-lg px-2 py-1 font-medium transition ${
              side.mode === "code"
                ? "bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-sm ring-1 ring-[var(--border-strong)]"
                : "text-[var(--text-secondary)]"
            }`}
          >
            粘贴卡组代码
          </button>
        </div>
      </div>

      {side.mode === "library" ? (
        <div className="flex flex-wrap items-center gap-2">
          <AppleSelect
            aria-label={`${label} 侧卡组选择`}
            value={side.deckId ?? ""}
            onChange={(value) =>
              onUpdate({ deckId: value || null, detail: null, error: null }, true)
            }
            options={deckOptions}
            className="min-w-0 flex-1 rounded-xl px-2.5 py-1.5 text-xs"
          />
        </div>
      ) : (
        <div className="space-y-1.5">
          <textarea
            aria-label={`${label} 侧卡组代码`}
            value={side.codeText}
            onChange={(e) =>
              onUpdate(
                {
                  codeText: e.target.value,
                  nameOverride: null,
                  error: null,
                },
                true
              )
            }
            rows={2}
            placeholder="粘贴炉石卡组代码（AAE... 或带 ### 注释的整段文本）"
            className="apple-input w-full rounded-xl px-3 py-2 text-xs"
          />
        </div>
      )}

      {side.loading && (
        <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
          <RefreshCw className="h-3 w-3 animate-spin" /> 正在解析卡组…
        </div>
      )}
      {side.error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-700 dark:text-rose-300">
          {side.error}
        </div>
      )}

      {detail && !side.loading && (
        <>
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
            <span className="rounded-md border border-[var(--border)] bg-[var(--bg-subtle)] px-2 py-0.5">
              主牌 {detail.totalCards} 张
            </span>
            {detail.sideboards.length > 0 && (
              <span className="rounded-md border border-purple-500/25 bg-purple-500/10 px-2 py-0.5 text-purple-700 dark:text-purple-300">
                备牌 {detail.sideboards.reduce((sum, g) => sum + g.cards.reduce((s, c) => s + c.count, 0), 0)} 张
              </span>
            )}
            {detail.unknownCardCount > 0 && (
              <span className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-amber-700 dark:text-amber-300">
                未识别 {detail.unknownCardCount} 张
              </span>
            )}
            <code className="apple-subtle max-w-full truncate rounded-md px-2 py-0.5 text-[10px]">
              {detail.deckCode}
            </code>
          </div>
          {side.mode === "code" && (
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={onCopy}
                disabled={side.loading || !detail}
                className="apple-btn-secondary inline-flex w-[96px] items-center justify-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium disabled:cursor-not-allowed disabled:opacity-40"
              >
                {copied ? (
                  <>
                    <Check className="h-3 w-3 text-emerald-500" /> 已复制
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" /> 复制代码
                  </>
                )}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
};

interface Props {
  decks: Deck[];
  activeDeckId?: string | null;
  request?: CompareOpenRequest | null;
  onBack: () => void;
}

export const DeckCompareView: React.FC<Props> = ({
  decks,
  activeDeckId,
  request,
  onBack,
}) => {
  const [sideA, setSideA] = useCompareSide(emptyLibrarySide());
  const [sideB, setSideB] = useCompareSide(emptyLibrarySide());
  const [onlyDifferences, setOnlyDifferences] = useState(true);
  const [copiedSide, setCopiedSide] = useState<"A" | "B" | null>(null);
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const lastNonceRef = useRef<number | null>(null);
  const aUserTouchedRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);

  const applyInitialA = useCallback(
    (targetClass: string | null | undefined, explicitA?: string | null) => {
      const pickId = explicitA ?? pickDefaultCompareADeck(decks, targetClass, activeDeckId ?? null)?.id ?? null;
      if (pickId) {
        setSideA({
          mode: "library",
          deckId: pickId,
          codeText: "",
          nameOverride: null,
          fromMeta: false,
          detail: null,
          loading: true,
          error: null,
        });
      } else {
        setSideA(emptyLibrarySide());
      }
    },
    [decks, activeDeckId, setSideA]
  );

  useEffect(() => {
    if (!request) return;
    if (lastNonceRef.current === request.nonce) return;
    lastNonceRef.current = request.nonce;
    aUserTouchedRef.current = false;
    setNotice(null);
    const bSource = request.bSource ?? null;
    if (bSource) {
      setSideB({
        mode: "code",
        deckId: null,
        codeText: bSource.deckCode,
        nameOverride: bSource.name ?? null,
        fromMeta: true,
        detail: null,
        loading: true,
        error: null,
      });
      applyInitialA(bSource.heroClass ?? null, request.aDeckId ?? null);
    } else {
      setSideB(emptyLibrarySide());
      applyInitialA(null, request.aDeckId ?? null);
    }
  }, [request?.nonce, request, applyInitialA, setSideB]);

  // If decks were still loading when the request arrived, pick the default A once available.
  useEffect(() => {
    if (!request || aUserTouchedRef.current) return;
    if (request.aDeckId) return;
    if (sideA.mode !== "library" || sideA.deckId || sideA.detail || sideA.loading) return;
    const pick = pickDefaultCompareADeck(
      decks,
      request.bSource?.heroClass ?? null,
      activeDeckId ?? null
    );
    if (pick) {
      setSideA({
        mode: "library",
        deckId: pick.id,
        codeText: "",
        nameOverride: null,
        fromMeta: false,
        detail: null,
        loading: true,
        error: null,
      });
    }
  }, [decks, request, sideA, activeDeckId, setSideA]);

  useEffect(
    () => () => {
      if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
    },
    []
  );

  const updateSide = (
    which: "A" | "B",
    patch: Partial<SideState>,
    userAction = false
  ) => {
    if (userAction && which === "A") aUserTouchedRef.current = true;
    const setter = which === "A" ? setSideA : setSideB;
    const nextPatch: Partial<SideState> = { ...patch };
    if ("mode" in patch) {
      setCopiedSide((cur) => (cur === which ? null : cur));
    }
    if ("codeText" in patch || "deckId" in patch) {
      // Any new input immediately invalidates the old detail + copied badge;
      // the old Diff/code-copy must never be usable while the new response is pending.
      setCopiedSide((cur) => (cur === which ? null : cur));
      nextPatch.detail = null;
      if ("codeText" in patch) {
        const hasText = Boolean(String(patch.codeText ?? "").trim());
        nextPatch.loading = hasText;
        if (!hasText) nextPatch.error = null;
      } else if ("deckId" in patch) {
        const hasDeck = Boolean(patch.deckId);
        nextPatch.loading = hasDeck;
        if (!hasDeck) nextPatch.error = null;
      }
    }
    setter((cur) => ({ ...cur, ...nextPatch }));
  };

  const handleSwap = () => {
    const a = sideA;
    const b = sideB;
    aUserTouchedRef.current = true;
    setCopiedSide(null);
    setSideA(b);
    setSideB(a);
    setNotice(null);
  };

  const handleCopy = async (which: "A" | "B") => {
    const side = which === "A" ? sideA : sideB;
    const detail = side.detail;
    if (!detail || side.loading) return;
    try {
      await api.copyToClipboard(detail.deckCode);
      setCopiedSide(which);
      if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedSide(null), 1800);
    } catch (e) {
      setNotice({ kind: "err", text: `复制失败：${String(e)}` });
    }
  };

  const diff = useMemo(() => {
    if (
      !sideA.detail ||
      !sideB.detail ||
      sideA.loading ||
      sideB.loading ||
      sideA.error ||
      sideB.error
    ) {
      return null;
    }
    return diffDecks(
      diffSideFromDeckDetail(sideA.detail),
      diffSideFromDeckDetail(sideB.detail)
    );
  }, [sideA.detail, sideB.detail, sideA.loading, sideB.loading, sideA.error, sideB.error]);

  const labelA = sideA.nameOverride ?? sideA.detail?.name ?? "A";
  const labelB = sideB.nameOverride ?? sideB.detail?.name ?? "B";

  return (
    <div className="flex flex-col gap-3 pb-4 lg:flex-1 lg:min-h-0 lg:overflow-y-auto lg:pr-1">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onBack}
            className="apple-btn-secondary h-8 inline-flex items-center gap-1.5 rounded-xl px-3 text-xs font-medium"
          >
            <ArrowLeft className="h-3.5 w-3.5" /> 返回卡组库
          </button>
          <h2 className="text-base font-bold text-[var(--text-primary)]">卡组对比</h2>
        </div>
        <button
          type="button"
          onClick={handleSwap}
          className="apple-btn-secondary inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium"
          title="互换 A / B 两侧卡组"
        >
          <ArrowLeftRight className="h-3.5 w-3.5" /> 互换 A/B
        </button>
      </div>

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

      <div className="grid shrink-0 grid-cols-1 gap-3 lg:grid-cols-2">
        <SidePanel
          label="A"
          side={sideA}
          decks={decks}
          copied={copiedSide === "A"}
          onUpdate={(patch, userAction) => updateSide("A", patch, userAction)}
          onCopy={() => void handleCopy("A")}
        />
        <SidePanel
          label="B"
          side={sideB}
          decks={decks}
          copied={copiedSide === "B"}
          onUpdate={(patch, userAction) => updateSide("B", patch, userAction)}
          onCopy={() => void handleCopy("B")}
        />
      </div>

      {diff ? (
        <div className="apple-card shrink-0 rounded-2xl p-4">
          <DeckDiffContent
            diff={diff}
            sideALabel={labelA}
            sideBLabel={labelB}
            onlyDifferences={onlyDifferences}
            onToggleOnlyDifferences={setOnlyDifferences}
            showToggle
          />
        </div>
      ) : (
        <div className="apple-card flex min-h-[140px] flex-col items-center justify-center gap-1.5 rounded-2xl border-dashed p-6 text-center text-xs text-[var(--text-tertiary)]">
          <div className="font-medium text-[var(--text-secondary)]">请为 A / B 两侧选择卡组或粘贴卡组代码</div>
          <div>支持从我的卡组库选择，或直接粘贴 AAE 卡组代码即时解析对比（无需先入库）。</div>
          {(sideA.error || sideB.error) && (
            <div className="text-rose-600 dark:text-rose-400">请先修正上方的卡组代码错误</div>
          )}
        </div>
      )}
    </div>
  );
};
