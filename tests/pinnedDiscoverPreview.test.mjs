import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  DISCOVER_POOL_WIDTH_PX,
  MAX_HOVER_POOL_CARDS,
  PINNED_POOL_MAX_HEIGHT_CAP_PX,
  PINNED_POOL_MAX_HEIGHT_CSS,
  PREVIEW_CARD_WIDTH_PX,
  PREVIEW_GAP_PX,
  VIEWPORT_MARGIN_PX,
  computePinnedPoolMaxHeightPx,
  computePreviewPosition,
  getDiscoverPoolFooterHint,
  getVisibleDiscoverCandidates,
  isDiscoverPinnableTarget,
  resolveEscapeAction,
  resolvePinToggleAction,
} from "../src/lib/pinnedDiscoverPreview.ts";

function makeCandidates(count) {
  return Array.from({ length: count }, (_, i) => ({
    dbfId: 1000 + i,
    cardId: `DISC_${i + 1}`,
    name: `候选牌 ${i + 1}`,
    cost: (i % 10) + 1,
    cardClass: "MAGE",
    rarity: "RARE",
    cardType: "SPELL",
    text: `效果描述 ${i + 1}`,
    set: "TEST",
    mechanics: [],
    collectible: true,
  }));
}

function makePool(count) {
  return {
    sourceCardId: "SRC_DISCOVER",
    sourceName: "发现源牌",
    ruleLabel: "发现法术",
    isStandardPool: true,
    totalCount: count,
    hitRatePercent: count > 0 ? Math.min(100, (3 / count) * 100) : 0,
    candidates: makeCandidates(count),
  };
}

test("pinnable target eligibility, double-click toggle state machine, and Esc priority", () => {
  const pool = makePool(30);

  // Player deck/hand/pinned/sideboard cards with discoverOwner or isHandCard are pinnable
  assert.equal(
    isDiscoverPinnableTarget(
      { kind: "card", cardId: "A", name: "牌A", cost: 2, text: "", discoverOwner: "player" },
      pool
    ),
    true
  );
  assert.equal(
    isDiscoverPinnableTarget(
      { kind: "card", cardId: "B", name: "牌B", cost: 2, text: "", isHandCard: true },
      pool
    ),
    true
  );
  // Opponent unrevealed hand card with creatorCardId is pinnable
  assert.equal(
    isDiscoverPinnableTarget(
      {
        kind: "oppHand",
        hand: {
          entityId: 42,
          zonePosition: 1,
          turnAcquired: 2,
          isMulligan: false,
          isCoin: false,
          isGenerated: true,
          creatorCardId: "CREATOR_1",
          revealedCardId: null,
        },
      },
      pool
    ),
    true
  );
  // Opponent revealed hand card, cards without pool, or counters are NOT pinnable
  assert.equal(
    isDiscoverPinnableTarget(
      {
        kind: "oppHand",
        hand: {
          entityId: 43,
          zonePosition: 2,
          turnAcquired: 2,
          isMulligan: false,
          isCoin: false,
          isGenerated: true,
          creatorCardId: "CREATOR_1",
          revealedCardId: "REV_CARD",
        },
      },
      pool
    ),
    false
  );
  assert.equal(
    isDiscoverPinnableTarget(
      { kind: "card", cardId: "A", name: "牌A", cost: 2, text: "", discoverOwner: "player" },
      null
    ),
    false
  );
  assert.equal(
    isDiscoverPinnableTarget(
      { kind: "counter", counter: { id: "c", label: "计数", value: "1", tone: "neutral", details: [] } },
      pool
    ),
    false
  );

  // Double-click toggle: pin -> unpin on same card -> switch on another card
  assert.equal(resolvePinToggleAction(null, "p-CARD_A"), "pin");
  assert.equal(resolvePinToggleAction("p-CARD_A", "p-CARD_A"), "unpin");
  assert.equal(resolvePinToggleAction("p-CARD_A", "p-CARD_B"), "switch");

  // Esc priority: always unpins pinnedPreview first (even when layout editing is unlocked)
  assert.equal(resolveEscapeAction({ hasPinnedPreview: true, overlayLocked: true }), "unpin_preview");
  assert.equal(resolveEscapeAction({ hasPinnedPreview: true, overlayLocked: false }), "unpin_preview");
  assert.equal(resolveEscapeAction({ hasPinnedPreview: false, overlayLocked: false }), "lock_overlay");
  assert.equal(resolveEscapeAction({ hasPinnedPreview: false, overlayLocked: true }), "none");
});

