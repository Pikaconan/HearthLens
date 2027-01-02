import { craftCostForCard } from "./deckDiff.ts";

/** Keep in sync with `card_db.rs::STANDARD_SETS` (asserted by tests/deckBuilder.test.mjs). */
export const STANDARD_SETS: readonly string[] = [
  "CORE",
  "EVENT",
  "EMERALD_DREAM",
  "THE_LOST_CITY",
  "TIME_TRAVEL",
  "CATACLYSM",
  "ESCAPEFROM_VIOLET_HOLD",
  "BE",
];

/** Keep in sync with `card_browser.rs::EXCLUDED_SETS`. */
export const EXCLUDED_SETS: readonly string[] = [
  "HERO_SKINS",
  "VANILLA",
  "CORE_HIDDEN",
  "BATTLEGROUNDS",
  "LETTUCE",
  "MERCENARIES_DEV",
  "MISSIONS",
  "TUTORIAL",
  "TB",
  "CREDITS",
  "PLACEHOLDER_202204",
  "TAVERNS_OF_TIME",
  "CHEAT",
  "DEBUG_SP",
  "SLUSH",
  "BLANK",
  "INVALID",
  "TEST_TEMPORARY",
  "PROLOGUE",
];

export const CONSTRUCTED_CLASSES: readonly string[] = [
  "WARRIOR",
  "SHAMAN",
  "ROGUE",
  "PALADIN",
  "HUNTER",
  "DRUID",
  "WARLOCK",
  "MAGE",
  "PRIEST",
  "DEMONHUNTER",
  "DEATHKNIGHT",
];

export const DEFAULT_DECK_SIZE = 30;
export const RENATHAL_DECK_SIZE = 40;
export const ETC_SIDEBOARD_SIZE = 3;
export const ZILLIAX_MODULE_COUNT = 2;
export const BEATRIX_SIDEBOARD_SIZE = 1;
export const ETC_CARD_ID = "ETC_080";
export const ETC_DBF_ID = 90749;
export const ZILLIAX_CARD_ID = "TOY_330";
export const ZILLIAX_DBF_ID = 102983;
export const BEATRIX_CARD_ID = "JAIL_397";
export const BEATRIX_DBF_ID = 126621;
export const RENATHAL_CARD_IDS: readonly string[] = ["REV_018", "CORE_REV_018"];
export const RENATHAL_DBF_IDS: readonly number[] = [79767, 111689];

export const BUILDER_STANDARD_SETS = STANDARD_SETS;
export const BUILDER_WILD_EXCLUDED_SETS = EXCLUDED_SETS;

export interface BuilderRuneCost {
  blood: number;
  frost: number;
  unholy: number;
}

export interface BuilderCardInfo {
  dbfId: number;
  cardId: string;
  name: string;
  cost: number;
  cardClass: string;
  classes?: string[];
  rarity: string;
  cardType: string;
  set: string;
  collectible: boolean;
  text?: string;
  attack?: number | null;
  health?: number | null;
  runeCost?: BuilderRuneCost | null;
  spellSchool?: string | null;
  races?: string[];
  mechanics?: string[];
}

export type BuilderCardLookup = ReadonlyMap<number, BuilderCardInfo>;

export interface BuilderFabledPackage {
  mainDbfId: number;
  mainCardId: string;
  mainName: string;
  companions: BuilderCardInfo[];
  deckSizeOverride?: number | null;
}

export function findFabledPackageByCard(
  card: Pick<BuilderCardInfo, "dbfId" | "cardId">,
  packages: readonly BuilderFabledPackage[] = []
): BuilderFabledPackage | undefined {
  const id = (card.cardId ?? "").trim().toUpperCase();
  return packages.find(
    (pkg) => pkg.mainDbfId === card.dbfId || pkg.mainCardId.trim().toUpperCase() === id
  );
}

export function findFabledCompanionOwner(
  dbfId: number,
  packages: readonly BuilderFabledPackage[] = []
): BuilderFabledPackage | undefined {
  return packages.find((pkg) => pkg.companions.some((c) => c.dbfId === dbfId));
}

export function selectedFabledPackages(
  cards: readonly BuilderCardEntry[],
  packages: readonly BuilderFabledPackage[] = []
): BuilderFabledPackage[] {
  const main = mainCounts(cards);
  return packages.filter((pkg) => (main.get(pkg.mainDbfId) ?? 0) > 0);
}

/** Deterministic reprint grouping key shared with `canonical_card_key` in Rust. */
export function canonicalCardKey(cardId: string, cardName = ""): string {
  let key = (cardId ?? "").trim().toUpperCase();
  if (key.startsWith("DBF_")) return key;
  const idx = key.lastIndexOf("_");
  if (idx > 0) {
    const suffix = key.slice(idx + 1);
    if (suffix.length === 4 && /^\d{4}$/.test(suffix) && suffix.startsWith("20")) {
      key = key.slice(0, idx);
    }
  }
  while (key.startsWith("CORE_")) key = key.slice(5);
  return `${key}|${(cardName ?? "").trim()}`;
}

export function canonicalKeyForDbf(
  dbfId: number,
  lookup: BuilderCardLookup
): string {
  const info = lookup.get(dbfId);
  return info
    ? canonicalCardKey(info.cardId, info.name)
    : `DBF_${dbfId}`.toUpperCase();
}

export interface CombinedCopyQuota {
  total: number;
  maxEntry: number;
  legendary: boolean;
  dbfId: number;
  name: string;
}

/**
 * Combined copy quotas keyed by `canonicalCardKey` across the mainboard plus the ETC
 * band sideboard (Zilliax modules are separate and excluded). Mirrors backend
 * `combined_quotas`.
 */
export function buildCombinedCopyMap(
  cards: readonly BuilderCardEntry[],
  lookup: BuilderCardLookup
): Map<string, CombinedCopyQuota> {
  const map = new Map<string, CombinedCopyQuota>();
  const add = (dbfId: number, count: number) => {
    if (!(count > 0)) return;
    const info = lookup.get(dbfId);
    const key = info
      ? canonicalCardKey(info.cardId, info.name)
      : `DBF_${dbfId}`.toUpperCase();
    const legendary = (info?.rarity ?? "").trim().toUpperCase() === "LEGENDARY";
    const existing = map.get(key);
    if (existing) {
      existing.total += count;
      existing.maxEntry = Math.max(existing.maxEntry, count);
      existing.legendary = existing.legendary || legendary;
    } else {
      map.set(key, {
        total: count,
        maxEntry: count,
        legendary,
        dbfId,
        name: info?.name ?? `卡牌 #${dbfId}`,
      });
    }
  };
  for (const [dbfId, count] of mainCounts(cards)) add(dbfId, count);
  for (const [owner, group] of sideboardCounts(cards)) {
    if (!isEtcOwner(owner, lookup)) continue;
    for (const [dbfId, count] of group) add(dbfId, count);
  }
  return map;
}

export interface BuilderZilliaxModuleLike {
  dbfId: number;
  cardId: string;
  name: string;
  cost: number;
  attack?: number | null;
  health?: number | null;
  text?: string;
}

/** Synthesize lookup metadata for a real Zilliax module returned by get_deck_builder_meta. */
export function zilliaxModuleCardInfo(module: BuilderZilliaxModuleLike): BuilderCardInfo {
  return {
    dbfId: module.dbfId,
    cardId: module.cardId,
    name: module.name,
    cost: module.cost,
    cardClass: "NEUTRAL",
    rarity: "LEGENDARY",
    cardType: "MINION",
    set: "",
    collectible: false,
    attack: module.attack ?? null,
    health: module.health ?? null,
    text: module.text ?? "",
  };
}

