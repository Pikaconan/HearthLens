import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  MULLIGAN_RANK_OPTIONS,
  formatMulliganScope,
  getMulliganRankLabel,
  normalizeMulliganRank,
  resolveEffectiveMulliganFormat,
  shouldRefreshMulliganFromEvent,
} from "../src/lib/mulligan.ts";

test("MULLIGAN_RANK_OPTIONS exposes exactly the 3 cloud rank tiers", () => {
  assert.deepEqual(MULLIGAN_RANK_OPTIONS, [
    { id: "top_legend", label: "传说前1000", shortLabel: "前1k" },
    { id: "diamond_to_legend", label: "钻五至传说", shortLabel: "钻5-传" },
    { id: "all", label: "全分段", shortLabel: "全分段" },
  ]);
});

test("normalizeMulliganRank and getMulliganRankLabel smoothly map legacy and new values", () => {
  for (const raw of ["top_legend", "top1k", "top_1k", " TOP_LEGEND "]) {
    assert.equal(normalizeMulliganRank(raw), "top_legend", raw);
    assert.equal(getMulliganRankLabel(raw), "传说前1000", raw);
    assert.equal(getMulliganRankLabel(raw, true), "前1k", raw);
  }
  for (const raw of ["all", "bronze_plat", " ALL "]) {
    assert.equal(normalizeMulliganRank(raw), "all", raw);
    assert.equal(getMulliganRankLabel(raw), "全分段", raw);
    assert.equal(getMulliganRankLabel(raw, true), "全分段", raw);
  }
  for (const raw of [
    "diamond_to_legend",
    "top_5k",
    "legend",
    "diamond_4to1",
    "",
    "unknown",
    null,
    undefined,
  ]) {
    assert.equal(normalizeMulliganRank(raw), "diamond_to_legend", String(raw));
    assert.equal(getMulliganRankLabel(raw), "钻五至传说", String(raw));
    assert.equal(getMulliganRankLabel(raw, true), "钻5-传", String(raw));
  }
});

test("resolveEffectiveMulliganFormat resolves Casual Wild deck format without defaulting to Standard", () => {
  // Explicit gameFormat takes priority
  assert.equal(
    resolveEffectiveMulliganFormat({ gameFormat: "WILD", lookupFormat: 2, activeDeckFormat: 2 }),
    1
  );
  assert.equal(
    resolveEffectiveMulliganFormat({ gameFormat: "STANDARD", lookupFormat: 1, activeDeckFormat: 1 }),
    2
  );
  // Casual + Wild deck with no guide yet: uses backend lookup.format = 1
  assert.equal(
    resolveEffectiveMulliganFormat({
      gameFormat: "CASUAL",
      lookupFormat: 1,
      guideFormat: null,
      activeDeckFormat: null,
    }),
    1
  );
  // Casual + Wild deck before lookup finishes: falls back to activeDeckFormat = 1
  assert.equal(
    resolveEffectiveMulliganFormat({
      gameFormat: "CASUAL",
      lookupFormat: null,
      guideFormat: null,
      activeDeckFormat: 1,
    }),
    1
  );
  // Unknown everything returns null (never silently wildcarded or coerced to Standard)
  assert.equal(
    resolveEffectiveMulliganFormat({
      gameFormat: "CASUAL",
      lookupFormat: null,
      guideFormat: null,
      activeDeckFormat: null,
    }),
    null
  );
});

test("shouldRefreshMulliganFromEvent strictly requires matching format and rank", () => {
  // Exact match on format + rank during mulligan decision
  assert.equal(
    shouldRefreshMulliganFromEvent(
      { format: 2, rankBracket: "diamond_to_legend" },
      { active: true, format: 2, rankBracket: "diamond_to_legend" }
    ),
    true
  );
  // Legacy rank alias normalizes consistently
  assert.equal(
    shouldRefreshMulliganFromEvent(
      { format: 2, rankBracket: "top_legend" },
      { active: true, format: 2, rankBracket: "top1k" }
    ),
    true
  );
  // Casual + Wild deck (effective format = 1): accepts Wild event, rejects Standard event
  const casualWildFormat = resolveEffectiveMulliganFormat({
    gameFormat: "CASUAL",
    lookupFormat: 1,
    guideFormat: null,
    activeDeckFormat: 1,
  });
  assert.equal(casualWildFormat, 1);
  assert.equal(
    shouldRefreshMulliganFromEvent(
      { format: 1, rankBracket: "diamond_to_legend" },
      { active: true, format: casualWildFormat, rankBracket: "diamond_to_legend" }
    ),
    true
  );
  assert.equal(
    shouldRefreshMulliganFromEvent(
      { format: 2, rankBracket: "diamond_to_legend" },
      { active: true, format: casualWildFormat, rankBracket: "diamond_to_legend" }
    ),
    false
  );
  // Unknown/null/undefined format must NEVER wildcard-accept arbitrary formats
  assert.equal(
    shouldRefreshMulliganFromEvent(
      { format: 2, rankBracket: "all" },
      { active: true, format: null, rankBracket: "all" }
    ),
    false
  );
  assert.equal(
    shouldRefreshMulliganFromEvent(
      { format: 1, rankBracket: "all" },
      { active: true, format: undefined, rankBracket: "all" }
    ),
    false
  );
  // Mismatched format, mismatched rank, or inactive panel must ignore the event
  assert.equal(
    shouldRefreshMulliganFromEvent(
      { format: 1, rankBracket: "diamond_to_legend" },
      { active: true, format: 2, rankBracket: "diamond_to_legend" }
    ),
    false
  );
  assert.equal(
    shouldRefreshMulliganFromEvent(
      { format: 2, rankBracket: "top_legend" },
      { active: true, format: 2, rankBracket: "diamond_to_legend" }
    ),
    false
  );
  assert.equal(
    shouldRefreshMulliganFromEvent(
      { format: 2, rankBracket: "diamond_to_legend" },
      { active: false, format: 2, rankBracket: "diamond_to_legend" }
    ),
    false
  );
});

