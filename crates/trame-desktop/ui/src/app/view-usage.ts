// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { useEffect } from "react";
import { postViewUsage, type ViewUsageEvent } from "../api";
import { localDay, routeToViews, type RouteState } from "./view-usage-model";

const IDLE_MS = 120_000;
const HEARTBEAT_MS = 30_000;
const MAX_TICK_MS = 60_000;
const FLUSH_DELAY_MS = 2_000;
const MAX_QUEUE = 200;

let enabled = false;
let primary: string[] = [];
const subCounts = new Map<string, number>();
let activeSet = new Set<string>();
let lastTick = Date.now();
let lastActivity = Date.now();
let queue: ViewUsageEvent[] = [];
let flushTimer: ReturnType<typeof setTimeout> | undefined;
let heartbeat: ReturnType<typeof setInterval> | undefined;

function currentSet(): Set<string> {
  const next = new Set<string>(primary);
  for (const [id, count] of subCounts) {
    if (count > 0) next.add(id);
  }
  return next;
}

function pushEvent(ev: ViewUsageEvent) {
  queue.push(ev);
  if (queue.length > MAX_QUEUE) queue = queue.slice(-MAX_QUEUE);
}

function creditDwell(now: number) {
  const delta = now - lastTick;
  lastTick = now;
  if (!enabled || activeSet.size === 0) return;
  if (delta <= 0 || delta > MAX_TICK_MS) return;
  if (now - lastActivity > IDLE_MS) return;
  const at = new Date(now).toISOString();
  const day = localDay(new Date(now));
  for (const view of activeSet) {
    pushEvent({ view, kind: "dwell", ms: delta, at, day });
  }
}

function scheduleFlush() {
  if (flushTimer !== undefined) return;
  flushTimer = setTimeout(() => {
    flushTimer = undefined;
    void flushViewUsage();
  }, FLUSH_DELAY_MS);
}

function reconcile() {
  const now = Date.now();
  creditDwell(now);
  const next = enabled ? currentSet() : new Set<string>();
  const at = new Date(now).toISOString();
  const day = localDay(new Date(now));
  let entered = false;
  for (const view of next) {
    if (!activeSet.has(view)) {
      pushEvent({ view, kind: "visit", at, day });
      entered = true;
    }
  }
  activeSet = next;
  if (entered || queue.length > 0) scheduleFlush();
}

function ensureHeartbeat() {
  if (heartbeat !== undefined) return;
  heartbeat = setInterval(() => {
    creditDwell(Date.now());
    if (queue.length > 0) void flushViewUsage();
  }, HEARTBEAT_MS);
}

export function touchViewActivity() {
  const now = Date.now();
  if (now - lastActivity >= 1000) lastActivity = now;
}

export function setViewUsageEnabled(next: boolean) {
  if (enabled === next) return;
  enabled = next;
  lastTick = Date.now();
  lastActivity = Date.now();
  if (enabled) ensureHeartbeat();
  reconcile();
}

export function setPrimaryViews(ids: string[]) {
  primary = ids;
  reconcile();
}

export function recordViewVisit(id: string) {
  if (!enabled || !id) return;
  const now = new Date();
  pushEvent({ view: id, kind: "visit", at: now.toISOString(), day: localDay(now) });
  scheduleFlush();
}

export async function flushViewUsage(): Promise<void> {
  if (flushTimer !== undefined) {
    clearTimeout(flushTimer);
    flushTimer = undefined;
  }
  creditDwell(Date.now());
  if (queue.length === 0) return;
  const batch = queue;
  queue = [];
  try {
    await postViewUsage(batch);
  } catch {
    queue = [...batch, ...queue].slice(-MAX_QUEUE);
  }
}

/** Tracks primary route + agents/bots/due state from App.tsx. */
export function useTrackPrimaryViews(state: RouteState, track: boolean) {
  const ids = routeToViews(state);
  const key = ids.join("\0");
  useEffect(() => {
    setViewUsageEnabled(track);
  }, [track]);
  useEffect(() => {
    setPrimaryViews(key ? key.split("\0") : []);
  }, [key]);
  useEffect(() => () => {
    setPrimaryViews([]);
  }, []);
}

/** Tracks an active sub-view (tab, panel, deep view) while mounted and active. */
export function useTrackSubView(id: string | null, active = true) {
  const tracked = active && id ? id : null;
  useEffect(() => {
    if (!tracked) return;
    subCounts.set(tracked, (subCounts.get(tracked) ?? 0) + 1);
    reconcile();
    return () => {
      const next = (subCounts.get(tracked) ?? 1) - 1;
      if (next <= 0) subCounts.delete(tracked);
      else subCounts.set(tracked, next);
      reconcile();
    };
  }, [tracked]);
}
