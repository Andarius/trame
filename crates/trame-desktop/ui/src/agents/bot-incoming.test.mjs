import test from "node:test";
import assert from "node:assert/strict";
import { eventState, facetCounts } from "./bot-incoming.ts";

const events = [
  { source: "slack", decision: "started" },
  { source: "slack", decision: "ignored" },
  { source: "webhook", decision: "started" },
  { source: "webhook", decision: "duplicate" },
  { source: "hook", decision: "rejected" },
];
for (const [id, filter, decisions, sources] of [
  ["no choice", { decision: null, source: null }, [5, 2, 1, 1, 1, 0], [5, 2, 2, 1, 0, 0]],
  ["a source narrows the decisions only", { decision: null, source: "slack" }, [2, 1, 1, 0, 0, 0], [5, 2, 2, 1, 0, 0]],
  ["a decision narrows the sources only", { decision: "started", source: null }, [5, 2, 1, 1, 1, 0], [2, 1, 1, 0, 0, 0]],
  ["both", { decision: "started", source: "webhook" }, [2, 1, 0, 0, 1, 0], [2, 1, 1, 0, 0, 0]],
]) {
  test(`facetCounts: ${id}`, () => {
    const c = facetCounts(events, filter);
    assert.deepEqual([c.allDecisions, ...Object.values(c.decisions)], decisions);
    assert.deepEqual([c.allSources, ...Object.values(c.sources)], sources);
  });
}

const ran = { decision: "started", reason: null, runId: "r1", startedAt: "2026-12-23T14:47:00Z", endedAt: null, outcome: null, live: true, needsYou: false };
for (const [id, event, expected] of [
  ["a run still working", ran, "working"],
  ["a finished run, with its time", { ...ran, live: false, endedAt: "2026-12-23T14:48:12Z", outcome: "success" }, "finished · 1 min"],
  ["a run waiting on a person", { ...ran, needsYou: true }, "needs you"],
  ["a run whose record is gone", { ...ran, startedAt: null, live: false }, "started"],
  ["nothing started: the reason", { ...ran, decision: "ignored", runId: null, reason: "branch filter" }, "branch filter"],
  ["nothing started, no reason kept", { ...ran, decision: "duplicate", runId: null }, "duplicate"],
]) test(`eventState: ${id}`, () => assert.equal(eventState(event), expected));
