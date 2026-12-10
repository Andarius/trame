// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/term/resume-cards.ts (licenses/trame-MIT.txt).
import { resumeCommand } from "../api";
import { openTerminal } from "./term-api";

type Card = { id: string; title: string };

/** Each card's agent session in its own Trame terminal; returns the cards that could not open. */
export async function resumeInTerminals(cards: Card[]): Promise<Card[]> {
  const failed: Card[] = [];
  for (const card of cards) {
    let result = await resumeCommand(card.id);
    // Nothing to resume here: start the card's agent on it, as the card's "Open in" does.
    if (!result.ok) result = await resumeCommand(card.id, result.agent ?? "claude");
    try {
      if (!result.ok || !result.repo) throw new Error("no folder here");
      await openTerminal({ cwd: result.repo, command: result.command, title: card.title, card: card.id });
    } catch {
      failed.push(card);
    }
  }
  return failed;
}