test("unlocked preview truncates at 24 cards with exact hints while pinned mode renders all 52 candidates", () => {
  assert.equal(MAX_HOVER_POOL_CARDS, 24);
  const candidates52 = makeCandidates(52);

  // Unlocked > 24
  const unlocked52 = getVisibleDiscoverCandidates(candidates52, false);
  assert.equal(unlocked52.shown.length, 24);
  assert.equal(unlocked52.hiddenCount, 28);
  assert.equal(
    getDiscoverPoolFooterHint(52, false),
    "池中另有 28 张 · 双击该牌锁定并滚动查看全部"
  );

  // Locked > 24: shows all 52 candidates with zero truncation
  const locked52 = getVisibleDiscoverCandidates(candidates52, true);
  assert.equal(locked52.shown.length, 52);
  assert.equal(locked52.hiddenCount, 0);
  assert.equal(locked52.shown[51].cardId, "DISC_52");
  assert.equal(getDiscoverPoolFooterHint(52, true), null);

  // Unlocked <= 24
  const candidates12 = makeCandidates(12);
  const unlocked12 = getVisibleDiscoverCandidates(candidates12, false);
  assert.equal(unlocked12.shown.length, 12);
  assert.equal(unlocked12.hiddenCount, 0);
  assert.equal(
    getDiscoverPoolFooterHint(12, false),
    "双击该牌可锁定并查看候选卡详情"
  );
  assert.equal(getDiscoverPoolFooterHint(24, false), "双击该牌可锁定并查看候选卡详情");
  assert.equal(getDiscoverPoolFooterHint(12, true), null);
});

test("pinned preview clamps top/left coordinates and maxHeight safely inside 720p and 1080p viewports", () => {
  assert.equal(PINNED_POOL_MAX_HEIGHT_CSS, "min(72vh, 560px)");
  assert.equal(computePinnedPoolMaxHeightPx(1080), PINNED_POOL_MAX_HEIGHT_CAP_PX);
  assert.equal(computePinnedPoolMaxHeightPx(720), 519);

  const totalWidth = PREVIEW_CARD_WIDTH_PX + DISCOVER_POOL_WIDTH_PX + PREVIEW_GAP_PX;

  // 1080p near bottom-right (PlayerPanel bottom card)
  const fhdBottomRight = computePreviewPosition({
    anchorRect: { left: 1660, right: 1900, top: 980 },
    viewportWidth: 1920,
    viewportHeight: 1080,
    totalWidth,
    estHeight: 400,
    pinned: true,
  });
  assert.equal(fhdBottomRight.openLeft, true);
  assert.ok(fhdBottomRight.topPx >= VIEWPORT_MARGIN_PX);
  assert.ok(fhdBottomRight.topPx + fhdBottomRight.pinnedMaxHeightPx <= 1080 - VIEWPORT_MARGIN_PX);
  assert.ok(fhdBottomRight.leftPx >= VIEWPORT_MARGIN_PX);
  assert.ok(fhdBottomRight.leftPx + totalWidth <= 1920 - VIEWPORT_MARGIN_PX);

  // 720p near bottom-left (OpponentPanel bottom card)
  const hdBottomLeft = computePreviewPosition({
    anchorRect: { left: 16, right: 256, top: 660 },
    viewportWidth: 1280,
    viewportHeight: 720,
    totalWidth,
    estHeight: 380,
    pinned: true,
  });
  assert.equal(hdBottomLeft.openLeft, false);
  assert.ok(hdBottomLeft.topPx >= VIEWPORT_MARGIN_PX);
  assert.ok(hdBottomLeft.topPx + hdBottomLeft.pinnedMaxHeightPx <= 720 - VIEWPORT_MARGIN_PX);
  assert.ok(hdBottomLeft.leftPx >= VIEWPORT_MARGIN_PX);
  assert.ok(hdBottomLeft.leftPx + totalWidth <= 1280 - VIEWPORT_MARGIN_PX);

  // Extreme top-left and narrow-right clamping
  const hdTop = computePreviewPosition({
    anchorRect: { left: 5, right: 120, top: 4 },
    viewportWidth: 1280,
    viewportHeight: 720,
    totalWidth,
    estHeight: 400,
    pinned: true,
  });
  assert.equal(hdTop.topPx, VIEWPORT_MARGIN_PX);
  assert.ok(hdTop.leftPx >= VIEWPORT_MARGIN_PX);

  const clampedRight = computePreviewPosition({
    anchorRect: { left: 500, right: 1180, top: 200 },
    viewportWidth: 1280,
    viewportHeight: 720,
    totalWidth,
    estHeight: 400,
    pinned: true,
  });
  assert.ok(clampedRight.leftPx + totalWidth <= 1280 - VIEWPORT_MARGIN_PX);
});

