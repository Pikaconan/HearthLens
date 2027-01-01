import React, { useEffect, useMemo, useState } from "react";
import { CLASS_META } from "../types/tracker";
import {
  CardPreviewPopover,
  computeCardHoverPosition,
  type CardHoverState,
  type CardPreviewData,
} from "./CardPreviewPopover";
import type { DeckDiffEntry, DeckDiffResult } from "../lib/deckDiff";

function entryPreview(entry: DeckDiffEntry): CardPreviewData {
  return {
    cardId: entry.cardId,
    name: entry.name,
    cost: entry.cost,
    rarity: entry.rarity,
    cardClass: entry.cardClass,
    text: entry.text,
    attack: entry.attack,
    health: entry.health,
    spellSchool: entry.spellSchool,
    races: entry.races,
  };
}

function compareDiffEntries(a: DeckDiffEntry, b: DeckDiffEntry): number {
  return (
    a.cost - b.cost ||
    a.name.localeCompare(b.name, "zh-CN") ||
    a.dbfId - b.dbfId ||
    (a.ownerDbfId ?? 0) - (b.ownerDbfId ?? 0)
  );
}

function formatDelta(value: number, digits = 0): string {
  if (Math.abs(value) < 1e-9) return digits > 0 ? (0).toFixed(digits) : "0";
  const sign = value > 0 ? "+" : "-";
  const abs = Math.abs(value);
  return `${sign}${digits > 0 ? abs.toFixed(digits) : Math.round(abs)}`;
}

const DiffRow: React.FC<{
  entry: DeckDiffEntry;
  onHover: (card: CardPreviewData, element: HTMLElement) => void;
  onLeave: () => void;
}> = ({ entry, onHover, onLeave }) => {
  const released = entry.delta < 0;
  const gained = entry.delta > 0;
  const rowTone = released
    ? "border-rose-500/25 bg-rose-500/8"
    : gained
      ? "border-emerald-500/25 bg-emerald-500/8"
      : "border-[var(--border)] bg-[var(--bg-elevated)]";
  const deltaTone = released
    ? "border-rose-500/30 bg-rose-500/12 text-rose-700 dark:text-rose-300"
    : gained
      ? "border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
      : "border-[var(--border)] bg-[var(--bg-subtle)] text-[var(--text-secondary)]";
  return (
    <div
      onMouseEnter={(e) => onHover(entryPreview(entry), e.currentTarget)}
      onMouseLeave={onLeave}
      className={`relative flex items-center justify-between gap-2 overflow-hidden rounded-xl border px-2.5 py-1.5 transition-colors ${rowTone}`}
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-[var(--accent)] text-xs font-bold text-white shadow-xs">
          {entry.cost}
        </span>
        <span className="truncate text-xs font-medium text-[var(--text-primary)]">
          {entry.name}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5 text-[11px] tabular-nums">
        <span className="rounded-md border border-[var(--border)] bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[var(--text-secondary)]">
          A ×{entry.countA}
        </span>
        <span className="rounded-md border border-[var(--border)] bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[var(--text-secondary)]">
          B ×{entry.countB}
        </span>
        <span
          className={`min-w-[42px] rounded-md border px-1.5 py-0.5 text-center font-mono font-bold ${deltaTone}`}
        >
          {entry.delta === 0 ? "相同" : formatDelta(entry.delta)}
        </span>
      </div>
    </div>
  );
};

