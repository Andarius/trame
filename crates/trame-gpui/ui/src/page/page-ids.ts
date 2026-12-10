// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/page/page-ids.ts (licenses/trame-MIT.txt).
import type { Block } from "../api";
import { isText } from "./page-blocks.ts";

export const blockId = (block: Block) => "id" in block ? block.id : undefined;

// JSONB can return the same block with a different key order after a save.
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key =>
    Object.prototype.hasOwnProperty.call(b, key) && sameValue(Reflect.get(a, key), Reflect.get(b, key)));
}

export function sameContent(before: Block[], after: Block[]): boolean {
  return before === after || (before.length === after.length && before.every((b, i) => sameValue(b, after[i])));
}

export function currentBlockIndex(before: Block[], after: Block[], index: number): number {
  const expected = before[index];
  if (!expected) return -1;
  const id = blockId(expected);
  if (!id) {
    return sameContent(before, after) ? index : -1;
  }
  const at = after.findIndex((b) => blockId(b) === id);
  return sameValue(expected, after[at]) ? at : -1;
}

// Text blocks use durable ids for comments and React keys.
export function ensureIds(blocks: Block[]): Block[] {
  const used = new Set(blocks.map(blockId));
  return blocks.map((block) => {
    if (!isText(block) || block.id) return block;
    let id: string;
    do {
      id = Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, "0");
    } while (used.has(id));
    used.add(id);
    return { ...block, id };
  });
}
