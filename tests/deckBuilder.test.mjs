import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  BEATRIX_CARD_ID,
  BEATRIX_DBF_ID,
  BEATRIX_SIDEBOARD_SIZE,
  CONSTRUCTED_CLASSES,
  DEFAULT_DECK_SIZE,
  ETC_DBF_ID,
  ETC_SIDEBOARD_SIZE,
  EXCLUDED_SETS,
  RENATHAL_DECK_SIZE,
  STANDARD_SETS,
  ZILLIAX_DBF_ID,
  ZILLIAX_MODULE_COUNT,
  addBeatrixSideboardCard,
  addCardToMain,
  addEtcSideboardCard,
  cardMatchesHeroClass,
  computeDeckRunes,
  deckHasRenathal,
  getBeatrixAddBlockReason,
  getEtcAddBlockReason,
  getMainAddBlockReason,
  isBeatrixCard,
  isSetLegalForFormat,
  isSideboardOwnerCard,
  isZilliaxModuleCard,
  mergeBuilderLookup,
  normalizeBuilderCards,
  removeCardFromMain,
  removeIllegalCards,
  removeSideboardCard,
  setMainCardCount,
  targetDeckSize,
  toggleZilliaxModule,
  validateBuilderDeck,
  zilliaxModuleCardInfo,
} from "../src/lib/deckBuilder.ts";

function card(overrides) {
  return {
    dbfId: 1,
    cardId: "TEST_1",
    name: "测试卡",
    cost: 2,
    cardClass: "MAGE",
    classes: [],
    rarity: "COMMON",
    cardType: "SPELL",
    set: "CORE",
    collectible: true,
    text: "",
    attack: null,
    health: null,
    runeCost: null,
    ...overrides,
  };
}

function makeLookup(cards) {
  return new Map(cards.map((c) => [c.dbfId, c]));
}

/** 15 distinct standard mage cards × 2 copies = 30-card legal deck. */
function makeFiller(start = 1000, cls = "MAGE") {
  const cards = [];
  for (let i = 0; i < 15; i++) {
    const dbfId = start + i;
    cards.push(
      card({
        dbfId,
        cardId: `FILL_${dbfId}`,
        name: `填充卡 ${String(i).padStart(2, "0")}`,
        cost: i % 7,
        cardClass: cls,
      })
    );
  }
  return cards;
}

function deck30(cards, heroClass = "MAGE", format = 2) {
  return {
    heroClass,
    format,
    cards: cards.map((c) => ({ dbfId: c.dbfId, count: 2, sideboardOwner: null })),
  };
}

test("frontend set tables stay in sync with Rust constants", () => {
  const cardDb = readFileSync("src-tauri/src/card_db.rs", "utf8");
  const standardBlock = cardDb.match(/pub const STANDARD_SETS: &\[&str\] = &\[([\s\S]*?)\];/);
  assert.ok(standardBlock, "STANDARD_SETS must exist in card_db.rs");
  const rustStandard = [...standardBlock[1].matchAll(/"([A-Z0-9_]+)"/g)].map((m) => m[1]);
  assert.deepEqual([...STANDARD_SETS], rustStandard);

  const browser = readFileSync("src-tauri/src/card_browser.rs", "utf8");
  const excludedBlock = browser.match(/pub\(crate\) const EXCLUDED_SETS: &\[&str\] = &\[([\s\S]*?)\];/);
  assert.ok(excludedBlock, "EXCLUDED_SETS must exist in card_browser.rs");
  const rustExcluded = [...excludedBlock[1].matchAll(/"([A-Z0-9_]+)"/g)].map((m) => m[1]);
  assert.deepEqual([...EXCLUDED_SETS], rustExcluded);
  assert.equal(CONSTRUCTED_CLASSES.length, 11);
  assert.equal(DEFAULT_DECK_SIZE, 30);
  assert.equal(RENATHAL_DECK_SIZE, 40);
  assert.equal(ETC_SIDEBOARD_SIZE, 3);
  assert.equal(ZILLIAX_MODULE_COUNT, 2);
});

test("valid 30-card deck passes validation with curve, average cost and dust", () => {
  const filler = makeFiller();
  const lookup = makeLookup(filler);
  const deck = deck30(filler);
  const result = validateBuilderDeck(deck, lookup);
  assert.equal(result.valid, true, JSON.stringify(result.errors));
  assert.equal(result.totalCards, 30);
  assert.equal(result.targetSize, 30);
  assert.equal(result.hasRenathal, false);
  assert.equal(result.errors.length, 0);
  assert.equal(result.manaCurve.reduce((s, v) => s + v, 0), 30);
  // CORE cards have 0 dust estimate.
  assert.equal(result.dust, 0);
  assert.ok(result.averageCost > 0);
});

test("copy limits, deck size boundaries and error messages", () => {
  const filler = makeFiller();
  const legendary = card({
    dbfId: 9001,
    cardId: "TEST_LEG",
    name: "传说测试",
    rarity: "LEGENDARY",
    cardType: "MINION",
    cost: 5,
    attack: 5,
    health: 5,
  });
  const lookup = makeLookup([...filler, legendary]);

  // Legendary 2 copies -> copy limit.
  const dup = {
    heroClass: "MAGE",
    format: 2,
    cards: [
      ...filler.slice(0, 14).map((c) => ({ dbfId: c.dbfId, count: 2 })),
      { dbfId: legendary.dbfId, count: 2 },
    ],
  };
  assert.equal(dup.cards.reduce((s, c) => s + c.count, 0), 30);
  const dupRes = validateBuilderDeck(dup, lookup);
  assert.equal(dupRes.valid, false);
  assert.ok(dupRes.errors.some((e) => e.code === "card_copy_limit" && e.dbfId === legendary.dbfId));
  assert.ok(dupRes.illegalMainDbfIds.includes(legendary.dbfId));

  // Under-size.
  const under = deck30(filler);
  under.cards[0].count = 1;
  const underRes = validateBuilderDeck(under, lookup);
  assert.ok(underRes.errors.some((e) => e.code === "deck_size_under" && e.message.includes("29 / 30")));

  // Over-size.
  const extra = card({ dbfId: 9002, cardId: "TEST_EXTRA", name: "超张卡" });
  const overLookup = makeLookup([...filler, extra]);
  const over = deck30(filler);
  over.cards.push({ dbfId: extra.dbfId, count: 1 });
  const overRes = validateBuilderDeck(over, overLookup);
  assert.ok(overRes.errors.some((e) => e.code === "deck_size_over" && e.message.includes("31 / 30")));
});

