import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { replay } from "./measure-game-updates.mjs";

// Real overlay stylesheet rules (plus the fixed panel geometry Tailwind would
// otherwise supply) so computed backdrop-filter reflects src/index.css.
const overlayDragStyle = (() => {
  const css = readFileSync("src/index.css", "utf8");
  const start = css.indexOf("/* Native Overlay Glass Panel");
  assert.ok(start > 0, "overlay glass stylesheet section must exist");
  return css.slice(start) + "\n.fixed{position:fixed}.glass-panel,.opaque-panel{width:160px;height:80px}";
})();

function fixture() {
  const deck = { id: "fixture", name: "Fixture", heroClass: "MAGE", format: 2, cards: [] };
  const summary = { activeDeckId: deck.id, suggestedDeckId: null, suggestedDeckName: null, inGame: false };
  const initial = {
    ...summary, phase: "IDLE", scene: "HUB", turn: 0, turnSecondsRemaining: 75, turnDuration: 75,
    playerDeck: [], playerHand: [], playerPlayed: [], opponentHand: [], opponentPlayed: [],
    activeSecrets: [], playerClass: "MAGE", opponentClass: "DRUID",
  };
  const live = { ...initial, inGame: true, phase: "PLAYING", scene: "GAMEPLAY", turn: 2 };
  return {
    deck, initial, summary, otherDecks: [{ ...deck, id: "other", name: "Other" }],
    scenarios: [
      { name: "start", frames: [live], summaries: [{ ...summary, inGame: true }] },
      { name: "timer", frames: [74, 73, 72].map(turnSecondsRemaining => ({ ...live, turnSecondsRemaining })), summaries: [] },
      { name: "end", frames: [initial], summaries: [summary] },
    ],
  };
}

test("main deck lock follows summaries while overlay keeps the full timer stream", async () => {
  await replay(fixture());
});

test("overlay panels preserve interactions, visibility and per-turn values", async () => {
  const trace = fixture();
  const live = {
    ...trace.scenarios[0].frames[0], isPlayerTurn: false,
    opponentBoardAttack: 17, opponentReadyAttack: 9, playerBoardAttack: 7, playerReadyAttack: 3,
    playerCounters: [{ id: "test", label: "测试计数", value: "4", tone: "active", details: ["计数详情"] }],
    activeDiscoverPool: {
      sourceCardId: "source", sourceName: "测试候选池", totalCount: 1, hitRatePercent: 100, candidates: [],
    },
    playerGraveyard: {
      deadMinions: [{ cardId: "minion", name: "测试随从", count: 2, cost: 2 }],
      castSpells: [], discardedCards: [], burnedCards: [],
    },
  };
  await replay(trace, async (page) => {
    const send = (name, value) => page.evaluate(
      ([event, json]) => window.replay([[event, json]]), [name, JSON.stringify(value)],
    );
    const count = (label) => page.getByText(label, { exact: true }).count();
    const moveTo = async (el) => {
      const box = await el.boundingBox();
      assert.ok(box);
      await send("overlay-cursor-pos", { inside: true, x: box.x + box.width / 2, y: box.y + box.height / 2 });
    };
    const update = (frame) => send("game-state-updated", frame);
    await update(live);
    await send("recorder-status-updated", { recording: true, elapsedSec: 125, fps: 60, codec: "h264" });
    await send("fps-metrics-updated", { gameFps: 58, low1Fps: 43 });
    for (const label of ["9", "7", "02:05", "58", "43"]) assert.equal(await count(label), 1, label);
    assert.equal(await count("测试候选池"), 0, "discover pool must not auto-popup on 3-choice");
    await moveTo(page.getByText("测试计数", { exact: true }));
    assert.equal(await count("• 计数详情"), 1);
    await send("overlay-cursor-pos", { inside: false });
    assert.equal(await count("• 计数详情"), 0);
    const grave = page.getByText("墓地 (2)", { exact: true });
    await moveTo(grave);
    await send("overlay-cursor-pos", { inside: false });
    assert.deepEqual(await page.evaluate(() => window.interactive), [true, false]);
    await grave.click({ timeout: 2000 });
    await page.getByText("测试随从", { exact: true }).waitFor({ timeout: 2000 });
    await update({ ...live, isPlayerTurn: true });
    assert.equal(await count("17"), 1);
    assert.equal(await count("3"), 1);
    await update(trace.initial);
    assert.equal(await count("我方场攻"), 0);
    await update(live);
    assert.equal(await count("测试随从"), 1);
    await update(trace.initial);
    await send("overlay-settings-updated", {
      revision: 2, overlayLocked: false,
      layout: {
        turnTimer: { x: 80, y: 40 }, playerDeck: { x: 180, y: 25 },
        opponentPanel: { x: 20, y: 25 }, secretPanel: { x: 300, y: 30 },
      },
    });
    assert.equal(await count("拖拽移动"), 9);
    // A web sync started before the unlock can deliver an older settings event later.
    await send("overlay-settings-updated", { revision: 1, overlayLocked: true });
    assert.equal(await count("拖拽移动"), 9, "stale settings must not undo an unlock");
    await page.getByText("回合计时与机制计数", { exact: true }).dispatchEvent("mousedown", {
      clientX: 85, clientY: 45,
    });
    await page.mouse.move(135, 75);
    await page.mouse.up();
    await page.waitForFunction(() => window.layoutPatches.length, null, { timeout: 3000 });
    const patches = await page.evaluate(() => window.layoutPatches);
    assert.equal(patches.length, 1);
    assert.equal(patches[0].layoutEpoch, 0);
    assert.equal(patches[0].layout.referenceWidth, 1280);
    assert.equal(patches[0].layout.referenceHeight, 720);
    assert.deepEqual(patches[0].layout.turnTimer, { x: 103, y: 57 });
    await page.keyboard.press("Escape");
    await page.getByText("拖拽移动", { exact: true }).first().waitFor({ state: "hidden", timeout: 2000 });
    assert.equal(await count("拖拽移动"), 0);
  });
});

