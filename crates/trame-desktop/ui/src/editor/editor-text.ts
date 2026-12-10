// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/editor/editor-text.ts and BlockEditor.tsx.
import type { Block } from "../api";
import { splitMarkup } from "./editor-markup.ts";
import { indentLevel, isText, type TextBlock } from "../page/page-blocks.ts";
import { blockId, ensureIds } from "../page/page-ids.ts";
import { readMarks, setMark, stripMarks, todayMark, touchTodo } from "../page/todo-marks.ts";

export const INLINE = {
  bold: { label: "B", name: "Bold", delimiter: "**" },
  italic: { label: "I", name: "Italic", delimiter: "*" },
  strike: { label: "S", name: "Strikethrough", delimiter: "~~" },
  code: { label: "</>", name: "Inline code", delimiter: "`" },
} as const;
export type InlineKind = keyof typeof INLINE;
export type Range = { start: number; end: number };
export type Cursor = Range & { index: number };
export type Edit = { blocks: Block[]; cursor?: Cursor };

export const SLASH = [
  { key: "text", label: "Text", hint: "Plain paragraph" },
  { key: "heading", label: "Heading", hint: "Section title" },
  { key: "todo", label: "To-do", hint: "Checkbox item" },
  { key: "ntodo", label: "Numbered to-do", hint: "Ordered checklist" },
  { key: "tab", label: "Tab section", hint: "Heading that becomes a tab" },
  { key: "fold", label: "Folded section", hint: "Collapsible heading" },
  { key: "subpage", label: "Subpage", hint: "Nest a page here" },
  { key: "database", label: "Database", hint: "Table on this page" },
  { key: "folder", label: "Folder", hint: "Live files from a directory" },
  { key: "embed", label: "Embed", hint: "Live HTTPS page" },
  { key: "html", label: "HTML", hint: "Interactive document" },
  { key: "table", label: "Table", hint: "Markdown rows and columns" },
  { key: "code", label: "Code block", hint: "Highlighted source" },
  { key: "decision", label: "Decision", hint: "Question and answers" },
] as const;
export type SlashKind = typeof SLASH[number]["key"];
export const PILLS = ["green", "yellow", "red", "copper", "gray"] as const;
export const SECTION = /\{\{(tab|fold)\}\}/i;

function trimmedRange(text: string, { start, end }: Range) {
  while (start < end && /\s/.test(text[start])) start++;
  while (end > start && /\s/.test(text[end - 1])) end--;
  return { start, end };
}

export function toggleInline(text: string, range: Range, kind: InlineKind) {
  const { start, end } = trimmedRange(text, range);
  const inner = text.slice(start, end);
  const existingCode = kind === "code" ? /^`+/.exec(inner)?.[0] : undefined;
  const delimiter = existingCode ?? INLINE[kind].delimiter;
  const n = delimiter.length;
  const pairedCode = kind === "code" && existingCode === undefined
    ? /(`+)$/.exec(text.slice(0, start))?.[1] : undefined;
  const outer = pairedCode ?? delimiter;
  if (inner.length >= 2 * n && inner.startsWith(delimiter) && inner.endsWith(delimiter)) {
    const value = inner.slice(n, -n);
    const body = kind === "code" && value.trim() ? value.replace(/^ ([\s\S]*) $/, "$1") : value;
    return { text: text.slice(0, start) + body + text.slice(end), start, end: start + body.length };
  }
  const leading = kind === "code" && text[start - 1] === " " ? 1 : 0;
  const trailing = kind === "code" && text[end] === " " ? 1 : 0;
  const adjacent = kind === "code" ? /(`+)$/.exec(text.slice(0, start - leading))?.[1] ?? outer : outer;
  const before = start - leading - adjacent.length;
  const after = end + trailing + adjacent.length;
  if (before >= 0 && text.slice(before, start - leading) === adjacent &&
    text.slice(end + trailing, after) === adjacent) {
    return { text: text.slice(0, before) + inner + text.slice(after), start: before, end: before + inner.length };
  }
  let ticks = 0;
  if (kind === "code") for (const match of inner.matchAll(/`+/g)) ticks = Math.max(ticks, match[0].length);
  const marker = ticks ? "`".repeat(ticks + 1) : delimiter;
  const padding = ticks && (/^`|`$/.test(inner)) ? " " : "";
  const prefix = text.slice(0, start) + marker + padding;
  return { text: prefix + inner + padding + marker + text.slice(end), start: prefix.length, end: prefix.length + inner.length };
}

export function linkify(text: string, range: Range) {
  const { start, end } = trimmedRange(text, range);
  const selected = text.slice(start, end);
  const url = /^https?:\/\/[^\s()]+$/i.test(selected);
  const label = url ? "" : selected.replace(/[\\\[\]]/g, "\\$&");
  const value = text.slice(0, start) + `[${label}](${url ? selected : ""})` + text.slice(end);
  const caret = url ? start + 1 : start + label.length + 3;
  return { text: value, start: caret, end: caret };
}

