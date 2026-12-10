// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import test from "node:test";
import assert from "node:assert/strict";
import { sameContent } from "../page/page-ids.ts";
import { readMarks, stripMarks } from "../page/todo-marks.ts";
import { editorShortcut } from "./editor-shortcuts.ts";
import { markdownSpans } from "./editor-spans.ts";
import { PANE_SPAN, spanStyle } from "./span.ts";
import { applyTableChange, editTableCell, offsetTableRows } from "./editor-table.ts";
import {
  autoBlockText, changeIndent, continueMarkdown, linkify, mergeBlocks, moveBlock, splitBlock, textEdit, toggleInline,
} from "./editor-text.ts";

const paragraph = (text, id = "p") => ({ type: "text", text, id });
const range = (start, end = start) => ({ start, end });

for (const [label, input, expected] of [
  ["native H2", "## ", { type: "heading", text: "" }],
  ["H1 keeps its Markdown level", "# ", { type: "text", text: "# " }],
  ["H3 keeps its Markdown level", "### ", { type: "text", text: "### " }],
  ["empty todo", "[] ", { type: "todo", text: "" }],
  ["checked numbered todo", "12. [x] ", { type: "todo", text: "", numbered: true, done: true }],
  ["inline bracket text", "Some [] ", { type: "text", text: "Some [] " }],
]) {
  test(`typing shortcut: ${label}`, () => {
    assert.deepEqual(autoBlockText(paragraph(""), input, range(input.length)), { id: "p", ...expected });
  });
}

for (const [label, original, from, to, first, second] of [
  ["replacement range", "alpha remove beta", 6, 13, "alpha ", "beta"],
  ["bold", "**bright moon**", 9, 9, "**bright** ", "**moon**"],
  ["linked selection", "[hello sunshine](https://example.org)", 7, 10, "[hello](https://example.org) ", "[shine](https://example.org)"],
]) {
  test(`split: ${label}`, () => {
    const { blocks, cursor } = splitBlock([paragraph(original)], 0, range(from, to));
    assert.deepEqual(blocks.map(b => b.text), [first, second]);
    assert.equal(blocks[0].id, "p");
    assert.notEqual(blocks[1].id, "p");
    assert.match(blocks[1].id, /^[0-9a-f]{8}$/);
    assert.deepEqual(cursor, { index: 1, ...range(0) });
  });
}

test("split keeps native todo metadata with its anchor and numbered hierarchy with its continuation", () => {
  const block = { type: "todo", id: "original", text: "left right {{trame:created_at=2025-01-01}} {{trame:due=2026-02-28}}", numbered: true, indent: 2 };
  const { blocks, cursor } = splitBlock([block], 0, range(5));
  assert.equal(blocks[0].id, "original");
  assert.equal(readMarks(blocks[0].text).due, "2026-02-28");
  assert.equal(readMarks(blocks[0].text).created_at, "2025-01-01");
  assert.equal(stripMarks(blocks[1].text), "right");
  assert.equal(readMarks(blocks[1].text).due, undefined);
  assert.equal(blocks[1].numbered, true);
  assert.equal(blocks[1].indent, 2);
  assert.deepEqual(cursor, { index: 1, ...range(0) });
});

test("merge leaves UTF-16 caret offsets and existing mark identity intact", () => {
  const first = { type: "todo", id: "first", text: "💡 {{trame:created_at=2025-01-01}}" };
  const second = { type: "todo", id: "second", text: " café {{trame:due=2026-01-01}}" };
  const { blocks, cursor } = mergeBlocks([first, second], 0);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].id, first.id);
  assert.equal(stripMarks(blocks[0].text), "💡 café");
  assert.equal(readMarks(blocks[0].text).created_at, "2025-01-01");
  assert.equal(readMarks(blocks[0].text).due, "2026-01-01");
  assert.deepEqual(cursor, { index: 0, ...range(2) });
});

for (const [label, text, expected] of [
  ["bullet", "- item", "- item\n- "],
  ["quoted ordered task", "> 12. [x] done", "> 12. [x] done\n> 13. [ ] "],
  ["empty bullet", "- first\n- ", "- first\n"],
  ["empty nested quote", "> > ", "> "],
]) {
  test(`Markdown continuation: ${label}`, () => {
    assert.deepEqual(continueMarkdown(text, range(text.length)), { text: expected, caret: expected.length });
  });
}

