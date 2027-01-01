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
  assert.match(hoverSrc, /pinned && hoveredCandidate \?/);
  assert.match(hoverSrc, /<img\s+key=\{card\.cardId\}/);

  const overlaySrc = readFileSync("src/overlay/OverlayApp.tsx", "utf8");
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
  'let root = null;',
  'const hovered = {',
  '  kind: "card", cardId: "SRC", name: "发现源牌", cost: 2, text: "发现一张牌",',
  '  rect: { left: 100, right: 240, top: 100, bottom: 220, width: 140, height: 120, x: 100, y: 100, toJSON: () => ({}) },',
  '};',
  'const makePool = (count, prefix) => ({',
  '  sourceCardId: "SRC", sourceName: "发现源牌", ruleLabel: "发现法术", isStandardPool: true,',
  '  totalCount: count, hitRatePercent: 50,',
  '  candidates: Array.from({ length: count }, (_, i) => ({',
  '    dbfId: 1000 + i, cardId: prefix + (i + 1), name: prefix + "候选 " + (i + 1),',
  '    cost: 1, cardClass: "MAGE", rarity: "RARE", cardType: "SPELL", text: "", set: "TEST", mechanics: [], collectible: true,',
  '  })),',
  '});',
  'window.__mount = (count, prefix) => {',
  '  const container = document.getElementById("root");',
  '  if (!root) root = createRoot(container);',
  '  window.__prefix = prefix;',
  '  flushSync(() => root.render(',
  '    React.createElement(HoverPreview, {',
  '      hovered, locale: "zhCN", cachedRenderSrc: {}, relatedCards: [],',
  '      hoveredDiscoverInfo: makePool(count, prefix), showRelatedCards: false, pinned: true,',
  '      hoveredCandidate: null,',
  '      onCandidateHover: (card) => {',
  '        const value = card ? card.cardId : null;',
  '        window.__calls.push(value);',
  '        window.__callLog.push({ value, t: performance.now() });',
  '      },',
  '    })',
  '  ));',
  '  const list = document.querySelector(".overflow-y-auto");',
  '  if (list && !list.__hooked) {',
  '    list.__hooked = true;',
  '    list.addEventListener("scroll", () => window.__scrollLog.push(performance.now()));',
  '  }',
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
  '  return index >= 0 ? window.__prefix + (index + 1) : null;',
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
].join(String.fromCharCode(10));

test("pinned discover pool keeps zero-delay hover outside scrolling and commits only the last hovered card after scroll settles", async () => {
  await withHoverPreviewBundle(pinnedHoverFixture, async (page) => {
    const result = await page.evaluate(async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      window.__mount(8, "A");
      window.__calls.length = 0;
      // 1) Without scrolling: hover and leave respond immediately.
      window.__hoverCard(0);
      const immediateEnter = [...window.__calls];
      window.__leaveCard(0);
      const immediateLeave = [...window.__calls];
      window.__calls.length = 0;
      // 2) During scrolling: crosses and leaves stay silent, repeated scroll renews.
      window.__scroll();
      window.__hoverCard(0);
      window.__leaveCard(0);
      window.__hoverCard(1);
      window.__scroll();
      window.__hoverCard(2);
      const duringScroll = [...window.__calls];
      window.__scroll();
      await sleep(60);
      const midScroll = [...window.__calls];
      window.__hoverCard(3);
      window.__scroll();
      await sleep(90);
      const beforeExpiry = [...window.__calls];
      await sleep(80);
      const afterSettle = [...window.__calls];
      await sleep(150);
      const afterSettleIdle = [...window.__calls];
      // Leaving the last hovered card during cooldown clears the pending card.
      window.__calls.length = 0;
      window.__scroll();
      window.__hoverCard(4);
      window.__leaveCard(4);
      await sleep(170);
      const afterLeavePending = [...window.__calls];
      return { immediateEnter, immediateLeave, duringScroll, midScroll, beforeExpiry, afterSettle, afterSettleIdle, afterLeavePending };
    });
    assert.deepEqual(result.immediateEnter, ["A1"]);
    assert.deepEqual(result.immediateLeave, ["A1", null]);
    assert.deepEqual(result.duringScroll, []);
    assert.deepEqual(result.midScroll, []);
    assert.deepEqual(result.beforeExpiry, []);
    assert.deepEqual(result.afterSettle, ["A4"]);
    assert.deepEqual(result.afterSettleIdle, ["A4"]);
    assert.deepEqual(result.afterLeavePending, [], "leaving the pending card cancels the commit");
  });
});

test("pinned discover pool clears pending hover when the pointer leaves during scroll without ghost previews", async () => {
  await withHoverPreviewBundle(pinnedHoverFixture, async (page) => {
    const result = await page.evaluate(async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      window.__mount(8, "A");
      window.__calls.length = 0;
      window.__scroll();
      window.__hoverCard(0);
      const armed = [...window.__calls];
      // Leaving the last card for outside the container fires the list mouseleave.
      window.__exitListFromCard(0);
      const afterExit = [...window.__calls];
      await sleep(180);
      const afterExitWait = [...window.__calls];
      window.__calls.length = 0;
      // Direct container mouseleave during scroll behaves the same way.
      window.__scroll();
      window.__hoverCard(1);
      window.__leaveList();
      const afterListLeave = [...window.__calls];
      await sleep(180);
      const afterListLeaveWait = [...window.__calls];
      return { armed, afterExit, afterExitWait, afterListLeave, afterListLeaveWait };
    });
    assert.deepEqual(result.armed, []);
    assert.deepEqual(result.afterExit, [null]);
    assert.deepEqual(result.afterExitWait, [null]);
    assert.deepEqual(result.afterListLeave, [null]);
    assert.deepEqual(result.afterListLeaveWait, [null]);
  });
});

