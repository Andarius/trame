// Adapted from Trame app/web/src/agents/agent-run-state_test.ts (licenses/trame-MIT.txt).
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyEvent, modeFor, modelOf, modesFor } from "./agent-run-state.ts";

const empty = {
  status: "ready",
  cwd: "/w/acme",
  sessionId: "s",
  model: null,
  mode: "default",
  turn: 0,
  items: [],
  droppedItems: 0,
  partial: "",
  error: null,
  interactions: [],
};

test("applyEvent replays a turn the way the server reduces it", () => {
  const events = [
    ["turn.started", {}],
    ["item.completed", { kind: "user", text: "fix it", truncated: false }],
    ["item.delta", { text: "Look" }],
    ["item.delta", { text: "ing" }],
    ["interaction.requested", { requestId: "r1", kind: "permission", tool: "Write", input: {} }],
    ["interaction.requested", { requestId: "r2", kind: "question", tool: "AskUserQuestion", input: {} }],
    ["interaction.resolved", { requestId: "r1", decision: "allow" }],
    ["run.info", { mode: "plan", model: "opus" }],
    ["item.completed", { kind: "assistant", text: "Looking done", truncated: false }],
    ["turn.finished", { outcome: "success" }],
    ["run.state", { status: "failed", error: "boom" }],
  ];
  const states = events.reduce((acc, [k, p]) => [...acc, applyEvent(acc.at(-1), k, p)], [empty]);
  assert.equal(states[4].partial, "Looking");
  assert.equal(states[4].status, "busy");
  assert.deepEqual(states[7].interactions.map((i) => i.requestId), ["r2"]);
  const last = states.at(-1);
  assert.deepEqual([last.status, last.error, last.mode, last.model, last.turn, last.partial], ["failed", "boom", "plan", "opus", 1, ""]);
  assert.deepEqual(last.items.map((i) => i.kind), ["user", "assistant"]);
  assert.equal(applyEvent(empty, "run.state", { status: "nonsense" }).status, "starting");
  const move = { to: "n1", label: "home-server", phase: "sending" };
  const moving = applyEvent(empty, "move.state", { move });
  assert.deepEqual([moving.move, applyEvent(moving, "move.state", { move: null }).move], [move, null]);
});

test("ACP replay uses advertised choices and retains them across partial updates", () => {
  const active = applyEvent({ ...empty, provider: "vibe" }, "run.info", {
    mode: "default",
    modes: [{ value: "default", label: "Ask" }, { value: "plan", label: "Plan first" }],
    model: "mistral-dev",
    models: [{ value: "mistral-dev", label: "Mistral Dev" }],
    commands: [{ name: "review", description: "Review the changes" }],
    capabilities: { modes: true, resume: false, resumeInTerminal: false },
  });
  assert.equal(modeFor(active, modesFor(active))?.label, "Ask");

  const changed = applyEvent(active, "run.info", { mode: "plan" });
  assert.equal(modeFor(changed, modesFor(changed))?.label, "Plan first");
  assert.equal(modelOf(changed)?.label, "Mistral Dev");
  assert.equal(changed.capabilities?.resumeInTerminal, false);
  assert.deepEqual(changed.commands?.map(({ name }) => name), ["review"]);
  assert.deepEqual(applyEvent(changed, "run.info", { commands: [] }).commands, []);
});

test("modelOf names the model a run uses, the CLI default before its first turn", () => {
  const models = [
    { value: "default", resolved: "claude-opus-5-5", label: "Default (recommended)" },
    { value: "opus", resolved: "claude-opus-5-5", label: "Opus 5.5" },
    { value: "sonnet", resolved: "claude-sonnet-5-5", label: "Sonnet 5.5" },
  ];
  assert.deepEqual([null, "claude-opus-5-5", "sonnet", "claude-sonnet-5-5", "unknown"].map((model) => modelOf({ model, models })?.label ?? null),
    ["Opus 5.5", "Opus 5.5", "Sonnet 5.5", "Sonnet 5.5", null]);
});
