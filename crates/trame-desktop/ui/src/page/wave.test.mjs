import test from "node:test";
import assert from "node:assert/strict";
import { computeWave, isWaveDb, stagesFromPage, statusLabel } from "./wave.ts";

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
    {n: 4, title: "Shipping & Tracking", points: [], headingId: "h4", flag: "API OK · labels not yet"},
    {n: 3, title: "Invoicing", points: []},
  ]);
});