test("class legality covers single class, multi-class and pure neutral cards", () => {
  const dual = card({
    dbfId: 9101,
    cardId: "TEST_DUAL",
    name: "双职业",
    cardClass: "NEUTRAL",
    classes: ["MAGE", "PRIEST"],
  });
  const pureNeutral = card({
    dbfId: 9102,
    cardId: "TEST_NEUTRAL",
    name: "纯中立",
    cardClass: "NEUTRAL",
    classes: [],
  });
  const priestOnly = card({ dbfId: 9103, cardId: "TEST_PRIEST", name: "牧师卡", cardClass: "PRIEST" });
  assert.equal(cardMatchesHeroClass(dual, "MAGE"), true);
  assert.equal(cardMatchesHeroClass(dual, "PRIEST"), true);
  assert.equal(cardMatchesHeroClass(dual, "WARRIOR"), false);
  assert.equal(cardMatchesHeroClass(pureNeutral, "WARRIOR"), true);
  assert.equal(cardMatchesHeroClass(pureNeutral, "NEUTRAL"), false);

  const filler = makeFiller();
  const lookup = makeLookup([...filler, dual, pureNeutral, priestOnly]);
  const deck = deck30(filler);
  deck.cards[0].count = 1;
  deck.cards[1].count = 1;
  deck.cards.push({ dbfId: dual.dbfId, count: 1 });
  deck.cards.push({ dbfId: pureNeutral.dbfId, count: 1 });
  const ok = validateBuilderDeck(deck, lookup);
  assert.equal(ok.valid, true, JSON.stringify(ok.errors));

  const badDeck = deck30(filler);
  badDeck.cards[0].count = 1;
  badDeck.cards.push({ dbfId: priestOnly.dbfId, count: 1 });
  const bad = validateBuilderDeck(badDeck, lookup);
  assert.ok(bad.errors.some((e) => e.code === "card_class_illegal" && e.dbfId === priestOnly.dbfId));
});

test("standard vs wild set legality", () => {
  assert.equal(isSetLegalForFormat("CORE", 2), true);
  assert.equal(isSetLegalForFormat("EMERALD_DREAM", 2), true);
  assert.equal(isSetLegalForFormat("LEGACY", 2), false);
  assert.equal(isSetLegalForFormat("LEGACY", 1), true);
  assert.equal(isSetLegalForFormat("CORE_HIDDEN", 1), false);
  assert.equal(isSetLegalForFormat("HERO_SKINS", 1), false);
  assert.equal(isSetLegalForFormat("", 1), false);

  const filler = makeFiller();
  const wildOnly = card({
    dbfId: 9201,
    cardId: "TEST_WILD_ONLY",
    name: "狂野卡",
    set: "LEGACY",
    cost: 1,
  });
  const lookup = makeLookup([...filler, wildOnly]);
  const deck = deck30(filler);
  deck.cards[0].count = 1;
  deck.cards.push({ dbfId: wildOnly.dbfId, count: 1 });
  const std = validateBuilderDeck(deck, lookup);
  assert.ok(std.errors.some((e) => e.code === "card_set_illegal" && e.dbfId === wildOnly.dbfId));
  assert.ok(std.illegalMainDbfIds.includes(wildOnly.dbfId));
  const wild = validateBuilderDeck({ ...deck, format: 1 }, lookup);
  assert.equal(wild.valid, true, JSON.stringify(wild.errors));
});

test("Renathal expands target to 40 and reverts to 30 with over-size warning when removed", () => {
  const filler = makeFiller();
  // Extra 5 distinct filler cards to reach 40.
  const extra = [];
  for (let i = 0; i < 5; i++) {
    const dbfId = 9300 + i;
    extra.push(card({ dbfId, cardId: `EXTRA_${dbfId}`, name: `额外卡 ${i}`, set: "CORE", cost: 7 }));
  }
  const renathal = card({
    dbfId: 79767,
    cardId: "REV_018",
    name: "雷纳索尔王子",
    cost: 3,
    cardClass: "NEUTRAL",
    rarity: "LEGENDARY",
    cardType: "MINION",
    set: "REVENDRETH",
    attack: 3,
    health: 4,
  });
  const lookup = makeLookup([...filler, ...extra, renathal]);

  // 30-card deck with Renathal -> under 40.
  const short = deck30(filler);
  short.cards[0].count = 1;
  short.cards.push({ dbfId: renathal.dbfId, count: 1 });
  assert.equal(deckHasRenathal(short.cards, lookup), true);
  assert.equal(targetDeckSize(short.cards, lookup), 40);
  const shortRes = validateBuilderDeck({ ...short, format: 1 }, lookup);
  assert.equal(shortRes.totalCards, 30);
  assert.equal(shortRes.targetSize, 40);
  assert.ok(shortRes.errors.some((e) => e.code === "deck_size_under" && e.message.includes("40")));

  // 40 cards in wild -> valid.
  const valid = {
    heroClass: "MAGE",
    format: 1,
    cards: [
      { dbfId: filler[0].dbfId, count: 1 },
      ...filler.slice(1).map((c) => ({ dbfId: c.dbfId, count: 2 })),
      ...extra.map((c) => ({ dbfId: c.dbfId, count: 2 })),
      { dbfId: renathal.dbfId, count: 1 },
    ],
  };
  assert.equal(valid.cards.reduce((s, c) => s + c.count, 0), 40);
  const okWild = validateBuilderDeck(valid, lookup);
  assert.equal(okWild.valid, true, JSON.stringify(okWild.errors));
  assert.equal(okWild.targetSize, 40);

  // Standard mode flags Renathal as illegal (REVENDRETH is wild-only).
  const std = validateBuilderDeck({ ...valid, format: 2 }, lookup);
  assert.ok(std.errors.some((e) => e.code === "card_set_illegal" && e.dbfId === renathal.dbfId));

  // Removing Renathal leaves 39 cards in a 30-target deck -> clear over-size message.
  const removedCards = valid.cards.filter((c) => c.dbfId !== renathal.dbfId);
  const removed = validateBuilderDeck({ heroClass: "MAGE", format: 1, cards: removedCards }, lookup);
  assert.equal(removed.totalCards, 39);
  assert.equal(removed.targetSize, 30);
  assert.ok(removed.errors.some((e) => e.code === "deck_size_over" && e.message.includes("雷纳索尔已移除")));
});

