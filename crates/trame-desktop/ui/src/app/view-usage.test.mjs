import test from "node:test";
import assert from "node:assert/strict";
import { buildUsageRows, formatDwell, routeToViews } from "./view-usage-model.ts";

test("routeToViews maps primary views, sub-views, and overlays", () => {
  assert.deepEqual(
    routeToViews({ view: "board", termSel: "all", botSel: null, botsWindow: false, dueOpen: false }),
    ["board"],
  );
  assert.deepEqual(
    routeToViews({ view: "agents", termSel: "history", botSel: null, botsWindow: false, dueOpen: true }),
    ["agents", "agents:history", "due"],
  );
  assert.deepEqual(
    routeToViews({ view: "agents", termSel: "term:t1", botSel: null, botsWindow: true, dueOpen: false }),
    ["agents", "agents:term", "bots:window"],
  );
  assert.deepEqual(
    routeToViews({ view: "agents", termSel: "card-uuid-1", botSel: null, botsWindow: false, dueOpen: false }),
    ["agents", "agents:card"],
  );
  assert.deepEqual(
    routeToViews({ view: "bots", botSel: "run:r1", termSel: "all", botsWindow: false, dueOpen: false }),
    ["bots", "bots:run"],
  );
  assert.deepEqual(
    routeToViews({ view: "page:p1", pageKind: "project", termSel: "all", botSel: null, botsWindow: false, dueOpen: false }),
    ["page:project"],
  );
  assert.deepEqual(
    routeToViews({ view: "page:p1", pageKind: null, termSel: "all", botSel: null, botsWindow: false, dueOpen: false }),
    [],
  );
  assert.deepEqual(
    routeToViews({ view: "settings:plugin:k8s", termSel: "all", botSel: null, botsWindow: false, dueOpen: false }),
    ["settings"],
  );
  assert.deepEqual(
    routeToViews({ view: "plugin:cockpit", termSel: "all", botSel: null, botsWindow: false, dueOpen: false }),
    ["plugin:cockpit"],
  );
});

test("buildUsageRows includes zero-visit catalog, enabled plugins, saved views, and unknown recorded keys", () => {
  const rows = buildUsageRows(
    {
      board: { visits: 10, dwellMs: 65_000, firstSeen: "2026-12-20T10:00:00Z", lastSeen: "2026-12-21T10:00:00Z", days: ["2026-12-20", "2026-12-21"] },
      "plugin:old-removed": { visits: 2, dwellMs: 4_000, days: ["2026-12-20"] },
    },
    [
      { id: "k8s", label: "Kubernetes", enabled: true },
      { id: "disabled-one", label: "Disabled", enabled: false },
    ],
    [{ name: "Parked" }],
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  assert.equal(byId.get("board")?.visits, 10);
  assert.equal(byId.get("board")?.days, 2);
  assert.equal(byId.get("graph")?.visits, 0);
  assert.equal(byId.get("plugin:k8s")?.visits, 0);
  assert.equal(byId.get("plugin:k8s")?.label, "Kubernetes");
  assert.equal(byId.has("plugin:disabled-one"), false);
  assert.equal(byId.get("board-view:Parked")?.group, "Saved views");
  assert.equal(byId.get("plugin:old-removed")?.visits, 2);
});

test("formatDwell formats seconds, minutes, and hours", () => {
  assert.equal(formatDwell(500), "—");
  assert.equal(formatDwell(12_000), "12s");
  assert.equal(formatDwell(125_000), "2m 5s");
  assert.equal(formatDwell(3_720_000), "1h 2m");
});
