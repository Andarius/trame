// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/term/project-for.ts (licenses/trame-MIT.txt).

import type { BoardData, Project } from "../api.ts";

// the project of this folder: a repo a project lists (the deepest), else the card working in it (the deepest repo,
// then the latest card)
export function projectFor(board: BoardData | null | undefined, cwd: string | null | undefined): Project | null {
  if (!board || !cwd) return null;
  let listed: { depth: number; project: Project } | null = null;
  for (const p of board.projects) {
    for (const r of p.repos ?? []) {
      const repo = r.path?.replace(/\/+$/, "");
      if (repo && (cwd === repo || cwd.startsWith(`${repo}/`)) && (!listed || repo.length > listed.depth)) listed = { depth: repo.length, project: p };
    }
  }
  if (listed) return listed.project;
  let best: { depth: number; touched: string; client: string } | null = null;
  for (const s of board.sessions) {
    const repo = s.repo_path?.replace(/\/+$/, "");
    if (!repo || !s.client_id) continue;
    // a card in a worktree of this folder counts too: the folder is its repo
    const worktree = [`${cwd}/.claude/worktrees/`, `${cwd}/.worktrees/`].some((w) => repo.startsWith(w));
    const match = cwd === repo || cwd.startsWith(`${repo}/`) || worktree;
    if (!match) continue;
    const depth = cwd.startsWith(repo) ? repo.length : cwd.length;
    if (!best || depth > best.depth || (depth === best.depth && s.last_touched > best.touched)) {
      best = { depth, touched: s.last_touched, client: s.client_id };
    }
  }
  return board.projects.find((p) => p.id === best?.client) ?? null;
}

// a shell's project id: its card's, else the one it was opened for, else its folder's (projects on the board only);
// the sidebar's groups, the dock's tab strip and the agents' own windows all go by it
export function shellProject(
  board: BoardData | null | undefined,
  t: { card?: string | null; project?: string | null; cwd?: string | null } | null | undefined,
): string | null {
  if (!board || !t) return null;
  const known = (p: string | null | undefined) => (p && board.projects.some((x) => x.id === p) ? p : null);
  const card = t.card ? board.sessions.find((s) => s.id === t.card) : undefined;
  return known(card?.client_id) ?? known(t.project) ?? projectFor(board, t.cwd)?.id ?? null;
}