test("mulligan uses the coin matchup and displays only playable opening cards", async () => {
  const trace = fixture();
  const card = { cardId: "opening", dbfId: 123, name: "起手样本", count: 1, cost: 1 };
  const coin = { ...card, cardId: "ART_COIN", dbfId: 456, name: "幸运币", cost: 0, isCoin: true };
  trace.mulligan = {
    guide: {
      sourceKey: "deck:fixture", coinMode: "coin", opponentClass: "DRUID",
      cards: [{ ...card, mulliganImpact: 3, mulliganSamples: 500 }],
    },
    exactMatch: true,
  };
  await replay(trace, async (page) => {
    const update = (frame) => page.evaluate(
      (json) => window.replay([["game-state-updated", json]]), JSON.stringify(frame),
    );
    await update({ ...trace.scenarios[0].frames[0], phase: "MULLIGAN", playerHand: [card, coin] });
    await page.getByText("必留", { exact: true }).waitFor({ timeout: 3000 });
    assert.equal(await page.evaluate(() => window.mulliganQueries.at(-1).coinMode), "coin");
    // Both cards appear in the hand, but only the non-coin card is repeated in the guide.
    assert.equal(await page.getByText(card.name, { exact: true }).count(), 2);
    assert.equal(await page.getByText(coin.name, { exact: true }).count(), 1);
    await update(trace.scenarios[0].frames[0]);
    assert.equal(await page.getByText("起手留牌建议", { exact: true }).count(), 0);
  });
});

const settingsEvent = (page, prefs) => page.evaluate(
  (value) => window.replay([["overlay-settings-updated", JSON.stringify(value)]]), prefs,
);
const unlocked = {
  revision: 2, recordingPrompted: true, overlayLocked: false, themeMode: "dark",
  layout: {
    turnTimer: { x: 80, y: 40 }, playerDeck: { x: 180, y: 25 },
    opponentPanel: { x: 20, y: 25 }, secretPanel: { x: 300, y: 30 },
  },
};

test("late startup and command replies cannot roll back newer settings in either window", async () => {
  const trace = { ...fixture(), deferRead: true, scenarios: [] };
  const start = async (page) => {
    await page.waitForFunction(() => window.readPending, null, { timeout: 3000 });
    await settingsEvent(page, unlocked);
    await page.evaluate(() => window.releaseRead());
    await page.evaluate(() => new Promise(requestAnimationFrame));
  };
  await replay(trace, async (page) => {
    await start(page);
    assert.equal(await page.getByText("拖拽移动", { exact: true }).count(), 9);
  }, async (page) => {
    await start(page);
    const dark = page.getByTitle("切换为深色模式");
    await page.waitForSelector('[title="切换为深色模式"][aria-checked="true"]', { timeout: 3000 });
    await page.evaluate(() => {
      window.delayWrite = new Promise((resolve) => { window.releaseWrite = resolve; });
    });
    await page.getByTitle("切换为浅色模式").click({ timeout: 3000 });
    await page.waitForFunction(() => window.revision === 3, null, { timeout: 3000 });
    await settingsEvent(page, { ...unlocked, revision: 4 });
    await page.evaluate(() => window.releaseWrite());
    await page.evaluate(() => new Promise(requestAnimationFrame));
    assert.equal(await dark.getAttribute("aria-checked"), "true");
    await page.evaluate(() => {
      for (const title of ["切换为浅色模式", "切换为深色模式", "切换为浅色模式"]) {
        document.querySelector('[title="' + title + '"]').click();
      }
    });
    await page.waitForSelector('[title="切换为浅色模式"][aria-checked="true"]', { timeout: 3000 });
    await page.waitForFunction(() => window.revision === 7, null, { timeout: 3000 });
    await settingsEvent(page, { ...unlocked, revision: 6 });
    assert.equal(await dark.getAttribute("aria-checked"), "false");
    await page.evaluate(() => window.replay([["pending-warning", JSON.stringify("队列重试中")]]));
    assert.equal(await page.getByText("队列重试中").count(), 1);
    await page.evaluate(() => window.replay([["pending-warning", "null"]]));
    assert.equal(await page.getByText("队列重试中").count(), 0);
  });
});

