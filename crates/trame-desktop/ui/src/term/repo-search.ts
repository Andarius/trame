// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/term/repo-search.ts (licenses/trame-MIT.txt).

import type { BoardData } from "../api";

const trim = (f: string) => f.replace(/\/+$/, "");

// every folder to search: the projects' listed repos, then the folders of cards (most recent first, with the project
// of their latest card), then `scanned` folders of recent agent sessions with no card
export function boardRepos(board: BoardData | null, scanned: Iterable<string> = []): Map<string, string | null> {
  const out = new Map<string, string | null>();
  for (const p of board?.projects ?? []) {
    for (const r of p.repos ?? []) if (r.path && !out.has(trim(r.path))) out.set(trim(r.path), p.id);
  }
  const cards = [...(board?.sessions ?? [])].filter((s) => s.repo_path)
    .sort((a, b) => b.last_touched.localeCompare(a.last_touched));
  for (const s of cards) {
    const f = trim(s.repo_path!);
    if (!out.has(f)) out.set(f, s.client_id ?? null);
  }
  for (const f of scanned) if (!out.has(trim(f))) out.set(trim(f), null);
  return out;
}
// every word of the query appears in the path
export const matches = (path: string, query: string) =>
  query.toLowerCase().split(/\s+/).filter(Boolean).every((w) => path.toLowerCase().includes(w));

// the folders matching `query`, in order: the one named exactly as typed, then main checkouts, then worktrees
export function searchRepos(paths: Iterable<string>, query: string, worktrees: Set<string>, limit = 12): string[] {
  const q = query.trim().toLowerCase();
  const rank = (f: string) => (f.split("/").at(-1)!.toLowerCase() === q ? 0 : worktrees.has(f) ? 2 : 1);
  return [...paths].filter((f) => matches(f, q)).sort((a, b) => rank(a) - rank(b)).slice(0, limit);
}
