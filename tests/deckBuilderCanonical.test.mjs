import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  buildCombinedCopyMap,
  canonicalCardKey,
  canonicalKeyForDbf,
  getEtcAddBlockReason,
  getMainAddBlockReason,
  normalizeBuilderCards,
  validateBuilderDeck,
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

const etcCard = card({
  dbfId: 90749,
  cardId: "ETC_080",
  name: "乐队经理精英牛头人酋长",
  cost: 4,
  cardClass: "NEUTRAL",
  rarity: "LEGENDARY",
  cardType: "MINION",
  set: "CORE",
  attack: 4,
  health: 4,
});
const bloodmageOriginal = card({
  dbfId: 749,
  cardId: "EX1_012",
  name: "血法师萨尔诺斯",
  cost: 2,
  cardClass: "NEUTRAL",
  rarity: "LEGENDARY",
  cardType: "MINION",
  set: "CORE",
  attack: 1,
  health: 1,
});
const bloodmageCore = card({
  dbfId: 69620,
  cardId: "CORE_EX1_012",
  name: "血法师萨尔诺斯",
  cost: 2,
  cardClass: "NEUTRAL",
  rarity: "LEGENDARY",
  cardType: "MINION",
  set: "CORE",
  attack: 1,
  health: 1,
});
const reprintOriginal = card({
  dbfId: 98001,
  cardId: "EX1_999",
  name: "重印测试卡",
  cost: 2,
  cardClass: "MAGE",
  rarity: "COMMON",
  cardType: "SPELL",
  set: "CORE",
});
const reprintCore = card({
  dbfId: 98002,
  cardId: "CORE_EX1_999",
  name: "重印测试卡",
  cost: 2,
  cardClass: "MAGE",
  rarity: "COMMON",
  cardType: "SPELL",
  set: "CORE",
});
const sbExtra1 = card({
  dbfId: 98003,
  cardId: "TEST_SB_1",
  name: "备牌一",
  cost: 1,
  cardClass: "NEUTRAL",
  rarity: "COMMON",
  cardType: "MINION",
  set: "CORE",
});
const sbExtra2 = card({
  dbfId: 98004,
  cardId: "TEST_SB_2",
  name: "备牌二",
  cost: 1,
  cardClass: "NEUTRAL",
  rarity: "COMMON",
  cardType: "MINION",
  set: "CORE",
});
const allExtra = [
  etcCard,
  bloodmageOriginal,
  bloodmageCore,
  reprintOriginal,
  reprintCore,
  sbExtra1,
  sbExtra2,
];

test("canonicalCardKey strips CORE/year prefixes only with matching identity and never merges WON_ by name", () => {
  assert.equal(
    canonicalCardKey("EX1_012", "血法师萨尔诺斯"),
    canonicalCardKey("CORE_EX1_012", "血法师萨尔诺斯")
  );
  assert.equal(
    canonicalCardKey("Core_CS2_200", "石拳食人魔"),
    canonicalCardKey("CS2_200", "石拳食人魔")
  );
  assert.equal(
    canonicalCardKey("CORE_EDR_004_2026", "迅猛龙先锋"),
    canonicalCardKey("CORE_EDR_004", "迅猛龙先锋")
  );
  // Same stripped ID but different card names must never be merged.
  assert.notEqual(
    canonicalCardKey("CORE_EDR_001", "呓语魔橱"),
    canonicalCardKey("EDR_001", "满怀希望的树妖")
  );
  // WON_ reprints have unrelated IDs and must not be merged by translated name alone.
  assert.notEqual(
    canonicalCardKey("WON_341", "炎枪术"),
    canonicalCardKey("AT_001", "炎枪术")
  );
  assert.equal(canonicalCardKey("EX1_012", "血法师萨尔诺斯"), "EX1_012|血法师萨尔诺斯");
  assert.equal(canonicalCardKey("DBF_12345", "ignored"), "DBF_12345");
});