test("Death Knight rune rules use per-dimension maximum across main and ETC sideboard", () => {
  const filler = makeFiller(58400, "DEATHKNIGHT");
  const blood2 = card({
    dbfId: 9410,
    cardId: "DK_2B",
    name: "双血卡",
    cardClass: "DEATHKNIGHT",
    rarity: "RARE",
    runeCost: { blood: 2, frost: 0, unholy: 0 },
  });
  const frost2 = card({
    dbfId: 9411,
    cardId: "DK_2F",
    name: "双冰卡",
    cardClass: "DEATHKNIGHT",
    rarity: "RARE",
    runeCost: { blood: 0, frost: 2, unholy: 0 },
  });
  const frost1 = card({
    dbfId: 9412,
    cardId: "DK_1F",
    name: "单冰卡",
    cardClass: "DEATHKNIGHT",
    runeCost: { blood: 0, frost: 1, unholy: 0 },
  });
  const blood3 = card({
    dbfId: 9413,
    cardId: "DK_3B",
    name: "三血卡",
    cardClass: "DEATHKNIGHT",
    rarity: "RARE",
    runeCost: { blood: 3, frost: 0, unholy: 0 },
  });
  const etc = card({
    dbfId: ETC_DBF_ID,
    cardId: "ETC_080",
    name: "乐队经理精英牛头人酋长",
    cardClass: "NEUTRAL",
    rarity: "LEGENDARY",
    cardType: "MINION",
    cost: 4,
    attack: 4,
    health: 4,
  });
  const sbCards = [1, 2, 3].map((i) =>
    card({
      dbfId: 9420 + i,
      cardId: `SB_${i}`,
      name: `备牌 ${i}`,
      cardClass: "DEATHKNIGHT",
    })
  );
  const lookup = makeLookup([...filler, blood2, frost2, frost1, blood3, etc, ...sbCards]);

  const base = deck30(filler, "DEATHKNIGHT", 2);
  // 2 blood + 2 frost = 4 > 3 -> invalid.
  base.cards[0].count = 1;
  base.cards[1].count = 1;
  base.cards.push({ dbfId: blood2.dbfId, count: 1 });
  base.cards.push({ dbfId: frost2.dbfId, count: 1 });
  const bad = validateBuilderDeck(base, lookup);
  assert.deepEqual(bad.runes, { blood: 2, frost: 2, unholy: 0 });
  assert.equal(bad.runeTotal, 4);
  assert.ok(bad.errors.some((e) => e.code === "dk_runes_exceed"));
  assert.equal(computeDeckRunes(base.cards, lookup).blood, 2);

  // 2 blood + 1 frost = 3 -> valid.
  const okDeck = {
    heroClass: "DEATHKNIGHT",
    format: 2,
    cards: [
      ...base.cards.filter((c) => c.dbfId !== frost2.dbfId),
      { dbfId: frost1.dbfId, count: 1 },
    ],
  };
  const ok = validateBuilderDeck(okDeck, lookup);
  assert.deepEqual(ok.runes, { blood: 2, frost: 1, unholy: 0 });
  assert.equal(ok.valid, true, JSON.stringify(ok.errors));

  // Multiple copies of the same rune card do not multiply rune requirements (max semantics).
  const twoBloodCopies = {
    heroClass: "DEATHKNIGHT",
    format: 2,
    cards: [
      ...filler.slice(0, 14).map((c) => ({ dbfId: c.dbfId, count: 2 })),
      { dbfId: blood2.dbfId, count: 2 },
      { dbfId: frost1.dbfId, count: 2 },
    ],
  };
  // 14*2 + 2 + 2 = 32 -> shrink two fillers to make 30.
  twoBloodCopies.cards[0].count = 1;
  twoBloodCopies.cards[1].count = 1;
  const maxRes = validateBuilderDeck(twoBloodCopies, lookup);
  assert.equal(maxRes.totalCards, 30);
  assert.deepEqual(maxRes.runes, { blood: 2, frost: 1, unholy: 0 });
  assert.equal(maxRes.valid, true, JSON.stringify(maxRes.errors));

  // ETC sideboard rune counts: 3 blood in band + main 2 blood / 1 frost -> blood 3 + frost 1 = 4.
  const withBand = {
    heroClass: "DEATHKNIGHT",
    format: 2,
    cards: [
      ...filler.slice(0, 13).map((c) => ({ dbfId: c.dbfId, count: 2 })),
      { dbfId: filler[13].dbfId, count: 1 },
      { dbfId: blood2.dbfId, count: 1 },
      { dbfId: frost1.dbfId, count: 1 },
      { dbfId: etc.dbfId, count: 1 },
      { dbfId: blood3.dbfId, count: 1, sideboardOwner: ETCDBF() },
      { dbfId: sbCards[0].dbfId, count: 1, sideboardOwner: ETCDBF() },
      { dbfId: sbCards[1].dbfId, count: 1, sideboardOwner: ETCDBF() },
    ],
  };
  assert.equal(withBand.cards.filter((c) => !c.sideboardOwner).reduce((s, c) => s + c.count, 0), 30);
  const bandRes = validateBuilderDeck(withBand, lookup);
  assert.deepEqual(bandRes.runes, { blood: 3, frost: 1, unholy: 0 });
  assert.ok(bandRes.errors.some((e) => e.code === "dk_runes_exceed"));

  // Candidate blocking: after 2 blood, a 2-frost card conflicts; after 3 blood, any frost/unholy conflicts.
  const afterBlood2 = {
    heroClass: "DEATHKNIGHT",
    format: 2,
    cards: [
      { dbfId: blood2.dbfId, count: 1 },
      ...filler.slice(0, 14).map((c) => ({ dbfId: c.dbfId, count: 2 })),
      { dbfId: sbCards[0].dbfId, count: 1 },
    ],
  };
  assert.equal(afterBlood2.cards.filter((c) => !c.sideboardOwner).reduce((s, c) => s + c.count, 0), 30);
  assert.match(getMainAddBlockReason(afterBlood2, frost2, lookup) ?? "", /符文冲突/);
  assert.equal(getMainAddBlockReason(afterBlood2, frost1, lookup), null);
  const afterBlood3 = {
    heroClass: "DEATHKNIGHT",
    format: 2,
    cards: [{ dbfId: blood3.dbfId, count: 1 }],
  };
  assert.match(getMainAddBlockReason(afterBlood3, frost1, lookup) ?? "", /符文冲突/);
  assert.match(getMainAddBlockReason(afterBlood3, frost2, lookup) ?? "", /符文冲突/);
  assert.equal(getMainAddBlockReason(afterBlood3, blood2, lookup), null);
});

function ETCDBF() {
  return ETC_DBF_ID;
}

