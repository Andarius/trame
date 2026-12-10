// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/agents/agents.tsx at v0.37.0 (licenses/trame-MIT.txt).
import { createContext, useEffect, useState } from "react";
import { getSettings, type AgentPresenceSettings, type LiveAgent } from "../api";
import { Elapsed } from "../app/WorkingNow";
import { PresenceDot } from "../term/controls";
import { LiveRing } from "../ui/icons";
import { AgentLine } from "./agent-line";
import { subscribePresenceSettings, type Live } from "./presence";

type LiveState = Live["state"];

// the live agents and the presence settings, for the todos they work on
export const LiveTodos = createContext<{ live: Live[]; cfg: AgentPresenceSettings | null }>({ live: [], cfg: null });

/** The presence settings, as saved and as Settings edits them. */
export function usePresenceSettings() {
  const [cfg, setCfg] = useState<AgentPresenceSettings | null>(null);
  useEffect(() => {
    let active = true;
    getSettings().then(({ agentPresence }) => active && agentPresence && setCfg(agentPresence)).catch(() => {});
    const off = subscribePresenceSettings(setCfg);
    return () => {
      active = false;
      off();
    };
  }, []);
  return cfg;
}

export const worksOn = (a: LiveAgent, blockId: string) =>
  a.block_id ? a.block_id === blockId : a.links.some((l) => l.block_id === blockId);

export const liveRowCls = (state: LiveState, cfg: AgentPresenceSettings) =>
  cfg.tint ? (state === "working" ? "rounded-md bg-live/[0.07]" : "rounded-md bg-wait/[0.09]") : "";

// the todo's checkbox: a spinning ring while it works, dashed while it waits
export function LiveCheck({ state, cfg }: { state: LiveState; cfg: AgentPresenceSettings }) {
  if (cfg.marker === "ring" && state === "working") return <LiveRing size={12} spin={cfg.motion} />;
  const ring = cfg.marker !== "ring" ? "border-copper" : "border-dashed border-wait";
  return <span className={`h-3 w-3 shrink-0 rounded-full border-[1.5px] ${ring}`} />;
}

export function LiveRail({ state, cfg }: { state: LiveState; cfg: AgentPresenceSettings }) {
  if (cfg.marker !== "rail") return null;
  const tone = state === "waiting" ? "bg-wait" : "bg-live";
  return <span className={`absolute bottom-1.5 left-2.5 top-1.5 w-[3px] rounded-full ${tone} ${state === "working" && cfg.motion ? "animate-pulse" : ""}`} />;
}

// the step (or the agent's question) first, then who, model and numbers
export function LiveLine({ a, state, cfg, hover }: Live & { cfg: AgentPresenceSettings; hover?: boolean }) {
  if (cfg.activity === "off" || (cfg.activity === "hover" && !hover)) return null;
  const f = cfg.fields;
  const what = f.step ? (state === "waiting" ? a.question && `asks: “${a.question}”` : a.step) : null;
  return (
    <div className="flex flex-col pb-1 [overflow-wrap:anywhere]">
      {what && <span className={`text-[12px] text-ink-soft ${state === "waiting" ? "italic" : ""}`}>{what}</span>}
      <AgentLine agent={f.harness ? a.harness : null} name={f.harness ? a.name : null} icon={a.icon}
        provider={f.provider ? a.provider : null} model={f.model ? a.model : null} tokens={f.tokens ? a.tokens : null} contextMax={a.context_max}
        when={state === "working" ? ago(Date.now() - a.at) : undefined} />
    </div>
  );
}

export function LiveTrail({ a, state, cfg }: Live & { cfg: AgentPresenceSettings }) {
  return (
    <span className="mt-1 flex shrink-0 flex-row items-center gap-1.5" title={`${a.name ?? a.harness} · ${a.session_title}`}>
      {cfg.chip && (
        <span className={`inline-flex flex-row items-center gap-1.5 rounded-md border px-1.5 py-0.5 text-[11px] leading-none text-ink-soft ${state === "working" ? "border-live/60" : "border-wait/70"}`}>
          <PresenceDot state={state} className={cfg.motion ? "animate-pulse" : ""} />
          <span className="font-semibold text-ink">{state === "working" ? "working" : "needs you"}</span>
        </span>
      )}
      {cfg.timer && (
        <span className="inline-flex flex-row items-center gap-1 rounded-full border border-chipline/60 px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums text-ink-soft">
          <PresenceDot state={state} />
          <Elapsed since={a.since} state={state} />
        </span>
      )}
    </span>
  );
}

function ago(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  return `${Math.round(s / 3600)}h ago`;
}
