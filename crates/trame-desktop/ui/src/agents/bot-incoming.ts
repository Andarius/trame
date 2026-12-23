// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { fmtSeconds, runLabel, runSeconds } from "./bot-stats.ts";
import type { BotEvent, Decision, EventSource } from "./bot-types.ts";

export const DECISIONS: Decision[] = ["started", "ignored", "rejected", "duplicate", "skipped"];
export const EVENT_SOURCES: EventSource[] = ["slack", "webhook", "hook", "schedule", "app"];
export type EventFilter = { decision: Decision | null; source: EventSource | null };

export const keepEvent = (f: EventFilter) => (e: Pick<BotEvent, "decision" | "source">) =>
  (!f.decision || e.decision === f.decision) && (!f.source || e.source === f.source);

const tally = <K extends string>(keys: K[], of: K[]) =>
  Object.fromEntries(keys.map((k) => [k, of.filter((o) => o === k).length])) as Record<K, number>;

// The rail's counts: each list counts what the other list's choice leaves.
export function facetCounts(events: Pick<BotEvent, "decision" | "source">[], f: EventFilter) {
  const bySource = events.filter(keepEvent({ decision: null, source: f.source }));
  const byDecision = events.filter(keepEvent({ decision: f.decision, source: null }));
  return {
    decisions: tally(DECISIONS, bySource.map((e) => e.decision)),
    allDecisions: bySource.length,
    sources: tally(EVENT_SOURCES, byDecision.map((e) => e.source)),
    allSources: byDecision.length,
  };
}

type Ran = Pick<BotEvent, "decision" | "reason" | "runId" | "startedAt" | "endedAt" | "outcome" | "live" | "needsYou">;
// What a row says of its event: its run's state and time, or why nothing started.
export function eventState(e: Ran): string {
  if (e.decision !== "started") return e.reason ?? e.decision;
  // a run whose record is gone, as after its bot's history was cleared
  if (!e.startedAt) return "started";
  const took = fmtSeconds(runSeconds({ startedAt: e.startedAt, endedAt: e.endedAt }));
  return `${runLabel(e)}${took ? ` · ${took}` : ""}`;
}

const TIME = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const DAY = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });
// "14:47" today, "22 Dec 14:47" before
export function eventTime(iso: string, now = new Date()): string {
  const at = new Date(iso);
  const time = TIME.format(at);
  return at.toDateString() === now.toDateString() ? time : `${DAY.format(at)} ${time}`;
}
