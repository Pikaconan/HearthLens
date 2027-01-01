import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  DEFAULT_OVERLAY_PANEL_POSITIONS,
  OVERLAY_PANEL_KEYS,
  OVERLAY_PANEL_SIZES,
  OVERLAY_REFERENCE_HEIGHT,
  OVERLAY_REFERENCE_WIDTH,
  buildCounterPanelMaxHeightCss,
  buildDefaultOverlayLayout,
  buildPlayerPanelMaxHeightCss,
  buildScrollablePanelMaxHeightCss,
  buildPanelAvailableMaxHeightCss,
  clampPanelPosition,
  computeEffectiveOverlayScale,
  mapPanelPosition,
  resolveOverlayLayout,
  resolveReferenceViewport,
} from "../src/lib/overlayLayout.ts";

const VIEWPORTS = [
  [1024, 768],
  [1280, 720],
  [1600, 900],
  [1920, 1080],
  [2560, 1440],
  [3440, 1440],
];

function approx(actual, expected, eps = 1e-6) {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `expected ${actual} to be within ${eps} of ${expected}`
  );
}

test("effective scale follows clamp(viewportHeight/1080, 0.65, 1.35) * overlayScale", () => {
  approx(computeEffectiveOverlayScale(1080, 1, true), 1);
  approx(computeEffectiveOverlayScale(720, 1, true), 720 / 1080);
  approx(computeEffectiveOverlayScale(1440, 1, true), 1.3333333333333333);
  approx(computeEffectiveOverlayScale(400, 1, true), 0.65);
  approx(computeEffectiveOverlayScale(4000, 1, true), 1.35);
  approx(computeEffectiveOverlayScale(720, 1.25, true), (720 / 1080) * 1.25);
  approx(computeEffectiveOverlayScale(720, 1.25, false), 1.25);
  approx(computeEffectiveOverlayScale(1080, 0.8, false), 0.8);
  approx(computeEffectiveOverlayScale(1080, 0, true), 1);
});

test("reference viewport falls back to 1920x1080 for legacy settings", () => {
  assert.deepEqual(resolveReferenceViewport(null), { width: 1920, height: 1080 });
  assert.deepEqual(resolveReferenceViewport({}), { width: 1920, height: 1080 });
  assert.equal(OVERLAY_REFERENCE_WIDTH, 1920);
  assert.equal(OVERLAY_REFERENCE_HEIGHT, 1080);
  assert.deepEqual(
    resolveReferenceViewport({ referenceWidth: 1600, referenceHeight: 900 }),
    { width: 1600, height: 900 }
  );
  assert.deepEqual(
    resolveReferenceViewport({ referenceWidth: -1, referenceHeight: NaN }),
    { width: 1920, height: 1080 }
  );
});

test("anchor mapping keeps right panels right, left panels left, timer centered and live card bottom anchored", () => {
  const base = { ...DEFAULT_OVERLAY_PANEL_POSITIONS };
  base.playerDeck = { x: 1920 - 240 - 16, y: 40 };
  base.opponentPanel = { x: 16, y: 40 };
  base.turnTimer = { x: (1920 - 228) / 2, y: 14 };
  const resolved = resolveOverlayLayout(base, {
    viewportWidth: 1280,
    viewportHeight: 720,
    overlayScale: 1,
    overlayAutoScale: false,
  });
  const deck = resolved.layout.playerDeck;
  assert.ok(
    Math.abs(deck.x + OVERLAY_PANEL_SIZES.playerDeck.width - (1280 - 16)) <= 1,
    `right panel should hug right edge, got ${JSON.stringify(deck)}`
  );
  assert.equal(resolved.layout.opponentPanel.x, 16);
  const timerCenter = resolved.layout.turnTimer.x + OVERLAY_PANEL_SIZES.turnTimer.width / 2;
  approx(timerCenter, 640, 1);
  assert.equal(resolved.layout.liveCard.x, 8);
  assert.equal(resolved.layout.liveCard.y, -1);
});

test("all panels remain 100% inside the visible viewport across target resolutions", () => {
  for (const [width, height] of VIEWPORTS) {
    const resolved = resolveOverlayLayout(DEFAULT_OVERLAY_PANEL_POSITIONS, {
      viewportWidth: width,
      viewportHeight: height,
      overlayScale: 1,
      overlayAutoScale: true,
    });
    assert.ok(resolved.scale >= 0.65 && resolved.scale <= 1.35);
    for (const key of OVERLAY_PANEL_KEYS) {
      const pos = resolved.layout[key];
      const size = OVERLAY_PANEL_SIZES[key];
      const visualW = Math.min(size.width * resolved.scale, width - 16);
      const visualH = Math.min(size.height * resolved.scale, height - 16);
      assert.ok(pos.x >= 0, `${key} x >=0 at ${width}x${height}: ${pos.x}`);
      assert.ok(pos.x + visualW <= width + 0.5, `${key} right clipped at ${width}x${height}`);
      if (pos.y >= 0) {
        assert.ok(pos.y >= 0, `${key} y >=0`);
        assert.ok(pos.y + visualH <= height + 0.5, `${key} bottom clipped at ${width}x${height}`);
      } else {
        assert.equal(key, "liveCard", "only liveCard may remain bottom-anchored");
      }
    }
  }
});