test("formatMulliganScope produces compact labels for archetype and matchup scopes", () => {
  const base = {
    sourceKey: "arch:Chef Druid",
    format: 2,
    coinMode: "first",
    opponentClass: "ALL",
    sourceUrl: "",
    cards: [],
    fetchedAt: 0,
  };
  assert.equal(formatMulliganScope(base), "同原型 · 全职业 · 先手");
  assert.equal(
    formatMulliganScope({ ...base, coinMode: "coin", opponentClass: "HUNTER" }),
    "同原型 · 对阵 猎人 · 后手"
  );
  assert.equal(
    formatMulliganScope({ ...base, sourceKey: "deck:43673340", coinMode: "all" }),
    "全职业 · 综合"
  );
});

test("OverlayApp, MulliganPanel, and tauri.ts wire mulligan-updated listener, rank switch guard, and force sync cleanly", () => {
  const tauriSrc = readFileSync("src/lib/tauri.ts", "utf8");
  assert.match(tauriSrc, /syncMulliganForScope:/);
  assert.match(tauriSrc, /invoke<MulliganSyncResult>\("sync_mulligan_for_scope"/);
  assert.match(tauriSrc, /onMulliganUpdated:/);
  assert.match(tauriSrc, /listen<MulliganSyncResult>\("mulligan-updated"/);

  const overlaySrc = readFileSync("src/overlay/OverlayApp.tsx", "utf8");
  assert.match(overlaySrc, /events\.onMulliganUpdated\(/);
  assert.match(overlaySrc, /shouldRefreshMulliganFromEvent\(payload, ctx\)/);
  assert.match(overlaySrc, /resolveEffectiveMulliganFormat\(/);
  assert.match(
    overlaySrc,
    /const triggerMulliganSync = useCallback\(async \(targetRank: string, force = false\) =>/
  );
  assert.match(overlaySrc, /api\.syncMulliganForScope\(syncFormat, normalizedRank, force\)/);
  // Rank switch uses force=false (0ms cache hit when fresh); explicit retry uses force=true
  assert.match(
    overlaySrc,
    /void triggerMulliganSync\(updated\.mulliganRank \?\? nextRank, false\);/
  );
  assert.match(overlaySrc, /onRetry=\{\(\) => \{\s*void triggerMulliganSync\(mulliganRank, true\);\s*\}\}/);
  assert.match(overlaySrc, /mulliganSyncing=\{mulliganManualSyncing\}/);
  // Rank switch catch must return early and guard against stale deck/phase/seq
  assert.match(overlaySrc, /catch \(e\) \{\s*console\.error\("Failed to switch mulligan rank:", e\);\s*return;\s*\}/);
  assert.match(overlaySrc, /if \(switchSeq !== mulliganRankSwitchSeqRef\.current\) return;/);
  assert.match(overlaySrc, /if \(!latest\.active \|\| latest\.activeDeckId !== startDeckId\) return;/);
  assert.doesNotMatch(overlaySrc, /云端留牌同步接入中/);

  const panelSrc = readFileSync("src/overlay/MulliganPanel.tsx", "utf8");
  assert.match(panelSrc, /w-\[264px\]/);
  assert.match(panelSrc, /同步中/);
  assert.match(panelSrc, /刷新失败·重试/);
  assert.match(panelSrc, /当前分段暂无该卡组样本，可切换钻五至传说或全分段/);
  assert.doesNotMatch(panelSrc, /云端同步接入中/);
  assert.doesNotMatch(panelSrc, /"disabled"/);
});
