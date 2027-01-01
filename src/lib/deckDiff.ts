import type { ResolvedDeckCard, ResolvedDeckDetail, SideboardGroup } from "../types/tracker.ts";

export interface DeckDiffCardInfo {
  dbfId: number;
  cardId: string;
  name: string;
  cost: number;
  rarity: string;
  set?: string;
  cardClass?: string;
  text?: string;
  attack?: number | null;
  health?: number | null;
  spellSchool?: string | null;
  races?: string[];
  mechanics?: string[];
}

export interface DeckDiffCard extends DeckDiffCardInfo {
  count: number;
  sideboardOwner?: number | null;
}

export interface DeckDiffSide {
  name?: string;
  heroClass: string;
  format?: number;
  deckCode?: string;
  cards: DeckDiffCard[];
}

export type DeckDiffEntryStatus = "same" | "added" | "removed" | "changed";

export interface DeckDiffEntry extends DeckDiffCardInfo {
  countA: number;
  countB: number;
  /** B - A */
  delta: number;
  status: DeckDiffEntryStatus;
  sideboardOwner?: number | null;
  ownerDbfId?: number;
}

export interface SideboardGroupDiff {
  ownerDbfId: number;
  ownerCardId: string;
  ownerName: string;
  status: "same" | "onlyA" | "onlyB" | "changed";
  aTotal: number;
  bTotal: number;
  added: DeckDiffEntry[];
  removed: DeckDiffEntry[];
  shared: DeckDiffEntry[];
  merged: DeckDiffEntry[];
}

export interface DeckDiffResult {
  main: {
    merged: DeckDiffEntry[];
    added: DeckDiffEntry[];
    removed: DeckDiffEntry[];
    shared: DeckDiffEntry[];
    changed: DeckDiffEntry[];
    /** Number of distinct main cards with identical copy counts on both sides. */
    sharedCount: number;
    totalA: number;
    totalB: number;
  };
  sideboards: {
    groups: SideboardGroupDiff[];
    added: DeckDiffEntry[];
    removed: DeckDiffEntry[];
    totalA: number;
    totalB: number;
    identical: boolean;
  };
  /** Mana curve of the mainboard (0..7+), delta = b - a. */
  manaCurve: { a: number[]; b: number[]; delta: number[] };
  averageCost: { a: number; b: number; delta: number };
  dust: { a: number; b: number; delta: number };
  crossClass: boolean;
  heroClassA: string;
  heroClassB: string;
  identical: boolean;
  differenceCount: number;
}

export const DUST_BY_RARITY: Record<string, number> = {
  COMMON: 40,
  RARE: 100,
  EPIC: 400,
  LEGENDARY: 1600,
  FREE: 0,
};

/** Core-set reprints (CORE / CORE_*) are treated as free for crafting estimates. */
export function isCoreFreeSet(set?: string | null): boolean {
  const norm = (set ?? "").trim().toUpperCase();
  return norm === "CORE" || norm.startsWith("CORE_");
}

/**
 * Estimated arcane dust to craft one copy (normal rarity).
 * FREE cards and CORE-set cards count as 0 so free core legendaries are never
 * overestimated as 1600 dust. Unknown rarities count as 0.
 */
export function craftCostForCard(card: { rarity?: string | null; set?: string | null }): number {
  const rarity = (card.rarity ?? "").trim().toUpperCase();
  if (rarity === "FREE") return 0;
  if (isCoreFreeSet(card.set)) return 0;
  return DUST_BY_RARITY[rarity] ?? 0;
}

function normalizeCost(cost: number | undefined | null): number {
  const value = Number.isFinite(cost) ? Math.trunc(cost as number) : 0;
  return Math.max(0, value);
}

function costBucket(cost: number): number {
  return Math.min(Math.max(cost, 0), 7);
}

function compareEntries(a: DeckDiffCardInfo, b: DeckDiffCardInfo): number {
  return (
    normalizeCost(a.cost) - normalizeCost(b.cost) ||
    a.name.localeCompare(b.name, "zh-CN") ||
    a.dbfId - b.dbfId
  );
}