/**
 * Merge card metadata into a lookup map without dropping unrelated entries
 * (e.g. Zilliax modules fetched from builder meta).
 * With `reset: true` the map is rebuilt for a newly loaded deck, but any existing
 * Zilliax module metadata is still preserved so async meta/detail races can never
 * lose module definitions.
 */
export function mergeBuilderLookup(
  prev: Map<number, BuilderCardInfo>,
  incoming: Iterable<BuilderCardInfo>,
  options: { reset?: boolean } = {}
): Map<number, BuilderCardInfo> {
  let next: Map<number, BuilderCardInfo> | null = null;
  if (options.reset) {
    next = new Map();
    for (const [dbfId, info] of prev) {
      if (isZilliaxModuleCard(info)) next.set(dbfId, info);
    }
  }
  for (const info of incoming) {
    if (!info) continue;
    const existing = next ? next.get(info.dbfId) : prev.get(info.dbfId);
    if (existing === info) continue;
    if (!next) next = new Map(prev);
    next.set(info.dbfId, info);
  }
  if (options.reset) return next ?? new Map();
  return next ?? prev;
}

export interface BuilderCardEntry {
  dbfId: number;
  count: number;
  sideboardOwner?: number | null;
}

export interface BuilderDeckState {
  heroClass: string;
  format: number;
  cards: BuilderCardEntry[];
}

export interface BuilderIssue {
  code: string;
  message: string;
  dbfId?: number;
  ownerDbfId?: number;
}

export interface BuilderValidationResult {
  valid: boolean;
  errors: BuilderIssue[];
  totalCards: number;
  targetSize: number;
  hasRenathal: boolean;
  illegalMainDbfIds: number[];
  runes: BuilderRuneCost;
  runeTotal: number;
  dust: number;
  averageCost: number;
  manaCurve: number[];
  etcCards: BuilderCardEntry[];
  zilliaxModules: BuilderCardEntry[];
  beatrixCards: BuilderCardEntry[];
  orphanOwners: number[];
}

function normalizeCost(cost: number | undefined | null): number {
  const value = Number.isFinite(cost) ? Math.trunc(cost as number) : 0;
  return Math.max(0, value);
}

export function concreteCardClasses(card: Pick<BuilderCardInfo, "cardClass" | "classes">): string[] {
  const out: string[] = [];
  const primary = (card.cardClass ?? "").trim().toUpperCase();
  if (primary && primary !== "NEUTRAL") out.push(primary);
  for (const cls of card.classes ?? []) {
    const norm = cls.trim().toUpperCase();
    if (norm && norm !== "NEUTRAL" && !out.includes(norm)) out.push(norm);
  }
  return out;
}

export function cardMatchesHeroClass(
  card: Pick<BuilderCardInfo, "cardClass" | "classes">,
  heroClass: string
): boolean {
  const hero = heroClass.trim().toUpperCase();
  if (!hero || hero === "NEUTRAL") return false;
  const concrete = concreteCardClasses(card);
  return concrete.length === 0 || concrete.includes(hero);
}

export function isStandardSet(set: string | null | undefined): boolean {
  const norm = (set ?? "").trim().toUpperCase();
  return STANDARD_SETS.includes(norm);
}

export function isWildLegalSet(set: string | null | undefined): boolean {
  const norm = (set ?? "").trim().toUpperCase();
  return Boolean(norm) && !EXCLUDED_SETS.includes(norm);
}

export function isSetLegalForFormat(set: string | null | undefined, format: number): boolean {
  if (format === 2) return isStandardSet(set);
  if (format === 1) return isWildLegalSet(set);
  return false;
}

export function isRenathalCard(card: Pick<BuilderCardInfo, "cardId" | "dbfId">): boolean {
  const id = (card.cardId ?? "").trim().toUpperCase();
  return RENATHAL_CARD_IDS.includes(id) || RENATHAL_DBF_IDS.includes(card.dbfId);
}

export function isEtcCard(card: Pick<BuilderCardInfo, "cardId" | "dbfId">): boolean {
  const id = (card.cardId ?? "").trim().toUpperCase();
  return id === ETC_CARD_ID || id.endsWith("_ETC_080") || card.dbfId === ETC_DBF_ID;
}

export function isZilliaxCard(card: Pick<BuilderCardInfo, "cardId" | "dbfId">): boolean {
  const id = (card.cardId ?? "").trim().toUpperCase();
  return id === ZILLIAX_CARD_ID || id.endsWith("_TOY_330") || card.dbfId === ZILLIAX_DBF_ID;
}

export function isBeatrixCard(
  card: Pick<BuilderCardInfo, "cardId" | "dbfId"> & Partial<Pick<BuilderCardInfo, "cardType" | "name">>
): boolean {
  const id = (card.cardId ?? "").trim().toUpperCase();
  if (id === BEATRIX_CARD_ID || card.dbfId === BEATRIX_DBF_ID) return true;
  return (
    (card.cardType ?? "").trim().toUpperCase() === "MINION" &&
    (card.name ?? "").trim() === "指挥官碧阿崔克丝"
  );
}

export function isSideboardOwnerCard(
  card: Pick<BuilderCardInfo, "cardId" | "dbfId"> & Partial<Pick<BuilderCardInfo, "cardType" | "name">>
): boolean {
  return isEtcCard(card) || isZilliaxCard(card) || isBeatrixCard(card);
}

/** Real Zilliax Deluxe 3000 modules (TOY_330t* MINION with cost/attack/health > 0). */
export function isZilliaxModuleCard(
  card: Pick<BuilderCardInfo, "cardId" | "cardType" | "cost" | "attack" | "health">
): boolean {
  return (
    (card.cardType ?? "").trim().toUpperCase() === "MINION" &&
    (card.cardId ?? "").startsWith("TOY_330t") &&
    normalizeCost(card.cost) > 0 &&
    (card.attack ?? 0) > 0 &&
    (card.health ?? 0) > 0
  );
}

function isDefaultHeroPortrait(card: BuilderCardInfo): boolean {
  return (
    (card.cardType ?? "").trim().toUpperCase() === "HERO" &&
    (card.cardId ?? "").startsWith("HERO_") &&
    normalizeCost(card.cost) === 0 &&
    !(card.text ?? "").trim()
  );
}

function isAllowedCardType(card: BuilderCardInfo): boolean {
  // HERO cards (e.g. hero cards like Reno) are playable; starter default hero
  // portraits are filtered separately by `isDefaultHeroPortrait`.
  return ["MINION", "SPELL", "WEAPON", "LOCATION", "HERO"].includes(
    (card.cardType ?? "").trim().toUpperCase()
  );
}

/** Shared playability rules for mainboard cards and ETC sideboard cards. */
export function cardPlayabilityReason(
  card: BuilderCardInfo,
  heroClass: string,
  format: number
): string | null {
  if (isZilliaxModuleCard(card)) return "奇利亚斯模块不能直接加入主牌库";
  if (isDefaultHeroPortrait(card)) return "默认英雄头像不能加入套牌";
  if (!card.collectible) return `「${card.name}」不是可收藏卡牌`;
  if (!isAllowedCardType(card)) return `「${card.name}」不是可加入套牌的卡牌类型`;
  if (!cardMatchesHeroClass(card, heroClass)) return `「${card.name}」不属于当前职业`;
  if (!isSetLegalForFormat(card.set, format)) {
    return `「${card.name}」不属于${format === 2 ? "标准" : "狂野"}模式`;
  }
  return null;
}

