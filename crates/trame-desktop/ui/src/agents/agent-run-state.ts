// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/agents/agent-run-state.ts (licenses/trame-MIT.txt).
import type { HistoryItem } from "../api";
import type { RunMove } from "./move";

export const PROVIDER_LABEL = { claude: "Claude Code", codex: "Codex", agy: "Antigravity", vibe: "Mistral Vibe", pi: "Pi" };
export type Provider = keyof typeof PROVIDER_LABEL;
export const PROVIDERS = Object.keys(PROVIDER_LABEL) as Provider[];
// the shorter name running text uses
export const PROVIDER_NAME: Record<Provider, string> = { ...PROVIDER_LABEL, claude: "Claude" };
export const isProvider = (value: string | undefined): value is Provider => value !== undefined && Object.hasOwn(PROVIDER_LABEL, value);
export const isAcp = (provider: Provider | undefined) => provider === "agy" || provider === "vibe";

export type RunStatus = "starting" | "ready" | "busy" | "interrupting" | "stopped" | "failed";
type PermissionDecision = "allow" | "allowSession" | "deny";
export type Interaction = {
  requestId: string;
  kind: "permission" | "question" | "plan";
  tool: string;
  toolUseId?: string;
  input: Record<string, unknown>;
  decisions?: PermissionDecision[];
  decisionLabels?: Partial<Record<PermissionDecision, string>>;
};
export const REQUEST_LABEL = { permission: "Permission requested", question: "Question to answer", plan: "Plan to review" };
type RunCapabilities = { modes: boolean; effortRestarts?: boolean; resume?: boolean | null; resumeInTerminal?: boolean };
export type RunState = {
  status: RunStatus;
  provider?: Provider;
  capabilities?: RunCapabilities;
  cwd: string;
  sessionId: string;
  model: string | null;
  mode: string | null;
  effort?: string | null;
  models?: ModelChoice[];
  modes?: ModeChoice[] | null;
  commands?: CommandChoice[];
  // messages from outside waiting for an idle moment
  queued?: number;
  // this run takes the agent relay's incoming messages; why it can't, when it can't
  relay?: boolean;
  relayError?: string | null;
  // the config dir of the Claude account it runs on, when not the default
  account?: string | null;
  turn: number;
  items: HistoryItem[];
  droppedItems: number;
  partial: string;
  error: string | null;
  interactions: Interaction[];
  // it is moving, or moved, to another machine
  move?: RunMove | null;
  sandboxed?: boolean;
};
export type RunSummary = {
  id: string;
  cwd: string;
  epoch: string;
  status: RunStatus;
  sessionId: string;
  model?: string | null;
  waiting?: { kind: Interaction["kind"]; since: number } | null;
  provider?: Provider;
  bot?: string | null; // the bot that started it
  account?: string | null; // the config dir of its Claude account, when not the default
  move?: RunMove | null;
};
export type Reply = { accepted: boolean; reason?: string };
// a model the provider offers: `value` is what to ask for, `resolved` what it runs as
export type ModelChoice = { value: string; resolved?: string | null; label: string; description?: string | null; efforts?: string[] | null };
type ModeChoice = { value: string; label: string; description?: string | null };
export type CommandChoice = { name: string; description: string; input?: { hint: string } | null };
// Claude Code's permission modes, as its own picker words them; bypassing checks stays in the terminal
export const MODES = [
  { mode: "auto", label: "Auto", hint: "Claude handles permission decisions" },
  { mode: "manual", label: "Manual", hint: "Always ask before making changes" },
  { mode: "acceptEdits", label: "Accept edits", hint: "Automatically accept all file edits" },
  { mode: "plan", label: "Plan", hint: "Create a plan before making changes" },
] as const;
// the CLI reports Manual by its older name
export const modeOf = (mode: string | null) => MODES.find((m) => m.mode === (mode === "default" ? "manual" : mode)) ?? null;

export function modesFor(state: RunState): ModeChoice[] {
  if (state.capabilities?.modes === false) return [];
  if (state.modes) return state.modes;
  if (state.provider && state.provider !== "claude") return [];
  return MODES.map(({ mode, label, hint }) => ({ value: mode, label, description: hint }));
}

export function modeFor(state: RunState, choices: ModeChoice[]): ModeChoice | undefined {
  const value = state.provider && state.provider !== "claude" ? state.mode : modeOf(state.mode)?.mode;
  return choices.find((m) => m.value === value);
}
// the offered model a run's model id stands for
export const modelOf = (s: Pick<RunState, "model" | "models">): ModelChoice | null => {
  // before its first turn a run hasn't said its model: it runs the provider's default
  const model = s.model ?? s.models?.find((m) => m.value === "default")?.resolved ?? null;
  return model ? findModel({ model, models: s.models }) : null;
};
const findModel = (s: Pick<RunState, "model" | "models">) =>
  s.models?.find((m) => m.value === s.model) ??
    // a resolved id names its model rather than the "default" alias pointing at it
    s.models?.find((m) => m.resolved === s.model && m.value !== "default") ??
    s.models?.find((m) => m.resolved === s.model) ?? null;

export type P = Record<string, unknown>;
const STATUSES: RunStatus[] = ["starting", "ready", "busy", "interrupting", "stopped", "failed"];

// The server's reducer, replayed on the client: what one event changes in the run's state.
export function applyEvent(s: RunState, kind: string, p: P): RunState {
  switch (kind) {
    case "run.state": {
      const status = STATUSES.includes(p.status as RunStatus) ? p.status as RunStatus : "starting";
      return { ...s, status, error: typeof p.error === "string" ? p.error : s.error };
    }
    case "run.info":
      return {
        ...s,
        sessionId: typeof p.sessionId === "string" ? p.sessionId : s.sessionId,
        model: typeof p.model === "string" ? p.model : s.model,
        mode: typeof p.mode === "string" ? p.mode : s.mode,
        effort: typeof p.effort === "string" ? p.effort : s.effort,
        models: Array.isArray(p.models) ? p.models as ModelChoice[] : s.models,
        modes: Array.isArray(p.modes) ? p.modes as ModeChoice[] : s.modes,
        commands: Array.isArray(p.commands) ? p.commands as CommandChoice[] : s.commands,
        capabilities: p.capabilities && typeof p.capabilities === "object" ? p.capabilities as RunCapabilities : s.capabilities,
      };
    case "turn.started":
      return { ...s, turn: s.turn + 1, status: "busy", partial: "" };
    case "turn.finished":
      return { ...s, status: "ready", partial: "" };
    case "item.delta":
      return { ...s, partial: s.partial + (typeof p.text === "string" ? p.text : "") };
    case "item.completed":
      return { ...s, items: [...s.items, p as HistoryItem], partial: p.kind === "assistant" ? "" : s.partial };
    case "relay.state":
      return { ...s, relay: p.on === true, relayError: typeof p.error === "string" ? p.error : null };
    case "move.state":
      return { ...s, move: (p.move ?? null) as RunMove | null };
    case "inbox.queued":
      return { ...s, queued: (s.queued ?? 0) + 1 };
    case "inbox.delivered":
      return { ...s, queued: Math.max(0, (s.queued ?? 0) - 1) };
    case "interaction.requested":
      return { ...s, interactions: [...s.interactions, p as Interaction] };
    case "interaction.resolved":
    case "interaction.cancelled":
      return { ...s, interactions: s.interactions.filter((i) => i.requestId !== p.requestId) };
    default:
      return s;
  }
}

