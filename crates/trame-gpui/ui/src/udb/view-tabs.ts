// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/udb/view.tsx (licenses/trame-MIT.txt).
import type { UdbProp } from "../api.ts";
import { sanitizeChart } from "./chart.ts";
import { boardProperty, OP_LABEL, type Agg, type Filter, type Sort, type ViewConfig } from "./view-core.ts";

export type ViewTab = { id: string; name: string; config: ViewConfig };
export type ViewTabs = { tabs: ViewTab[]; active: string };
export type ViewKind = "Table" | "Board" | "Summary" | "Chart";

export function newId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function makeTab(kind: ViewKind, props: UdbProp[], id = newId()): ViewTab {
  const config: ViewConfig = { sorts: [], filters: [] };
  const group = props.find((p) => p.type === "select" || p.type === "relation");
  if (kind === "Board") {
    config.board = true;
    config.groupBy = boardProperty(props)?.id ?? null;
  }
  if (kind === "Summary") {
    config.summary = true;
    config.groupBy = group?.id ?? props.find((p) => p.type !== "title")?.id ?? null;
    config.aggs = {};
  }
  if (kind === "Chart") config.chart = { kind: "bar", x: group?.id ?? null, series: [{ propId: null, agg: "count" }] };
  return { id, name: kind, config };
}

export function parseTabs(raw: unknown): ViewTabs {
  const source = raw as Partial<ViewTabs> | null;
  const tabs: ViewTab[] = [];
  for (const tab of Array.isArray(source?.tabs) ? source.tabs : []) {
    if (!tab || typeof tab.id !== "string" || tabs.some(({ id }) => id === tab.id)) continue;
    const input = tab.config;
    if (!input || typeof input !== "object") continue;
    const sorts = (Array.isArray(input.sorts) ? input.sorts : []).filter((s): s is Sort =>
      !!s && typeof s.propId === "string" && (s.dir === 1 || s.dir === -1));
    const filters = (Array.isArray(input.filters) ? input.filters : []).filter((f): f is Filter =>
      !!f && typeof f.propId === "string" && typeof f.op === "string" && Object.prototype.hasOwnProperty.call(OP_LABEL, f.op) &&
      (f.value === undefined || typeof f.value === "string"));
    const aggs = Object.fromEntries(Object.entries(input.aggs ?? {}).filter(([, value]) =>
      typeof value === "string" && ["sum", "avg", "min", "max"].includes(value))) as Record<string, Agg>;
    tabs.push({
      id: tab.id,
      name: typeof tab.name === "string" && tab.name.trim() ? tab.name : "Table",
      config: {
        sorts, filters, aggs,
        groupBy: typeof input.groupBy === "string" ? input.groupBy : undefined,
        summary: input.summary === true,
        board: input.board === true,
        hidden: Array.isArray(input.hidden) ? input.hidden.filter((id) => typeof id === "string") : undefined,
        chart: sanitizeChart(input.chart),
      },
    });
  }
  if (!tabs.length) tabs.push(makeTab("Table", [], "table"));
  const active = tabs.find((t) => t.id === source?.active) ?? tabs[0];
  return { tabs, active: active.id };
}