function normalizeRunes(cost?: BuilderRuneCost | null): BuilderRuneCost {
  return {
    blood: Math.max(0, Math.trunc(cost?.blood ?? 0)),
    frost: Math.max(0, Math.trunc(cost?.frost ?? 0)),
    unholy: Math.max(0, Math.trunc(cost?.unholy ?? 0)),
  };
}

function maxRunes(target: BuilderRuneCost, cost?: BuilderRuneCost | null): BuilderRuneCost {
  const next = normalizeRunes(cost);
  return {
    blood: Math.max(target.blood, next.blood),
    frost: Math.max(target.frost, next.frost),
    unholy: Math.max(target.unholy, next.unholy),
  };
}

export function runeCostOf(card: BuilderCardInfo | undefined): BuilderRuneCost {
  return normalizeRunes(card?.runeCost);
}

function mainCounts(cards: readonly BuilderCardEntry[]): Map<number, number> {
  const counts = new Map<number, number>();
  for (const entry of cards) {
    if (entry.sideboardOwner != null || !(entry.count > 0)) continue;
    counts.set(entry.dbfId, (counts.get(entry.dbfId) ?? 0) + entry.count);
  }
  return counts;
}

function sideboardCounts(cards: readonly BuilderCardEntry[]): Map<number, Map<number, number>> {
  const groups = new Map<number, Map<number, number>>();
  for (const entry of cards) {
    if (entry.sideboardOwner == null || !(entry.count > 0)) continue;
    const owner = entry.sideboardOwner;
    let group = groups.get(owner);
    if (!group) {
      group = new Map();
      groups.set(owner, group);
    }
    group.set(entry.dbfId, (group.get(entry.dbfId) ?? 0) + entry.count);
  }
  return groups;
}

export function deckHasRenathal(
  cards: readonly BuilderCardEntry[],
  lookup: BuilderCardLookup
): boolean {
  for (const [dbfId, count] of mainCounts(cards)) {
    if (count <= 0) continue;
    const info = lookup.get(dbfId);
    if (
      RENATHAL_DBF_IDS.includes(dbfId) ||
      (info ? isRenathalCard(info) : false)
    ) {
      return true;
    }
  }
  return false;
}

export function targetDeckSize(
  cards: readonly BuilderCardEntry[],
  lookup: BuilderCardLookup,
  fabledPackages: readonly BuilderFabledPackage[] = []
): number {
  let target = deckHasRenathal(cards, lookup) ? RENATHAL_DECK_SIZE : DEFAULT_DECK_SIZE;
  for (const pkg of selectedFabledPackages(cards, fabledPackages)) {
    if (pkg.deckSizeOverride) target = Math.max(target, pkg.deckSizeOverride);
  }
  return target;
}

function isEtcOwner(dbfId: number, lookup: BuilderCardLookup): boolean {
  if (dbfId === ETC_DBF_ID) return true;
  const info = lookup.get(dbfId);
  return info ? isEtcCard(info) : false;
}

function isZilliaxOwner(dbfId: number, lookup: BuilderCardLookup): boolean {
  if (dbfId === ZILLIAX_DBF_ID) return true;
  const info = lookup.get(dbfId);
  return info ? isZilliaxCard(info) : false;
}

export function isBeatrixOwner(dbfId: number, lookup: BuilderCardLookup): boolean {
  if (dbfId === BEATRIX_DBF_ID) return true;
  const info = lookup.get(dbfId);
  return info ? isBeatrixCard(info) : false;
}

function beatrixSideboardCanonicalKeys(
  cards: readonly BuilderCardEntry[],
  lookup: BuilderCardLookup
): Set<string> {
  const keys = new Set<string>();
  const sb = sideboardCounts(cards);
  for (const [owner, group] of sb) {
    if (!isBeatrixOwner(owner, lookup)) continue;
    for (const dbfId of group.keys()) {
      keys.add(canonicalKeyForDbf(dbfId, lookup));
    }
  }
  return keys;
}

export function computeDeckRunes(
  cards: readonly BuilderCardEntry[],
  lookup: BuilderCardLookup
): BuilderRuneCost {
  let runes: BuilderRuneCost = { blood: 0, frost: 0, unholy: 0 };
  const main = mainCounts(cards);
  for (const dbfId of main.keys()) {
    runes = maxRunes(runes, lookup.get(dbfId)?.runeCost);
  }
  const sb = sideboardCounts(cards);
  for (const [owner, group] of sb) {
    if (!isEtcOwner(owner, lookup) && !isBeatrixOwner(owner, lookup)) continue;
    for (const dbfId of group.keys()) {
      runes = maxRunes(runes, lookup.get(dbfId)?.runeCost);
    }
  }
  return runes;
}

function runeTotal(runes: BuilderRuneCost): number {
  return runes.blood + runes.frost + runes.unholy;
}

function displayName(lookup: BuilderCardLookup, dbfId: number): string {
  return lookup.get(dbfId)?.name ?? `卡牌 #${dbfId}`;
}

