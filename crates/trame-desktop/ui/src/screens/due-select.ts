// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import type { Block, DueTodo } from "../api.ts";
import { setMark } from "../page/todo-marks.ts";

export const rowKey = (d: DueTodo) => `${d.page_id}:${d.block_id ?? d.text}`;

/** The rows from `anchor` to `key` among those on screen; null when the anchor is off it, in a folded group. */
export function rangeOf(shown: DueTodo[], anchor: string, key: string): Set<string> | null {
  const keys = shown.map(rowKey);
  const [from, to] = [keys.indexOf(anchor), keys.indexOf(key)].sort((a, b) => a - b);
  return from < 0 ? null : new Set(keys.slice(from, to + 1));
}

/** The selected todos an action applies to: only those on screen. */
export const pickedOf = (shown: DueTodo[], selected: Set<string>) => shown.filter((d) => selected.has(rowKey(d)));

/** Each page's blocks with its picked todos ticked, stamped like a click in the editor. Throws when a todo has no id,
 *  or one that another open todo has: ticking it could tick the other. */
export function tickTodos(picked: DueTodo[], pages: Map<string, { content: Block[] }>, today: string): Map<string, Block[]> {
  const open = (b: Block, id: string | null) => b.type === "todo" && !b.done && !!id && b.id === id;
  const ticked = new Map([...pages].map(([id, page]) => [id, page.content]));
  for (const { page_id, page_title, block_id, text } of picked) {
    const blocks = pages.get(page_id)?.content ?? [];
    if (!block_id || blocks.filter((b) => open(b, block_id)).length > 1) {
      throw new Error(`Nothing was marked done. Tick “${text}” on its page, “${page_title}”: its id there is ${block_id ? "used twice" : "missing"}.`);
    }
    ticked.set(page_id, ticked.get(page_id)!.map((b) =>
      b.type === "todo" && open(b, block_id) ? { ...b, done: true, text: setMark(b.text, "completed_at", today) } : b
    ));
  }
  return ticked;
}