test("overlay flushes two drags on Esc, keeps reset after a delayed save and reports failed writes", async () => {
  await replay({ ...fixture(), scenarios: [] }, async (page) => {
    const drag = async (panel, x, y) => {
      const handle = page.getByText(panel, { exact: true }).first();
      await handle.dispatchEvent("mousedown", { clientX: 10, clientY: 10 }, { timeout: 2500 });
      await page.mouse.move(10 + x, 10 + y);
      await page.mouse.up();
    };
    await settingsEvent(page, unlocked);
    await drag("回合计时与机制计数", 40, 10);
    await drag("我方牌库", 20, 20);
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => window.revision >= 4, null, { timeout: 3000 });
    const mergedDragPatch = await page.evaluate(() => Object.assign({}, ...window.layoutPatches.map(p => p.layout)));
    assert.deepEqual(mergedDragPatch.turnTimer, { x: 93, y: 37 });
    assert.deepEqual(mergedDragPatch.playerDeck, { x: 200, y: 37 });
    assert.equal(mergedDragPatch.referenceWidth, 1280);
    assert.equal(mergedDragPatch.referenceHeight, 720);
    await settingsEvent(page, { ...unlocked, revision: 8 });
    await page.evaluate(() => {
      window.delayWrite = new Promise((resolve) => { window.releaseWrite = resolve; });
    });
    await drag("回合计时与机制计数", 10, 20);
    await page.waitForFunction(() => window.revision === 9, null, { timeout: 3000 });
    await page.getByText("重置位置", { exact: true }).click({ timeout: 2500 });
    await page.evaluate(() => window.releaseWrite());
    await page.waitForFunction(() => window.revision === 10, null, { timeout: 3000 });
    assert.equal(await page.evaluate(() => window.layoutPatches.at(-1).layout.turnTimer.y), 14);
    await page.evaluate(() => { window.failWrite = true; });
    await drag("回合计时与机制计数", 10, 20);
    await page.keyboard.press("Escape");
    await page.getByRole("alert").waitFor({ timeout: 3000 });
    assert.equal(await page.getByText("拖拽移动", { exact: true }).count(), 9);
    await page.evaluate(() => { window.failWrite = false; });
    await page.keyboard.press("Escape");
    await page.getByRole("alert").waitFor({ state: "hidden", timeout: 3000 });
    assert.equal(await page.getByText("拖拽移动", { exact: true }).count(), 0);
  });
});

test("deck filters, favorites and linked matchup records preserve the deck ID", async () => {
  const trace = fixture();
  trace.scenarios = [];
  trace.otherDecks[0] = { ...trace.otherDecks[0], format: 1, name: "星空", heroClass: "DRUID" };
  await replay(trace, undefined, async (page) => {
    page.setDefaultTimeout(10000);
    await page.evaluate(() => {
      window.filters = [];
      const invoke = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = async (command, args) => {
        if (command !== "query_matches") return invoke(command, args);
        const f = args.filter;
        window.filters.push(f);
        if (window.rejectQuery) throw new Error("offline");
        const matchups = [
          { opponentClass: "MAGE", games: 30, wins: 18, losses: 10, firstGames: 20, firstWins: 14, durationSec: 9000 },
          { opponentClass: "DRUID", games: 10, wins: 2, losses: 8, firstGames: 0, firstWins: 0, durationSec: 6000 },
        ];
        const totalCount = f.opponentClass ? 30 : 40;
        return {
          items: [{ id: "m1", playerClass: "MAGE", opponentClass: "MAGE", deckId: "other", deckName: "星空",
            gameFormat: "WILD", result: "WIN", wentFirst: true, durationSec: 360, playedAt: 101, turns: 5 }],
          totalCount, page: f.page, pageSize: 25, totalPages: 2, matchups,
          deckOptions: [{ key: "id:other", label: "星空", playerClass: "DRUID", count: 40 }],
        };
      };
    });
    const text = (name) => page.getByText(name, { exact: true });
    const pickOption = async (label, optionLabel, exact = false) => {
      await page.getByLabel(label, exact ? { exact: true } : undefined).click();
      await page.getByRole("option", { name: optionLabel, exact: true }).click();
    };
    const search = page.getByLabel("搜索卡组");
    await search.fill("星空 德鲁伊");
    assert.equal(await page.getByTitle("收藏卡组", { exact: true }).count(), 1);
    await page.getByTitle("收藏卡组", { exact: true }).click();
    await page.getByTitle("取消收藏卡组").waitFor();
    await search.clear();
    await text("只看收藏").click();
    assert.equal(await text("对阵分析").count(), 1);
    await pickOption("卡组模式", "标准");
    await text("清空筛选").click();
    await pickOption("卡组排序", "收藏优先 · 最近更新");
    await page.getByTitle("删除卡组", { exact: true }).first().click();
    await text("确认删除").waitFor();
    await text("取消").click();
    await text("对阵分析").first().click();
    const panel = page.getByRole("region", { name: "对阵分析" });
    await panel.getByText("全部对手 · 40 局").waitFor();
    assert.equal(await page.getByLabel("战绩卡组").getAttribute("data-value"), "id:other");
    await panel.getByText("20 胜 · 18 负 · 2 平").waitFor();
    await text("下一页").click();
    await page.waitForFunction(() => window.filters.at(-1).page === 2);
    await panel.getByRole("button", { name: /法师/ }).click();
    await panel.getByText("对阵法师 · 30 局").waitFor();
    await panel.getByText("70.0%", { exact: true }).waitFor();
    await pickOption("先后手", "后手", true);
    await text("近30天").click();
    await page.waitForFunction(() => window.filters.at(-1).sinceTs > 0);
    const last = await page.evaluate(() => window.filters.at(-1));
    assert.equal(last.opponentClass, "MAGE");
    assert.equal(last.deckId, "id:other");
    assert.equal(last.wentFirst, false);
    assert.equal(last.page, 1);
    await page.evaluate(() => { window.rejectQuery = true; });
    await text("重置筛选").click();
    await text("重试").waitFor();
    assert.equal(await panel.count(), 0);
    await page.evaluate(() => { window.rejectQuery = false; });
    await text("重试").click();
    await panel.getByText("全部对手 · 40 局").waitFor();
    const reset = await page.evaluate(() => window.filters.at(-1));
    for (const key of ["deckId", "opponentClass", "wentFirst", "sinceTs"]) assert.equal(reset[key], null);
    await text("卡组库").click();
    await page.getByTitle("取消收藏卡组").waitFor();
  });
});

