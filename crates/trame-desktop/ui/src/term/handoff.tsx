// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { useEffect, useState, useSyncExternalStore } from "react";
import { AccountDot, useClaudeAccounts } from "../agents/claude-accounts";
import { ActionMenu } from "../ui/ActionMenu";
import { AgentIcon } from "./controls";
import { withPrompt } from "./shell-quote";
import { handoffTerminal, suspendTerminal, type TermAgent, termAgents, type TermOpts } from "./term-api";

// a handoff under way, by the shell of the agent writing it: who takes over, or why it failed
export type Handoff = { to: TermAgent; error?: string };
let handoffs: Record<string, Handoff> = {};
const listeners = new Set<() => void>();
const subscribe = (f: () => void) => {
  listeners.add(f);
  return () => void listeners.delete(f);
};
const set = (term: string, h: Handoff | null) => {
  const { [term]: _, ...rest } = handoffs;
  handoffs = h ? { ...rest, [term]: h } : rest;
  for (const f of listeners) f();
};
export const useHandoffs = () => useSyncExternalStore(subscribe, () => handoffs);
export const dismissHandoff = (term: string) => set(term, null);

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

// the agents Trame can suspend and resume on the same conversation
const SUSPENDS = new Set(["claude", "codex", "agy"]);
// a handoff's shell title: the work's name, marked once however many times it was handed on
export const handoffTitle = (label: string) => `${label.replace(/( \(handoff\))+$/, "")} (handoff)`;

// the agent `from` in shell `term` writes its handoff, `to` starts on it in a new shell `open` places beside it, then `from` is suspended
export async function handOff(term: string, from: string, to: TermAgent, shell: TermOpts, open: (opts: TermOpts) => Promise<{ id: string } | null>) {
  if (handoffs[term] && !handoffs[term].error) return;
  set(term, { to });
  try {
    const { prompt } = await handoffTerminal(term);
    if (!await open({ ...shell, command: withPrompt(to.command, prompt) })) throw new Error(`${to.label} did not start`);
    if (SUSPENDS.has(from)) await suspendWhenIdle(term);
    set(term, null);
  } catch (error) {
    set(term, { to, error: error instanceof Error ? error.message : String(error) });
  }
}

// the agent menu's "Hand off to…": the agent CLIs installed, one of which takes the work over
export function HandoffTo({ done, onPick }: { done: () => void; onPick: (to: TermAgent) => void }) {
  const [agents, setAgents] = useState<TermAgent[] | null>(null);
  const accounts = useClaudeAccounts();
  useEffect(() => void termAgents().then((all) => setAgents(all.filter((a) => !a.agentOnly))), []);
  // a Claude account other than the default one is named, as in the New terminal dialog
  const name = (a: TermAgent) => {
    const account = a.account && accounts.find((c) => c.dir === a.account && !c.default);
    return account ? `${a.label} · ${account.name}` : a.label;
  };
  return (
    <ActionMenu
      done={done}
      head={{ label: agents === null ? "Looking for agents…" : agents.length ? "Hand off to" : "No agent CLI found" }}
      items={(agents ?? []).map((a) => ({
        id: a.command,
        label: name(a),
        icon: <AccountDot dir={a.account}><AgentIcon a={{ harness: a.agentProvider ?? a.command, icon: null }} /></AccountDot>,
        run: () => onPick(a),
        group: 0,
        title: "it writes a handoff document, this agent starts on it in a new shell, then the first one is suspended when Trame can resume it",
      }))}
    />
  );
}