export function validateBuilderDeck(
  deck: Pick<BuilderDeckState, "heroClass" | "format" | "cards">,
  lookup: BuilderCardLookup,
  fabledPackages: readonly BuilderFabledPackage[] = []
): BuilderValidationResult {
  const heroClass = (deck.heroClass ?? "").trim().toUpperCase();
  const format = Number(deck.format);
  const errors: BuilderIssue[] = [];
  const push = (code: string, message: string, dbfId?: number, ownerDbfId?: number) => {
    errors.push({ code, message, ...(dbfId != null ? { dbfId } : {}), ...(ownerDbfId != null ? { ownerDbfId } : {}) });
  };
  if (!CONSTRUCTED_CLASSES.includes(heroClass)) {
    push("class_invalid", `不支持的职业：${heroClass}`);
  }
  if (format !== 1 && format !== 2) {
    push("format_invalid", `不支持的模式：${format}（仅支持标准 / 狂野模式）`);
  }

  const main = mainCounts(deck.cards);
  const sb = sideboardCounts(deck.cards);
  const combinedCopyMap = buildCombinedCopyMap(deck.cards, lookup);
  const fabledMainByDbf = new Map<number, BuilderFabledPackage>();
  const fabledCompanionOwner = new Map<number, BuilderFabledPackage>();
  for (const pkg of fabledPackages) {
    fabledMainByDbf.set(pkg.mainDbfId, pkg);
    for (const companion of pkg.companions) fabledCompanionOwner.set(companion.dbfId, pkg);
  }
  const selectedFabled: BuilderFabledPackage[] = [];
  for (const dbfId of main.keys()) {
    const pkg = fabledMainByDbf.get(dbfId);
    if (pkg) selectedFabled.push(pkg);
  }
  if (selectedFabled.length > 1) {
    push(
      "fabled_multiple_mains",
      `每套牌最多只能携带 1 张奇闻主卡（当前选择了 ${selectedFabled.length} 张：${selectedFabled
        .map((p) => p.mainName)
        .join("、")}）`
    );
  }
  const illegalMain = new Set<number>();
  const illegalMainReasons = new Map<number, string>();
  let hasRenathal = false;
  let etcOwnerMain: number | null = null;
  let zilliaxOwnerMain: number | null = null;
  let beatrixOwnerMain: number | null = null;
  const mainCanonicalKeys = new Set<string>();
  const mainInfos: BuilderCardInfo[] = [];

  for (const [dbfId, count] of main) {
    const info = lookup.get(dbfId);
    if (
      RENATHAL_DBF_IDS.includes(dbfId) ||
      (info ? isRenathalCard(info) : false)
    ) {
      hasRenathal = true;
    }
    if (dbfId === ETC_DBF_ID || (info ? isEtcCard(info) : false)) etcOwnerMain = dbfId;
    if (dbfId === ZILLIAX_DBF_ID || (info ? isZilliaxCard(info) : false)) zilliaxOwnerMain = dbfId;
    if (dbfId === BEATRIX_DBF_ID || (info ? isBeatrixCard(info) : false)) beatrixOwnerMain = dbfId;
    mainCanonicalKeys.add(canonicalKeyForDbf(dbfId, lookup));

    if (!info) {
      push("card_missing", `未识别的卡牌 #${dbfId}`, dbfId);
      illegalMain.add(dbfId);
      continue;
    }
    if (isZilliaxModuleCard(info)) {
      push("module_in_main", `奇利亚斯模块「${info.name}」不能直接加入主牌库`, dbfId);
      illegalMain.add(dbfId);
      continue;
    }
    if (isDefaultHeroPortrait(info)) {
      push("default_hero_card", `默认英雄头像「${info.name}」不能加入套牌`, dbfId);
      illegalMain.add(dbfId);
      continue;
    }
    const companionOwner = fabledCompanionOwner.get(dbfId);
    if (companionOwner && !main.has(companionOwner.mainDbfId)) {
      push(
        "fabled_orphan_companion",
        `奇闻配套牌「${info.name}」缺少对应的奇闻主卡「${companionOwner.mainName}」`,
        dbfId
      );
      illegalMain.add(dbfId);
      continue;
    }
    const isCompanion = Boolean(companionOwner);
    let cardIllegal = false;
    if (!info.collectible && !isCompanion) {
      push("card_not_collectible", `「${info.name}」不是可收藏卡牌`, dbfId);
      cardIllegal = true;
    }
    if (!isAllowedCardType(info)) {
      push("card_type_invalid", `「${info.name}」不是可加入套牌的卡牌类型`, dbfId);
      cardIllegal = true;
    }
    if (!cardMatchesHeroClass(info, heroClass)) {
      push("card_class_illegal", `「${info.name}」不属于当前职业`, dbfId);
      cardIllegal = true;
    }
    if (!isSetLegalForFormat(info.set, format)) {
      push(
        "card_set_illegal",
        `「${info.name}」不属于${format === 2 ? "标准" : "狂野"}模式`,
        dbfId
      );
      cardIllegal = true;
    }
    if (isCompanion) {
      if (count !== 1) {
        push("fabled_companion_count", `奇闻配套牌「${info.name}」只能携带 1 张`, dbfId);
      }
    } else {
      const limit = (info.rarity ?? "").trim().toUpperCase() === "LEGENDARY" ? 1 : 2;
      if (count > limit) {
        push(
          "card_copy_limit",
          `「${info.name}」超过张数上限（${limit === 1 ? "传说卡" : "非传说卡"}最多 ${limit} 张）`,
          dbfId
        );
        cardIllegal = true;
      }
    }
    if (cardIllegal) {
      illegalMain.add(dbfId);
      illegalMainReasons.set(dbfId, "存在不合法条目");
    }
    mainInfos.push(info);
  }

  for (const quota of combinedCopyMap.values()) {
    const limit = quota.legendary ? 1 : 2;
    if (quota.total > limit && quota.total > quota.maxEntry) {
      push(
        "card_copy_limit_combined",
        `「${quota.name}」主牌与乐队备牌合计超过张数上限（最多 ${limit} 张，当前合计 ${quota.total} 张）`,
        quota.dbfId
      );
    }
  }

  const totalCards = [...main.values()].reduce((sum, count) => sum + count, 0);
  let targetSize = hasRenathal ? RENATHAL_DECK_SIZE : DEFAULT_DECK_SIZE;
  for (const pkg of selectedFabled) {
    if (pkg.deckSizeOverride) targetSize = Math.max(targetSize, pkg.deckSizeOverride);
  }
  for (const pkg of selectedFabled) {
    const missing = pkg.companions
      .filter((comp) => (main.get(comp.dbfId) ?? 0) === 0)
      .map((comp) => comp.name);
    if (missing.length > 0) {
      push(
        "fabled_package_incomplete",
        `奇闻组合不完整：「${pkg.mainName}」缺少配套牌：${missing.join("、")}（共需 ${
          pkg.companions.length + 1
        } 张）`,
        pkg.mainDbfId
      );
    }
  }
  if (totalCards < targetSize) {
    push("deck_size_under", `主牌库不足：当前 ${totalCards} / ${targetSize} 张`);
  } else if (totalCards > targetSize) {
    const overPkg = selectedFabled.find((pkg) => pkg.deckSizeOverride);
    let message: string;
    if (hasRenathal) {
      message = `主牌库超出：当前 ${totalCards} / ${targetSize} 张`;
    } else if (overPkg) {
      message = `主牌库超出：当前 ${totalCards} / ${targetSize} 张（${overPkg.mainName} 奇闻组合要求 ${targetSize} 张）`;
    } else {
      message = `主牌库超出：当前 ${totalCards} / 30 张（雷纳索尔已移除，请删减至 30 张）`;
    }
    push("deck_size_over", message);
  }

  const orphanOwners: number[] = [];
  const etcSideboardInfos: BuilderCardInfo[] = [];
  const illegalSideboardKeys = new Set<string>();
  const markSideboardIllegal = (owner: number, dbfId: number) => {
    illegalSideboardKeys.add(`${owner}:${dbfId}`);
  };

  for (const [ownerDbf, group] of [...sb.entries()].sort((a, b) => a[0] - b[0])) {
    const ownerInfo = lookup.get(ownerDbf);
    const ownerInMain = main.has(ownerDbf);
    const ownerName = displayName(lookup, ownerDbf);
    const ownerIsEtc =
      ownerDbf === ETC_DBF_ID || (ownerInfo ? isEtcCard(ownerInfo) : false);
    const ownerIsZilliax =
      ownerDbf === ZILLIAX_DBF_ID || (ownerInfo ? isZilliaxCard(ownerInfo) : false);
    const ownerIsBeatrix =
      ownerDbf === BEATRIX_DBF_ID || (ownerInfo ? isBeatrixCard(ownerInfo) : false);
    if (!ownerInMain) {
      push(
        "orphan_sideboard",
        `存在孤儿备牌：拥有者「${ownerName}」不在主牌库中`,
        undefined,
        ownerDbf
      );
      orphanOwners.push(ownerDbf);
      continue;
    }
    if (!ownerIsEtc && !ownerIsZilliax && !ownerIsBeatrix) {
      push("unsupported_sideboard_owner", `不支持的备牌拥有者：「${ownerName}」`, undefined, ownerDbf);
      continue;
    }
    const groupTotal = [...group.values()].reduce((sum, count) => sum + count, 0);
    if (ownerIsEtc) {
      if (groupTotal !== ETC_SIDEBOARD_SIZE) {
        push(
          "etc_sideboard_size",
          `乐队备牌需为 ${ETC_SIDEBOARD_SIZE} 张（当前 ${groupTotal} 张）`,
          undefined,
          ownerDbf
        );
      }
      const etcCanonicalSeen = new Map<string, number>();
      for (const [dbfId, count] of [...group.entries()].sort((a, b) => a[0] - b[0])) {
        const info = lookup.get(dbfId);
        const name = displayName(lookup, dbfId);
        if (count !== 1) {
          push(
            "sideboard_card_count",
            `乐队备牌中的「${name}」只能放 1 张`,
            dbfId,
            ownerDbf
          );
        }
        if (!info) {
          push("card_missing", `未识别的卡牌 #${dbfId}`, dbfId, ownerDbf);
          markSideboardIllegal(ownerDbf, dbfId);
          continue;
        }
        if (fabledMainByDbf.has(dbfId) || fabledCompanionOwner.has(dbfId)) {
          push(
            "fabled_in_sideboard",
            `奇闻卡牌「${info.name}」不能放入乐队备牌`,
            dbfId,
            ownerDbf
          );
          markSideboardIllegal(ownerDbf, dbfId);
          continue;
        }
        if (isSideboardOwnerCard(info)) {
          push(
            "sideboard_nested_owner",
            `乐队备牌不能包含备牌拥有者卡牌「${info.name}」`,
            dbfId,
            ownerDbf
          );
          markSideboardIllegal(ownerDbf, dbfId);
          continue;
        }
        if (isZilliaxModuleCard(info)) {
          push(
            "sideboard_module_token",
            `奇利亚斯模块「${info.name}」不能放入乐队备牌`,
            dbfId,
            ownerDbf
          );
          markSideboardIllegal(ownerDbf, dbfId);
          continue;
        }
        if (isDefaultHeroPortrait(info)) {
          push(
            "default_hero_card",
            `默认英雄头像「${info.name}」不能加入套牌`,
            dbfId,
            ownerDbf
          );
          markSideboardIllegal(ownerDbf, dbfId);
          continue;
        }
        let bad = false;
        if (!info.collectible) {
          push("card_not_collectible", `「${info.name}」不是可收藏卡牌`, dbfId, ownerDbf);
          bad = true;
        }
        if (!isAllowedCardType(info)) {
          push(
            "card_type_invalid",
            `「${info.name}」不是可加入套牌的卡牌类型`,
            dbfId,
            ownerDbf
          );
          bad = true;
        }
        if (!cardMatchesHeroClass(info, heroClass)) {
          push("card_class_illegal", `「${info.name}」不属于当前职业`, dbfId, ownerDbf);
          bad = true;
        }
        if (!isSetLegalForFormat(info.set, format)) {
          push(
            "card_set_illegal",
            `「${info.name}」不属于${format === 2 ? "标准" : "狂野"}模式`,
            dbfId,
            ownerDbf
          );
          bad = true;
        }
        if (bad || count !== 1) {
          markSideboardIllegal(ownerDbf, dbfId);
        }
        const canonical = canonicalCardKey(info.cardId, info.name);
        const prevDbf = etcCanonicalSeen.get(canonical);
        if (prevDbf !== undefined) {
          if (prevDbf !== dbfId) {
            push(
              "etc_sideboard_duplicate",
              `乐队备牌中的「${info.name}」重复携带了重印版本（每张限 1 张）`,
              dbfId,
              ownerDbf
            );
            markSideboardIllegal(ownerDbf, dbfId);
          }
        } else {
          etcCanonicalSeen.set(canonical, dbfId);
        }
        etcSideboardInfos.push(info);
      }
    } else if (ownerIsBeatrix) {
      if (groupTotal !== BEATRIX_SIDEBOARD_SIZE) {
        push(
          "beatrix_sideboard_size",
          `指挥官碧阿崔克丝需选择 ${BEATRIX_SIDEBOARD_SIZE} 张 2 费随从（当前 ${groupTotal} 张）`,
          undefined,
          ownerDbf
        );
      }
      for (const [dbfId, count] of [...group.entries()].sort((a, b) => a[0] - b[0])) {
        const info = lookup.get(dbfId);
        const name = displayName(lookup, dbfId);
        if (count !== 1) {
          push(
            "sideboard_card_count",
            `指挥官碧阿崔克丝中的「${name}」只能放 1 张`,
            dbfId,
            ownerDbf
          );
        }
        if (!info) {
          push("card_missing", `未识别的卡牌 #${dbfId}`, dbfId, ownerDbf);
          markSideboardIllegal(ownerDbf, dbfId);
          continue;
        }
        if (fabledMainByDbf.has(dbfId) || fabledCompanionOwner.has(dbfId)) {
          push(
            "fabled_in_sideboard",
            `奇闻卡牌「${info.name}」不能放入指挥官碧阿崔克丝`,
            dbfId,
            ownerDbf
          );
          markSideboardIllegal(ownerDbf, dbfId);
          continue;
        }
        if (isSideboardOwnerCard(info)) {
          push(
            "sideboard_nested_owner",
            `指挥官碧阿崔克丝不能包含备牌拥有者卡牌「${info.name}」`,
            dbfId,
            ownerDbf
          );
          markSideboardIllegal(ownerDbf, dbfId);
          continue;
        }
        if (isZilliaxModuleCard(info)) {
          push(
            "sideboard_module_token",
            `奇利亚斯模块「${info.name}」不能放入指挥官碧阿崔克丝`,
            dbfId,
            ownerDbf
          );
          markSideboardIllegal(ownerDbf, dbfId);
          continue;
        }
        if (isDefaultHeroPortrait(info)) {
          push(
            "default_hero_card",
            `默认英雄头像「${info.name}」不能加入套牌`,
            dbfId,
            ownerDbf
          );
          markSideboardIllegal(ownerDbf, dbfId);
          continue;
        }
        let bad = false;
        if (!info.collectible) {
          push("card_not_collectible", `「${info.name}」不是可收藏卡牌`, dbfId, ownerDbf);
          bad = true;
        }
        if ((info.cardType ?? "").trim().toUpperCase() !== "MINION") {
          push(
            "beatrix_not_minion",
            `「${info.name}」不是随从牌（指挥官碧阿崔克丝只能放入 2 费随从）`,
            dbfId,
            ownerDbf
          );
          bad = true;
        }
        if (normalizeCost(info.cost) !== 2) {
          push(
            "beatrix_invalid_cost",
            `「${info.name}」法力值消耗为 ${info.cost}（指挥官碧阿崔克丝只能放入 2 费随从）`,
            dbfId,
            ownerDbf
          );
          bad = true;
        }
        if (!cardMatchesHeroClass(info, heroClass)) {
          push("card_class_illegal", `「${info.name}」不属于当前职业`, dbfId, ownerDbf);
          bad = true;
        }
        if (!isSetLegalForFormat(info.set, format)) {
          push(
            "card_set_illegal",
            `「${info.name}」不属于${format === 2 ? "标准" : "狂野"}模式`,
            dbfId,
            ownerDbf
          );
          bad = true;
        }
        const canonical = canonicalCardKey(info.cardId, info.name);
        if (mainCanonicalKeys.has(canonical)) {
          push(
            "beatrix_main_conflict",
            `已放入指挥官碧阿崔克丝的「${info.name}」不能再加入主牌库`,
            dbfId,
            ownerDbf
          );
          bad = true;
        }
        if (bad || count !== 1) {
          markSideboardIllegal(ownerDbf, dbfId);
        }
        etcSideboardInfos.push(info);
      }
    } else {
      if (groupTotal !== ZILLIAX_MODULE_COUNT) {
        push(
          "zilliax_module_size",
          `奇利亚斯模块需选择 ${ZILLIAX_MODULE_COUNT} 个（当前 ${groupTotal} 个）`,
          undefined,
          ownerDbf
        );
      }
      for (const [dbfId, count] of [...group.entries()].sort((a, b) => a[0] - b[0])) {
        const name = displayName(lookup, dbfId);
        if (count !== 1) {
          push(
            "sideboard_card_count",
            `奇利亚斯模块「${name}」只能选择 1 个`,
            dbfId,
            ownerDbf
          );
        }
        const info = lookup.get(dbfId);
        if (!info) {
          push("card_missing", `未识别的卡牌 #${dbfId}`, dbfId, ownerDbf);
          markSideboardIllegal(ownerDbf, dbfId);
          continue;
        }
        // Zilliax modules are non-collectible tokens: explicitly allow valid modules.
        if (!isZilliaxModuleCard(info)) {
          push(
            "zilliax_invalid_module",
            `「${info.name}」不是合法的奇利亚斯模块`,
            dbfId,
            ownerDbf
          );
          markSideboardIllegal(ownerDbf, dbfId);
        }
      }
    }
  }

  if (etcOwnerMain != null && !sb.has(etcOwnerMain)) {
    push(
      "etc_sideboard_size",
      `乐队备牌需为 ${ETC_SIDEBOARD_SIZE} 张（当前 0 张）`,
      undefined,
      etcOwnerMain
    );
  }
  if (zilliaxOwnerMain != null && !sb.has(zilliaxOwnerMain)) {
    push(
      "zilliax_module_size",
      `奇利亚斯模块需选择 ${ZILLIAX_MODULE_COUNT} 个（当前 0 个）`,
      undefined,
      zilliaxOwnerMain
    );
  }
  if (beatrixOwnerMain != null && !sb.has(beatrixOwnerMain)) {
    push(
      "beatrix_sideboard_size",
      `指挥官碧阿崔克丝需选择 ${BEATRIX_SIDEBOARD_SIZE} 张 2 费随从（当前 0 张）`,
      undefined,
      beatrixOwnerMain
    );
  }

  let runes: BuilderRuneCost = { blood: 0, frost: 0, unholy: 0 };
  for (const info of [...mainInfos, ...etcSideboardInfos]) {
    runes = maxRunes(runes, info.runeCost);
  }
  const totalRunes = runeTotal(runes);
  if (totalRunes > 3) {
    push(
      "dk_runes_exceed",
      `死亡骑士符文超限：血${runes.blood} 冰${runes.frost} 邪${runes.unholy}（合计 ${totalRunes}，上限 3）`
    );
  }

  const manaCurve = Array.from({ length: 8 }, () => 0);
  let costSum = 0;
  let dust = 0;
  for (const [dbfId, count] of main) {
    const info = lookup.get(dbfId);
    if (!info) continue;
    const cost = normalizeCost(info.cost);
    manaCurve[Math.min(Math.max(cost, 0), 7)] += count;
    costSum += cost * count;
    dust += craftCostForCard(info) * count;
  }
  const averageCost = totalCards > 0 ? costSum / totalCards : 0;

  const etcCards: BuilderCardEntry[] = [];
  const zilliaxModules: BuilderCardEntry[] = [];
  const beatrixCards: BuilderCardEntry[] = [];
  for (const entry of deck.cards) {
    if (entry.sideboardOwner == null) continue;
    if (isEtcOwner(entry.sideboardOwner, lookup)) etcCards.push(entry);
    else if (isZilliaxOwner(entry.sideboardOwner, lookup)) zilliaxModules.push(entry);
    else if (isBeatrixOwner(entry.sideboardOwner, lookup)) beatrixCards.push(entry);
  }

  void illegalMainReasons;
  void illegalSideboardKeys;
  return {
    valid: errors.length === 0,
    errors,
    totalCards,
    targetSize,
    hasRenathal,
    illegalMainDbfIds: [...illegalMain],
    runes,
    runeTotal: totalRunes,
    dust,
    averageCost,
    manaCurve,
    etcCards,
    zilliaxModules,
    beatrixCards,
    orphanOwners,
  };
}