test("epoch=0 delayed drag response cannot overwrite a newer epoch=1 layout", async () => {
  const prefs = {
    ...unlocked,
    overlayScale: 1,
    overlayOpacity: 0.8,
    overlayBlur: 12,
    overlayTheme: "dark",
    recordingMaxCount: 10,
    overlayProfiles: [],
    layoutEpoch: 0,
  };
  await replay({ ...fixture(), scenarios: [] }, async (page) => {
    await settingsEvent(page, prefs);
    await page.evaluate(() => {
      window.delayWrite = new Promise((resolve) => {
        window.releaseWrite = resolve;
      });
    });
    await page.getByText("回合计时与机制计数", { exact: true }).first()
      .dispatchEvent("mousedown", { clientX: 10, clientY: 10 }, { timeout: 3000 });
    await page.mouse.move(50, 20);
    await page.mouse.up();
    await page.waitForFunction(() => window.layoutPatches.length > 0, null, { timeout: 3000 });
    assert.equal(await page.evaluate(() => window.layoutPatches[0].layoutEpoch), 0);

    // Profile switches to epoch=1 while the epoch=0 save response is still delayed.
    await settingsEvent(page, {
      ...prefs,
      revision: 8,
      layoutEpoch: 1,
      layout: { ...prefs.layout, turnTimer: { x: 400, y: 130 } },
    });
    await page.waitForTimeout(50);
    await page.evaluate(() => window.releaseWrite());
    await page.waitForTimeout(100);
    // turnTimer (x=400 @1920 reference) maps to left=267px at 1280x720.
    const style = await page
      .getByText("回合计时与机制计数", { exact: true })
      .first()
      .evaluate((el) => el.closest(".fixed")?.getAttribute("style") ?? "");
    assert.match(style, /left: 267px/);
    assert.equal(await page.evaluate(() => window.layoutPatches.length), 1);
  });
});

test("overlay profiles handle duplicate names, write failures and stale pending drags", async () => {
  const prefs = { ...unlocked, overlayScale: 1, overlayOpacity: 0.8, overlayBlur: 12,
    overlayTheme: "dark", recordingMaxCount: 10, overlayProfiles: [], layoutEpoch: 0 };
  await replay({ ...fixture(), scenarios: [] }, async (page) => {
    await settingsEvent(page, prefs);
    const drag = async () => {
      await page.getByText("回合计时与机制计数", { exact: true }).first()
        .dispatchEvent("mousedown", { clientX: 10, clientY: 10 }, { timeout: 3000 });
      await page.mouse.move(50, 20);
      await page.mouse.up();
    };
    await drag();
    await settingsEvent(page, { ...prefs, revision: 8, layoutEpoch: 1,
      layout: { ...prefs.layout, turnTimer: { x: 400, y: 130 } } });
    await page.waitForTimeout(320);
    assert.equal(await page.evaluate(() => window.layoutPatches.length), 0);
    await drag();
    await page.waitForFunction(() => window.layoutPatches.length > 0, null, { timeout: 3000 });
    const staleGuardPatch = await page.evaluate(() => window.layoutPatches[0]);
    assert.equal(staleGuardPatch.layoutEpoch, 1);
    assert.equal(staleGuardPatch.layout.referenceWidth, 1280);
    assert.equal(staleGuardPatch.layout.referenceHeight, 720);
    assert.deepEqual(staleGuardPatch.layout.turnTimer, { x: 307, y: 97 });
  }, async (page) => {
    page.setDefaultTimeout(10000);
    await settingsEvent(page, prefs);
    await page.evaluate((settings) => {
      const invoke = window.__TAURI_INTERNALS__.invoke;
      window.actions = [];
      window.__TAURI_INTERNALS__.invoke = async (command, args) => {
        if (command !== "manage_overlay_profile") return invoke(command, args);
        if (window.rejectProfile) throw new Error("test failure");
        window.actions.push(args.action);
        if (args.action === "save") settings.overlayProfiles.push({ name: args.name, overlayTheme: "dark",
          overlayOpacity: 0.8, overlayScale: 1, overlayBlur: 12, layout: settings.layout });
        if (args.action === "delete") settings.overlayProfiles = [];
        settings.revision++;
        return structuredClone(settings);
      };
    }, prefs);
    const text = (name) => page.getByText(name, { exact: true });
    await text("系统设置").click();
    const input = page.getByLabel("浮窗方案名称");
    await input.fill("  笔记本  ");
    await text("保存当前").click();
    await text("笔记本").waitFor();
    await input.fill("笔记本");
    assert.ok(await text("保存当前").isDisabled());
    await input.clear();
    await text("覆盖").click();
    await text("确认覆盖").click();
    await page.evaluate(() => { window.rejectProfile = true; });
    await text("应用").click();
    await page.getByText(/应用失败/).waitFor();
    await page.evaluate(() => { window.rejectProfile = false; });
    await text("应用").click();
    await page.getByText(/已应用/).waitFor();
    await page.getByTitle("删除方案 笔记本").click();
    await text("确认删除").click();
    await text("笔记本").waitFor({ state: "detached" });
    assert.deepEqual(await page.evaluate(() => window.actions), ["save", "replace", "apply", "delete"]);
  });
});

