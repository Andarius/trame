// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { isProvider, PROVIDER_LABEL, REQUEST_LABEL, type RunSummary } from "../agents/agent-run-state.ts";
import type { Live } from "../agents/presence.ts";
import type { TermSession } from "./attention.ts";
import { matches } from "./repo-search.ts";

export const shortModel = (m?: string | null) => (m ? m.match(/opus|sonnet|haiku|fable/i)?.[0].toLowerCase() ?? m.replace(/^claude-/, "") : null);

// Show in-app runs alongside terminal agents without opening a shell.
export const RUN = "run:";
export const isRun = (term: string) => term.startsWith(RUN);
export type ListedSession = TermSession & { failed?: boolean };
export const runSession = (r: Omit<RunSummary, "epoch">): ListedSession => ({
  term: `${RUN}${r.id}`,
  agent: r.provider ?? "claude",
  id: r.sessionId || r.id,
  name: r.cwd.split("/").pop() || r.cwd,
  named: false,
  busy: r.status === "busy" || r.status === "interrupting" || r.status === "starting",
  failed: r.status === "failed",
  waiting: r.waiting && r.status !== "failed" ? REQUEST_LABEL[r.waiting.kind] : null,
  model: r.model,
  started_at: null,
  updated_at: r.waiting?.since ?? null,
  done: false,
  account: r.account ?? undefined,
});

export type Activity = {
  state: "waiting" | "failed" | "finished" | "working" | "idle" | "done" | "asleep";
  detail?: string | null;
  since?: number | null;
};

// A pending prompt wins over both the process's busy flag and an unseen completion.
export function activity(x: ListedSession | undefined, live: Live | undefined, unseen: boolean): Activity {
  if (x?.failed) return { state: "failed" };
  if (live?.state === "waiting") {
    return { state: "waiting", detail: live.a.question || x?.waiting, since: live.a.since };
  }
  if (x?.waiting) return { state: "waiting", detail: x.waiting, since: x.updated_at };
  if (live?.state === "working") return { state: "working", detail: live.a.step, since: live.a.since };
  const since = x?.updated_at ?? x?.started_at;
  if (x?.busy) return { state: "working", since };
  if (x?.asleep) return { state: "asleep", since };
  if (unseen) return { state: "finished", since };
  return { state: x?.done ? "done" : "idle", since };
}

export type AgentChoice = Activity & {
  key: string;
  title: string;
  harness: string;
  icon?: string | null;
  account?: string;
  model?: string | null;
  location: string;
  keywords?: (string | null | undefined)[];
  selected: boolean;
  open?: () => void;
};

const priority = { waiting: 0, failed: 1, finished: 2, working: 3, idle: 4, done: 4, asleep: 4 };
export const inInbox = (a: Activity) => a.state === "waiting" || a.state === "failed" || a.state === "finished";

export function agentResults(items: AgentChoice[], query: string) {
  return items.filter((a) => {
    if (!query) return true;
    const provider = isProvider(a.harness) ? PROVIDER_LABEL[a.harness] : null;
    const fields = [a.title, a.harness, provider, a.harness === "agy" && "Gemini", a.location, a.model, a.detail, a.state];
    return matches([...fields, ...(a.keywords ?? [])].filter(Boolean).join(" "), query);
  }).sort((a, b) => priority[a.state] - priority[b.state] || (a.state === "waiting"
    ? (a.since ?? Infinity) - (b.since ?? Infinity)
    : (b.since ?? 0) - (a.since ?? 0)));
}
