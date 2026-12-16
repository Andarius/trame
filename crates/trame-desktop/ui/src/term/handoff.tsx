// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { useEffect, useState, useSyncExternalStore } from "react";
import { AccountDot, useClaudeAccounts } from "../agents/claude-accounts";
import { ActionMenu } from "../ui/ActionMenu";
import { AgentIcon } from "./controls";
import { readStore, writeStore } from "./preferences";
import { withPrompt } from "./shell-quote";
import { handoffTerminal, suspendTerminal, type TermAgent, termAgents, type TermOpts } from "./term-api";

// a handoff, by the shell of the agent handing off: writing its document, starting `to`, done (`target` took over), or failed
// `prompt`: kept once the document is written, so a failed start is retried without writing it again
export type Handoff = {
  to: TermAgent;
  since: number;
  state: "writing" | "starting" | "done" | "failed";
  error?: string;
  prompt?: string;
  target?: string;
};
let handoffs: Record<string, Handoff> = {};
const listeners = new Set<() => void>();
const subscribe = (f: () => void) => {
  listeners.add(f);
  return () => void listeners.delete(f);
};
const notify = () => {
  for (const f of listeners) f();
};
const set = (term: string, h: Handoff | null) => {
  const { [term]: _, ...rest } = handoffs;
  handoffs = h ? { ...rest, [term]: h } : rest;
  notify();
};
export const useHandoffs = () => useSyncExternalStore(subscribe, () => handoffs);
// forgets a handoff; one still writing is abandoned: its document then starts no one
export const dismissHandoff = (term: string) => set(term, null);

// the shells that took a handoff over: the agent and name they took it from
export type From = { agent: string; label: string; term: string };
const FROM_KEY = "trame:handoffFrom";
const LAST_KEY = "trame:handoffLast";
const loadFrom = (): Record<string, From> => {
  try {
    return JSON.parse(readStore(FROM_KEY) ?? "{}") as Record<string, From>;
  } catch {
    return {};
  }
};
let from = loadFrom();
export const useHandoffFrom = () => useSyncExternalStore(subscribe, () => from);
const remember = (target: string, f: From) => {
  // the latest ones only: a closed shell's id is never reused
  from = Object.fromEntries([...Object.entries(from), [target, f] as const].slice(-50));
  writeStore(FROM_KEY, JSON.stringify(from));
  notify();
};

// the agents Trame can suspend and resume on the same conversation
const SUSPENDS = new Set(["claude", "codex", "agy"]);
// a handoff's shell title: the work's name, marked once however many times it was handed on
export const handoffTitle = (label: string) => `${label.replace(/( \(handoff\))+$/, "")} (handoff)`;

// suspends the agent in `term` once it is idle again: it may still be writing its recap
async function suspendWhenIdle(term: string) {
  for (let i = 0; i < 30; i++) {
    try {
      return await suspendTerminal(term);
    } catch {
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  throw new Error("handed off, but the agent never went idle to be suspended");
}

export type Source = { term: string; agent: string; label: string };

// the agent in `src` writes its handoff (unless a failed start to `to` kept it), `to` starts on it in a new shell, then `src` is suspended
export async function handOff(src: Source, to: TermAgent, shell: TermOpts, open: (opts: TermOpts) => Promise<{ id: string }>) {
  const was = handoffs[src.term];
  if (was?.state === "writing" || was?.state === "starting") return;
  writeStore(LAST_KEY, to.command);
  const since = Date.now();
  // still this handoff, not dismissed nor replaced meanwhile
  const mine = () => handoffs[src.term]?.since === since;
  let prompt = was?.state === "failed" && was.to.command === to.command ? was.prompt : undefined;
  let started = false;
  try {
    if (!prompt) {
      set(src.term, { to, since, state: "writing" });
      prompt = (await handoffTerminal(src.term)).prompt;
      if (!mine()) return;
    }
    set(src.term, { to, since, state: "starting", prompt });
    const info = await open({ ...shell, command: withPrompt(to.command, prompt) });
    started = true;
    remember(info.id, { agent: src.agent, label: src.label, term: src.term });
    if (mine()) set(src.term, { to, since, state: "done", prompt, target: info.id });
    if (SUSPENDS.has(src.agent)) await suspendWhenIdle(src.term);
  } catch (error) {
    if (!mine()) return;
    const message = error instanceof Error ? error.message : String(error);
    set(src.term, { ...handoffs[src.term], state: started ? "done" : "failed", error: message, prompt });
  }
}

// the agent menu's "Hand off to…": the agent CLIs installed, the last one picked first
export function HandoffTo({ done, onPick }: { done: () => void; onPick: (to: TermAgent) => void }) {
  const [agents, setAgents] = useState<TermAgent[] | null>(null);
  const accounts = useClaudeAccounts();
  const last = readStore(LAST_KEY);
  useEffect(() =>
    void termAgents().then((all) => {
      const usable = all.filter((a) => !a.agentOnly);
      setAgents([...usable.filter((a) => a.command === last), ...usable.filter((a) => a.command !== last)]);
    }), [last]);
  // a Claude account other than the default one is named, as in the New terminal dialog
  const name = (a: TermAgent) => {
    const account = a.account && accounts.find((c) => c.dir === a.account && !c.default);
    return account ? `${a.label} · ${account.name}` : a.label;
  };
  return (
    <ActionMenu
      done={done}
      head={{ label: agents === null ? "Looking for agents…" : agents.length ? "Hand off to" : "No agent CLI found", meta: agents?.length ? "new shell" : undefined }}
      items={(agents ?? []).map((a, i) => ({
        id: a.command,
        label: name(a),
        icon: <AccountDot dir={a.account}><AgentIcon a={{ harness: a.agentProvider ?? a.command, icon: null }} /></AccountDot>,
        combo: i < 9 ? { key: String(i + 1), label: String(i + 1) } : undefined,
        run: () => onPick(a),
        group: 0,
        title: a.command === last
          ? "your last pick · it writes a handoff document, this agent starts on it in a new shell, then the first one is suspended"
          : "it writes a handoff document, this agent starts on it in a new shell, then the first one is suspended when Trame can resume it",
      }))}
    />
  );
}