test("HoverPreview, OverlayApp, and DraggablePanel wire pinned discover locking, scrolling, and interactivity cleanly", () => {
  const draggableSrc = readFileSync("src/overlay/DraggablePanel.tsx", "utf8");
  assert.match(draggableSrc, /if \(isLiveDrag\) \{\s*if \(!locked \|\| positionLocked\) return;\s*if \(e\.detail >= 2\) return;/);

  const hoverSrc = readFileSync("src/overlay/HoverPreview.tsx", "utf8");
  assert.match(hoverSrc, /PINNED_POOL_MAX_HEIGHT_CSS/);
  assert.match(hoverSrc, /已锁定/);
  assert.match(hoverSrc, /aria-label="关闭并解锁发现池"/);
  assert.match(hoverSrc, /registerInteractiveTarget\?\.\("pinned-discover-preview"\)/);
  assert.match(hoverSrc, /registerScrollContainer\?\.\("discover-pool-pinned"\)/);
  assert.match(hoverSrc, /pointer-events-auto/);
  assert.match(hoverSrc, /flex-1 min-h-0 overflow-y-auto/);
  assert.match(hoverSrc, /pinned && activeHoveredCandidate \?/);
  assert.match(hoverSrc, /<img\s+key=\{card\.cardId\}/);
  assert.match(hoverSrc, /decoding="async"/);
  assert.match(hoverSrc, /aspect-\[512\/717\]/);
  assert.match(hoverSrc, /SCROLL_HOVER_COOLDOWN_MS = 220/);
  assert.match(hoverSrc, /HOVER_INTENT_DELAY_MS = 80/);
  assert.match(hoverSrc, /throttleHoverOnScroll = false/);
  assert.match(hoverSrc, /getCardArtPath\(pinnedCandidateId, "render"\)/);

  const overlaySrc = readFileSync("src/overlay/OverlayApp.tsx", "utf8");
  assert.doesNotMatch(overlaySrc, /pinnedHoveredCandidate/);
  assert.match(overlaySrc, /throttleHoverOnScroll=\{macDrag\}/);
  assert.match(overlaySrc, /"pinnable-discover-target"/);
  assert.match(overlaySrc, /syncInteractiveHotspot/);
  assert.match(overlaySrc, /window\.addEventListener\("dblclick", onDblClick, \{ capture: true \}\)/);
  assert.match(overlaySrc, /window\.removeEventListener\("dblclick", onDblClick, true\)/);
  assert.match(overlaySrc, /resolveEscapeAction\(/);
  assert.match(overlaySrc, /resolvePinToggleAction\(/);
  assert.match(overlaySrc, /isDiscoverPinnableTarget\(/);
  assert.match(overlaySrc, /if \(!showGameplayPanels \|\| !state\?\.inGame\)/);
});


async function withHoverPreviewBundle(contents, run) {
  const { build } = await import("esbuild");
  const { chromium } = await import("playwright-core");
  const bundle = await build({
    stdin: { contents, loader: "tsx", resolveDir: process.cwd() },
    bundle: true,
    jsx: "automatic",
    write: false,
    define: { "process.env.NODE_ENV": '"production"' },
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
    await page.setContent('<div id="root"></div>');
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await run(page);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

const pinnedHoverFixture = [
  'import React from "react";',
  'import { createRoot } from "react-dom/client";',
  'import { flushSync } from "react-dom";',
  'import { HoverPreview } from "./src/overlay/HoverPreview";',
  'window.__calls = [];',
  'window.__callLog = [];',
  'window.__scrollLog = [];',
  'window.__artRequests = [];',
  'window.__noArtPaths = false;',
  'window.__TAURI_INTERNALS__ = {',
  '  invoke: async (cmd, args) => {',
  '    if (cmd === "get_card_art_path") {',
  '      window.__artRequests.push(args);',
  '      if (window.__noArtPaths) return null;',
  '      return args && args.cardId ? "/art/" + args.cardId + "-" + args.kind + ".png" : null;',
  '    }',
  '    return null;',
  '  },',
  '  transformCallback: (fn) => fn,',
  '  convertFileSrc: (path) => "asset://localhost/" + encodeURIComponent(path),',
  '};',
  'let root = null;',
  'let current = { count: 8, prefix: "A", pinned: true, targetKey: "t1", throttle: undefined, cachedRenderSrc: {} };',
  'const hovered = { kind: "card", cardId: "SRC", name: "发现源牌", cost: 2, text: "发现一张牌", targetKey: "t1", rect: { left: 100, right: 240, top: 100, bottom: 220, width: 140, height: 120, x: 100, y: 100, toJSON: () => ({}) } };',
  'const pools = {};',
  'const makePool = (count, prefix) => {',
  '  const key = count + ":" + prefix;',
  '  if (!pools[key]) {',
  '    pools[key] = {',
  '      sourceCardId: "SRC", sourceName: "发现源牌", ruleLabel: "发现法术", isStandardPool: true,',
  '      totalCount: count, hitRatePercent: 50,',
  '      candidates: Array.from({ length: count }, (_, i) => ({',
  '        dbfId: 1000 + i, cardId: prefix + (i + 1), name: prefix + "候选 " + (i + 1),',
  '        cost: 1, cardClass: "MAGE", rarity: "RARE", cardType: "SPELL", text: "", set: "TEST", mechanics: [], collectible: true,',
  '      })),',
  '    };',
  '  }',
  '  return pools[key];',
  '};',
  'const render = () => {',
  '  const container = document.getElementById("root");',
  '  if (!root) root = createRoot(container);',
  '  const hoveredItem = Object.assign({}, hovered, { targetKey: current.targetKey });',
  '  const props = {',
  '    hovered: hoveredItem,',
  '    locale: "zhCN",',
  '    cachedRenderSrc: current.cachedRenderSrc,',
  '    relatedCards: [],',
  '    hoveredDiscoverInfo: makePool(current.count, current.prefix),',
  '    showRelatedCards: false,',
  '    pinned: current.pinned,',
  '    onCandidateHover: (card) => {',
  '      const value = card ? card.cardId : null;',
  '      window.__calls.push(value);',
  '      window.__callLog.push({ value, t: performance.now() });',
  '    },',
  '  };',
  '  if (current.throttle !== undefined) props.throttleHoverOnScroll = current.throttle;',
  '  flushSync(() => root.render(React.createElement(HoverPreview, props)));',
  '  const list = document.querySelector(".overflow-y-auto");',
  '  if (list && !list.__hooked) {',
  '    list.__hooked = true;',
  '    list.addEventListener("scroll", () => window.__scrollLog.push(performance.now()));',
  '  }',
  '};',
  'window.__mount = (count, prefix, opts) => {',
  '  current = Object.assign({}, current, {',
  '    count: count === undefined ? current.count : count,',
  '    prefix: prefix === undefined ? current.prefix : prefix,',
  '  }, opts || {});',
  '  render();',
  '};',
  'window.__update = (patch) => {',
  '  current = Object.assign({}, current, patch);',
  '  render();',
  '};',
  'window.__unmount = () => { if (root) { flushSync(() => root.unmount()); root = null; } };',
  'window.__list = () => document.querySelector(".overflow-y-auto");',
  'window.__grid = () => window.__list().querySelector(".grid");',
  'window.__cards = () => [...window.__grid().children];',
  'window.__cardIdAt = (x, y) => {',
  '  const index = window.__cards().findIndex((card) => {',
  '    const rect = card.getBoundingClientRect();',
  '    return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;',
  '  });',
  '  return index >= 0 ? current.prefix + (index + 1) : null;',
  '};',
  'window.__hoverCard = (index) => {',
  '  window.__cards()[index].dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: null }));',
  '};',
  'window.__leaveCard = (index) => {',
  '  window.__cards()[index].dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: window.__grid() }));',
  '};',
  'window.__exitListFromCard = (index) => {',
  '  window.__cards()[index].dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body }));',
  '};',
  'window.__leaveList = () => {',
  '  window.__list().dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body }));',
  '};',
  'window.__scroll = () => {',
  '  window.__list().dispatchEvent(new Event("scroll"));',
  '};',
  'window.__detail = () => {',
  '  const img = document.querySelector("[data-pinned-discover] img");',
  '  return img ? { alt: img.getAttribute("alt"), src: img.getAttribute("src"), decoding: img.getAttribute("decoding") } : null;',
  '};',
  'window.__artPlaceholder = () => {',
  '  const img = document.querySelector("[data-pinned-discover] img");',
  '  return img && img.parentElement ? img.parentElement.className : null;',
  '};',
].join(String.fromCharCode(10));

test("Windows (throttle omitted or false) keeps 0-delay candidate hover even right after scrolling", async () => {
  for (const throttle of [undefined, false]) {
    await withHoverPreviewBundle(pinnedHoverFixture, async (page) => {
      const result = await page.evaluate(async (mode) => {
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        window.__mount(30, "W", { throttle: mode });
        window.__calls.length = 0;
        window.__hoverCard(0);
        const immediateEnter = [...window.__calls];
        window.__leaveCard(0);
        const immediateLeave = [...window.__calls];
        window.__calls.length = 0;
        // Even right after a scroll or a scrollTop change, hover stays instant.
        window.__scroll();
        window.__list().scrollTop += 24;
        window.__hoverCard(1);
        const afterScrollEnter = [...window.__calls];
        window.__leaveCard(1);
        const afterScrollLeave = [...window.__calls];
        await sleep(320);
        const afterIdle = [...window.__calls];
        return { immediateEnter, immediateLeave, afterScrollEnter, afterScrollLeave, afterIdle };
      }, throttle);
      assert.deepEqual(result.immediateEnter, ["W1"]);
      assert.deepEqual(result.immediateLeave, ["W1", null]);
      assert.deepEqual(result.afterScrollEnter, ["W2"]);
      assert.deepEqual(result.afterScrollLeave, ["W2", null]);
      assert.deepEqual(result.afterIdle, ["W2", null], "no delayed timers on Windows");
    });
  }
});

test("macOS throttling debounces hover intent by 80ms and suppresses fast sweeps", async () => {
  await withHoverPreviewBundle(pinnedHoverFixture, async (page) => {
    const result = await page.evaluate(async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      window.__mount(8, "A", { throttle: true });
      window.__calls.length = 0;
      window.__hoverCard(0);
      const syncEnter = [...window.__calls];
      await sleep(40);
      const midEnter = [...window.__calls];
      await sleep(55);
      const settledEnter = [...window.__calls];
      window.__leaveCard(0);
      const syncLeave = [...window.__calls];
      await sleep(40);
      const midLeave = [...window.__calls];
      await sleep(55);
      const settledLeave = [...window.__calls];
      // Fast sweep A1 -> A2 -> A3 should not commit anything until it rests.
      window.__calls.length = 0;
      window.__hoverCard(0);
      await sleep(25);
      window.__leaveCard(0);
      window.__hoverCard(1);
      await sleep(25);
      window.__leaveCard(1);
      window.__hoverCard(2);
      await sleep(30);
      const duringSweep = [...window.__calls];
      await sleep(65);
      const afterSweep = [...window.__calls];
      await sleep(120);
      const afterSweepIdle = [...window.__calls];
      // Starting a scroll cancels a pending 80ms intent timer.
      window.__calls.length = 0;
      window.__hoverCard(3);
      await sleep(30);
      window.__scroll();
      await sleep(70);
      const afterScrollInterrupt = [...window.__calls];
      await sleep(200);
      const afterCooldownCommit = [...window.__calls];
      return {
        syncEnter, midEnter, settledEnter, syncLeave, midLeave, settledLeave,
        duringSweep, afterSweep, afterSweepIdle, afterScrollInterrupt, afterCooldownCommit,
      };
    });
    assert.deepEqual(result.syncEnter, []);
    assert.deepEqual(result.midEnter, []);
    assert.deepEqual(result.settledEnter, ["A1"]);
    assert.deepEqual(result.syncLeave, ["A1"], "leaving also waits for the debounce window");
    assert.deepEqual(result.midLeave, ["A1"]);
    assert.deepEqual(result.settledLeave, ["A1", null]);
    assert.deepEqual(result.duringSweep, []);
    assert.deepEqual(result.afterSweep, ["A3"], "only the rested card commits once");
    assert.deepEqual(result.afterSweepIdle, ["A3"]);
    assert.deepEqual(result.afterScrollInterrupt, [], "scroll cancels the pending intent timer");
    assert.deepEqual(result.afterCooldownCommit, ["A4"], "the pending card commits after the scroll cooldown");
  });
});

test("macOS scroll cooldown holds hovers for 220ms and commits only the last card after settling", async () => {
  await withHoverPreviewBundle(pinnedHoverFixture, async (page) => {
    const result = await page.evaluate(async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      window.__mount(8, "A", { throttle: true });
      window.__calls.length = 0;
      window.__scroll();
      window.__hoverCard(0);
      window.__leaveCard(0);
      window.__hoverCard(1);
      window.__scroll();
      window.__hoverCard(2);
      const duringScroll = [...window.__calls];
      window.__scroll();
      await sleep(60);
      window.__hoverCard(3);
      window.__scroll();
      await sleep(90);
      const beforeExpiry = [...window.__calls];
      await sleep(90);
      const after150 = [...window.__calls];
      await sleep(80);
      const afterSettle = [...window.__calls];
      await sleep(150);
      const afterSettleIdle = [...window.__calls];
      window.__calls.length = 0;
      window.__scroll();
      window.__hoverCard(4);
      window.__leaveCard(4);
      await sleep(250);
      const afterLeavePending = [...window.__calls];
      return { duringScroll, beforeExpiry, after150, afterSettle, afterSettleIdle, afterLeavePending };
    });
    assert.deepEqual(result.duringScroll, []);
    assert.deepEqual(result.beforeExpiry, [], "150ms is still inside the 220ms cooldown");
    assert.deepEqual(result.after150, []);
    assert.deepEqual(result.afterSettle, ["A4"]);
    assert.deepEqual(result.afterSettleIdle, ["A4"]);
    assert.deepEqual(result.afterLeavePending, [], "leaving the pending card cancels the commit");
  });
});

test("macOS container leave clears everything immediately with no ghost preview", async () => {
  await withHoverPreviewBundle(pinnedHoverFixture, async (page) => {
    const result = await page.evaluate(async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      window.__mount(8, "A", { throttle: true });
      window.__calls.length = 0;
      window.__scroll();
      window.__hoverCard(0);
      const armed = [...window.__calls];
      window.__exitListFromCard(0);
      const afterExit = [...window.__calls];
      await sleep(260);
      const afterExitWait = [...window.__calls];
      window.__calls.length = 0;
      window.__scroll();
      window.__hoverCard(1);
      window.__leaveList();
      const afterListLeave = [...window.__calls];
      await sleep(260);
      const afterListLeaveWait = [...window.__calls];
      // Leaving the list while a non-scroll intent timer is pending cancels it.
      window.__calls.length = 0;
      window.__hoverCard(2);
      await sleep(30);
      window.__exitListFromCard(2);
      const afterIntentExit = [...window.__calls];
      await sleep(120);
      const afterIntentExitWait = [...window.__calls];
      return { armed, afterExit, afterExitWait, afterListLeave, afterListLeaveWait, afterIntentExit, afterIntentExitWait };
    });
    assert.deepEqual(result.armed, []);
    assert.deepEqual(result.afterExit, [null]);
    assert.deepEqual(result.afterExitWait, [null]);
    assert.deepEqual(result.afterListLeave, [null]);
    assert.deepEqual(result.afterListLeaveWait, [null]);
    assert.deepEqual(result.afterIntentExit, [null]);
    assert.deepEqual(result.afterIntentExitWait, [null], "no ghost commit after leaving with pending intent");
  });
});

test("macOS clears timers on unmount, pool switch and throttle toggle without leaking callbacks", async () => {
  await withHoverPreviewBundle(pinnedHoverFixture, async (page) => {
    const result = await page.evaluate(async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      window.__mount(8, "A", { throttle: true });
      window.__calls.length = 0;
      window.__scroll();
      window.__hoverCard(0);
      window.__unmount();
      await sleep(260);
      const afterUnmountWait = [...window.__calls];
      window.__mount(8, "B", { throttle: true });
      window.__calls.length = 0;
      window.__hoverCard(0);
      const immediateAfterRemount = [...window.__calls];
      await sleep(95);
      const settledAfterRemount = [...window.__calls];
      window.__calls.length = 0;
      window.__hoverCard(1);
      await sleep(30);
      window.__unmount();
      await sleep(120);
      const afterIntentUnmount = [...window.__calls];
      window.__mount(8, "B", { throttle: true });
      window.__calls.length = 0;
      window.__scroll();
      window.__hoverCard(0);
      window.__scroll();
      window.__update({ prefix: "C" });
      window.__calls.length = 0;
      window.__hoverCard(1);
      await sleep(95);
      const afterPoolSwitchHover = [...window.__calls];
      await sleep(240);
      const afterPoolSwitchWait = [...window.__calls];
      // Switching throttle true -> false cancels pending intent timers.
      window.__calls.length = 0;
      window.__update({ prefix: "A", throttle: true });
      window.__hoverCard(0);
      await sleep(30);
      window.__update({ throttle: false });
      await sleep(120);
      const afterThrottleOff = [...window.__calls];
      window.__hoverCard(2);
      const immediateAfterThrottleOff = [...window.__calls];
      return {
        afterUnmountWait, immediateAfterRemount, settledAfterRemount, afterIntentUnmount,
        afterPoolSwitchHover, afterPoolSwitchWait, afterThrottleOff, immediateAfterThrottleOff,
      };
    });
    assert.deepEqual(result.afterUnmountWait, []);
    assert.deepEqual(result.immediateAfterRemount, [], "macOS hover waits for the 80ms intent");
    assert.deepEqual(result.settledAfterRemount, ["B1"]);
    assert.deepEqual(result.afterIntentUnmount, [], "pending intent timer is cleared on unmount");
    assert.deepEqual(result.afterPoolSwitchHover, ["C2"]);
    assert.deepEqual(result.afterPoolSwitchWait, ["C2"], "no stale callback from the old pool");
    assert.deepEqual(result.afterThrottleOff, [], "turning throttling off clears pending timers");
    assert.deepEqual(result.immediateAfterThrottleOff, ["A3"]);
  });
});

test("macOS suppresses the first cross-card events after a real wheel or scrollTop change and commits after 220ms", async () => {
  await withHoverPreviewBundle(pinnedHoverFixture, async (page) => {
    await page.addStyleTag({
      content:
        ".fixed { position: fixed; } .flex { display: flex; }" +
        ".items-start { align-items: flex-start; } .gap-2 { gap: 8px; }" +
        ".w-52 { width: 208px; }" +
        ".overflow-y-auto { overflow-y: auto; max-height: 96px; width: 272px; }" +
        ".grid { display: grid; grid-template-columns: 1fr 1fr; }" +
        ".grid > div { height: 24px; box-sizing: border-box; }",
    });
    const point = await page.evaluate(() => {
      window.__mount(30, "W", { throttle: true });
      const rect = window.__cards()[2].getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    await page.evaluate(() => {
      window.__calls.length = 0;
      window.__callLog.length = 0;
      window.__scrollLog.length = 0;
      window.__t0 = performance.now();
    });
    await page.mouse.move(point.x, point.y);
    await page.waitForTimeout(150);
    const settledHover = await page.evaluate(
      ({ x, y }) => ({
        calls: window.__calls.slice(),
        log: window.__callLog.slice(),
        under: window.__cardIdAt(x, y),
        t0: window.__t0,
      }),
      point
    );
    assert.deepEqual(settledHover.calls, [settledHover.under]);
    assert.ok(
      settledHover.log[0].t - settledHover.t0 >= 70,
      "macOS stationary hover waits for the 80ms intent before committing"
    );

    await page.evaluate(() => {
      window.__calls.length = 0;
      window.__callLog.length = 0;
      window.__scrollLog.length = 0;
    });
    await page.mouse.wheel(0, 48);
    await page.waitForTimeout(40);
    const early = await page.evaluate(() => ({ calls: window.__calls.slice(), scrollTop: window.__list().scrollTop }));
    await page.waitForTimeout(260);
    const late = await page.evaluate(
      ({ x, y }) => ({
        calls: window.__calls.slice(),
        log: window.__callLog.slice(),
        scrollLog: window.__scrollLog.slice(),
        under: window.__cardIdAt(x, y),
        scrollTop: window.__list().scrollTop,
      }),
      point
    );
    assert.deepEqual(early.calls, [], "wheel first step must not trigger an immediate null or swap");
    assert.ok(late.scrollTop > 0, "real wheel must scroll the pinned list");
    assert.ok(late.calls.length <= 1, "only the card under the pointer may commit");
    if (late.calls.length === 1) {
      assert.deepEqual(late.calls, [late.under]);
      assert.ok(late.log[0].value !== null);
      assert.ok(late.scrollLog.length >= 1, "wheel emits a scroll event");
      assert.ok(
        late.log[0].t - Math.min(...late.scrollLog) >= 200,
        "commit waits for the 220ms cooldown instead of firing on the pre-scroll boundary event"
      );
    }

    const direct = await page.evaluate(async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      window.__unmount();
      window.__mount(30, "W", { throttle: true });
      window.__calls.length = 0;
      window.__callLog.length = 0;
      window.__scrollLog.length = 0;
      window.__hoverCard(2);
      await sleep(95);
      const preHover = window.__calls.slice();
      window.__calls.length = 0;
      const list = window.__list();
      const cards = window.__cards();
      const rect = cards[2].getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      list.scrollTop += 48;
      const targetIndex = window.__cards().findIndex((card) => {
        const box = card.getBoundingClientRect();
        return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
      });
      const targetId = "W" + (targetIndex + 1);
      window.__cards()[2].dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: window.__grid() }));
      window.__cards()[targetIndex].dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: null }));
      const firstStep = window.__calls.slice();
      window.__scroll();
      const afterScrollEvent = window.__calls.slice();
      await sleep(150);
      const after150 = window.__calls.slice();
      await sleep(110);
      const settled = window.__calls.slice();
      return { preHover, targetId, firstStep, afterScrollEvent, after150, settled, scrollTop: list.scrollTop };
    });
    assert.deepEqual(direct.preHover, ["W3"]);
    assert.ok(direct.scrollTop > 0);
    assert.deepEqual(direct.firstStep, [], "scrollTop change suppresses the pre-scroll mouseout/mouseover");
    assert.deepEqual(direct.afterScrollEvent, []);
    assert.deepEqual(direct.after150, [], "150ms is still inside the 220ms cooldown");
    assert.deepEqual(direct.settled, [direct.targetId]);
  });
});