test("clampPanelPosition handles edge coordinates and bottom-anchored panels", () => {
  const pos = clampPanelPosition(
    "playerDeck",
    { x: 99999, y: 99999 },
    1280,
    720,
    1,
    OVERLAY_PANEL_SIZES.playerDeck
  );
  assert.equal(pos.x, 1280 - 240 - 8);
  assert.equal(pos.y, 720 - OVERLAY_PANEL_SIZES.playerDeck.height - 8);
  const topLeft = clampPanelPosition(
    "opponentPanel",
    { x: -500, y: -80 },
    1280,
    720,
    1,
    OVERLAY_PANEL_SIZES.opponentPanel
  );
  assert.equal(topLeft.x, 8);
  assert.ok(topLeft.y >= 8);
  const live = clampPanelPosition(
    "liveCard",
    { x: 5000, y: -1 },
    1024,
    768,
    0.65,
    OVERLAY_PANEL_SIZES.liveCard
  );
  assert.equal(live.y, -1);
  assert.ok(live.x <= 1024 - OVERLAY_PANEL_SIZES.liveCard.width * 0.65);
});

test("viewport-aware reset defaults keep all panels inside and update reference size", () => {
  for (const [width, height] of VIEWPORTS) {
    const scale = computeEffectiveOverlayScale(height, 1, true);
    const layout = buildDefaultOverlayLayout(width, height, scale);
    assert.equal(layout.referenceWidth, width);
    assert.equal(layout.referenceHeight, height);
    const resolved = resolveOverlayLayout(layout, {
      viewportWidth: width,
      viewportHeight: height,
      overlayScale: 1,
      overlayAutoScale: true,
    });
    // Re-resolving at the same viewport must be identity (no reset jump).
    for (const key of OVERLAY_PANEL_KEYS) {
      approx(resolved.layout[key].x, layout[key].x, 1);
      approx(resolved.layout[key].y, layout[key].y, 1);
    }
    assert.equal(resolved.layout.liveCard.y, -1);
    const timerCenter = resolved.layout.turnTimer.x + (OVERLAY_PANEL_SIZES.turnTimer.width * scale) / 2;
    approx(timerCenter, width / 2, 2);
  }
});

test("max-height helpers scale with viewport CSS and effective scale", () => {
  assert.match(buildPlayerPanelMaxHeightCss(1), /^max\(180px, calc\(\(100vh - 170px\) \/ 1\)\)$/);
  assert.match(buildPlayerPanelMaxHeightCss(0.6667), /\/ 0\.6667\)\)$/);
  assert.match(buildCounterPanelMaxHeightCss(1.2), /^max\(120px, calc\(\(100vh - 260px\) \/ 1\.2\)\)$/);
  assert.match(buildScrollablePanelMaxHeightCss(0.8, 200), /^max\(140px, calc\(\(100vh - 200px\) \/ 0\.8\)\)$/);
  assert.match(buildPlayerPanelMaxHeightCss(0), /\/ 1\)\)$/);
});


test("attacks stay left of playerDeck with positive gap when a reset layout is enlarged", () => {
  const scenarios = [
    { reset: [1280, 720], enlarge: [1920, 1080] },
    { reset: [1280, 720], enlarge: [2560, 1440] },
    { reset: [1920, 1080], enlarge: [2560, 1440] },
    { reset: [1920, 1080], enlarge: [3440, 1440] },
  ];
  for (const { reset, enlarge } of scenarios) {
    const resetScale = computeEffectiveOverlayScale(reset[1], 1, true);
    const resetLayout = buildDefaultOverlayLayout(reset[0], reset[1], resetScale);
    const measured = {
      playerDeck: { width: 240, height: 1008 },
      playerAttack: { width: 140, height: 38 },
      opponentAttack: { width: 140, height: 38 },
    };
    const resolved = resolveOverlayLayout(resetLayout, {
      viewportWidth: enlarge[0],
      viewportHeight: enlarge[1],
      overlayScale: 1,
      overlayAutoScale: true,
      panelSizes: measured,
    });
    const rect = (key) => {
      const size = measured[key] ?? OVERLAY_PANEL_SIZES[key];
      const pos = resolved.layout[key];
      return {
        left: pos.x,
        right: pos.x + size.width * resolved.scale,
        top: pos.y,
        bottom: pos.y + size.height * resolved.scale,
      };
    };
    const deck = rect("playerDeck");
    for (const key of ["playerAttack", "opponentAttack"]) {
      const attack = rect(key);
      const gap = deck.left - attack.right;
      assert.ok(
        gap >= 11,
        `${key} must keep positive gap before deck at ${enlarge[0]}x${enlarge[1]}: gap=${gap} deck=${JSON.stringify(deck)} attack=${JSON.stringify(attack)}`
      );
      const intersects =
        attack.left < deck.right &&
        deck.left < attack.right &&
        attack.top < deck.bottom &&
        deck.top < attack.bottom;
      assert.equal(intersects, false, `${key} must not intersect playerDeck`);
    }
  }
});

