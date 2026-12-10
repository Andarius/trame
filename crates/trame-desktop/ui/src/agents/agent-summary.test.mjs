import assert from "node:assert/strict";
import test from "node:test";
import { fmtDuration, summarizeAgents } from "./agent-summary.ts";

const at = (min) => new Date(Date.UTC(2026, 0, 1, 10, min)).toISOString();
const now = Date.UTC(2026, 0, 1, 12, 0);

test("a joined/left pair counts the time on the card, tokens take the max", () => {
  const [a] = summarizeAgents([
    { at: at(0), kind: "presence", summary: "joined", agent: "claude", agent_name: "api" },
    { at: at(30), kind: "log", summary: "x", agent: "claude", agent_name: "api", tokens: 5, model: "opus" },
    { at: at(60), kind: "presence", summary: "left", agent: "claude", agent_name: "api", tokens: 3 },
  ], [], now);
  assert.deepEqual([a.key, a.ms, a.tokens, a.model], ["api", 3_600_000, 5, "opus"]);
});

test("unnamed entries fold into the single named session of that agent; a human's entry is skipped", () => {
  const out = summarizeAgents([
    { at: at(0), kind: "log", summary: "h" },
    { at: at(1), kind: "log", summary: "old", agent: "claude", cost_usd: 1 },
  ], [{ name: "api", harness: "claude-code", model: null, tokens: null, state: "working" }], now);
  assert.equal(out.length, 1);
  assert.deepEqual([out[0].key, out[0].cost, out[0].state], ["api", 1, "working"]);
});

test("fmtDuration", () => {
  assert.deepEqual([fmtDuration(5 * 60_000), fmtDuration(125 * 60_000)], ["5 min", "2 h 05"]);
});