test("formatting toggles without consuming surrounding spaces or moving the UTF-16 selection", () => {
  const bold = toggleInline("go 🚀 now", range(2, 6), "bold");
  assert.deepEqual(bold, { text: "go **🚀** now", start: 5, end: 7 });
  assert.deepEqual(toggleInline(bold.text, bold, "bold"), { text: "go 🚀 now", start: 3, end: 5 });
  const code = toggleInline("x `y`", range(0, 5), "code");
  assert.deepEqual(toggleInline(code.text, code, "code"), { text: "x `y`", start: 0, end: 5 });
  assert.deepEqual(linkify("see guide", range(4, 9)), { text: "see [guide]()", start: 12, end: 12 });
});

test("stamping newly authored and revisited todos keeps the original creation date", () => {
  const original = { type: "todo", text: "" };
  const first = textEdit(original, "A", "2026-01-01");
  const second = textEdit(first, first.text.replace("A", "B"), "2026-01-02");
  assert.deepEqual(readMarks(second.text), { created_at: "2026-01-01", updated_at: "2026-01-02" });
});

test("movement and indentation retain descendants and do not move a tab into itself", () => {
  const blocks = [paragraph("before", "before"), { ...paragraph("parent", "parent"), indent: 1 },
    { ...paragraph("child", "child"), indent: 2 }, { type: "heading", text: "{{tab}} First", id: "first" },
    { type: "heading", text: "Nested heading", id: "nested" }, paragraph("detail", "detail"), { type: "heading", text: "{{tab}} Second", id: "second" }];
  const outdented = changeIndent(blocks, 1, -1);
  assert.deepEqual(outdented.slice(1, 3).map(b => b.indent), [0, 1]);
  assert.equal(moveBlock(blocks, 3, 5).blocks, blocks);
  assert.deepEqual(moveBlock(blocks, 3, 7).blocks.map(b => b.id), ["before", "parent", "child", "second", "first", "nested", "detail"]);
});

test("JSONB key order does not invalidate undo history", () => {
  const first = [{ type: "html", html: "<p>Test</p>", data: { a: 1, b: 2 } }];
  assert.equal(sameContent(first, [{ data: { b: 2, a: 1 }, html: "<p>Test</p>", type: "html" }]), true);
  assert.equal(sameContent(first, [{ type: "html", html: "<p>Remote edit</p>", data: { a: 1, b: 2 } }]), false);
});

test("editing a quoted table cell retains its original surrounding source and escapes pipe values", () => {
  const source = "> | A | B |\r\n> | --- | :---: |\r\n> | old | left\\|right |\r\n\r\nBelow";
  assert.equal(editTableCell(source, 0, 0, 0, "new | value"), source.replace("old", "new \\| value"));
  assert.equal(editTableCell(source, 0, 0, 1, "left|right"), source);
  assert.equal(editTableCell(source, 0, -1, 1, "Head"), source.replace("| B |", "| Head |"));
  assert.equal(editTableCell(source, 2, 0, 1, "Invalid"), source);
  assert.match(editTableCell("| A | B |\n| --- | --- |\n| old |  ", 0, 0, 1, "new"), /\| old \| new \|$/);
});

test("table row actions preserve surrounding source, quoted rows, and line endings", () => {
  const head = "> | A | B |\r\n> | --- | ---: |\r\n";
  const rows = ["> | one | 1 |", "> | two | 2 |", "> | three | 3 |", "> | four | 4 |"];
  const tail = "\r\n\r\nNext";
  const source = head + rows.join("\r\n") + tail;
  const move = (selected, direction) => offsetTableRows(rows.length, new Set(selected), direction);
  assert.deepEqual(move([1, 2], -1), [1, 2, 0, 3]);
  assert.deepEqual(move([0, 2], 1), [1, 0, 3, 2]);
  assert.equal(applyTableChange(source, 0, { kind: "reorder-rows", order: move([1, 2], -1) }),
    head + [rows[1], rows[2], rows[0], rows[3]].join("\r\n") + tail);
  assert.equal(applyTableChange(source, 0, { kind: "delete-rows", rows: [3, 1, 3, 9] }),
    head + [rows[0], rows[2]].join("\r\n") + tail);
  assert.equal(applyTableChange(source, 0, { kind: "add-row" }), head + rows.join("\r\n") + "\r\n> |  |  |" + tail);
  assert.equal(applyTableChange(head + rows[0], 0, { kind: "delete-rows", rows: [0] }), head.slice(0, -2));
  assert.equal(applyTableChange(head + rows[0], 0, { kind: "add-row" }), head + rows[0] + "\r\n> |  |  |");
  assert.equal(applyTableChange(source, 0, { kind: "reorder-rows", order: [0, 0, 1, 2] }), source);
});