function copyLimitFor(card: BuilderCardInfo): number {
  return (card.rarity ?? "").trim().toUpperCase() === "LEGENDARY" ? 1 : 2;
}

function mainTotal(cards: readonly BuilderCardEntry[]): number {
  return [...mainCounts(cards).values()].reduce((sum, count) => sum + count, 0);
}

/** Blocking reason for adding one copy of `card` to the mainboard (null = allowed). */
export function getMainAddBlockReason(
  deck: Pick<BuilderDeckState, "heroClass" | "format" | "cards">,
  card: BuilderCardInfo,
  lookup: BuilderCardLookup,
  fabledPackages: readonly BuilderFabledPackage[] = []
): string | null {
  const companionOwner = findFabledCompanionOwner(card.dbfId, fabledPackages);
  if (companionOwner) {
    return `奇闻配套牌随奇闻主卡「${companionOwner.mainName}」自动加入，不能单独添加`;
  }
  const playability = cardPlayabilityReason(card, deck.heroClass, deck.format);
  if (playability) return playability;
  const beatrixKeys = beatrixSideboardCanonicalKeys(deck.cards, lookup);
  const canonical = canonicalCardKey(card.cardId, card.name);
  if (beatrixKeys.has(canonical)) {
    return `已放入指挥官碧阿崔克丝的「${card.name}」不能再加入主牌库`;
  }
  const combinedMap = buildCombinedCopyMap(deck.cards, lookup);
  const quota = combinedMap.get(canonical);
  const limit = quota?.legendary || copyLimitFor(card) === 1 ? 1 : 2;
  const combinedCount = quota?.total ?? 0;
  if (combinedCount >= limit) {
    return `已达张数上限（${combinedCount}/${limit}）`;
  }
  const fabledPkg = findFabledPackageByCard(card, fabledPackages);
  if (fabledPkg) {
    const existingFabled = selectedFabledPackages(deck.cards, fabledPackages);
    if (existingFabled.some((pkg) => pkg.mainDbfId !== fabledPkg.mainDbfId)) {
      return "每套牌最多只能携带 1 张奇闻主卡";
    }
    const currentTarget = targetDeckSize(deck.cards, lookup, fabledPackages);
    const nextTarget = Math.max(currentTarget, fabledPkg.deckSizeOverride ?? 0);
    const required = 1 + fabledPkg.companions.length;
    const available = nextTarget - mainTotal(deck.cards);
    if (available < required) {
      return `剩余空位不足：需要 ${required} 个空位（${fabledPkg.mainName} 奇闻组合共 ${required} 张，当前可用 ${Math.max(
        0,
        available
      )} 个）`;
    }
  }
  if (mainTotal(deck.cards) >= RENATHAL_DECK_SIZE) {
    return "主牌库已达 40 张上限";
  }
  const currentRunes = computeDeckRunes(deck.cards, lookup);
  const nextRunes = maxRunes(currentRunes, card.runeCost);
  if (runeTotal(nextRunes) > 3) {
    return `符文冲突：加入后 血${nextRunes.blood} 冰${nextRunes.frost} 邪${nextRunes.unholy}（合计 ${runeTotal(nextRunes)}，上限 3）`;
  }
  return null;
}

