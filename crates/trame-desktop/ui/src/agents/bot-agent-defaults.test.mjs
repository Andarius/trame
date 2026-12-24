import test from "node:test";
import assert from "node:assert/strict";
import { effortsFor, formDefaults, modelLabel, modelRows, pickModel, sameDefaults, storedDefaults } from "./bot-agent-defaults.ts";

const levels = ["low", "medium", "high"];
const claude = [
  { value: "default", label: "Default (recommended)", efforts: [...levels, "max"] },
  { value: "sonnet", label: "Sonnet", efforts: levels },
  { value: "haiku", label: "Haiku", efforts: null },
];
const codex = [{ value: "gpt-a", label: "gpt-a", efforts: levels }, { value: "gpt-b", label: "gpt-b", efforts: ["low"] }];

test("a model's efforts are its own, the default model's when unset, else any the agent takes", () => {
  for (const [name, models, model, want] of [
    ["the picked model's", claude, "sonnet", levels],
    ["none for a model without effort", claude, "haiku", []],
    ["the default model's when unset", claude, "", [...levels, "max"]],
    ["any, for a list without a default entry", codex, "", levels],
    ["any, for an ID its list does not have", codex, "gpt-z", levels],
    ["none before the agent ever ran", [], "x/y", []],
  ]) assert.deepEqual(effortsFor(models, model), want, name);
});

test("picking a model keeps the effort only when the model takes it", () => {
  assert.deepEqual(pickModel({ model: "gpt-a", effort: "high" }, codex, "gpt-b"), { model: "gpt-b", effort: "" });
  assert.deepEqual(pickModel({ model: "gpt-b", effort: "low" }, codex, "gpt-a"), { model: "gpt-a", effort: "low" });
});

test("the model rows: not set, a picked model its list lost, the filtered list, then the typed ID", () => {
  const values = (rows) => rows.map((r) => `${r.kind}:${r.value}`);
  for (const [name, models, picked, query, want] of [
    ["the whole list", codex, "gpt-a", "", ["unset:", "listed:gpt-a", "listed:gpt-b"]],
    ["a saved model no longer listed stays", codex, "gpt-old", "", ["unset:", "unlisted:gpt-old", "listed:gpt-a", "listed:gpt-b"]],
    ["a filter by id or label, the text still offered as an ID", claude, "", "SONN", ["unset:", "listed:sonnet", "typed:SONN"]],
    ["an exact ID the list lacks is offered", codex, "", "zai/glm", ["unset:", "typed:zai/glm"]],
    ["a listed ID is not offered twice", codex, "", "gpt-b", ["unset:", "listed:gpt-b"]],
    ["an ID the backend would refuse is not offered", codex, "", "no spaces", ["unset:"]],
    ["without a list, only what is typed", [], "", "openrouter/x", ["unset:", "typed:openrouter/x"]],
  ]) assert.deepEqual(values(modelRows(models, picked, query)), want, name);
});

test("an alias shows its version and what it resolves to", () => {
  const alias = { value: "opus", label: "Opus", resolved: "claude-opus-5-6", description: "Opus 5.6 · For complex work" };
  const named = { value: "claude-opus-5-5", label: "Opus 5.5", resolved: "claude-opus-5-5", description: "Opus 5.5 · Earlier" };
  const rows = modelRows([alias, named], "", "").slice(1).map((r) => [r.label, r.note]);
  assert.deepEqual(rows, [["Opus 5.6", "opus → claude-opus-5-6"], ["Opus 5.5", "claude-opus-5-5"]]);
  assert.equal(modelLabel([alias], "opus"), "Opus 5.6");
});

test("the form's defaults round-trip what the backend keeps", () => {
  const form = formDefaults({ codex: { model: "gpt-a", effort: null } });
  assert.deepEqual(form.codex, { model: "gpt-a", effort: "" });
  assert.deepEqual(form.pi, { model: "", effort: "" });
  assert.deepEqual(storedDefaults(form).codex, { model: "gpt-a", effort: null });
  assert.equal(sameDefaults(form, formDefaults({ codex: { model: "gpt-a", effort: "high" } })), false);
  assert.equal(sameDefaults(form, formDefaults({ codex: { model: "gpt-a", effort: null } })), true);
});