export function point(index: number, offset: number): Cursor {
  return { index, start: offset, end: offset };
}

export function replaceBlock(blocks: Block[], index: number, block: Block): Block[] {
  return blocks[index] === block ? blocks : blocks.map((b, i) => i === index ? block : b);
}

function insertBlock(blocks: Block[], index: number, block: TextBlock): Block[] {
  const inserted = ensureIds([...blocks, block]).at(-1)!;
  return [...blocks.slice(0, index), inserted, ...blocks.slice(index)];
}

export function insertParagraph(blocks: Block[], index: number, indent = 0): Edit {
  return { blocks: insertBlock(blocks, index, { type: "text", text: "", ...(indent ? { indent } : {}) }), cursor: point(index, 0) };
}

export function textEdit(block: TextBlock, text: string, day = todayMark()): TextBlock {
  if (text === block.text) return block;
  if (block.type === "todo" && stripMarks(text).trim()) {
    text = touchTodo(setMark(text, "created_at", day), day);
  }
  return { ...block, text };
}

export function splitBlock(blocks: Block[], index: number, range: Range): Edit {
  const block = blocks[index];
  if (!block || !isText(block)) return { blocks };
  const { start, end } = range;
  const indent = indentLevel(block.indent);
  if (block.type === "todo" && !stripMarks(block.text).trim()) {
    const next: TextBlock = indent
      ? { ...block, indent: indent - 1 }
      : { type: "text", text: block.text, id: block.id };
    return { blocks: replaceBlock(blocks, index, next), cursor: point(index, 0) };
  }
  if (start === 0 && end === 0 && block.text) return insertParagraph(blocks, index, indent);

  if (block.type === "text") {
    const continued = continueMarkdown(block.text, { start, end });
    if (continued) {
      return { blocks: replaceBlock(blocks, index, { ...block, text: continued.text }), cursor: point(index, continued.caret) };
    }
  }
  const [before, after] = splitMarkup(block.text, start, end);
  let first = before;
  let second = after;
  if (block.type === "todo") {
    const marks = readMarks(block.text);
    first = stripMarks(before);
    second = stripMarks(after);
    for (const [key, value] of Object.entries(marks)) first = setMark(first, key, value);
  }
  const next = replaceBlock(blocks, index, textEdit(block, first));
  const following: TextBlock = block.type === "todo"
    ? { type: "todo", text: "", ...(block.numbered ? { numbered: true } : {}), ...(indent ? { indent } : {}) }
    : { type: "text", text: "", ...(indent ? { indent } : {}) };
  return { blocks: insertBlock(next, index + 1, textEdit(following, second)), cursor: point(index + 1, 0) };
}

export function mergeBlocks(blocks: Block[], left: number): Edit {
  const first = blocks[left];
  const second = blocks[left + 1];
  if (!first || !second || !isText(first) || !isText(second)) return { blocks };
  if (second.type === "heading" && SECTION.test(second.text)) return { blocks };
  if (!stripMarks(first.text).trim() && first.type === "text" && second.type !== "text") {
    return { blocks: blocks.filter((_, i) => i !== left), cursor: point(left, 0) };
  }
  const before = first.type === "todo" ? stripMarks(first.text) : first.text;
  const after = second.type === "todo" ? stripMarks(second.text) : second.text;
  let text = before + after;
  if (first.type === "todo" || second.type === "todo") {
    for (const [key, value] of Object.entries({ ...readMarks(second.text), ...readMarks(first.text) })) {
      if (key !== "completed_at" || first.done) text = setMark(text, key, value);
    }
  }
  const merged = textEdit(first, text);
  return { blocks: [...blocks.slice(0, left), merged, ...blocks.slice(left + 2)], cursor: point(left, before.length) };
}

export function changeIndent(blocks: Block[], index: number, direction: -1 | 1): Block[] {
  const block = blocks[index];
  if (!block || !isText(block) || block.type === "heading") return blocks;
  const previous = blocks[index - 1];
  const indent = indentLevel(block.indent);
  const max = previous && isText(previous) ? Math.min(4, indentLevel(previous.indent) + 1) : 0;
  const next = direction < 0 ? Math.max(0, indent - 1) : Math.min(max, indent + 1);
  if (next === indent || (direction > 0 && next < indent)) return blocks;
  const end = groupEnd(blocks, index);
  if (direction > 0 && blocks.slice(index, end).some(b => isText(b) && indentLevel(b.indent) === 4)) return blocks;
  return blocks.map((b, i) => i >= index && i < end && isText(b)
    ? { ...b, indent: indentLevel(b.indent) + direction } : b);
}

