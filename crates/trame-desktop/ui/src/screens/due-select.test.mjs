// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { test } from "node:test";
import { dueIds, groupDue, shownDue } from "./due-groups.ts";
import { dueLabel, dueTone } from "./due-label.ts";
import { pickedOf, rangeOf, rowKey, tickTodos } from "./due-select.ts";

const todo = (block_id, due, text = block_id) => ({ page_id: "p", page_title: "Plan", card_id: null, block_id, text, due });
const due = [todo("a", "2026-12-30"), todo("b", "2026-12-31"), todo("c", "2027-01-02"), todo("d", "2027-01-20")];
const byWhen = (today, todos = due) => groupDue(todos, ["when"], dueIds(null, [], () => null, (d) => dueTone(d, today)), (_, id) => id, []);
const keys = (todos) => todos.map(rowKey);

test("a Shift range and the actions leave out the todos of a folded group", () => {
  const today = "2026-12-31";
  const all = shownDue(byWhen(today), new Set());
  assert.deepEqual(rangeOf(all, "p:a", "p:d"), new Set(keys(due)));
  assert.deepEqual(rangeOf(all, "p:d", "p:c"), new Set(["p:c", "p:d"]));
  const shown = shownDue(byWhen(today), new Set(["when:soon"]));
  assert.deepEqual(rangeOf(shown, "p:a", "p:d"), new Set(["p:a", "p:d"]));
  assert.equal(rangeOf(shown, "p:b", "p:d"), null, "an anchor that is hidden starts no range");
  assert.deepEqual(keys(pickedOf(shown, new Set(keys(due)))), ["p:a", "p:d"], "selected, then hidden");
});

test("at midnight a todo changes group with its label", () => {
  const groups = (today) => byWhen(today).map((g) => [g.id, ...g.todos.map((d) => `${d.text} ${dueLabel(d.due, today)}`)]);
  assert.deepEqual(groups("2026-12-31").slice(0, 2), [["late", "a 1 day late"], ["soon", "b today", "c in 2 days"]]);
  assert.deepEqual(groups("2027-01-01").slice(0, 2), [["late", "a 2 days late", "b 1 day late"], ["soon", "c tomorrow"]]);
});

const block = (id, text = id, done = false) => ({ type: "todo", id, text, done });
const tick = (picked, content) => tickTodos(picked, new Map([["p", { content }]]), "2026-12-31").get("p");

test("marking done stamps the picked todos only", () => {
  const content = [block("a"), { type: "text", id: "t", text: "a" }, block("b"), block("c"), block("c", "done before", true)];
  assert.deepEqual(tick([due[0], due[2]], content), [
    block("a", "a {{trame:completed_at=2026-12-31}}", true), content[1], content[2],
    block("c", "c {{trame:completed_at=2026-12-31}}", true), content[4],
  ]);
});

for (const [name, picked, content] of [
  ["shares its id with a hidden one", [due[0], todo("b", "2026-12-31", "shown")], [block("a"), block("b", "shown"), block("b", "hidden")]],
  ["has no id", [due[0], todo(null, "2026-12-31", "shown")], [block("a"), block(undefined, "shown")]],
]) {
  test(`marking done is refused when a todo ${name}`, () =>
    assert.throws(() => tick(picked, content), /^Error: Nothing was marked done\. Tick “shown” on its page, “Plan”/));
}
