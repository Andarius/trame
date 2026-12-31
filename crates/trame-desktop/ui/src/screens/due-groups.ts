// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import type { BoardData, DueTodo } from "../api.ts";
import { sectionOf, sortSections } from "../sessions/tag-sections.ts";
import { ancestry, pagesById, sessionTagKeys, storyOf } from "../tree.ts";

export type DueKind = "project" | "repo" | "story" | "tag" | "when";
// each grouping's headers, outer first; the names are the agents list's
export const DUE_LEVELS = {
  tree: ["project", "repo"],
  project: ["project"],
  story: ["story"],
  storytree: ["project", "story"],
  tag: ["tag"],
  when: ["when"],
  none: [],
} as const satisfies Record<string, DueKind[]>;
export type DueGrouping = keyof typeof DUE_LEVELS;

export type DueGroup = {
  key: string;
  kind: DueKind;
  id: string | null; // null: the todos with no project, story or tag
  all: DueTodo[];
  todos: DueTodo[]; // the ones listed right under it
  groups: DueGroup[];
};

const WHEN = ["late", "soon", "later"];

// what a todo is grouped by: its card's project, repo, story and tags, else its page's
export function dueIds(board: BoardData | null, tagOrder: string[], repoOf: (path: string | null) => string | null, toneOf: (due: string) => string) {
  const pages = pagesById(board?.pages ?? []);
  const cards = new Map(board?.sessions.map((s) => [s.id, s]));
  return (kind: DueKind, d: DueTodo): string | null => {
    const card = d.card_id ? cards.get(d.card_id) : undefined;
    const at = card ?? { page_id: d.page_id, tags: pages.get(d.page_id)?.tags };
    switch (kind) {
      case "project":
        if (card?.client_id) return card.client_id;
        for (const p of ancestry(pages.get(d.page_id), pages)) {
          if (p.client_id) return p.client_id;
          if (p.kind === "project") return p.id;
        }
        return null;
      case "repo": return repoOf(card?.repo_path ?? null);
      case "story": return storyOf(at, pages)?.id ?? null;
      case "tag": return sectionOf(sessionTagKeys(at, pages), tagOrder);
      case "when": return toneOf(d.due);
    }
  };
}

// `due` (soonest first) under its headers: projects and repos by name, tags in their order, stories as their first todo
export function groupDue(
  due: DueTodo[],
  levels: readonly DueKind[],
  idOf: (kind: DueKind, d: DueTodo) => string | null,
  nameOf: (kind: DueKind, id: string) => string,
  tagOrder: string[],
  path = "",
): DueGroup[] {
  const [kind, ...below] = levels;
  if (!kind) return [];
  const by = new Map<string | null, DueTodo[]>();
  for (const d of due) {
    const id = idOf(kind, d);
    const todos = by.get(id);
    if (todos) todos.push(d);
    else by.set(id, [d]);
  }
  const groups = [...by].map(([id, all]) => {
    const key = `${path}${kind}:${id ?? ""}`;
    const inner = groupDue(all, below, idOf, nameOf, tagOrder, `${key}/`);
    return {
      key, kind, id, all,
      todos: below.length ? inner.find((g) => g.id === null)?.all ?? [] : all,
      groups: inner.filter((g) => g.id !== null),
    };
  });
  if (kind === "tag") return sortSections(groups, (g) => g.id, tagOrder);
  return groups.sort((a, b) =>
    a.id === null || b.id === null
      ? Number(a.id === null) - Number(b.id === null)
      : kind === "when"
      ? WHEN.indexOf(a.id) - WHEN.indexOf(b.id)
      : kind === "story"
      ? 0
      : nameOf(kind, a.id).localeCompare(nameOf(kind, b.id))
  );
}

// the todos on screen, in order: a folded group's are not
export const shownDue = (groups: DueGroup[], folded: Set<string>): DueTodo[] =>
  groups.flatMap((g) => (folded.has(g.key) ? [] : [...shownDue(g.groups, folded), ...g.todos]));
