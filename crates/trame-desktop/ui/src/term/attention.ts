// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/term/attention.ts (licenses/trame-MIT.txt).

// an agent session running in a Trame shell; `named` = its name is the user's or the conversation's,
// `waiting` = what it asks you for (Claude's permission or input prompt), null when it does not
// a headless agent run (`codex exec`) another agent started, with the options from its command line
export type Worker = {
  pid: number;
  agent: string;
  model: string | null;
  cwd: string | null;
  effort: string | null;
  sandbox: string | null; // e.g. workspace-write; "none" when bypassed
  flags: string[]; // its arguments after `exec` but the prompt
  prompt: string | null;
  started_at: number | null;
  rss: number;
};
export type TermSession = {
  term: string;
  agent: string;
  id: string;
  name: string | null;
  named: boolean;
  topic?: string; // the start of its first prompt, when it has no title
  busy: boolean;
  waiting: string | null;
  started_at: number | null; // epoch ms, Claude only
  updated_at: number | null; // epoch ms of its last status change, Claude only
  done: boolean; // idle, and its last reply ended with "Follow-ups: none"
  follow_ups?: string[] | null; // idle: the items of its last reply's follow-ups list
  follow_ups_done?: string[]; // the items its reply before listed and the last one no longer does: done, or dropped
  model?: string | null; // its latest reply's model (`claude-opus-5-5`), Claude only
  context?: number; // tokens its latest reply was written with (prompt, cached or not), Claude only
  account?: string; // the config dir of its Claude account, when not the default
  job?: string; // the background job its shell shows (`claude attach <job>`): Claude's own service runs it
  workers?: Worker[]; // headless runs it started (`codex exec`)
  asleep?: boolean; // suspended or restored at launch: Enter in its tab, or Resume, wakes it
  suspended?: boolean; // asleep because the user suspended it to free memory
  rss?: number; // bytes of memory the agent and its processes hold: what suspending frees
};

// an agent's headless runs but its /advices advisors, which their run's own row shows (`-o <run dir>/answers/…`)
export const ownWorkers = (x: TermSession, advices: readonly { dir: string }[] = []) => {
  const dirs = advices.map((a) => `${a.dir.replace(/\/+$/, "")}/`);
  return (x.workers ?? []).filter((w) => !w.flags.some((f) => dirs.some((d) => f.startsWith(`-o ${d}`) || f.startsWith(`--output-last-message ${d}`))));
};

// shells to flag as finished: an agent going from busy to idle joins, one busy again or gone leaves
export function nextUnseen(prev: TermSession[], next: TermSession[], unseen: ReadonlySet<string>): ReadonlySet<string> {
  const wasBusy = new Set(prev.filter((s) => s.busy).map((s) => s.term));
  const idle = new Set(next.filter((s) => !s.busy).map((s) => s.term));
  const out = new Set([...unseen].filter((t) => idle.has(t)));
  for (const t of idle) if (wasBusy.has(t)) out.add(t);
  return out;
}

// why these shells need you, if they do: an agent asking something first, else one that finished unseen
export function needsYou(shells: (TermSession | undefined)[], unseen: ReadonlySet<string>): string | null {
  const asking = shells.find((s) => s?.waiting)?.waiting;
  if (asking) return `needs you: ${asking}`;
  return shells.some((s) => s && unseen.has(s.term)) ? "finished" : null;
}

// the shells among `ids` that outlive their tab being closed: those an agent runs in
export const keptOnClose = (ids: string[], sessions: TermSession[]): ReadonlySet<string> => {
  const agents = new Set(sessions.map((s) => s.term));
  return new Set(ids.filter((id) => agents.has(id)));
};
