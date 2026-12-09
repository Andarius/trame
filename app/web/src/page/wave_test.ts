import { expect, test } from "bun:test";
import type { Block, Udb } from "../api.ts";
import { computeWave, isWaveDb, stagesFromPage, statusLabel, type WaveItem } from "./wave.ts";

// a made-up checkout wave: 4 merged, 3 PRs (one stacked), 6 to do
const it = (id: string, state: WaveItem["state"], deps: string[] = []): WaveItem => ({
  id,
  key: id,
  title: id,
  stage: null,
  state,
  deps,
});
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
  expect(w.critical).toStrictEqual(["102", "D1", "D2"]);
  expect(w.bottleneck).toBe("102");
  expect(w.downstream.get("102")).toBe(7);
  expect(w.next).toStrictEqual({ id: "102", verb: "Review and merge" });
  const labels = Object.fromEntries(ITEMS.map((i) => [i.id, statusLabel(w.status.get(i.id)!)]));
  expect(labels).toMatchObject({
    "103": "stacked on 102",
    D1: "stackable",
    D2: "blocked",
    S1: "stackable",
  });
});

test("computeWave survives a dependency cycle", () => {
  const w = computeWave([it("a", "todo", ["b"]), it("b", "todo", ["a"])]);
  expect(w.critical.length).toBeGreaterThan(0);
});

const udb = (relTarget: string): Udb => ({
  db: { id: "db1", name: "Items", icon: null, views: null },
  properties: [
    { id: "p1", db_id: "db1", name: "Stage", type: "select", sort_key: "a", width: null, config: {
      options: [
        { id: "o1", name: "1 · Catalog & Units", color: "" },
        { id: "o4", name: "4 · Shipping & Tracking", color: "" },
        { id: "o5", name: "Invoicing", color: "" },
      ],
    } },
    { id: "p2", db_id: "db1", name: "Depends on", type: "relation", sort_key: "b", width: null, config: { target_db: relTarget } },
  ],
  rows: [],
});

test("isWaveDb wants a Stage column and a Depends on relation to itself", () => {
  expect(isWaveDb(udb("db1"))).toBe(true);
  expect(isWaveDb(udb("other"))).toBe(false);
});

test("stagesFromPage reads each stage's section: points, note and heading pill", () => {
  const blocks: Block[] = [
    { type: "text", text: "Intro" },
    { type: "heading", text: "1 · Catalog & Units", id: "h1" },
    { type: "text", text: "- `sku_units` unified\n- price lists\n> Tax rules later" },
    { type: "heading", text: "Shipping & Tracking {{yellow:API OK · labels not yet}}", id: "h4" },
    { type: "heading", text: "Plan" },
    { type: "text", text: "- not a stage point" },
  ];
  expect(stagesFromPage(udb("db1"), blocks)).toStrictEqual([
    { n: 1, title: "Catalog & Units", points: ["`sku_units` unified", "price lists"], note: "Tax rules later", headingId: "h1" },
    { n: 4, title: "Shipping & Tracking", points: [], headingId: "h4", flag: "API OK · labels not yet" },
    { n: 3, title: "Invoicing", points: [] },
  ]);
});
