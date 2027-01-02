import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import test from "node:test";
import {
  MAX_HOVER_COUNTER_POOL_CARDS,
  getClassShortZh,
  getCounterPoolFooterHint,
  getVisibleCounterPoolCards,
  isDiscoverPinnableTarget,
  isPoolCounter,
  resolveEscapeAction,
  resolveLivePinnedCounter,
  resolvePinToggleAction,
} from "../src/lib/pinnedDiscoverPreview.ts";

function makePoolCards(count) {
  const classes = ["MAGE", "PRIEST", "DRUID", "WARLOCK", "PALADIN"];
  return Array.from({ length: count }, (_, i) => ({
    cardId: `TESS_CARD_${i + 1}`,
    name: `复读牌 ${i + 1}`,
    cost: (i % 9) + 1,
    cardClass: classes[i % classes.length],
    classes: [classes[i % classes.length]],
    text: `复读牌效果 ${i + 1}`,
    count: i === 0 ? 3 : 1,
  }));
}

function makeTessCounter(cards, overrides = {}) {
  const total = cards.reduce((sum, c) => sum + c.count, 0);
  return {
    id: "tess_greymane",
    label: "苔丝",
    value: `${total}张`,
    subText: null,
    tone: total > 0 ? "active" : "neutral",
    details: [
      "当前英雄职业：潜行者",
      total === 0 ? "尚未从手牌打出非当前职业的职业牌" : `将复读 ${total} 张非当前职业牌`,
    ],
    cards,
    poolTitle: "苔丝复读池",
    poolSubtitle: `当前潜行者 · 共 ${total} 张`,
    ...overrides,
  };
}

test("pool counter detection, pinnability, truncation, footer hints, and live state resolution", () => {
  const normalCounter = {
    id: "corpses",
    label: "残骸",
    value: "4",
    tone: "active",
    details: ["当前可用残骸：4 份"],
  };
  const emptyTess = makeTessCounter([], { cards: undefined });
  const filledTess = makeTessCounter(makePoolCards(18));

  assert.equal(isPoolCounter(normalCounter), false);
  assert.equal(isPoolCounter(emptyTess), true, "0-card Tess with poolTitle is a pool counter");
  assert.equal(isPoolCounter(filledTess), true);

  assert.equal(
    isDiscoverPinnableTarget({ kind: "counter", counter: normalCounter }, null),
    false,
    "normal counter must remain non-pinnable"
  );
  assert.equal(
    isDiscoverPinnableTarget({ kind: "counter", counter: emptyTess }, null),
    true,
    "pool counter is pinnable even with null discover pool"
  );
  assert.equal(
    isDiscoverPinnableTarget({ kind: "counter", counter: filledTess }, null),
    true
  );

  // Truncation at 12 cards when unpinned, all 18 when pinned.
  assert.equal(MAX_HOVER_COUNTER_POOL_CARDS, 12);
  const unpinned = getVisibleCounterPoolCards(filledTess.cards, false);
  assert.equal(unpinned.shown.length, 12);
  assert.equal(unpinned.hiddenCount, 6);
  const pinned = getVisibleCounterPoolCards(filledTess.cards, true);
  assert.equal(pinned.shown.length, 18);
  assert.equal(pinned.hiddenCount, 0);

  // Footer hints include total card count (18 unique cards with card 1 having count=3 -> 20 total).
  assert.equal(
    getCounterPoolFooterHint(filledTess.cards, false),
    "双击锁定可滚动查看全部 20 张并悬停看卡图"
  );
  assert.equal(getCounterPoolFooterHint(filledTess.cards, true), null);
  assert.ok(getCounterPoolFooterHint([], false).includes("实时更新"));

  // Pin toggle & Escape actions work identically for counter target keys.
  assert.equal(resolvePinToggleAction(null, "pc-tess_greymane"), "pin");
  assert.equal(resolvePinToggleAction("pc-tess_greymane", "pc-tess_greymane"), "unpin");
  assert.equal(resolvePinToggleAction("pc-tess_greymane", "oc-tess_greymane"), "switch");
  assert.equal(resolveEscapeAction({ hasPinnedPreview: true, overlayLocked: true }), "unpin_preview");

  // Live resolution updates immediately with state changes and clears when counter disappears.
  const state1 = {
    inGame: true,
    playerCounters: [filledTess],
    opponentCounters: [],
  };
  const resolved1 = resolveLivePinnedCounter(state1, "player", "tess_greymane", []);
  assert.equal(resolved1.label, "我方 · 苔丝");
  assert.equal(resolved1.value, "20张");

  const transformedTess = makeTessCounter(makePoolCards(4), {
    subText: "现德",
    tone: "purple",
    poolSubtitle: "当前德鲁伊（已变身）· 共 6 张",
  });
  const state2 = {
    inGame: true,
    playerCounters: [transformedTess],
    opponentCounters: [],
  };
  const resolved2 = resolveLivePinnedCounter(state2, "player", "tess_greymane", []);
  assert.equal(resolved2.subText, "现德");
  assert.equal(resolved2.poolSubtitle, "当前德鲁伊（已变身）· 共 6 张");
  assert.equal(resolved2.cards.length, 4);

  // Disabled or out-of-game or missing returns null so OverlayApp auto-unpins.
  assert.equal(resolveLivePinnedCounter(state2, "player", "tess_greymane", ["tess_greymane"]), null);
  assert.equal(resolveLivePinnedCounter({ ...state2, inGame: false }, "player", "tess_greymane", []), null);
  assert.equal(resolveLivePinnedCounter({ inGame: true, playerCounters: [], opponentCounters: [] }, "player", "tess_greymane", []), null);

  assert.equal(getClassShortZh("DRUID"), "德");
  assert.equal(getClassShortZh("PRIEST"), "牧");
  assert.equal(getClassShortZh("NEUTRAL"), "中");
});

