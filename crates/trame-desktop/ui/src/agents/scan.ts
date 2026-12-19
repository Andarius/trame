// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/agents/scan.ts (licenses/trame-MIT.txt).

import { useEffect, useSyncExternalStore } from "react";
import { type ClaudeScan, type ClaudeSession, scanClaudeImport, type SessionSource, setClaudeIgnored, setClaudeStarred } from "../api";

// the transcript scan per day range, shared by All sessions, Recent and the New terminal dialog
const scans = new Map<number, ClaudeScan>();
const pending = new Map<number, Promise<ClaudeScan>>();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

export const cachedScan = (days: number) => scans.get(days) ?? null;

// rescans (one request at a time per range); `clear` drops the shown result first
export function loadScan(days: number, clear = false) {
  if (clear && scans.delete(days)) notify();
  let p = pending.get(days);
  if (!p) {
    p = scanClaudeImport(days).then((scan) => {
      if (!Array.isArray(scan.groups)) throw new Error("Transcript scan did not return groups");
      return scan;
    }).finally(() => pending.delete(days));
    pending.set(days, p);
    void p.then((s) => {
      scans.set(days, s);
      notify();
    }, () => {});
  }
  return p;
}

export const subscribeScans = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

// the last scan of `days`, rescanned once per mount
export function useScan(days: number, enabled = true) {
  const scan = useSyncExternalStore(subscribeScans, () => cachedScan(days));
  useEffect(() => { if (enabled) void loadScan(days).catch(() => {}); }, [days, enabled]);
  return scan;
}

// flips a session's star in every cached scan at once, then saves it
export function starSession(s: ClaudeSession, starred: boolean) {
  for (const [days, scan] of scans) {
    const groups = scan.groups.map((g) => ({
      ...g,
      sessions: g.sessions.map((x) => (x.claudeId === s.claudeId ? { ...x, starred } : x)),
    }));
    scans.set(days, { ...scan, groups });
  }
  notify();
  // a failed save comes back with the next scan
  void setClaudeStarred(s.claudeId, starred, s.source).catch(() => {});
}

// archives or unarchives a session across cached scans and persists natively (or in sessionIgnored)
export async function archiveSession(s: { claudeId: string; source: SessionSource }, archived: boolean) {
  let matched = false;
  for (const [days, scan] of scans) {
    const groups = scan.groups.map((g) => ({
      ...g,
      sessions: g.sessions.map((x) => {
        if (x.claudeId !== s.claudeId || x.source !== s.source) return x;
        matched = true;
        return { ...x, ignored: archived };
      }),
    }));
    scans.set(days, { ...scan, groups });
  }
  if (matched) notify();
  try {
    const r = await setClaudeIgnored(s.claudeId, archived, s.source);
    if (!r.ok) throw new Error(`archive: ${r.status}`);
    if (!matched) {
      for (const days of scans.keys()) void loadScan(days).catch(() => {});
    }
  } catch (e) {
    for (const days of scans.keys()) void loadScan(days).catch(() => {});
    throw e;
  }
}