test("ETC band sideboard rules: size, distinctness, nested owners and orphans", () => {
  const filler = makeFiller(9500);
  const etc = card({
    dbfId: ETC_DBF_ID,
    cardId: "ETC_080",
    name: "乐队经理精英牛头人酋长",
    cardClass: "NEUTRAL",
    rarity: "LEGENDARY",
    cardType: "MINION",
    cost: 4,
    attack: 4,
    health: 4,
  });
  const zilliax = card({
    dbfId: ZILLIAX_DBF_ID,
    cardId: "TOY_330",
    name: "奇利亚斯豪华版3000型",
    cardClass: "NEUTRAL",
    rarity: "LEGENDARY",
    cardType: "MINION",
    set: "WHIZBANGS_WORKSHOP",
    cost: 0,
    attack: 0,
    health: 0,
  });
  const sb = [1, 2, 3, 4, 5].map((i) =>
    card({ dbfId: 9600 + i, cardId: `SB_${i}`, name: `备牌 ${i}`, cost: i })
  );
  const wildSb = card({
    dbfId: 9610,
    cardId: "SB_WILD",
    name: "狂野备牌",
    set: "LEGACY",
    cost: 1,
  });
  const module = card({
    dbfId: 104944,
    cardId: "TOY_330t92",
    name: "递归模块",
    cardClass: "NEUTRAL",
    cardType: "MINION",
    set: "WHIZBANGS_WORKSHOP",
    cost: 1,
    attack: 1,
    health: 1,
    collectible: false,
  });
  assert.equal(isZilliaxModuleCard(module), true);
  const lookup = makeLookup([...filler, etc, zilliax, ...sb, wildSb, module]);

  // 30-card mainboard: 14 filler pairs (28) + ETC (1) + sb[0] (1).
  const baseCards = [
    ...filler.slice(0, 14).map((c) => ({ dbfId: c.dbfId, count: 2 })),
    { dbfId: etc.dbfId, count: 1 },
    { dbfId: sb[0].dbfId, count: 1 },
  ];
  const base = { heroClass: "MAGE", format: 1, cards: baseCards };
  const withSide = (entries) => ({
    ...base,
    cards: [...baseCards, ...entries.map((dbfId) => ({ dbfId, count: 1, sideboardOwner: ETC_DBF_ID }))],
  });

  // Missing sideboard entirely -> size 0 error.
  assert.ok(validateBuilderDeck(base, lookup).errors.some((e) => e.code === "etc_sideboard_size" && e.message.includes("当前 0 张")));

  // Only 2 sideboard cards -> size error.
  const two = validateBuilderDeck(withSide([sb[1].dbfId, sb[2].dbfId]), lookup);
  assert.ok(two.errors.some((e) => e.code === "etc_sideboard_size" && e.message.includes("当前 2 张")));

  // 3 distinct legal cards -> valid.
  const goodDeck = withSide([sb[1].dbfId, sb[2].dbfId, sb[3].dbfId]);
  const good = validateBuilderDeck(goodDeck, lookup);
  assert.equal(good.valid, true, JSON.stringify(good.errors));
  assert.equal(good.etcCards.length, 3);

  // Same card 3 times -> sideboard_card_count error.
  const dup = validateBuilderDeck(
    {
      ...base,
      cards: [
        ...baseCards,
        { dbfId: sb[1].dbfId, count: 1, sideboardOwner: ETC_DBF_ID },
        { dbfId: sb[2].dbfId, count: 2, sideboardOwner: ETC_DBF_ID },
      ],
    },
    lookup
  );
  assert.ok(dup.errors.some((e) => e.code === "sideboard_card_count"));

  // Nested owner (ETC itself) -> rejected.
  const nested = validateBuilderDeck(withSide([etc.dbfId, sb[1].dbfId, sb[2].dbfId]), lookup);
  assert.ok(nested.errors.some((e) => e.code === "sideboard_nested_owner"));

  // Zilliax module token inside band -> rejected.
  const moduleInBand = validateBuilderDeck(withSide([module.dbfId, sb[1].dbfId, sb[2].dbfId]), lookup);
  assert.ok(moduleInBand.errors.some((e) => e.code === "sideboard_module_token"));

  // Wild-only card in standard band -> set illegal; in wild it is fine.
  const wildBand = withSide([wildSb.dbfId, sb[1].dbfId, sb[2].dbfId]);
  assert.ok(validateBuilderDeck({ ...wildBand, format: 2 }, lookup).errors.some((e) => e.code === "card_set_illegal" && e.dbfId === wildSb.dbfId));

  // Orphan sideboard (owner removed from main).
  const orphan = validateBuilderDeck(
    {
      heroClass: "MAGE",
      format: 1,
      cards: [
        ...filler.slice(0, 15).map((c) => ({ dbfId: c.dbfId, count: 2 })),
        { dbfId: sb[0].dbfId, count: 1, sideboardOwner: ETC_DBF_ID },
      ],
    },
    lookup
  );
  assert.ok(orphan.errors.some((e) => e.code === "orphan_sideboard" && e.ownerDbfId === ETC_DBF_ID));
  assert.deepEqual(orphan.orphanOwners, [ETC_DBF_ID]);

  // Unsupported sideboard owner (normal main card).
  const unsupported = validateBuilderDeck(
    {
      ...base,
      cards: [
        ...baseCards,
        { dbfId: sb[1].dbfId, count: 1, sideboardOwner: filler[0].dbfId },
        { dbfId: sb[2].dbfId, count: 1, sideboardOwner: ETC_DBF_ID },
        { dbfId: sb[3].dbfId, count: 1, sideboardOwner: ETC_DBF_ID },
      ],
    },
    lookup
  );
  assert.ok(unsupported.errors.some((e) => e.code === "unsupported_sideboard_owner"));

  // Candidate blocks for ETC picker.
  assert.match(getEtcAddBlockReason(goodDeck, sb[4], lookup) ?? "", /已满/);
  assert.match(getEtcAddBlockReason(goodDeck, sb[1], lookup) ?? "", /已加入/);
  assert.match(getEtcAddBlockReason(base, etc, lookup) ?? "", /备牌拥有者/);
  assert.match(getEtcAddBlockReason(base, module, lookup) ?? "", /奇利亚斯模块/);
  assert.equal(getEtcAddBlockReason(base, sb[1], lookup), null);
});