test("settings rechecks Power.log on entry and ignores a late prior visit", async () => {
  await replay({ ...fixture(), scenarios: [] }, async () => {}, async (page) => {
    page.setDefaultTimeout(4000);
    await page.evaluate(() => {
      const invoke = window.__TAURI_INTERNALS__.invoke;
      window.logReads = 0;
      window.__TAURI_INTERNALS__.invoke = async (command, args) => {
        if (command !== "get_log_config_status") return invoke(command, args);
        const visit = ++window.logReads;
        if (visit === 1) await new Promise((resolve) => { window.releaseLog = resolve; });
        return { configured: true, missingSections: [], latestLogFile: "/Logs/" + visit + "/Power.log" };
      };
    });
    const tab = (name) => page.getByRole("button", { name, exact: true }).click();
    await tab("系统设置");
    await page.waitForFunction(() => window.logReads === 1);
    await tab("卡组库");
    await tab("系统设置");
    const latest = page.getByTitle("/Logs/2/Power.log");
    await latest.waitFor({ state: "attached" });
    await page.evaluate(() => window.releaseLog());
    await page.evaluate(() => new Promise(requestAnimationFrame));
    assert.equal(await latest.count(), 1);
    assert.equal(await page.evaluate(() => window.logReads), 2);
  });
});

test("first launch offers log setup only if missing and confirms a successful write", async () => {
  for (const logReady of [false, true]) {
    await replay({ ...fixture(), scenarios: [], macos: true, firstRun: true, logReady }, null, async (page) => {
      page.setDefaultTimeout(3500);
      await page.getByText("首次启动引导", { exact: true }).waitFor();
      const button = page.getByRole("button", { name: "一键开启炉石官方日志（自动备份原配置）" });
      if (!logReady) {
        await button.click();
        await page.getByText("若炉石已启动，请重启炉石生效。").waitFor();
      }
      assert.equal(await button.count(), 0);
      assert.equal(await page.getByText("炉石日志已就绪").count(), logReady ? 0 : 1);
      assert.equal(await page.evaluate(() => window.logApplies ?? 0), logReady ? 0 : 1);
    });
  }
});

test("macOS settings explain optional scroll access without a screen recording prompt", async () => {
  await replay({ ...fixture(), scenarios: [], macos: true }, null, async (page) => {
    page.setDefaultTimeout(3500);
    await page.getByRole("button", { name: "系统设置", exact: true }).click();
    const card = page.locator("section").filter({ hasText: "macOS 系统权限状态" });
    await card.getByText("辅助功能权限（可选）").waitFor();
    assert.match(await card.innerText(), /未授权不影响核心记牌、浮窗置顶与 Ctrl\+Shift\+H/);
    assert.match(await card.innerText(), /锁定穿透状态下使用滚轮滚动长牌库/);
    assert.doesNotMatch(await card.innerText(), /屏幕录制|Screen Recording/);
    assert.equal(await card.getByRole("button", { name: "打开系统设置" }).count(), 1);
  });
});

test("live drag coalesces input, guards click-through and commits the final clamped point once", async () => {
  const trace = fixture();
  await replay({ ...trace, scenarios: [] }, async (page) => {
    await page.addStyleTag({ content: ".fixed {position:fixed} .glass-panel {width:160px;height:80px}" });
    await settingsEvent(page, { ...unlocked, overlayLocked: true, overlayPositionLocked: false });
    const result = await page.evaluate((live) => {
      window.replay([["game-state-updated", JSON.stringify(live)]]);
      const node = document.querySelector(".fixed.glass-panel");
      const fire = (target, type, clientX, clientY) =>
        target.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX, clientY }));
      const outside = () => window.replay([["overlay-cursor-pos", JSON.stringify({inside:false,x:0,y:0})]]);
      window.interactive.length = 0;
      fire(node, "mousedown", 10, 10);
      outside();
      const before = window.commits;
      for (let i = 1; i <= 80; i++) fire(window, "mousemove", 10+i, 10+i);
      outside();
      const mid = { events: [...window.interactive], writes: window.layoutPatches.length, commits: window.commits-before };
      fire(window, "mouseup", -1000, 5000);
      const bounds = node.getBoundingClientRect();
      return { mid, maxY: Math.floor(innerHeight - bounds.height) };
    }, trace.scenarios[0].frames[0]);
    assert.deepEqual(result.mid, {events:[true], writes:0, commits:0});
    await page.waitForFunction(() => window.layoutPatches.length > 0, null, {timeout:3000});
    const patches = await page.evaluate(() => window.layoutPatches);
    assert.equal(patches.length, 1);
    assert.ok(Object.values(patches[0].layout).some(p => p?.x === 0 && p?.y === result.maxY));
  });
});

