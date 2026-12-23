import test from "node:test";
import assert from "node:assert/strict";
import { BOT_SECTIONS_CODEC, botProject, groupBots, nameSection, placeBot } from "./bot-groups.ts";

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
    { id: "a", project: null, cwd: null },
    { id: "b", project: "p2", cwd: null },
    { id: "c", project: null, cwd: "/src/acme" },
    { id: "d", project: "p2", cwd: null },
  ];
  const view = (sections) => groupBots(board, bots, sections).map((g) => [g.section ?? g.project?.name ?? null, g.bots.map((b) => b.id)]);
  assert.deepEqual(view(), [["Acme", ["c"]], ["Laier", ["b", "d"]], [null, ["a"]]]);
  // the user's sections come first, even empty, and take their bots out of the projects
  const sections = [{ name: "Ops", bots: ["d", "gone", "a"] }, { name: "Later", bots: [] }];
  assert.deepEqual(view(sections), [["Ops", ["a", "d"]], ["Later", []], ["Acme", ["c"]], ["Laier", ["b"]]]);
});

test("a bot sits in one section, and a section's name is its own", () => {
  let all = nameSection(nameSection([], null, " Ops "), null, "Later");
  all = placeBot(placeBot(all, "a", "Ops"), "a", "Later");
  assert.deepEqual(all, [{ name: "Ops", bots: [] }, { name: "Later", bots: ["a"] }]);
  for (const [from, name, want] of [
    [null, "Ops", ["Ops", "Later"]],
    [null, "  ", ["Ops", "Later"]],
    ["Later", "Ops", ["Ops", "Later"]],
    ["Later", "Someday", ["Ops", "Someday"]],
  ]) assert.deepEqual(nameSection(all, from, name).map((s) => s.name), want, `${from} → ${name}`);
  assert.deepEqual(placeBot(all, "a", null)[1].bots, []);
  assert.deepEqual(BOT_SECTIONS_CODEC.parse('[{"name":"Ops","bots":["a"]},{"name":1,"bots":[]},null]'), [{ name: "Ops", bots: ["a"] }]);
});
