import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("plugins page peer cards use restrained floating-vs-recessed selection", () => {
  const src = readFileSync("src/components/PluginsPage.tsx", "utf8");
  const start = src.indexOf("{/* Peer plugin selector cards */}");
  const end = src.indexOf("{/* Selected plugin detail panel */}");
  assert.ok(start >= 0 && end > start);
  const cards = src.slice(start, end);
  // Selected: fine accent border + elevated foreground card + small current pill.
  assert.match(
    cards,
    /border-\[var\(--accent\)\]\/75 bg-\[var\(--bg-elevated\)\] shadow-\[var\(--shadow-hover\)\] ring-1 ring-\[var\(--accent-border\)\]/
  );
  assert.match(cards, /rounded-xl border \$\{[\s\S]{0,80}?border-\[var\(--accent-border\)\] bg-\[var\(--accent-soft\)\] text-\[var\(--accent\)\]/);
  assert.match(cards, /rounded-md bg-\[var\(--accent-soft\)\] px-1\.5 py-0\.5 text-\[10px\] font-medium text-\[var\(--accent-text\)\]/);
  assert.equal((cards.match(/>\s*当前\s*</g) ?? []).length, 3);
  // Unselected: clearly recessed with neutral icon container and secondary title.
  assert.match(
    cards,
    /border-\[var\(--border\)\] bg-\[var\(--bg-subtle\)\]\/40 opacity-60 hover:opacity-90 hover:bg-\[var\(--bg-elevated\)\]\/70 hover:border-\[var\(--border-strong\)\] shadow-none/
  );
  assert.match(cards, /border-\[var\(--border\)\] bg-\[var\(--bg-subtle\)\] text-\[var\(--text-tertiary\)\]/);
  assert.match(cards, /text-\[var\(--text-secondary\)\]/);
  // Tags stay uniformly neutral (no blue selected tag variant).
  const tagClasses = cards.match(/className="rounded-full border border-\[var\(--border\)\] bg-\[var\(--bg-subtle\)\] px-2 py-0\.5 text-\[10px\] font-medium text-\[var\(--text-secondary\)\]"/g) ?? [];
  assert.equal(tagClasses.length, 3, "all tag groups must use neutral styling");
  // Heavy decorations removed.
  assert.equal(cards.includes("ring-2"), false);
  assert.equal(cards.includes("当前配置中"), false);
  assert.equal(cards.includes("点击切换配置"), false);
  assert.equal(cards.includes("inset-y-0 left-0"), false);
  assert.equal(cards.includes("bg-[var(--accent)] text-white"), false);
});

test("deck library uses compact top bar, single import modal, two height standards and flex height chain", () => {
  const app = readFileSync("src/App.tsx", "utf8");
  assert.match(app, /tab === "decks" \? "lg:flex lg:flex-col lg:overflow-hidden lg:min-h-0" : ""/);
  assert.match(app, /className="mb-3 shrink-0 rounded-xl/);
  assert.match(app, /className="mb-4 flex shrink-0 items-center/);

  const deck = readFileSync("src/components/DeckLibrary.tsx", "utf8");
  // Flex height chain still lets list/detail scroll independently.
  assert.match(deck, /space-y-4 lg:space-y-0 lg:flex lg:flex-col lg:gap-3 lg:flex-1 lg:min-h-0/);
  assert.match(deck, /flex flex-col gap-4 lg:flex-1 lg:min-h-0 lg:flex-row/);
  assert.match(deck, /flex min-w-0 flex-1 flex-col gap-2 lg:min-h-0/);
  assert.match(deck, /lg:flex-1 lg:min-h-0 lg:overflow-y-auto lg:pr-1/);
  assert.match(deck, /grid grid-cols-\[repeat\(auto-fill,minmax\(250px,1fr\)\)\] gap-2\.5 content-start/);
  assert.match(deck, /apple-card flex shrink-0 flex-col rounded-2xl p-4 lg:h-full lg:min-h-0 lg:w-\[520px\] xl:w-\[560px\] 2xl:w-\[600px\]/);
  assert.equal(deck.includes("lg:sticky"), false);
  assert.match(deck, /lg:flex-1 lg:min-h-0 lg:max-h-none/);
  // Pure automatic tracking with read-only active badge (no manual switch button).
  assert.equal(deck.includes("设为当前"), false);
  assert.equal(deck.includes("handleSetActive"), false);
  assert.equal(deck.includes("setActiveDeck"), false);
  assert.equal(deck.includes("一键导入并启用"), false);
  assert.match(deck, /一键导入/);
  assert.match(deck, /当前追踪/);
  assert.match(deck, /disabled=\{busyDeck \|\| \(inGame && isActive\)\}/);

  // Persistent import card and the old list heading are gone.
  assert.equal(deck.includes("apple-card shrink-0 rounded-2xl p-4"), false);
  assert.equal(deck.includes("已保存卡组 ("), false);
  assert.equal(deck.includes("编辑 / 微调"), false);

  // Unified page header (matches CardBrowser): title + subtitle + bottom border, right-side controls + count badge.
  const toolbarStart = deck.indexOf("{/* Unified page header");
  const toolbarEnd = deck.indexOf("{/* Clipboard auto-detected banner */}", toolbarStart);
  assert.ok(toolbarStart > 0 && toolbarEnd > toolbarStart);
  const toolbar = deck.slice(toolbarStart, toolbarEnd);
  assert.match(toolbar, /flex shrink-0 flex-wrap items-end justify-between gap-3 border-b border-\[var\(--border\)\] pb-3/);
  assert.match(toolbar, /<h1 className="text-lg font-bold tracking-tight text-\[var\(--text-primary\)\]">卡组库<\/h1>/);
  assert.match(toolbar, /管理、导入、对比与构筑你的套牌/);
  // No count badge in the top bar: right side has only the three equal-height h-8 buttons.
  assert.equal(deck.includes("deckCountLabel"), false);
  assert.equal(deck.includes("共 ${decks.length} 套"), false);
  const importIdx = toolbar.indexOf("导入代码");
  const buildIdx = toolbar.indexOf("构筑新套牌");
  const compareIdx = toolbar.indexOf("卡组对比");
  assert.ok(importIdx > 0 && buildIdx > importIdx && compareIdx > buildIdx);
  assert.equal((toolbar.match(/apple-btn-primary/g) ?? []).length, 1);
  assert.match(toolbar, /apple-btn-primary inline-flex h-8 items-center gap-1\.5 rounded-xl px-3 text-xs font-semibold/);
  assert.match(toolbar, /<Plus className="h-3\.5 w-3\.5" \/> 导入代码/);
  assert.equal((toolbar.match(/apple-btn-secondary inline-flex h-8 items-center gap-1\.5 rounded-xl px-3 text-xs font-medium/g) ?? []).length, 2);
  assert.equal(toolbar.includes("rounded-xl border border-[var(--border)] bg-[var(--bg-elevated)] px-3"), false);
  // The header 卡组对比 is the ONLY compare entry and passes the currently selected deck as A.
  assert.match(toolbar, /aDeckId: selectedDeck\?\.id \?\? selectedId \?\? null/);
  assert.equal((deck.match(/卡组对比/g) ?? []).length, 1);

  // Import dialog: centered blurred backdrop, click-outside + Esc close, focus textarea, live preview.
  assert.match(deck, /\{importOpen && \(/);
  assert.match(deck, /fixed inset-0 z-50 flex items-center justify-center bg-black\/45 p-4 backdrop-blur-sm/);
  assert.match(deck, /role="dialog"/);
  assert.match(deck, /aria-modal="true"/);
  assert.match(deck, /ref=\{importInputRef\}/);
  assert.match(deck, /importInputRef\.current\?\.focus\(\)/);
  assert.match(deck, /e\.key === "Escape"/);
  assert.match(deck, /setImportOpen\(false\)/);
  assert.match(deck, /已识别：/);
  // Modal decode/import errors are isolated from the page error banner and never leak after close.
  assert.match(deck, /const \[importError, setImportError\] = useState<string \| null>\(null\)/);
  assert.match(deck, /const previewSeqRef = useRef\(0\)/);
  assert.match(deck, /const seq = \+\+previewSeqRef\.current;/);
  assert.match(deck, /if \(seq !== previewSeqRef\.current\) return;/);
  assert.match(deck, /const closeImportModal = \(\) => \{\s*previewSeqRef\.current \+= 1;\s*setImportOpen\(false\);\s*setRawCode\(""\);\s*setCustomName\(""\);\s*setNameTouched\(false\);\s*setPreview\(null\);\s*setImportError\(null\);/);
  assert.match(deck, /if \(importOpen\) return;\s*previewSeqRef\.current \+= 1;\s*setRawCode\(""\);\s*setCustomName\(""\);\s*setNameTouched\(false\);\s*setPreview\(null\);\s*setImportError\(null\);/);
  // Modal error uses importError only; main banner uses page error only.
  const modalStart = deck.indexOf("{/* Centered import modal");
  const modalBlock = deck.slice(modalStart);
  assert.match(modalBlock, /\{importError && \(/);
  assert.equal(modalBlock.includes("{error && ("), false);
  assert.match(modalBlock, /closeImportModal\(\)/);
  // Decode/import catches inside modal code set importError, not page error.
  const previewBlock = deck.slice(deck.indexOf("const handlePreviewCode"), deck.indexOf("const handleImport"));
  assert.match(previewBlock, /setImportError\(String\(e\)\)/);
  assert.equal(previewBlock.includes("setError("), false);
  // Replacing the pasted code synchronously clears stale preview/importError before awaiting decode.
  assert.match(deck, /const \[nameTouched, setNameTouched\] = useState\(false\)/);
  assert.match(previewBlock, /setRawCode\(text\);[\s\S]{0,220}setPreview\(null\);[\s\S]{0,80}setImportError\(null\);[\s\S]{0,120}await api\.decodeDeckPreview\(text\)/);
  assert.match(previewBlock, /if \(!nameTouched\) \{\s*setCustomName\(p\.suggestedName\);/);
  assert.match(previewBlock, /if \(!nameTouched\) setCustomName\(""\);/);
  assert.equal(previewBlock.includes("!customName.trim()"), false);
  assert.match(deck, /setCustomName\(e\.target\.value\);\s*setNameTouched\(true\);/);

  // Left filter row: h-8 search, h-7 AppleSelect dropdown triggers and 只看收藏; compact p-3 cards.
  assert.match(deck, /apple-input flex h-8 items-center gap-2 rounded-xl px-3 text-xs/);
  assert.equal((deck.match(/className="h-7 rounded-lg px-2\.5 text-\[11px\]"/g) ?? []).length, 2);
  assert.match(deck, /apple-btn-secondary inline-flex h-7 items-center gap-1 rounded-lg px-2\.5 text-\[11px\] font-medium/);
  assert.match(deck, /rounded-2xl border p-3 transition-all/);
  // Empty state shortcuts open the import modal / builder.
  assert.match(deck, /还没有保存的卡组，导入卡组代码或直接构筑新套牌开始吧/);
  assert.match(deck, /onClick=\{\(\) => setImportOpen\(true\)\}[\s\S]{0,220}导入代码/);
  assert.match(deck, /onClick=\{\(\) => setViewMode\("builder"\)\}[\s\S]{0,220}构筑新套牌/);

  // Detail header: row 1 title + optional active badge; row 2 info + code capsule + single copy button (h-7),
  // with NO duplicate compare button.
  const detailStart = deck.indexOf("{/* Right: Mana Curve & Card List */}");
  assert.ok(detailStart > 0);
  const detail = deck.slice(detailStart);
  assert.match(detail, /<div className="flex min-w-0 items-center gap-2">\s*<h3 className="min-w-0 flex-1 truncate text-base font-bold text-\[var\(--text-primary\)\]">/);
  assert.match(detail, /selectedDeck\.id === activeDeckId/);
  assert.match(detail, /inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-emerald-500\/30/);
  assert.equal(detail.includes("对比卡组"), false);
  const row2Start = detail.indexOf('className="flex min-w-0 items-center gap-2 text-xs text-[var(--text-secondary)]"');
  assert.ok(row2Start > 0);
  const row2End = detail.indexOf("{/* Mana Curve */}", row2Start);
  const row2 = detail.slice(row2Start, row2End);
  assert.match(row2, /inline-flex h-7 shrink-0 items-center/);
  assert.match(row2, /title=\{selectedDeck\.deckCode\}/);
  assert.match(row2, /apple-subtle flex h-7 min-w-0 flex-1 items-center rounded-lg px-2\.5 font-mono text-\[11px\]/);
  assert.match(row2, /<span className="truncate">\{selectedDeck\.deckCode\}<\/span>/);
  assert.match(row2, /apple-btn-secondary inline-flex h-7 w-\[84px\] shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-lg px-2\.5 text-\[11px\] font-medium/);
  assert.match(row2, /<Copy className="h-3 w-3" \/>\s+复制代码/);
  assert.equal(row2.includes("max-w-"), false);
  assert.equal(row2.includes("对比卡组"), false);
});