test("recordingIndicator avoids turnTimer across resolutions and when recording expands dynamically", () => {
  const sizes = {
    recordingIndicator: { width: 220, height: 28 },
    turnTimer: { width: 228, height: 42 },
  };
  const viewports = [
    [1280, 720],
    [1920, 1080],
    [2560, 1440],
    [3440, 1440],
  ];
  for (const [width, height] of viewports) {
    const scale = computeEffectiveOverlayScale(height, 1, true);
    const resetLayout = buildDefaultOverlayLayout(width, height, scale, sizes);
    const resolved = resolveOverlayLayout(resetLayout, {
      viewportWidth: width,
      viewportHeight: height,
      overlayScale: 1,
      overlayAutoScale: true,
      panelSizes: sizes,
    });
    const rec = resolved.layout.recordingIndicator;
    const timer = resolved.layout.turnTimer;
    const recRect = {
      left: rec.x,
      right: rec.x + sizes.recordingIndicator.width * resolved.scale,
      top: rec.y,
      bottom: rec.y + sizes.recordingIndicator.height * resolved.scale,
    };
    const timerRect = {
      left: timer.x,
      right: timer.x + sizes.turnTimer.width * resolved.scale,
      top: timer.y,
      bottom: timer.y + sizes.turnTimer.height * resolved.scale,
    };
    assert.ok(
      recRect.right <= timerRect.left - 11,
      `recording must stay left of timer at ${width}x${height}: rec=${JSON.stringify(recRect)} timer=${JSON.stringify(timerRect)}`
    );
    assert.ok(recRect.left >= 0 && recRect.right <= width, "recording must stay inside viewport");
    assert.ok(timerRect.left >= 0 && timerRect.right <= width, "timer must stay inside viewport");
    assert.ok(recRect.top >= 0 && recRect.bottom <= height, "recording must stay vertically inside viewport");
  }

  // Reset while recording UI is compact (140px), then the live REC bar expands to 220px.
  for (const [width, height] of viewports) {
    const scale = computeEffectiveOverlayScale(height, 1, true);
    const compact = { ...sizes, recordingIndicator: { width: 140, height: 28 } };
    const resetLayout = buildDefaultOverlayLayout(width, height, scale, compact);
    const resolved = resolveOverlayLayout(resetLayout, {
      viewportWidth: width,
      viewportHeight: height,
      overlayScale: 1,
      overlayAutoScale: true,
      panelSizes: sizes,
    });
    const rec = resolved.layout.recordingIndicator;
    const timer = resolved.layout.turnTimer;
    const recRight = rec.x + sizes.recordingIndicator.width * resolved.scale;
    const timerLeft = timer.x;
    assert.ok(
      recRight <= timerLeft - 11,
      `expanded REC bar must reflow left of timer at ${width}x${height}: recRight=${recRight} timerLeft=${timerLeft}`
    );
    assert.ok(rec.x >= 0 && rec.x + sizes.recordingIndicator.width * resolved.scale <= width);
  }
});

