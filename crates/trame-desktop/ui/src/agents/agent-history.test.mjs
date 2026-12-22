// Adapted from Trame app/web/src/agents/agent-history_test.ts (licenses/trame-MIT.txt).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { fileChanges, finalReply, runSentence, toolDiffs, toTurns, turnActivity, turnReferences, turnSpan } from "./agent-history.ts";

const tool = (name, input) => ({ kind: "tool", id: name, name, input });
const keyed = (items) => items.map((item, key) => ({ key, item }));
const at = (s) => new Date(Date.UTC(2026, 10, 25, 21, 0, s)).toISOString();

describe("turn activity distinguishes recovered commands from outstanding failures", () => {
  const call = (id, input, name = "Bash") => ({ ...tool(name, input), id });
  const result = (toolId, error = false) => ({ kind: "result", toolId, text: "", error, truncated: false });
  const first = call("a", { command: "npm test", cwd: "ui", description: "Reproduce" });
  const again = call("b", { cwd: "ui", command: "npm test" });
  const fail = result("a", true);
  const pass = result("b");
  const long = "test ".repeat(20);
  for (const [id, events, failed, missing, recovered] of [
    ["changed description and key order", [first, fail, again, pass], 0, 0, 1],
    ["different working directory", [first, fail, call("b", { command: "npm test", cwd: "api" }), pass], 1, 0, 0],
    ["same shortened label", [call("a", { command: long + "a" }), fail, call("b", { command: long + "b" }), pass], 1, 0, 0],
    ["parallel attempts", [first, again, fail, pass], 1, 0, 0],
    ["retry still pending", [first, fail, again], 1, 1, 0],
    ["no command to match", [call("a", {}), fail, call("b", {}), pass], 1, 0, 0],
    ["Codex retry", [call("a", { cmd: "test" }, "exec_command"), fail, call("b", { cmd: "test" }, "exec_command"), pass], 0, 0, 1],
  ]) test(id, () => {
    const items = [...events, tool("Edit", { file_path: "cart.ts" }), result("Edit", true)];
    const results = new Map(items.filter(e => e.kind === "result").map(r => [r.toolId, r]));
    const summary = turnActivity(keyed(items), results);
    assert.deepEqual(summary.commands.map(t => t.id), ["a", "b"]);
    assert.deepEqual(summary.edits.map(t => t.id), ["Edit"]);
    assert.deepEqual([summary.failed, summary.missing, summary.recovered], [failed + 1, missing, recovered]);
  });
});

test("inline code points to all attempts and only unambiguous edited paths", () => {
  const command = tool("Bash", { command: "npm test" });
  const retry = { ...command, id: "retry", input: { ...command.input, description: "Retry" } };
  const file = tool("Edit", { file_path: "/cart/index.ts" });
  const other = tool("Write", { file_path: "/billing/index.ts" });
  const refs = turnReferences(turnActivity(keyed([command, retry, file, other]), new Map()));
  assert.deepEqual(refs.get("npm test").calls, [command, retry]);
  assert.deepEqual(refs.get("/cart/index.ts").calls, [file]);
  assert.equal(refs.get("index.ts"), null);
  assert.equal(refs.has("npm"), false);
  const different = tool("Bash", { command: "npm test", cwd: "billing" });
  assert.equal(turnReferences(turnActivity(keyed([command, different]), new Map())).get("npm test"), null);
});

describe("runSentence counts calls by kind, in first-use order", () => {
  for (
    const [id, tools, expected] of [
      ["mixed", [tool("Read", {}), tool("Grep", {}), tool("Read", {}), tool("Bash", {})], "read 2 files, searched 1 time, ran 1 command"],
      ["codex names", [tool("exec_command", {}), tool("apply_patch", {})], "ran 1 command, edited 1 file"],
      ["unknown tools", [tool("TodoWrite", {}), tool("Agent", {})], "used 2 tools"],
    ]
  ) test(id, () => assert.equal(runSentence(tools), expected));
});

describe("turns split at prompts and keep their closing reply", () => {
  for (
    const [id, items, prompts, reply] of [
      ["reply after the last call", [
        { kind: "user", text: "fix it", truncated: false },
        { kind: "assistant", text: "looking", truncated: false },
        tool("Bash", { command: "npm test" }),
        { kind: "result", toolId: "Bash", text: "ok", error: false, truncated: false },
        { kind: "assistant", text: "fixed", truncated: false },
      ], [true], "fixed"],
      ["still working: a call is the last thing", [
        { kind: "user", text: "fix it", truncated: false },
        { kind: "assistant", text: "looking", truncated: false },
        tool("Bash", { command: "npm test" }),
      ], [true], null],
      ["a page that starts mid-turn", [
        { kind: "assistant", text: "done", truncated: false },
        { kind: "user", text: "next", truncated: false },
      ], [false, true], "done"],
      ["compaction keeps its place between replies", [
        { kind: "user", text: "start", truncated: false },
        { kind: "assistant", text: "done", truncated: false },
        { kind: "compaction" },
        { kind: "assistant", text: "continued", truncated: false },
      ], [true, false, false], "done"],
    ]
  ) {
    test(id, () => {
      const turns = toTurns(keyed(items));
      assert.deepEqual(turns.map((t) => !!t.prompt), prompts);
      const r = finalReply(turns[0])?.item;
      assert.equal(r?.kind === "assistant" ? r.text : null, reply);
    });
  }
});

describe("toolDiffs reads Claude edits and Codex patches", () => {
  for (
    const [id, t, expected] of [
      ["Edit", tool("Edit", { file_path: "/w/a.ts", old_string: "x", new_string: "y\nz" }), [{ file: "/w/a.ts", lines: ["-x", "+y", "+z"] }]],
      ["Write", tool("Write", { file_path: "/w/b.ts", content: "one\ntwo\n" }), [{ file: "/w/b.ts", lines: ["+one", "+two"] }]],
      ["apply_patch", tool("apply_patch", {
        input: "*** Begin Patch\n*** Update File: src/a.rs\n@@\n-old\n+new\n*** Add File: src/b.rs\n+fresh\n*** End Patch",
      }), [{ file: "src/a.rs", lines: ["-old", "+new"] }, { file: "src/b.rs", lines: ["+fresh"] }]],
      ["not an edit", tool("Bash", { command: "ls" }), null],
    ]
  ) {
    test(id, () => {
      const d = toolDiffs(t);
      assert.deepEqual(d?.map((f) => ({ file: f.file, lines: f.lines.map((l) => l.sign + l.text) })) ?? null, expected);
    });
  }
});

test("fileChanges sums lines per file across calls", () => {
  const items = keyed([
    tool("Edit", { file_path: "a.ts", old_string: "x", new_string: "y" }),
    tool("Bash", { command: "ls" }),
    tool("Edit", { file_path: "a.ts", old_string: "", new_string: "z" }),
    tool("Write", { file_path: "b.ts", content: "1\n2" }),
  ]);
  assert.deepEqual(fileChanges(items), [{ file: "a.ts", add: 2, del: 1 }, { file: "b.ts", add: 2, del: 0 }]);
});

test("turnSpan runs from the prompt to the last line, or to now", () => {
  const [turn] = toTurns(keyed([
    { kind: "user", text: "go", truncated: false, ts: at(0) },
    { kind: "assistant", text: "done", truncated: false, ts: at(42) },
  ]));
  assert.equal(turnSpan(turn), "42s");
  assert.equal(turnSpan(turn, Date.parse(at(0)) + 185_000), "3 min");
});
