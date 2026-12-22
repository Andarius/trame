// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

export type ViewGroup =
  | "Sessions"
  | "Pages & Databases"
  | "Agents"
  | "Bots"
  | "Screens"
  | "Time"
  | "Saved views"
  | "Plugins"
  | "Other";

export type ViewCatalogEntry = {
  id: string;
  label: string;
  group: ViewGroup;
  sub?: boolean;
};

export const VIEW_CATALOG: readonly ViewCatalogEntry[] = [
  { id: "board", label: "Board", group: "Sessions" },
  { id: "list", label: "List", group: "Sessions" },
  { id: "graph", label: "Graph", group: "Sessions" },
  { id: "timeline", label: "Timeline", group: "Sessions" },
  { id: "timeline:gantt", label: "Timeline › Gantt", group: "Sessions", sub: true },
  { id: "timeline:journal", label: "Timeline › Journal", group: "Sessions", sub: true },
  { id: "card", label: "Card full view", group: "Sessions" },

  { id: "page:project", label: "Project page", group: "Pages & Databases" },
  { id: "project:deep:graph", label: "Project › Scoped Graph", group: "Pages & Databases", sub: true },
  { id: "project:deep:timeline", label: "Project › Scoped Timeline", group: "Pages & Databases", sub: true },
  { id: "project:deep:time", label: "Project › Scoped Time", group: "Pages & Databases", sub: true },
  { id: "page:story", label: "Story page", group: "Pages & Databases" },
  { id: "page:doc", label: "Document page", group: "Pages & Databases" },
  { id: "page:wave", label: "Wave panel", group: "Pages & Databases", sub: true },
  { id: "client", label: "Client view (legacy)", group: "Pages & Databases" },
  { id: "db", label: "Database", group: "Pages & Databases" },
  { id: "db:table", label: "Database › Table", group: "Pages & Databases", sub: true },
  { id: "db:board", label: "Database › Board", group: "Pages & Databases", sub: true },
  { id: "db:summary", label: "Database › Summary", group: "Pages & Databases", sub: true },
  { id: "db:chart", label: "Database › Chart", group: "Pages & Databases", sub: true },

  { id: "agents", label: "Agents", group: "Agents" },
  { id: "agents:all", label: "Agents › All terminals", group: "Agents", sub: true },
  { id: "agents:term", label: "Agents › Terminal shell", group: "Agents", sub: true },
  { id: "agents:card", label: "Agents › Card terminals", group: "Agents", sub: true },
  { id: "agents:project", label: "Agents › Project terminals", group: "Agents", sub: true },
  { id: "agents:agent", label: "Agents › Agent view", group: "Agents", sub: true },
  { id: "agents:history", label: "Agents › All sessions", group: "Agents", sub: true },
  { id: "agents:recent", label: "Agents › Recent transcript", group: "Agents", sub: true },

  { id: "bots", label: "Bots", group: "Bots" },
  { id: "bots:all", label: "Bots › All bots", group: "Bots", sub: true },
  { id: "bots:detail", label: "Bots › Bot page", group: "Bots", sub: true },
  { id: "bots:run", label: "Bots › Bot run", group: "Bots", sub: true },
  { id: "bots:window", label: "Bots › Popout window", group: "Bots", sub: true },

  { id: "explore", label: "Explore", group: "Screens" },
  { id: "insights", label: "Insights", group: "Screens" },
  { id: "due", label: "Due sidebar", group: "Screens" },
  { id: "settings", label: "Settings", group: "Screens" },
  { id: "diagnostics", label: "Diagnostics", group: "Screens" },

  { id: "time:overview", label: "Time › Overview", group: "Time", sub: true },
  { id: "time:overview:overview", label: "Time › Overview › Summary", group: "Time", sub: true },
  { id: "time:overview:feature", label: "Time › Overview › Feature vs demand", group: "Time", sub: true },
  { id: "time:overview:stories", label: "Time › Overview › Story explorer", group: "Time", sub: true },
  { id: "time:overview:fragmentation", label: "Time › Overview › Fragmentation", group: "Time", sub: true },
  { id: "time:overview:rhythm", label: "Time › Overview › Work rhythm", group: "Time", sub: true },
  { id: "time:deep", label: "Time › Deep dive", group: "Time", sub: true },
  { id: "time:deep:portfolio", label: "Time › Deep dive › Time portfolio", group: "Time", sub: true },
  { id: "time:deep:main", label: "Time › Deep dive › Main vs interruptions", group: "Time", sub: true },
  { id: "time:deep:fragmentation", label: "Time › Deep dive › Daily fragmentation", group: "Time", sub: true },
  { id: "time:deep:rhythm", label: "Time › Deep dive › Rhythm & cadence", group: "Time", sub: true },
  { id: "time:deep:lifecycles", label: "Time › Deep dive › Lifecycles & leverage", group: "Time", sub: true },
];