test("OverlayApp reacts to resize, maps/clamps layout, persists reference viewport on drag and reset", () => {
  const src = readFileSync("src/overlay/OverlayApp.tsx", "utf8");
  assert.match(src, /addEventListener\("resize"/);
  assert.match(src, /resolveOverlayLayout\(/);
  assert.match(src, /computeEffectiveOverlayScale\(/);
  assert.match(src, /buildDefaultOverlayLayout\(/);
  assert.match(src, /referenceWidth: viewport\.width/);
  assert.match(src, /referenceHeight: viewport\.height/);
  assert.match(src, /scale: effectiveScale/);
  assert.match(src, /layout: patch, layoutEpoch: epoch/);
  assert.match(src, /onPanelMeasure/);
  assert.equal(src.includes("saveOverlayLayoutReference"), false);
  const drag = readFileSync("src/overlay/DraggablePanel.tsx", "utf8");
  assert.match(drag, /OverlayPanelKey/);
  assert.match(drag, /x: pos\.x/);
  assert.match(drag, /ResizeObserver/);
  assert.match(drag, /window\.requestAnimationFrame\(paint\)/);
  assert.match(drag, /window\.cancelAnimationFrame\(frame\)/);
  const types = readFileSync("src/types/tracker.ts", "utf8");
  assert.match(types, /export type OverlayPanelKey = Exclude<keyof OverlayLayout, "referenceWidth" \| "referenceHeight">/);
  assert.match(types, /referenceWidth\?: number \| null/);
  assert.match(types, /overlayAutoScale\?: boolean/);
  const settings = readFileSync("src/components/SettingsPage.tsx", "utf8");
  assert.match(settings, /自适应游戏窗口缩放/);
  assert.match(settings, /overlayAutoScale/);
});

test("old layouts without reference use fixed 1920x1080; default layout right-edge and timer stay anchored at all resolutions", () => {
  const legacy = { ...DEFAULT_OVERLAY_PANEL_POSITIONS };
  delete legacy.referenceWidth;
  delete legacy.referenceHeight;
  for (const [width, height] of [
    [1280, 720],
    [1920, 1080],
    [2560, 1440],
    [3440, 1440],
  ]) {
    for (const source of [DEFAULT_OVERLAY_PANEL_POSITIONS, legacy]) {
      const resolved = resolveOverlayLayout(source, {
        viewportWidth: width,
        viewportHeight: height,
        overlayScale: 1,
        overlayAutoScale: true,
      });
      const deck = resolved.layout.playerDeck;
      const deckVisualW = OVERLAY_PANEL_SIZES.playerDeck.width * resolved.scale;
      approx(width - (deck.x + deckVisualW), 16, 1.5);
      const timer = resolved.layout.turnTimer;
      const timerVisualW = OVERLAY_PANEL_SIZES.turnTimer.width * resolved.scale;
      approx(timer.x + timerVisualW / 2, width / 2, 1.5);
      assert.equal(resolved.layout.liveCard.x, 8);
      assert.equal(resolved.layout.liveCard.y, -1);
    }
  }
});

test("measured 30-card panel height participates in clamp and dynamic max-height fits top budget", () => {
  const resolved = resolveOverlayLayout(
    {
      ...DEFAULT_OVERLAY_PANEL_POSITIONS,
      playerDeck: { x: 1664, y: 548 },
    },
    {
      viewportWidth: 1920,
      viewportHeight: 1080,
      overlayScale: 1,
      overlayAutoScale: true,
      panelSizes: { playerDeck: { width: 240, height: 1008 } },
    }
  );
  assert.ok(resolved.layout.playerDeck.y <= 64, `y=${resolved.layout.playerDeck.y}`);
  assert.ok(
    resolved.layout.playerDeck.y + 1008 <= 1080 - 8,
    "measured panel bottom must stay inside viewport"
  );
  const css = buildPanelAvailableMaxHeightCss(548, 1080, 1);
  assert.equal(css, "524px");
  assert.ok(548 + Number.parseFloat(css) <= 1080 - 8);
});

test("reset default layout keeps key panels non-overlapping across target resolutions", () => {
  const keyPanels = [
    "playerDeck",
    "playerAttack",
    "opponentAttack",
    "opponentPanel",
    "secretPanel",
    "turnTimer",
    "liveCard",
  ];
  const overlap = (a, b) =>
    a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  for (const [width, height] of VIEWPORTS) {
    const scale = computeEffectiveOverlayScale(height, 1, true);
    const layout = buildDefaultOverlayLayout(width, height, scale);
    const rects = {};
    for (const key of keyPanels) {
      const size = OVERLAY_PANEL_SIZES[key];
      const pos = layout[key];
      const w = size.width * scale;
      const h = size.height * scale;
      const y = pos.y < 0 ? height - 8 - h : pos.y;
      rects[key] = { x: pos.x, y, w, h };
    }
    for (let i = 0; i < keyPanels.length; i++) {
      for (let j = i + 1; j < keyPanels.length; j++) {
        const a = keyPanels[i];
        const b = keyPanels[j];
        assert.equal(
          overlap(rects[a], rects[b]),
          false,
          `${a} overlaps ${b} at ${width}x${height}: ${JSON.stringify(rects[a])} vs ${JSON.stringify(rects[b])}`
        );
      }
    }
  }
});
