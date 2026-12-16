import test from "node:test";
import assert from "node:assert/strict";
import { botProject, groupBots } from "./bot-groups.ts";

const acme = { id: "p1", name: "Acme", color: null, icon: null, repos: [{ path: "/src/acme" }] };
const laier = { id: "p2", name: "Laier", color: null, icon: null, repos: [] };
const board = { projects: [acme, laier], sessions: [] };

test("a bot's project is the one assigned, else its folder's", () => {
  for (const [name, bot, want] of [
    ["assigned beats the folder", { project: "p2", cwd: "/src/acme" }, laier],
    ["the folder's when unassigned", { project: null, cwd: "/src/acme/api" }, acme],
    ["a vanished project falls back to the folder", { project: "gone", cwd: "/src/acme" }, acme],
    ["none for its own workspace", { project: null, cwd: null }, null],
  ]) assert.equal(botProject(board, bot), want, name);
  assert.equal(botProject(null, { project: "p1", cwd: null }), null);
});

test("bots group by project in the board's order, the unassigned last", () => {
  const bots = [
    { name: "a", project: null, cwd: null },
    { name: "b", project: "p2", cwd: null },
    { name: "c", project: null, cwd: "/src/acme" },
    { name: "d", project: "p2", cwd: null },
  ];
  const groups = groupBots(board, bots).map((g) => [g.project?.name ?? null, g.bots.map((b) => b.name)]);
  assert.deepEqual(groups, [["Acme", ["c"]], ["Laier", ["b", "d"]], [null, ["a"]]]);
});
