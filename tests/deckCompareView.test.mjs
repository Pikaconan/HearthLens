import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright-core";

test("DeckCompareView source guards stale detail/copy, loading diff and same-source no-op", () => {
  const src = readFileSync("src/components/DeckCompareView.tsx", "utf8");
  // Same source button clicks are no-ops.
  assert.match(src, /if \(side\.mode === "library"\) return;/);
  assert.match(src, /if \(side\.mode === "code"\) return;/);
  // Changing code/deck clears detail + copied synchronously; empty input clears loading/error.
  assert.match(src, /setCopiedSide\(\(cur\) => \(cur === which \? null : cur\)\)/);
  assert.match(src, /nextPatch\.detail = null;/);
  assert.match(src, /if \("codeText" in patch\) \{[\s\S]{0,220}nextPatch\.loading = hasText;[\s\S]{0,140}if \(!hasText\) nextPatch\.error = null;/);
  // Hook clears stale detail as soon as a new fetch starts.
  assert.match(src, /setSide\(\(cur\) => \(\{ \.\.\.cur, detail: null, loading: true, error: null \}\)\);/);
  // Copy button hidden/disabled while loading or without detail; copy handler refuses stale loads.
  assert.match(src, /\{detail && !side\.loading && \(/);
  assert.match(src, /disabled=\{side\.loading \|\| !detail\}/);
  assert.match(src, /const detail = side\.detail;\s*if \(!detail \|\| side\.loading\) return;/);
  // Diff is never computed from a side that is loading or in error.
  assert.match(src, /if \(\s*!sideA\.detail \|\|\s*!sideB\.detail \|\|\s*sideA\.loading \|\|\s*sideB\.loading \|\|\s*sideA\.error \|\|\s*sideB\.error\s*\) \{\s*return null;/);
});

test("DeckCompareView pending new code response hides old diff/copy and same-source clicks preserve detail", async () => {
  const bundle = await build({
    stdin: {
      contents: `
        import React from "react";
        import { createRoot } from "react-dom/client";
        import { DeckCompareView } from "./src/components/DeckCompareView";
        import { api } from "./src/lib/tauri";
        const card = (o) => ({ dbfId: 1, cardId: "X", name: "卡", cost: 2, rarity: "COMMON", set: "CORE", cardClass: "MAGE", count: 1, remaining: 1, generated: false, text: "", attack: null, health: null, mechanics: [], races: [], ...o });
        const detail = (name, code, cardName, cost) => ({
          deckId: null, name, heroClass: "MAGE", heroDbfId: 637, format: 2, deckCode: code,
          cards: [], resolvedCards: [card({ dbfId: cost, cardId: code + "_CARD", name: cardName, cost })],
          sideboards: [], totalCards: 1, isStandard: true, unknownCardCount: 0, cardInfos: [],
        });
        window.__calls = [];
        window.__copied = [];
        api.copyToClipboard = async (text) => { window.__copied.push(text); };
        api.resolveDeckDetail = (opts) => {
          window.__calls.push(opts);
          if (opts.deckId) return Promise.resolve(detail("我的法", "AAE_LIB", "火球术", 4));
          if (String(opts.rawText).includes("AAE_NEW")) {
            return new Promise((resolve) => { window.__resolveNew = () => resolve(detail("新卡组", "AAE_NEW", "寒冰箭", 2)); });
          }
          return Promise.resolve(detail("旧卡组", "AAE_OLD", "火球术", 4));
        };
        createRoot(document.getElementById("root")).render(
          <DeckCompareView
            decks={[{ id: "d1", name: "我的法", heroClass: "MAGE", format: 2, deckCode: "AAE_LIB", cards: [], createdAt: 1, updatedAt: 10 }]}
            request={{ nonce: 1, aDeckId: "d1", bSource: { name: "旧卡组", deckCode: "AAE_OLD" } }}
            onBack={() => {}}
          />
        );
      `,
      loader: "tsx",
      resolveDir: process.cwd(),
    },
    bundle: true,
    jsx: "automatic",
    write: false,
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const browser = await chromium.launch({
    channel: process.env.HEARTHLENS_TEST_BROWSER || process.env.HSBUDDY_TEST_BROWSER || "chrome",
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.setContent('<div id="root"></div>');
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.waitForTimeout(700);
    const bPanel = page.locator("div.grid.shrink-0 > div.apple-card").nth(1);
    // Initial OLD load: diff visible and copy button available, copies OLD code.
    await page.getByText("主牌库差异").waitFor({ timeout: 4000 });
    assert.ok((await bPanel.getByRole("button", { name: "复制代码" }).count()) >= 1);
    await bPanel.getByRole("button", { name: "复制代码" }).click();
    const copied = await page.evaluate(() => window.__copied.slice());
    assert.deepEqual(copied, ["AAE_OLD"]);
    // Change B code to NEW -> old detail/diff/copy disappear immediately while new decode is pending.
    const textarea = bPanel.locator("textarea");
    await textarea.fill("AAE_NEW");
    await page.waitForTimeout(60);
    assert.equal(await page.getByText("主牌库差异").count(), 0);
    assert.equal(await bPanel.getByRole("button", { name: "复制代码" }).count(), 0);
    assert.equal(await bPanel.getByText("正在解析卡组…").count(), 1);
    // Re-clicking the same source button must be a no-op and keep the pending request intact.
    await bPanel.getByRole("button", { name: "粘贴卡组代码" }).click();
    await page.waitForTimeout(50);
    assert.equal(await bPanel.getByText("正在解析卡组…").count(), 1);
    assert.equal(await bPanel.getByRole("button", { name: "复制代码" }).count(), 0);
    // Wait for the debounce to fire and call resolveDeckDetail for NEW (pending promise).
    await page.waitForTimeout(420);
    const callsWhilePending = await page.evaluate(() => window.__calls.filter((c) => String(c.rawText || "").includes("AAE_NEW")).length);
    assert.equal(callsWhilePending, 1);
    // Still pending: no old diff/copy leak.
    assert.equal(await page.getByText("主牌库差异").count(), 0);
    assert.equal(await bPanel.getByRole("button", { name: "复制代码" }).count(), 0);
    // Resolve NEW -> diff + copy appear and copy writes NEW code.
    await page.evaluate(() => window.__resolveNew());
    await page.waitForTimeout(120);
    await page.getByText("主牌库差异").waitFor({ timeout: 4000 });
    const copyBtn = bPanel.getByRole("button", { name: "复制代码" });
    assert.equal(await copyBtn.count(), 1);
    await copyBtn.click();
    const copied2 = await page.evaluate(() => window.__copied.slice());
    assert.deepEqual(copied2, ["AAE_OLD", "AAE_NEW"]);
    // Re-clicking the current source button after load preserves detail/diff/copy.
    await bPanel.getByRole("button", { name: "粘贴卡组代码" }).click();
    await page.waitForTimeout(80);
    assert.equal(await page.getByText("主牌库差异").count(), 1);
    assert.equal(await bPanel.getByRole("button", { name: /复制代码|已复制/ }).count(), 1);
    assert.equal(await bPanel.getByText("新卡组").count() >= 1, true);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