test("Mac drag moves synchronously without layout reads and releases the cursor guard", async () => {
  const trace = fixture();
  await replay({ ...trace, macos: true, scenarios: [] }, async (page) => {
    await page.addStyleTag({ content: ".fixed {position:fixed} .glass-panel {width:160px;height:80px}" });
    await settingsEvent(page, { ...unlocked, overlayLocked: true, overlayPositionLocked: false });
    const result = await page.evaluate((live) => {
      window.replay([["game-state-updated", JSON.stringify(live)]]);
      const node = document.querySelector(".fixed.glass-panel");
      const fire = (target, type, x) => target.dispatchEvent(
        new MouseEvent(type, { bubbles: true, clientX: x, clientY: 10 })
      );
      fire(node, "mousedown", 10);
      fire(window, "mousemove", 11);
      const belowThreshold = [...window.dragMotion];
      let reads = 0;
      const rect = node.getBoundingClientRect.bind(node);
      node.getBoundingClientRect = () => { reads++; return rect(); };
      for (const name of ["offsetWidth", "offsetHeight"]) {
        Object.defineProperty(node, name, { configurable: true, get() { reads++; return 80; } });
      }
      fire(window, "mousemove", 45);
      const first = node.style.transform;
      fire(window, "mousemove", 90);
      const second = node.style.transform;
      const active = node.dataset.dragging;
      const signals = [...window.dragMotion];
      fire(window, "mouseup", 90);
      const cleared = !node.dataset.dragging && !node.style.transform.includes("translate3d");
      return { belowThreshold, first, second, active, signals, cleared, reads, all: window.dragMotion };
    }, trace.scenarios[0].frames[0]);
    assert.deepEqual(result.belowThreshold, []);
    assert.equal(result.active, "true");
    assert.match(result.first, /^translate3d/);
    assert.notEqual(result.first, result.second);
    assert.equal(result.reads, 0);
    assert.deepEqual(result.signals, [true]);
    assert.deepEqual(result.all, [true, false]);
    assert.equal(result.cleared, true);
  });
});

test("macOS settings explain fullscreen game mode without screen recording wording", async () => {
  await replay({ ...fixture(), scenarios: [], macos: true }, null, async (page) => {
    page.setDefaultTimeout(3500);
    await page.getByRole("button", { name: "系统设置", exact: true }).click();
    const card = page.locator("section").filter({ hasText: "macOS 系统权限状态" });
    await card.getByText("辅助功能权限（可选）").waitFor();
    const text = await card.innerText();
    assert.match(text, /全屏「游戏模式」提示/);
    assert.match(text, /自动开启「游戏模式」并限制后台浮窗帧率/);
    assert.match(text, /屏幕顶部菜单栏点击游戏手柄图标关闭「游戏模式」/);
    assert.match(text, /窗口模式/);
    assert.doesNotMatch(text, /屏幕录制|Screen Recording/);
  });
});

test("Windows settings never show the macOS game mode hint", async () => {
  await replay({ ...fixture(), scenarios: [] }, null, async (page) => {
    page.setDefaultTimeout(3500);
    await page.getByRole("button", { name: "系统设置", exact: true }).click();
    await page.getByText("外观主题", { exact: true }).waitFor();
    assert.equal(await page.getByText(/游戏模式|macOS 系统权限状态/).count(), 0);
  });
});

test("macOS overlay edit toolbar shows a lightweight game mode hint; Windows and locked mode do not", async () => {
  await replay({ ...fixture(), scenarios: [], macos: true }, async (page) => {
    page.setDefaultTimeout(3500);
    assert.equal(await page.getByText(/游戏模式/).count(), 0, "locked overlay stays clean");
    await settingsEvent(page, unlocked);
    await page.getByText("重置位置", { exact: true }).waitFor();
    const hint = page.getByText(/游戏模式/);
    assert.equal(await hint.count(), 1);
    assert.match(await hint.innerText(), /顶部菜单栏关闭「游戏模式」或切窗口模式/);
  });
  await replay({ ...fixture(), scenarios: [] }, async (page) => {
    page.setDefaultTimeout(3500);
    await settingsEvent(page, unlocked);
    await page.getByText("重置位置", { exact: true }).waitFor();
    assert.equal(await page.getByText(/游戏模式/).count(), 0);
  });
});