/** Blocking reason for adding `card` into the ETC band sideboard (null = allowed). */
export function getEtcAddBlockReason(
  deck: Pick<BuilderDeckState, "heroClass" | "format" | "cards">,
  card: BuilderCardInfo,
  lookup: BuilderCardLookup,
  fabledPackages: readonly BuilderFabledPackage[] = []
): string | null {
  if (
    findFabledPackageByCard(card, fabledPackages) ||
    findFabledCompanionOwner(card.dbfId, fabledPackages)
  ) {
    return "奇闻主卡与配套牌不能放入乐队备牌";
  }
  const playability = cardPlayabilityReason(card, deck.heroClass, deck.format);
  if (playability) return playability;
  if (isSideboardOwnerCard(card)) return "备牌拥有者卡牌不能放入乐队备牌";
  if (isZilliaxModuleCard(card)) return "奇利亚斯模块不能放入乐队备牌";
  const main = mainCounts(deck.cards);
  const etcOwner =
    [...main.keys()].find((dbfId) => isEtcOwner(dbfId, lookup)) ?? ETC_DBF_ID;
  const group = sideboardCounts(deck.cards).get(etcOwner) ?? new Map<number, number>();
  const canonical = canonicalCardKey(card.cardId, card.name);
  const groupHasCanonical = [...group.keys()].some(
    (dbfId) => canonicalKeyForDbf(dbfId, lookup) === canonical
  );
  if (groupHasCanonical) return "乐队备牌中已加入该卡（每张限 1 张）";
  const quota = buildCombinedCopyMap(deck.cards, lookup).get(canonical);
  const limit = quota?.legendary || copyLimitFor(card) === 1 ? 1 : 2;
  const combinedCount = quota?.total ?? 0;
  if (combinedCount >= limit) {
    return `主牌与乐队备牌合计已达张数上限（${combinedCount}/${limit}）`;
  }
  const groupTotal = [...group.values()].reduce((sum, count) => sum + count, 0);
  if (groupTotal >= ETC_SIDEBOARD_SIZE) return "乐队备牌已满（3/3）";
  const currentRunes = computeDeckRunes(deck.cards, lookup);
  const nextRunes = maxRunes(currentRunes, card.runeCost);
  if (runeTotal(nextRunes) > 3) {
    return `符文冲突：加入后 血${nextRunes.blood} 冰${nextRunes.frost} 邪${nextRunes.unholy}（合计 ${runeTotal(nextRunes)}，上限 3）`;
  }
  return null;
}