test("column and table widths round to separator dashes without changing alignment", () => {
  const source = "Intro\r\n> | A | B | C |\n> |  :--- | :---: | ---: |\r\n> | one | two | three |";
  const widths = (text, ...pixels) => applyTableChange(text, 1, { kind: "widths", widths: pixels.map((pixels, column) => ({ column, pixels })) });
  assert.equal(widths(source, 51), source.replace(":--- |", ":------ |"));
  const resized = widths(source, 64, 48, 40);
  assert.equal(resized, source.replace("  :--- | :---: | ---: |", "  :-------- | :------: | -----: |"));
  assert.equal(widths(resized, null, null, null), source);
});

test("native spans use UTF-16 offsets, editable pill placeholders, and code-token coloring", () => {
  const nested = "**go [here](https://example.org) {{green:Ready}}**";
  const nestedSpans = markdownSpans(nested);
  assert.equal(nestedSpans.find(span => span.bold).end, nested.length);
  assert.equal(nestedSpans.find(span => span.underline).start, nested.indexOf("["));
  assert.equal(nestedSpans.find(span => span.chip)?.chip, "Ready");
  const source = "😀 **strong** {{green:}} {{green:OK}}\r\n\r\n```ts\r\nconst ok = true;\r\n```";
  const spans = markdownSpans(source);
  assert.equal(spans.find(span => span.bold).start, 3);
  assert.equal(spans.find(span => source.slice(span.start, span.end) === "{{green:}}").chip, undefined);
  assert.equal(spans.find(span => span.chip).chip, "OK");
  const keyword = spans.find(span => source.slice(span.start, span.end) === "const");
  assert.equal(keyword.mono, true);
  assert.ok(keyword.color);
});

for (const [label, key, state, expected] of [
  ["mac formatting", { key: "b", metaKey: true }, {}, { kind: "format", format: "bold" }],
  ["Linux link", { key: "k", ctrlKey: true }, {}, { kind: "link" }],
  ["mac link", { key: "k", metaKey: true }, {}, { kind: "link" }],
  ["global palette passes through", { key: "p", ctrlKey: true }, {}, undefined],
  ["Linux redo", { key: "y", ctrlKey: true }, {}, { kind: "redo" }],
  ["mac redo", { key: "Z", shiftKey: true, metaKey: true }, {}, { kind: "redo" }],
  ["composition confirmation", { key: "Enter", isComposing: true }, { menu: true }, undefined],
  ["slash selection", { key: "Enter" }, { menu: true }, { kind: "pick" }],
  ["Shift+Enter", { key: "Enter", shiftKey: true }, {}, undefined],
  ["Enter inside syntax source", { key: "Enter" }, { source: true }, undefined],
  ["Enter exits a completed fence", { key: "Enter" }, { source: true, closedFence: true, atEnd: true }, { kind: "split" }],
  ["vertical caret inside block", { key: "ArrowUp" }, { collapsed: true }, undefined],
  ["vertical caret at boundary", { key: "ArrowUp" }, { collapsed: true, firstLine: true }, { kind: "navigate", direction: -1 }],
  ["merge from first position", { key: "Backspace" }, { collapsed: true, atStart: true }, { kind: "mergeBefore" }],
  ["Backspace over selection", { key: "Backspace" }, { atStart: true }, undefined],
]) {
  test(`native key precedence: ${label}`, () => assert.deepEqual(editorShortcut(key, state), expected));
}

test("a spanning row is centred on the text column and never narrower than it", () => {
  assert.equal(spanStyle(null, PANE_SPAN), undefined);
  assert.equal(spanStyle({ container: 1160, column: 756 }, null), undefined);
  // min(1400px, 100cqw - 4rem) in a 1160px pane
  assert.deepEqual(spanStyle({ container: 1160, column: 756 }, PANE_SPAN), { width: 1096, marginLeft: -170 });
  assert.deepEqual(spanStyle({ container: 2000, column: 756 }, 900), { width: 900, marginLeft: -72 });
  // the card's specs are their own container: a wide row stays in the column
  assert.deepEqual(spanStyle({ container: 600, column: 600 }, PANE_SPAN), { width: 600, marginLeft: 0 });
});
