// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { useEffect, useState } from "react";
import { getAgentPresence, getSettings, type AgentPresenceSettings, type LiveAgent } from "../api";
import { useRefreshAt } from "../app/clock";

type LiveState = "working" | "waiting";
export type Live = { a: LiveAgent; state: LiveState };
export type AgentPresence = {
  agents: LiveAgent[];
  live: Live[];
  loading: boolean;
  error: string | null;
};

const settingsListeners = new Set<(settings: AgentPresenceSettings) => void>();
export function notifyPresenceSettings(settings: AgentPresenceSettings) {
  for (const listener of settingsListeners) listener(settings);
}
export function subscribePresenceSettings(listener: (settings: AgentPresenceSettings) => void) {
  settingsListeners.add(listener);
  return () => void settingsListeners.delete(listener);
}
const initialPresence: AgentPresence = { agents: [], live: [], loading: true, error: null };

export function useAgentPresence(): AgentPresence {
  const [presence, setPresence] = useState(initialPresence);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let minutes = { working: 2, waiting: 30 };
    let current = initialPresence;
    let agentsKey = "[]";

    function publish(agents: LiveAgent[], error: string | null) {
      const now = Date.now();
      const live = agents.flatMap((a): Live[] => {
        const state = a.state;
        if (state === "idle" || now - a.at > minutes[state] * 60_000) return [];
        return [{ a, state }];
      }).sort((a, b) => (a.state === b.state ? b.a.at - a.a.at : a.state === "waiting" ? -1 : 1));
      const sameLive = live.length === current.live.length && live.every(({ a }, i) => a === current.live[i].a);
      if (agents === current.agents && sameLive && !current.loading && error === current.error) return;
      current = { agents, live: sameLive ? current.live : live, loading: false, error };
      setPresence(current);
    }

    const applySettings = (settings: AgentPresenceSettings) => {
      minutes = { working: settings.liveMinutes, waiting: settings.staleMinutes };
      if (!current.loading) publish(current.agents, current.error);
    };
    settingsListeners.add(applySettings);
    getSettings().then(({ agentPresence }) => {
      if (active && agentPresence) applySettings(agentPresence);
    }).catch(() => {});
    const poll = async () => {
      try {
        const next = await getAgentPresence();
        if (!active) return;
        const key = JSON.stringify(next);
        const agents = key === agentsKey ? current.agents : next;
        agentsKey = key;
        publish(agents, null);
      } catch (error) {
        if (!active) return;
        publish(current.agents, error instanceof Error ? error.message : String(error));
      } finally {
        if (active) {
          timer = setTimeout(poll, 5000);
        }
      }
    };
    void poll();
    return () => {
      settingsListeners.delete(applySettings);
      active = false;
      clearTimeout(timer);
    };
  }, []);

  return presence;
}

function elapsedTime(since: number, now: number) {
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  const [step, unit] = seconds < 60 ? [1, "s"] : seconds < 3600 ? [60, "m"] : seconds < 86_400 ? [3600, "h"] : [86_400, "d"];
  const count = Math.floor(seconds / step);
  return { label: `${count}${unit}`, next: since + (count + 1) * step * 1000 };
}

export function elapsed(since: number, now: number) {
  return elapsedTime(since, now).label;
}

export function ElapsedAge({ since, suffix = "" }: { since: number; suffix?: string }) {
  const { label, next } = elapsedTime(since, Date.now());
  useRefreshAt(next);
  return label + suffix;
}

export function agentName(harness: string) {
  if (harness === "claude" || harness === "claude-code") return "Claude Code";
  if (harness === "codex") return "Codex";
  return harness;
}