export type RouteState = {
  view: string;
  termSel: string;
  botSel: string | null;
  botsWindow: boolean;
  dueOpen: boolean;
  pageKind?: string | null;
};

/** Maps the current App state to the canonical view/sub-view IDs currently visible. */
export function routeToViews(state: RouteState): string[] {
  const out: string[] = [];
  const { view, termSel, botSel, botsWindow, dueOpen, pageKind } = state;

  if (view === "board" || view === "list" || view === "graph" || view === "timeline"
    || view === "explore" || view === "insights" || view === "diagnostics") {
    out.push(view);
  } else if (view === "settings" || view.startsWith("settings:")) {
    out.push("settings");
  } else if (view === "agents") {
    out.push("agents");
    if (termSel === "all") out.push("agents:all");
    else if (termSel === "history") out.push("agents:history");
    else if (termSel.startsWith("term:")) out.push("agents:term");
    else if (termSel.startsWith("project:")) out.push("agents:project");
    else if (termSel.startsWith("agent:")) out.push("agents:agent");
    else if (termSel.startsWith("recent:")) out.push("agents:recent");
    else if (termSel && termSel !== "plain") out.push("agents:card");
  } else if (view === "bots") {
    out.push("bots");
    if (botSel === null) out.push("bots:all");
    else if (botSel.startsWith("run:")) out.push("bots:run");
    else out.push("bots:detail");
  } else if (view.startsWith("page:")) {
    if (pageKind === "project") out.push("page:project");
    else if (pageKind === "story") out.push("page:story");
    else if (pageKind === "page") out.push("page:doc");
    // defer while page metadata hasn't loaded yet
  } else if (view.startsWith("card:")) {
    out.push("card");
  } else if (view.startsWith("client:")) {
    out.push("client");
  } else if (view.startsWith("db:")) {
    out.push("db");
  } else if (view.startsWith("plugin:")) {
    const id = view.slice("plugin:".length);
    if (id) out.push(`plugin:${id}`);
  }

  if (botsWindow) out.push("bots:window");
  if (dueOpen) out.push("due");
  return out;
}

export type StoredViewStats = {
  visits: number;
  dwellMs: number;
  firstSeen?: string;
  lastSeen?: string;
  days: string[];
};

export type UsageRow = {
  id: string;
  label: string;
  group: ViewGroup;
  sub: boolean;
  visits: number;
  dwellMs: number;
  days: number;
  firstSeen: string | null;
  lastSeen: string | null;
};

/** Merges recorded stats with the full view catalog, enabled plugins, and saved board views so zero-visit views appear. */
export function buildUsageRows(
  recorded: Record<string, StoredViewStats>,
  plugins: readonly { id: string; label: string; enabled?: boolean }[],
  boardViews: readonly { name: string }[],
): UsageRow[] {
  const catalog: ViewCatalogEntry[] = [...VIEW_CATALOG];
  const seen = new Set(catalog.map((c) => c.id));

  for (const bv of boardViews) {
    const id = `board-view:${bv.name}`;
    if (!seen.has(id)) {
      seen.add(id);
      catalog.push({ id, label: `Saved view › ${bv.name}`, group: "Saved views", sub: true });
    }
  }
  for (const p of plugins) {
    if (p.enabled === false) continue;
    const id = `plugin:${p.id}`;
    if (!seen.has(id)) {
      seen.add(id);
      catalog.push({ id, label: p.label || p.id, group: "Plugins" });
    }
  }
  for (const id of Object.keys(recorded)) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (id.startsWith("plugin:")) {
      catalog.push({ id, label: id.slice("plugin:".length), group: "Plugins" });
    } else if (id.startsWith("board-view:")) {
      catalog.push({ id, label: `Saved view › ${id.slice("board-view:".length)}`, group: "Saved views", sub: true });
    } else {
      catalog.push({ id, label: id, group: "Other" });
    }
  }

  return catalog.map((entry) => {
    const stat = recorded[entry.id];
    return {
      id: entry.id,
      label: entry.label,
      group: entry.group,
      sub: !!entry.sub,
      visits: stat?.visits ?? 0,
      dwellMs: stat?.dwellMs ?? 0,
      days: stat?.days?.length ?? 0,
      firstSeen: stat?.firstSeen ?? null,
      lastSeen: stat?.lastSeen ?? null,
    };
  });
}

export function localDay(d: Date = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function formatDwell(ms: number): string {
  if (ms < 1000) return "—";
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
}
