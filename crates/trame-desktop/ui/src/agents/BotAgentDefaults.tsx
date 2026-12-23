// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { type ReactNode, useState } from "react";
import { Check, Search } from "lucide-react";
import { AgentIcon } from "../term/controls";
import { Pill, Prose } from "../ui/ui";
import { MODES, PROVIDER_LABEL } from "./agent-run";
import { isAcp } from "./agent-run-state.ts";
import {
  type AgentDefault,
  type AgentDefaults,
  effortsFor,
  type KnownModels,
  modelLabel,
  modelRows,
  pickModel,
} from "./bot-agent-defaults.ts";
import { type Agent, AGENTS } from "./bot-types.ts";
import { Glyph } from "./bot-faces.tsx";
import { Button, Field, SegToggle, TextInput, timeAgo } from "./bot-ui.tsx";

const cap = (effort: string) => effort ? effort[0].toUpperCase() + effort.slice(1) : "Not set";
export const MODE_OPTIONS = MODES.map((m) => ({
  value: m.mode as string,
  label: (
    <span className="flex flex-row items-center gap-1.5">
      <Glyph name={m.mode} />
      {m.label}
    </span>
  ),
}));
// the agents whose models take an effort
const TAKES_EFFORT: ReadonlySet<Agent> = new Set(["claude", "codex"]);
const icon = (agent: Agent, size = 14) => <AgentIcon a={{ harness: agent, icon: null }} size={size} />;