test("pinned discover pool clears timers on unmount and pool switch without leaking stale callbacks", async () => {
  await withHoverPreviewBundle(pinnedHoverFixture, async (page) => {
    const result = await page.evaluate(async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      window.__mount(8, "A");
      window.__calls.length = 0;
      window.__scroll();
      window.__hoverCard(0);
      const armedBeforeUnmount = [...window.__calls];
      window.__unmount();
      await sleep(180);
      const afterUnmountWait = [...window.__calls];
      window.__mount(8, "B");
      window.__calls.length = 0;
      window.__hoverCard(0);
      const immediateAfterRemount = [...window.__calls];
      window.__calls.length = 0;
      window.__scroll();
      window.__hoverCard(0);
      window.__scroll();
      window.__mount(8, "C");
      window.__calls.length = 0;
      window.__hoverCard(1);
      const afterPoolSwitchHover = [...window.__calls];
      await sleep(180);
      const afterPoolSwitchWait = [...window.__calls];
      return { armedBeforeUnmount, afterUnmountWait, immediateAfterRemount, afterPoolSwitchHover, afterPoolSwitchWait };
    });
    assert.deepEqual(result.armedBeforeUnmount, []);
    assert.deepEqual(result.afterUnmountWait, []);
    assert.deepEqual(result.immediateAfterRemount, ["B1"]);
    assert.deepEqual(result.afterPoolSwitchHover, ["C2"]);
    assert.deepEqual(result.afterPoolSwitchWait, ["C2"]);
  });
});


test("pinned discover pool suppresses the first cross-card events after a real wheel or scrollTop change", async () => {
  await withHoverPreviewBundle(pinnedHoverFixture, async (page) => {
    await page.addStyleTag({
      content:
        ".overflow-y-auto { overflow-y: auto; max-height: 96px; }" +
        ".grid { display: grid; grid-template-columns: 1fr 1fr; }" +
        ".grid > div { height: 24px; box-sizing: border-box; }",
    });
    const point = await page.evaluate(() => {
      window.__mount(30, "W");
      const rect = window.__cards()[2].getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    // Stationary real mouse hover still responds at 0 delay.
    await page.mouse.move(point.x, point.y);
    const immediate = await page.evaluate(({ x, y }) => ({ calls: window.__calls.slice(), under: window.__cardIdAt(x, y) }), point);
    assert.deepEqual(immediate.calls, [immediate.under], "hover without scrolling is immediate");
    assert.ok(immediate.under);

    // 1) Real stationary wheel scroll: boundary events arrive before the scroll event.
    await page.evaluate(() => {
      window.__calls.length = 0;
      window.__callLog.length = 0;
      window.__scrollLog.length = 0;
    });
    await page.mouse.wheel(0, 48);
    await page.waitForTimeout(40);
    const early = await page.evaluate(() => ({ calls: window.__calls.slice(), scrollTop: window.__list().scrollTop }));
    await page.waitForTimeout(170);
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
    assert.deepEqual(late.calls, [late.under], "only the card under the pointer commits after the cooldown");
    assert.equal(late.log.length, 1);
    assert.ok(late.log[0].value !== null);
    assert.ok(late.scrollLog.length >= 1, "wheel emits a scroll event");
    assert.ok(
      late.log[0].t - Math.min(...late.scrollLog) >= 100,
      "commit waits for the 120ms cooldown instead of firing on the pre-scroll boundary event"
    );

    // 2) Direct scrollTop write followed by boundary events before the scroll event.
    const direct = await page.evaluate(async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      window.__unmount();
      window.__mount(30, "W");
      window.__calls.length = 0;
      window.__callLog.length = 0;
      window.__scrollLog.length = 0;
      window.__hoverCard(2);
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
      const targetId = window.__prefix + (targetIndex + 1);
      // Chromium delivers the boundary events ~0.1ms before the scroll event.
      window.__cards()[2].dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: window.__grid() }));
      window.__cards()[targetIndex].dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: null }));
      const firstStep = window.__calls.slice();
      window.__scroll();
      const afterScrollEvent = window.__calls.slice();
      await sleep(170);
      const settled = window.__calls.slice();
      window.__calls.length = 0;
      window.__hoverCard(1);
      const immediateAgain = window.__calls.slice();
      return { preHover, targetId, firstStep, afterScrollEvent, settled, immediateAgain, scrollTop: list.scrollTop };
    });
    assert.deepEqual(direct.preHover, ["W3"]);
    assert.ok(direct.scrollTop > 0);
    assert.deepEqual(direct.firstStep, [], "scrollTop change suppresses the pre-scroll mouseout/mouseover");
    assert.deepEqual(direct.afterScrollEvent, []);
    assert.deepEqual(direct.settled, [direct.targetId]);
    assert.deepEqual(direct.immediateAgain, ["W2"], "ordinary stationary hover returns to 0 delay");
  });
});
