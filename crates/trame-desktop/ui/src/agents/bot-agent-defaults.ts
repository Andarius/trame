// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import type { ModelChoice } from "./agent-run-state.ts";
import { type Agent, AGENTS } from "./bot-types.ts";

// what a bot starts one agent on; "" leaves the choice to the agent
export type AgentDefault = { model: string; effort: string };
export type AgentDefaults = Record<Agent, AgentDefault>;
// what the backend keeps per agent, and what a save sends
export type StoredDefaults = Partial<Record<Agent, { model: string | null; effort: string | null }>>;
// the models each agent last advertised on this machine
export type KnownModels = Partial<Record<Agent, { models: ModelChoice[]; seenAt: string }>>;

// the characters the backend takes in a model or an effort
const CHOICE = /^[A-Za-z0-9\-_.:[\]/]{1,80}$/;
export const validChoice = (value: string) => CHOICE.test(value);

export const formDefaults = (stored: StoredDefaults | undefined): AgentDefaults =>
  Object.fromEntries(AGENTS.map((a) => [a, { model: stored?.[a]?.model ?? "", effort: stored?.[a]?.effort ?? "" }])) as AgentDefaults;

export const storedDefaults = (form: AgentDefaults): StoredDefaults =>
  Object.fromEntries(AGENTS.map((a) => [a, { model: form[a].model || null, effort: form[a].effort || null }]));

export const sameDefaults = (a: AgentDefaults, b: AgentDefaults) =>
  AGENTS.every((agent) => a[agent].model === b[agent].model && a[agent].effort === b[agent].effort);

// the efforts `model` takes: its own, the default model's when none is picked, else any the agent's models take
export function effortsFor(models: ModelChoice[], model: string): string[] {
  const picked = models.find((m) => m.value === (model || "default"));
  if (picked) return picked.efforts ?? [];
  return [...new Set(models.flatMap((m) => m.efforts ?? []))];
}

// `model` picked for an agent: an effort the new model does not take is dropped
export function pickModel(current: AgentDefault, models: ModelChoice[], model: string): AgentDefault {
  return { model, effort: effortsFor(models, model).includes(current.effort) ? current.effort : "" };
}

// a model's name with its version: an alias Claude Code labels "Opus" describes itself as "Opus 5.6 · …"
export function modelName(m: ModelChoice): string {
  const described = m.description?.split(" · ")[0] ?? "";
  return m.label && described.startsWith(`${m.label} `) ? described : m.label || m.value;
}

export type ModelRow = { value: string; label: string; note: string; kind: "unset" | "listed" | "unlisted" | "typed" };

// the rows under the model box: not set, a picked model its list no longer has, the list filtered by
// `query`, then `query` itself as an exact ID
export function modelRows(models: ModelChoice[], picked: string, query: string): ModelRow[] {
  const q = query.trim();
  const has = (value: string) => models.some((m) => m.value === value);
  const rows: ModelRow[] = [{ value: "", label: "Not set", note: "Agent default", kind: "unset" }];
  if (picked && !has(picked)) rows.push({ value: picked, label: picked, note: models.length ? "Not in its list" : "Not checked", kind: "unlisted" });
  const needle = q.toLowerCase();
  for (const m of models) {
    if (needle && !`${m.value} ${m.label}`.toLowerCase().includes(needle)) continue;
    // the default entry and an alias say what they resolve to; a named model shows its ID
    const resolved = m.resolved && m.resolved !== m.value ? `→ ${m.resolved}` : "";
    const note = m.value === "default" ? resolved || `→ ${m.description ?? "the agent's choice"}` : resolved ? `${m.value} ${resolved}` : m.label && m.label !== m.value ? m.value : m.description ?? "";
    rows.push({ value: m.value, label: modelName(m), note, kind: "listed" });
  }
  if (q && q !== picked && !has(q) && validChoice(q)) rows.push({ value: q, label: `Use ${q}`, note: "Exact ID", kind: "typed" });
  return rows;
}

// what the rail says of an agent's model
export function modelLabel(models: ModelChoice[], model: string): string {
  if (!model) return "Not set";
  const listed = models.find((m) => m.value === model);
  return listed ? modelName(listed) : model;
}
