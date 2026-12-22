// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { toTurns } from "./agent-history.ts";
import { appendTask, cardTasks, conversationDetails, extraPrLinks, linkedPr } from "./agent-sidebar.ts";

const user = (text) => ({ kind: "user", text });
const reply = (text) => ({ kind: "assistant", text });
const history = (...messages) => toTurns(messages.map((item, key) => ({ item, key })));
const url = "https://github.com/acme/demo/pull/42";
const mr = "https://gitlab.example/team/app/-/merge_requests/8";

test("the branch and resolved PRs take precedence over card and conversation links", () => {
  const turns = history(user(url + "#diff"), reply("**[Fix](" + url + ")** and " + mr + "."));
  const { links } = conversationDetails(turns, false);
  assert.deepEqual(extraPrLinks([{ url }], undefined, links), [mr]);
  assert.deepEqual(extraPrLinks([], mr + "\n" + url, links), [mr, url]);
  assert.deepEqual(extraPrLinks([{ url }, { url: mr }], mr, links), []);
});

test("unresolved links remain usable without claiming a state or diff and pick up CI when available", () => {
  const unknown = linkedPr(mr);
  assert.equal(unknown.url, mr);
  assert.equal(unknown.title, "app");
  assert.equal(unknown.number, 8);
  assert.equal(unknown.state, "UNKNOWN");
  assert.equal(unknown.additions, undefined);
  const checks = [{ name: "test", state: "running" }];
  const draft = linkedPr(url, { title: "Test", state: "draft", checks });
  assert.equal(draft.draft, true);
  assert.equal(draft.state, "OPEN");
  assert.deepEqual(draft.checks, checks);
});

test("code examples, struck links, notes, tool output and credentials are not PRs", () => {
  const turns = history(reply("`" + url + "`"), reply("```\n" + url + "\n```"), reply("~~" + mr + "~~"),
    reply("https://a@b.test/owner/app/pull/1"), { kind: "note", text: url }, { kind: "result", text: mr });
  const { links } = conversationDetails(turns, false);
  assert.deepEqual(extraPrLinks([], "file:///tmp/pull/12", links), []);
});

for (const [title, body, expected] of [
  ["card heading", "**Follow-ups (on the card):**\n- [ ] Verify login\n  - nested\n- [x] Done\n- Verify login", ["Verify login"]],
  ["numbered", "## Follow-ups\n\n1. Verify\n2. Ship", ["Verify", "Ship"]],
  ["single", "**Follow-up:** Verify", ["Verify"]],
  ["last section", "Follow-ups:\n- Old\n\nFollow-ups: none", []],
  ["code example", "```\nFollow-ups:\n- Ignore\n```", undefined],
  ["ordinary prose", "Follow-ups are useful.", undefined],
  ["French", "### À suivre\n- Relire", ["Relire"]],
]) test(title, () => assert.deepEqual(conversationDetails(history(user("Start"), reply(body)), false).follow_ups, expected));

test("keep the last completed follow-ups during work and show progress when the list changes", () => {
  const turns = history(user("Start"), reply("Follow-ups:\n- Check\n- `ship`."), user("Continue"), reply("Follow-ups:\n- Ship"));
  assert.deepEqual(conversationDetails(turns, true).follow_ups, ["Check", "`ship`."]);
  assert.deepEqual(conversationDetails(turns, false), { links: [], follow_ups: ["Ship"], follow_ups_done: ["Check"] });
  assert.deepEqual(conversationDetails(history(user("Start"), reply("done")), true).follow_ups, undefined);
});

test("a card supplies open and completed items without marks, and a click preserves the draft", () => {
  const tasks = cardTasks([{ type: "todo", text: "On card {{trame:due=2026-01-01}}" },
    { type: "todo", done: true, text: "Old" }, { type: "text", text: "Ignore" }]);
  assert.deepEqual(tasks, { follow_ups: ["On card"], follow_ups_done: ["Old"] });
  assert.equal(appendTask(appendTask("Please check", "On card"), "On card"), "Please check\nOn card");
});
