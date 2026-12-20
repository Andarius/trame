// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { answersFor, emptyDraft, pick, questionsFrom } from "./agent-question.ts";

const prompt = "Where should each section of the right sidebar go?";
const options = (json) => [
  { label: "PRs", description: `Review links\ntrame-question:${json}` },
  { label: "Files", description: "Changed files" },
];
const build = (layout, overrides = {}) => questionsFrom({
  questions: [{ question: prompt, options: options(JSON.stringify({ version: 1, ...layout })), ...overrides }],
})[0];
const table = { type: "table", columns: ["Rule", "Total"], rows: [["Exact", "$81"]] };

test("the published agent example works verbatim and never sends partial placements", () => {
  const skill = readFileSync(new URL("../../../../../skills/trame/SKILL.md", import.meta.url), "utf8");
  const input = JSON.parse(skill.split("```json\n")[1].split("```")[0]);
  const [q] = questionsFrom({ questions: [input] });
  assert.equal(q.options[0].description, "Review links");
  assert.match(input.options[0].description, /trame-question/);
  assert.equal(q.layout.display.type, "annotated");
  assert.deepEqual(q.layout.interaction.zones, ["Pinned", "Collapsed", "Hidden"]);
  const draft = { ...emptyDraft, placements: { 0: "Pinned" }, note: " keep links " };
  assert.equal(answersFor([q], [draft]), undefined);
  const completed = { ...draft, placements: { 0: "Pinned", 1: "Hidden" } };
  assert.deepEqual(JSON.parse(answersFor([q], [completed])[prompt]), {
    type: "zones", items: [{ label: "PRs", zone: "Pinned" }, { label: "Follow-ups", zone: "Hidden" }], note: "keep links",
  });
});

test("Codex keeps the exact question key and can rank in a different order with a note", () => {
  const question = "  Priority? ";
  const q = build({ display: table, interaction: { type: "rank" } }, { id: "q1", question, multiSelect: false });
  assert.deepEqual(q.layout.display, table);
  const draft = pick(q, { ...emptyDraft, note: "compact" }, 1);
  assert.equal(answersFor([q], [draft]), undefined);
  const complete = pick(q, draft, 0);
  assert.deepEqual(JSON.parse(answersFor([q], [complete])[question]), {
    type: "rank", selected: ["Files", "PRs"], note: "compact",
  });
  assert.equal(answersFor([q], [pick(q, complete, 1)]), undefined);
  assert.equal(answersFor([q], []), undefined);
});

test("context can accompany free text or native single and multiple choices", () => {
  const display = { type: "diff", before: "Show all", after: "Compact" };
  const q = build({ display, interaction: { type: "text" } });
  assert.deepEqual(q.layout.display, display);
  const note = { ...emptyDraft, note: "  Neither, please. " };
  assert.deepEqual(answersFor([q], [note]), { [prompt]: "Neither, please." });
  for (const multiSelect of [true, false]) {
    const choice = build({ display }, { multiSelect });
    const draft = pick(choice, pick(choice, emptyDraft, 0), 1);
    const selected = multiSelect ? ["PRs", "Files"] : ["Files"];
    assert.deepEqual(JSON.parse(answersFor([choice], [draft])[prompt]), { type: "choice", selected });
    assert.deepEqual(answersFor([choice], [note]), { [prompt]: "Neither, please." });
  }
});

test("plain batches retain provider text and reject empty or colliding answers", () => {
  const [q, other] = questionsFrom({ questions: [
    { question: prompt, options: [{ label: "PRs" }, { label: "Files" }], multiSelect: true },
    { question: "Why?", options: null },
  ] });
  const draft = pick(q, pick(q, { ...emptyDraft, note: "and tasks" }, 0), 1);
  assert.equal(answersFor([q, other], [draft]), undefined);
  assert.deepEqual(answersFor([q, other], [draft, { ...emptyDraft, note: "fast" }]), {
    [prompt]: "PRs, Files, and tasks", "Why?": "fast",
  });
  assert.equal(answersFor([q, q], [draft, draft]), undefined);
  assert.equal(answersFor([], []), undefined);
});

test("untrusted or unsupported layouts fall back to ordinary options", () => {
  for (const json of [
    "{", "null", '{"version":2,"display":{}}', '{"version":1,"interaction":{"type":"submit"}}',
    JSON.stringify({ version: 1, display: { type: "html", html: "<button>" } }),
    JSON.stringify({ version: 1, display: { ...table, rows: [["one cell"]] } }),
    JSON.stringify({ version: 1, display: { ...table, rows: Array(9).fill(table.rows[0]) } }),
    JSON.stringify({ version: 1, display: table, command: "untrusted" }),
    JSON.stringify({ version: 1, interaction: { type: "zones", zones: ["A", "A"] } }),
    JSON.stringify({ version: 1, display: table }) + " ".repeat(4096),
  ]) {
    const [q] = questionsFrom({ questions: [{ question: prompt, options: options(json) }] });
    assert.equal(q.layout, undefined);
    assert.equal(q.options[0].description, "Review links");
    assert.deepEqual(answersFor([q], [pick(q, emptyDraft, 0)]), { [prompt]: "PRs" });
  }
  const duplicate = options(JSON.stringify({ version: 1, display: table }));
  duplicate[1].label = "PRs";
  assert.equal(build({}, { options: duplicate }).layout, undefined);
});
