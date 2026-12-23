// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Tags as sections: the agents list and the board group cards by tag, one section per card.

// the tags listed as sections even while empty, first in the order; kept on this machine
export const TAG_SECTIONS_KEY = "trame:termTagSections";
export const TAG_SECTIONS_CODEC = {
  parse: (raw: string): string[] => {
    const values: unknown = JSON.parse(raw);
    return Array.isArray(values) ? values.filter((value): value is string => typeof value === "string") : [];
  },
  stringify: (keys: string[]) => JSON.stringify(keys),
};

// the sections in order: the kept ones, then the vocabulary's
export const sectionOrder = (kept: string[], vocab: Iterable<{ key: string }>) =>
  [...new Set([...kept, ...[...vocab].map((tag) => tag.key)])];

// the one section a card sits in: its first tag in that order, else its first tag
export const sectionOf = (tags: string[], order: string[]): string | null =>
  order.find((key) => tags.includes(key)) ?? tags[0] ?? null;

// a card's own tags once it moves from a section to another (null: no tag)
export const moveSection = (own: string[], from: string | null, to: string | null) =>
  [...own.filter((key) => key !== from && key !== to), ...(to ? [to] : [])];

// sections sorted as the order says; a tag it does not know goes after, no tag last
export function sortSections<T>(sections: T[], keyOf: (section: T) => string | null, order: string[]): T[] {
  const rank = (key: string | null) => {
    if (key === null) return order.length + 1;
    const at = order.indexOf(key);
    return at < 0 ? order.length : at;
  };
  return [...sections].sort((a, b) => rank(keyOf(a)) - rank(keyOf(b)) || (keyOf(a) ?? "").localeCompare(keyOf(b) ?? ""));
}
