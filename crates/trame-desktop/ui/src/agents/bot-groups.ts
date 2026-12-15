// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import type { BoardData, Project } from "../api.ts";
import { projectFor } from "../term/project-for.ts";
import type { Bot } from "./bot-api.ts";

export type BotGroup<B> = { project: Project | null; bots: B[] };

// the project a bot works for: the one it is assigned, else its folder's
export function botProject(board: BoardData | null | undefined, bot: Pick<Bot, "project" | "cwd">): Project | null {
  if (!board) return null;
  return board.projects.find((p) => p.id === bot.project) ?? projectFor(board, bot.cwd);
}

// bots under their projects, in the board's project order, those without one last; each group keeps the bots' order
export function groupBots<B extends Pick<Bot, "project" | "cwd">>(board: BoardData | null | undefined, bots: B[]): BotGroup<B>[] {
  const groups = new Map<string, BotGroup<B>>();
  for (const bot of bots) {
    const project = botProject(board, bot);
    const key = project?.id ?? "";
    const group = groups.get(key) ?? { project, bots: [] };
    group.bots.push(bot);
    groups.set(key, group);
  }
  const rank = (g: BotGroup<B>) => (g.project ? board!.projects.indexOf(g.project) : Infinity);
  return [...groups.values()].sort((a, b) => rank(a) - rank(b));
}