test("CandidateDetailPanel uses async decoding, a fixed aspect placeholder and never re-decodes a loaded card", async () => {
  await withHoverPreviewBundle(pinnedHoverFixture, async (page) => {
    const result = await page.evaluate(async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      window.__noArtPaths = true;
      window.__mount(8, "A", { throttle: false });
      const initial = window.__detail();
      const placeholder = window.__artPlaceholder();
      window.__hoverCard(1);
      await sleep(10);
      const remote = window.__detail();
      const img = document.querySelector("[data-pinned-discover] img");
      img.dispatchEvent(new Event("load"));
      await sleep(10);
      window.__update({ cachedRenderSrc: { A2: "asset://local/cached-A2.png" } });
      await sleep(10);
      const afterLateCache = window.__detail();
      // Next time the same card is previewed, the cached path is used directly.
      window.__leaveCard(1);
      await sleep(10);
      window.__hoverCard(1);
      await sleep(10);
      const secondPreview = window.__detail();
      return { initial, placeholder, remote, afterLateCache, secondPreview };
    });
    assert.ok((result.placeholder || "").includes("aspect-[512/717]"));
    assert.ok((result.placeholder || "").includes("w-full"));
    assert.equal(result.remote.decoding, "async");
    assert.equal(result.remote.alt, "A候选 2");
    assert.ok(result.remote.src.includes("A2"), "first preview uses the remote card render URL");
    assert.equal(result.afterLateCache.src, result.remote.src, "late cache path must not swap a loaded src");
    assert.equal(result.secondPreview.src, "asset://local/cached-A2.png", "next preview hits the cache directly");
  });
});

