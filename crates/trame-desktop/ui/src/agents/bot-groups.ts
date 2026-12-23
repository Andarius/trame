// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import type { BoardData, Project } from "../api.ts";
import { projectFor } from "../term/project-for.ts";
import type { Bot } from "./bot-api.ts";

// `section`: one of the user's own, listed even while empty; else the bots of one project
export type BotGroup<B> = { section: string | null; project: Project | null; bots: B[] };

// the user's sections in order, each with its bots' ids; kept on this machine
export type BotSection = { name: string; bots: string[] };
export const BOT_SECTIONS_KEY = "trame:termBotSections";
export const BOT_SECTIONS_CODEC = {
  parse: (raw: string): BotSection[] => {
    const all: unknown = JSON.parse(raw);
    if (!Array.isArray(all)) return [];
    return all.filter((s): s is BotSection => typeof s?.name === "string" && Array.isArray(s.bots) && s.bots.every((b: unknown) => typeof b === "string"));
  },
  stringify: (sections: BotSection[]) => JSON.stringify(sections),
};

export const sectionOfBot = (sections: readonly BotSection[], bot: string) => sections.find((s) => s.bots.includes(bot))?.name ?? null;

// `bot` moved to the section `to`, last in it; null takes it out of its section
export const placeBot = (sections: readonly BotSection[], bot: string, to: string | null): BotSection[] =>
  sections.map((s) => {
    const rest = s.bots.filter((b) => b !== bot);
    return { ...s, bots: s.name === to ? [...rest, bot] : rest };
  });

// a new section at the end, or `from` under another name; unchanged when the name is blank or taken
export function nameSection(sections: readonly BotSection[], from: string | null, name: string): BotSection[] {
  const label = name.trim();
  if (!label || sections.some((s) => s.name === label)) return [...sections];
  return from === null ? [...sections, { name: label, bots: [] }] : sections.map((s) => (s.name === from ? { ...s, name: label } : s));
}

// the project a bot works for: the one it is assigned, else its folder's
export function botProject(board: BoardData | null | undefined, bot: Pick<Bot, "project" | "cwd">): Project | null {
  if (!board) return null;
  return board.projects.find((p) => p.id === bot.project) ?? projectFor(board, bot.cwd);
}

// the user's sections, then the other bots under their projects, in the board's project order, those without one last;
// each group keeps the bots' order
export function groupBots<B extends Pick<Bot, "id" | "project" | "cwd">>(
  board: BoardData | null | undefined, bots: B[], sections: readonly BotSection[] = [],
): BotGroup<B>[] {
  const own = sections.map((s): BotGroup<B> => ({ section: s.name, project: null, bots: bots.filter((b) => sectionOfBot(sections, b.id) === s.name) }));
  const groups = new Map<string, BotGroup<B>>();
  for (const bot of bots.filter((b) => sectionOfBot(sections, b.id) === null)) {
    const project = botProject(board, bot);
    const key = project?.id ?? "";
    const group = groups.get(key) ?? { section: null, project, bots: [] };
    group.bots.push(bot);
    groups.set(key, group);
  }
  const rank = (g: BotGroup<B>) => (g.project ? board!.projects.indexOf(g.project) : Infinity);
  return [...own, ...[...groups.values()].sort((a, b) => rank(a) - rank(b))];
}
