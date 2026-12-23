// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/term/children.ts (licenses/trame-MIT.txt).

import { useEffect, useSyncExternalStore } from "react";
import { ownWorkers, type TermSession } from "./attention";
import { type Advice, type Fork, type Subagent, termAdvices, termForks, termSubagents } from "./term-api";

// An agent's runs (its /fork jobs, /advices runs and subagents), polled once for every view that shows them
// (the sidebar's child rows, the Runs tool window), while at least one is mounted.

const FORKS_POLL_MS = 10_000;
const SUBAGENTS_POLL_MS = 5_000;
const FORK_DONE_MS = 12 * 3600_000; // a finished fork stays listed this long

type Polled = { forks: Fork[]; advices: Advice[]; subs: Subagent[] };
let polled: Polled = { forks: [], advices: [], subs: [] };
const listeners = new Set<() => void>();
const wants = new Map<symbol, string[]>(); // the Claude sessions each view wants the subagents of
let timers: ReturnType<typeof setInterval>[] = [];

// a poll that changed nothing keeps the same object, so the views skip a render
const emit = (next: Partial<Polled>) => {
  const merged = { ...polled, ...next };
  if (JSON.stringify(merged) === JSON.stringify(polled)) return;
  polled = merged;
  listeners.forEach((l) => l());
};
const sessions = () => [...new Set([...wants.values()].flat())].sort();
export const loadForks = () => void termForks().then((forks) => emit({ forks })).catch(() => {});
const loadAdvices = () => void termAdvices().then((advices) => emit({ advices })).catch(() => {});
const loadSubs = () => {
  const ids = sessions();
  if (!ids.length) return emit({ subs: [] });
  termSubagents(ids).then((subs) => emit({ subs })).catch(() => {});
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

// the polled runs; `claude`: the Claude sessions whose subagents this view shows
export function usePolledRuns(claude: string[]): Polled {
  const key = [...claude].sort().join(",");
  useEffect(() => {
    const me = Symbol();
    wants.set(me, key ? key.split(",") : []);
    if (wants.size === 1) {
      loadForks();
      loadAdvices();
      timers = [setInterval(loadForks, FORKS_POLL_MS), setInterval(loadAdvices, FORKS_POLL_MS), setInterval(loadSubs, SUBAGENTS_POLL_MS)];
    }
    loadSubs();
    return () => {
      wants.delete(me);
      if (!wants.size) timers.forEach(clearInterval);
    };
  }, [key]);
  return useSyncExternalStore(subscribe, () => polled);
}

// a fork attached in a shell carries that shell (`term`)
export type ForkRun = Fork & { term?: string };
export type Runs = { forks: ForkRun[]; advices: Advice[]; subs: Subagent[] };
const sinceMs = (iso: string | null) => (iso ? Date.now() - Date.parse(iso) : Infinity);
export const forkRank = (f: Fork) => (f.state === "blocked" ? 0 : f.state === "done" ? 2 : 1);

// the runs of each agent session, by its id: forks waiting on you first, running subagents first, latest /advices first;
// closed or stopped forks and those done for long are left out; one attached in a shell (`sessions`) carries it
export function runsBySession({ forks, advices, subs }: Polled, sessions: TermSession[]): Map<string, Runs> {
  const out = new Map<string, Runs>();
  const of = (id: string) => out.get(id) ?? (out.set(id, { forks: [], advices: [], subs: [] }), out.get(id)!);
  const shellOf = new Map(sessions.map((x) => [x.id, x.term]));
  for (const f of forks) {
    const term = shellOf.get(f.id);
    if (term) of(f.parent).forks.push({ ...f, term });
    else if (!f.closed && f.state !== "stopped" && !(f.state === "done" && sinceMs(f.updated_at) > FORK_DONE_MS)) of(f.parent).forks.push(f);
  }
  for (const a of [...advices].sort((a, b) => (b.asked_at ?? 0) - (a.asked_at ?? 0))) of(a.session).advices.push(a);
  for (const a of [...subs].sort((a, b) => Number(a.done) - Number(b.done) || (b.updated_at ?? 0) - (a.updated_at ?? 0))) of(a.session).subs.push(a);
  for (const r of out.values()) r.forks.sort((a, b) => forkRank(a) - forkRank(b));
  return out;
}

export const subagentName = (a: Subagent) => a.description ?? a.kind ?? "subagent";

// the /advices runs a listed subagent asked, by its id, and the others
export function advicesBySubagent({ advices, subs }: Runs): { of: Map<string, Advice[]>; rest: Advice[] } {
  const of = new Map(subs.map((s) => [s.id, [] as Advice[]]));
  const rest = advices.filter((a) => !of.get(a.subagent ?? "")?.push(a));
  return { of, rest };
}

// the agent's runs that are still going: the Runs button's count
export const liveRuns = (r: Runs | undefined, x: TermSession) =>
  !r ? (x.workers?.length ?? 0) : r.forks.filter((f) => f.state !== "done").length + r.advices.filter((a) => !a.done).length +
    r.subs.filter((s) => !s.done).length + ownWorkers(x, r.advices).length;
