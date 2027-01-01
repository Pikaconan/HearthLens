import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  POPOVER_EST_HEIGHT,
  POPOVER_WIDTH,
  clampPopoverPosition,
  computeCardHoverPosition,
} from "../src/lib/cardPopover.ts";

test("clampPopoverPosition keeps real-size popovers inside all viewport edges", () => {
  const viewport = { width: 1280, height: 800 };
  // Already visible -> unchanged.
  assert.deepEqual(
    clampPopoverPosition({ left: 100, top: 80 }, { width: 248, height: 420 }, viewport),
    { left: 100, top: 80 }
  );
  // Bottom card: real height (larger than the old 380 estimate) clamps upward.
  const bottom = clampPopoverPosition(
    { left: 100, top: 600 },
    { width: 248, height: 460 },
    viewport
  );
  assert.equal(bottom.top, 800 - 460 - 12);
  assert.ok(bottom.top + 460 <= 800 - 12);
  // Right edge clamps left.
  const right = clampPopoverPosition(
    { left: 1200, top: 100 },
    { width: 248, height: 420 },
    viewport
  );
  assert.equal(right.left, 1280 - 248 - 12);
  // Top/left margins.
  assert.deepEqual(
    clampPopoverPosition({ left: -50, top: -50 }, { width: 248, height: 420 }, viewport),
    { left: 12, top: 12 }
  );
  // Tiny viewport stays at the margin instead of overflowing negatively.
  assert.deepEqual(
    clampPopoverPosition({ left: 0, top: 0 }, { width: 300, height: 500 }, { width: 260, height: 400 }),
    { left: 12, top: 12 }
  );
  // Image load/error changes height: shorter stays, taller re-clamps.
  assert.equal(
    clampPopoverPosition({ left: 100, top: 400 }, { width: 248, height: 300 }, viewport).top,
    400
  );
  assert.equal(
    clampPopoverPosition({ left: 100, top: 600 }, { width: 248, height: 520 }, viewport).top,
    800 - 520 - 12
  );
});

test("computeCardHoverPosition avoids covering the hovered row and stays in viewport", () => {
  const viewport = { width: 1280, height: 800 };
  // Middle row -> pops to the left blank side.
  const left = computeCardHoverPosition(
    { left: 500, right: 700, top: 300 },
    POPOVER_WIDTH,
    POPOVER_EST_HEIGHT,
    viewport
  );
  assert.equal(left.left, 500 - POPOVER_WIDTH - 12);
  assert.equal(left.top, 300 - 40);
  // Left column row -> flips to the right side.
  const flipped = computeCardHoverPosition(
    { left: 40, right: 240, top: 300 },
    POPOVER_WIDTH,
    POPOVER_EST_HEIGHT,
    viewport
  );
  assert.equal(flipped.left, 240 + 12);
  // Bottom row -> clamps upward.
  const bottom = computeCardHoverPosition(
    { left: 500, right: 700, top: 790 },
    POPOVER_WIDTH,
    POPOVER_EST_HEIGHT,
    viewport
  );
  assert.equal(bottom.top, 800 - POPOVER_EST_HEIGHT - 12);
  // Right edge stays inside viewport.
  const rightEdge = computeCardHoverPosition(
    { left: 1200, right: 1260, top: 100 },
    POPOVER_WIDTH,
    POPOVER_EST_HEIGHT,
    viewport
  );
  assert.ok(rightEdge.left + POPOVER_WIDTH <= 1280 - 12);
});

