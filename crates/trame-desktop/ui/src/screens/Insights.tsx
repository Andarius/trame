// Adapted from Trame app/web/src/app/Insights.tsx (licenses/trame-MIT.txt).
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { type BoardData, getStats, type StatsRow } from "../api";
import { agentName } from "../agents/presence";
import { BarChart } from "../charts";
import { CanvasPlot, chartColor } from "../charts/CanvasPlot";
import type { CanvasShape } from "../reconciler/canvas";
import { AgentIcon } from "../term/controls";
import { pagesById, projectOf, sessionTagKeys } from "../tree";
import { EmptyState, EntityIcon, SegToggle, usePreference } from "./controls";
import { burn, type CostParts, costOf, costParts, costSum, heatLevels, hourGrid, median, modelMix, topModels, usd, weekOf } from "./insights-stats";

const RANGES = [
  { value: "7", label: "7 days" }, { value: "30", label: "30 days" },
  { value: "90", label: "90 days" }, { value: "365", label: "1 year" },
];
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const PANEL = "flex min-w-0 flex-col gap-3 rounded-xl border border-line bg-panel p-4";
const SECTION_LABEL = "text-[10px] font-semibold tracking-[0.8px] text-ink-muted/75";
const LEVELS = [1, 0.35, 0.55, 0.75, 1];
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const fmt = (n: number) => n < 10_000 ? n.toLocaleString() : compact.format(n);
const percent = (n: number) => `${(n * 100).toFixed(n < 0.01 || n > 0.99 ? 1 : 0)}%`;
const duration = (d: number) => d < 1 ? `${Math.round(d * 24)}h` : `${d.toFixed(d < 10 ? 1 : 0)}d`;
const hours = (ms: number) => ms / HOUR;
const fmtHours = (ms: number) => hours(ms) < 10 ? hours(ms).toFixed(1) : fmt(Math.round(hours(ms)));
const localTokens = (r: StatsRow) => r.local ?? (r.out > 0 || r.cached > 0 ? r.tokens : 0);
type Stats = Awaited<ReturnType<typeof getStats>>;
type Period = { from: string; through: string };

function shifted(day: string, offset: number) {
  return new Date(Date.parse(day) + offset * DAY).toISOString().slice(0, 10);
}

