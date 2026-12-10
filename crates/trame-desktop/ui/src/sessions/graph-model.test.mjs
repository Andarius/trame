import assert from "node:assert/strict";
import { test } from "node:test";
import { buildGraph, graphCards, layoutGraph, NO_PROJECT } from "./graph-model.ts";

test("shared repos connect projects while each project lists its own open cards", () => {
  const date = "2026-11-26T00:00:00Z";
  const graph = buildGraph({
    pages: [],
    projects: [{ id: "a", name: "Alpha" }, { id: "b", name: "Beta" }],
    statuses: [{ key: "finished", terminal: true }],
    sessions: [
      { id: "1", title: "repo — first", client_id: "a", status: "active", last_touched: date },
      { id: "2", title: "repo — second", client_id: "b", status: "active", last_touched: date },
      { id: "3", title: "repo — closed", client_id: "a", status: "finished", last_touched: date },
      { id: "4", title: "GEN-17 — ticket", client_id: null, status: "active", last_touched: date },
    ],
  });
  assert.deepEqual(graph.nodes.filter(({ kind }) => kind === "repo").map(({ id }) => id), ["repo:repo"]);
  assert.deepEqual(graphCards(graph, "project:a").map(({ label }) => label), ["first"]);
  assert.deepEqual(graphCards(graph, "repo:repo").map(({ label }) => label), ["first", "second"]);
  assert.deepEqual(graphCards(graph, NO_PROJECT).map(({ label }) => label), ["GEN-17 — ticket"]);
  const positions = layoutGraph(graph);
  assert.equal(positions.size, graph.nodes.length);
  assert.ok([...positions.values()].every(({ x, y }) => Number.isFinite(x) && Number.isFinite(y)));
});

test("a busy board keeps shared repos apart and every card beside its own repo or project", () => {
  const date = new Date().toISOString();
  const repos = ["web", "api", "infra", "docs", "mobile", "billing", "search", "auth"];
  const projects = Array.from({ length: 6 }, (_, p) => ({ id: `p${p}`, name: `Client ${p}` }));
  const sessions = projects.flatMap(({ id }, p) => Array.from({ length: 9 }, (_, c) => ({
    id: `${p}.${c}`, client_id: id, status: "active", last_touched: date,
    title: c % 4 ? `${repos[(p * 2 + c % 3) % repos.length]} — task` : `GEN-${p}${c} — ticket`,
  })));
  const graph = buildGraph({ pages: [], projects, statuses: [], sessions });
  const positions = layoutGraph(graph);
  const distance = (a, b) => Math.hypot(positions.get(a).x - positions.get(b).x, positions.get(a).y - positions.get(b).y);
  const hubs = graph.nodes.filter(({ kind }) => kind !== "card").map(({ id }) => id);
  const repoIds = hubs.filter((id) => id.startsWith("repo:"));
  assert.ok(Math.min(...repoIds.flatMap((a) => repoIds.filter((b) => a < b).map((b) => distance(a, b)))) > 60);
  const stray = graph.links.filter(({ target }) => target.startsWith("card:"))
    .filter(({ source, target }) => hubs.some((hub) => hub !== source && distance(target, hub) < distance(target, source)));
  assert.deepEqual(stray, []);
});
