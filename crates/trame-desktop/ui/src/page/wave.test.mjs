import test from "node:test";
import assert from "node:assert/strict";
import { ciLabel, ciSummary, computeWave, isWaveDb, itemsFromUdb, repoCounts, repoOfPr, repoRows, stagesFromPage, statusLabel, withLive } from "./wave.ts";

// a made-up checkout wave: 4 merged, 3 PRs (one stacked), 6 to do
const it = (id, state, deps = []) => ({id, key: id, title: id, stage: null, state, deps});
const ITEMS = [
  it("schema", "merged"),
  it("import", "merged", ["schema"]),
  it("cart", "merged", ["schema"]),
  it("promo", "merged", ["schema"]),
  it("101", "pr", ["schema"]),
  it("102", "pr", ["cart"]),
  it("103", "pr", ["102"]),
  it("D1", "todo", ["102"]),
  it("D2", "todo", ["D1"]),
  it("Q1", "todo", ["103", "D1"]),
  it("L1", "todo", ["103"]),
  it("Z1", "todo", ["102"]),
  it("S1", "todo", ["101", "103"]),
];

test("computeWave finds the critical path, the bottleneck and the next action", () => {
  const w = computeWave(ITEMS);
  assert.deepEqual(w.critical, ["102", "D1", "D2"]);
  assert.equal(w.bottleneck, "102");
  assert.equal(w.downstream.get("102"), 7);
  assert.deepEqual(w.next, {id: "102", verb: "Review and merge"});
  const labels = Object.fromEntries(ITEMS.map((i) => [i.id, statusLabel(w.status.get(i.id))]));
  assert.equal(labels["103"], "stacked on 102");
  assert.equal(labels.D1, "stackable");
  assert.equal(labels.D2, "blocked");
  assert.equal(labels.S1, "stackable");
});

test("computeWave survives a dependency cycle", () => {
  const w = computeWave([it("a", "todo", ["b"]), it("b", "todo", ["a"])]);
  assert.ok(w.critical.length > 0);
});

const udb = (relTarget) => ({
  db: {id: "db1", name: "Items", icon: null, views: null},
  properties: [
    {id: "p1", db_id: "db1", name: "Stage", type: "select", sort_key: "a", width: null, config: {
      options: [
        {id: "o1", name: "1 · Catalog & Units", color: ""},
        {id: "o4", name: "4 · Shipping & Tracking", color: ""},
        {id: "o5", name: "Invoicing", color: ""},
      ],
    }},
    {id: "p2", db_id: "db1", name: "Depends on", type: "relation", sort_key: "b", width: null, config: {target_db: relTarget}},
  ],
  rows: [],
});

test("isWaveDb wants a Stage column and a Depends on relation to itself", () => {
  assert.equal(isWaveDb(udb("db1")), true);
  assert.equal(isWaveDb(udb("other")), false);
});

test("stagesFromPage reads each stage's section: points, note and heading pill", () => {
  const blocks = [
    {type: "text", text: "Intro"},
    {type: "heading", text: "1 · Catalog & Units", id: "h1"},
    {type: "text", text: "- `sku_units` unified\n- price lists\n> Tax rules later"},
    {type: "heading", text: "Shipping & Tracking {{yellow:API OK · labels not yet}}", id: "h4"},
    {type: "heading", text: "Plan"},
    {type: "text", text: "- not a stage point"},
  ];
  assert.deepEqual(stagesFromPage(udb("db1"), blocks), [
    {n: 1, title: "Catalog & Units", points: ["`sku_units` unified", "price lists"], note: "Tax rules later", headingId: "h1"},
    {n: 4, title: "Shipping & Tracking", points: [], headingId: "h4", flag: "API OK · labels not yet", flagColor: "yellow"},
    {n: 3, title: "Invoicing", points: []},
  ]);
});

test("repoOfPr names the repo of a GitHub PR or a GitLab MR", () => {
  for (const [url, want] of [
    ["https://github.com/acme/web/pull/12", "web"],
    ["https://github.com/acme/web/pull/12/files", "web"],
    ["https://gitlab.example.com/group/sub/api/-/merge_requests/7", "api"],
    ["https://github.com/acme/web/issues/3", undefined],
    ["not a link", undefined],
  ]) assert.equal(repoOfPr(url), want, url);
});

