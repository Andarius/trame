// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/editor/BlockEditor.tsx and page/page-serialize.ts (licenses/trame-MIT.txt).
import type { Block } from "../api";
import { removeMark, setMark, stripMarks, todayMark, touchTodo } from "./todo-marks.ts";

export type TextBlock = Extract<Block, { text: string }>;
export const isText = (b: Block): b is TextBlock => b.type === "text" || b.type === "heading" || b.type === "todo";
export const indentLevel = (indent?: number) => Math.max(0, Math.min(4, Math.floor(indent || 0)));

export type SectionMeta = {
  heads: Map<number, { i: number; title: string }[]>;
  of: Map<number, { kind: "tab" | "fold"; group: number; tab: number }>;
};

// A marked heading owns the following blocks until the next marked heading.
export function sectionMeta(blocks: Block[]): SectionMeta {
  let group: number | null = null;
  let foldAt: number | null = null;
  const heads = new Map<number, { i: number; title: string }[]>();
  const of = new Map<
    number,
    { kind: "tab" | "fold"; group: number; tab: number }
  >();
  blocks.forEach((b, i) => {
    const m = b.type === "heading" &&
      b.text.match(/\{\{(tab|fold)\}\}/i);
    if (m && m[1].toLowerCase() === "tab") {
      foldAt = null;
      if (group === null) {
        group = i;
        heads.set(i, []);
      }
      heads.get(group)!.push({
        i,
        title: stripMarks(b.text)
          .replace(/\s*\{\{tab\}\}\s*/i, " ").trim(),
      });
      of.set(i, { kind: "tab", group, tab: heads.get(group)!.length - 1 });
    } else if (m) {
      group = null;
      foldAt = i;
      of.set(i, { kind: "fold", group: i, tab: 0 });
    } else if (group !== null) {
      of.set(i, { kind: "tab", group, tab: heads.get(group)!.length - 1 });
    } else if (foldAt !== null) {
      of.set(i, { kind: "fold", group: foldAt, tab: 0 });
    }
  });
  return { heads, of };
}

export function todoNumbers(blocks: readonly { type: string; indent?: number; numbered?: boolean }[]): (number | null)[] {
  const counts: number[] = [];
  return blocks.map((b) => {
    const textLike = b.type === "todo" || b.type === "text" || b.type === "heading";
    const lvl = textLike ? indentLevel(b.indent) : 0;
    if (b.type === "todo" && b.numbered) {
      counts.length = lvl + 1;
      counts[lvl] = (counts[lvl] ?? 0) + 1;
      return counts[lvl];
    }
    counts.length = Math.min(counts.length, lvl);
    return null;
  });
}

// Move the checked item and its nested blocks together within their todo run.
export function toggleTodo(blocks: Block[], i: number, day = todayMark()): Block[] {
  const cur = blocks[i];
  if (cur?.type !== "todo") return blocks;
  const done = !cur.done;
  const lvl = cur.indent ?? 0;
  const ind = (x: Block) => (isText(x) ? x.indent ?? 0 : 0);
  const inRun = (x: Block) =>
    (x.type === "todo" && ind(x) === lvl) || (isText(x) && ind(x) > lvl);
  let start = i, end = i;
  while (start > 0 && inRun(blocks[start - 1])) start--;
  // the run must open on a same-level todo, not a dangling deeper block
  while (
    start < i &&
    !(blocks[start].type === "todo" && ind(blocks[start]) === lvl)
  ) start++;
  while (end < blocks.length - 1 && inRun(blocks[end + 1])) end++;
  const groups: Block[][] = [];
  for (const x of blocks.slice(start, end + 1)) {
    if (x.type === "todo" && ind(x) === lvl) groups.push([x]);
    else groups.at(-1)?.push(x);
  }
  const gi = groups.findIndex((g) => g[0] === cur);
  if (gi < 0) return blocks;
  const stamp = (t: string) =>
    done
      ? setMark(t, "completed_at", day)
      // re-opening drops completed_at, so updated_at is what keeps the trace
      : touchTodo(removeMark(t, "completed_at"), day);
  const moved = groups[gi].map((x, j) =>
    j === 0 ? { ...x, done, text: stamp((x as TextBlock).text) } : x
  );
  // an ordered list keeps its order: a numbered item is ticked in place
  if (cur.numbered) return blocks.map((b, j) => i === j ? moved[0] : b);
  const rest = groups.filter((_, j) => j !== gi);
  const firstDone = rest.findIndex((g) => (g[0] as TextBlock).done);
  const at = done || firstDone === -1 ? rest.length : firstDone;
  rest.splice(at, 0, moved as Block[]);
  return [
    ...blocks.slice(0, start),
    ...rest.flat(),
    ...blocks.slice(end + 1),
  ];
}

export function listVariants(blocks: Block[]) {
  let variant: "done" | "open" | undefined;
  return blocks.map((block) => {
    if (block.type === "heading") {
      variant = /^\s*(completed|done|shipped)\b/i.test(block.text) ? "done"
        : /^\s*(open|todo|next|pending|remaining|in progress|blocked)\b/i.test(block.text) ? "open" : undefined;
    }
    return variant;
  });
}
