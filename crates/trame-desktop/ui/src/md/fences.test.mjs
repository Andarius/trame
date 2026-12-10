import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCards } from "./cards.ts";
import { tokenizeCode } from "./code-tokens.ts";
import { answerDecision, parseDecision } from "./decision.ts";
import { edgeGeometry, parseGraph } from "./graph.ts";

test("card colors are recognized only after a label", () => {
  assert.deepEqual(parseCards("// total\n42 | runs | green\n3 | red\n14 | build | minutes\n9 | JavaScript | constructor"), [
    { value: "42", label: "runs", color: "green" },
    { value: "3", label: "red", color: null },
    { value: "14", label: "build | minutes", color: null },
    { value: "9", label: "JavaScript | constructor", color: null },
  ]);
});

test("decision options preserve labels and answer writes preserve question, recommendation, and due date", () => {
  const source = "Choose a region\nEU | primary | Recommended\nUS\n{{trame:ask=@lea}} {{trame:due=2026-11-27}}";
  const decision = parseDecision(source);
  assert.deepEqual(decision.options, [
    { label: "EU | primary", recommended: true },
    { label: "US", recommended: false },
  ]);
  const answered = answerDecision(source, decision.options[0].label, "lea", "2026-11-26");
  const reparsed = parseDecision(answered);
  assert.equal(reparsed.question, decision.question);
  assert.deepEqual(reparsed.options, decision.options);
  assert.deepEqual(reparsed.answers, ["EU | primary"]);
  assert.deepEqual(reparsed.marks, {
    ask: "@lea", due: "2026-11-27", answer: "EU | primary", answered_by: "lea", completed_at: "2026-11-26",
  });
  assert.deepEqual(parseDecision(answerDecision(answered, "US", "lea", "2026-11-27")).answers, ["US"]);
});

test("existing multi-answer and custom decision answers remain readable", () => {
  const source = "Pick channels\n#it-alerts\n#agents\n{{trame:pick=many}}";
  const answered = answerDecision(source, ["#agents", " both, {and} a\nnote "], "lea", "2026-11-26");
  assert.deepEqual(parseDecision(answered).answers, ["#agents", "both, and a note"]);
  assert.deepEqual(parseDecision("Q\na\n{{trame:answer=a ; b}}").answers, ["a ; b"]);
});

test("graph grammar derives groups, ranks, labels, tones and lifecycle prose", () => {
  const graph = parseGraph(`
style sketch
width 900
group frontend[Frontend|Public]: web
web[Web|Client] -> api[API] : HTTPS
api ..> queue[Queue] : Notify #warn
queue -> worker[Worker]
step Submit: web -> api, api>queue
  Alice submits the task.

  The queue wakes a worker.
  > The console shows the job.
`);
  assert.equal(graph.style, "sketch");
  assert.equal(graph.width, 900);
  assert.deepEqual(graph.columns.map((column) => column.map((node) => node.id)), [
    ["web"], ["api"], ["queue"], ["worker"],
  ]);
  assert.equal(graph.groups[0].sub, "Public");
  assert.deepEqual(graph.edges[1], { from: "api", to: "queue", dashed: true, tone: "warn", label: "Notify" });
  assert.deepEqual(graph.steps[0], {
    title: "Submit",
    nodes: [],
    edges: ["web>api", "api>queue"],
    body: "Alice submits the task.\n\nThe queue wakes a worker.",
    note: "The console shows the job.",
  });
  assert.equal(parseGraph("// empty"), null);
});

test("graph edges fan out at a shared box", () => {
  const box = (left, top) => ({ left, top, right: left + 100, bottom: top + 40, width: 100, height: 40 });
  const boxes = new Map([["a", box(0, 0)], ["b", box(0, 60)], ["c", box(200, 30)]]);
  const edges = edgeGeometry({ left: 0, top: 0 }, (id) => boxes.get(id) ?? null, [
    { from: "a", to: "c" }, { from: "b", to: "c" },
  ]);
  assert.deepEqual(edges.map((edge) => Math.round(Number(edge.d.split(" ").at(-1)))), [43, 57]);
});

const multiline = '"""multi\nline"""';
for (const [language, source, tokens] of [
  ["TSX", "  const f = (n = 2) => `#${n}`; // hi\n", [
    ["keyword", "const"], ["number", "2"], ["keyword", "=>"], ["string", "`#${n}`"], ["comment", "// hi"],
  ]],
  ["py", "# hi\nprint(" + multiline + ")", [["comment", "# hi"], ["string", multiline]]],
  ["sql", "SELECT 'it''s -- a string' FROM t", [["keyword", "SELECT"], ["string", "'it''s -- a string'"], ["keyword", "FROM"]]],
  ["json", '{"done": false, "total": -1.23e+4}', [["string", '"done"'], ["keyword", "false"], ["string", '"total"'], ["number", "1.23e+4"]]],
  ["bash", "echo 'a # b' # comment", [["keyword", "echo"], ["string", "'a # b'"], ["comment", "# comment"]]],
  ["constructor", "const text = '<script>'", []],
]) {
  test(`the ${language} tokenizer preserves source and classifies syntax`, () => {
    const parsed = tokenizeCode(source, language);
    assert.equal(parsed.map((token) => token.text).join(""), source);
    assert.deepEqual(parsed.filter((token) => token.kind !== "plain").map(({ kind, text }) => [kind, text]), tokens);
  });
}
