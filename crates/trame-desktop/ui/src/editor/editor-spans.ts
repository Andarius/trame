// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { tokenizeCode, type CodeToken } from "../md/code-tokens.ts";
import { linkHref } from "../md/inline-tokens.ts";
import { parseMarkdown } from "../md/md-blocks.ts";
import { inlineRuns } from "./editor-markup.ts";
import type { EditorSpan } from "../reconciler/jsx-runtime";

const CODE_COLORS: Partial<Record<CodeToken["kind"], string>> = {
  keyword: "#b06445", string: "#528067", number: "#b58038", comment: "#84858b",
};
const CHIP_COLORS: Record<string, [string, string]> = {
  green: ["#458369", "#45836922"], yellow: ["#9b752b", "#9b752b22"],
  red: ["#b95557", "#b9555722"], copper: ["#aa6547", "#aa654722"], gray: ["#787980", "#78798022"],
};
const MARK_LABELS: Record<string, string> = { created_at: "added", completed_at: "done", updated_at: "edited" };

function inlineSpans(text: string, offset: number): EditorSpan[] {
  const result: EditorSpan[] = [];
  for (const match of inlineRuns(text)) {
    const [raw, ticks, code, marker, styled, label, href, pill] = match;
    const start = offset + match.index;
    const end = start + raw.length;
    if (ticks && code) {
      result.push({ start, end, mono: true, backgroundColor: "#78798022" });
    } else if (marker && styled) {
      result.push({ start, end, bold: marker === "**" || marker === "***", italic: marker === "*" || marker === "***", strike: marker === "~~" });
      result.push(...inlineSpans(styled, start + marker.length));
    } else if (label && href && linkHref(href)) {
      result.push({ start, end, underline: true, color: "#b06445" });
      result.push(...inlineSpans(label, start + 1));
    } else if (pill) {
      const meta = /^trame:([a-z_][a-z0-9_]*)=([^{}]*)$/.exec(pill);
      const color = /^([a-z]+):(.*)$/.exec(pill);
      const palette = color && Object.hasOwn(CHIP_COLORS, color[1]) ? CHIP_COLORS[color[1]] : undefined;
      const tone = meta?.[1] === "completed_at" ? CHIP_COLORS.green : palette ?? CHIP_COLORS.gray;
      const chip = meta ? `${MARK_LABELS[meta[1]] ?? meta[1]}${meta[2] ? ` ${meta[2]}` : ""}` : palette ? color?.[2] : pill;
      result.push({ start, end, color: tone[0], backgroundColor: tone[1], chip: chip || undefined });
    }
  }
  return result;
}

export function codeSpans(text: string, language: string, start = 0): EditorSpan[] {
  const result: EditorSpan[] = [];
  for (const token of tokenizeCode(text, language)) {
    const end = start + token.text.length;
    result.push({ start, end, mono: true, color: CODE_COLORS[token.kind] });
    start = end;
  }
  return result;
}

export function markdownSpans(source: string): EditorSpan[] {
  if (!/^\s*`{3}/m.test(source)) return inlineSpans(source, 0);
  const lines = source.split(/(\r\n?|\n)/);
  const starts = [0];
  for (let i = 0; i < lines.length; i += 2) {
    starts.push(starts.at(-1)! + lines[i].length + (lines[i + 1]?.length ?? 0));
  }
  const fences = parseMarkdown(source).filter(block => block.kind === "fence");
  let at = 0;
  const spans: EditorSpan[] = [];
  for (const fence of fences) {
    const start = starts[fence.line];
    const codeStart = starts[fence.line + 1];
    const codeEnd = starts[fence.closed ? fence.endLine - 1 : fence.endLine];
    const end = starts[fence.endLine];
    spans.push(...inlineSpans(source.slice(at, start), at));
    spans.push({ start, end: codeStart, mono: true, color: "#84858b" });
    spans.push(...codeSpans(source.slice(codeStart, codeEnd), fence.language, codeStart));
    if (codeEnd < end) spans.push({ start: codeEnd, end, mono: true, color: "#84858b" });
    at = end;
  }
  spans.push(...inlineSpans(source.slice(at), at));
  return spans;
}
