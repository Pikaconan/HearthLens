import assert from "node:assert/strict";
import test from "node:test";
import {
  craftCostForCard,
  diffDecks,
  diffSideFromDeckDetail,
  diffSideFromResolvedDeck,
  isCoreFreeSet,
  pickDefaultCompareADeck,
} from "../src/lib/deckDiff.ts";

function card(overrides) {
  return {
    dbfId: 1,
    cardId: "TEST_1",
    name: "测试卡",
    cost: 3,
    rarity: "COMMON",
    set: "CORE",
    cardClass: "MAGE",
    text: "描述",
    count: 1,
    sideboardOwner: null,
    ...overrides,
  };
}

function side(name, heroClass, format, cards) {
  return { name, heroClass, format, cards };
}

test("mainboard diff computes added/removed/shared/merged with deltas", () => {
  const a = side("A", "MAGE", 2, [
    card({ dbfId: 1, cardId: "FIREBALL", name: "火球术", cost: 4, count: 2 }),
    card({ dbfId: 2, cardId: "FROSTBOLT", name: "寒冰箭", cost: 2, count: 1 }),
    card({ dbfId: 3, cardId: "ARCANE", name: "奥术智慧", cost: 3, count: 2 }),
  ]);
  const b = side("B", "MAGE", 2, [
    card({ dbfId: 1, cardId: "FIREBALL", name: "火球术", cost: 4, count: 1 }),
    card({ dbfId: 2, cardId: "FROSTBOLT", name: "寒冰箭", cost: 2, count: 2 }),
    card({ dbfId: 3, cardId: "ARCANE", name: "奥术智慧", cost: 3, count: 2 }),
    card({ dbfId: 4, cardId: "NEWCARD", name: "新卡", cost: 1, count: 1 }),
  ]);

  const diff = diffDecks(a, b);
  assert.equal(diff.identical, false);
  assert.equal(diff.crossClass, false);
  assert.equal(diff.main.totalA, 5);
  assert.equal(diff.main.totalB, 6);
  assert.equal(diff.main.sharedCount, 1); // 奥术智慧 2 vs 2
  // Added (delta > 0): 新卡 +1, 寒冰箭 +1
  assert.deepEqual(
    diff.main.added.map((e) => [e.cardId, e.delta]),
    [
      ["NEWCARD", 1],
      ["FROSTBOLT", 1],
    ]
  );
  assert.deepEqual(
    diff.main.removed.map((e) => [e.cardId, e.delta]),
    [["FIREBALL", -1]]
  );
  // Shared: cards present on both sides (including changed copy counts).
  assert.deepEqual(
    diff.main.shared.map((e) => e.cardId),
    ["FROSTBOLT", "ARCANE", "FIREBALL"]
  );
  const changed = diff.main.changed.map((e) => [e.cardId, e.countA, e.countB, e.delta]);
  assert.deepEqual(changed, [
    ["FROSTBOLT", 1, 2, 1],
    ["FIREBALL", 2, 1, -1],
  ]);
  // Merged is sorted by cost then name and carries countA/countB/delta/status.
  assert.deepEqual(
    diff.main.merged.map((e) => [e.dbfId, e.cost]),
    [
      [4, 1],
      [2, 2],
      [3, 3],
      [1, 4],
    ]
  );
  const fireball = diff.main.merged.find((e) => e.dbfId === 1);
  assert.deepEqual(
    { countA: fireball.countA, countB: fireball.countB, delta: fireball.delta, status: fireball.status },
    { countA: 2, countB: 1, delta: -1, status: "changed" }
  );
  const newCard = diff.main.merged.find((e) => e.dbfId === 4);
  assert.equal(newCard.status, "added");
  assert.equal(diff.differenceCount, 3);
});

