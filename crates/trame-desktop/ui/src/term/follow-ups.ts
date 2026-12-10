// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/term/follow-ups.ts (licenses/trame-MIT.txt).

import { useSyncExternalStore } from "react";
import { readStore, writeStore } from "./preferences";
import { claudeFork, shellWord } from "./shell-quote";
import { openTerminal, type TermSession } from "./term-api";

// a follow-up and the agent started on it, if any: "started" is idle without having finished
export type FollowUp = { item: string; state: "todo" | "running" | "waiting" | "started" | "done"; term?: string };
export const openCount = (fu: FollowUp[]) => fu.filter((f) => f.state !== "done").length;

// "<agent session>\n<follow-up>" → the shell started on it, shared by the sidebar and the follow-ups panel
const KEY = "trame:termFollowStarted";
const load = (): Record<string, string> => {
  try {
    const raw = JSON.parse(readStore(KEY) ?? "{}") as Record<string, unknown>;
    return Object.fromEntries(Object.entries(raw).filter(([, v]) => typeof v === "string")) as Record<string, string>;
  } catch {
    return {};
  }
};
let started = load();
const listeners = new Set<() => void>();
const subscribe = (f: () => void) => {
  listeners.add(f);
  return () => void listeners.delete(f);
};
export const useFollowStarted = () => useSyncExternalStore(subscribe, () => started);

// each follow-up of `x`, with the state of the agent started on it
export function followUpsOf(
  x: TermSession,
  begun: Record<string, string>,
  shells: Record<string, { exited?: boolean } | undefined>,
  sessions: TermSession[],
  waiting: (s: TermSession) => boolean,
): FollowUp[] {
  return (x.follow_ups ?? []).map((item) => {
    const term = begun[`${x.id}\n${item}`];
    if (!term) return { item, state: "todo" };
    const agent = sessions.find((s) => s.term === term);
    if (!shells[term] || shells[term].exited || agent?.done) return { item, state: "done" };
    const state = !agent ? "started" : waiting(agent) ? "waiting" : agent.busy ? "running" : "started";
    return { item, state, term };
  });
}

// a new shell beside `x` working on `item`: a fork of a Claude agent's conversation, else a new agent of `x`'s kind
export async function startFollowUp(x: TermSession, item: string, from: { cwd?: string; card?: string | null; project?: string | null }) {
  const info = await openTerminal({
    cwd: from.cwd,
    card: from.card ?? null,
    project: from.project ?? null,
    title: item,
    command: x.agent === "claude" ? claudeFork(x.id, x.account, item) : `${x.agent} ${shellWord(item)}`,
  });
  started = { ...started, [`${x.id}\n${item}`]: info.id };
  writeStore(KEY, JSON.stringify(started));
  for (const f of listeners) f();
  return info.id;
}
