// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { test } from "node:test";
import { group, groups, pick, putBack } from "./pane-tree.ts";

const row = (a, b, ratio) => ({ dir: "row", a, b, ...(ratio ? { ratio } : {}) });
const col = (a, b) => ({ dir: "col", a, b });
// a tree without its pane ids: a pane is "a b*", its shown shell starred
const shape = (n) => n.terms
  ? n.terms.map((t) => (t === n.active ? `${t}*` : t)).join(" ")
  : { [n.dir]: [shape(n.a), shape(n.b)], ...(n.ratio ? { ratio: n.ratio } : {}) };

test("shells moved to another window keep their tabs, splits and nested tabs", () => {
  const dock = [group(["a"]), row(group(["b", "c", "d"], "c"), col(group(["e"]), group(["f"])), 0.3), group(["g", "h"], "g")];
  for (const [name, terms, want] of [
    ["all of them", ["a", "b", "c", "d", "e", "f", "g", "h"], ["a*", { row: ["b c* d", { col: ["e*", "f*"] }], ratio: 0.3 }, "g* h"]],
    ["some of them", ["b", "c", "f", "h"], [{ row: ["b c*", "f*"], ratio: 0.3 }, "h*"]],
    ["one without a tab", ["x", "a"], ["a*", "x*"]],
  ]) {
    assert.deepEqual(pick(dock, terms).map(shape), want, name);
  }
  // the shells left behind keep the pane's id
  assert.equal(new Set([...dock, ...pick(dock, ["b"])].flatMap(groups).map((g) => g.group)).size, 6);
});

test("a shell back from its own window finds its place again, unless the tab changed meanwhile", () => {
  for (const [name, before, now, want] of [
    ["a split", row(group(["a"]), group(["x"]), 0.3), group(["a"]), { row: ["a*", "x*"], ratio: 0.3 }],
    ["nested tabs", group(["x", "a", "b"]), group(["a", "b"], "a"), "x a b*"],
    ["another shell joined", row(group(["a"]), group(["x"])), group(["a", "b"]), "a b x*"],
    ["split again", row(group(["a"]), group(["x"])), col(group(["a"]), group(["b"])), { col: ["a x*", "b*"] }],
  ]) {
    assert.deepEqual(shape(putBack(now, "x", before, "a")), want, name);
  }
});