interface AggregatedCard {
  info: DeckDiffCardInfo;
  count: number;
}

function aggregateMain(cards: readonly DeckDiffCard[]): Map<number, AggregatedCard> {
  const map = new Map<number, AggregatedCard>();
  for (const card of cards) {
    if (card.sideboardOwner != null) continue;
    if (!(card.count > 0)) continue;
    const existing = map.get(card.dbfId);
    if (existing) {
      existing.count += card.count;
    } else {
      map.set(card.dbfId, {
        info: {
          dbfId: card.dbfId,
          cardId: card.cardId,
          name: card.name,
          cost: card.cost,
          rarity: card.rarity,
          set: card.set,
          cardClass: card.cardClass,
          text: card.text,
          attack: card.attack,
          health: card.health,
          spellSchool: card.spellSchool,
          races: card.races,
          mechanics: card.mechanics,
        },
        count: card.count,
      });
    }
  }
  return map;
}

function aggregateSideboards(
  cards: readonly DeckDiffCard[]
): Map<number, Map<number, AggregatedCard>> {
  const groups = new Map<number, Map<number, AggregatedCard>>();
  for (const card of cards) {
    if (card.sideboardOwner == null) continue;
    if (!(card.count > 0)) continue;
    const owner = card.sideboardOwner;
    let group = groups.get(owner);
    if (!group) {
      group = new Map();
      groups.set(owner, group);
    }
    const existing = group.get(card.dbfId);
    if (existing) {
      existing.count += card.count;
    } else {
      group.set(card.dbfId, {
        info: {
          dbfId: card.dbfId,
          cardId: card.cardId,
          name: card.name,
          cost: card.cost,
          rarity: card.rarity,
          set: card.set,
          cardClass: card.cardClass,
          text: card.text,
          attack: card.attack,
          health: card.health,
          spellSchool: card.spellSchool,
          races: card.races,
          mechanics: card.mechanics,
        },
        count: card.count,
      });
    }
  }
  return groups;
}

function entryStatus(countA: number, countB: number): DeckDiffEntryStatus {
  if (countA === countB) return "same";
  if (countA === 0) return "added";
  if (countB === 0) return "removed";
  return "changed";
}

function buildMergedEntries(
  mapA: Map<number, AggregatedCard>,
  mapB: Map<number, AggregatedCard>,
  ownerDbfId?: number
): DeckDiffEntry[] {
  const keys = new Set<number>([...mapA.keys(), ...mapB.keys()]);
  const entries: DeckDiffEntry[] = [];
  for (const dbfId of keys) {
    const a = mapA.get(dbfId);
    const b = mapB.get(dbfId);
    const info = (b?.info ?? a?.info)!;
    const countA = a?.count ?? 0;
    const countB = b?.count ?? 0;
    entries.push({
      ...info,
      countA,
      countB,
      delta: countB - countA,
      status: entryStatus(countA, countB),
      ...(ownerDbfId != null
        ? { sideboardOwner: ownerDbfId, ownerDbfId }
        : { sideboardOwner: null }),
    });
  }
  entries.sort(compareEntries);
  return entries;
}

function splitEntries(merged: DeckDiffEntry[]) {
  const added = merged.filter((entry) => entry.delta > 0).sort((a, b) => compareEntries(a, b));
  const removed = merged.filter((entry) => entry.delta < 0).sort((a, b) => compareEntries(a, b));
  const shared = merged.filter((entry) => entry.countA > 0 && entry.countB > 0);
  const changed = merged.filter((entry) => entry.status === "changed");
  // Present additions first (positive deltas) then removals for a diff view.
  const diffOrdered = [...added, ...removed].sort(compareEntries);
  return { added, removed, shared, changed, diffOrdered };
}

function findOwnerMeta(
  ownerDbfId: number,
  mainA: Map<number, AggregatedCard>,
  mainB: Map<number, AggregatedCard>
): { cardId: string; name: string } {
  const info = mainB.get(ownerDbfId)?.info ?? mainA.get(ownerDbfId)?.info;
  return {
    cardId: info?.cardId ?? `DBF_${ownerDbfId}`,
    name: info?.name ?? `卡牌 #${ownerDbfId}`,
  };
}