test("Zilliax modules accept non-collectible tokens and enforce 2 distinct modules", () => {
  const filler = makeFiller(9700);
  const zilliax = card({
    dbfId: ZILLIAX_DBF_ID,
    cardId: "TOY_330",
    name: "奇利亚斯豪华版3000型",
    cardClass: "NEUTRAL",
    rarity: "LEGENDARY",
    cardType: "MINION",
    set: "WHIZBANGS_WORKSHOP",
    cost: 0,
    attack: 0,
    health: 0,
  });
  const modules = [
    card({ dbfId: 104944, cardId: "TOY_330t92", name: "递归模块", cardClass: "NEUTRAL", cardType: "MINION", set: "WHIZBANGS_WORKSHOP", cost: 1, attack: 1, health: 1, collectible: false }),
    card({ dbfId: 104945, cardId: "TOY_330t93", name: "失控模块", cardClass: "NEUTRAL", cardType: "MINION", set: "WHIZBANGS_WORKSHOP", cost: 2, attack: 4, health: 4, collectible: false }),
    card({ dbfId: 104946, cardId: "TOY_330t94", name: "能量模块", cardClass: "NEUTRAL", cardType: "MINION", set: "WHIZBANGS_WORKSHOP", cost: 2, attack: 1, health: 3, collectible: false }),
  ];
  const placeholderToken = card({
    dbfId: 110440,
    cardId: "TOY_330t5",
    name: "奇利亚斯豪华版3000型",
    cardClass: "NEUTRAL",
    cardType: "MINION",
    set: "WHIZBANGS_WORKSHOP",
    cost: 0,
    attack: 0,
    health: 0,
    collectible: false,
  });
  const normalCard = card({ dbfId: 9710, cardId: "NORMAL", name: "普通卡" });
  const lookup = makeLookup([...filler, zilliax, ...modules, placeholderToken, normalCard]);

  const mainCards = [
    ...filler.slice(0, 14).map((c) => ({ dbfId: c.dbfId, count: 2 })),
    { dbfId: filler[14].dbfId, count: 1 },
    { dbfId: zilliax.dbfId, count: 1 },
  ];
  // Missing modules -> size 0 error.
  const none = validateBuilderDeck({ heroClass: "MAGE", format: 1, cards: mainCards }, lookup);
  assert.ok(none.errors.some((e) => e.code === "zilliax_module_size" && e.message.includes("当前 0 个")));

  // One module -> size 1 error.
  const one = validateBuilderDeck(
    {
      heroClass: "MAGE",
      format: 1,
      cards: [...mainCards, { dbfId: modules[0].dbfId, count: 1, sideboardOwner: ZILLIAX_DBF_ID }],
    },
    lookup
  );
  assert.ok(one.errors.some((e) => e.code === "zilliax_module_size" && e.message.includes("当前 1 个")));

  // Two valid non-collectible modules -> valid (no card_not_collectible false positive).
  const two = {
    heroClass: "MAGE",
    format: 1,
    cards: [
      ...mainCards,
      { dbfId: modules[0].dbfId, count: 1, sideboardOwner: ZILLIAX_DBF_ID },
      { dbfId: modules[1].dbfId, count: 1, sideboardOwner: ZILLIAX_DBF_ID },
    ],
  };
  const ok = validateBuilderDeck(two, lookup);
  assert.equal(ok.valid, true, JSON.stringify(ok.errors));
  assert.equal(ok.zilliaxModules.length, 2);

  // Invalid module (normal card / zero-stat placeholder) -> rejected.
  for (const badCard of [normalCard, placeholderToken]) {
    const bad = validateBuilderDeck(
      {
        heroClass: "MAGE",
        format: 1,
        cards: [
          ...mainCards,
          { dbfId: modules[0].dbfId, count: 1, sideboardOwner: ZILLIAX_DBF_ID },
          { dbfId: badCard.dbfId, count: 1, sideboardOwner: ZILLIAX_DBF_ID },
        ],
      },
      lookup
    );
    assert.ok(bad.errors.some((e) => e.code === "zilliax_invalid_module" && e.dbfId === badCard.dbfId));
  }

  // Duplicate module -> count must be 1.
  const dup = validateBuilderDeck(
    {
      heroClass: "MAGE",
      format: 1,
      cards: [...mainCards, { dbfId: modules[0].dbfId, count: 2, sideboardOwner: ZILLIAX_DBF_ID }],
    },
    lookup
  );
  assert.ok(dup.errors.some((e) => e.code === "sideboard_card_count"));

  // Toggle helper keeps at most 2 modules and toggles off.
  let cards = [
    ...mainCards,
    { dbfId: modules[0].dbfId, count: 1, sideboardOwner: ZILLIAX_DBF_ID },
  ];
  cards = toggleZilliaxModule(cards, ZILLIAX_DBF_ID, modules[1].dbfId);
  assert.equal(cards.filter((c) => c.sideboardOwner === ZILLIAX_DBF_ID).length, 2);
  cards = toggleZilliaxModule(cards, ZILLIAX_DBF_ID, modules[2].dbfId);
  assert.equal(cards.filter((c) => c.sideboardOwner === ZILLIAX_DBF_ID).length, 2);
  assert.equal(cards.some((c) => c.dbfId === modules[2].dbfId), false);
  cards = toggleZilliaxModule(cards, ZILLIAX_DBF_ID, modules[0].dbfId);
  assert.deepEqual(
    cards.filter((c) => c.sideboardOwner === ZILLIAX_DBF_ID).map((c) => c.dbfId),
    [modules[1].dbfId]
  );
});

test("cascade removal clears ETC and Zilliax sideboards in frontend helpers", () => {
  const etc = card({ dbfId: ETC_DBF_ID, cardId: "ETC_080", name: "牛头人", rarity: "LEGENDARY", cardClass: "NEUTRAL", cardType: "MINION", cost: 4 });
  const zilliax = card({ dbfId: ZILLIAX_DBF_ID, cardId: "TOY_330", name: "奇利亚斯", rarity: "LEGENDARY", cardClass: "NEUTRAL", cardType: "MINION", set: "WHIZBANGS_WORKSHOP", cost: 0 });
  const cb1 = card({ dbfId: 9801, name: "备牌1" });
  const cb2 = card({ dbfId: 9802, name: "备牌2" });
  let cards = [
    { dbfId: etc.dbfId, count: 1, sideboardOwner: null },
    { dbfId: zilliax.dbfId, count: 1, sideboardOwner: null },
    { dbfId: cb1.dbfId, count: 1, sideboardOwner: ETC_DBF_ID },
    { dbfId: cb2.dbfId, count: 1, sideboardOwner: ETC_DBF_ID },
    { dbfId: 104944, count: 1, sideboardOwner: ZILLIAX_DBF_ID },
  ];
  // Removing one ETC copy (count 1 -> 0) clears its sideboard.
  cards = removeCardFromMain(cards, etc.dbfId);
  assert.equal(cards.some((c) => c.sideboardOwner === ETC_DBF_ID), false);
  assert.equal(cards.filter((c) => c.sideboardOwner === ZILLIAX_DBF_ID).length, 1);
  // setMainCardCount(0) also cascades.
  cards = setMainCardCount(cards, zilliax.dbfId, 0);
  assert.equal(cards.some((c) => c.sideboardOwner === ZILLIAX_DBF_ID), false);
  // Non-owner remove does not drop unrelated sideboards.
  let cards2 = [
    { dbfId: etc.dbfId, count: 1, sideboardOwner: null },
    { dbfId: cb1.dbfId, count: 2, sideboardOwner: null },
    { dbfId: cb2.dbfId, count: 1, sideboardOwner: ETC_DBF_ID },
  ];
  cards2 = removeCardFromMain(cards2, cb1.dbfId);
  assert.equal(cards2.find((c) => c.dbfId === cb1.dbfId).count, 1);
  assert.equal(cards2.some((c) => c.sideboardOwner === ETC_DBF_ID), true);
  // Add helpers.
  let added = addCardToMain([], etc);
  added = addCardToMain(added, etc); // legendary keeps 1
  assert.equal(added.find((c) => c.dbfId === etc.dbfId).count, 1);
  added = addEtcSideboardCard(added, cb1.dbfId, ETC_DBF_ID);
  added = addEtcSideboardCard(added, cb1.dbfId, ETC_DBF_ID);
  assert.equal(added.filter((c) => c.sideboardOwner === ETC_DBF_ID).length, 1);
  added = removeSideboardCard(added, cb1.dbfId, ETC_DBF_ID);
  assert.equal(added.some((c) => c.sideboardOwner === ETC_DBF_ID), false);
});

