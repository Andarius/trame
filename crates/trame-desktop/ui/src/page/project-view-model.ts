// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import type {
  BoardData,
  BoardPage,
  CardUsage,
  PageChild,
  PageDetail,
  ProjectRange,
  ProjectShell,
  ProjectViewConfig,
  ProjectViewPatch,
  ProjectViewsSettings,
  ProjectWidgetId,
  Session,
  StatsRow,
  StatusDef,
} from "../api";
import { burn, costOf, costParts, costSum, heatLevels, median, topModels, weekOf } from "../screens/insights-stats.ts";
import { sessionTagKeys } from "../tree.ts";

export type ProjectStatsPayload = {
  today: string;
  from: string;
  rows: StatsRow[];
  cards: CardUsage[];
  closed: { s: string; p: string | null; d: string; days: number }[];
  agent_time?: { d: string; p?: string | null; a: string; ms: number }[];
  prs: { pending: boolean; fetched: boolean };
};

export const PROJECT_SHELLS: readonly { id: ProjectShell; label: string; short: string; description: string }[] = [
  { id: "mission", label: "Mission Control", short: "Mission", description: "Wide bento: triage bar, KPIs, aging radar, 3-column US/Tickets/Oldest deck, paginated active work & Insights." },
];

export const PROJECT_RANGES: readonly { value: ProjectRange; label: string }[] = [
  { value: "7", label: "7d" },
  { value: "30", label: "30d" },
  { value: "90", label: "90d" },
  { value: "365", label: "1y" },
];

export const PROJECT_WIDGETS: readonly { id: ProjectWidgetId; label: string; group: "Core" | "Insights" | "Views" }[] = [
  { id: "triage", label: "Recently finished PRs", group: "Core" },
  { id: "kpis", label: "KPI strip", group: "Insights" },
  { id: "open-us", label: "Open User Stories", group: "Core" },
  { id: "open-tickets", label: "Open Tickets", group: "Core" },
  { id: "oldest", label: "Oldest & Stalled", group: "Core" },
  { id: "age-radar", label: "Aging Radar", group: "Core" },
  { id: "in-progress", label: "In-progress sessions", group: "Core" },
  { id: "repos", label: "Repos", group: "Core" },
  { id: "notes-docs", label: "Notes & Docs", group: "Core" },
  { id: "time", label: "Time tab", group: "Views" },
  { id: "timeline", label: "Timeline tab", group: "Views" },
  { id: "graph", label: "Graph tab", group: "Views" },
  { id: "insights.heatmap", label: "Activity heatmap", group: "Insights" },
  { id: "insights.spend", label: "Month spend & split", group: "Insights" },
  { id: "insights.models", label: "Agents & models", group: "Insights" },
  { id: "insights.top-cards", label: "Most costly cards", group: "Insights" },
  { id: "insights.tags", label: "By tag", group: "Insights" },
];

const SHELL_SET = new Set<string>(PROJECT_SHELLS.map((s) => s.id));
const RANGE_SET = new Set<string>(PROJECT_RANGES.map((r) => r.value));
const WIDGET_SET = new Set<string>(PROJECT_WIDGETS.map((w) => w.id));

export const PRESET_SLOTS: Record<ProjectShell, Record<string, ProjectWidgetId[]>> = {
  mission: {
    top: ["triage", "kpis", "age-radar"],
    deck: ["open-us", "open-tickets", "oldest"],
    main: ["in-progress"],
    side: ["insights.heatmap", "insights.models", "insights.top-cards"],
    bottom: ["graph", "timeline", "time"],
  },
};

export const DEFAULT_PROJECT_VIEW: ProjectViewConfig = {
  shell: "mission",
  range: "30",
  stalledDays: 7,
  triageCollapsed: true,
};

export const DEFAULT_PROJECT_VIEWS: ProjectViewsSettings = {
  default: { ...DEFAULT_PROJECT_VIEW },
  overrides: {},
};