test("main and ETC share the combined copy limit in both directions", () => {
  const filler = makeFiller(2000, "MAGE");
  const lookup = makeLookup([...filler, ...allExtra]);
  // Legendary main 1 + same legendary in ETC -> blocked when adding either direction.
  const deckLegendMain = {
    heroClass: "MAGE",
    format: 2,
    cards: [
      ...filler.slice(0, 14).map((c) => ({ dbfId: c.dbfId, count: 2 })),
      { dbfId: 90749, count: 1 },
      { dbfId: 749, count: 1 },
    ],
  };
  // (30 cards total: 28 filler + ETC + legendary)
  assert.equal(deckLegendMain.cards.reduce((s, c) => s + c.count, 0), 30);
  assert.match(
    getEtcAddBlockReason(deckLegendMain, bloodmageCore, lookup) ?? "",
    /主牌与乐队备牌合计已达张数上限（1\/1）/
  );
  const deckLegendEtc = {
    heroClass: "MAGE",
    format: 2,
    cards: [
      ...filler.slice(0, 14).map((c) => ({ dbfId: c.dbfId, count: 2 })),
      { dbfId: 90749, count: 1 },
      { dbfId: 69620, count: 1, sideboardOwner: 90749 },
      { dbfId: 98003, count: 1, sideboardOwner: 90749 },
      { dbfId: 98004, count: 1, sideboardOwner: 90749 },
    ],
  };
  assert.match(
    getMainAddBlockReason(deckLegendEtc, bloodmageOriginal, lookup) ?? "",
    /已达张数上限（1\/1）/
  );
  const legendBad = validateBuilderDeck(deckLegendEtc, lookup);
  // Adding the legendary main entry for validation test:
  const legendBoth = {
    heroClass: "MAGE",
    format: 2,
    cards: [...deckLegendEtc.cards.filter((c) => c.sideboardOwner != null || c.dbfId !== 90749), { dbfId: 90749, count: 1 }, { dbfId: 749, count: 1 }],
  };
  const bothRes = validateBuilderDeck(legendBoth, lookup);
  assert.ok(bothRes.errors.some((e) => e.code === "card_copy_limit_combined"));
  void legendBad;

  // Non-legendary main 2 + ETC 1 -> blocked; main 1 + ETC 1 -> valid.
  const deckMainTwo = {
    heroClass: "MAGE",
    format: 2,
    cards: [
      ...filler.slice(0, 13).map((c) => ({ dbfId: c.dbfId, count: 2 })), // 26
      { dbfId: filler[13].dbfId, count: 1 }, // 27
      { dbfId: 90749, count: 1 }, // 28
      { dbfId: 98001, count: 2 }, // 30
    ],
  };
  assert.equal(deckMainTwo.cards.reduce((s, c) => s + c.count, 0), 30);
  assert.match(
    getEtcAddBlockReason(deckMainTwo, reprintCore, lookup) ?? "",
    /主牌与乐队备牌合计已达张数上限（2\/2）/
  );
  const mainTwoBad = validateBuilderDeck(
    {
      ...deckMainTwo,
      cards: [
        ...deckMainTwo.cards,
        { dbfId: 98003, count: 1, sideboardOwner: 90749 },
        { dbfId: 98004, count: 1, sideboardOwner: 90749 },
        { dbfId: 98002, count: 1, sideboardOwner: 90749 },
      ],
    },
    lookup
  );
  assert.ok(mainTwoBad.errors.some((e) => e.code === "card_copy_limit_combined"));

  // main 1 + ETC 1 valid; then a second main copy is blocked in both candidate APIs.
  const deckOnePlusOne = {
    heroClass: "MAGE",
    format: 2,
    cards: [
      ...filler.slice(0, 13).map((c) => ({ dbfId: c.dbfId, count: 2 })), // 26
      { dbfId: filler[13].dbfId, count: 1 }, // 27
      { dbfId: filler[14].dbfId, count: 1 }, // 28
      { dbfId: 90749, count: 1 }, // 29
      { dbfId: 98001, count: 1 }, // 30
      { dbfId: 98001, count: 1, sideboardOwner: 90749 },
      { dbfId: 98003, count: 1, sideboardOwner: 90749 },
      { dbfId: 98004, count: 1, sideboardOwner: 90749 },
    ],
  };
  // Note: main count 1 + ETC 1 = 2 copies of 98001 -> valid.
  const ok = validateBuilderDeck(deckOnePlusOne, lookup);
  assert.equal(ok.valid, true, JSON.stringify(ok.errors));
  assert.match(
    getMainAddBlockReason(deckOnePlusOne, reprintOriginal, lookup) ?? "",
    /已达张数上限（2\/2）/
  );
  assert.match(
    getMainAddBlockReason(deckOnePlusOne, reprintCore, lookup) ?? "",
    /已达张数上限（2\/2）/
  );
  assert.match(
    getEtcAddBlockReason(deckOnePlusOne, reprintCore, lookup) ?? "",
    /已加入该卡/
  );

  // Before adding ETC: main 1 only -> adding the ETC print is allowed (combined 1 < 2).
  const deckMainOneOnly = {
    heroClass: "MAGE",
    format: 2,
    cards: [
      ...filler.slice(0, 13).map((c) => ({ dbfId: c.dbfId, count: 2 })),
      { dbfId: filler[13].dbfId, count: 1 },
      { dbfId: filler[14].dbfId, count: 1 },
      { dbfId: 90749, count: 1 },
      { dbfId: 98001, count: 1 },
    ],
  };
  assert.equal(getEtcAddBlockReason(deckMainOneOnly, reprintCore, lookup), null);
});