/** Blocking reason for adding `card` into Commander Beatrix's sideboard (null = allowed). */
export function getBeatrixAddBlockReason(
  deck: Pick<BuilderDeckState, "heroClass" | "format" | "cards">,
  card: BuilderCardInfo,
  lookup: BuilderCardLookup,
  fabledPackages: readonly BuilderFabledPackage[] = []
): string | null {
  if (
    findFabledPackageByCard(card, fabledPackages) ||
    findFabledCompanionOwner(card.dbfId, fabledPackages)
  ) {
    return "奇闻主卡与配套牌不能放入指挥官碧阿崔克丝";
  }
  const playability = cardPlayabilityReason(card, deck.heroClass, deck.format);
  if (playability) return playability;
  if (isSideboardOwnerCard(card)) return "备牌拥有者卡牌不能放入指挥官碧阿崔克丝";
  if ((card.cardType ?? "").trim().toUpperCase() !== "MINION") {
    return "指挥官碧阿崔克丝只能放入随从牌";
  }
  if (normalizeCost(card.cost) !== 2) {
    return "指挥官碧阿崔克丝只能放入法力值消耗为 2 的随从牌";
  }
  const main = mainCounts(deck.cards);
  const beatrixOwner =
    [...main.keys()].find((dbfId) => isBeatrixOwner(dbfId, lookup)) ?? BEATRIX_DBF_ID;
  const group = sideboardCounts(deck.cards).get(beatrixOwner) ?? new Map<number, number>();
  const canonical = canonicalCardKey(card.cardId, card.name);
  const groupHasCanonical = [...group.keys()].some(
    (dbfId) => canonicalKeyForDbf(dbfId, lookup) === canonical
  );
  if (groupHasCanonical) return "指挥官碧阿崔克丝中已放入该随从";
  const groupTotal = [...group.values()].reduce((sum, count) => sum + count, 0);
  if (groupTotal >= BEATRIX_SIDEBOARD_SIZE) return "指挥官碧阿崔克丝已满（1/1）";
  const mainHasCanonical = [...main.keys()].some(
    (dbfId) => canonicalKeyForDbf(dbfId, lookup) === canonical
  );
  if (mainHasCanonical) {
    return `已放入指挥官碧阿崔克丝的「${card.name}」不能再加入主牌库`;
  }
  const currentRunes = computeDeckRunes(deck.cards, lookup);
  const nextRunes = maxRunes(currentRunes, card.runeCost);
  if (runeTotal(nextRunes) > 3) {
    return `符文冲突：加入后 血${nextRunes.blood} 冰${nextRunes.frost} 邪${nextRunes.unholy}（合计 ${runeTotal(nextRunes)}，上限 3）`;
  }
  return null;
}

/** Add one minion to Commander Beatrix's sideboard (replaces nothing; no-op when already present). */
export function addBeatrixSideboardCard(
  cards: readonly BuilderCardEntry[],
  cardDbfId: number,
  ownerDbfId: number
): BuilderCardEntry[] {
  if (
    cards.some(
      (entry) => entry.sideboardOwner === ownerDbfId && entry.dbfId === cardDbfId
    )
  ) {
    return cards.map((entry) => ({ ...entry }));
  }
  return [
    ...cards.map((entry) => ({ ...entry })),
    { dbfId: cardDbfId, count: 1, sideboardOwner: ownerDbfId },
  ];
}

/** Increment one mainboard card (clamped to its copy limit). */
export function addCardToMain(
  cards: readonly BuilderCardEntry[],
  card: BuilderCardInfo
): BuilderCardEntry[] {
  const limit = copyLimitFor(card);
  const next: BuilderCardEntry[] = cards.map((entry) => ({ ...entry }));
  const existing = next.find(
    (entry) => entry.sideboardOwner == null && entry.dbfId === card.dbfId
  );
  if (existing) {
    existing.count = Math.min(limit, existing.count + 1);
  } else {
    next.push({ dbfId: card.dbfId, count: 1, sideboardOwner: null });
  }
  return next;
}

/** Add a Fabled main card together with all of its companion cards (each count 1). */
export function addFabledPackageCards(
  cards: readonly BuilderCardEntry[],
  pkg: BuilderFabledPackage
): BuilderCardEntry[] {
  const next = cards.map((entry) => ({ ...entry }));
  const upsertOne = (dbfId: number) => {
    const existing = next.find(
      (entry) => entry.sideboardOwner == null && entry.dbfId === dbfId
    );
    if (existing) existing.count = 1;
    else next.push({ dbfId, count: 1, sideboardOwner: null });
  };
  upsertOne(pkg.mainDbfId);
  for (const companion of pkg.companions) upsertOne(companion.dbfId);
  return next;
}

/** Decrement one mainboard card; removing the last copy cascades sideboards/fabled companions. */
export function removeCardFromMain(
  cards: readonly BuilderCardEntry[],
  dbfId: number,
  fabledPackages: readonly BuilderFabledPackage[] = []
): BuilderCardEntry[] {
  // Fabled companions are locked to their main card and cannot be removed individually.
  if (findFabledCompanionOwner(dbfId, fabledPackages)) {
    return cards.map((entry) => ({ ...entry }));
  }
  const removedPkg = fabledPackages.find((pkg) => pkg.mainDbfId === dbfId);
  const companionSet = new Set(removedPkg?.companions.map((c) => c.dbfId) ?? []);
  const next: BuilderCardEntry[] = [];
  let removedOwner = false;
  for (const entry of cards) {
    if (entry.sideboardOwner == null && entry.dbfId === dbfId) {
      if (entry.count > 1) {
        next.push({ ...entry, count: entry.count - 1 });
      } else {
        removedOwner = true;
      }
    } else {
      next.push({ ...entry });
    }
  }
  return removedOwner
    ? next.filter(
        (entry) =>
          entry.sideboardOwner !== dbfId &&
          !(entry.sideboardOwner == null && companionSet.has(entry.dbfId))
      )
    : next;
}