export type ResolvedProjectView = {
  shell: ProjectShell;
  range: ProjectRange;
  stalledDays: number;
  triageCollapsed: boolean;
  slots: Record<string, ProjectWidgetId[]>;
  hasOverride: boolean;
  /** Editable JSON form (omits `slots` when equal to the shell's preset). */
  editable: ProjectViewConfig;
};

function cloneSlots(slots: Record<string, ProjectWidgetId[]>): Record<string, ProjectWidgetId[]> {
  const out: Record<string, ProjectWidgetId[]> = {};
  for (const [k, list] of Object.entries(slots)) out[k] = [...list];
  return out;
}

function sanitizeSlots(raw: Record<string, ProjectWidgetId[]> | undefined): Record<string, ProjectWidgetId[]> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, ProjectWidgetId[]> = {};
  for (const [slot, items] of Object.entries(raw)) {
    const key = slot.trim();
    if (!key || !Array.isArray(items)) continue;
    const seen = new Set<ProjectWidgetId>();
    const list: ProjectWidgetId[] = [];
    for (const item of items) {
      if (typeof item === "string" && WIDGET_SET.has(item) && !seen.has(item as ProjectWidgetId)) {
        seen.add(item as ProjectWidgetId);
        list.push(item as ProjectWidgetId);
      }
    }
    out[key] = list;
  }
  return Object.keys(out).length ? out : undefined;
}

function clampStalled(n: unknown, fallback: number): number {
  if (typeof n !== "number" || !Number.isFinite(n)) return fallback;
  return Math.min(90, Math.max(1, Math.round(n)));
}

export function resolveProjectView(
  settings: ProjectViewsSettings | undefined,
  projectId: string,
): ResolvedProjectView {
  const base = settings?.default ?? DEFAULT_PROJECT_VIEW;
  const override = settings?.overrides?.[projectId];
  const baseShell: ProjectShell = SHELL_SET.has(base.shell) ? base.shell : "mission";
  const overrideShell = override?.shell && SHELL_SET.has(override.shell) ? override.shell : undefined;
  const shell: ProjectShell = overrideShell ?? baseShell;
  const range: ProjectRange =
    override?.range && RANGE_SET.has(override.range) ? override.range
    : RANGE_SET.has(base.range) ? base.range
    : "30";
  const stalledDays = clampStalled(override?.stalledDays, clampStalled(base.stalledDays, 7));
  const triageCollapsed =
    typeof override?.triageCollapsed === "boolean" ? override.triageCollapsed
    : typeof base.triageCollapsed === "boolean" ? base.triageCollapsed
    : true;

  // Changing shell in an override resets slots to the new shell's preset unless override.slots is explicitly provided.
  const preset = PRESET_SLOTS[shell];
  const customSlots =
    sanitizeSlots(override?.slots) ??
    (overrideShell && overrideShell !== baseShell ? undefined : sanitizeSlots(base.slots));
  const slots = cloneSlots(preset);
  if (customSlots) {
    for (const [k, list] of Object.entries(customSlots)) slots[k] = list;
  }
  const editable: ProjectViewConfig = {
    shell,
    range,
    stalledDays,
    triageCollapsed,
    ...(customSlots ? { slots: cloneSlots(slots) } : {}),
  };
  return { shell, range, stalledDays, triageCollapsed, slots, hasOverride: Boolean(override), editable };
}

export function isWidgetEnabled(resolved: ResolvedProjectView, widget: ProjectWidgetId): boolean {
  return Object.values(resolved.slots).some((list) => list.includes(widget));
}

const NATURAL_SLOT: Partial<Record<ProjectWidgetId, string>> = {
  repos: "top",
  "notes-docs": "main",
  "insights.spend": "side",
  "insights.tags": "side",
};

/** Toggle one widget on/off inside its natural slot for the current shell. */
export function toggleWidget(resolved: ResolvedProjectView, widget: ProjectWidgetId): ProjectViewConfig {
  const slots = cloneSlots(resolved.slots);
  const currentlyOn = isWidgetEnabled(resolved, widget);
  if (currentlyOn) {
    for (const key of Object.keys(slots)) {
      slots[key] = slots[key].filter((w) => w !== widget);
    }
  } else {
    const preset = PRESET_SLOTS[resolved.shell];
    const naturalSlot =
      Object.entries(preset).find(([, list]) => list.includes(widget))?.[0] ??
      NATURAL_SLOT[widget] ??
      "main";
    slots[naturalSlot] = [...(slots[naturalSlot] ?? []), widget];
  }
  return {
    shell: resolved.shell,
    range: resolved.range,
    stalledDays: resolved.stalledDays,
    triageCollapsed: resolved.triageCollapsed,
    slots,
  };
}