export function duplicateBlock(blocks: Block[], index: number): Edit {
  const block = blocks[index];
  if (!block || block.type === "subpage") return { blocks };
  const { id: _id, ...copy } = block;
  const at = groupEnd(blocks, index);
  if (isText(copy)) return { blocks: insertBlock(blocks, at, copy), cursor: point(at, copy.text.length) };
  return { blocks: [...blocks.slice(0, at), copy, ...blocks.slice(at)] };
}

function indentOf(block: Block) {
  return isText(block) ? indentLevel(block.indent) : 0;
}

export function groupEnd(blocks: Block[], start: number): number {
  const block = blocks[start];
  if (!block) return start;
  let end = start + 1;
  const heading = block.type === "heading";
  const section = heading && SECTION.test(block.text);
  for (; end < blocks.length; end++) {
    const following = blocks[end];
    if (section) {
      if (following.type === "heading" && SECTION.test(following.text)) break;
    } else if (heading) {
      if (following.type === "heading") break;
    } else if (indentOf(following) <= indentOf(block)) break;
  }
  return end;
}

export function moveBlock(blocks: Block[], from: number, boundary: number): Edit {
  if (from < 0 || from >= blocks.length || boundary < 0 || boundary > blocks.length) return { blocks };
  const end = groupEnd(blocks, from);
  if (boundary >= from && boundary <= end) return { blocks };
  const moved = blocks.slice(from, end);
  const next = [...blocks.slice(0, from), ...blocks.slice(end)];
  const at = boundary > from ? boundary - moved.length : boundary;
  next.splice(at, 0, ...moved);
  return { blocks: next, cursor: point(at, 0) };
}

export function slashBlock(block: TextBlock, kind: Exclude<SlashKind, "subpage" | "database">): Block {
  const id = blockId(block);
  const indent = block.indent ? { indent: block.indent } : {};
  switch (kind) {
    case "folder": return { type: "folder", path: "", view: "list", id };
    case "embed": return { type: "embed", url: "", id };
    case "html": return { type: "html", html: "", id };
    case "tab": case "fold": return { type: "heading", text: `{{${kind}}} `, id };
    case "table": return { type: "text", text: "| Column 1 | Column 2 |\n| --- | --- |\n|  |  |", ...indent, id };
    case "code": return { type: "text", text: "```\n\n```", ...indent, id };
    case "decision": return { type: "text", text: "```decision\nQuestion\nOption 1\nOption 2\n```", ...indent, id };
    case "ntodo": return { type: "todo", text: "", numbered: true, ...indent, id };
    default: return { type: kind, text: "", ...(kind !== "heading" ? indent : {}), id };
  }
}

export function autoBlockText(block: TextBlock, text: string, range: Range): TextBlock {
  if (block.type === "text" && range.start === text.length && range.end === text.length) {
    if (text === "## ") return { type: "heading", id: block.id, text: "" };
    const match = /^(?:(?:([-+*])|(\d{1,9})[.)]) )?\[([ xX]?)\] $/.exec(text);
    if (match) return {
      ...block,
      type: "todo",
      text: "",
      ...(match[2] ? { numbered: true } : {}),
      ...(/[xX]/.test(match[3]) ? { done: true } : {}),
    };
  }
  return { ...block, text };
}

export function continueMarkdown(text: string, { start, end }: Range) {
  const line = text.lastIndexOf("\n", start - 1) + 1;
  if (line > start) return;
  const eol = text.indexOf("\n", line);
  const stop = eol === -1 ? text.length : eol;
  if (end > stop) return;
  const raw = text.slice(line, stop);
  const quoted = /^(?:[ \t]*>[ \t]?)+/.exec(raw)?.[0] ?? "";
  const rest = raw.slice(quoted.length);
  const list = /^([ \t]*)(?:(\d{1,9})([.)])|([-+*]))([ \t]+)(\[[ xX]\][ \t]+)?/.exec(rest);
  const prefix = quoted + (list?.[0] ?? "");
  if (!prefix || start < line + prefix.length) return;
  const body = text.slice(line + prefix.length, start) + text.slice(end, stop);
  if (!body.trim()) {
    const outer = list ? quoted : quoted.replace(/>[ \t]?$/, "");
    return { text: text.slice(0, line) + outer + text.slice(stop), caret: line + outer.length };
  }
  let next = quoted;
  if (list) next += list[1] + (list[2] ? `${Number(list[2]) + 1}${list[3]}` : list[4]) + list[5] + (list[6] ? "[ ] " : "");
  const [left, right] = splitMarkup(text, start, end);
  return { text: left + "\n" + next + right, caret: left.length + 1 + next.length };
}
