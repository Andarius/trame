// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { useEffect, useState } from "react";
import type { RemoteControl } from "../api";

export const FLEET_POLL_MS = 5_000;
export type RemoteAgent = {
  id: string;
  // "run": an Agent View run; absent: an agent in a shell
  kind?: "run";
  agent?: string;
  name?: string;
  title?: string;
  waiting?: string;
  card?: string;
  project?: string;
  busy?: boolean;
  done?: boolean;
  asleep?: boolean;
};
// `control`: what the machine lets this user's other machines do with its agent view runs
export type Device = {
  device: string;
  label: string;
  kind?: "laptop" | "desktop" | "server";
  control?: RemoteControl;
  at: number;
  agents: RemoteAgent[];
};
let fleetUnavailable = false;
async function termFleet(): Promise<Device[] | null> {
  if (fleetUnavailable) return null;
  const response = await fetch("/api/fleet");
  if (response.status === 404) {
    // The pinned backend predates the fleet route.
    fleetUnavailable = true;
    return null;
  }
  if (!response.ok) throw new Error(`fleet: ${response.status}`);
  const devices: unknown = await response.json();
  return Array.isArray(devices) ? devices : [];
}

export function usePolledItems<T>(load: () => Promise<T[] | null>, interval: number, enabled = true) {
  const [items, setItems] = useState<T[]>([]);
  useEffect(() => {
    if (!enabled) {
      setItems((previous) => previous.length ? [] : previous);
      return;
    }
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await load();
        if (next === null) return;
        if (active) {
          const key = JSON.stringify(next);
          setItems((previous) => JSON.stringify(previous) === key ? previous : next);
        }
      } catch { /* Keep the previous list until the next poll. */ }
      if (active) timer = setTimeout(poll, interval);
    };
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [load, interval, enabled]);
  return items;
}

// the user's other machines running Trame now, with their agents
export const useFleet = () => usePolledItems(termFleet, FLEET_POLL_MS);
