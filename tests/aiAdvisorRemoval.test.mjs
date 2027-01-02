import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import {
  DEFAULT_OVERLAY_PANEL_POSITIONS,
  OVERLAY_PANEL_KEYS,
  buildDefaultOverlayLayout,
  resolveOverlayLayout,
} from "../src/lib/overlayLayout.ts";

const read = (path) => readFileSync(path, "utf8");

test("AI advisor frontend modules are deleted and no source references remain", () => {
  for (const removed of [
    "src/lib/aiAdvisor.ts",
    "src/overlay/AiAdvisorPanel.tsx",
    "src/components/AiReviewModal.tsx",
  ]) {
    assert.equal(existsSync(removed), false, `${removed} must be deleted`);
  }
  for (const file of [
    "src/components/PluginsPage.tsx",
    "src/components/MatchStats.tsx",
    "src/overlay/OverlayApp.tsx",
    "src/lib/overlayLayout.ts",
    "src/lib/tauri.ts",
    "src/types/tracker.ts",
    "src-tauri/src/lib.rs",
    "src-tauri/src/models.rs",
    "src-tauri/src/storage.rs",
    "src-tauri/src/commands/settings.rs",
    "src-tauri/src/commands/plugins.rs",
    "src-tauri/src/background/game.rs",
  ]) {
    const src = read(file);
    for (const needle of [
      "aiAdvisorEnabled",
      "aiAdvisorBaseUrl",
      "aiAdvisorApiKey",
      "aiAdvisorPanel",
      "askAiAdvisorLive",
      "generateMatchAiReview",
      "AiReviewModal",
      "AiAdvisorPanel",
      "ai_advisor.rs",
    ]) {
      // Compatibility unit tests intentionally embed legacy field names.
      const isCompatTest =
        (file === "src-tauri/src/commands/settings.rs" || file === "src-tauri/src/storage.rs") &&
        needle.startsWith("aiAdvisor");
      if (isCompatTest) continue;
      assert.equal(
        src.includes(needle),
        false,
        `${file} still references removed AI advisor symbol ${needle}`
      );
    }
  }
});

test("plugins page keeps exactly HearthPilot and live overlay with HearthPilot default", () => {
  const src = read("src/components/PluginsPage.tsx");
  const start = src.indexOf("{/* Peer plugin selector cards */}");
  const end = src.indexOf("{/* Selected plugin detail panel */}");
  const cards = src.slice(start, end);
  assert.match(cards, /grid grid-cols-1 gap-4 md:grid-cols-2/);
  assert.match(cards, /HearthPilot/);
  assert.match(cards, />\s*直播浮窗\s*</);
  assert.equal(cards.includes("AI 军师"), false);
  assert.equal(cards.includes("BYOK"), false);
  assert.equal(src.includes("PLUGIN_TAB_AI"), false);
  assert.match(
    src,
    /const enabledCount = \[hpEnabled, streamEnabled\]\.filter\(Boolean\)\.length;/
  );
  assert.match(
    src,
    /if \(enabledCount === 1\) \{\s*setSelected\(streamEnabled \? PLUGIN_TAB_STREAM : PLUGIN_TAB_HP\);\s*\} else \{\s*setSelected\(PLUGIN_TAB_HP\);\s*\}/
  );
});

test("match stats no longer renders AI review entry points", () => {
  const src = read("src/components/MatchStats.tsx");
  for (const forbidden of [
    "AiReviewModal",
    "reviewableMatches",
    "activeAiReview",
    "aiAdvisor",
    "AI 复盘",
    "查看复盘",
    "AI 军师",
  ]) {
    assert.equal(src.includes(forbidden), false, `MatchStats still contains ${forbidden}`);
  }
});

test("legacy overlay layout JSON with aiAdvisorPanel key is safely ignored", () => {
  assert.equal(OVERLAY_PANEL_KEYS.includes("aiAdvisorPanel"), false);
  assert.equal("aiAdvisorPanel" in DEFAULT_OVERLAY_PANEL_POSITIONS, false);

  // Old persisted layout / overlay profile JSON still contains the removed panel.
  const legacyLayout = {
    ...DEFAULT_OVERLAY_PANEL_POSITIONS,
    aiAdvisorPanel: { x: 1292, y: 180 },
    referenceWidth: 1920,
    referenceHeight: 1080,
  };
  const resolved = resolveOverlayLayout(legacyLayout, {
    viewportWidth: 1920,
    viewportHeight: 1080,
    overlayScale: 1,
    overlayAutoScale: true,
  });
  assert.equal("aiAdvisorPanel" in resolved.layout, false);
  for (const key of OVERLAY_PANEL_KEYS) {
    assert.ok(Number.isFinite(resolved.layout[key].x));
    assert.ok(Number.isFinite(resolved.layout[key].y));
  }
  assert.deepEqual(resolved.layout.turnTimer, {
    x: DEFAULT_OVERLAY_PANEL_POSITIONS.turnTimer.x,
    y: DEFAULT_OVERLAY_PANEL_POSITIONS.turnTimer.y,
  });

  // Old profile layouts with an unknown panel key and missing new fields never throw.
  const legacyProfileLayout = {
    playerDeck: { x: 1664, y: 40 },
    opponentPanel: { x: 16, y: 40 },
    secretPanel: { x: 268, y: 40 },
    turnTimer: { x: 846, y: 14 },
    aiAdvisorPanel: { x: 1292, y: 180 },
  };
  const profileResolved = resolveOverlayLayout(legacyProfileLayout, {
    viewportWidth: 1280,
    viewportHeight: 720,
    overlayScale: 1,
    overlayAutoScale: true,
  });
  assert.equal("aiAdvisorPanel" in profileResolved.layout, false);
  assert.ok(profileResolved.layout.hearthpilotPanel.x >= 0);
  assert.ok(profileResolved.layout.liveCard.y === -1);

  const fresh = buildDefaultOverlayLayout(1920, 1080, 1);
  assert.equal("aiAdvisorPanel" in fresh, false);
});

test("backend keeps legacy schema v2 migrations and old settings compatibility tests", () => {
  const lib = read("src-tauri/src/lib.rs");
  assert.doesNotMatch(lib, /mod ai_advisor|AiAdvisorManager|ai_advisor_|match_ai_review/);
  assert.equal(existsSync("src-tauri/src/ai_advisor.rs"), false);
  assert.equal(existsSync("src-tauri/src/secret.rs"), false);
  // Shared secret-tracking engine for Hearthstone secrets must remain untouched.
  assert.equal(existsSync("src-tauri/src/secret_engine.rs"), true);
  assert.match(lib, /pub mod secret_engine;/);
  // Bnet account switching is independent of the removed AI keychain/DPAPI module.
  const bnet = read("src-tauri/src/bnet_account.rs");
  assert.doesNotMatch(bnet, /crate::secret::|ai_advisor/);
  assert.match(bnet, /Battle\.net\.config/);

  const settings = read("src-tauri/src/commands/settings.rs");
  assert.doesNotMatch(settings, /deny_unknown_fields/);
  assert.match(settings, /legacy_settings_with_ai_advisor_fields_deserialize_and_patch_silently/);
  const migrations = read("src-tauri/src/storage/migrations.rs");
  assert.match(migrations, /SCHEMA_VERSION: i64 = 2/);
  assert.match(migrations, /upgrade_v1_to_v2/);
  assert.match(read("src-tauri/src/storage/schema_v2.sql"), /match_timelines/);
  assert.match(read("src-tauri/src/storage/schema_v2.sql"), /match_ai_reviews/);
});