test("mana curve, average cost and dust estimate compare both sides", () => {
  const a = side("A", "MAGE", 2, [
    card({ dbfId: 1, name: "1费", cost: 1, count: 2, rarity: "COMMON", set: "LEGACY" }),
    card({ dbfId: 2, name: "7+费", cost: 9, count: 1, rarity: "LEGENDARY", set: "LEGACY" }),
  ]);
  const b = side("B", "MAGE", 2, [
    card({ dbfId: 1, name: "1费", cost: 1, count: 1, rarity: "COMMON", set: "LEGACY" }),
    card({ dbfId: 3, name: "4费", cost: 4, count: 2, rarity: "EPIC", set: "EMERALD_DREAM" }),
  ]);
  const diff = diffDecks(a, b);
  assert.deepEqual(diff.manaCurve.a, [0, 2, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual(diff.manaCurve.b, [0, 1, 0, 0, 2, 0, 0, 0]);
  assert.deepEqual(diff.manaCurve.delta, [0, -1, 0, 0, 2, 0, 0, -1]);
  // average cost A = (1*2 + 9)/3 = 11/3; B = (1 + 4*2)/3 = 3
  assert.ok(Math.abs(diff.averageCost.a - 11 / 3) < 1e-9);
  assert.equal(diff.averageCost.b, 3);
  assert.ok(Math.abs(diff.averageCost.delta - (3 - 11 / 3)) < 1e-9);
  // Dust A: 2*40 + 1*1600 = 1680; B: 1*40 + 2*400 = 840
  assert.deepEqual(diff.dust, { a: 1680, b: 840, delta: -840 });
});

test("craftCostForCard treats FREE and CORE sets as zero so core legendaries are free", () => {
  assert.equal(craftCostForCard({ rarity: "COMMON", set: "CORE" }), 0);
  assert.equal(craftCostForCard({ rarity: "LEGENDARY", set: "CORE" }), 0);
  assert.equal(craftCostForCard({ rarity: "LEGENDARY", set: "CORE_HIDDEN" }), 0);
  assert.equal(craftCostForCard({ rarity: "LEGENDARY", set: "LEGACY" }), 1600);
  assert.equal(craftCostForCard({ rarity: "EPIC", set: "EMERALD_DREAM" }), 400);
  assert.equal(craftCostForCard({ rarity: "RARE", set: "EMERALD_DREAM" }), 100);
  assert.equal(craftCostForCard({ rarity: "COMMON", set: "EMERALD_DREAM" }), 40);
  assert.equal(craftCostForCard({ rarity: "FREE", set: "LEGACY" }), 0);
  assert.equal(craftCostForCard({ rarity: "UNKNOWN", set: "LEGACY" }), 0);
  assert.equal(isCoreFreeSet("core"), true);
  assert.equal(isCoreFreeSet("CORE_HIDDEN"), true);
  assert.equal(isCoreFreeSet("LEGACY"), false);

  // A core legendary vs a non-core legendary yields zero dust on the core side.
  const a = side("A", "MAGE", 2, [
    card({ dbfId: 1, rarity: "LEGENDARY", set: "CORE", count: 1 }),
  ]);
  const b = side("B", "MAGE", 2, [
    card({ dbfId: 1, rarity: "LEGENDARY", set: "LEGACY", count: 1 }),
  ]);
  const diff = diffDecks(a, b);
  assert.equal(diff.dust.a, 0);
  assert.equal(diff.dust.b, 1600);
  assert.equal(diff.dust.delta, 1600);
});

test("sideboards diff by owner group and never mix into mainboard counts", () => {
  const etcCard = card({
    dbfId: 90749,
    cardId: "ETC_080",
    name: "乐队经理精英牛头人酋长",
    cost: 4,
    rarity: "LEGENDARY",
    count: 1,
  });
  const zilliaxCard = card({
    dbfId: 102983,
    cardId: "TOY_330",
    name: "奇利亚斯豪华版3000型",
    cost: 0,
    rarity: "LEGENDARY",
    count: 1,
  });
  const a = side("A", "MAGE", 1, [
    etcCard,
    card({ dbfId: 2, name: "主牌", cost: 2, count: 2 }),
    card({ dbfId: 11, name: "乐队甲", cost: 1, count: 1, sideboardOwner: 90749 }),
    card({ dbfId: 12, name: "乐队乙", cost: 3, count: 1, sideboardOwner: 90749 }),
    card({ dbfId: 13, name: "乐队丙", cost: 5, count: 1, sideboardOwner: 90749 }),
  ]);
  const b = side("B", "MAGE", 1, [
    zilliaxCard,
    card({ dbfId: 2, name: "主牌", cost: 2, count: 2 }),
    card({ dbfId: 21, name: "模块甲", cost: 1, count: 1, sideboardOwner: 102983 }),
    card({ dbfId: 22, name: "模块乙", cost: 4, count: 1, sideboardOwner: 102983 }),
  ]);
  const diff = diffDecks(a, b);
  // Mainboard totals only include main cards (A: ETC + 2 = 3; B: Zilliax + 2 = 3).
  assert.equal(diff.main.totalA, 3);
  assert.equal(diff.main.totalB, 3);
  assert.equal(diff.sideboards.totalA, 3);
  assert.equal(diff.sideboards.totalB, 2);
  assert.equal(diff.sideboards.identical, false);
  assert.equal(diff.main.added.length, 1); // 奇利亚斯 only in B
  assert.equal(diff.main.removed.length, 1); // 牛头人 only in A

  assert.equal(diff.sideboards.groups.length, 2);
  const etcGroup = diff.sideboards.groups.find((g) => g.ownerDbfId === 90749);
  assert.equal(etcGroup.status, "onlyA");
  assert.equal(etcGroup.ownerName, "乐队经理精英牛头人酋长");
  assert.equal(etcGroup.ownerCardId, "ETC_080");
  assert.equal(etcGroup.aTotal, 3);
  assert.equal(etcGroup.bTotal, 0);
  assert.deepEqual(
    etcGroup.removed.map((e) => [e.dbfId, e.delta, e.ownerDbfId]).sort((x, y) => x[0] - y[0]),
    [
      [11, -1, 90749],
      [12, -1, 90749],
      [13, -1, 90749],
    ]
  );
  const zGroup = diff.sideboards.groups.find((g) => g.ownerDbfId === 102983);
  assert.equal(zGroup.status, "onlyB");
  assert.equal(zGroup.bTotal, 2);
  assert.deepEqual(
    zGroup.added.map((e) => [e.dbfId, e.delta]),
    [
      [21, 1],
      [22, 1],
    ]
  );
  // Sideboard differences never leak into mainboard mana curve / average cost / dust.
  assert.equal(diff.manaCurve.a.reduce((s, v) => s + v, 0), 3);
  assert.equal(diff.manaCurve.b.reduce((s, v) => s + v, 0), 3);
});

test("both sides sharing a sideboard owner diffs cards inside the group", () => {
  const etc = card({ dbfId: 90749, cardId: "ETC_080", name: "牛头人", rarity: "LEGENDARY", count: 1 });
  const a = side("A", "MAGE", 1, [
    etc,
    card({ dbfId: 1, name: "主牌", cost: 1, count: 2 }),
    card({ dbfId: 11, name: "乐队甲", cost: 1, count: 1, sideboardOwner: 90749 }),
    card({ dbfId: 12, name: "乐队乙", cost: 2, count: 1, sideboardOwner: 90749 }),
    card({ dbfId: 13, name: "乐队丙", cost: 3, count: 1, sideboardOwner: 90749 }),
  ]);
  const b = side("B", "MAGE", 1, [
    etc,
    card({ dbfId: 1, name: "主牌", cost: 1, count: 2 }),
    card({ dbfId: 11, name: "乐队甲", cost: 1, count: 1, sideboardOwner: 90749 }),
    card({ dbfId: 12, name: "乐队乙", cost: 2, count: 1, sideboardOwner: 90749 }),
    card({ dbfId: 14, name: "乐队丁", cost: 4, count: 1, sideboardOwner: 90749 }),
  ]);
  const diff = diffDecks(a, b);
  assert.equal(diff.main.added.length, 0);
  assert.equal(diff.main.removed.length, 0);
  assert.equal(diff.sideboards.groups.length, 1);
  const group = diff.sideboards.groups[0];
  assert.equal(group.status, "changed");
  assert.equal(group.aTotal, 3);
  assert.equal(group.bTotal, 3);
  assert.deepEqual(group.added.map((e) => e.dbfId), [14]);
  assert.deepEqual(group.removed.map((e) => e.dbfId), [13]);
  assert.deepEqual(group.shared.map((e) => e.dbfId).sort((x, y) => x - y), [11, 12]);
  assert.equal(diff.identical, false);
});

test("identical decks report zero differences including sideboards", () => {
  const cards = [
    card({ dbfId: 1, name: "火球术", cost: 4, count: 2 }),
    card({ dbfId: 90749, cardId: "ETC_080", name: "牛头人", cost: 4, rarity: "LEGENDARY", count: 1 }),
    card({ dbfId: 11, name: "乐队甲", cost: 1, count: 1, sideboardOwner: 90749 }),
  ];
  const diff = diffDecks(
    side("A", "MAGE", 2, cards),
    side("B", "MAGE", 2, [...cards].reverse())
  );
  assert.equal(diff.identical, true);
  assert.equal(diff.sideboards.identical, true);
  assert.equal(diff.differenceCount, 0);
  assert.equal(diff.main.added.length, 0);
  assert.equal(diff.main.removed.length, 0);
  assert.equal(diff.main.sharedCount, 2);
  assert.equal(diff.sideboards.groups[0].status, "same");
  assert.equal(diff.manaCurve.delta.every((v) => v === 0), true);
  assert.equal(diff.dust.delta, 0);
});

test("cross-class comparison flags different concrete classes only", () => {
  const a = side("A", "MAGE", 2, []);
  const b = side("B", "HUNTER", 2, []);
  assert.equal(diffDecks(a, b).crossClass, true);
  assert.equal(diffDecks(a, side("C", "MAGE", 2, [])).crossClass, false);
  assert.equal(diffDecks(a, side("D", "NEUTRAL", 2, [])).crossClass, false);
  assert.equal(diffDecks(side("E", "", 2, []), b).crossClass, false);
});

test("empty decks produce a safe empty diff", () => {
  const diff = diffDecks(side("A", "MAGE", 2, []), side("B", "MAGE", 2, []));
  assert.equal(diff.identical, true);
  assert.equal(diff.main.totalA, 0);
  assert.equal(diff.averageCost.a, 0);
  assert.equal(diff.dust.a, 0);
  assert.deepEqual(diff.manaCurve.a, [0, 0, 0, 0, 0, 0, 0, 0]);
});

test("pickDefaultCompareADeck follows the documented priority order", () => {
  const decks = [
    { id: "mage-old", heroClass: "MAGE", updatedAt: 100 },
    { id: "warrior-recent", heroClass: "WARRIOR", updatedAt: 500 },
    { id: "mage-recent", heroClass: "MAGE", updatedAt: 300 },
    { id: "hunter", heroClass: "HUNTER", updatedAt: 400 },
  ];
  // 1. same-class active tracked deck wins even if another same-class deck is more recent.
  assert.equal(pickDefaultCompareADeck(decks, "MAGE", "mage-old").id, "mage-old");
  // 2. same-class most recent when active deck is another class.
  assert.equal(pickDefaultCompareADeck(decks, "MAGE", "hunter").id, "mage-recent");
  // 3. active tracked deck when no same-class deck exists.
  assert.equal(pickDefaultCompareADeck(decks, "DRUID", "hunter").id, "hunter");
  // 4. overall most recent deck.
  assert.equal(pickDefaultCompareADeck(decks, null, null).id, "warrior-recent");
  assert.equal(pickDefaultCompareADeck(decks, "NEUTRAL", "missing").id, "warrior-recent");
  assert.equal(pickDefaultCompareADeck([], "MAGE", "x"), null);
});

test("diffSideFromDeckDetail flattens main and grouped sideboards with owner markers", () => {
  const detail = {
    deckId: "d1",
    name: "测试法",
    heroClass: "MAGE",
    heroDbfId: 637,
    format: 2,
    deckCode: "AAE_X",
    cards: [],
    resolvedCards: [
      { dbfId: 1, cardId: "A", name: "主牌", cost: 2, rarity: "COMMON", set: "CORE", cardClass: "MAGE", count: 2, remaining: 2, generated: false, text: "" },
    ],
    sideboards: [
      {
        ownerDbfId: 90749,
        ownerCardId: "ETC_080",
        ownerName: "牛头人",
        cards: [
          { dbfId: 11, cardId: "B", name: "备牌", cost: 1, rarity: "COMMON", set: "CORE", cardClass: "MAGE", count: 1, remaining: 1, generated: false, text: "" },
        ],
      },
    ],
    totalCards: 2,
    isStandard: true,
    unknownCardCount: 0,
    cardInfos: [],
  };
  const s = diffSideFromDeckDetail(detail);
  assert.equal(s.heroClass, "MAGE");
  assert.equal(s.deckCode, "AAE_X");
  assert.equal(s.cards.length, 2);
  assert.equal(s.cards[0].sideboardOwner, null);
  assert.equal(s.cards[1].sideboardOwner, 90749);
  assert.equal(s.cards[1].set, "CORE");

  // Resolved meta-style deck with sideboards.
  const metaSide = diffSideFromResolvedDeck({
    name: "环境法",
    heroClass: "MAGE",
    format: 2,
    deckCode: "AAE_M",
    cards: detail.resolvedCards,
    sideboards: detail.sideboards,
  });
  assert.equal(metaSide.cards.length, 2);
  assert.equal(metaSide.cards[1].sideboardOwner, 90749);
});