function shortDate(day: string) {
  return new Date(`${day}T00:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function aggregate<T>(rows: readonly T[], value: (r: T) => number) {
  return rows.reduce((sum, row) => sum + value(row), 0);
}

function formatDelta(value: number | null, prev: number | null | undefined, points = false): { up: boolean; text: string } | null {
  if (value === null || prev == null) return null;
  if (points) {
    const change = (value - prev) * 100;
    return Math.abs(change) >= 0.05 ? { up: change > 0, text: `${Math.abs(change).toFixed(1)} pp` } : null;
  }
  if (!prev) return null;
  const change = Math.round(((value - prev) / prev) * 100);
  if (!change) return null;
  return { up: change > 0, text: change >= 1000 ? `${Math.round(value / prev)}×` : `${Math.abs(change)}%` };
}

function rangeStats(data: Stats, period: Period) {
  const within = <T extends { d: string }>(rows: T[]) => rows.filter((row) => row.d >= period.from && row.d <= period.through);
  const rows = within(data.rows);
  const parallel = within(data.parallel);
  const cards = within(data.cards);
  const closed = within(data.closed);
  const agentTime = within(data.agent_time);
  const msByProject = new Map<string, number>();
  for (const row of agentTime) {
    const key = row.p ?? "";
    msByProject.set(key, (msByProject.get(key) ?? 0) + row.ms);
  }
  const local = rows.filter((r) => localTokens(r) > 0 || r.cached > 0);
  const cached = aggregate(local, (r) => r.cached);
  const input = aggregate(local, (r) => Math.max(0, localTokens(r) - r.out));
  const linkedUsd = aggregate(cards, (c) => costOf(c) ?? 0);
  const linkedTokens = aggregate(cards, (c) => c.tokens);
  const machineTokens = aggregate(local, localTokens);
  const spend = costSum(rows);
  const untrackedUsd = Math.max(0, spend.usd - linkedUsd);
  const untrackedTokens = Math.max(0, machineTokens - linkedTokens);
  return {
    rows, closed, msByProject, hourly: within(data.hours),
    entries: aggregate(rows, (r) => r.entries),
    prompts: aggregate(rows, (r) => r.prompts), tokens: aggregate(rows, (r) => r.tokens),
    done: aggregate(rows, (r) => r.done), reopened: aggregate(rows, (r) => r.reopened ?? 0),
    prs: aggregate(rows, (r) => r.prs), merged: aggregate(rows, (r) => r.merged),
    agentMs: aggregate(agentTime, (r) => r.ms),
    peak: parallel.length ? Math.max(...parallel.map((r) => r.peak)) : null,
    cycle: median(closed.map((r) => r.days)), spend,
    untrackedUsd, untrackedTokens, machineTokens,
    cache: cached + input > 0 ? cached / (cached + input) : null,
  };
}

type WindowedStats = ReturnType<typeof rangeStats>;

function KpiCell({ label, hint, value, prev, note, format = fmt, loading, judge, border }: {
  label: string; hint?: string; value: number | null; prev?: number | null; note?: string;
  format?: (n: number) => string; loading?: boolean; judge?: "up" | "down"; border: string;
}) {
  const delta = formatDelta(value, prev);
  const tone = !delta || !judge ? "text-ink-muted" : delta.up === (judge === "up") ? "text-live" : "text-blocked";
  return (
    <div className={`flex min-w-0 flex-col gap-1 px-4 py-3.5 ${border}`} title={hint}>
      <span className={SECTION_LABEL}>{label}</span>
      <div className="flex flex-row items-baseline gap-2">
        <span className={`text-[24px] font-semibold leading-tight tabular-nums ${value ? "text-ink" : "text-ink-faint"}`}>
          {loading ? "…" : value === null ? "—" : format(value)}
        </span>
        {delta && <span className={`text-[11px] font-medium tabular-nums ${tone}`}>{delta.up ? "↗" : "↘"} {delta.text}</span>}
      </div>
      <span className="truncate text-[11px] text-ink-faint">
        {value === null && !loading ? "no data in this period" : note ?? ""}
      </span>
    </div>
  );
}

function PanelTitle({ title, note, badge }: { title: string; note?: string; badge?: ReactNode }) {
  return (
    <div className="flex flex-row flex-wrap items-center justify-between gap-2">
      <div className="flex flex-row flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
        <span className="text-[13.5px] font-semibold">{title}</span>
        {note && <span className="text-[11px] text-ink-muted">{note}</span>}
      </div>
      {badge}
    </div>
  );
}

function PanelEmpty({ children }: { children: ReactNode }) {
  return <span className="py-1 text-sm text-ink-muted/60">{children}</span>;
}

function ScopeBadge({ children, live }: { children: ReactNode; live?: boolean }) {
  return (
    <span className={`flex shrink-0 flex-row items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-medium ${
      live ? "border-live/30 bg-live/10 text-live" : "border-line bg-well text-ink-muted"
    }`}>
      {live && <span className="size-1.5 rounded-full bg-live" />}
      {children}
    </span>
  );
}

function Split({ wide, first, second, ratio = 3, gap = "gap-3.5" }: {
  wide: boolean; first: ReactNode; second: ReactNode; ratio?: number; gap?: string;
}) {
  return (
    <div className={`flex ${wide ? "flex-row" : "flex-col"} ${gap}`}>
      <div className="flex min-w-0 flex-col" style={wide ? { flexGrow: ratio, flexBasis: 0 } : undefined}>{first}</div>
      <div className="flex min-w-0 flex-col" style={wide ? { flexGrow: 5 - ratio, flexBasis: 0 } : undefined}>{second}</div>
    </div>
  );
}

function HeatLegend() {
  return (
    <div className="flex flex-row items-center gap-1 text-[10px] text-ink-faint" style={{ marginTop: -4 }}>
      <span>Less</span>
      {LEVELS.map((opacity, i) => <div key={i} className="size-2.5 rounded-sm" style={{ backgroundColor: i ? "copper" : "line", opacity }} />)}
      <span>More</span>
    </div>
  );
}

function Heatmap({ grid, columns, rows, details, label, today, level, hours }: {
  grid: (number | null)[][]; columns: string[]; rows: string[]; details: (row: number, col: number, value: number) => string; label: string;
  today?: number; level: (n: number) => number; hours?: boolean;
}) {
  return <CanvasPlot height={hours ? 133 : 161} label={label} draw={(width, hover) => {
    const shapes: CanvasShape[] = [];
    const cols = columns.length;
    const left = hours ? 28 : 29;
    const step = (width - left - 3) / cols;
    const top = hours ? 0 : 15;
    const cell = hours ? 14 : Math.min(18, step - 3);
    const rowStep = Math.max(6, cell + 3);
    if (step < 2) return { shapes };
    let lastColumnLabel = -100;
    columns.forEach((column, j) => {
      if (!column || (j - lastColumnLabel) * step < 26) return;
      lastColumnLabel = j;
      shapes.push({ kind: "text", x: left + j * step, y: hours ? 7 * rowStep + 1 : 0, text: column, size: 10, color: "ink-faint" });
    });
    rows.forEach((day, i) => {
      if (day) shapes.push({ kind: "text", x: 0, y: top + i * rowStep, text: day, size: 10, color: "ink-faint" });
      grid[i].forEach((value, j) => {
        if (value === null) return;
        const x = left + j * step;
        const y = top + i * rowStep;
        const markWidth = hours ? Math.max(1, step - 3) : Math.max(1, cell);
        const markHeight = Math.max(1, cell);
        if (j === columns.length - 1 && today === i) shapes.push({ kind: "rect", x: x - 1, y: y - 1, width: markWidth + 2, height: markHeight + 2, radius: 3, color: "ink-muted" });
        shapes.push({ kind: "rect", x, y, width: markWidth, height: markHeight, radius: Math.min(3, markWidth / 2), color: "line" });
        if (value > 0) shapes.push({ kind: "rect", x, y, width: markWidth, height: markHeight, radius: Math.min(3, markWidth / 2), color: "copper", opacity: LEVELS[level(value)] });
      });
    });
    const i = hover ? Math.floor((hover.y - top) / rowStep) : -1;
    const j = hover ? Math.floor((hover.x - left) / step) : -1;
    const value = grid[i]?.[j];
    const tip = hover && value != null ? { ...hover, label: details(i, j, value), items: [] } : undefined;
    return { shapes, tip };
  }} />;
}

function Streak({ rows, today, entries }: { rows: StatsRow[]; today: string; entries: number }) {
  const { weekStart, weeks, columns, grid, streak, longest, level } = useMemo(() => {
    const activity = new Map<string, number>();
    for (const r of rows) activity.set(r.d, (activity.get(r.d) ?? 0) + r.prompts + r.entries);
    const weekStart = weekOf(today);
    const since = shifted(weekStart, -52 * 7);
    const length = Math.round((Date.parse(today) - Date.parse(since)) / DAY) + 1;
    const values = Array.from({ length }, (_, i) => activity.get(shifted(since, i)) ?? 0);
    let longest = 0;
    let run = 0;
    for (const value of values) {
      run = value > 0 ? run + 1 : 0;
      longest = Math.max(longest, run);
    }
    let streak = 0;
    for (let i = values.length - (values.at(-1) ? 1 : 2); i >= 0 && values[i] > 0; i--) streak++;
    const weeks = Array.from({ length: 26 }, (_, i) => shifted(weekStart, 7 * (i - 25)));
    const before = (i: number) => weeks[i - 1] ?? shifted(weekStart, -7 * 26);
    const columns = weeks.map((day, i) => day.slice(0, 7) === before(i).slice(0, 7) ? "" : new Date(`${day}T00:00:00`).toLocaleDateString(undefined, { month: "short" }));
    const grid = DAYS.map((_, i) => weeks.map((week) => {
      const date = shifted(week, i);
      return date <= today ? activity.get(date) ?? 0 : null;
    }));
    return { weekStart, weeks, columns, grid, streak, longest, level: heatLevels(values) };
  }, [rows, today]);
  return (
    <div className={`${PANEL} flex-1 gap-2`}>
      <PanelTitle
        title={`${streak} day streak`}
        note={`longest ${longest} day${longest === 1 ? "" : "s"} · ${entries} worklog ${entries === 1 ? "entry" : "entries"} this period`}
        badge={<ScopeBadge>Last 26 weeks</ScopeBadge>}
      />
      <Heatmap grid={grid} columns={columns} rows={["Mon", "", "Wed", "", "Fri", "", ""]} label="Activity by date"
        today={Math.round((Date.parse(today) - Date.parse(weekStart)) / DAY)} level={level}
        details={(row, col, value) => `${shifted(weeks[col], row)} · ${fmt(value)} prompts and entries`} />
      <HeatLegend />
    </div>
  );
}

function PromptHours({ rows }: { rows: WindowedStats["hourly"] }) {
  const { grid, peak, max, level } = useMemo(() => {
    const grid = hourGrid(rows);
    const values = grid.flat();
    const max = Math.max(0, ...values);
    return { grid, peak: values.indexOf(max), max, level: heatLevels(values) };
  }, [rows]);
  const hour = (h: number) => `${String(h).padStart(2, "0")}:00`;
  return (
    <div className={`${PANEL} flex-1 gap-2`}>
      <PanelTitle title="When you prompt" note={max ? `busiest ${DAYS[Math.floor(peak / 24)]} ${hour(peak % 24)} · ${max} prompt${max === 1 ? "" : "s"}` : undefined} />
      {max > 0 ? <>
        <Heatmap grid={grid} columns={Array.from({ length: 24 }, (_, i) => i % 6 === 0 ? String(i) : "")} rows={DAYS} label="Prompts by weekday and hour"
          hours level={level} details={(row, col, value) => `${DAYS[row]} ${hour(col)} · ${fmt(value)} prompt${value === 1 ? "" : "s"}`} />
        <HeatLegend />
      </> : <PanelEmpty>No prompts in this period.</PanelEmpty>}
    </div>
  );
}

function ShareBar({ ratio, muted }: { ratio: number; muted?: boolean }) {
  return (
    <div className="h-2 min-w-[14px] flex-1 overflow-hidden rounded-full bg-hover">
      <div className={`h-full rounded-full ${muted ? "bg-chipline" : "bg-copper"}`} style={{ width: `${Math.max(2, ratio * 100)}%` }} />
    </div>
  );
}

function ByProject({ current, board, onOpenProject, onOpenBoard }: {
  current: WindowedStats; board: BoardData | null;
  onOpenProject?: (id: string) => void; onOpenBoard?: (q: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  type Row = { id: string | null; name: string; icon: string | null; glyph: string; n: number; ms: number; done: number; cycle: number[]; cost: number | null; unassigned: boolean };
  const { projectsList, unassigned, total } = useMemo(() => {
    const byKey = new Map<string, Row>();
    const projectById = new Map(board?.projects.map((p) => [p.id, p]));
    const get = (pid: string | null, repo: string | null) => {
      const project = pid ? projectById.get(pid) : undefined;
      const unassignedRow = !project;
      const name = project?.name ?? repo ?? "No project";
      const key = project ? project.id : (repo ? `repo:${repo}` : "none");
      const item = byKey.get(key) ?? {
        id: project?.id ?? null, name, icon: project?.icon ?? null,
        glyph: project ? "◎" : "◌", n: 0, ms: 0, done: 0, cycle: [], cost: null, unassigned: unassignedRow && !repo,
      };
      byKey.set(key, item);
      return item;
    };
    for (const r of current.rows) {
      const n = r.prompts + r.entries;
      const cost = costOf(r);
      if (!n && !r.done && cost === null) continue;
      const item = get(r.p, r.r);
      item.n += n;
      item.done += r.done;
      if (cost !== null) item.cost = (item.cost ?? 0) + cost;
    }
    for (const c of current.closed) get(c.p, null).cycle.push(c.days);
    for (const [pid, ms] of current.msByProject) {
      if (ms <= 0) continue;
      get(pid || null, null).ms += ms;
    }
    const all = [...byKey.entries()]
      .filter(([, item]) => item.n || item.done || item.cycle.length || item.cost || item.ms)
      .sort((a, b) => b[1].n - a[1].n || b[1].done - a[1].done || b[1].ms - a[1].ms);
    const noProj = all.find(([, item]) => item.unassigned)?.[1] ?? null;
    const named = all.filter(([, item]) => !item.unassigned);
    return { projectsList: named, unassigned: noProj, total: aggregate(all, ([, i]) => i.n) };
  }, [current, board]);

  const limit = 8;
  const shown = expanded ? projectsList : projectsList.slice(0, limit);
  const rest = expanded ? [] : projectsList.slice(limit);
  const restSummary = rest.length > 0 ? {
    n: aggregate(rest, ([, i]) => i.n),
    ms: aggregate(rest, ([, i]) => i.ms),
    done: aggregate(rest, ([, i]) => i.done),
    cost: rest.some(([, i]) => i.cost !== null) ? aggregate(rest, ([, i]) => i.cost ?? 0) : null,
    cycle: median(rest.flatMap(([, i]) => i.cycle)),
  } : null;

  const renderRow = (key: string, item: Row, opts?: { pinned?: boolean; onClick?: () => void; trail?: string }) => {
    const cycle = median(item.cycle);
    const share = total ? item.n / total : 0;
    const body = (
      <>
        <div className="flex w-[28%] shrink-0 flex-row items-center gap-1.5 text-[12px] text-ink-soft">
          <EntityIcon icon={item.icon} fallback={item.glyph} size={14} />
          <span className="min-w-0 flex-1 truncate">{item.name}</span>
        </div>
        <ShareBar ratio={share} muted={opts?.pinned} />
        <span className="w-8 shrink-0 whitespace-nowrap text-right tabular-nums">{Math.round(share * 100)}%</span>
        <span className="w-11 shrink-0 whitespace-nowrap text-right tabular-nums text-ink-faint">{item.ms > 0 ? `${fmtHours(item.ms)}h` : "—"}</span>
        <span className="w-[50px] shrink-0 whitespace-nowrap text-right font-medium tabular-nums text-ink-soft">{item.cost === null ? "—" : usd(item.cost)}</span>
        <span className="w-8 shrink-0 whitespace-nowrap text-right tabular-nums">{item.done}</span>
        <span className="w-10 shrink-0 whitespace-nowrap text-right tabular-nums">{cycle === null ? "—" : duration(cycle)}</span>
        <span className={`w-3.5 shrink-0 text-right ${opts?.pinned ? "text-copper" : "text-ink-faint"}`}>{opts?.trail ?? ""}</span>
      </>
    );
    const cls = `flex w-full flex-row items-center gap-2.5 rounded-md px-1.5 py-1 text-left text-[11px] text-ink-muted ${
      opts?.pinned ? "mt-1 border-t border-dashed border-line pt-2" : ""
    } ${opts?.onClick ? "hover:bg-hover" : ""}`;
    return opts?.onClick
      ? <button key={key} type="button" onClick={opts.onClick} className={cls}>{body}</button>
      : <div key={key} className={cls}>{body}</div>;
  };

  return (
    <div className={`${PANEL} flex-1`}>
      <PanelTitle title="By project" note={onOpenProject ? "click a project to open its Command Sheet" : undefined} />
      {projectsList.length === 0 && !unassigned ? <PanelEmpty>No activity in this period.</PanelEmpty> : (
        <div className="flex flex-col gap-1">
          <div className={`flex w-full flex-row items-center gap-2.5 border-b border-line-soft px-1.5 pb-1.5 ${SECTION_LABEL}`}>
            <span className="w-[28%] shrink-0">PROJECT</span>
            <span className="min-w-0 flex-1 truncate">ACTIVITY</span>
            <span className="w-8 shrink-0 text-right">%</span>
            <span className="w-11 shrink-0 text-right">TIME</span>
            <span className="w-[50px] shrink-0 text-right">COST</span>
            <span className="w-8 shrink-0 text-right">DONE</span>
            <span className="w-10 shrink-0 text-right">CYCLE</span>
            <span className="w-3.5 shrink-0" />
          </div>
          {shown.map(([key, item]) =>
            renderRow(key, item, {
              onClick: item.id && onOpenProject ? () => onOpenProject(item.id!) : undefined,
              trail: item.id && onOpenProject ? "›" : "",
            }),
          )}
          {restSummary && (
            <button type="button" onClick={() => setExpanded(true)}
              className="flex w-full flex-row items-center gap-2.5 rounded-md px-1.5 py-1 text-left text-[11px] text-ink-muted hover:bg-hover">
              <div className="flex w-[28%] shrink-0 flex-row items-center gap-1.5 text-[12px] text-ink-faint">
                <span className="w-3.5 text-center">⋯</span>
                <span className="min-w-0 flex-1 truncate">Other ({rest.length})</span>
              </div>
              <ShareBar ratio={total ? restSummary.n / total : 0} muted />
              <span className="w-8 shrink-0 text-right tabular-nums">{total ? Math.round((restSummary.n / total) * 100) : 0}%</span>
              <span className="w-11 shrink-0 text-right tabular-nums text-ink-faint">{restSummary.ms > 0 ? `${fmtHours(restSummary.ms)}h` : "—"}</span>
              <span className="w-[50px] shrink-0 text-right tabular-nums">{restSummary.cost === null ? "—" : usd(restSummary.cost)}</span>
              <span className="w-8 shrink-0 text-right tabular-nums">{restSummary.done}</span>
              <span className="w-10 shrink-0 text-right tabular-nums">{restSummary.cycle === null ? "—" : duration(restSummary.cycle)}</span>
              <span className="w-3.5 shrink-0 text-right text-ink-faint">▾</span>
            </button>
          )}
          {unassigned && renderRow("none", unassigned, {
            pinned: true,
            onClick: onOpenBoard ? () => onOpenBoard("no:project") : undefined,
            trail: onOpenBoard ? "↗" : "",
          })}
        </div>
      )}
      <span className="mt-auto text-[11px] text-ink-faint">
        Stalled cards, top costly cards, scoped graph, time &amp; timeline live on each Project Page.
      </span>
    </div>
  );
}

const PARTS: { key: keyof CostParts; label: string; color: string }[] = [
  { key: "read", label: "Cache reads", color: "chart-1" }, { key: "write", label: "Cache writes", color: "chart-2" },
  { key: "input", label: "Input", color: "chart-3" }, { key: "out", label: "Output", color: "chart-4" },
];

function GlobalSpendAndModels({ data, current, previous, period, daily }: {
  data: Stats; current: WindowedStats; previous: WindowedStats | null; period: Period; daily: boolean;
}) {
  const parts = costParts(current.rows);
  const partsTotal = aggregate(PARTS, ({ key }) => parts[key]);
  const activeParts = PARTS.filter(({ key }) => parts[key] > 0);
  const cacheDelta = formatDelta(current.cache, previous?.cache, true);

  const keys = topModels(data.rows);
  const mix = modelMix(current.rows, keys, daily ? (day) => day : weekOf);
  const color = (label: string) => keys.includes(label) ? chartColor(keys.indexOf(label)) : "ink-faint";
  const series = mix.keys.map((label) => ({ label, color: color(label) }));
  const buckets = new Map(mix.buckets);
  const bars = [];
  for (let day = daily ? period.from : weekOf(period.from); day <= period.through; day = shifted(day, daily ? 1 : 7)) {
    const values = buckets.get(day);
    bars.push({ label: shortDate(day), values: mix.keys.map((key) => values?.get(key) ?? 0) });
  }

  type Agent = { tokens: number; rows: StatsRow[]; models: Map<string, number> };
  const agents = new Map<string, Agent>();
  for (const row of current.rows) {
    if (!row.tokens) continue;
    const agent: Agent = agents.get(row.a) ?? { tokens: 0, rows: [], models: new Map() };
    agent.tokens += row.tokens;
    agent.rows.push(row);
    if (row.m) agent.models.set(row.m, (agent.models.get(row.m) ?? 0) + row.tokens);
    agents.set(row.a, agent);
  }
  const breakdown = [...agents].sort((a, b) => b[1].tokens - a[1].tokens);

  return (
    <div className={`${PANEL} flex-1`}>
      <PanelTitle
        title="Global spend & models"
        note={current.tokens > 0 ? `${fmt(current.tokens)} tokens · per ${daily ? "day" : "week"}` : undefined}
        badge={current.cache !== null ? (
          <ScopeBadge live>
            Cache hit {percent(current.cache)}{cacheDelta ? ` ${cacheDelta.up ? "↗" : "↘"} ${cacheDelta.text}` : ""}
          </ScopeBadge>
        ) : undefined}
      />
      {partsTotal > 0 && (
        <>
          <CanvasPlot height={12} label="Cost by kind of token" draw={(width) => {
            const shapes: CanvasShape[] = [];
            const usable = Math.max(0, width - (activeParts.length - 1) * 2);
            let x = 0;
            for (const { key, color: col } of activeParts) {
              const size = (usable * parts[key]) / partsTotal;
              shapes.push({ kind: "rect", x, y: 1, width: size, height: 10, radius: Math.min(3, size / 2), color: col });
              x += size + 2;
            }
            return { shapes };
          }} />
          <div className="grid grid-cols-2 gap-x-5 gap-y-1">
            {PARTS.map(({ key, color: col, label }) => (
              <div key={key} className="flex min-w-0 flex-row items-center gap-1.5 text-[11px] text-ink-muted">
                <div className="size-2 shrink-0 rounded-sm" style={{ backgroundColor: col }} />
                <span className="min-w-0 flex-1 truncate">{label}</span>
                <span className="tabular-nums text-ink-soft">{usd(parts[key])}</span>
                <span className="w-8 text-right tabular-nums text-ink-faint">{percent(parts[key] / partsTotal)}</span>
              </div>
            ))}
          </div>
        </>
      )}
      {current.tokens > 0 ? (
        <>
          <BarChart height={126} stacked data={bars} series={series} showLegend={false} />
          <div className="flex flex-col gap-1.5 border-t border-line-soft pt-2">
            {breakdown.map(([name, agent]) => {
              const cost = costSum(agent.rows);
              const top = [...agent.models].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([m]) => m).join(" · ");
              return (
                <div key={name} className="flex min-w-0 flex-row items-center gap-2 text-[11.5px]">
                  {name === "you" ? <div className="size-3.5 shrink-0 rounded-full bg-chipline" /> : <AgentIcon a={{ harness: name, icon: null }} />}
                  <span className="shrink-0 font-medium text-ink">{agentName(name)}</span>
                  <span className="min-w-0 flex-1 truncate text-ink-muted">{top}</span>
                  <span className="shrink-0 tabular-nums text-ink-soft">{fmt(agent.tokens)}</span>
                  {cost.covered > 0
                    ? <span className="w-12 shrink-0 text-right font-medium tabular-nums text-ink">{usd(cost.usd)}</span>
                    : <span className="shrink-0 rounded border border-line px-1 text-[9.5px] text-ink-faint">unpriced</span>}
                </div>
              );
            })}
          </div>
        </>
      ) : <PanelEmpty>No agent tokens in this period.</PanelEmpty>}
    </div>
  );
}

export function Insights({ board, onOpenProject, onOpenBoard, onOpenUntracked }: {
  board: BoardData | null;
  onOpenSession?: (id: string) => void;
  onOpenProject?: (id: string) => void;
  onOpenBoard?: (q: string) => void;
  onOpenUntracked?: () => void;
}) {
  const [range, setRange] = usePreference("trame:insightsRange", "30", (saved) => RANGES.some(({ value }) => value === saved) ? saved : "30");
  const [data, setData] = useState<Stats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [request, setRequest] = useState(0);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const load = async (retry = false) => {
      try {
        const next = await getStats();
        if (!active) return;
        setData(next);
        setError(null);
        if (next.prs.pending || next.devices.pending) timer = setTimeout(() => void load(true), 5000);
      } catch (e) {
        if (!active) return;
        if (retry) timer = setTimeout(() => void load(true), 5000);
        else setError(e instanceof Error ? e.message : String(e));
      }
    };
    void load();
    return () => { active = false; clearTimeout(timer); };
  }, [request]);

  const days = Number(range);
  const view = useMemo(() => {
    if (!data) return null;
    const period = { from: shifted(data.today, 1 - days), through: data.today };
    const prior = { from: shifted(data.today, 1 - days * 2), through: shifted(data.today, -days) };
    const previous = prior.from >= data.from && data.rows.some((r) => r.d < period.from) ? rangeStats(data, prior) : null;
    return { period, prior, current: rangeStats(data, period), previous, spending: burn(data.rows, data.today) };
  }, [data, days]);

  const uncategorized = useMemo(() => {
    if (!board) return { untagged: 0, noProject: 0 };
    const byId = pagesById(board.pages);
    let untagged = 0;
    let noProject = 0;
    for (const s of board.sessions) {
      if (sessionTagKeys(s, byId).length === 0) untagged++;
      if (!projectOf(s, byId)) noProject++;
    }
    return { untagged, noProject };
  }, [board]);

  if (error) return <EmptyState page><button type="button" onClick={() => { setError(null); setRequest((n) => n + 1); }}>Could not load insights · {error} · Retry</button></EmptyState>;
  if (!data || !view) return <EmptyState page>Reading the worklog and agent transcripts…</EmptyState>;

  const { current, previous, spending } = view;
  const wide = width >= 850;
  const fourCols = width >= 740;
  const monthShort = new Date(`${data.today}T00:00:00`).toLocaleDateString(undefined, { month: "short" });
  const unlinkedPct = current.spend.usd > 0
    ? current.untrackedUsd / current.spend.usd
    : current.machineTokens > 0 ? current.untrackedTokens / current.machineTokens : 0;
  const hasUnlinked = current.untrackedUsd > 0.005 || current.untrackedTokens > 0;
  const promptNote = [
    `${fmt(current.tokens)} tokens`,
    current.agentMs > 0 ? `${fmtHours(current.agentMs)}h agent` : null,
    current.peak ? `peak ${current.peak}` : null,
  ].filter(Boolean).join(" · ");
  const doneNote = [
    `${current.reopened} reopened`,
    current.cycle !== null ? `${duration(current.cycle)} median cycle` : null,
  ].filter(Boolean).join(" · ");

  return (
    <div id="insights" className="min-h-0 flex-1 overflow-y-auto" onLayout={(box) => setWidth(box.width)}>
      <div className="mx-auto flex w-full max-w-[1200px] flex-col gap-4 px-6 py-5">
        <div className="flex flex-row flex-wrap items-center justify-between gap-2">
          <div className="flex flex-row flex-wrap items-baseline gap-1.5 text-[12.5px] text-ink-soft">
            <span>{shortDate(view.period.from)} – {shortDate(view.period.through)}</span>
            {previous && <span className="text-ink-faint">· vs {shortDate(view.prior.from)} – {shortDate(view.prior.through)}</span>}
          </div>
          <SegToggle options={RANGES} value={range} onChange={setRange} />
        </div>

        {/* 4-column global KPI ribbon */}
        <div className={`grid overflow-hidden rounded-xl border border-line bg-panel ${fourCols ? "grid-cols-4" : "grid-cols-2"}`}>
          <KpiCell
            label="EST. COST"
            hint="list-price estimate of this machine's Claude tokens, cache reads and writes included"
            value={current.spend.usd}
            prev={previous?.spend.usd}
            format={usd}
            note={current.spend.covered < 0.995 ? `Claude list prices · ${percent(current.spend.covered)} of tokens` : "at list prices"}
            border={fourCols ? "" : "border-b border-line"}
          />
          <KpiCell
            label="PROMPTS & TIME"
            hint="messages typed to Claude Code, Codex and Vibe, plus tokens and agent presence time"
            value={current.prompts}
            prev={previous?.prompts}
            note={promptNote}
            border={fourCols ? "border-l border-line" : "border-b border-l border-line"}
          />
          <KpiCell
            label="CARDS DONE"
            hint="cards closed in this period, reopened count, and median cycle time"
            value={current.done}
            prev={previous?.done}
            judge="up"
            note={doneNote}
            border={fourCols ? "border-l border-line" : ""}
          />
          <KpiCell
            label="PRS MERGED"
            hint="your GitHub PRs and GitLab MRs merged, by merge date"
            value={current.merged}
            prev={previous?.merged}
            judge="up"
            loading={data.prs.pending && !data.prs.fetched}
            note={`${current.prs} card${current.prs === 1 ? "" : "s"} with a PR`}
            border="border-l border-line"
          />
        </div>

        {/* Uncategorized jump strip + calendar month pace */}
        <div className="flex flex-row flex-wrap items-center gap-2 rounded-xl border border-line bg-panel px-3 py-2">
          <ScopeBadge live>Uncategorized</ScopeBadge>
          <button
            type="button"
            onClick={() => onOpenBoard?.("no:tags")}
            title="Open the Board filtered to cards without direct or inherited story tags (no:tags)"
            className={`flex flex-row items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11.5px] ${
              uncategorized.untagged > 0
                ? "border-copper/45 bg-copper/10 text-ink-soft hover:border-copper"
                : "border-chipline bg-well text-ink-muted hover:border-copper/60"
            }`}
          >
            <span>◌ Untagged</span>
            <span className="font-semibold tabular-nums text-ink">{uncategorized.untagged} card{uncategorized.untagged === 1 ? "" : "s"}</span>
            <span className="font-medium text-copper">Board ↗</span>
          </button>
          <button
            type="button"
            onClick={() => onOpenBoard?.("no:project")}
            title="Open the Board filtered to cards with no project (no:project)"
            className="flex flex-row items-center gap-1.5 rounded-md border border-chipline bg-well px-2.5 py-1 text-[11.5px] text-ink-soft hover:border-copper/60"
          >
            <span>◌ No project</span>
            <span className="font-semibold tabular-nums text-ink">{uncategorized.noProject} card{uncategorized.noProject === 1 ? "" : "s"}</span>
            <span className="font-medium text-copper">Board ↗</span>
          </button>
          <button
            type="button"
            onClick={() => onOpenUntracked?.()}
            title="This machine's transcripts no card links to — open Agents › All sessions filtered to untracked"
            className={`flex flex-row items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11.5px] ${
              hasUnlinked
                ? "border-copper/45 bg-copper/10 text-ink-soft hover:border-copper"
                : "border-chipline bg-well text-ink-muted hover:border-copper/60"
            }`}
          >
            <span>◌ Unlinked spend</span>
            <span className="font-semibold tabular-nums text-ink">
              {current.spend.usd > 0 ? usd(current.untrackedUsd) : `${fmt(current.untrackedTokens)} tok`}
              {hasUnlinked ? ` · ${percent(unlinkedPct)}` : ""}
            </span>
            <span className="font-medium text-copper">Agents ↗</span>
          </button>
          <div className="ml-auto flex flex-row flex-wrap items-center gap-2 text-[11.5px] text-ink-muted">
            <ScopeBadge>{monthShort} pace</ScopeBadge>
            <div className="flex flex-row items-baseline gap-1 whitespace-nowrap tabular-nums">
              <span className="font-semibold text-ink">{usd(spending.mtd)}</span>
              <span>so far · on pace</span>
              <span className="font-semibold text-ink">{usd(spending.projected)}</span>
              <span>· last mo {usd(spending.last)}</span>
            </div>
          </div>
        </div>

        {/* Personal rhythm */}
        <Split
          wide={wide}
          first={<Streak rows={data.rows} today={data.today} entries={current.entries} />}
          second={<PromptHours rows={current.hourly} />}
        />

        {/* Cross-project comparison + Global spend & models */}
        <Split
          wide={wide}
          ratio={2.6}
          first={<ByProject current={current} board={board} onOpenProject={onOpenProject} onOpenBoard={onOpenBoard} />}
          second={<GlobalSpendAndModels data={data} current={current} previous={previous} period={view.period} daily={days <= 30} />}
        />

        <span className="text-[11px] text-ink-faint">
          Prompts and tokens come from the {fmt(data.scan.files)} Claude Code, Codex and Vibe transcripts on this machine
          {data.devices.others ? ` and ${data.devices.others} other ${data.devices.others === 1 ? "device" : "devices"} through the hub` : data.devices.hub ? " (other devices show up once they run this version)" : " only (no hub configured)"}.
          {" "}The worklog and cards come from Trame.
        </span>
      </div>
    </div>
  );
}