test("one-click illegal removal clears wild-only cards and cascades orphan sideboards", () => {
  const filler = makeFiller(9900);
  const wildCard = card({ dbfId: 9950, cardId: "WILD_CARD", name: "狂野卡", set: "LEGACY", cost: 1 });
  const etcWild = card({
    dbfId: ETC_DBF_ID,
    cardId: "ETC_080",
    name: "牛头人",
    cardClass: "NEUTRAL",
    rarity: "LEGENDARY",
    cardType: "MINION",
    set: "BATTLE_OF_THE_BANDS",
    cost: 4,
  });
  const bandWild = [1, 2, 3].map((i) =>
    card({ dbfId: 9960 + i, cardId: `BAND_${i}`, name: `乐队 ${i}`, set: "LEGACY", cost: i })
  );
  const wildOnlyOwner = card({
    dbfId: 9969,
    cardId: "WILD_OWNER",
    name: "狂野拥有者",
    cardClass: "NEUTRAL",
    rarity: "LEGENDARY",
    cardType: "MINION",
    set: "LEGACY",
    cost: 5,
  });
  const lookup = makeLookup([...filler, wildCard, etcWild, ...bandWild, wildOnlyOwner]);

  // Standard deck containing wild cards (loaded from a wild deck after switching format).
  const deck = {
    heroClass: "MAGE",
    format: 2,
    cards: [
      ...filler.slice(0, 13).map((c) => ({ dbfId: c.dbfId, count: 2 })),
      { dbfId: wildCard.dbfId, count: 2 },
      { dbfId: etcWild.dbfId, count: 1 },
      { dbfId: wildOnlyOwner.dbfId, count: 1 },
      { dbfId: bandWild[0].dbfId, count: 1, sideboardOwner: ETC_DBF_ID },
      { dbfId: bandWild[1].dbfId, count: 1, sideboardOwner: ETC_DBF_ID },
      { dbfId: bandWild[2].dbfId, count: 1, sideboardOwner: ETC_DBF_ID },
      { dbfId: bandWild[0].dbfId, count: 1, sideboardOwner: 9969 },
    ],
  };
  const before = validateBuilderDeck(deck, lookup);
  assert.ok(before.errors.some((e) => e.code === "card_set_illegal" && e.dbfId === wildCard.dbfId));

  const cleaned = removeIllegalCards(deck, lookup);
  assert.equal(cleaned.some((c) => c.dbfId === wildCard.dbfId), false);
  assert.equal(cleaned.some((c) => c.dbfId === 9969), false);
  // ETC itself is wild-only so it is removed too and its sideboard cascades away.
  assert.equal(cleaned.some((c) => c.dbfId === ETC_DBF_ID), false);
  assert.equal(cleaned.some((c) => c.sideboardOwner != null), false);
  // Legal main cards remain.
  assert.equal(cleaned.filter((c) => c.sideboardOwner == null).reduce((s, c) => s + c.count, 0), 26);

  // normalizeBuilderCards aggregates duplicates and drops zero counts.
  const normalized = normalizeBuilderCards([
    { dbfId: 1, count: 1, sideboardOwner: null },
    { dbfId: 1, count: 1, sideboardOwner: null },
    { dbfId: 2, count: 0, sideboardOwner: null },
    { dbfId: 3, count: 1, sideboardOwner: ETC_DBF_ID },
  ]);
  assert.deepEqual(normalized, [
    { dbfId: 1, count: 2, sideboardOwner: null },
    { dbfId: 3, count: 1, sideboardOwner: ETC_DBF_ID },
  ]);
});

test("Zilliax module lookup metadata survives detail loading merge/reset races", () => {
  const filler = makeFiller(7100);
  const zilliax = card({
    dbfId: ZILLIAX_DBF_ID,
    cardId: "TOY_330",
    name: "奇利亚斯豪华版3000型",
    cardClass: "NEUTRAL",
    rarity: "LEGENDARY",
    cardType: "MINION",
    set: "WHIZBANGS_WORKSHOP",
    cost: 0,
    attack: 0,
    health: 0,
  });
  const modules = [
    { dbfId: 104944, cardId: "TOY_330t92", name: "递归模块", cost: 1, attack: 1, health: 1, text: "亡语" },
    { dbfId: 104945, cardId: "TOY_330t93", name: "失控模块", cost: 2, attack: 4, health: 4, text: "结束" },
  ];
  const moduleInfos = modules.map((m) => zilliaxModuleCardInfo(m));
  for (const info of moduleInfos) {
    assert.equal(isZilliaxModuleCard(info), true);
    assert.equal(info.collectible, false);
  }

  // Case 1: getDeckBuilderMeta resolved first, then resolveDeckDetail merges into prev.
  const metaLookup = mergeBuilderLookup(new Map(), moduleInfos);
  assert.equal(metaLookup.has(104944), true);
  assert.equal(metaLookup.has(104945), true);
  const detailInfos = [
    ...filler.slice(0, 14).map((c) => c),
    zilliax,
    card({ dbfId: 6399, cardId: "OLD_DECK_CARD", name: "旧卡组卡", cardClass: "HUNTER" }),
  ];
  // Simulate editor loading an existing deck with reset: old unrelated metadata is dropped,
  // but the Zilliax module metadata table must never be lost.
  const afterDetail = mergeBuilderLookup(metaLookup, detailInfos, { reset: true });
  assert.equal(afterDetail.has(104944), true);
  assert.equal(afterDetail.has(104945), true);
  assert.equal(afterDetail.get(104944).name, "递归模块");
  assert.equal(afterDetail.has(zilliax.dbfId), true);
  assert.equal(afterDetail.has(6399), true);

  // Case 2: detail loads BEFORE meta; merging meta afterwards keeps both sides.
  const detailOnly = mergeBuilderLookup(new Map(), detailInfos);
  const afterMeta = mergeBuilderLookup(detailOnly, moduleInfos);
  assert.equal(afterMeta.has(104944), true);
  assert.equal(afterMeta.has(104945), true);
  assert.equal(afterMeta.has(zilliax.dbfId), true);

  // Reset on a second deck without meta loaded still preserves module entries from prev.
  const secondDeckReset = mergeBuilderLookup(afterMeta, [filler[0]], { reset: true });
  assert.equal(secondDeckReset.has(104944), true);
  assert.equal(secondDeckReset.has(filler[0].dbfId), true);
  assert.equal(secondDeckReset.has(zilliax.dbfId), false);

  // Selecting a module writes its info into lookup so validation has metadata.
  const toggleLookup = mergeBuilderLookup(new Map(), [zilliaxModuleCardInfo(modules[1])]);
  let cards = [
    { dbfId: zilliax.dbfId, count: 1, sideboardOwner: null },
    { dbfId: 104944, count: 1, sideboardOwner: ZILLIAX_DBF_ID },
  ];
  cards = toggleZilliaxModule(cards, ZILLIAX_DBF_ID, 104945, 2);
  assert.equal(toggleLookup.has(104945), true);
  assert.equal(isZilliaxModuleCard(toggleLookup.get(104945)), true);
  assert.equal(cards.filter((c) => c.sideboardOwner === ZILLIAX_DBF_ID).length, 2);

  // Full deck validation succeeds when module metadata is in lookup, and would fail
  // with card_missing if the race dropped the module definitions.
  const mainCards = [
    ...filler.slice(0, 14).map((c) => ({ dbfId: c.dbfId, count: 2 })),
    { dbfId: filler[14].dbfId, count: 1 },
    { dbfId: zilliax.dbfId, count: 1 },
  ];
  const fullCards = [
    ...mainCards,
    { dbfId: 104944, count: 1, sideboardOwner: ZILLIAX_DBF_ID },
    { dbfId: 104945, count: 1, sideboardOwner: ZILLIAX_DBF_ID },
  ];
  const fullLookup = mergeBuilderLookup(
    new Map(),
    [zilliax, ...filler, ...moduleInfos]
  );
  const ok = validateBuilderDeck({ heroClass: "MAGE", format: 1, cards: fullCards }, fullLookup);
  assert.equal(ok.valid, true, JSON.stringify(ok.errors));
  const missingLookup = new Map([zilliax, ...filler].map((c) => [c.dbfId, c]));
  const bad = validateBuilderDeck({ heroClass: "MAGE", format: 1, cards: fullCards }, missingLookup);
  assert.ok(bad.errors.some((e) => e.code === "card_missing"));
});

