import assert from "node:assert/strict";
import test from "node:test";
import {
  addCardToMain,
  addFabledPackageCards,
  findFabledCompanionOwner,
  findFabledPackageByCard,
  getEtcAddBlockReason,
  getMainAddBlockReason,
  removeCardFromMain,
  removeIllegalCards,
  selectedFabledPackages,
  setMainCardCount,
  targetDeckSize,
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

const paladinMain = card({
  dbfId: 119918,
  cardId: "TIME_009",
  name: "明日巨匠格尔宾",
  cost: 8,
  cardClass: "PALADIN",
  rarity: "LEGENDARY",
  cardType: "MINION",
  set: "TIME_TRAVEL",
  attack: 6,
  health: 6,
});
const paladinCompanions = [
  card({
    dbfId: 119919,
    cardId: "TIME_009t1",
    name: "侏儒光环",
    cost: 4,
    cardClass: "PALADIN",
    rarity: "FREE",
    set: "TIME_TRAVEL",
    collectible: false,
  }),
  card({
    dbfId: 119920,
    cardId: "TIME_009t2",
    name: "梅卡托克的光环",
    cost: 5,
    cardClass: "PALADIN",
    rarity: "FREE",
    set: "TIME_TRAVEL",
    collectible: false,
  }),
];
const paladinPkg = {
  mainDbfId: 119918,
  mainCardId: "TIME_009",
  mainName: "明日巨匠格尔宾",
  companions: paladinCompanions,
  deckSizeOverride: null,
};

const rafaamIds = [
  [119433, "TIME_005t1", "小小拉法姆", 1],
  [119434, "TIME_005t2", "绿色拉法姆", 2],
  [119441, "TIME_005t3", "探险者拉法姆", 4],
  [119443, "TIME_005t4", "大酋长拉法姆", 5],
  [119444, "TIME_005t5", "夺心者拉法姆", 7],
  [119445, "TIME_005t6", "灾异拉法姆", 6],
  [119446, "TIME_005t7", "巨人拉法姆", 8],
  [119447, "TIME_005t8", "鱼人拉法姆", 3],
  [119450, "TIME_005t9", "大法师拉法姆", 9],
];
const rafaamMain = card({
  dbfId: 119432,
  cardId: "TIME_005",
  name: "时空大盗拉法姆",
  cost: 10,
  cardClass: "WARLOCK",
  rarity: "LEGENDARY",
  cardType: "MINION",
  set: "TIME_TRAVEL",
  attack: 10,
  health: 10,
});
const rafaamCompanions = rafaamIds.map(([dbfId, cardId, name, cost]) =>
  card({
    dbfId,
    cardId,
    name,
    cost,
    cardClass: "WARLOCK",
    rarity: "FREE",
    cardType: "MINION",
    set: "TIME_TRAVEL",
    collectible: false,
    attack: cost,
    health: cost,
  })
);
const rafaamPkg = {
  mainDbfId: 119432,
  mainCardId: "TIME_005",
  mainName: "时空大盗拉法姆",
  companions: rafaamCompanions,
  deckSizeOverride: 40,
};

test("Fabled package adds main + companions at count 1 and validates as a 30-card package", () => {
  const filler = makeFiller(1000, "PALADIN");
  const lookup = makeLookup([...filler, paladinMain, ...paladinCompanions]);
  const packages = [paladinPkg];
  let cards = filler.slice(0, 14).map((c) => ({ dbfId: c.dbfId, count: 2 }));
  cards[0].count = 1; // 27 filler cards
  cards = addFabledPackageCards(cards, paladinPkg);
  const total = cards.reduce((s, c) => s + c.count, 0);
  assert.equal(total, 30);
  assert.equal(cards.find((c) => c.dbfId === 119918).count, 1);
  assert.equal(cards.find((c) => c.dbfId === 119919).count, 1);
  assert.equal(cards.find((c) => c.dbfId === 119920).count, 1);
  const deck = { heroClass: "PALADIN", format: 2, cards };
  const result = validateBuilderDeck(deck, lookup, packages);
  assert.equal(result.valid, true, JSON.stringify(result.errors));
  assert.equal(result.totalCards, 30);
  assert.equal(result.targetSize, 30);
  assert.deepEqual(
    selectedFabledPackages(cards, packages).map((p) => p.mainCardId),
    ["TIME_009"]
  );
  assert.equal(findFabledPackageByCard(paladinMain, packages)?.mainDbfId, 119918);
  assert.equal(findFabledCompanionOwner(119919, packages)?.mainDbfId, 119918);
});

test("adding a Fabled main blocks when remaining slots are insufficient", () => {
  const filler = makeFiller(1100, "PALADIN");
  const lookup = makeLookup([...filler, paladinMain, ...paladinCompanions]);
  const packages = [paladinPkg];
  // 28 cards used -> only 2 slots left in a 30-card deck, package needs 3 slots.
  const deck28 = {
    heroClass: "PALADIN",
    format: 2,
    cards: filler.slice(0, 14).map((c) => ({ dbfId: c.dbfId, count: 2 })),
  };
  const reason = getMainAddBlockReason(deck28, paladinMain, lookup, packages);
  assert.match(reason ?? "", /需要 3 个空位/);
  // 27 cards used -> 3 slots left -> allowed.
  const deck27 = {
    heroClass: "PALADIN",
    format: 2,
    cards: [
      ...filler.slice(0, 13).map((c) => ({ dbfId: c.dbfId, count: 2 })),
      { dbfId: filler[13].dbfId, count: 1 },
    ],
  };
  assert.equal(getMainAddBlockReason(deck27, paladinMain, lookup, packages), null);
});

test("Fabled completeness, orphan companion, copy lock and cascade removal", () => {
  const filler = makeFiller(1200, "PALADIN");
  const lookup = makeLookup([...filler, paladinMain, ...paladinCompanions]);
  const packages = [paladinPkg];
  const base = [
    ...filler.slice(0, 14).map((c) => ({ dbfId: c.dbfId, count: 2 })),
    { dbfId: 119918, count: 1 },
    { dbfId: 119919, count: 1 },
    { dbfId: 119920, count: 1 },
  ];
  base[0].count = 1; // 27 filler + 3 = 30
  const ok = validateBuilderDeck({ heroClass: "PALADIN", format: 2, cards: base }, lookup, packages);
  assert.equal(ok.valid, true, JSON.stringify(ok.errors));

  // Missing one companion -> fabled_package_incomplete.
  const incomplete = base.filter((c) => c.dbfId !== 119919);
  const incRes = validateBuilderDeck({ heroClass: "PALADIN", format: 2, cards: incomplete }, lookup, packages);
  assert.ok(
    incRes.errors.some(
      (e) => e.code === "fabled_package_incomplete" && e.message.includes("侏儒光环")
    )
  );

  // Orphan companions without main -> fabled_orphan_companion for both.
  const orphan = base.filter((c) => c.dbfId !== 119918);
  const orphanRes = validateBuilderDeck({ heroClass: "PALADIN", format: 2, cards: orphan }, lookup, packages);
  assert.equal(
    orphanRes.errors.filter((e) => e.code === "fabled_orphan_companion").length,
    2
  );

  // Companion count 2 -> fabled_companion_count.
  const dup = [...base, { dbfId: 119919, count: 1 }];
  const dupRes = validateBuilderDeck({ heroClass: "PALADIN", format: 2, cards: dup }, lookup, packages);
  assert.ok(dupRes.errors.some((e) => e.code === "fabled_companion_count"));

  // Companions cannot be added individually, removed, or set to 2 copies.
  assert.match(
    getMainAddBlockReason(
      { heroClass: "PALADIN", format: 2, cards: [] },
      paladinCompanions[0],
      lookup,
      packages
    ) ?? "",
    /奇闻配套牌随奇闻主卡/
  );
  const afterCompanionRemove = removeCardFromMain(base, 119919, packages);
  assert.equal(afterCompanionRemove.find((c) => c.dbfId === 119919)?.count, 1);
  const afterCompanionSet = setMainCardCount(base, 119919, 2, packages);
  assert.equal(afterCompanionSet.find((c) => c.dbfId === 119919)?.count, 1);

  // Removing the main cascades all companions.
  const afterMainRemove = removeCardFromMain(base, 119918, packages);
  assert.equal(afterMainRemove.some((c) => c.dbfId === 119918), false);
  assert.equal(afterMainRemove.some((c) => c.dbfId === 119919), false);
  assert.equal(afterMainRemove.some((c) => c.dbfId === 119920), false);
  const afterSetZero = setMainCardCount(base, 119918, 0, packages);
  assert.equal(afterSetZero.some((c) => [119918, 119919, 119920].includes(c.dbfId)), false);
});

test("Rafaam package raises deck capacity to 40 and coexists with Renathal without exceeding 40", () => {
  const filler = makeFiller(1300, "WARLOCK");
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
  const extra = card({
    dbfId: 130000,
    cardId: "EXTRA_ONE",
    name: "额外单卡",
    cost: 1,
    cardClass: "WARLOCK",
  });
  const lookup = makeLookup([
    ...filler,
    renathal,
    rafaamMain,
    ...rafaamCompanions,
    extra,
  ]);
  const packages = [rafaamPkg];
  const base30 = {
    heroClass: "WARLOCK",
    format: 2,
    cards: filler.map((c) => ({ dbfId: c.dbfId, count: 2 })),
  };
  // 30 cards used, adding Rafaam raises target to 40 -> 10 free slots exactly.
  assert.equal(getMainAddBlockReason(base30, rafaamMain, lookup, packages), null);
  let cards = addFabledPackageCards(base30.cards, rafaamPkg);
  assert.equal(cards.reduce((s, c) => s + c.count, 0), 40);
  assert.equal(targetDeckSize(cards, lookup, packages), 40);
  const valid = validateBuilderDeck({ heroClass: "WARLOCK", format: 2, cards }, lookup, packages);
  assert.equal(valid.valid, true, JSON.stringify(valid.errors));
  assert.equal(valid.targetSize, 40);

  // Under 40 -> message shows 39 / 40.
  const under = cards.map((c) => ({ ...c }));
  under.find((c) => c.dbfId === filler[0].dbfId).count = 1;
  const underRes = validateBuilderDeck({ heroClass: "WARLOCK", format: 2, cards: under }, lookup, packages);
  assert.ok(underRes.errors.some((e) => e.code === "deck_size_under" && e.message.includes("39 / 40")));

  // Over 40 -> explicit Rafaam override message.
  const over = [...cards, { dbfId: 130000, count: 1 }];
  const overRes = validateBuilderDeck({ heroClass: "WARLOCK", format: 2, cards: over }, lookup, packages);
  assert.ok(
    overRes.errors.some(
      (e) =>
        e.code === "deck_size_over" &&
        e.message.includes("41 / 40") &&
        e.message.includes("奇闻组合要求 40 张")
    )
  );

  // Adding Rafaam to an already-overfull 31-card deck needs 10 slots and is blocked.
  const deck31 = {
    heroClass: "WARLOCK",
    format: 2,
    cards: [...base30.cards, { dbfId: 130000, count: 1 }],
  };
  assert.match(
    getMainAddBlockReason(deck31, rafaamMain, lookup, packages) ?? "",
    /需要 10 个空位/
  );

  // Renathal + Rafaam together -> target stays 40 and is valid at exactly 40.
  const bothCards = [
    ...filler.slice(0, 14).map((c) => ({ dbfId: c.dbfId, count: 2 })), // 28
    { dbfId: filler[14].dbfId, count: 1 }, // 29
    { dbfId: 79767, count: 1 }, // Renathal 30
  ];
  const both = addFabledPackageCards(bothCards, rafaamPkg);
  assert.equal(both.reduce((s, c) => s + c.count, 0), 40);
  const bothRes = validateBuilderDeck({ heroClass: "WARLOCK", format: 1, cards: both }, lookup, packages);
  assert.equal(bothRes.valid, true, JSON.stringify(bothRes.errors));
  assert.equal(bothRes.targetSize, 40);
  assert.equal(targetDeckSize(both, lookup, packages), 40);
});

test("only one Fabled main per deck and Fabled cards are rejected from ETC sideboard", () => {
  const filler = makeFiller(1400, "PALADIN");
  const paladinLookup = makeLookup([...filler, paladinMain, ...paladinCompanions]);
  // 27 filler + paladin package -> 30 cards.
  const paladinCards = addFabledPackageCards(
    filler.slice(0, 14).map((c, idx) => ({ dbfId: c.dbfId, count: idx === 0 ? 1 : 2 })),
    paladinPkg
  );
  // getMainAddBlockReason rejects a second Fabled main (even with enough room).
  const roomyDeck = {
    heroClass: "PALADIN",
    format: 2,
    cards: [
      ...filler.slice(0, 10).map((c) => ({ dbfId: c.dbfId, count: 2 })),
      { dbfId: 119918, count: 1 },
      { dbfId: 119919, count: 1 },
      { dbfId: 119920, count: 1 },
    ],
  };
  const secondMain = card({
    dbfId: 119432,
    cardId: "TIME_005",
    name: "时空大盗拉法姆",
    cost: 10,
    cardClass: "PALADIN",
    rarity: "LEGENDARY",
    cardType: "MINION",
    set: "TIME_TRAVEL",
    attack: 10,
    health: 10,
  });
  const allLookup = makeLookup([
    ...filler,
    paladinMain,
    ...paladinCompanions,
    secondMain,
    ...rafaamCompanions,
  ]);
  assert.match(
    getMainAddBlockReason(roomyDeck, secondMain, allLookup, [paladinPkg, rafaamPkg]) ?? "",
    /每套牌最多只能携带 1 张奇闻主卡/
  );
  const multi = validateBuilderDeck(
    {
      heroClass: "PALADIN",
      format: 1,
      cards: [...roomyDeck.cards, { dbfId: 119432, count: 1 }],
    },
    allLookup,
    [paladinPkg, rafaamPkg]
  );
  assert.ok(multi.errors.some((e) => e.code === "fabled_multiple_mains"));

  // ETC sideboard blocks both Fabled main and companion candidates.
  const etcLookup = makeLookup([
    ...filler,
    card({
      dbfId: 90749,
      cardId: "ETC_080",
      name: "乐队经理精英牛头人酋长",
      cardClass: "NEUTRAL",
      rarity: "LEGENDARY",
      cardType: "MINION",
      set: "CORE",
      attack: 4,
      health: 4,
      cost: 4,
    }),
    paladinMain,
    ...paladinCompanions,
  ]);
  const etcDeck = {
    heroClass: "PALADIN",
    format: 2,
    cards: [
      ...filler.slice(0, 14).map((c) => ({ dbfId: c.dbfId, count: 2 })),
      { dbfId: 90749, count: 1 },
    ],
  };
  assert.match(
    getEtcAddBlockReason(etcDeck, paladinMain, etcLookup, [paladinPkg]) ?? "",
    /奇闻主卡与配套牌不能放入乐队备牌/
  );
  assert.match(
    getEtcAddBlockReason(etcDeck, paladinCompanions[0], etcLookup, [paladinPkg]) ?? "",
    /奇闻主卡与配套牌不能放入乐队备牌/
  );
  const inSideboard = validateBuilderDeck(
    {
      heroClass: "PALADIN",
      format: 2,
      cards: [
        ...etcDeck.cards,
        { dbfId: 119918, count: 1, sideboardOwner: 90749 },
        { dbfId: 119919, count: 1, sideboardOwner: 90749 },
        { dbfId: 119920, count: 1, sideboardOwner: 90749 },
      ],
    },
    etcLookup,
    [paladinPkg]
  );
  assert.ok(inSideboard.errors.some((e) => e.code === "fabled_in_sideboard"));
  void paladinCards;
});

test("one-click illegal removal cascades all companions of an illegal Fabled main", () => {
  const filler = makeFiller(1500, "MAGE");
  const fakeMain = card({
    dbfId: 7001,
    cardId: "FAKE_FABLED",
    name: "测试奇闻主卡",
    cost: 5,
    cardClass: "WARRIOR",
    rarity: "LEGENDARY",
    cardType: "MINION",
    set: "CORE",
    attack: 5,
    health: 5,
  });
  const fakeComp = card({
    dbfId: 7002,
    cardId: "FAKE_FABLEDt1",
    name: "测试奇闻配套牌",
    cost: 3,
    cardClass: "WARRIOR",
    cardType: "MINION",
    set: "CORE",
    collectible: false,
    attack: 3,
    health: 3,
  });
  const fakePkg = {
    mainDbfId: 7001,
    mainCardId: "FAKE_FABLED",
    mainName: "测试奇闻主卡",
    companions: [fakeComp],
    deckSizeOverride: null,
  };
  const lookup = makeLookup([...filler, fakeMain, fakeComp]);
  // MAGE deck containing a WARRIOR fabled package -> both main & companion are class-illegal.
  const deck = {
    heroClass: "MAGE",
    format: 2,
    cards: [
      ...filler.slice(0, 14).map((c) => ({ dbfId: c.dbfId, count: 2 })), // 28
      { dbfId: 7001, count: 1 },
      { dbfId: 7002, count: 1 },
    ],
  };
  const before = validateBuilderDeck(deck, lookup, [fakePkg]);
  assert.ok(
    before.errors.some((e) => e.code === "card_class_illegal" && e.dbfId === 7001)
  );
  const cleaned = removeIllegalCards(deck, lookup, [fakePkg]);
  assert.equal(cleaned.some((c) => c.dbfId === 7001), false);
  assert.equal(cleaned.some((c) => c.dbfId === 7002), false);
  assert.equal(
    cleaned.reduce((s, c) => s + c.count, 0),
    28
  );
});