/** Parse and strictly validate JSON edited by the user in the Edit JSON modal. */
export function parseProjectViewJson(text: string): { ok: true; value: ProjectViewConfig } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { ok: false, error: `Invalid JSON: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Expected a JSON object with shell, range, stalledDays, triageCollapsed, and optional slots." };
  }
  const obj = raw as Record<string, unknown>;
  const shell = obj.shell ?? "mission";
  if (typeof shell !== "string" || !SHELL_SET.has(shell)) {
    return { ok: false, error: `Unknown shell "${String(shell)}". Use one of: ${PROJECT_SHELLS.map((s) => s.id).join(", ")}.` };
  }
  const range = obj.range ?? "30";
  if (typeof range !== "string" || !RANGE_SET.has(range)) {
    return { ok: false, error: `Unknown range "${String(range)}". Use one of: 7, 30, 90, 365.` };
  }
  const stalledDays = obj.stalledDays ?? 7;
  if (typeof stalledDays !== "number" || !Number.isFinite(stalledDays) || stalledDays < 1 || stalledDays > 90) {
    return { ok: false, error: "stalledDays must be a number between 1 and 90." };
  }
  const triageCollapsed = obj.triageCollapsed ?? true;
  if (typeof triageCollapsed !== "boolean") {
    return { ok: false, error: "triageCollapsed must be true or false." };
  }
  let slots: Record<string, ProjectWidgetId[]> | undefined;
  if (obj.slots !== undefined) {
    if (!obj.slots || typeof obj.slots !== "object" || Array.isArray(obj.slots)) {
      return { ok: false, error: "slots must be an object mapping slot names to arrays of widget IDs." };
    }
    slots = {};
    for (const [slotName, list] of Object.entries(obj.slots as Record<string, unknown>)) {
      if (!Array.isArray(list)) {
        return { ok: false, error: `slots.${slotName} must be an array of widget IDs.` };
      }
      const seen = new Set<ProjectWidgetId>();
      const valid: ProjectWidgetId[] = [];
      for (const item of list) {
        if (typeof item !== "string" || !WIDGET_SET.has(item)) {
          return { ok: false, error: `Unknown widget "${String(item)}" in slots.${slotName}.` };
        }
        if (!seen.has(item as ProjectWidgetId)) {
          seen.add(item as ProjectWidgetId);
          valid.push(item as ProjectWidgetId);
        }
      }
      slots[slotName] = valid;
    }
  }
  return {
    ok: true,
    value: {
      shell: shell as ProjectShell,
      range: range as ProjectRange,
      stalledDays: Math.round(stalledDays),
      triageCollapsed,
      ...(slots ? { slots } : {}),
    },
  };
}

/** Decode creation timestamp (ms) from a UUIDv7 id; returns null for non-v7 IDs. */
export function uuidV7TimestampMs(id: string): number | null {
  if (id.length < 15 || id[14] !== "7") return null;
  const hex = id.slice(0, 13).replace("-", "");
  if (!/^[0-9a-fA-F]{12}$/.test(hex)) return null;
  const ms = parseInt(hex, 16);
  return Number.isFinite(ms) ? ms : null;
}

const DAY = 86_400_000;

export type WorkItemKind = "us" | "ticket" | "card";
export type AgeBucket = "fresh" | "mid" | "aging" | "stale";

export type ProjectWorkItem = {
  id: string;
  kind: WorkItemKind;
  title: string;
  repo: string | null;
  status: string;
  statusColor: string;
  statusLabel: string;
  priority: string | null;
  idleDays: number;
  createdDays: number | null;
  nextStep: string | null;
  todosDone: number;
  todosTotal: number;
  openCards: number;
  costUsd: number | null;
  tokens: number;
  prompts: number;
  branch: string | null;
  tags: string[];
  prUrl: string | null;
};

export function ageBucketOf(days: number): AgeBucket {
  if (days < 3) return "fresh";
  if (days < 7) return "mid";
  if (days < 14) return "aging";
  return "stale";
}

function repoFromTitle(title: string): string | null {
  const m = /^([\w.-]+) — .+$/.exec(title);
  return m && !/^[A-Z]+-\d+$/.test(m[1]) ? m[1] : null;
}

function priorityOf(tags: readonly string[]): string | null {
  return tags.find((t) => /^p[0-4]$/i.test(t))?.toLowerCase() ?? null;
}

export function buildProjectWorkItems(params: {
  page: PageDetail;
  board?: BoardData | null;
  openSessions: Session[];
  allSessions: Session[];
  statuses: Map<string, StatusDef>;
  storyBySession: Map<string, string>;
  cardUsage?: Map<string, { cost: number | null; tokens: number; prompts: number }>;
  now?: number;
}): {
  stories: ProjectWorkItem[];
  tickets: ProjectWorkItem[];
  cards: ProjectWorkItem[];
  all: ProjectWorkItem[];
} {
  const { page, board, openSessions, allSessions, statuses, storyBySession, cardUsage, now = Date.now() } = params;
  const repoById = new Map((board?.projects.find((p) => p.id === page.id)?.repos ?? []).map((r) => [r.id, r.name]));
  const sessionRepo = (s: Session) =>
    (s.repo_id ? repoById.get(s.repo_id) : undefined) ??
    repoFromTitle(s.title) ??
    (s.repo_path ? s.repo_path.split(/[\\/]/).filter(Boolean).at(-1) ?? null : null);

  const openByStory = new Map<string, Session[]>();
  const allByStory = new Map<string, Session[]>();
  for (const s of openSessions) {
    const sid = storyBySession.get(s.id);
    if (sid) {
      const list = openByStory.get(sid) ?? [];
      list.push(s);
      openByStory.set(sid, list);
    }
  }
  for (const s of allSessions) {
    const sid = storyBySession.get(s.id);
    if (sid) {
      const list = allByStory.get(sid) ?? [];
      list.push(s);
      allByStory.set(sid, list);
    }
  }

  const stories: ProjectWorkItem[] = [];
  const tickets: ProjectWorkItem[] = [];

  for (const child of page.children) {
    if (child.kind !== "story" || child.status === "archived") continue;
    const isTicket = child.mark_role === "ticket";
    const linkedOpen = openByStory.get(child.id) ?? [];
    const linkedAll = allByStory.get(child.id) ?? [];
    const idleMs = Math.max(0, now - Date.parse(child.updated_at));
    const createdMs = uuidV7TimestampMs(child.id);
    let cost: number | null = null;
    let tokens = 0;
    let prompts = 0;
    for (const s of linkedAll) {
      const u = cardUsage?.get(s.id);
      if (!u) continue;
      tokens += u.tokens;
      prompts += u.prompts;
      if (u.cost !== null) cost = (cost ?? 0) + u.cost;
    }
    const primaryCard = linkedOpen[0];
    const st = primaryCard ? statuses.get(primaryCard.status) : undefined;
    const item: ProjectWorkItem = {
      id: child.id,
      kind: isTicket ? "ticket" : "us",
      title: child.title || (isTicket ? "Untitled ticket" : "Untitled story"),
      repo: primaryCard ? sessionRepo(primaryCard) : null,
      status: primaryCard?.status ?? child.status ?? "open",
      statusColor: st?.color ?? (isTicket ? "#c98a63" : "#7bd88f"),
      statusLabel: st?.label ?? (child.status || "open"),
      priority: priorityOf(child.tags),
      idleDays: Math.floor(idleMs / DAY),
      createdDays: createdMs !== null ? Math.floor(Math.max(0, now - createdMs) / DAY) : null,
      nextStep: primaryCard?.next_step ?? null,
      todosDone: child.todos_done ?? 0,
      todosTotal: child.todos ?? 0,
      openCards: linkedOpen.length,
      costUsd: cost,
      tokens,
      prompts,
      branch: primaryCard?.branch ?? null,
      tags: child.tags,
      prUrl: primaryCard?.pr_url ?? null,
    };
    if (isTicket) tickets.push(item);
    else stories.push(item);
  }

  const cards: ProjectWorkItem[] = openSessions.map((s) => {
    const st = statuses.get(s.status);
    const u = cardUsage?.get(s.id);
    const idleMs = Math.max(0, now - Date.parse(s.last_touched));
    return {
      id: s.id,
      kind: "card",
      title: s.title || "Untitled session",
      repo: sessionRepo(s),
      status: s.status,
      statusColor: st?.color ?? "#8b93a3",
      statusLabel: st?.label ?? s.status,
      priority: priorityOf(s.tags),
      idleDays: Math.floor(idleMs / DAY),
      createdDays: null,
      nextStep: s.next_step ?? (s.summary || null),
      todosDone: 0,
      todosTotal: 0,
      openCards: 1,
      costUsd: u?.cost ?? null,
      tokens: u?.tokens ?? 0,
      prompts: u?.prompts ?? 0,
      branch: s.branch,
      tags: s.tags,
      prUrl: s.pr_url,
    };
  });

  stories.sort((a, b) => a.idleDays - b.idleDays);
  tickets.sort((a, b) => a.idleDays - b.idleDays);
  const all = [...stories, ...tickets, ...cards].sort((a, b) => b.idleDays - a.idleDays);
  return { stories, tickets, cards, all };
}

function shifted(day: string, offset: number): string {
  return new Date(Date.parse(day) + offset * DAY).toISOString().slice(0, 10);
}

function sumBy<T>(rows: readonly T[], fn: (r: T) => number): number {
  return rows.reduce((acc, r) => acc + fn(r), 0);
}

export type ProjectWindowMetrics = {
  done: number;
  reopened: number;
  prs: number;
  merged: number;
  cycle: number | null;
  closedCount: number;
  prompts: number;
  entries: number;
  tokens: number;
  agentMs: number;
  byAgent: [string, number][];
  spendUsd: number;
  spendCovered: number;
  costCard: number | null;
  costCardCount: number;
  cache: number | null;
};

export type ProjectStatsSlice = {
  current: ProjectWindowMetrics;
  previous: ProjectWindowMetrics | null;
  burn: { mtd: number; projected: number; last: number };
  costParts: { input: number; write: number; read: number; out: number };
  models: { name: string; agent: string; tokens: number; cost: number | null; pct: number; colorIndex: number }[];
  topCards: { id: string; tokens: number; prompts: number; sub: number; cost: number | null }[];
  cardUsage: Map<string, { cost: number | null; tokens: number; prompts: number }>;
  heatmap: {
    weeks: string[];
    columns: string[];
    grid: (number | null)[][];
    streak: number;
    longest: number;
    todayRow: number;
    level: (n: number) => number;
  };
};

function computeWindow(
  rows: StatsRow[],
  closed: { s: string; p: string | null; d: string; days: number }[],
  cards: CardUsage[],
  agentTime: { d: string; p?: string | null; a: string; ms: number }[],
): { metrics: ProjectWindowMetrics; perCard: Map<string, { prompts: number; tokens: number; sub: number; cost: number | null }> } {
  const localTokens = (r: StatsRow) => r.local ?? (r.out > 0 || r.cached > 0 ? r.tokens : 0);
  const local = rows.filter((r) => localTokens(r) > 0 || r.cached > 0);
  const cached = sumBy(local, (r) => r.cached);
  const input = sumBy(local, (r) => Math.max(0, localTokens(r) - r.out));
  const byAgentMap = new Map<string, number>();
  for (const r of agentTime) byAgentMap.set(r.a, (byAgentMap.get(r.a) ?? 0) + r.ms);
  const byAgent = [...byAgentMap].sort((a, b) => b[1] - a[1]);
  const perCard = new Map<string, { prompts: number; tokens: number; sub: number; cost: number | null }>();
  for (const c of cards) {
    const cur = perCard.get(c.s) ?? { prompts: 0, tokens: 0, sub: 0, cost: null };
    cur.prompts += c.prompts;
    cur.tokens += c.tokens;
    cur.sub += c.sub ?? 0;
    const cost = costOf(c);
    if (cost !== null) cur.cost = (cur.cost ?? 0) + cost;
    perCard.set(c.s, cur);
  }
  const cardCosts = [...perCard.values()].flatMap((c) => (c.cost ? [c.cost] : []));
  const spend = costSum(rows);
  return {
    perCard,
    metrics: {
      done: sumBy(rows, (r) => r.done),
      reopened: sumBy(rows, (r) => r.reopened ?? 0),
      prs: sumBy(rows, (r) => r.prs),
      merged: sumBy(rows, (r) => r.merged),
      cycle: median(closed.map((c) => c.days)),
      closedCount: closed.length,
      prompts: sumBy(rows, (r) => r.prompts),
      entries: sumBy(rows, (r) => r.entries),
      tokens: sumBy(rows, (r) => r.tokens),
      agentMs: sumBy(agentTime, (r) => r.ms),
      byAgent,
      spendUsd: spend.usd,
      spendCovered: spend.covered,
      costCard: median(cardCosts),
      costCardCount: cardCosts.length,
      cache: cached + input > 0 ? cached / (cached + input) : null,
    },
  };
}

/** Scope `/api/stats` to a single project using `p === projectId` and project session IDs. */
export function sliceProjectStats(
  data: ProjectStatsPayload,
  projectId: string,
  projectSessionIds: ReadonlySet<string>,
  rangeDays: number,
): ProjectStatsSlice {
  const projRows = data.rows.filter((r) => r.p === projectId);
  const projClosed = data.closed.filter((c) => c.p === projectId);
  const projCards = data.cards.filter((c) => projectSessionIds.has(c.s));
  const projAgentTime = (data.agent_time ?? []).filter((r) => r.p === projectId);

  const from = shifted(data.today, 1 - rangeDays);
  const through = data.today;
  const priorFrom = shifted(data.today, 1 - rangeDays * 2);
  const priorThrough = shifted(data.today, -rangeDays);

  const within = <T extends { d: string }>(list: T[], lo: string, hi: string) =>
    list.filter((r) => r.d >= lo && r.d <= hi);

  const curRows = within(projRows, from, through);
  const curClosed = within(projClosed, from, through);
  const curCards = within(projCards, from, through);
  const curAgentTime = within(projAgentTime, from, through);
  const cur = computeWindow(curRows, curClosed, curCards, curAgentTime);

  const hasPrior = priorFrom >= data.from && (projRows.some((r) => r.d < from) || projAgentTime.some((r) => r.d < from));
  const previous = hasPrior
    ? computeWindow(
        within(projRows, priorFrom, priorThrough),
        within(projClosed, priorFrom, priorThrough),
        within(projCards, priorFrom, priorThrough),
        within(projAgentTime, priorFrom, priorThrough),
      ).metrics
    : null;

  // Model breakdown across the current period
  const keys = topModels(projRows);
  const byModel = new Map<string, { agent: string; tokens: number; rows: StatsRow[] }>();
  for (const r of curRows) {
    if (!r.m || !r.tokens) continue;
    const entry = byModel.get(r.m) ?? { agent: r.a, tokens: 0, rows: [] };
    entry.tokens += r.tokens;
    entry.rows.push(r);
    byModel.set(r.m, entry);
  }
  const totalModelTokens = sumBy([...byModel.values()], (m) => m.tokens);
  const models = [...byModel.entries()]
    .sort((a, b) => b[1].tokens - a[1].tokens)
    .slice(0, 6)
    .map(([name, info]) => {
      const c = costSum(info.rows);
      return {
        name,
        agent: info.agent,
        tokens: info.tokens,
        cost: c.covered > 0 ? c.usd : null,
        pct: totalModelTokens ? Math.round((info.tokens / totalModelTokens) * 100) : 0,
        colorIndex: keys.includes(name) ? keys.indexOf(name) : -1,
      };
    });

  // 18-week activity heatmap + streak scoped to this project
  const activity = new Map<string, number>();
  for (const r of projRows) activity.set(r.d, (activity.get(r.d) ?? 0) + r.prompts + r.entries);
  const weekStart = weekOf(data.today);
  const since = shifted(weekStart, -52 * 7);
  const span = Math.round((Date.parse(data.today) - Date.parse(since)) / DAY) + 1;
  const allDays = Array.from({ length: span }, (_, i) => activity.get(shifted(since, i)) ?? 0);
  let longest = 0;
  let run = 0;
  for (const v of allDays) {
    run = v > 0 ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  let streak = 0;
  for (let i = allDays.length - (allDays.at(-1) ? 1 : 2); i >= 0 && allDays[i] > 0; i--) streak++;
  const weeks = Array.from({ length: 18 }, (_, i) => shifted(weekStart, 7 * (i - 17)));
  const before = (i: number) => weeks[i - 1] ?? shifted(weekStart, -7 * 18);
  const columns = weeks.map((d, i) =>
    d.slice(0, 7) === before(i).slice(0, 7)
      ? ""
      : new Date(`${d}T00:00:00`).toLocaleDateString(undefined, { month: "short" }),
  );
  const grid = Array.from({ length: 7 }, (_, row) =>
    weeks.map((week) => {
      const date = shifted(week, row);
      return date <= data.today ? activity.get(date) ?? 0 : null;
    }),
  );

  // Per-card usage across the full period for costliest cards + work-item annotations
  const cardUsage = new Map<string, { cost: number | null; tokens: number; prompts: number }>();
  for (const [id, info] of cur.perCard) {
    cardUsage.set(id, { cost: info.cost, tokens: info.tokens, prompts: info.prompts });
  }
  const topCards = [...cur.perCard.entries()]
    .filter(([, c]) => c.tokens > 0)
    .sort((a, b) => (b[1].cost ?? -1) - (a[1].cost ?? -1) || b[1].tokens - a[1].tokens)
    .slice(0, 6)
    .map(([id, c]) => ({ id, ...c }));

  return {
    current: cur.metrics,
    previous,
    burn: burn(projRows, data.today),
    costParts: costParts(curRows),
    models,
    topCards,
    cardUsage,
    heatmap: {
      weeks,
      columns,
      grid,
      streak,
      longest,
      todayRow: Math.round((Date.parse(data.today) - Date.parse(weekStart)) / DAY),
      level: heatLevels(allDays),
    },
  };
}

export function projectRangePeriod(today: string, rangeDays: number): { from: string; through: string } {
  return { from: shifted(today, 1 - rangeDays), through: today };
}

export type ProjectTagRow = { key: string; count: number; cost: number | null };

/** Per-tag card count and spend (story tags inherited; multi-tag cards overlap) plus untagged count/spend. */
export function projectTagBreakdown(
  sessions: readonly Session[],
  byId: Map<string, BoardPage>,
  cardUsage?: Map<string, { cost: number | null; tokens: number; prompts: number }>,
): { tags: ProjectTagRow[]; untagged: { count: number; cost: number | null } } {
  const byTag = new Map<string, { count: number; cost: number | null }>();
  const untagged = { count: 0, cost: null as number | null };
  for (const s of sessions) {
    const keys = sessionTagKeys(s, byId);
    const cost = cardUsage?.get(s.id)?.cost ?? null;
    if (keys.length === 0) {
      untagged.count++;
      if (cost !== null) untagged.cost = (untagged.cost ?? 0) + cost;
      continue;
    }
    for (const key of keys) {
      const cur = byTag.get(key) ?? { count: 0, cost: null };
      cur.count++;
      if (cost !== null) cur.cost = (cur.cost ?? 0) + cost;
      byTag.set(key, cur);
    }
  }
  const tags = [...byTag.entries()]
    .map(([key, v]) => ({ key, ...v }))
    .sort((a, b) => b.count - a.count || (b.cost ?? -1) - (a.cost ?? -1) || a.key.localeCompare(b.key));
  return { tags, untagged };
}
