// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import type { HistoryItem } from "../api";

// where a recall stands in the sent prompts, and the draft it replaced
export type Recall = { at: number; draft: string };

// the prompts typed in this conversation, oldest first: not another agent's, nor one cut short
export const sentPrompts = (items: readonly HistoryItem[]): string[] =>
  items.flatMap((x) => x.kind === "user" && !x.from && !x.truncated && x.text.trim() ? [x.text] : []);

// One step back (Up) or forward (Down) from `text`; past the newest prompt the draft returns. Null: nowhere to go.
// A recalled prompt that was edited is a draft of its own.
export function recallStep(
  sent: readonly string[],
  recall: Recall | null,
  back: boolean,
  text: string,
): { recall: Recall | null; text: string } | null {
  const from = recall && sent[recall.at] === text ? recall : null;
  if (!from && !back) return null;
  const at = (from?.at ?? sent.length) + (back ? -1 : 1);
  if (at < 0) return null;
  const draft = from?.draft ?? text;
  return at < sent.length ? { recall: { at, draft }, text: sent[at] } : { recall: null, text: draft };
}