test("macOS live drag drops every panel's glass and restores it on release, cancel or hide", async () => {
  const trace = fixture();
  await replay({ ...trace, macos: true, scenarios: [] }, async (page) => {
    await page.addStyleTag({ content: overlayDragStyle });
    await settingsEvent(page, { ...unlocked, overlayLocked: true, overlayPositionLocked: false });
    const result = await page.evaluate((live) => {
      window.replay([["game-state-updated", JSON.stringify(live)]]);
      const root = document.getElementById("root").firstElementChild;
      const panels = [...document.querySelectorAll(".fixed:is(.glass-panel, .opaque-panel)")];
      const node = panels[0];
      const stationary = panels.find((panel) => panel !== node);
      const blur = (el) => getComputedStyle(el).backdropFilter;
      const fire = (target, type, x, y) =>
        target.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y }));
      const snapshot = () => ({
        marker: root.getAttribute("data-overlay-dragging"),
        moving: blur(node),
        stationary: blur(stationary),
        matched: document.querySelectorAll('[data-overlay-dragging="true"] .fixed:is(.glass-panel, .opaque-panel)').length,
      });
      const before = snapshot();
      fire(node, "mousedown", 10, 10);
      const commits = window.commits;
      fire(window, "mousemove", 11, 10);
      const belowThreshold = root.hasAttribute("data-overlay-dragging");
      for (let i = 2; i <= 30; i++) fire(window, "mousemove", 10 + i, 10);
      const during = {
        ...snapshot(),
        dragging: node.dataset.dragging,
        movingShadow: getComputedStyle(node).boxShadow,
        stationaryShadow: getComputedStyle(stationary).boxShadow,
        keepingWillChange: getComputedStyle(node).willChange,
        zIndex: getComputedStyle(node).zIndex,
        commits: window.commits - commits,
        motion: [...window.dragMotion],
      };
      fire(window, "mouseup", 40, 10);
      const afterRelease = snapshot();
      // blur cancels a drag that already crossed the threshold
      fire(node, "mousedown", 10, 10);
      fire(window, "mousemove", 40, 10);
      const cancelArmed = root.hasAttribute("data-overlay-dragging");
      window.dispatchEvent(new Event("blur"));
      const afterCancel = snapshot();
      // Hiding the overlay mid-drag cancels it with no mouseup at all: the
      // listeners, moving panel marker and transform must all be cleared.
      const patchesBefore = window.layoutPatches.length;
      fire(node, "mousedown", 10, 10);
      fire(window, "mousemove", 40, 10);
      const hiddenArmed = { marker: snapshot().marker, dragging: node.dataset.dragging };
      window.replay([["overlay-temp-hidden-changed", "true"]]);
      const afterTempHidden = {
        ...snapshot(),
        dragging: node.dataset.dragging ?? null,
        transform: node.style.transform,
        patches: window.layoutPatches.length - patchesBefore,
        motion: [...window.dragMotion],
      };
      fire(window, "mousemove", 250, 250);
      const tempHiddenStrayMove = {
        transform: node.style.transform,
        dragging: node.dataset.dragging ?? null,
        patches: window.layoutPatches.length - patchesBefore,
      };
      fire(node, "mousedown", 10, 10);
      fire(window, "mousemove", 40, 10);
      window.replay([["overlay-visibility-changed", "false"]]);
      const afterHidden = {
        ...snapshot(),
        dragging: node.dataset.dragging ?? null,
        transform: node.style.transform,
        patches: window.layoutPatches.length - patchesBefore,
      };
      fire(window, "mousemove", 250, 250);
      const hiddenStrayMove = {
        transform: node.style.transform,
        dragging: node.dataset.dragging ?? null,
        patches: window.layoutPatches.length - patchesBefore,
      };
      return {
        panels: panels.length, before, belowThreshold, during, afterRelease, cancelArmed, afterCancel,
        hiddenArmed, afterTempHidden, tempHiddenStrayMove, afterHidden, hiddenStrayMove,
      };
    }, trace.scenarios[0].frames[0]);
    assert.ok(result.panels > 1, "at least one stationary panel must exist");
    assert.equal(result.before.marker, null);
    assert.match(result.before.moving, /blur/);
    assert.match(result.before.stationary, /blur/);
    assert.equal(result.belowThreshold, false);
    assert.equal(result.during.marker, "true");
    assert.equal(result.during.moving, "none");
    assert.equal(result.during.stationary, "none");
    assert.equal(result.during.matched, result.panels);
    assert.equal(result.during.dragging, "true");
    assert.equal(result.during.movingShadow, "none");
    assert.equal(result.during.stationaryShadow, "none");
    assert.match(result.during.keepingWillChange, /transform/);
    assert.equal(result.during.zIndex, "40");
    assert.equal(result.during.commits, 0, "drag must not re-render React");
    assert.deepEqual(result.during.motion, [true]);
    assert.equal(result.afterRelease.marker, null);
    assert.match(result.afterRelease.moving, /blur/);
    assert.match(result.afterRelease.stationary, /blur/);
    assert.equal(result.cancelArmed, true);
    assert.equal(result.afterCancel.marker, null);
    assert.match(result.afterCancel.stationary, /blur/);
    assert.deepEqual(result.hiddenArmed, { marker: "true", dragging: "true" });
    assert.equal(result.afterTempHidden.marker, null);
    assert.equal(result.afterTempHidden.dragging, null);
    assert.match(result.afterTempHidden.moving, /blur/);
    assert.match(result.afterTempHidden.stationary, /blur/);
    assert.equal(result.afterTempHidden.patches, 0, "hidden cancel must not commit coordinates");
    assert.equal(result.afterTempHidden.motion.at(-1), false);
    assert.equal(result.tempHiddenStrayMove.dragging, null);
    assert.equal(result.tempHiddenStrayMove.transform, result.afterTempHidden.transform);
    assert.equal(result.tempHiddenStrayMove.patches, 0);
    assert.equal(result.afterHidden.marker, null);
    assert.equal(result.afterHidden.dragging, null);
    assert.match(result.afterHidden.moving, /blur/);
    assert.match(result.afterHidden.stationary, /blur/);
    assert.equal(result.afterHidden.patches, 0);
    assert.equal(result.hiddenStrayMove.dragging, null);
    assert.equal(result.hiddenStrayMove.transform, result.afterHidden.transform);
    assert.equal(result.hiddenStrayMove.patches, 0);
  });
});

