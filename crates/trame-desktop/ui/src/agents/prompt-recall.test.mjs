import assert from "node:assert/strict";
import test from "node:test";
import { recallStep, sentPrompts } from "./prompt-recall.ts";

test("only the prompts typed here can be recalled", () => {
  const items = [
    { kind: "user", text: "first" },
    { kind: "assistant", text: "done" },
    { kind: "user", text: "from another agent", from: "api" },
    { kind: "user", text: "cut", truncated: true },
    { kind: "user", text: " " },
    { kind: "user", text: "second" },
  ];
  assert.deepEqual(sentPrompts(items), ["first", "second"]);
});

for (
  const [name, sent, keys, shown] of [
    ["steps back, stops at the oldest", ["a", "b"], "↑↑↑", "a"],
    ["steps forward again", ["a", "b"], "↑↑↓", "b"],
    ["past the newest, the draft returns", ["a", "b"], "↑↑↓↓", "draft"],
    ["Down does nothing before a recall", ["a", "b"], "↓", "draft"],
    ["nothing sent yet", [], "↑", "draft"],
  ]
) {
  test(name, () => {
    let recall = null;
    let text = "draft";
    for (const key of keys) {
      const next = recallStep(sent, recall, key === "↑", text);
      if (next) ({ recall, text } = next);
    }
    assert.equal(text, shown);
  });
}
