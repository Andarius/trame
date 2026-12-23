// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { test } from "node:test";
import { bringRefusal, commitsLine, filesLine, isAway, moveLabel, moveText } from "./move.ts";

test("a moving run says where it is, and takes prompts only while it is surely here", () => {
  for (const [phase, label, away] of [
    ["waiting", "moves to home-server after this turn", false],
    ["sending", "moving to home-server…", true],
    ["moved", "continued on home-server", true],
    ["unsure", "maybe on home-server", true],
    ["failed", null, false],
  ]) {
    const move = { to: "n1", label: "home-server", phase };
    assert.deepEqual([moveLabel(move), isAway(move)], [label, away], phase);
  }
  assert.deepEqual([moveLabel(null), isAway(undefined)], [null, false]);
});

test("what travels is counted in words", () => {
  for (const [here, commits, files] of [
    [{ branch: "fix", commits: 2, changed: 5, added: 1 }, "2 on fix", "5 changed · 1 new file"],
    [{ branch: null, commits: 1, changed: 0, added: 3 }, "1", "3 new files"],
    [{ branch: "main", commits: 0, changed: 0, added: 0 }, "none", "none"],
  ]) assert.deepEqual([commitsLine(here), filesLine(here)], [commits, files]);
});

test("a move is told from this computer, whichever way it goes", () => {
  for (const [phase, from, self, said] of [
    ["waiting", null, false, "The agent is working. It moves to studio when this turn ends: keep this computer awake until then."],
    ["waiting", "home-server", true, "The agent is working. It moves to this computer when this turn ends: keep both machines awake until then."],
    ["waiting", "home-server", false, "The agent is working. It moves to studio when this turn ends: keep home-server awake until then."],
    ["moved", "home-server", true, "This run continues on this computer. Its folder and changes are untouched on home-server."],
    ["unsure", null, false, "studio stopped answering. The run may already be going there, so it is stopped here."],
    ["unsure", "home-server", true, "This computer stopped answering home-server. The run may already be going here, so it is stopped on home-server."],
    ["unsure", "home-server", false, "studio stopped answering home-server. The run may already be going there, so it is stopped on home-server."],
  ]) assert.equal(moveText({ to: "n1", label: "studio", phase }, from, self), said);
});

test("a refused return names the machine that refuses", () => {
  const here = { branch: null, commits: 0, changed: 0, added: 0 };
  for (const [preview, said] of [
    [undefined, null],
    [{ here, there: { checkout: "/code/api" } }, null],
    [{ here: { error: "nothing was said yet" } }, "home-server can't send it: nothing was said yet"],
    [{ here, there: { error: "no checkout of api there" } }, "This computer can't take it: no checkout of api here"],
  ]) assert.equal(bringRefusal(preview, "home-server"), said);
});
