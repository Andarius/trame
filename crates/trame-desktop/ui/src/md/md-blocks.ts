// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/md/md.tsx and MdTable.tsx (licenses/trame-MIT.txt).
import { answerDecision, cleanAnswer, parseDecision } from "./decision.ts";

export type DecisionSelection = number | string | (number | string)[];

type SourceLine = { line: number; text: string };
type ListItem = SourceLine & { indent: number; ordinal?: string; done?: boolean };

export type Table = {
  header: string[];
  columns: { align: "left" | "center" | "right"; width: number | null }[];
  rows: string[][];
  rowAnchors: string[];
};

export type MarkdownBlock = { line: number } & (
  | { kind: "paragraph"; text: string[] }
  | { kind: "heading"; level: number; text: string }
  | { kind: "rule" }
  | { kind: "quote"; blocks: MarkdownBlock[] }
  | { kind: "list"; items: ListItem[] }
  | { kind: "table"; table: Table }
  | { kind: "fence"; language: string; source: string; delimiter: string; endLine: number; closed: boolean }
);

const FENCE = /^\s*(`{3,}(?!`)|~{3,}(?!~))\s*([\w+#-]*)/;
const CLOSE_FENCE = /^\s*(`{3,}|~{3,})\s*$/;
const HEADING = /^(#{1,6})[ \t]+(.*)$/;
const RULE = /^\s*([-*_])\1{2,}\s*$/;
const QUOTE = /^\s*>[ \t]?/;
const LIST = /^([ \t]*)([-*+]|\d{1,9}[.)])(?:[ \t]+(.*)|$)/;
const TODO = /^(\[)([ xX])(\][ \t]+|\]$)/;
// four columns in, a line is code, unless it belongs to a list item
const INDENTED = /^(?: {4}| {0,3}\t)/;
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const isBlockStart = (line: string) =>
  FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || LIST.test(line);

function parseTableRow(line: string): string[] {
  const trimmed = line.trim();
  const cells: string[] = [];
  let cell = "";
  for (let i = trimmed.startsWith("|") ? 1 : 0; i < trimmed.length; i++) {
    const char = trimmed[i];
    if (char === "\\" && (trimmed[i + 1] === "|" || trimmed[i + 1] === "\\")) {
      cell += trimmed[++i];
    } else if (char === "|") {
      cells.push(cell.trim());
      cell = "";
      if (i === trimmed.length - 1) return cells;
    } else {
      cell += char;
    }
  }
  return [...cells, cell.trim()];
}

function tableStart(lines: SourceLine[], index: number): boolean {
  const [header, separator] = [lines[index].text, lines[index + 1]?.text ?? ""];
  return header.includes("|") && TABLE_SEP.test(separator) && parseTableRow(header).length === parseTableRow(separator).length;
}

export function tableRowAnchor(text: string): string {
  return text.replaceAll("|", " ").trim().slice(0, 80).replace(/[\uD800-\uDBFF]$/, "");
}

function parseTable(lines: SourceLine[], start: number): [Table, number] {
  const header = parseTableRow(lines[start].text);
  const separators = parseTableRow(lines[start + 1].text);
  const columns: Table["columns"] = header.map((_, index) => {
    const cell = separators[index] ?? "";
    const dashes = cell.replace(/:/g, "").length;
    return {
      align: cell.endsWith(":") ? (cell.startsWith(":") ? "center" : "right") : "left",
      width: dashes > 3 ? dashes * 8 : null,
    };
  });
  const rows: Table["rows"] = [];
  const rowAnchors: string[] = [];
  let index = start + 2;
  while (index < lines.length && lines[index].text.includes("|") && !isBlockStart(lines[index].text)) {
    const row = lines[index++].text;
    const cells = parseTableRow(row);
    rows.push(header.map((_, column) => cells[column] ?? ""));
    rowAnchors.push(tableRowAnchor(row));
  }
  return [{ header, columns, rows, rowAnchors }, index];
}

function parseBlocks(lines: SourceLine[]): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  let index = 0;
  let inList = false;
  const isTable = (at: number) => tableStart(lines, at) && (inList || !INDENTED.test(lines[at].text));
  while (index < lines.length) {
    const { line, text } = lines[index];
    if (!text.trim()) {
      index++;
      continue;
    }
    inList = LIST.test(text) || (inList && /^\s/.test(text));
    const fence = text.match(FENCE);
    if (fence) {
      const body: string[] = [];
      let closed = false;
      index++;
      while (index < lines.length) {
        const next = lines[index++].text;
        if (next.match(CLOSE_FENCE)?.[1].startsWith(fence[1])) {
          closed = true;
          break;
        }
        body.push(next);
      }
      blocks.push({ kind: "fence", line, language: fence[2].toLowerCase(), source: body.join("\n"), delimiter: fence[1], endLine: lines[index - 1].line + 1, closed });
      continue;
    }
    const heading = text.match(HEADING);
    if (heading) {
      blocks.push({ kind: "heading", line, level: heading[1].length, text: heading[2].replace(/[ \t]+#+[ \t]*$/, "").trim() });
      index++;
      continue;
    }
    if (RULE.test(text)) {
      blocks.push({ kind: "rule", line });
      index++;
      continue;
    }
    if (QUOTE.test(text)) {
      const quoted: SourceLine[] = [];
      do {
        const entry = lines[index++];
        quoted.push({ line: entry.line, text: entry.text.replace(QUOTE, "") });
      } while (index < lines.length && QUOTE.test(lines[index].text));
      blocks.push({ kind: "quote", line, blocks: parseBlocks(quoted) });
      continue;
    }
    if (LIST.test(text)) {
      const items: ListItem[] = [];
      while (index < lines.length && !RULE.test(lines[index].text)) {
        const entry = lines[index];
        const match = entry.text.match(LIST);
        if (!match) break;
        const [, space, marker, raw = ""] = match;
        const todo = raw.match(TODO);
        items.push({
          line: entry.line,
          indent: Math.min(4, Math.floor(space.replace(/\t/g, "  ").length / 2)),
          ordinal: /^\d/.test(marker) ? marker : undefined,
          done: todo ? todo[2] !== " " : undefined,
          text: raw.slice(todo?.[0].length ?? 0),
        });
        index++;
      }
      blocks.push({ kind: "list", line, items });
      continue;
    }
    if (isTable(index)) {
      const [table, end] = parseTable(lines, index);
      blocks.push({ kind: "table", line, table });
      index = end;
      continue;
    }
    const paragraph = [text];
    index++;
    while (index < lines.length && lines[index].text.trim() && !isBlockStart(lines[index].text) && !isTable(index)) {
      paragraph.push(lines[index++].text);
    }
    blocks.push({ kind: "paragraph", line, text: paragraph });
  }
  return blocks;
}

export function parseMarkdown(text: string): MarkdownBlock[] {
  return parseBlocks(text.split(/\r\n?|\n/).map((text, line) => ({ line, text })));
}

const hasTable = (block: MarkdownBlock): boolean => block.kind === "table" || (block.kind === "quote" && block.blocks.some(hasTable));

/** `text` cut into its tables, or quotes that hold one, and the prose around them, without the blank lines next to a table. */
export function splitTables(text: string): { table: boolean; text: string }[] {
  const lines = text.split(/\r\n?|\n/);
  const parts: { table: boolean; text: string }[] = [];
  const prose = (from: number, to: number) => {
    const [start, end] = [from, to];
    while (start && from < to && !lines[from].trim()) from++;
    while (end < lines.length && from < to && !lines[to - 1].trim()) to--;
    if (from < to) parts.push({ table: false, text: lines.slice(from, to).join("\n") });
  };
  let at = 0;
  for (const block of parseMarkdown(text)) {
    if (!hasTable(block)) continue;
    prose(at, block.line);
    at = block.line;
    if (block.kind === "table") at += 2 + block.table.rows.length;
    else while (at < lines.length && QUOTE.test(lines[at])) at++;
    parts.push({ table: true, text: lines.slice(block.line, at).join("\n") });
  }
  prose(at, lines.length);
  return parts;
}

export function toggleMarkdownTodo(text: string, line: number): string {
  const lines = text.split(/(\r\n?|\n)/);
  const current = lines[line * 2];
  if (current === undefined || !hasTodo(parseMarkdown(text), line)) return text;
  const { content } = quotePrefix(current);
  const raw = content.match(LIST)?.[3] ?? "";
  const status = raw.match(TODO)?.[2];
  if (status === undefined) return text;
  const offset = current.length - raw.length + 1;
  lines[line * 2] = current.slice(0, offset) + (status === " " ? "x" : " ") + current.slice(offset + 1);
  return lines.join("");
}

function findDecision(blocks: MarkdownBlock[], line: number): Extract<MarkdownBlock, { kind: "fence" }> | undefined {
  for (const block of blocks) {
    if (block.line > line) break;
    if (block.kind === "fence" && block.line === line && block.language === "decision") return block;
    if (block.kind === "quote") {
      const nested = findDecision(block.blocks, line);
      if (nested) return nested;
    }
  }
}

function quotePrefix(text: string) {
  let content = text;
  while (QUOTE.test(content)) {
    content = content.replace(QUOTE, "");
  }
  return { prefix: text.slice(0, text.length - content.length), content };
}

export function chooseMarkdownDecision(text: string, line: number, selection: DecisionSelection, by: string): string {
  const fence = findDecision(parseMarkdown(text), line);
  if (!fence) return text;
  const decision = parseDecision(fence.source);
  if (!decision.question || decision.answers.length || Array.isArray(selection) && !decision.multi) return text;
  const values = Array.isArray(selection) ? selection : [selection];
  const labels = values.map(value => cleanAnswer(typeof value === "number" ? decision.options[value]?.label ?? "" : value));
  if (!labels.length || labels.some(label => !label)) return text;

  const source = text.split(/(\r\n?|\n)/);
  const opener = source[2 * line];
  const separator = source[2 * line + 1] ?? "\n";
  const start = source.slice(0, 2 * line + 1).join("");
  const openerQuote = quotePrefix(opener);
  const indent = openerQuote.content.match(/^[ \t]*/)?.[0] ?? "";
  const body = fence.source.split("\n");
  const updated = answerDecision(fence.source, [...new Set(labels)], cleanAnswer(by) || "me").split("\n");
  const last = updated.pop()!;
  let offset = 0;
  const keep = updated.map(content => {
    const index = body.indexOf(content, offset);
    offset = index + 1;
    const original = 2 * (line + 1 + index);
    return source[original] + (source[original + 1] ?? separator);
  });
  const result = start + separator + keep.join("") + openerQuote.prefix + last + separator;

  if (fence.closed) return result + source.slice(2 * (fence.endLine - 1)).join("");
  const tail = fence.endLine * 2 - 1 === source.length && source.at(-1) === ""
    ? source.at(-2) ?? ""
    : source.slice(2 * fence.endLine - 1).join("");
  return result + openerQuote.prefix + indent + fence.delimiter + tail;
}

function hasTodo(blocks: MarkdownBlock[], line: number): boolean {
  for (const block of blocks) {
    if (block.line > line) return false;
    if (block.kind === "list" && block.items.some(item => item.line === line && item.done !== undefined)) return true;
    if (block.kind === "quote" && hasTodo(block.blocks, line)) return true;
  }
  return false;
}

export type MarkdownSection = MarkdownBlock
  | { kind: "fold"; line: number; title: string; blocks: MarkdownBlock[] }
  | { kind: "tabs"; line: number; tabs: { line: number; title: string; blocks: MarkdownBlock[] }[] };

export function groupSections(blocks: MarkdownBlock[]): MarkdownSection[] {
  const sections: MarkdownSection[] = [];
  let content: MarkdownBlock[] | null = null;
  for (const block of blocks) {
    const marker = block.kind === "heading" ? block.text.match(/\{\{(tab|fold)\}\}/i) : null;
    if (block.kind === "heading" && marker) {
      const title = block.text.replace(/[ \t]*\{\{(?:tab|fold)\}\}[ \t]*/i, " ")
        .replace(/[ \t]*\{\{trame:[a-z_][a-z0-9_]*=[^{}\n]*\}\}/g, "").trim();
      content = [];
      const section = { line: block.line, title, blocks: content };
      if (marker[1].toLowerCase() === "fold") {
        sections.push({ kind: "fold", ...section });
      } else {
        const last = sections.at(-1);
        if (last?.kind === "tabs") last.tabs.push(section);
        else sections.push({ kind: "tabs", line: block.line, tabs: [section] });
      }
    } else if (content) content.push(block);
    else sections.push(block);
  }
  return sections;
}