test("hero cards are allowed while starter default hero portraits are rejected", () => {
  const filler = makeFiller(6300, "WARLOCK");
  const heroCard = card({
    dbfId: 6390,
    cardId: "CORE_EX1_323",
    name: "加拉克苏斯大王",
    cardClass: "WARLOCK",
    rarity: "LEGENDARY",
    cardType: "HERO",
    cost: 8,
    text: "战吼：装备一把3/8的武器。",
  });
  const starterHero = card({
    dbfId: 6391,
    cardId: "HERO_08",
    name: "吉安娜",
    cardClass: "MAGE",
    rarity: "FREE",
    cardType: "HERO",
    cost: 0,
    text: "",
  });
  const lookup = makeLookup([...filler, heroCard, starterHero]);
  const state = { heroClass: "WARLOCK", format: 2, cards: [] };
  assert.equal(getMainAddBlockReason(state, heroCard, lookup), null);
  assert.match(getMainAddBlockReason(state, starterHero, lookup) ?? "", /默认英雄头像/);
  const deck = deck30(filler, "WARLOCK", 2);
  deck.cards[0].count = 1;
  deck.cards.push({ dbfId: heroCard.dbfId, count: 1 });
  const result = validateBuilderDeck(deck, lookup);
  assert.equal(result.valid, true, JSON.stringify(result.errors));
});

test("removeIllegalCards clears sideboards under unsupported owners", () => {
  const filler = makeFiller(6800);
  const lookup = makeLookup(filler);
  const deck = {
    heroClass: "MAGE",
    format: 2,
    cards: [
      ...filler.map((c) => ({ dbfId: c.dbfId, count: 2, sideboardOwner: null })),
      { dbfId: filler[1].dbfId, count: 1, sideboardOwner: filler[0].dbfId },
    ],
  };
  const before = validateBuilderDeck(deck, lookup);
  assert.equal(before.valid, false);
  assert.ok(before.errors.some((e) => e.code === "unsupported_sideboard_owner" && e.ownerDbfId === filler[0].dbfId));
  const cleaned = removeIllegalCards(deck, lookup);
  assert.equal(cleaned.some((c) => c.sideboardOwner === filler[0].dbfId), false);
  // Mainboard 30 cards remain intact.
  assert.equal(cleaned.filter((c) => c.sideboardOwner == null).reduce((s, c) => s + c.count, 0), 30);
  assert.equal(cleaned.some((c) => c.dbfId === filler[0].dbfId && c.sideboardOwner == null), true);
  const after = validateBuilderDeck({ ...deck, cards: cleaned }, lookup);
  assert.equal(after.valid, true, JSON.stringify(after.errors));
});

test("candidate blocking for mainboard covers copies, format, class and runes", () => {
  const filler = makeFiller(6100);
  const renathal = card({
    dbfId: 79767,
    cardId: "REV_018",
    name: "雷纳索尔王子",
    class: "NEUTRAL",
    cardClass: "NEUTRAL",
    rarity: "LEGENDARY",
    cardType: "MINION",
    set: "REVENDRETH",
    cost: 3,
    attack: 3,
    health: 4,
  });
  const legend = card({ dbfId: 6001, cardId: "LEG", name: "传说", rarity: "LEGENDARY", cardType: "MINION" });
  const useRune = card({
    dbfId: 6002,
    cardId: "DK_RUNE",
    name: "符文卡",
    cardClass: "DEATHKNIGHT",
    runeCost: { blood: 1, frost: 1, unholy: 1 },
  });
  const lookup = makeLookup([...filler, renathal, legend, useRune]);
  const deck = deck30(filler);
  // Legendary at 1/1 cannot be added again.
  deck.cards[0].count = 1;
  deck.cards.push({ dbfId: legend.dbfId, count: 1 });
  assert.match(getMainAddBlockReason(deck, legend, lookup) ?? "", /已达张数上限（1\/1）/);
  // Normal card at 2/2 cannot be added again.
  assert.match(getMainAddBlockReason(deck, filler[1], lookup) ?? "", /已达张数上限（2\/2）/);
  // Renathal is not standard-legal under the current rotation -> blocked in standard.
  assert.match(getMainAddBlockReason(deck, renathal, lookup) ?? "", /不属于标准模式/);
  // Wrong class blocked.
  assert.match(getMainAddBlockReason({ heroClass: "MAGE", format: 2, cards: [] }, useRune, lookup) ?? "", /不属于当前职业/);
  // 40-card absolute cap.
  const big = {
    heroClass: "MAGE",
    format: 1,
    cards: filler.map((c) => ({ dbfId: c.dbfId, count: 2 })).concat([
      { dbfId: legend.dbfId, count: 1 },
    ]),
  };
  // 31 cards; add more distinct? Just check total >= 40 path with a crafted deck.
  const fullDeck = {
    heroClass: "MAGE",
    format: 1,
    cards: [
      ...filler.slice(0, 14).map((c) => ({ dbfId: c.dbfId, count: 2 })),
      { dbfId: legend.dbfId, count: 1 },
      { dbfId: renathal.dbfId, count: 1 },
      { dbfId: filler[14].dbfId, count: 2 },
      { dbfId: 7000, count: 2 },
      { dbfId: 7001, count: 2 },
      { dbfId: 7002, count: 2 },
      { dbfId: 7003, count: 2 },
      { dbfId: 7004, count: 2 },
    ],
  };
  assert.ok(fullDeck.cards.filter((c) => !c.sideboardOwner).reduce((s, c) => s + c.count, 0) >= 40);
  const extraCard = card({ dbfId: 7999, cardId: "EXTRA", name: "额外", set: "CORE" });
  const extraLookup = makeLookup([...filler, renathal, legend, useRune, extraCard]);
  assert.match(getMainAddBlockReason(fullDeck, extraCard, extraLookup) ?? "", /40 张上限/);
  void big;
});

