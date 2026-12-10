// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { parseMarkdown, type MarkdownBlock } from "../md/md-blocks.ts";

type ColumnWidth = { column: number; pixels: number | null };
export type TableChange =
  | { kind: "cell"; row: number; column: number; value: string }
  | { kind: "add-row" }
  | { kind: "delete-rows"; rows: number[] }
  | { kind: "reorder-rows"; order: number[] }
  | { kind: "widths"; widths: ColumnWidth[] };

function tableAt(blocks: MarkdownBlock[], line: number): Extract<MarkdownBlock, { kind: "table" }> | undefined {
  for (const block of blocks) {
    if (block.line > line) break;
    if (block.kind === "table" && block.line === line) return block;
    if (block.kind === "quote") {
      const child = tableAt(block.blocks, line);
      if (child) return child;
    }
  }
}

function escapeCell(value: string) {
  return value.trim().replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r\n?|\n/g, " ");
}

const prefixOf = (line: string) => line.match(/^(?:[ \t]*>[ \t]?)*[ \t]*/)?.[0] ?? "";
const pipeLine = (prefix: string, values: string[]) => `${prefix}| ${values.join(" | ")} |`;

function rewriteCell(line: string, column: number, value: string) {
  const prefix = prefixOf(line);
  const limit = line.trimEnd().length;
  let start = prefix.length + (line[prefix.length] === "|" ? 1 : 0);
  let at = 0;
  for (let end = start; end <= limit; end++) {
    const char = line[end];
    if (char === "\\" && (line[end + 1] === "|" || line[end + 1] === "\\")) {
      end++;
      continue;
    }
    if (char !== "|" && end !== limit) continue;
    if (at === column) {
      if (start === limit && line[limit - 1] === "|") return;
      const cell = line.slice(start, end);
      const left = /^\s*/.exec(cell)?.[0] ?? "";
      const right = /\s*$/.exec(cell)?.[0] ?? "";
      return line.slice(0, start) + left + value + (cell.trim() ? right : " ") + line.slice(end);
    }
    at++;
    start = end + 1;
  }
}

export function editTableCell(source: string, tableLine: number, row: number, column: number, value: string) {
  const block = tableAt(parseMarkdown(source), tableLine);
  if (!block || !Number.isInteger(column) || column < 0 || column >= block.table.header.length ||
      !Number.isInteger(row) || row < -1 || row >= block.table.rows.length) return source;
  const cells = row === -1 ? block.table.header : block.table.rows[row];
  if (cells[column] === value.trim()) return source;
  const lines = source.split(/(\r\n?|\n)/);
  const index = 2 * (tableLine + (row === -1 ? 0 : 2 + row));
  const line = lines[index];
  lines[index] = rewriteCell(line, column, escapeCell(value)) ?? pipeLine(prefixOf(line),
    cells.map((cell, i) => escapeCell(i === column ? value : cell)));
  return lines.join("");
}

export function offsetTableRows(count: number, selected: ReadonlySet<number>, direction: -1 | 1) {
  const order = Array.from({ length: count }, (_, index) => index);
  for (let index = direction < 0 ? 0 : count - 1; index >= 0 && index < count; index -= direction) {
    const next = index + direction;
    if (next < 0 || next >= count || !selected.has(order[index]) || selected.has(order[next])) continue;
    [order[index], order[next]] = [order[next], order[index]];
  }
  return order;
}

function separator(align: "left" | "right" | "center", pixels: number | null, explicitLeft = false) {
  const dashCount = pixels === null ? 3 : Math.min(160, Math.max(4, Math.round(pixels / 8)));
  return `${align === "center" || explicitLeft ? ":" : ""}${"-".repeat(dashCount)}${align !== "left" ? ":" : ""}`;
}

export function applyTableChange(source: string, line: number, change: TableChange): string {
  if (change.kind === "cell") return editTableCell(source, line, change.row, change.column, change.value);
  const block = tableAt(parseMarkdown(source), line);
  if (!block) return source;
  const { header, rows, columns } = block.table;
  const lines = source.split(/(\r\n?|\n)/);
  const start = 2 * (line + 2);
  const valid = (row: number) => Number.isInteger(row) && row >= 0 && row < rows.length;
  switch (change.kind) {
    case "add-row": {
      const index = start + rows.length * 2;
      const row = pipeLine(prefixOf(lines[index - 2]), header.map(() => ""));
      const eol = lines[index - 1] ?? lines[index - 3] ?? "\n";
      if (index >= lines.length) return source + eol + row;
      lines.splice(index, 0, row, eol);
      break;
    }
    case "delete-rows": {
      const removing = [...new Set(change.rows)].filter(valid).sort((a, b) => b - a);
      for (const row of removing) {
        const index = start + row * 2;
        lines.splice(index === lines.length - 1 ? index - 1 : index, 2);
      }
      break;
    }
    case "reorder-rows": {
      const { order } = change;
      if (order.length !== rows.length || new Set(order).size !== rows.length || !order.every(valid)) return source;
      const originals = order.map(row => lines[start + row * 2]);
      originals.forEach((text, row) => { lines[start + row * 2] = text; });
      break;
    }
    case "widths": {
      const index = start - 2;
      const original = lines[index];
      const raw = original.slice(prefixOf(original).length).trim().replace(/^\||\|$/g, "").split("|").map(cell => cell.trim());
      let updated = original;
      for (const { column, pixels } of change.widths) {
        const current = columns[column];
        if (!current || (pixels !== null && !Number.isFinite(pixels))) continue;
        const mark = separator(current.align, pixels, raw[column]?.startsWith(":") && current.align === "left");
        if (mark === raw[column] || (pixels === null && current.width === null)) continue;
        raw[column] = mark;
        updated = rewriteCell(updated, column, mark) ?? pipeLine(prefixOf(original),
          columns.map((value, i) => raw[i] ?? separator(value.align, value.width)));
      }
      lines[index] = updated;
      break;
    }
  }
  return lines.join("");
}
