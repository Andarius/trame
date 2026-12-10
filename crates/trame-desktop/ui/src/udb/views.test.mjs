import test from "node:test";
import assert from "node:assert/strict";
import { chartData } from "./chart.ts";
import { aggregate, applyView, boardGroups, groupRows, laneValue } from "./view-core.ts";
import { makeTab, parseTabs } from "./view-tabs.ts";

const field = (id, type, config = {}) => ({ id, db_id: "database", name: id, type, config, sort_key: id, width: null });
const name = field("Name", "title");
const status = field("Status", "select", {
  options: [
    { id: "todo", name: "To do", color: "#7a9ee7" },
    { id: "done", name: "Done", color: "#7bd88f" },
    { id: "paused", name: "Paused", color: "#e3c567" },
  ],
});
const cost = field("Cost", "number");
const owner = field("Owner", "relation");
const reviewed = field("Reviewed", "checkbox");
const date = field("Date", "date");
const props = [name, status, cost, owner, reviewed, date];

const row = (id, label, lane, price, extra = {}) => ({
  id, icon: null, sort_key: id, vals: { Name: label, Status: lane, Cost: price, ...extra.vals },
  relations: extra.relations ?? {}, derived: {},
});
const rows = [
  row("r1", "Delta", "todo", 30),
  row("r2", "Beta", "done", 10, { vals: { Reviewed: false, Date: { start: "2026-11-18" } } }),
  row("r3", "Anne", "done", 10, { vals: { Reviewed: true, Date: "2026-11-27" }, relations: { Owner: [{ id: "j", title: "Julien" }] } }),
  row("r4", "Empty cost", "done", null),
  row("r5", "Zero", null, 0),
];

test("sorting is stable, respects secondary priority and keeps empty numbers last in both directions", () => {
  const sorts = [{ propId: cost.id, dir: -1 }, { propId: name.id, dir: 1 }];
  const ids = (dir) => applyView(rows, props, { sorts: [{ ...sorts[0], dir }, sorts[1]], filters: [] }).map(({ id }) => id);
  assert.deepEqual(ids(1), ["r5", "r3", "r2", "r1", "r4"]);
  assert.deepEqual(ids(-1), ["r1", "r3", "r2", "r5", "r4"]);
  assert.deepEqual(rows.map(({ id }) => id), ["r1", "r2", "r3", "r4", "r5"]);
});

test("typed filters combine with AND and skip incomplete rules and deleted columns", () => {
  const all = [
    { propId: status.id, op: "is", value: "done" },
    { propId: cost.id, op: "gte", value: "10" },
    { propId: owner.id, op: "contains", value: " JULIEN " },
    { propId: reviewed.id, op: "checked" },
    { propId: date.id, op: "after", value: "2026-11-18" },
    { propId: "deleted", op: "not_empty" },
  ];
  for (const [filters, expected] of [
    [all, ["r3"]],
    [[{ propId: owner.id, op: "contains", value: " " }], rows.map(({ id }) => id)],
    [[{ propId: cost.id, op: "empty" }], ["r4"]],
    [[{ propId: reviewed.id, op: "unchecked" }], ["r1", "r2", "r4", "r5"]],
  ]) {
    assert.deepEqual(applyView(rows, props, { filters, sorts: [] }).map(({ id }) => id), expected);
  }
});

test("board keeps empty configured lanes, places unassigned rows last and writes valid lane values", () => {
  assert.deepEqual(groupRows(rows, status).map(({ key }) => key), ["todo", "done", "\0"]);
  assert.deepEqual(boardGroups(rows, status).map(({ key, rows }) => [key, rows.map(({ id }) => id)]),
    [["todo", ["r1"]], ["done", ["r2", "r3", "r4"]], ["paused", []], ["\0", ["r5"]]]);
  assert.deepEqual(boardGroups(rows, reviewed).map(({ key, rows }) => [key, rows.length]),
    [["1", 1], ["0", 1], ["\0", 3]]);
  assert.deepEqual([laneValue(status, "done"), laneValue(reviewed, "1"), laneValue(reviewed, "0"), laneValue(status, "\0")],
    ["done", true, false, null]);
});

test("summaries and charts preserve empty measurements and count actual rows", () => {
  assert.equal(aggregate(rows.slice(1, 4), cost, "avg"), 10);
  assert.equal(aggregate([rows[3]], cost, "sum"), null);
  const chart = chartData(rows, props, {
    kind: "bar", x: status.id, series: [{ propId: null, agg: "count" }, { propId: cost.id, agg: "sum" }],
  });
  assert.deepEqual(chart.rows.map(({ x, s0, s1 }) => [x, s0, s1]), [["To do", 1, 30], ["Done", 3, 20], ["(empty)", 1, 0]]);
});

test("stored views support legacy tabs, fall back safely and preserve independent board settings", () => {
  assert.equal(parseTabs([]).active, "table");
  const board = makeTab("Board", props, "board");
  const chart = makeTab("Chart", props, "chart");
  const stored = parseTabs({ active: "board", tabs: [
    { id: "legacy", name: "Old table", config: { sorts: null, filters: [{ propId: cost.id, op: "prototype" }] } },
    board, chart, { ...chart, name: "Duplicate" },
  ] });
  assert.deepEqual(stored.tabs.map(({ name }) => name), ["Old table", "Board", "Chart"]);
  assert.equal(stored.active, "board");
  assert.deepEqual(stored.tabs[0].config.filters, []);
  assert.equal(stored.tabs[1].config.board, true);
  assert.equal(stored.tabs[1].config.groupBy, status.id);
  assert.equal(stored.tabs[2].config.chart.kind, "bar");
});