export function diffDecks(sideA: DeckDiffSide, sideB: DeckDiffSide): DeckDiffResult {
  const mainA = aggregateMain(sideA.cards);
  const mainB = aggregateMain(sideB.cards);
  const mainMerged = buildMergedEntries(mainA, mainB);
  const mainSplit = splitEntries(mainMerged);
  const totalA = [...mainA.values()].reduce((sum, card) => sum + card.count, 0);
  const totalB = [...mainB.values()].reduce((sum, card) => sum + card.count, 0);
  const sharedCount = mainMerged.filter(
    (entry) => entry.countA > 0 && entry.countA === entry.countB
  ).length;

  const sbA = aggregateSideboards(sideA.cards);
  const sbB = aggregateSideboards(sideB.cards);
  const ownerKeys = [...new Set<number>([...sbA.keys(), ...sbB.keys()])].sort((a, b) => a - b);
  const groups: SideboardGroupDiff[] = [];
  for (const owner of ownerKeys) {
    const groupA = sbA.get(owner) ?? new Map<number, AggregatedCard>();
    const groupB = sbB.get(owner) ?? new Map<number, AggregatedCard>();
    const merged = buildMergedEntries(groupA, groupB, owner);
    const split = splitEntries(merged);
    const aTotal = [...groupA.values()].reduce((sum, card) => sum + card.count, 0);
    const bTotal = [...groupB.values()].reduce((sum, card) => sum + card.count, 0);
    const ownerMeta = findOwnerMeta(owner, mainA, mainB);
    const hasA = sbA.has(owner);
    const hasB = sbB.has(owner);
    let status: SideboardGroupDiff["status"];
    if (!hasB) status = "onlyA";
    else if (!hasA) status = "onlyB";
    else if (split.added.length === 0 && split.removed.length === 0) status = "same";
    else status = "changed";
    groups.push({
      ownerDbfId: owner,
      ownerCardId: ownerMeta.cardId,
      ownerName: ownerMeta.name,
      status,
      aTotal,
      bTotal,
      added: split.added,
      removed: split.removed,
      shared: split.shared,
      merged,
    });
  }
  const sbAdded = groups.flatMap((group) => group.added);
  const sbRemoved = groups.flatMap((group) => group.removed);
  const sbTotalA = groups.reduce((sum, group) => sum + group.aTotal, 0);
  const sbTotalB = groups.reduce((sum, group) => sum + group.bTotal, 0);
  const sideboardsIdentical =
    sbAdded.length === 0 && sbRemoved.length === 0 && groups.every((g) => g.status === "same");

  const curveA = Array.from({ length: 8 }, () => 0);
  const curveB = Array.from({ length: 8 }, () => 0);
  let costSumA = 0;
  let costSumB = 0;
  let dustA = 0;
  let dustB = 0;
  for (const card of mainA.values()) {
    const cost = normalizeCost(card.info.cost);
    curveA[costBucket(cost)] += card.count;
    costSumA += cost * card.count;
    dustA += craftCostForCard(card.info) * card.count;
  }
  for (const card of mainB.values()) {
    const cost = normalizeCost(card.info.cost);
    curveB[costBucket(cost)] += card.count;
    costSumB += cost * card.count;
    dustB += craftCostForCard(card.info) * card.count;
  }

  const avgA = totalA > 0 ? costSumA / totalA : 0;
  const avgB = totalB > 0 ? costSumB / totalB : 0;
  const classA = (sideA.heroClass ?? "").trim().toUpperCase();
  const classB = (sideB.heroClass ?? "").trim().toUpperCase();
  const crossClass =
    Boolean(classA) &&
    Boolean(classB) &&
    classA !== "NEUTRAL" &&
    classB !== "NEUTRAL" &&
    classA !== classB;

  const differenceCount =
    mainMerged.filter((entry) => entry.delta !== 0).length +
    groups.reduce(
      (sum, group) => sum + group.merged.filter((entry) => entry.delta !== 0).length,
      0
    );

  return {
    main: {
      merged: mainMerged,
      added: mainSplit.added,
      removed: mainSplit.removed,
      shared: mainSplit.shared,
      changed: mainSplit.changed,
      sharedCount,
      totalA,
      totalB,
    },
    sideboards: {
      groups,
      added: sbAdded,
      removed: sbRemoved,
      totalA: sbTotalA,
      totalB: sbTotalB,
      identical: sideboardsIdentical,
    },
    manaCurve: {
      a: curveA,
      b: curveB,
      delta: curveA.map((value, index) => curveB[index] - value),
    },
    averageCost: { a: avgA, b: avgB, delta: avgB - avgA },
    dust: { a: dustA, b: dustB, delta: dustB - dustA },
    crossClass,
    heroClassA: classA,
    heroClassB: classB,
    identical:
      mainSplit.added.length === 0 &&
      mainSplit.removed.length === 0 &&
      sideboardsIdentical,
    differenceCount,
  };
}