test("Commander Beatrix sideboard rules, mutual exclusion, skin guard, cascade removal, and UI wiring", () => {
  const beatrix = card({
    dbfId: BEATRIX_DBF_ID,
    cardId: BEATRIX_CARD_ID,
    name: "指挥官碧阿崔克丝",
    cost: 4,
    cardClass: "PALADIN",
    rarity: "LEGENDARY",
    cardType: "MINION",
    set: "ESCAPEFROM_VIOLET_HOLD",
    collectible: true,
  });
  const skin1 = card({
    dbfId: 200001,
    cardId: "HERO_04bq",
    name: "高阶指挥官碧阿崔克丝",
    cost: 0,
    cardClass: "PALADIN",
    rarity: "FREE",
    cardType: "HERO",
    set: "HERO_SKINS",
    collectible: false,
  });
  const skin2 = card({
    dbfId: 200002,
    cardId: "HERO_04bw",
    name: "符文之缚碧阿崔克丝",
    cost: 0,
    cardClass: "PALADIN",
    rarity: "FREE",
    cardType: "HERO",
    set: "HERO_SKINS",
    collectible: false,
  });
  const minion2 = card({
    dbfId: 126618,
    cardId: "JAIL_394",
    name: "血色斗士",
    cost: 2,
    cardClass: "PALADIN",
    rarity: "RARE",
    cardType: "MINION",
    set: "CORE",
    collectible: true,
  });
  const minion2Reprint = card({
    dbfId: 226618,
    cardId: "CORE_JAIL_394",
    name: "血色斗士",
    cost: 2,
    cardClass: "PALADIN",
    rarity: "RARE",
    cardType: "MINION",
    set: "CORE",
    collectible: true,
  });
  const minion3 = card({
    dbfId: 200010,
    cardId: "PAL_3_MIN",
    name: "三费随从",
    cost: 3,
    cardClass: "PALADIN",
    cardType: "MINION",
    set: "CORE",
  });
  const spell2 = card({
    dbfId: 200011,
    cardId: "PAL_2_SPL",
    name: "二费法术",
    cost: 2,
    cardClass: "PALADIN",
    cardType: "SPELL",
    set: "CORE",
  });
  const fillers = Array.from({ length: 14 }, (_, i) =>
    card({
      dbfId: 9000 + i,
      cardId: `PAL_FILL_${i}`,
      name: `填充${i}`,
      cost: 2,
      cardClass: "PALADIN",
      cardType: "MINION",
      set: "CORE",
    })
  );
  const singleFiller = card({
    dbfId: 9099,
    cardId: "PAL_FILL_SINGLE",
    name: "单张填充",
    cost: 1,
    cardClass: "PALADIN",
    cardType: "MINION",
    set: "CORE",
  });
  const lookup = makeLookup([
    beatrix,
    skin1,
    skin2,
    minion2,
    minion2Reprint,
    minion3,
    spell2,
    ...fillers,
    singleFiller,
  ]);

  assert.equal(BEATRIX_SIDEBOARD_SIZE, 1);
  assert.equal(isBeatrixCard(beatrix), true);
  assert.equal(isSideboardOwnerCard(beatrix), true);
  assert.equal(isBeatrixCard(skin1), false, "HERO_04bq must never match Beatrix");
  assert.equal(isBeatrixCard(skin2), false, "HERO_04bw must never match Beatrix");
  assert.equal(isSideboardOwnerCard(skin1), false);
  assert.equal(isSideboardOwnerCard(skin2), false);

  const baseMain = [
    { dbfId: BEATRIX_DBF_ID, count: 1, sideboardOwner: null },
    ...fillers.map((f) => ({ dbfId: f.dbfId, count: 2, sideboardOwner: null })),
    { dbfId: singleFiller.dbfId, count: 1, sideboardOwner: null },
  ];

  // Valid deck with 1 2-cost minion inside Beatrix (30 main cards, sideboard excluded from cap).
  const validDeck = {
    heroClass: "PALADIN",
    format: 2,
    cards: addBeatrixSideboardCard(baseMain, minion2.dbfId, BEATRIX_DBF_ID),
  };
  const ok = validateBuilderDeck(validDeck, lookup);
  assert.equal(ok.valid, true, JSON.stringify(ok.errors));
  assert.equal(ok.totalCards, 30);
  assert.equal(ok.beatrixCards.length, 1);

  // Main add blocking when card (or CORE_ reprint) is inside Beatrix.
  assert.match(
    getMainAddBlockReason(validDeck, minion2, lookup) ?? "",
    /已放入指挥官碧阿崔克丝的「血色斗士」不能再加入主牌库/
  );
  assert.match(
    getMainAddBlockReason(validDeck, minion2Reprint, lookup) ?? "",
    /已放入指挥官碧阿崔克丝的「血色斗士」不能再加入主牌库/
  );

  // Beatrix add blocking for non-minion, non-2-cost, and mainboard conflict.
  const emptySbDeck = { heroClass: "PALADIN", format: 2, cards: baseMain };
  assert.match(getBeatrixAddBlockReason(emptySbDeck, spell2, lookup) ?? "", /随从/);
  assert.match(getBeatrixAddBlockReason(emptySbDeck, minion3, lookup) ?? "", /2 的随从/);
  assert.match(getBeatrixAddBlockReason(emptySbDeck, fillers[0], lookup) ?? "", /不能再加入主牌库/);

  // Validation errors: missing sideboard, orphan, bad cost, bad type, mainboard conflict.
  assert.ok(validateBuilderDeck(emptySbDeck, lookup).errors.some((e) => e.code === "beatrix_sideboard_size"));
  assert.ok(
    validateBuilderDeck(
      { heroClass: "PALADIN", format: 2, cards: [{ dbfId: minion2.dbfId, count: 1, sideboardOwner: BEATRIX_DBF_ID }] },
      lookup
    ).errors.some((e) => e.code === "orphan_sideboard")
  );
  assert.ok(
    validateBuilderDeck(
      { heroClass: "PALADIN", format: 2, cards: addBeatrixSideboardCard(baseMain, minion3.dbfId, BEATRIX_DBF_ID) },
      lookup
    ).errors.some((e) => e.code === "beatrix_invalid_cost")
  );
  assert.ok(
    validateBuilderDeck(
      { heroClass: "PALADIN", format: 2, cards: addBeatrixSideboardCard(baseMain, spell2.dbfId, BEATRIX_DBF_ID) },
      lookup
    ).errors.some((e) => e.code === "beatrix_not_minion")
  );
  assert.ok(
    validateBuilderDeck(
      {
        heroClass: "PALADIN",
        format: 2,
        cards: addBeatrixSideboardCard(
          [
            ...baseMain.slice(0, -1),
            { dbfId: minion2Reprint.dbfId, count: 1, sideboardOwner: null },
          ],
          minion2.dbfId,
          BEATRIX_DBF_ID
        ),
      },
      lookup
    ).errors.some((e) => e.code === "beatrix_main_conflict")
  );

  // Cascade removal clears Beatrix sideboard when Beatrix is removed from mainboard.
  const removed = removeCardFromMain(validDeck.cards, BEATRIX_DBF_ID);
  assert.equal(removed.some((c) => c.sideboardOwner === BEATRIX_DBF_ID), false);

  // DeckBuilderView wires Beatrix sideboard panel, picker target, and 2-cost minion filter.
  const viewSrc = readFileSync("src/components/DeckBuilderView.tsx", "utf8");
  assert.match(viewSrc, /pickerTarget === "beatrix"/);
  assert.match(viewSrc, /指挥官碧阿崔克丝 \(/);
  assert.match(viewSrc, /getBeatrixAddBlockReason/);
  assert.match(viewSrc, /cardTypes: \["MINION"\]/);
  assert.match(viewSrc, /costs: \[2\]/);
});