test("OverlayApp and TimerPanel wire live counter pinning, click-through hotspot, and Escape cleanly", () => {
  const overlaySrc = readFileSync("src/overlay/OverlayApp.tsx", "utf8");
  assert.match(overlaySrc, /resolveLivePinnedCounter\(/);
  assert.match(overlaySrc, /pinnedPreview\?\.kind === "counter"/);
  assert.match(overlaySrc, /if \(pinnedPreview\?\.kind === "counter" && !livePinnedCounter\)/);
  assert.match(overlaySrc, /if \(matched\.meta\.kind === "counter"\)/);
  assert.match(overlaySrc, /isPoolCounter\(matched\.meta\.counter\)/);
  assert.match(overlaySrc, /"pinnable-discover-target"/);

  const timerSrc = readFileSync("src/overlay/TimerPanel.tsx", "utf8");
  assert.match(timerSrc, /isPoolCounter\(c\)/);
  assert.match(timerSrc, /side,/);

  const hoverSrc = readFileSync("src/overlay/HoverPreview.tsx", "utf8");
  assert.match(hoverSrc, /const CounterPoolCard = memo\(function CounterPoolCard/);
  assert.match(hoverSrc, /const CounterPoolRow = memo\(function CounterPoolRow/);
  assert.match(hoverSrc, /data-counter-pool-preview="true"/);
});

async function withCounterPreviewBundle(contents, run, options = {}) {
  const { build } = await import("esbuild");
  const { chromium } = await import("playwright-core");
  const instrumentPlugin = options.instrumentPool
    ? {
        name: "instrument-counter-pool-renders",
        setup(build) {
          build.onLoad({ filter: /HoverPreview\.tsx$/ }, (args) => {
            let source = readFileSync(args.path, "utf8");
            const poolMarker = "  const { shown } = getVisibleCounterPoolCards(cards, pinned);";
            const rowMarker = "  const primaryClass = (classList[0] || card.cardClass || \"NEUTRAL\").toUpperCase();";
            if (!source.includes(poolMarker) || !source.includes(rowMarker)) {
              throw new Error("CounterPool instrumentation markers missing");
            }
            source = source.replace(
              poolMarker,
              poolMarker + "\n  window.__counterPoolRenders = (window.__counterPoolRenders || 0) + 1;"
            );
            source = source.replace(
              rowMarker,
              rowMarker +
                "\n  window.__counterRowRenders = (window.__counterRowRenders || 0) + 1;" +
                "\n  window.__counterRowCards = window.__counterRowCards || {};" +
                "\n  window.__counterRowCards[card.cardId] = (window.__counterRowCards[card.cardId] || 0) + 1;"
            );
            return { contents: source, loader: "tsx", resolveDir: dirname(args.path) };
          });
        },
      }
    : null;

  const bundle = await build({
    stdin: { contents, loader: "tsx", resolveDir: process.cwd() },
    bundle: true,
    jsx: "automatic",
    write: false,
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: instrumentPlugin ? [instrumentPlugin] : [],
  });
  const browser = await chromium.launch({
    channel:
      process.env.HEARTHLENS_TEST_BROWSER || process.env.HSBUDDY_TEST_BROWSER || "chrome",
  });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/*", (route) => {
      if (route.request().resourceType() === "image") return route.abort();
      return route.continue();
    });
    await page.setContent('<div id="root"></div>');
    if (options.deterministicClock) {
      await page.clock.install();
      await page.clock.pauseAt(Date.now());
    }
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await run(page);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

const counterPreviewFixture = [
  'import React from "react";',
  'import { createRoot } from "react-dom/client";',
  'import { flushSync } from "react-dom";',
  'import { HoverPreview } from "./src/overlay/HoverPreview";',
  'window.__unpinCount = 0;',
  'window.__scrollTargets = [];',
  'window.__interactiveTargets = [];',
  'window.__hoveredCards = [];',
  'let root = null;',
  'const rect = { left: 120, right: 260, top: 120, bottom: 146, width: 140, height: 26, x: 120, y: 120, toJSON: () => ({}) };',
  'window.__renderCounter = (counter, opts = {}) => {',
  '  const container = document.getElementById("root");',
  '  if (!root) root = createRoot(container);',
  '  const hovered = {',
  '    kind: "counter",',
  '    side: opts.side || "player",',
  '    targetKey: opts.targetKey || "pc-tess_greymane",',
  '    counter,',
  '    rect,',
  '  };',
  '  flushSync(() => {',
  '    root.render(React.createElement(HoverPreview, {',
  '      hovered,',
  '      locale: "zhCN",',
  '      relatedCards: [],',
  '      hoveredDiscoverInfo: null,',
  '      showRelatedCards: false,',
  '      pinned: Boolean(opts.pinned),',
  '      throttleHoverOnScroll: Boolean(opts.throttle),',
  '      onUnpin: () => { window.__unpinCount += 1; },',
  '      onCandidateHover: (card) => { window.__hoveredCards.push(card ? card.cardId : null); },',
  '      registerInteractiveTarget: (key) => (el) => { if (el) window.__interactiveTargets.push(key); },',
  '      registerScrollContainer: (key) => (el) => { if (el) window.__scrollTargets.push(key); },',
  '    }));',
  '  });',
  '};',
].join("\n");

test("HoverPreview renders card-pool preview, 0-card empty state, plain tooltip for normal counters, pinned scroll/hover/unpin, and live updates", async () => {
  await withCounterPreviewBundle(
    counterPreviewFixture,
    async (page) => {
      const cards18 = makePoolCards(18);
      const tess18 = makeTessCounter(cards18, { label: "我方 · 苔丝" });
      const tessEmpty = makeTessCounter([], { label: "我方 · 苔丝" });
      const normal = {
        id: "corpses",
        label: "我方 · 残骸",
        value: "3",
        tone: "active",
        details: ["当前可用残骸：3 份"],
      };

      // 1. Normal counter renders plain tooltip, NOT card-pool preview.
      const normalRes = await page.evaluate((c) => {
        window.__renderCounter(c, { pinned: false, targetKey: "pc-corpses" });
        return {
          hasPoolPreview: Boolean(document.querySelector("[data-counter-pool-preview]")),
          text: document.getElementById("root").textContent,
        };
      }, normal);
      assert.equal(normalRes.hasPoolPreview, false);
      assert.ok(normalRes.text.includes("我方 · 残骸 · 3"));
      assert.ok(normalRes.text.includes("当前可用残骸：3 份"));

      // 2. 0-card Tess renders card-pool empty state + current hero class info.
      const emptyRes = await page.evaluate((c) => {
        window.__renderCounter(c, { pinned: false });
        return {
          hasPoolPreview: Boolean(document.querySelector("[data-counter-pool-preview]")),
          text: document.getElementById("root").textContent,
        };
      }, tessEmpty);
      assert.equal(emptyRes.hasPoolPreview, true);
      assert.ok(emptyRes.text.includes("苔丝复读池"));
      assert.ok(emptyRes.text.includes("当前复读池为空（0 张）"));
      assert.ok(emptyRes.text.includes("当前潜行者"));

      // 3. Unpinned 18-card Tess truncates to 12 cards, shows ×3 count badge and footer hint.
      const hoverRes = await page.evaluate((c) => {
        window.__renderCounter(c, { pinned: false });
        const rows = document.querySelectorAll("[data-counter-pool-preview] .grid > div");
        return {
          rowCount: rows.length,
          text: document.getElementById("root").textContent,
          hasScrollAttr: Boolean(document.querySelector('[data-discover-pool-scroll="pinned"]')),
        };
      }, tess18);
      assert.equal(hoverRes.rowCount, 12);
      assert.equal(hoverRes.hasScrollAttr, false);
      assert.ok(hoverRes.text.includes("×3"));
      assert.ok(hoverRes.text.includes("双击锁定可滚动查看全部 20 张并悬停看卡图"));

      // 4. Pinned 18-card Tess renders ALL 18 rows, macOS scroll attr, registers interactive/scroll,
      //    supports card hover detail panel, live updates in place, and close button unpin.
      const pinnedRes = await page.evaluate(async (c) => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        window.__counterPoolRenders = 0;
        window.__counterRowRenders = 0;
        window.__counterRowCards = {};
        window.__scrollTargets = [];
        window.__interactiveTargets = [];
        window.__renderCounter(c, { pinned: true, throttle: false });
        const mountPoolRenders = window.__counterPoolRenders;
        const mountRowRenders = window.__counterRowRenders;
        const scrollEl = document.querySelector('[data-discover-pool-scroll="pinned"]');
        const rows = [...document.querySelectorAll('[data-discover-pool-scroll="pinned"] .grid > div')];

        // Hover card 0 -> CandidateDetailPanel appears without re-rendering CounterPoolCard or unaffected rows.
        window.__counterRowRenders = 0;
        window.__counterRowCards = {};
        rows[0].dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: null }));
        await sleep(20);
        const detailImg1 = document.querySelector("[data-pinned-discover] img");
        const detailAlt1 = detailImg1 ? detailImg1.getAttribute("alt") : null;
        const afterHoverPoolRenders = window.__counterPoolRenders;
        const hoveredRowKeys = Object.keys(window.__counterRowCards);

        // Live state update while pinned (e.g. hero transformed into Druid -> card 1 removed, subtitle changes).
        const transformed = {
          ...c,
          value: "2张",
          subText: "现德",
          tone: "purple",
          poolSubtitle: "当前德鲁伊（已变身）· 共 2 张",
          cards: [
            {
              cardId: "NEW_ROGUE_CARD",
              name: "背刺",
              cost: 0,
              cardClass: "ROGUE",
              classes: ["ROGUE"],
              text: "造成2点伤害",
              count: 2,
            },
          ],
        };
        window.__renderCounter(transformed, { pinned: true, throttle: false });
        await sleep(20);
        const afterTransformText = document.getElementById("root").textContent;
        const afterTransformRows = document.querySelectorAll(
          '[data-discover-pool-scroll="pinned"] .grid > div'
        ).length;
        const staleDetailImg = document.querySelector("[data-pinned-discover] img");

        // Hover the remaining card ("背刺") to open CandidateDetailPanel, then live-update to
        // a 0-card empty pool where Rust omits `cards` completely (only poolTitle/poolSubtitle).
        const transformedRow = document.querySelector(
          '[data-discover-pool-scroll="pinned"] .grid > div'
        );
        transformedRow.dispatchEvent(
          new MouseEvent("mouseover", { bubbles: true, relatedTarget: null })
        );
        await sleep(20);
        const detailImgBeforeEmpty = document.querySelector("[data-pinned-discover] img");
        const detailAltBeforeEmpty = detailImgBeforeEmpty
          ? detailImgBeforeEmpty.getAttribute("alt")
          : null;

        const emptyWithoutCardsField = {
          id: "tess_greymane",
          label: "我方 · 苔丝",
          value: "0张",
          subText: null,
          tone: "neutral",
          details: ["当前英雄职业：潜行者", "尚未从手牌打出非当前职业的职业牌"],
          poolTitle: "苔丝复读池",
          poolSubtitle: "当前潜行者 · 共 0 张",
        };
        window.__renderCounter(emptyWithoutCardsField, { pinned: true, throttle: false });
        await sleep(20);
        const emptyAfterOmittedCardsText = document.getElementById("root").textContent;
        const detailClearedOnOmittedCards =
          document.querySelector("[data-pinned-discover] img") === null;

        // Click close × button to unpin.
        const closeBtn = document.querySelector('button[aria-label="关闭并解锁牌池"]');
        closeBtn.click();

        return {
          rowCount: rows.length,
          hasScrollAttr: Boolean(scrollEl),
          scrollTargets: window.__scrollTargets,
          interactiveTargets: window.__interactiveTargets,
          mountPoolRenders,
          mountRowRenders,
          afterHoverPoolRenders,
          hoveredRowKeys,
          detailAlt1,
          afterTransformText,
          afterTransformRows,
          staleDetailCleared: staleDetailImg === null,
          detailAltBeforeEmpty,
          emptyAfterOmittedCardsText,
          detailClearedOnOmittedCards,
          unpinCount: window.__unpinCount,
        };
      }, tess18);

      assert.equal(pinnedRes.rowCount, 18);
      assert.equal(pinnedRes.hasScrollAttr, true);
      assert.ok(pinnedRes.scrollTargets.includes("discover-pool-pinned"));
      assert.ok(pinnedRes.interactiveTargets.includes("pinned-discover-preview"));
      assert.equal(pinnedRes.mountPoolRenders, 1);
      assert.equal(pinnedRes.mountRowRenders, 18);
      assert.equal(
        pinnedRes.afterHoverPoolRenders,
        1,
        "hovering a counter pool card must not rerender the whole CounterPoolCard"
      );
      assert.deepEqual(pinnedRes.hoveredRowKeys, ["TESS_CARD_1"]);
      assert.equal(pinnedRes.detailAlt1, "复读牌 1");
      assert.ok(pinnedRes.afterTransformText.includes("当前德鲁伊（已变身）· 共 2 张"));
      assert.ok(pinnedRes.afterTransformText.includes("背刺"));
      assert.equal(pinnedRes.afterTransformRows, 1);
      assert.equal(pinnedRes.staleDetailCleared, true, "stale hovered card detail clears after transform removes it");
      assert.equal(pinnedRes.detailAltBeforeEmpty, "背刺");
      assert.ok(pinnedRes.emptyAfterOmittedCardsText.includes("当前复读池为空（0 张）"));
      assert.equal(
        pinnedRes.detailClearedOnOmittedCards,
        true,
        "detail panel must clear immediately when live pool drops to 0 cards and Rust omits `cards`"
      );
      assert.equal(pinnedRes.unpinCount, 1);
    },
    { instrumentPool: true }
  );
});

test("NEUTRAL cards render cleanly and switching hover/pin across tess, shudderwock, and rommath works generically", async () => {
  const hoverSrc = readFileSync("src/overlay/HoverPreview.tsx", "utf8");
  const settingsSrc = readFileSync("src/components/CounterSettingsModal.tsx", "utf8");
  assert.doesNotMatch(hoverSrc, /tess_greymane/);
  assert.doesNotMatch(settingsSrc, /tess_greymane/);

  const shudderCounter = {
    id: "shudderwock",
    label: "沙德沃克",
    value: "3张",
    subText: null,
    tone: "active",
    details: ["将复读 3 次战吼（共 2 种）"],
    cards: [
      {
        cardId: "CFM_603",
        name: "脏鼠",
        cost: 2,
        cardClass: "NEUTRAL",
        classes: ["NEUTRAL"],
        text: "嘲讽，战吼：使你的对手随机从手牌中召唤一个随从。",
        count: 1,
      },
      {
        cardId: "FP1_030",
        name: "洛欧塞布",
        cost: 5,
        cardClass: "NEUTRAL",
        classes: ["NEUTRAL"],
        text: "战吼：下个回合敌方法术的法力值消耗增加（5）点。",
        count: 2,
      },
    ],
    poolTitle: "沙德沃克战吼池",
    poolSubtitle: "共 3 次 · 2 种",
  };

  const rommathCounter = {
    id: "rommath",
    label: "罗曼斯",
    value: "2张",
    subText: null,
    tone: "active",
    details: ["将复读 2 个套外法术（共 2 种）"],
    cards: [
      {
        cardId: "GAME_005",
        name: "幸运币",
        cost: 0,
        cardClass: "NEUTRAL",
        classes: ["NEUTRAL"],
        text: "在本回合中，获得一个法力水晶。",
        count: 1,
      },
      {
        cardId: "CS2_029",
        name: "火球术",
        cost: 4,
        cardClass: "MAGE",
        classes: ["MAGE"],
        text: "造成6点伤害。",
        count: 1,
      },
    ],
    poolTitle: "罗曼斯法术池",
    poolSubtitle: "套外法术 · 共 2 个 · 2 种",
  };

  const tessCounter = makeTessCounter(makePoolCards(3));
  const liveState = {
    inGame: true,
    playerCounters: [tessCounter, shudderCounter],
    opponentCounters: [rommathCounter],
  };

  assert.equal(resolveLivePinnedCounter(liveState, "player", "tess_greymane", []).label, "我方 · 苔丝");
  assert.equal(resolveLivePinnedCounter(liveState, "player", "shudderwock", []).label, "我方 · 沙德沃克");
  assert.equal(resolveLivePinnedCounter(liveState, "opponent", "rommath", []).label, "敌方 · 罗曼斯");
  assert.equal(resolveLivePinnedCounter(liveState, "player", "shudderwock", ["shudderwock"]), null);
  assert.equal(resolvePinToggleAction("pc-tess_greymane", "pc-shudderwock"), "switch");
  assert.equal(resolvePinToggleAction("pc-shudderwock", "oc-rommath"), "switch");
  assert.equal(resolvePinToggleAction("oc-rommath", "oc-rommath"), "unpin");

  await withCounterPreviewBundle(counterPreviewFixture, async (page) => {
    const result = await page.evaluate(
      async ({ tess, shudder, rommath }) => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        // 1. Hover Tess -> hover Shudderwock -> hover Rommath
        window.__renderCounter(tess, { pinned: false, targetKey: "pc-tess_greymane", side: "player" });
        const tessTitle = document.querySelector("[data-counter-pool-preview]").textContent;

        window.__renderCounter(shudder, { pinned: true, targetKey: "pc-shudderwock", side: "player" });
        await sleep(20);
        const shudderRows = [...document.querySelectorAll('[data-discover-pool-scroll="pinned"] .grid > div')];
        const loathebRow = shudderRows[1];
        const loathebTitle = loathebRow.getAttribute("title");
        const loathebText = loathebRow.textContent;
        const neutralDot = loathebRow.querySelector("span.rounded-full");
        const neutralDotBg = neutralDot ? getComputedStyle(neutralDot).backgroundColor : null;
        // Hover Loatheb to open CandidateDetailPanel.
        loathebRow.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: null }));
        await sleep(20);
        const detailBeforeSwitch = document.querySelector("[data-pinned-discover] img")?.getAttribute("alt") ?? null;

        // Switch pinned preview to opponent Rommath: stale Loatheb detail must clear, neutral coin badge renders cleanly.
        window.__renderCounter(rommath, { pinned: true, targetKey: "oc-rommath", side: "opponent" });
        await sleep(20);
        const rommathText = document.querySelector("[data-counter-pool-preview]").textContent;
        const detailAfterSwitch = document.querySelector("[data-pinned-discover] img");
        const coinRow = document.querySelector('[data-discover-pool-scroll="pinned"] .grid > div');
        const coinTitle = coinRow.getAttribute("title");
        const coinText = coinRow.textContent;

        return {
          tessTitle,
          shudderCount: shudderRows.length,
          loathebTitle,
          loathebText,
          neutralDotBg,
          detailBeforeSwitch,
          rommathText,
          detailClearedOnSwitch: detailAfterSwitch === null,
          coinTitle,
          coinText,
        };
      },
      { tess: tessCounter, shudder: shudderCounter, rommath: rommathCounter }
    );

    assert.ok(result.tessTitle.includes("苔丝复读池"));
    assert.equal(result.shudderCount, 2);
    assert.equal(result.loathebTitle, "洛欧塞布（中立）");
    assert.ok(result.loathebText.includes("5"));
    assert.ok(result.loathebText.includes("中"));
    assert.ok(result.loathebText.includes("×2"));
    assert.equal(result.neutralDotBg, "rgb(134, 134, 139)", "#86868b neutral dot");
    assert.equal(result.detailBeforeSwitch, "洛欧塞布");
    assert.ok(result.rommathText.includes("敌方 · 罗曼斯法术池"));
    assert.ok(result.rommathText.includes("套外法术 · 共 2 个 · 2 种"));
    assert.equal(result.detailClearedOnSwitch, true, "stale hovered detail clears when switching pinned pool counter");
    assert.equal(result.coinTitle, "幸运币（中立）");
    assert.ok(result.coinText.includes("0"));
    assert.ok(result.coinText.includes("中"));
    assert.ok(result.coinText.includes("幸运币"));
  });
});