test("macOS unlocked edit drag marks the root without suppressing the cursor stream; Windows never marks it", async () => {
  for (const macos of [true, false]) {
    const trace = fixture();
    await replay({ ...trace, ...(macos ? { macos: true } : {}), scenarios: [] }, async (page) => {
      await page.addStyleTag({ content: overlayDragStyle });
      await settingsEvent(page, { ...unlocked, overlayLocked: false, overlayPositionLocked: false });
      const result = await page.evaluate(() => {
        const root = document.getElementById("root").firstElementChild;
        const panels = [...document.querySelectorAll(".fixed:is(.glass-panel, .opaque-panel)")];
        const node = panels[0];
        const stationary = panels.find((panel) => panel !== node);
        const header = [...node.children].find((child) => child.textContent.includes("拖拽移动"));
        const toolbar = document.querySelector(".overlay-edit-toolbar");
        const fire = (target, type, x, y) =>
          target.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y }));
        const blur = (el) => getComputedStyle(el).backdropFilter;
        fire(header, "mousedown", 10, 10);
        fire(window, "mousemove", 14, 10);
        const during = {
          marker: root.getAttribute("data-overlay-dragging"),
          moving: blur(node),
          stationary: blur(stationary),
          matched: document.querySelectorAll('[data-overlay-dragging="true"] .fixed:is(.glass-panel, .opaque-panel)').length,
          toolbarMatched: Boolean(document.querySelector('[data-overlay-dragging="true"] .overlay-edit-toolbar')),
          toolbarBlur: getComputedStyle(toolbar).backdropFilter,
          motion: [...window.dragMotion],
          dragging: node.dataset.dragging,
        };
        fire(window, "mouseup", 30, 10);
        const after = { marker: root.getAttribute("data-overlay-dragging"), stationary: blur(stationary) };
        return { panels: panels.length, during, after };
      });
      if (macos) {
        assert.equal(result.during.marker, "true");
        assert.equal(result.during.moving, "none");
        assert.equal(result.during.stationary, "none");
        assert.equal(result.during.matched, result.panels);
        assert.equal(result.during.toolbarMatched, true);
        assert.equal(result.during.toolbarBlur, "none");
        assert.equal(result.during.dragging, "true");
        assert.deepEqual(result.during.motion, [], "unlocked edits keep the cursor stream untouched");
      } else {
        assert.equal(result.during.marker, null);
        // Windows keeps the existing single-panel drag: only the moving panel drops glass.
        assert.equal(result.during.moving, "none");
        assert.match(result.during.stationary, /blur/);
        assert.equal(result.during.matched, 0);
        assert.equal(result.during.toolbarMatched, false);
        assert.deepEqual(result.during.motion, []);
      }
      assert.equal(result.after.marker, null);
      assert.match(result.after.stationary, /blur/);
    });
  }
});

test("index.css scopes whole-overlay glass suppression to the drag marker and keeps single-panel dragging intact", () => {
  const css = readFileSync("src/index.css", "utf8");
  const rule = (selector) => {
    const start = css.indexOf(selector);
    assert.ok(start >= 0, "missing selector: " + selector);
    return css.slice(start, css.indexOf("}", start));
  };
  const allPanels = rule('html [data-overlay-dragging="true"] .fixed:is(.glass-panel, .opaque-panel)');
  assert.match(allPanels, /-webkit-backdrop-filter: none;/);
  assert.match(allPanels, /backdrop-filter: none;/);
  assert.match(allPanels, /box-shadow: none;/);
  assert.match(allPanels, /transition: none;/);
  const toolbar = rule('html [data-overlay-dragging="true"] .overlay-edit-toolbar');
  assert.match(toolbar, /backdrop-filter: none;/);
  assert.match(toolbar, /box-shadow: none;/);
  assert.match(rule('html [data-overlay-dragging="true"] .fixed.glass-panel'), /rgba\(18, 18, 22, min\(1, calc\(var\(--overlay-opacity, 0\.80\) \+ 0\.08\)\)\)/);
  assert.match(rule('html[data-overlay-theme="light"] [data-overlay-dragging="true"] .fixed.glass-panel'), /rgba\(248, 248, 251, min\(1, calc\(var\(--overlay-opacity, 0\.88\) \+ 0\.08\)\)\)/);
  const moving = rule('html .fixed:is(.glass-panel, .opaque-panel)[data-dragging="true"]');
  for (const expected of ["will-change: transform", "contain: layout style", "z-index: 40", "cursor: grabbing"]) {
    assert.ok(moving.includes(expected), "moving panel must keep " + expected);
  }
});