test("itemsFromUdb takes the Repo cell, else the PR link's repo", () => {
  const d = udb("db1");
  d.properties.push(
    {id: "t", db_id: "db1", name: "Name", type: "title", sort_key: "c", width: null, config: {}},
    {id: "pr", db_id: "db1", name: "PR", type: "url", sort_key: "d", width: null, config: {}},
    {id: "rp", db_id: "db1", name: "Repo", type: "text", sort_key: "e", width: null, config: {}},
  );
  const row = (id, vals) => ({id, vals: {t: id, ...vals}, relations: {}});
  d.rows = [
    row("a", {pr: "https://github.com/acme/api/pull/1", rp: "backend"}),
    row("b", {pr: "https://github.com/acme/api/pull/2"}),
    row("c", {}),
  ];
  assert.deepEqual(itemsFromUdb(d, []).map((i) => i.repo), ["backend", "api", undefined]);
});

test("withLive lets the PR's live state win over the State cell", () => {
  const item = (state, pr) => ({id: pr ?? "x", key: "x", title: "x", stage: null, state, deps: [], pr});
  const live = new Map([
    ["m", {state: "merged"}], ["o", {state: "open"}], ["d", {state: "draft"}], ["c", {state: "closed"}], ["u", {state: "unknown"}],
  ]);
  const got = withLive([item("pr", "m"), item("todo", "o"), item("todo", "d"), item("pr", "c"), item("pr", "u"), item("todo")], live);
  assert.deepEqual(got.map((i) => i.state), ["merged", "pr", "pr", "pr", "pr", "todo"]);
});

test("ciLabel words the worst state first and leaves skipped checks out", () => {
  const ch = (...states) => states.map((state) => ({name: state, state, seconds: null, started: null}));
  for (const [checks, want] of [
    [ch("failed", "failed", "done", "running", "skipped"), "2 fail · 1 pass"],
    [ch("running", "done", "done"), "1 running · 2 pass"],
    [ch("done", "done", "skipped"), "2/2 pass"],
    [ch("skipped"), "no checks"],
    [[], "no checks"],
    [undefined, "checks unknown"],
  ]) assert.equal(ciLabel(ciSummary(checks)), want, JSON.stringify(checks));
});

test("repoRows: one row per repo in release order, with its PRs, CI, next step and merged-today count", () => {
  const item = (id, repo, stage, state, deps = []) =>
    ({id, key: `#${id}`, title: id, stage, state, deps, repo, pr: `https://github.com/acme/${repo}/pull/${id}`});
  const items = [
    item("2", "web", 3, "pr", ["1"]),
    item("1", "api", 1, "pr"),
    item("0", "api", 1, "merged"),
    item("9", "stats", 2, "pr"),
    item("5", "mobile", 4, "pr", ["1"]),
    item("6", "mobile", 4, "pr", ["5"]),
  ];
  const check = (state) => ({name: state, state, seconds: null, started: null});
  const live = new Map([
    [items[1].pr, {state: "open", checks: [check("done"), check("failed")]}],
    [items[2].pr, {state: "merged", merged_at: "2026-12-10T09:00:00Z"}],
    [items[3].pr, {state: "draft", checks: [check("failed")]}],
    [items[5].pr, {state: "open", checks: [check("done"), check("running")]}],
  ]);
  const blocks = [
    {type: "heading", text: "stats {{red:Parked · release blocker}}", id: "hs"},
    {type: "text", text: "- finish #9 first\n> 5 lines still read the dropped column"},
  ];
  const w = computeWave(items);
  const rows = repoRows(w, blocks, live, new Date("2026-12-10T15:00:00Z"));
  assert.deepEqual(rows.map((r) => r.repo), ["api", "stats", "web", "mobile"]);
  const [api, stats, web, mobile] = rows;
  assert.deepEqual(api.next, {text: "Review and merge #1 · 3 items wait on it", lead: true});
  assert.equal(api.mergedToday, 1);
  assert.deepEqual(api.prs.map((p) => ciLabel(p.ci)), ["1 fail · 1 pass"]);
  assert.deepEqual({blocker: stats.blocker, note: stats.section.note, headingId: stats.section.headingId},
    {blocker: true, note: "5 lines still read the dropped column", headingId: "hs"});
  assert.deepEqual(web.next, {text: "Waits on #1"});
  assert.deepEqual(stats.next, {text: "finish #9 first"}); // a draft: the page's point, not "Review and merge"
  assert.equal(web.prs[0].ci, null);
  assert.deepEqual(mobile.prs.map((p) => p.stackedOn ?? null), [null, "#5"]); // #5 waits on api's #1: no stack tag
  assert.deepEqual(repoCounts(rows), {all: 4, failing: 2, running: 1, blocker: 1});
});
