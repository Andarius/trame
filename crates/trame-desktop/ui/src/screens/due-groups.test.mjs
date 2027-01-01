// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { test } from "node:test";
import { DUE_LEVELS, dueIds, groupDue, shownDue } from "./due-groups.ts";

const board = {
  projects: [{ id: "beta", name: "Beta" }, { id: "acme", name: "Acme" }],
  pages: [
    { id: "acme", parent_id: null, kind: "project", title: "Acme", client_id: null },
    { id: "beta", parent_id: null, kind: "project", title: "Beta", client_id: null },
    { id: "imports", parent_id: "acme", kind: "story", title: "Imports", client_id: "acme", tags: ["p1"] },
    { id: "notes", parent_id: "imports", kind: "page", title: "Notes", client_id: null },
    { id: "loose", parent_id: null, kind: "page", title: "Loose", client_id: null, tags: ["later"] },
  ],
  sessions: [
    { id: "c1", client_id: "acme", page_id: "imports", repo_path: "/src/api", tags: [] },
    { id: "c2", client_id: "acme", page_id: "acme", repo_path: null, tags: ["later", "p1"] },
    { id: "c3", client_id: "beta", page_id: null, repo_path: "/src/web", tags: [] },
  ],
};
const todo = (text, due, card_id, page_id = "spec") => ({ text, due, card_id, page_id });
const due = [
  todo("web", "late", "c3"),
  todo("api", "late", "c1"),
  todo("no repo", "soon", "c2"),
  todo("on a page", "soon", null, "notes"),
  todo("on its own", "later", null, "loose"),
];
const order = ["p1", "later"];
const grouped = (grouping) =>
  groupDue(due, DUE_LEVELS[grouping], dueIds(board, order, (p) => p?.split("/").pop() ?? null, (d) => d),
    (kind, id) => board.projects.find((p) => p.id === id)?.name ?? id, order);
const tree = (groups) => groups.map((g) => [g.id, ...(g.groups.length ? [tree(g.groups)] : []), ...g.todos.map((d) => d.text)]);

for (const [grouping, want] of [
  ["tree", [["acme", [["api", "api"]], "no repo", "on a page"], ["beta", [["web", "web"]]], [null, "on its own"]]],
  ["project", [["acme", "api", "no repo", "on a page"], ["beta", "web"], [null, "on its own"]]],
  ["story", [["imports", "api", "on a page"], [null, "web", "no repo", "on its own"]]],
  ["storytree", [["acme", [["imports", "api", "on a page"]], "no repo"], ["beta", "web"], [null, "on its own"]]],
  ["tag", [["p1", "api", "no repo", "on a page"], ["later", "on its own"], [null, "web"]]],
  ["when", [["late", "web", "api"], ["soon", "no repo", "on a page"], ["later", "on its own"]]],
  ["none", []],
]) {
  test(`due todos grouped by ${grouping}`, () => assert.deepEqual(tree(grouped(grouping)), want));
}

test("a folded group's todos are off the screen, its nested ones too", () => {
  const groups = grouped("tree");
  const shown = (...folded) => shownDue(groups, new Set(folded)).map((d) => d.text);
  assert.deepEqual(shown(), ["api", "no repo", "on a page", "web", "on its own"]);
  assert.deepEqual(shown("project:acme/repo:api"), ["no repo", "on a page", "web", "on its own"]);
  assert.deepEqual(shown("project:acme", "project:"), ["web"]);
});

test("a todo on a page deep in a project is still in it", () => {
  const pages = [{ id: "top", parent_id: null, kind: "project", title: "Top" },
    ...Array.from({ length: 25 }, (_, i) => ({ id: `p${i}`, parent_id: i ? `p${i - 1}` : "top", kind: "page", title: `${i}` }))];
  const idOf = dueIds({ projects: [], pages, sessions: [] }, [], () => null, (d) => d);
  assert.equal(idOf("project", todo("deep", "late", null, "p24")), "top");
});