test("reprint copy limits merge by canonical key while keeping original dbf ids", () => {
  const filler = makeFiller(3000, "MAGE");
  const lookup = makeLookup([...filler, ...allExtra]);
  // 14 filler pairs (28) + original 1 + core 1 = 30 -> valid 2 copies.
  const validDeck = {
    heroClass: "MAGE",
    format: 2,
    cards: [
      ...filler.slice(0, 14).map((c) => ({ dbfId: c.dbfId, count: 2 })),
      { dbfId: 98001, count: 1 },
      { dbfId: 98002, count: 1 },
    ],
  };
  const ok = validateBuilderDeck(validDeck, lookup);
  assert.equal(ok.valid, true, JSON.stringify(ok.errors));
  const normalized = normalizeBuilderCards(validDeck.cards);
  assert.deepEqual(
    normalized.filter((c) => c.dbfId === 98001 || c.dbfId === 98002),
    [
      { dbfId: 98001, count: 1, sideboardOwner: null },
      { dbfId: 98002, count: 1, sideboardOwner: null },
    ]
  );
  assert.equal(new Set(normalized.map((c) => c.dbfId)).size, normalized.length);
  const quotas = buildCombinedCopyMap(validDeck.cards, lookup);
  assert.equal(quotas.get(canonicalCardKey("EX1_999", "重印测试卡")).total, 2);

  // Adding a third copy of any print is blocked.
  const third = getMainAddBlockReason(validDeck, reprintOriginal, lookup);
  assert.match(third ?? "", /已达张数上限（2\/2）/);
  assert.equal(
    canonicalKeyForDbf(98001, lookup),
    canonicalKeyForDbf(98002, lookup)
  );

  // Main original 2 + CORE 1 -> combined 3 > 2 rejected.
  const over = {
    heroClass: "MAGE",
    format: 2,
    cards: [
      ...filler.slice(0, 13).map((c) => ({ dbfId: c.dbfId, count: 2 })), // 26
      { dbfId: filler[13].dbfId, count: 1 }, // 27
      { dbfId: 98001, count: 2 }, // 29
      { dbfId: 98002, count: 1 }, // 30
    ],
  };
  const overRes = validateBuilderDeck(over, lookup);
  assert.ok(overRes.errors.some((e) => e.code === "card_copy_limit_combined"));

  // Legendary EX1_012 + CORE_EX1_012 in main -> combined 2 > 1 rejected.
  const legendBoth = {
    heroClass: "MAGE",
    format: 2,
    cards: [
      ...filler.slice(0, 14).map((c) => ({ dbfId: c.dbfId, count: 2 })), // 28
      { dbfId: 749, count: 1 },
      { dbfId: 69620, count: 1 },
    ],
  };
  const legendRes = validateBuilderDeck(legendBoth, lookup);
  assert.ok(legendRes.errors.some((e) => e.code === "card_copy_limit_combined"));

  // ETC sideboard dedupes reprints (two prints of the same card in one band sideboard).
  const dupSbDeck = {
    heroClass: "MAGE",
    format: 2,
    cards: [
      ...filler.slice(0, 13).map((c) => ({ dbfId: c.dbfId, count: 2 })), // 26
      { dbfId: filler[13].dbfId, count: 1 },
      { dbfId: filler[14].dbfId, count: 1 },
      { dbfId: 90749, count: 1 },
      { dbfId: 98004, count: 1 },
      { dbfId: 98001, count: 1, sideboardOwner: 90749 },
      { dbfId: 98002, count: 1, sideboardOwner: 90749 },
      { dbfId: 98003, count: 1, sideboardOwner: 90749 },
    ],
  };
  assert.equal(dupSbDeck.cards.filter((c) => c.sideboardOwner == null).reduce((s, c) => s + c.count, 0), 30);
  const dupRes = validateBuilderDeck(dupSbDeck, lookup);
  assert.ok(dupRes.errors.some((e) => e.code === "etc_sideboard_duplicate"));
});

test("builder UI badges and blocking use canonical combined counts", () => {
  const src = readFileSync("src/components/DeckBuilderView.tsx", "utf8");
  assert.match(src, /canonicalCardKey/);
  assert.match(src, /canonicalKeyForDbf/);
  assert.match(src, /buildCombinedCopyMap/);
  assert.match(src, /combinedCopyMap/);
  assert.match(src, /合计 \{rowCombined\}\/\{rowLimit\}/);
  assert.match(src, /主牌与乐队备牌按重印归并统计/);
  const lib = readFileSync("src/lib/deckBuilder.ts", "utf8");
  assert.match(lib, /主牌与乐队备牌合计已达张数上限/);
  assert.match(lib, /主牌与乐队备牌合计超过张数上限/);
  assert.match(lib, /重复携带了重印版本/);
});