/**
 * Default A side when jumping from MetaBrowser (deck B) into compare:
 * same-class active tracked deck -> same-class most recent -> active tracked deck -> most recent.
 */
export function pickDefaultCompareADeck<
  T extends { id: string; heroClass?: string | null; updatedAt?: number },
>(
  decks: readonly T[],
  targetClass?: string | null,
  activeDeckId?: string | null
): T | null {
  if (decks.length === 0) return null;
  const target = (targetClass ?? "").trim().toUpperCase();
  const concreteTarget = target && target !== "NEUTRAL" ? target : null;
  const active = activeDeckId ? decks.find((deck) => deck.id === activeDeckId) ?? null : null;
  if (
    concreteTarget &&
    active &&
    (active.heroClass ?? "").trim().toUpperCase() === concreteTarget
  ) {
    return active;
  }
  const recent = [...decks].sort(
    (a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.id.localeCompare(b.id)
  );
  if (concreteTarget) {
    const sameClass = recent.find(
      (deck) => (deck.heroClass ?? "").trim().toUpperCase() === concreteTarget
    );
    if (sameClass) return sameClass;
  }
  if (active) return active;
  return recent[0] ?? null;
}

function toDiffCard(card: ResolvedDeckCard, sideboardOwner?: number | null): DeckDiffCard {
  return {
    dbfId: card.dbfId,
    cardId: card.cardId,
    name: card.name,
    cost: card.cost,
    rarity: card.rarity,
    set: card.set,
    cardClass: card.cardClass,
    text: card.text,
    attack: card.attack,
    health: card.health,
    spellSchool: card.spellSchool,
    races: card.races,
    mechanics: card.mechanics,
    count: card.count,
    sideboardOwner: sideboardOwner ?? null,
  };
}

export function diffSideFromDeckDetail(detail: ResolvedDeckDetail): DeckDiffSide {
  const cards: DeckDiffCard[] = [
    ...detail.resolvedCards.map((card) => toDiffCard(card, null)),
    ...detail.sideboards.flatMap((group) =>
      group.cards.map((card) => toDiffCard(card, group.ownerDbfId))
    ),
  ];
  return {
    name: detail.name,
    heroClass: detail.heroClass,
    format: detail.format,
    deckCode: detail.deckCode,
    cards,
  };
}

export function diffSideFromResolvedDeck(deck: {
  name?: string;
  heroClass: string;
  format?: number;
  deckCode?: string;
  cards: readonly ResolvedDeckCard[];
  sideboards?: readonly SideboardGroup[];
}): DeckDiffSide {
  const cards: DeckDiffCard[] = [
    ...deck.cards.map((card) => toDiffCard(card, null)),
    ...(deck.sideboards ?? []).flatMap((group) =>
      group.cards.map((card) => toDiffCard(card, group.ownerDbfId))
    ),
  ];
  return {
    name: deck.name,
    heroClass: deck.heroClass,
    format: deck.format,
    deckCode: deck.deckCode,
    cards,
  };
}