test("HoverPreview keeps pinned candidate state and local art cache internally without touching OverlayApp", async () => {
  await withHoverPreviewBundle(pinnedHoverFixture, async (page) => {
    const result = await page.evaluate(async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      window.__noArtPaths = false;
      window.__mount(8, "A", { throttle: false });
      const initial = window.__detail();
      window.__hoverCard(1);
      await sleep(20);
      const hovered = window.__detail();
      const artRequestsAfterHover = window.__artRequests.slice();
      window.__leaveCard(1);
      await sleep(20);
      const afterLeave = window.__detail();
      // Previewing the same candidate again reuses the local art cache.
      window.__hoverCard(1);
      await sleep(20);
      const replayed = window.__detail();
      const artRequestsAfterReplay = window.__artRequests.length;
      // Cached art supplied by the host skips the local art request entirely.
      window.__update({ cachedRenderSrc: { A3: "asset://local/cached-A3.png" } });
      window.__leaveCard(1);
      window.__hoverCard(2);
      await sleep(20);
      const cachedPreview = window.__detail();
      const artRequestsAfterCached = window.__artRequests.length;
      window.__leaveCard(2);
      window.__update({ cachedRenderSrc: {} });
      // Resetting by targetKey, pool and pin toggle clears the internal candidate.
      window.__update({ targetKey: "t2", throttle: false });
      await sleep(20);
      const afterTargetChange = window.__detail();
      window.__hoverCard(2);
      await sleep(20);
      const beforePoolSwap = window.__detail();
      window.__update({ prefix: "C" });
      await sleep(20);
      const afterPoolSwap = window.__detail();
      window.__hoverCard(1);
      await sleep(20);
      const beforeUnpin = window.__detail();
      window.__update({ pinned: false });
      await sleep(20);
      const unpinnedDetail = window.__detail();
      window.__update({ pinned: true });
      await sleep(20);
      const afterRepin = window.__detail();
      return {
        initial, hovered, artRequestsAfterHover, afterLeave, replayed, artRequestsAfterReplay,
        cachedPreview, artRequestsAfterCached,
        afterTargetChange, beforePoolSwap, afterPoolSwap, beforeUnpin, unpinnedDetail, afterRepin,
      };
    });
    assert.equal(result.initial.alt, "发现源牌");
    assert.equal(result.hovered.alt, "A候选 2");
    assert.equal(result.artRequestsAfterHover.length, 1);
    assert.deepEqual(result.artRequestsAfterHover[0], { cardId: "A2", kind: "render" });
    assert.ok(result.hovered.src.includes("asset://localhost/"), "internal art cache feeds the detail panel");
    assert.equal(result.afterLeave.alt, "发现源牌");
    assert.equal(result.replayed.alt, "A候选 2");
    assert.equal(result.artRequestsAfterReplay, 1, "local cache avoids a second art request");
    assert.equal(result.cachedPreview.src, "asset://local/cached-A3.png");
    assert.equal(result.artRequestsAfterCached, 1, "host cached art skips the local art request");
    assert.equal(result.afterTargetChange.alt, "发现源牌");
    assert.equal(result.beforePoolSwap.alt, "A候选 3");
    assert.equal(result.afterPoolSwap.alt, "发现源牌");
    assert.equal(result.beforeUnpin.alt, "C候选 2");
    assert.equal(result.unpinnedDetail, null);
    assert.equal(result.afterRepin.alt, "发现源牌");
  });
});