test("CardPreviewPopover portals to body, measures real size and dismisses on scroll/resize", () => {
  const src = readFileSync("src/components/CardPreviewPopover.tsx", "utf8");
  assert.match(src, /import \{ createPortal \} from "react-dom"/);
  assert.match(src, /createPortal\(popover, document\.body\)/);
  assert.match(src, /typeof document === "undefined"\) return popover/);
  assert.match(src, /useLayoutEffect\(/);
  assert.match(src, /el\.offsetWidth/);
  assert.match(src, /el\.offsetHeight/);
  assert.match(src, /clampPopoverPosition\(/);
  assert.match(src, /onLoad=\{\(\) => setMeasureTick/);
  assert.match(src, /onError=\{\(\) => \{/);
  assert.match(
    src,
    /window\.addEventListener\("scroll", onScrollOrResize, \{ capture: true, passive: true \}\)/
  );
  assert.match(src, /window\.addEventListener\("resize", onScrollOrResize\)/);
  assert.match(src, /pointer-events-none fixed z-50/);

  // All four consumers share the fixed popover and pass onDismiss.
  for (const file of [
    "src/components/DeckLibrary.tsx",
    "src/components/DeckDiffContent.tsx",
    "src/components/DeckBuilderView.tsx",
    "src/components/MetaBrowser.tsx",
  ]) {
    const consumer = readFileSync(file, "utf8");
    assert.match(
      consumer,
      /<CardPreviewPopover hovered=\{[^}]+\} onDismiss=\{[^}]+\} \/>/,
      `${file} must use shared CardPreviewPopover`
    );
  }
});

test("DeckCompareView removes the import-to-library action", () => {
  const src = readFileSync("src/components/DeckCompareView.tsx", "utf8");
  assert.equal(src.includes("导入我的卡组库"), false);
  assert.equal(src.includes("Download"), false);
  assert.equal(src.includes("handleImport"), false);
  assert.equal(src.includes("importingSide"), false);
  assert.equal(src.includes("onDecksChanged"), false);
  assert.match(src, /<Copy className="h-3 w-3" \/> 复制代码/);
});

test("DeckBuilderView defaults to list view, supports image grid toggle and drops edit branches", () => {
  const src = readFileSync("src/components/DeckBuilderView.tsx", "utf8");
  assert.match(src, /useState<"images" \| "list">\("list"\)/);
  assert.match(src, /aria-label="选卡显示方式"/);
  assert.match(src, /aria-pressed=\{pickerLayout === "list"\}/);
  // Toggle order matches the default: 列表 | 卡图
  const listIdx = src.indexOf('aria-pressed={pickerLayout === "list"}');
  const imagesIdx = src.indexOf('aria-pressed={pickerLayout === "images"}');
  assert.ok(listIdx > 0 && imagesIdx > listIdx, "列表 toggle must come before 卡图");
  // CSS auto-fill adaptive columns: image mode minmax(156px), list mode minmax(230px).
  assert.match(src, /className="grid grid-cols-\[repeat\(auto-fill,minmax\(156px,1fr\)\)\] gap-2"/);
  assert.match(src, /className="grid grid-cols-\[repeat\(auto-fill,minmax\(230px,1fr\)\)\] gap-2"/);
  // List card restored to clean white info card (set tag + name + rarity/short description + bottom badge/buttons).
  assert.match(src, /item\.setNameZh/);
  assert.match(src, /className="line-clamp-2 text-\[10px\] leading-snug text-\[var\(--text-secondary\)\]"/);
  assert.match(src, /className="mt-auto flex items-center justify-between gap-1\.5"/);
  assert.equal(src.includes("cardTileUrl"), false);
  assert.equal(src.includes("card-row-fade"), false);
  assert.equal(src.includes("min-h-\[46px\]"), false);
  // Compact fixed right rail with flexible left pool
  assert.match(src, /flex flex-col gap-4 lg:flex-1 lg:min-h-0 lg:flex-row/);
  assert.match(src, /apple-card flex min-w-0 flex-1 flex-col gap-3 rounded-2xl p-4 lg:min-h-0 lg:overflow-hidden/);
  assert.match(src, /apple-card flex shrink-0 flex-col rounded-2xl p-4 lg:min-h-0 lg:w-\[320px\] xl:w-\[340px\]/);
  assert.match(src, /cardRenderUrl\(info\.cardId\)/);
  // 60-card page size (divides 2/3/4/5/6 columns evenly) + keyboard paging.
  assert.match(src, /export const PAGE_SIZE = 60;/);
  assert.match(src, /pageSize: PAGE_SIZE,/);
  assert.equal(src.includes("pageSize: 24"), false);
  assert.match(src, /e\.key !== "ArrowLeft" && e\.key !== "ArrowRight"/);
  assert.match(src, /e\.altKey \|\| e\.ctrlKey \|\| e\.metaKey \|\| e\.shiftKey/);
  assert.match(src, /tag === "INPUT" \|\|\s*tag === "TEXTAREA" \|\|\s*tag === "SELECT" \|\|\s*target\.isContentEditable/);
  assert.match(src, /window\.addEventListener\("keydown", onKeyDown\)/);
  assert.match(src, /document\.querySelector\(\'\[role="listbox"\]\'\)/);
  assert.match(src, /Math\.max\(1, Math\.min\(totalPages, next\)\)/);
  assert.match(src, /failedCardImages/);
  assert.match(src, /onError=/);
  assert.match(src, /onContextMenu=/);
  assert.match(src, /e\.preventDefault\(\)/);
  assert.match(src, /e\.stopPropagation\(\)/);
  assert.match(src, /\{ value: "HERO", label: "英雄牌" \}/);
  // No edit-existing-deck branches remain.
  assert.equal(src.includes("initialDeckId"), false);
  assert.equal(src.includes("更新原卡组"), false);
  assert.equal(src.includes("对比原卡组"), false);
  assert.equal(src.includes("activeBlocked"), false);
  assert.equal(src.includes("resolveDeckDetail"), false);

  // Entry wizard: choose mode + class before entering the builder (compact one-screen layout).
  assert.match(src, /useState<"setup" \| "build">\("setup"\)/);
  assert.match(src, /if \(step === "setup"\)/);
  assert.match(src, /先选择模式与职业，再开始构筑/);
  assert.match(src, /1\. 选择模式/);
  assert.match(src, /2\. 选择职业/);
  assert.match(src, /标准模式/);
  assert.match(src, /狂野模式/);
  assert.match(src, /CONSTRUCTED_CLASSES\.map\(\(cls\) =>/);
  assert.match(src, /onDoubleClick=\{\(\) => \{\s*setSelectedClass\(cls\);\s*startBuilding\(cls\);\s*\}\}/);
  assert.match(src, />\s*开始构筑\s*<\/button>/);
  assert.match(src, /grid grid-cols-2 gap-2\.5 sm:grid-cols-3 lg:grid-cols-4/);
  // Setup page keeps the initial spacious layout except the removed top color bar and English class-code line.
  assert.match(src, /flex flex-col gap-4 lg:flex-1 lg:min-h-0 lg:overflow-y-auto lg:pr-1/);
  assert.match(src, /apple-card shrink-0 space-y-5 rounded-2xl px-5 py-2\.5/);
  assert.equal(src.includes("absolute inset-x-0 top-0 h-1"), false);
  assert.match(src, /className="mt-1 flex h-9 w-9 items-center justify-center rounded-xl text-xs font-bold text-white shadow-sm"/);
  assert.match(src, /\{meta\.zh\.slice\(0, 1\)\}/);
  assert.match(src, /单击选择 · 双击直接进入/);
  const setupBlock = src.slice(src.indexOf('if (step === "setup")'), src.indexOf('return (\n    <div className="flex flex-col gap-3 lg:flex-1 lg:min-h-0"'));
  // No English class-code span ({cls}) remains under the Chinese class name.
  assert.equal(/\{cls\}\s*<\/span>/.test(setupBlock), false);
  assert.equal(setupBlock.includes("font-mono uppercase tracking-wide"), false);
  assert.match(setupBlock, /\{meta\.zh\}/);
  assert.match(src, /role="alertdialog"/);
  assert.match(src, /confirmPendingClassChange/);
  assert.match(src, /将清空当前已选的/);
  // Reselect button & its dead state are gone; class dropdown confirm remains.
  assert.equal(src.includes("重选职业 / 模式"), false);
  assert.equal(src.includes("pendingSetupReturn"), false);
  assert.equal(src.includes("requestSetupReturn"), false);
  assert.equal(src.includes("confirmPendingClassOrSetup"), false);
  // Unified h-8 back button on setup + build views, and in DeckCompareView.
  assert.equal((src.match(/apple-btn-secondary h-8 inline-flex items-center gap-1\.5 rounded-xl px-3 text-xs font-medium/g) ?? []).length, 2);
  const compareSrc = readFileSync("src/components/DeckCompareView.tsx", "utf8");
  assert.match(compareSrc, /apple-btn-secondary h-8 inline-flex items-center gap-1\.5 rounded-xl px-3 text-xs font-medium/);
  // Remove the remote 校验详情 toggle next to format switch; bottom issue card toggle stays.
  assert.equal(src.includes("校验详情"), false);
  assert.match(src, /待修正项（\{validation\.errors\.length\}）/);
  // Left picker tiles (list + image) no longer trigger CardPreviewPopover on hover.
  const pickerStart = src.indexOf("{/* Card list */}");
  const pickerEnd = src.indexOf("{/* Pagination */}", pickerStart);
  assert.ok(pickerStart > 0 && pickerEnd > pickerStart);
  const pickerBlock = src.slice(pickerStart, pickerEnd);
  assert.equal(pickerBlock.includes("onMouseEnter"), false);
  assert.equal(pickerBlock.includes("onMouseLeave"), false);
  assert.equal(pickerBlock.includes("showHover"), false);
  // Right main rows / ETC rows / Zilliax modules still use the shared hover preview.
  const rightStart = src.indexOf("{/* Right: live deck panel */}");
  const rightBlock = src.slice(rightStart);
  assert.ok((rightBlock.match(/showHover\(/g) ?? []).length >= 3);
  // Builder right-rail format segmented control splits the full width 50/50 symmetrically.
  assert.match(src, /grid w-full grid-cols-2 gap-1 rounded-xl border border-\[var\(--border\)\] bg-\[var\(--bg-subtle\)\] p-0\.5 text-\[11px\]/);
  assert.equal((src.match(/w-full rounded-lg px-2 py-1 text-center font-medium(?! transition)/g) ?? []).length, 2);
  assert.equal(src.includes("w-full rounded-lg px-2 py-1 text-center font-medium transition"), false);
  // 0ms mode switching: page reset happens synchronously in callbacks (no async setPage(1) effect),
  // query results commit inside startTransition, and the 60-card pool is a React.memo child.
  assert.match(src, /import React, \{ startTransition, useCallback/);
  assert.equal(src.includes("useEffect(() => {\n    setPage(1);"), false);
  assert.equal(src.includes("}, [debouncedSearch, costFilter, rarityFilter, typeFilter, classScope, runeFilter, heroClass, format]);"), false);
  assert.match(src, /const timer = window\.setTimeout\(\(\) => \{\s*setDebouncedSearch\(search\);\s*setPage\(1\);\s*\}, 300\)/);
  assert.match(src, /const handleFormatChange = \(next: number\) => \{\s*if \(next === format\) return;\s*setPage\(1\);\s*setFormat\(next\);/);
  assert.match(src, /const applyHeroClassChange = \(next: string\) => \{\s*setHovered\(null\);\s*setPage\(1\);\s*setHeroClass\(next\);/);
  assert.match(src, /onChange=\{\(value\) => \{\s*setCostFilter\(value\);\s*setPage\(1\);\s*\}\}/);
  assert.match(src, /startTransition\(\(\) => \{\s*setPageData\(res\);\s*setQueryLoading\(false\);\s*\}\)/);
  assert.match(src, /const PickerCardPool = React\.memo\(function PickerCardPool\(/);
  assert.match(src, /<PickerCardPool\s+layout=\{pickerLayout\}/);
  assert.match(src, /const handleTileActivate = useCallback\(/);
  assert.match(src, /const handleTileRemove = useCallback\(/);
  assert.match(src, /const handleCardImageError = useCallback\(/);
  // Ghost hover guard: explicit clears on every removal path + state fallback effect.
  const ghostStart = src.indexOf("// Ghost-popover guard:");
  assert.ok(ghostStart > 0);
  const ghostBlock = src.slice(ghostStart, src.indexOf("const rememberCard", ghostStart));
  assert.match(ghostBlock, /if \(!hovered\) return;/);
  assert.match(ghostBlock, /if \(step !== "build"\) \{\s*setHovered\(null\);/);
  assert.match(ghostBlock, /const hoveredStillExists = cards\.some\(/);
  assert.match(ghostBlock, /const zilliaxPickerStillOpen =/);
  assert.match(ghostBlock, /zilliaxOwnerDbfId != null/);
  assert.match(ghostBlock, /zilliaxModuleList\.some\(/);
  assert.match(ghostBlock, /if \(!hoveredStillExists && !zilliaxPickerStillOpen\) \{\s*setHovered\(null\);/);
  assert.match(ghostBlock, /\}, \[cards, step, zilliaxOwnerDbfId, zilliaxModuleList, hovered\]\);/);
  // Explicit clears in removal handlers/paths.
  const etcRemoveBlock = src.slice(src.indexOf("const handleEtcRemove ="), src.indexOf("const handleToggleModule ="));
  assert.match(etcRemoveBlock, /setHovered\(null\);/);
  const toggleBlock = src.slice(src.indexOf("const handleToggleModule ="), src.indexOf("const handleRemoveIllegal ="));
  assert.match(toggleBlock, /setHovered\(null\);/);
  const illegalBlock = src.slice(src.indexOf("const handleRemoveIllegal ="), src.indexOf("const handleFormatChange ="));
  assert.match(illegalBlock, /setHovered\(null\);/);
  const classBlock = src.slice(src.indexOf("const applyHeroClassChange ="), src.indexOf("const handleHeroClassChange ="));
  assert.match(classBlock, /setHovered\(null\);/);
  const mainRowsBlock = src.slice(src.indexOf("{/* Main list */}"), src.indexOf("{/* ETC band sideboard */}"));
  assert.equal((mainRowsBlock.match(/setHovered\(null\)/g) ?? []).length >= 2, true);
  assert.match(src, /cardId: module\.cardId \|\| `DBF_\$\{module\.dbfId\}`/);
  // Keyboard paging is skipped while the confirm alertdialog or AppleSelect listbox is open.
  assert.match(src, /if \(pendingClassChange \|\| document\.querySelector\('\[role="alertdialog"\]'\)\) return;/);
  // Builder metadata refetches when the card DB finishes syncing.
  assert.match(src, /api\s*\n?\s*\.getDeckBuilderMeta\(\)[\s\S]{0,400}\}, \[dbTick\]\);/);
  // Fabled (奇闻) package linkage is wired into the builder UI.
  assert.match(src, /builderMeta\.fabledPackages/);
  assert.match(src, /addFabledPackageCards/);
  assert.match(src, /fabledCompanionOwnerMap/);
  assert.match(src, /fabledMainMap/);
  assert.match(src, /getMainAddBlockReason\(deckState, info, lookup, fabledPackages\)/);
  assert.match(src, /奇闻主卡/);
  assert.match(src, /奇闻配套牌随奇闻主卡自动加入/);

  const library = readFileSync("src/components/DeckLibrary.tsx", "utf8");
  assert.equal(library.includes("编辑 / 微调"), false);
  assert.equal(library.includes("Wrench"), false);
  assert.equal(library.includes("builderDeckId"), false);
});

test("MetaBrowser expanded card table uses debounced shared hover preview", () => {
  const src = readFileSync("src/components/MetaBrowser.tsx", "utf8");
  assert.match(src, /scheduleCardHover/);
  assert.match(src, /hoverTimerRef/);
  assert.match(src, /\}, 90\);/);
  assert.match(src, /hideCardHover/);
  assert.match(src, /window\.addEventListener\("scroll", onScrollOrResize, \{ capture: true, passive: true \}\)/);
  assert.match(src, /<CardPreviewPopover hovered=\{hoveredCard\} onDismiss=\{hideCardHover\} \/>/);
  // Main and sideboard cards both attach hover handlers.
  assert.equal((src.match(/onMouseEnter=\{\(e\) =>\s*scheduleCardHover\(/g) ?? []).length >= 2, true);
  // Expanded card rows must not keep native title tooltips that overlap the custom popover.
  assert.equal(src.includes("title={card.text"), false);
  assert.equal(src.includes("title={sc.text"), false);
});