const SideboardGroupBlock: React.FC<{
  group: DeckDiffResult["sideboards"]["groups"][number];
  onlyDifferences: boolean;
  onHover: (card: CardPreviewData, element: HTMLElement) => void;
  onLeave: () => void;
}> = ({ group, onlyDifferences, onHover, onLeave }) => {
  const entries = useMemo(() => {
    const list = onlyDifferences
      ? [...group.added, ...group.removed]
      : group.merged;
    return [...list].sort(compareDiffEntries);
  }, [group, onlyDifferences]);
  const statusLabel =
    group.status === "onlyA"
      ? "仅 A 有"
      : group.status === "onlyB"
        ? "仅 B 有"
        : group.status === "same"
          ? "完全一致"
          : "有差异";
  const statusTone =
    group.status === "same"
      ? "border-[var(--border)] bg-[var(--bg-subtle)] text-[var(--text-secondary)]"
      : "border-amber-500/30 bg-amber-500/12 text-amber-700 dark:text-amber-300";
  return (
    <div className="rounded-xl border border-purple-500/25 bg-purple-500/8 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-xs font-semibold text-purple-700 dark:text-purple-300">
            备牌 · {group.ownerName}
          </span>
          <span className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${statusTone}`}>
            {statusLabel}
          </span>
        </div>
        <span className="font-mono text-[11px] text-[var(--text-secondary)]">
          A {group.aTotal} 张 · B {group.bTotal} 张
        </span>
      </div>
      <div className="mt-2 space-y-1.5">
        {entries.length === 0 ? (
          <div className="py-1 text-center text-[11px] text-[var(--text-tertiary)]">
            {onlyDifferences ? "该备牌组无差异" : "该备牌组没有卡牌"}
          </div>
        ) : (
          entries.map((entry) => (
            <DiffRow
              key={`${group.ownerDbfId}:${entry.dbfId}`}
              entry={entry}
              onHover={onHover}
              onLeave={onLeave}
            />
          ))
        )}
      </div>
    </div>
  );
};

interface Props {
  diff: DeckDiffResult;
  sideALabel?: string;
  sideBLabel?: string;
  onlyDifferences: boolean;
  onToggleOnlyDifferences?: (next: boolean) => void;
  showToggle?: boolean;
}

export const DeckDiffContent: React.FC<Props> = ({
  diff,
  sideALabel = "A",
  sideBLabel = "B",
  onlyDifferences,
  onToggleOnlyDifferences,
  showToggle = true,
}) => {
  const [hovered, setHovered] = useState<CardHoverState | null>(null);

  useEffect(() => {
    setHovered(null);
  }, [diff, onlyDifferences]);

  const handleHover = (card: CardPreviewData, element: HTMLElement) => {
    const pos = computeCardHoverPosition(element.getBoundingClientRect());
    setHovered({ card, ...pos });
  };

  const mainEntries = useMemo(() => {
    const list = onlyDifferences
      ? [...diff.main.added, ...diff.main.removed]
      : diff.main.merged;
    return [...list].sort(compareDiffEntries);
  }, [diff, onlyDifferences]);

  const sideboardGroups = useMemo(
    () =>
      onlyDifferences
        ? diff.sideboards.groups.filter((group) => group.status !== "same")
        : diff.sideboards.groups,
    [diff, onlyDifferences]
  );

  const maxCurve = Math.max(
    1,
    ...diff.manaCurve.a,
    ...diff.manaCurve.b
  );

  return (
    <div className="space-y-4">
      {/* Summary + toggle */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          <span className="rounded-full border border-rose-500/30 bg-rose-500/10 px-2.5 py-0.5 font-medium text-rose-700 dark:text-rose-300">
            {sideALabel} 减少 {diff.main.removed.length} 条
          </span>
          <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 font-medium text-emerald-700 dark:text-emerald-300">
            {sideBLabel} 新增 {diff.main.added.length} 条
          </span>
          <span className="rounded-full border border-[var(--border)] bg-[var(--bg-subtle)] px-2.5 py-0.5 text-[var(--text-secondary)]">
            相同张数 {diff.main.sharedCount} 种
          </span>
        </div>
        {showToggle && onToggleOnlyDifferences && (
          <div className="flex items-center gap-0.5 rounded-xl border border-[var(--border)] bg-[var(--bg-subtle)] p-0.5 text-[11px]">
            <button
              type="button"
              aria-pressed={onlyDifferences}
              onClick={() => onToggleOnlyDifferences(true)}
              className={`rounded-lg px-2.5 py-1 font-medium transition ${
                onlyDifferences
                  ? "bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-sm ring-1 ring-[var(--border-strong)]"
                  : "text-[var(--text-secondary)]"
              }`}
            >
              仅看差异
            </button>
            <button
              type="button"
              aria-pressed={!onlyDifferences}
              onClick={() => onToggleOnlyDifferences(false)}
              className={`rounded-lg px-2.5 py-1 font-medium transition ${
                !onlyDifferences
                  ? "bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-sm ring-1 ring-[var(--border-strong)]"
                  : "text-[var(--text-secondary)]"
              }`}
            >
              查看全部
            </button>
          </div>
        )}
      </div>

      {diff.crossClass && (
        <div className="rounded-xl border border-amber-500/35 bg-amber-500/12 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
          跨职业提示：{sideALabel} 为 {CLASS_META[diff.heroClassA]?.zh ?? diff.heroClassA}，{sideBLabel} 为{" "}
          {CLASS_META[diff.heroClassB]?.zh ?? diff.heroClassB} —— 对比仅供娱乐/换职业参考，请注意职业限制差异
        </div>
      )}

      {diff.identical && (
        <div className="flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">
          <span className="font-semibold">两套牌完全一致，0 差异</span>
          <span className="text-[11px] opacity-80">主牌库与备牌均完全相同</span>
        </div>
      )}

      {/* Stats */}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <div className="apple-subtle rounded-xl p-3">
          <div className="text-[10px] font-medium text-[var(--text-tertiary)]">主牌张数</div>
          <div className="mt-1 flex items-baseline gap-1.5 font-mono text-sm font-bold text-[var(--text-primary)]">
            <span>{diff.main.totalA}</span>
            <span className="text-[var(--text-tertiary)]">→</span>
            <span>{diff.main.totalB}</span>
            <span className={`text-[11px] ${diff.main.totalB > diff.main.totalA ? "text-emerald-600 dark:text-emerald-300" : diff.main.totalB < diff.main.totalA ? "text-rose-600 dark:text-rose-300" : "text-[var(--text-tertiary)]"}`}>
              {formatDelta(diff.main.totalB - diff.main.totalA)}
            </span>
          </div>
        </div>
        <div className="apple-subtle rounded-xl p-3">
          <div className="text-[10px] font-medium text-[var(--text-tertiary)]">平均费用</div>
          <div className="mt-1 flex items-baseline gap-1.5 font-mono text-sm font-bold text-[var(--text-primary)]">
            <span>{diff.averageCost.a.toFixed(2)}</span>
            <span className="text-[var(--text-tertiary)]">→</span>
            <span>{diff.averageCost.b.toFixed(2)}</span>
            <span className="text-[11px] text-[var(--text-secondary)]">
              {formatDelta(diff.averageCost.delta, 2)}
            </span>
          </div>
        </div>
        <div className="apple-subtle rounded-xl p-3">
          <div className="text-[10px] font-medium text-[var(--text-tertiary)]" title="普通 40 / 稀有 100 / 史诗 400 / 传说 1600；免费（FREE）与核心系列（CORE）按 0 估算">
            估算合成尘耗 <span className="opacity-70">（核心/免费按 0 计）</span>
          </div>
          <div className="mt-1 flex items-baseline gap-1.5 font-mono text-sm font-bold text-[var(--text-primary)]">
            <span>{diff.dust.a.toLocaleString()}</span>
            <span className="text-[var(--text-tertiary)]">→</span>
            <span>{diff.dust.b.toLocaleString()}</span>
            <span className={`text-[11px] ${diff.dust.delta > 0 ? "text-rose-600 dark:text-rose-300" : diff.dust.delta < 0 ? "text-emerald-600 dark:text-emerald-300" : "text-[var(--text-tertiary)]"}`}>
              {diff.dust.delta === 0 ? "0" : `${diff.dust.delta > 0 ? "+" : "-"}${Math.abs(diff.dust.delta).toLocaleString()}`}
            </span>
          </div>
        </div>
      </div>

      {/* Mana curve comparison */}
      <div className="apple-subtle rounded-xl p-3">
        <div className="mb-2 flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
          <span className="font-medium">法力曲线对比</span>
          <span className="flex items-center gap-2 text-[10px]">
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-sm bg-[var(--accent)] opacity-60" /> A
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-sm bg-emerald-500" /> B
            </span>
          </span>
        </div>
        <div className="grid h-24 grid-cols-8 items-end gap-2">
          {diff.manaCurve.a.map((countA, index) => {
            const countB = diff.manaCurve.b[index];
            return (
              <div key={index} className="flex h-full flex-col items-center justify-end gap-1">
                <span className="font-mono text-[9px] text-[var(--text-tertiary)]">
                  {diff.manaCurve.delta[index] === 0 ? "" : formatDelta(diff.manaCurve.delta[index])}
                </span>
                <div className="flex h-14 w-full items-end justify-center gap-0.5">
                  <div
                    className="w-1/3 rounded-t bg-[var(--accent)] opacity-60"
                    style={{ height: `${Math.max((countA / maxCurve) * 100, countA > 0 ? 8 : 2)}%` }}
                    title={`A: ${countA} 张`}
                  />
                  <div
                    className="w-1/3 rounded-t bg-emerald-500"
                    style={{ height: `${Math.max((countB / maxCurve) * 100, countB > 0 ? 8 : 2)}%` }}
                    title={`B: ${countB} 张`}
                  />
                </div>
                <span className="text-[10px] font-semibold text-[var(--text-primary)]">
                  {index === 7 ? "7+" : index}
                </span>
              </div>
            );
          })}
        </div>
      </div>

      {/* Mainboard diff */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <h4 className="text-xs font-semibold text-[var(--text-primary)]">主牌库差异</h4>
          <span className="text-[10px] text-[var(--text-tertiary)]">
            A {diff.main.totalA} 张 · B {diff.main.totalB} 张
          </span>
        </div>
        <div
          onScroll={() => setHovered(null)}
          className="space-y-1.5"
        >
          {mainEntries.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--border)] py-4 text-center text-[11px] text-[var(--text-tertiary)]">
              {onlyDifferences ? "主牌库没有差异" : "主牌库为空"}
            </div>
          ) : (
            mainEntries.map((entry) => (
              <DiffRow
                key={entry.dbfId}
                entry={entry}
                onHover={handleHover}
                onLeave={() => setHovered(null)}
              />
            ))
          )}
        </div>
      </div>

      {/* Sideboard diff */}
      {diff.sideboards.groups.length > 0 && (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <h4 className="text-xs font-semibold text-[var(--text-primary)]">备牌差异</h4>
            <span className="text-[10px] text-[var(--text-tertiary)]">
              A {diff.sideboards.totalA} 张 · B {diff.sideboards.totalB} 张（不计入主牌库）
            </span>
          </div>
          {sideboardGroups.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--border)] py-3 text-center text-[11px] text-[var(--text-tertiary)]">
              备牌无差异
            </div>
          ) : (
            <div className="space-y-2">
              {sideboardGroups.map((group) => (
                <SideboardGroupBlock
                  key={group.ownerDbfId}
                  group={group}
                  onlyDifferences={onlyDifferences}
                  onHover={handleHover}
                  onLeave={() => setHovered(null)}
                />
              ))}
            </div>
          )}
        </div>
      )}

      <CardPreviewPopover hovered={hovered} onDismiss={() => setHovered(null)} />
    </div>
  );
};