// The model and effort each agent starts the bot's runs on: every agent in the rail, one edited at a time.
// `saved` is what the bot keeps now, to tell a saved model its list lost from an ID just typed.
export function BotAgentDefaults({ provider, onProvider, defaults, onDefaults, saved, mode, onMode, known }: {
  provider: Agent;
  onProvider: (agent: Agent) => void;
  defaults: AgentDefaults;
  onDefaults: (defaults: AgentDefaults) => void;
  saved: AgentDefaults;
  mode: string;
  onMode: (mode: string) => void;
  known: KnownModels | null;
}) {
  const [shown, setShown] = useState<Agent>(provider);
  const [query, setQuery] = useState("");
  const models = (agent: Agent) => known?.[agent]?.models ?? [];
  const show = (agent: Agent) => (setShown(agent), setQuery(""));
  const set = (next: AgentDefault) => onDefaults({ ...defaults, [shown]: next });
  const current = defaults[shown];
  const list = models(shown);
  const seen = known?.[shown]?.seenAt;
  // nothing is said of a list before the lists are read
  const loading = known === null;
  const levels = effortsFor(list, current.model);
  // an effort set elsewhere (an import) stays shown, so it can be cleared
  const efforts = current.effort && !levels.includes(current.effort) ? [...levels, current.effort] : levels;
  const unlisted = (agent: Agent) => !!defaults[agent].model && models(agent).length > 0 && !models(agent).some((m) => m.value === defaults[agent].model);
  // why an agent has no effort to pick
  const noEffort = loading ? "" : !seen && TAKES_EFFORT.has(shown) ? `Its efforts show once ${PROVIDER_LABEL[shown]} has run on this machine.` : "No separate effort setting.";

  const railNote = (agent: Agent): ReactNode => {
    const d = defaults[agent];
    if (unlisted(agent)) {
      return <span className="truncate text-[10.5px] text-wait">{d.model === saved[agent].model ? "● Saved · no longer listed" : "● Not in its list"}</span>;
    }
    const takes = effortsFor(models(agent), d.model).length > 0;
    const effort = d.effort ? `${cap(d.effort)} effort` : takes ? "Effort not set" : loading ? "" : known[agent] ? "No effort setting" : "No sessions on this machine";
    const withMode = agent === "claude" && provider === "claude" ? `${effort} · ${MODES.find((m) => m.mode === mode)?.label ?? mode}` : effort;
    return <span className="truncate text-[10.5px] text-ink-muted">{withMode}</span>;
  };

  return (
    <div id="bot-agent-defaults" className="flex flex-col gap-2.5">
      <div className="flex flex-row flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <span className="text-[14px] font-semibold text-ink">Run defaults</span>
        <Prose className="text-[11.5px] text-ink-muted">
          A run uses the default agent, or the one it asks for: Run now, or a Slack tag like `[agent=codex]`.
        </Prose>
      </div>
      <div className="flex min-h-[452px] flex-row items-stretch overflow-hidden rounded-[10px] border border-line">
        <div className="flex w-[264px] shrink-0 flex-col border-r border-line bg-canvas">
          <div className="flex flex-row items-center justify-between border-b border-line px-3 py-2 text-[10px] font-medium tracking-[0.8px] text-ink-muted">
            <span>AGENT</span>
            <span>LIST SEEN</span>
          </div>
          {AGENTS.map((agent) => (
            <button
              key={agent}
              id={`bot-defaults-agent-${agent}`}
              type="button"
              aria-pressed={agent === shown}
              onClick={() => show(agent)}
              className={`relative flex flex-row items-start gap-2 border-b border-line px-3 py-2.5 text-left ${agent === shown ? "bg-panel" : "hover:bg-hover"}`}
            >
              {agent === shown && <span className="absolute inset-y-0 left-0 w-[2px] bg-copper" />}
              <span className="flex flex-row pt-0.5">{icon(agent)}</span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex flex-row items-center gap-1.5">
                  <span className="truncate text-[12.5px] font-medium text-ink">{PROVIDER_LABEL[agent]}</span>
                  {agent === provider && <Pill tone="copper">Default</Pill>}
                </span>
                <span className={`truncate text-ink-soft ${defaults[agent].model && modelLabel(models(agent), defaults[agent].model) === defaults[agent].model ? "font-mono text-[11px]" : "text-[11.5px]"}`}>
                  {modelLabel(models(agent), defaults[agent].model)}
                </span>
                {railNote(agent)}
              </span>
              <span className="shrink-0 whitespace-nowrap pt-0.5 text-[10.5px] text-ink-muted">{loading ? "" : known[agent] ? timeAgo(known[agent].seenAt) : "never"}</span>
            </button>
          ))}
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-3 p-4">
          <div className="flex flex-row items-center gap-2">
            {icon(shown, 16)}
            <span className="min-w-0 flex-1 truncate text-[14px] font-semibold text-ink">{PROVIDER_LABEL[shown]}</span>
            {shown === provider
              ? (
                <span className="flex flex-row items-center gap-1 text-[11.5px] text-copper">
                  <Check size={12} />
                  Default agent
                </span>
              )
              : <Button id="bot-defaults-make-default" size="sm" onClick={() => onProvider(shown)}>Make default</Button>}
          </div>
          <Field label="MODEL" hint={loading ? undefined : seen ? `Last session on this machine · ${timeAgo(seen)}` : "No model list yet"} group>
            <div className="relative flex flex-row items-center">
              <span className="absolute left-2.5 flex flex-row text-ink-muted"><Search size={12} /></span>
              <TextInput
                id="bot-defaults-model"
                className="pl-7"
                value={query}
                placeholder={list.length ? "Filter models or enter an exact model ID" : "Enter a model ID as provider/id"}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            <div className="flex max-h-[204px] flex-col gap-px overflow-y-auto rounded-lg border border-line p-1">
              {modelRows(list, current.model, query).map((row) => {
                const on = row.kind !== "typed" && row.value === current.model;
                return (
                  <button
                    key={`${row.kind}:${row.value}`}
                    id={`bot-defaults-model-${row.kind === "typed" ? "typed" : row.value || "unset"}`}
                    type="button"
                    aria-pressed={on}
                    onClick={() => (set(pickModel(current, list, row.value)), setQuery(""))}
                    className={`flex flex-row items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-hover ${on ? "bg-tab-active" : ""}`}
                  >
                    <span className={`min-w-0 flex-1 truncate ${row.kind === "unlisted" || row.label === row.value ? "font-mono text-[11.5px]" : "text-[12px]"} ${on ? "text-ink" : "text-ink-soft"}`}>
                      {row.label}
                    </span>
                    <span className={`max-w-[55%] shrink-0 truncate text-[10.5px] ${row.kind === "unlisted" ? "text-wait" : "text-ink-muted"}`}>
                      {row.kind === "unlisted" && list.length > 0 && row.value === saved[shown].model ? "Saved · no longer listed" : row.note}
                    </span>
                    <span className="flex w-3 shrink-0 flex-row text-copper">{on && <Check size={12} />}</span>
                  </button>
                );
              })}
            </div>
            {unlisted(shown) && (
              <span className="text-[11px] text-ink-muted">
                {isAcp(shown)
                  ? `${PROVIDER_LABEL[shown]} only takes a model it lists: its runs start on its own choice. Pick a listed model to replace it.`
                  : "This ID is still requested. Pick a listed model to replace it."}
              </span>
            )}
            {!loading && !seen && (
              <span className="text-[11px] text-ink-muted">
                {`No session of ${PROVIDER_LABEL[shown]} on this machine yet. Enter a model ID now, or leave it unset: its list shows here after its first run.`}
              </span>
            )}
          </Field>
          <Field label="EFFORT" hint={efforts.length && current.model ? modelLabel(list, current.model) : undefined} group>
            {efforts.length > 0
              ? (
                <div className="flex flex-row flex-wrap gap-1">
                  <SegToggle
                    size="md"
                    options={["", ...efforts].map((e) => ({ value: e, label: cap(e), id: `bot-defaults-effort-${e || "unset"}` }))}
                    value={current.effort}
                    onChange={(effort) => set({ ...current, effort })}
                  />
                </div>
              )
              : <span className="text-[11.5px] text-ink-muted">{noEffort}</span>}
          </Field>
          {shown === "claude" && provider === "claude" && (
            <Field label="DEFAULT MODE" hint={MODES.find((m) => m.mode === mode)?.hint} group>
              <div className="flex flex-row flex-wrap gap-1">
                <SegToggle size="md" options={MODE_OPTIONS} value={mode} onChange={onMode} />
              </div>
            </Field>
          )}
        </div>
      </div>
    </div>
  );
}
