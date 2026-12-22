// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { test } from "node:test";
import { commitsLine, filesLine, isAway, moveLabel } from "./move.ts";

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