export function setMainCardCount(
  cards: readonly BuilderCardEntry[],
  dbfId: number,
  count: number,
  fabledPackages: readonly BuilderFabledPackage[] = []
): BuilderCardEntry[] {
  // Fabled companions are fixed at 1 copy and cannot be edited independently.
  if (findFabledCompanionOwner(dbfId, fabledPackages)) {
    return cards.map((entry) => ({ ...entry }));
  }
  if (count <= 0) {
    const removedPkg = fabledPackages.find((pkg) => pkg.mainDbfId === dbfId);
    const companionSet = new Set(removedPkg?.companions.map((c) => c.dbfId) ?? []);
    const next = cards.filter(
      (entry) => !(entry.sideboardOwner == null && entry.dbfId === dbfId)
    );
    return next.filter(
      (entry) =>
        entry.sideboardOwner !== dbfId &&
        !(entry.sideboardOwner == null && companionSet.has(entry.dbfId))
    );
  }
  let found = false;
  const next: BuilderCardEntry[] = cards.map((entry) => {
    if (entry.sideboardOwner == null && entry.dbfId === dbfId) {
      found = true;
      return { ...entry, count };
    }
    return { ...entry };
  });
  if (!found) next.push({ dbfId, count, sideboardOwner: null });
  return next;
}

/** Add one card to the ETC band sideboard (no-op when already present). */
export function addEtcSideboardCard(
  cards: readonly BuilderCardEntry[],
  cardDbfId: number,
  ownerDbfId: number
): BuilderCardEntry[] {
  if (
    cards.some(
      (entry) => entry.sideboardOwner === ownerDbfId && entry.dbfId === cardDbfId
    )
  ) {
    return cards.map((entry) => ({ ...entry }));
  }
  return [
    ...cards.map((entry) => ({ ...entry })),
    { dbfId: cardDbfId, count: 1, sideboardOwner: ownerDbfId },
  ];
}

export function removeSideboardCard(
  cards: readonly BuilderCardEntry[],
  cardDbfId: number,
  ownerDbfId: number
): BuilderCardEntry[] {
  return cards
    .filter(
      (entry) =>
        !(entry.sideboardOwner === ownerDbfId && entry.dbfId === cardDbfId)
    )
    .map((entry) => ({ ...entry }));
}

/** Toggle one Zilliax module in the sideboard (keeps at most `maxModules`). */
export function toggleZilliaxModule(
  cards: readonly BuilderCardEntry[],
  ownerDbfId: number,
  moduleDbfId: number,
  maxModules: number = ZILLIAX_MODULE_COUNT
): BuilderCardEntry[] {
  const existing = cards.some(
    (entry) => entry.sideboardOwner === ownerDbfId && entry.dbfId === moduleDbfId
  );
  if (existing) {
    return removeSideboardCard(cards, moduleDbfId, ownerDbfId);
  }
  const current = cards.filter((entry) => entry.sideboardOwner === ownerDbfId);
  if (current.length >= maxModules) {
    return cards.map((entry) => ({ ...entry }));
  }
  return [
    ...cards.map((entry) => ({ ...entry })),
    { dbfId: moduleDbfId, count: 1, sideboardOwner: ownerDbfId },
  ];
}

function stripOrphanSideboards(cards: readonly BuilderCardEntry[]): BuilderCardEntry[] {
  const owners = new Set(
    cards
      .filter((entry) => entry.sideboardOwner == null && entry.count > 0)
      .map((entry) => entry.dbfId)
  );
  return cards.filter(
    (entry) => entry.sideboardOwner == null || owners.has(entry.sideboardOwner)
  );
}

/**
 * One-click cleanup: removes mainboard cards illegal for the current class/format,
 * clamps over-limit copies, removes illegal sideboard entries and cascades orphans.
 */
export function removeIllegalCards(
  deck: Pick<BuilderDeckState, "heroClass" | "format" | "cards">,
  lookup: BuilderCardLookup,
  fabledPackages: readonly BuilderFabledPackage[] = []
): BuilderCardEntry[] {
  const validation = validateBuilderDeck(deck, lookup, fabledPackages);
  const removeMain = new Set<number>();
  const clampCopies = new Map<number, number>();
  const removeSide = new Set<string>();
  const removeSideOwners = new Set<number>();
  for (const issue of validation.errors) {
    if (issue.ownerDbfId != null) {
      if (issue.code === "unsupported_sideboard_owner") {
        removeSideOwners.add(issue.ownerDbfId);
      } else if (issue.dbfId != null) {
        removeSide.add(`${issue.ownerDbfId}:${issue.dbfId}`);
      }
      continue;
    }
    if (issue.dbfId == null) continue;
    if (issue.code === "card_copy_limit") {
      const info = lookup.get(issue.dbfId);
      clampCopies.set(issue.dbfId, info ? copyLimitFor(info) : 1);
    } else if (
      [
        "card_missing",
        "module_in_main",
        "default_hero_card",
        "card_not_collectible",
        "card_type_invalid",
        "card_class_illegal",
        "card_set_illegal",
        "fabled_orphan_companion",
      ].includes(issue.code)
    ) {
      removeMain.add(issue.dbfId);
    }
  }
  let next = deck.cards
    .filter(
      (entry) =>
        entry.sideboardOwner != null || !removeMain.has(entry.dbfId)
    )
    .filter(
      (entry) =>
        entry.sideboardOwner == null ||
        (!removeSideOwners.has(entry.sideboardOwner) &&
          !removeSide.has(`${entry.sideboardOwner}:${entry.dbfId}`))
    )
    .map((entry) => {
      if (entry.sideboardOwner == null) {
        const limit = clampCopies.get(entry.dbfId);
        if (limit != null && entry.count > limit) {
          return { ...entry, count: limit };
        }
      }
      return { ...entry };
    });
  next = stripOrphanSideboards(next);
  if (fabledPackages.length > 0) {
    const remainingMain = new Set(
      next
        .filter((entry) => entry.sideboardOwner == null && entry.count > 0)
        .map((entry) => entry.dbfId)
    );
    const orphanCompanions = new Set<number>();
    const allCompanions = new Set<number>();
    for (const pkg of fabledPackages) {
      for (const companion of pkg.companions) {
        allCompanions.add(companion.dbfId);
        if (!remainingMain.has(pkg.mainDbfId)) {
          orphanCompanions.add(companion.dbfId);
        }
      }
    }
    next = next
      .filter(
        (entry) =>
          !(entry.sideboardOwner == null && orphanCompanions.has(entry.dbfId))
      )
      .map((entry) => {
        if (
          entry.sideboardOwner == null &&
          allCompanions.has(entry.dbfId) &&
          entry.count !== 1
        ) {
          return { ...entry, count: 1 };
        }
        return entry;
      });
  }
  return next;
}

/** Normalize a deck's entries (aggregate duplicates, stable order, drop zero counts). */
export function normalizeBuilderCards(
  cards: readonly BuilderCardEntry[]
): BuilderCardEntry[] {
  const main = mainCounts(cards);
  const sb = sideboardCounts(cards);
  const out: BuilderCardEntry[] = [];
  for (const [dbfId, count] of [...main.entries()].sort((a, b) => a[0] - b[0])) {
    out.push({ dbfId, count, sideboardOwner: null });
  }
  for (const [owner, group] of [...sb.entries()].sort((a, b) => a[0] - b[0])) {
    for (const [dbfId, count] of [...group.entries()].sort((a, b) => a[0] - b[0])) {
      out.push({ dbfId, count, sideboardOwner: owner });
    }
  }
  return out;
}
