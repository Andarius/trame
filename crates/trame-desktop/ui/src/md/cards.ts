// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/md/cards.ts.
// A cards fence uses `value | label | color`, with color optional.
export const CARD_COLORS = {
  green: "border-active/40 bg-active/[0.07] text-active",
  yellow: "border-paused/40 bg-paused/[0.07] text-paused",
  red: "border-blocked/40 bg-blocked/[0.07] text-blocked",
  copper: "border-copper/40 bg-copper/[0.07] text-copper",
  gray: "border-chipline bg-panel text-ink",
} as const;

type CardColor = keyof typeof CARD_COLORS;
export type Card = { value: string; label: string; color: CardColor | null };

export function parseCards(text: string): Card[] {
  return text.split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("//"))
    .map((l) => {
      const parts = l.split("|").map((x) => x.trim());
      const last = parts[parts.length - 1];
      const color = parts.length > 2 && Object.prototype.hasOwnProperty.call(CARD_COLORS, last)
        ? last as CardColor : null;
      if (color) parts.pop();
      const [value, ...rest] = parts;
      return { value, label: rest.join(" | "), color };
    });
}
