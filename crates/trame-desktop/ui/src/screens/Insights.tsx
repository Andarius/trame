// Adapted from Trame app/web/src/app/Insights.tsx (licenses/trame-MIT.txt).
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { type BoardData, getStats, type StatsRow } from "../api";
import { agentName } from "../agents/presence";
import { BarChart } from "../charts";
import { CanvasPlot, chartColor } from "../charts/CanvasPlot";
import type { CanvasShape } from "../reconciler/canvas";
import { boardStatuses, daysSince } from "../sessions/board-model";
import { AgentIcon } from "../term/controls";
import { EmptyState, EntityIcon, SegToggle, usePreference } from "./controls";
import { TimeTab } from "./time/TimeTab";
import { burn, type CostParts, costOf, costParts, costSum, heatLevels, hourGrid, median, modelMix, topModels, usd, weekOf } from "./insights-stats";

const RANGES = [
  { value: "7", label: "7 days" }, { value: "30", label: "30 days" },
  { value: "90", label: "90 days" }, { value: "365", label: "1 year" },
];
const TABS = [{ value: "general", label: "General", id: "insights-tab-general" }, { value: "time", label: "Time", id: "insights-tab-time" }];
const RANKS = [{ value: "cost", label: "Est. cost" }, { value: "tokens", label: "Tokens" }];
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const PANEL = "flex min-w-0 flex-col gap-3 rounded-xl border border-line bg-panel p-4";
const SECTION_LABEL = "text-[10.5px] font-medium tracking-[0.8px] text-ink-muted/70";
const LEVELS = [1, 0.35, 0.55, 0.75, 1];
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const fmt = (n: number) => n < 10_000 ? n.toLocaleString() : compact.format(n);
const percent = (n: number) => `${(n * 100).toFixed(n < 0.01 || n > 0.99 ? 1 : 0)}%`;
const duration = (d: number) => d < 1 ? `${Math.round(d * 24)}h` : `${d.toFixed(d < 10 ? 1 : 0)}d`;
const hours = (ms: number) => ms / HOUR;
const fmtHours = (ms: number) => hours(ms) < 10 ? hours(ms).toFixed(1) : fmt(Math.round(hours(ms)));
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

function rangeStats(data: Stats, period: Period) {
  const within = <T extends { d: string }>(rows: T[]) => rows.filter((row) => row.d >= period.from && row.d <= period.through);
  const rows = within(data.rows);
  const parallel = within(data.parallel);
  const cards = within(data.cards);
  const closed = within(data.closed);
  const agentTime = within(data.agent_time);
  const byAgent = new Map<string, number>();
  for (const { a, ms } of agentTime) byAgent.set(a, (byAgent.get(a) ?? 0) + ms);
  const local = rows.filter((r) => r.out > 0 || r.cached > 0);
  const cached = aggregate(local, (r) => r.cached);
  const input = aggregate(local, (r) => r.tokens - r.out);
  const perCard = new Map<string, { prompts: number; tokens: number; sub: number; cost: number | null }>();
  for (const row of cards) {
    const existing = perCard.get(row.s) ?? { prompts: 0, tokens: 0, sub: 0, cost: null };
    existing.prompts += row.prompts;
    existing.tokens += row.tokens;
    existing.sub += row.sub ?? 0;
    const cost = costOf(row);
    if (cost !== null) existing.cost = (existing.cost ?? 0) + cost;
    perCard.set(row.s, existing);
  }
  const medianFor = (key: "prompts" | "tokens" | "cost") => {
    const values = [...perCard.values()].flatMap((card) => card[key] ? [card[key]] : []);
    return { value: median(values), count: values.length };
  };
  return {
    rows, closed, perCard, local, hourly: within(data.hours),
    entries: aggregate(rows, (r) => r.entries), byAgent: [...byAgent].sort((a, b) => b[1] - a[1]),
    prompts: aggregate(rows, (r) => r.prompts), tokens: aggregate(rows, (r) => r.tokens),
    done: aggregate(rows, (r) => r.done), reopened: aggregate(rows, (r) => r.reopened ?? 0),
    prs: aggregate(rows, (r) => r.prs), merged: aggregate(rows, (r) => r.merged),
    agentMs: aggregate(agentTime, (r) => r.ms), parallelMs: aggregate(parallel, (r) => r.ms),
    peak: parallel.length ? Math.max(...parallel.map((r) => r.peak)) : null,
    cycle: median(closed.map((r) => r.days)), spend: costSum(rows),
    costCard: medianFor("cost"), tokensCard: medianFor("tokens"), promptsCard: medianFor("prompts"),
    cache: cached + input > 0 ? cached / (cached + input) : null,
  };
}

function Stat({ label, hint, value, prev, note, format = fmt, loading, judge, points }: {
  label: string; hint?: string; value: number | null; prev?: number | null; note?: string; format?: (n: number) => string; loading?: boolean;
  judge?: "up" | "down"; points?: boolean;
}) {
  let delta: { up: boolean; text: string } | null = null;
  if (value !== null && prev != null) {
    if (points) {
      const change = (value - prev) * 100;
      if (Math.abs(change) >= 0.05) delta = { up: change > 0, text: `${Math.abs(change).toFixed(1)} pp` };
    } else if (prev) {
      const change = Math.round(((value - prev) / prev) * 100);
      if (change) delta = { up: change > 0, text: change >= 1000 ? `${Math.round(value / prev)}×` : `${Math.abs(change)}%` };
    }
  }
  const tone = !delta || !judge ? "text-ink-muted" : delta.up === (judge === "up") ? "text-live" : "text-blocked";
  return (
    <div className={`${PANEL} relative h-[109px]`} title={hint}>
      <span className={`absolute left-4 top-4 ${SECTION_LABEL} leading-[13px]`}>{label}</span>
      <span className={`absolute left-4 top-[36px] text-[26px] font-semibold leading-[32px] ${value ? "" : "text-ink-faint"}`}>{loading ? "…" : value === null ? "—" : format(value)}</span>
      <div className="absolute left-4 right-4 top-[73px] flex flex-row flex-wrap gap-x-2 text-[11px] leading-[15px] text-ink-faint">
        {delta && <span className={`font-medium ${tone}`}>{delta.up ? "↗" : "↘"} {delta.text}</span>}
        {value === null && !loading ? <span>no data in this period</span> : note && <span>{note}</span>}
      </div>
    </div>
  );
}

function PanelTitle({ title, note }: { title: string; note?: string }) {
  return <div className="flex flex-row flex-wrap items-baseline gap-x-3 gap-y-1">
    <span className="text-sm font-semibold">{title}</span>{note && <span className="text-[11px] text-ink-muted">{note}</span>}
  </div>;
}

function PanelEmpty({ children }: { children: ReactNode }) {
  return <span className="py-1 text-sm text-ink-muted/60">{children}</span>;
}

function RangeButtons({ options, value, onChange }: { options: { value: string; label: string }[]; value: string; onChange: (value: string) => void }) {
  return <SegToggle options={options} value={value} onChange={onChange} />;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <div className="flex flex-col gap-3"><span className={SECTION_LABEL}>{title}</span>{children}</div>;
}

function Tiles({ wide, children }: { wide: boolean; children: ReactNode }) {
  return <div className={`grid gap-3 ${wide ? "grid-cols-4" : "grid-cols-2"}`}>{children}</div>;
}

function Split({ wide, first, second, ratio = 3, gap = "gap-3" }: { wide: boolean; first: ReactNode; second: ReactNode; ratio?: number; gap?: string }) {
  return <div className={`flex ${wide ? "flex-row" : "flex-col"} ${gap}`}>
    <div className="flex min-w-0 flex-col" style={wide ? { flexGrow: ratio, flexBasis: 0 } : undefined}>{first}</div>
    <div className="flex min-w-0 flex-col" style={wide ? { flexGrow: 5 - ratio, flexBasis: 0 } : undefined}>{second}</div>
  </div>;
}

function HeatLegend() {
  return <div className="flex flex-row items-center gap-1 text-[10.5px] text-ink-faint" style={{ marginTop: -5 }}>
    <span>Less</span>
    {LEVELS.map((opacity, i) => <div key={i} className="size-2.5 rounded-sm" style={{ backgroundColor: i ? "copper" : "line", opacity }} />)}
    <span>More</span>
  </div>;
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

type WindowedStats = ReturnType<typeof rangeStats>;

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
    // the first column is labelled only at a month change, as upstream slices a longer run
    const before = (i: number) => weeks[i - 1] ?? shifted(weekStart, -7 * 26);
    const columns = weeks.map((day, i) => day.slice(0, 7) === before(i).slice(0, 7) ? "" : new Date(`${day}T00:00:00`).toLocaleDateString(undefined, { month: "short" }));
    const grid = DAYS.map((_, i) => weeks.map((week) => {
      const date = shifted(week, i);
      return date <= today ? activity.get(date) ?? 0 : null;
    }));
    return { weekStart, weeks, columns, grid, streak, longest, level: heatLevels(values) };
  }, [rows, today]);
  return <div className={`${PANEL} flex-1 gap-2`}>
    <PanelTitle title={`${streak} day streak`} note={`longest ${longest} day${longest === 1 ? "" : "s"} · active days, last 26 weeks · ${entries} worklog ${entries === 1 ? "entry" : "entries"} this period`} />
    <Heatmap grid={grid} columns={columns} rows={["Mon", "", "Wed", "", "Fri", "", ""]} label="Activity by date"
      today={Math.round((Date.parse(today) - Date.parse(weekStart)) / DAY)} level={level}
      details={(row, col, value) => `${shifted(weeks[col], row)} · ${fmt(value)} prompts and entries`} />
    <HeatLegend />
  </div>;
}

function PromptHours({ rows }: { rows: WindowedStats["hourly"] }) {
  const { grid, peak, max, level } = useMemo(() => {
    const grid = hourGrid(rows);
    const values = grid.flat();
    const max = Math.max(0, ...values);
    return { grid, peak: values.indexOf(max), max, level: heatLevels(values) };
  }, [rows]);
  const hour = (h: number) => `${String(h).padStart(2, "0")}:00`;
  return <div className={`${PANEL} flex-1 gap-2`}>
    <PanelTitle title="When you prompt" note={max ? `busiest ${DAYS[Math.floor(peak / 24)]} ${hour(peak % 24)} · ${max} prompt${max === 1 ? "" : "s"}` : undefined} />
    {max > 0 ? <>
      <Heatmap grid={grid} columns={Array.from({ length: 24 }, (_, i) => i % 6 === 0 ? String(i) : "")} rows={DAYS} label="Prompts by weekday and hour"
        hours level={level} details={(row, col, value) => `${DAYS[row]} ${hour(col)} · ${fmt(value)} prompt${value === 1 ? "" : "s"}`} />
      <HeatLegend />
    </> : <PanelEmpty>No prompts in this period.</PanelEmpty>}
  </div>;
}

function Activity({ data, current, previous, wide, tiles }: { data: Stats; current: WindowedStats; previous: WindowedStats | null; wide: boolean; tiles: boolean }) {
  return (
    <Section title="ACTIVITY">
      <Tiles wide={tiles}>
        <Stat label="PROMPTS" hint="messages you typed to Claude Code, Codex and Vibe" value={current.prompts} prev={previous?.prompts} />
        <Stat label="TOKENS" hint="agent input + output tokens, cache reads excluded" value={current.tokens} prev={previous?.tokens} />
        <Stat label="AGENT HOURS" hint="time agents spent on cards, from presence" value={current.agentMs} prev={previous?.agentMs} format={fmtHours}
          note={current.byAgent.map(([agent, ms]) => `${agent} ${hours(ms).toFixed(1)}h`).join(" · ")} />
        <Stat label="PARALLEL AGENTS" hint="most agents working on cards at the same time, from presence" value={current.peak} prev={previous?.peak} note={current.peak !== null ? `peak · ${hours(current.parallelMs).toFixed(1)}h with 2+ at once` : undefined} />
      </Tiles>
      <Split wide={wide} first={<Streak rows={data.rows} today={data.today} entries={current.entries} />} second={<PromptHours rows={current.hourly} />} />
    </Section>
  );
}

function ShareBar({ ratio }: { ratio: number }) {
  return <div className="h-2.5 min-w-[14px] flex-1 overflow-hidden rounded-full bg-hover">
    <div className="h-full rounded-full bg-copper" style={{ width: `${Math.max(2, ratio * 100)}%` }} />
  </div>;
}

function ByProject({ current, board }: { current: WindowedStats; board: BoardData | null }) {
  type Activity = { name: string; icon: string | null; glyph: string; n: number; done: number; cycle: number[]; cost: number | null };
  const byProject = new Map<string, Activity>();
  const projects = new Map(board?.projects.map((p) => [p.id, p]));
  const get = (pid: string | null, repo: string | null) => {
    const project = pid ? projects.get(pid) : undefined;
    const name = project?.name ?? repo ?? "No project";
    const key = project?.id ?? `repo:${name}`;
    const item = byProject.get(key) ?? { name, icon: project?.icon ?? null, glyph: project ? "◎" : "◌", n: 0, done: 0, cycle: [], cost: null };
    byProject.set(key, item);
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
  const all = [...byProject].filter(([, item]) => item.n || item.done || item.cycle.length || item.cost).sort((a, b) => b[1].n - a[1].n || b[1].done - a[1].done);
  const total = aggregate(all, ([, i]) => i.n);
  return <div className={`${PANEL} flex-1`}>
    <PanelTitle title="By project" />
    {all.length === 0 ? <PanelEmpty>No activity in this period.</PanelEmpty> : <div className="flex flex-col gap-2.5">
      <div className={`flex w-full flex-row items-center gap-3 ${SECTION_LABEL}`}>
        <span className="w-[30%] shrink-0" /><span className="min-w-0 flex-1 truncate">SHARE OF ACTIVITY</span><span className="w-10 shrink-0" />
        <span className="w-[56px] shrink-0 whitespace-nowrap text-right">COST</span><span className="w-10 shrink-0 whitespace-nowrap text-right">DONE</span><span className="w-11 shrink-0 whitespace-nowrap text-right">CYCLE</span>
      </div>
      {all.slice(0, 10).map(([key, item]) => {
        const cycle = median(item.cycle);
        const share = total ? item.n / total : 0;
        return <div key={key} className="flex w-full flex-row items-center gap-3 text-[11px] text-ink-muted">
          <div className="flex w-[30%] shrink-0 flex-row items-center gap-1.5 text-[12px] text-ink-soft"><EntityIcon icon={item.icon} fallback={item.glyph} size={14} /><span className="min-w-0 flex-1 truncate">{item.name}</span></div>
          <ShareBar ratio={share} /><span className="w-10 shrink-0 whitespace-nowrap text-right">{Math.round(share * 100)}%</span>
          <span className="w-[56px] shrink-0 whitespace-nowrap text-right">{item.cost === null ? "—" : usd(item.cost)}</span>
          <span className="w-10 shrink-0 whitespace-nowrap text-right">{item.done}</span><span className="w-11 shrink-0 whitespace-nowrap text-right">{cycle === null ? "—" : duration(cycle)}</span>
        </div>;
      })}
    </div>}
  </div>;
}

function Stalled({ board, onOpenSession }: { board: BoardData | null; onOpenSession: (id: string) => void }) {
  const statuses = new Map(boardStatuses(board?.sessions ?? [], board?.statuses).map((s) => [s.key, s]));
  const projects = new Map(board?.projects.map((p) => [p.id, p]));
  const stalled = board?.sessions.filter((s) => !statuses.get(s.status)?.terminal && daysSince(s.last_touched) > 7)
    .sort((a, b) => b.last_touched.localeCompare(a.last_touched)) ?? [];
  return <div className={`${PANEL} flex-1`}>
    <PanelTitle title="Stalled cards" note={`right now · open, untouched for 7+ days${stalled.length ? ` · ${stalled.length}` : ""}`} />
    {stalled.length === 0 && <PanelEmpty>Nothing stalled.</PanelEmpty>}
    <div className="flex flex-col gap-1.5">
      {stalled.slice(0, 8).map((s) => {
        const project = s.client_id && projects.get(s.client_id);
        const status = statuses.get(s.status);
        return <button type="button" key={s.id} onClick={() => onOpenSession(s.id)} className="flex flex-row items-center gap-2 rounded text-left text-[12.5px] text-ink-soft hover:bg-hover">
          <EntityIcon icon={project ? project.icon : null} fallback={project ? "◎" : "◌"} />
          <span className="min-w-0 flex-1 truncate">{s.title}</span>
          {status && <span className="shrink-0 rounded-full border border-line px-1.5 text-[10.5px]" style={{ color: status.color }}>{status.label.toLowerCase()}</span>}
          <span className="shrink-0 text-[11px] text-ink-faint">{Math.floor(daysSince(s.last_touched))}d idle</span>
        </button>;
      })}
    </div>
  </div>;
}

const cardsNote = (n: number) => `median of ${n} card${n === 1 ? "" : "s"}`;

function Flow({ current, previous, board, loading, onOpenSession, wide, tiles }: {
  current: WindowedStats; previous: WindowedStats | null; board: BoardData | null;
  loading: boolean; onOpenSession: (id: string) => void; wide: boolean; tiles: boolean;
}) {
  return (
    <Section title="FLOW">
      <Tiles wide={tiles}>
        <Stat label="CARDS DONE" hint="cards in a done column, by the day they were closed; reopened: cards moved back out of one" value={current.done} prev={previous?.done} judge="up" note={`${current.reopened} reopened`} />
        <Stat label="PRS MERGED" hint="your GitHub PRs and GitLab MRs merged, by merge date" value={current.merged} prev={previous?.merged} judge="up" note={`${current.prs} card${current.prs === 1 ? "" : "s"} with a PR`} loading={loading} />
        <Stat label="CYCLE TIME" hint="median time from a card's first worklog event to its close" value={current.cycle} prev={previous?.cycle} format={duration} judge="down" note={cardsNote(current.closed.length)} />
        <Stat label="PROMPTS / CARD" hint="prompts you sent per card, over cards with a linked transcript" value={current.promptsCard.value} prev={previous?.promptsCard.value} judge="down" note={cardsNote(current.promptsCard.count)} />
      </Tiles>
      <Split wide={wide} first={<ByProject current={current} board={board} />} second={<Stalled board={board} onOpenSession={onOpenSession} />} />
    </Section>
  );
}

function Fact({ value, label, hint }: { value: string; label: string; hint?: string }) {
  return <div className="min-w-0 rounded-lg bg-hover px-3 py-2" title={hint}>
    <div className="text-base font-semibold">{value}</div><div className="text-[11px] text-ink-muted">{label}</div>
  </div>;
}

const PARTS: { key: keyof CostParts; label: string; color: string }[] = [
  { key: "read", label: "Cache reads", color: "chart-1" }, { key: "write", label: "Cache writes", color: "chart-2" },
  { key: "input", label: "Input", color: "chart-3" }, { key: "out", label: "Output", color: "chart-4" },
];

function Spend({ data, current, wide }: { data: Stats; current: WindowedStats; wide: boolean }) {
  const spending = burn(data.rows, data.today);
  const parts = costParts(current.rows);
  const total = aggregate(PARTS, ({ key }) => parts[key]);
  const month = new Date(`${data.today}T00:00:00`).toLocaleDateString(undefined, { month: "long" });
  const active = PARTS.filter(({ key }) => parts[key] > 0);
  return <div className={PANEL}>
    <Split wide={wide} ratio={2} gap="gap-6" first={<div className="flex flex-col gap-3">
      <PanelTitle title={`${month} spend`} />
      <div className="grid grid-cols-3 gap-2"><Fact value={usd(spending.mtd)} label="so far" /><Fact value={usd(spending.projected)} label="on pace for" /><Fact value={usd(spending.last)} label="last month" /></div>
    </div>} second={<div className="flex flex-col gap-3">
      <PanelTitle title="Where the money goes" note="this period" />
      {total > 0 ? <>
        <CanvasPlot height={14} label="Cost by kind of token" draw={(width) => {
          const shapes: CanvasShape[] = [];
          const usable = Math.max(0, width - (active.length - 1) * 2);
          let x = 0;
          for (const { key, color } of active) {
            const size = usable * parts[key] / total;
            shapes.push({ kind: "rect", x, y: 1, width: size, height: 12, radius: Math.min(3, size / 2), color });
            x += size + 2;
          }
          return { shapes };
        }} />
        <div className="grid grid-cols-2 gap-x-5 gap-y-1">
          {PARTS.map(({ key, color, label }) => <div key={key} className="flex min-w-0 flex-row items-center gap-1.5 text-[11.5px] text-ink-muted">
            <div className="size-2 shrink-0 rounded-sm" style={{ backgroundColor: color }} /><span className="min-w-0 flex-1 truncate">{label}</span>
            <span className="text-ink-soft">{usd(parts[key])}</span><span className="w-9 text-right text-ink-faint">{percent(parts[key] / total)}</span>
          </div>)}
        </div>
      </> : <PanelEmpty>No priced agent tokens in this period.</PanelEmpty>}
    </div>} />
  </div>;
}

function Models({ data, current, period, daily, wide }: { data: Stats; current: WindowedStats; period: Period; daily: boolean; wide: boolean }) {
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
  type Agent = { prompts: number; tokens: number; models: Map<string, { tokens: number; rows: StatsRow[] }> };
  const agents = new Map<string, Agent>();
  for (const row of current.rows) {
    const agent = agents.get(row.a) ?? { prompts: 0, tokens: 0, models: new Map() };
    agent.prompts += row.prompts;
    agent.tokens += row.tokens;
    if (row.m && row.tokens) {
      const model = agent.models.get(row.m) ?? { tokens: 0, rows: [] };
      model.tokens += row.tokens;
      model.rows.push(row);
      agent.models.set(row.m, model);
    }
    agents.set(row.a, agent);
  }
  const breakdown = [...agents].filter(([, agent]) => agent.tokens > 0).sort((a, b) => b[1].tokens - a[1].tokens);
  return <div className={PANEL}>
    <PanelTitle title="Agents and models" note={current.tokens > 0 ? `${fmt(current.tokens)} tokens, per ${daily ? "day" : "week"}` : undefined} />
    {current.tokens > 0 ? <Split wide={wide} ratio={3.4} gap="gap-6" first={<BarChart height={181} stacked data={bars} series={series} showLegend={false} />} second={
      <div className="flex flex-col gap-3">
        {breakdown.map(([name, agent]) => <div key={name} className="flex flex-col gap-1">
          <div className="flex flex-row items-center gap-2 text-[12.5px]">
            {name === "you" ? <div className="size-3.5 shrink-0 rounded-full bg-chipline" /> : <AgentIcon a={{ harness: name, icon: null }} />}<span className="min-w-0 flex-1 truncate font-medium">{agentName(name)}</span>
            <span className="text-[11px] text-ink-muted">{agent.prompts ? `${fmt(agent.prompts)} prompts · ` : ""}{Math.round((agent.tokens / current.tokens) * 100)}% of tokens</span>
          </div>
          {[...agent.models].sort((a, b) => b[1].tokens - a[1].tokens).slice(0, 6).map(([name, info]) => {
            const cost = costSum(info.rows);
            return <div key={name} className="flex flex-row items-center gap-2 pl-5 text-[11.5px]">
              <div className="size-2 shrink-0 rounded-sm" style={{ backgroundColor: color(name) }} /><span className="min-w-0 flex-1 truncate text-ink-muted">{name}</span>
              <span className="w-11 shrink-0 text-right text-ink-soft">{fmt(info.tokens)}</span><span className="w-12 shrink-0 text-right text-ink-faint">{cost.covered > 0 ? usd(cost.usd) : "—"}</span>
            </div>;
          })}
        </div>)}
      </div>
    } /> : <PanelEmpty>No agent tokens in this period.</PanelEmpty>}
  </div>;
}

function TopCards({ current, board, onOpenSession }: { current: WindowedStats; board: BoardData | null; onOpenSession: (id: string) => void }) {
  const [rank, setRank] = usePreference<string>("trame:insightsRankCards", "cost", (saved) => saved === "tokens" ? "tokens" : "cost");
  const byCost = rank === "cost";
  const usage = (card: { cost: number | null; tokens: number }) => byCost ? card.cost ?? 0 : card.tokens;
  const show = (value: number) => byCost ? usd(value) : `${fmt(value)} tokens`;
  const sessions = new Map(board?.sessions.map((s) => [s.id, s]));
  const statuses = new Map(boardStatuses(board?.sessions ?? [], board?.statuses).map((s) => [s.key, s]));
  const projects = new Map(board?.projects.map((p) => [p.id, p]));
  const ranked = [...current.perCard].filter(([, card]) => card.tokens > 0).sort((a, b) => {
    const key = (card: typeof a[1]) => byCost ? card.cost ?? -1 : card.tokens;
    return key(b[1]) - key(a[1]) || b[1].tokens - a[1].tokens;
  });
  const linked = aggregate(ranked, ([, card]) => usage(card));
  const topThree = aggregate(ranked.slice(0, 3), ([, card]) => usage(card));
  const inFlight = aggregate(ranked, ([id, card]) => statuses.get(sessions.get(id)?.status ?? "")?.terminal === false ? usage(card) : 0);
  const machine = byCost ? costSum(current.local).usd : aggregate(current.local, (row) => row.tokens);
  const untracked = Math.max(0, machine - linked);
  const tone = (active: boolean) => active ? "font-medium text-ink" : "text-ink-faint";
  return <div className={PANEL}>
    <div className="flex flex-row flex-wrap items-center justify-between gap-2">
      <PanelTitle title={byCost ? "Most costly cards" : "Cards by tokens"} note={ranked.length ? `${ranked.length} card${ranked.length === 1 ? "" : "s"} with agent work` : undefined} />
      <RangeButtons options={RANKS} value={rank} onChange={setRank} />
    </div>
    {linked > 0 && <div className={`grid gap-3 ${ranked.filter(([, card]) => usage(card) > 0).length > 3 ? "grid-cols-3" : "grid-cols-2"}`}>
      {ranked.filter(([, card]) => usage(card) > 0).length > 3 && <Fact value={percent(topThree / linked)} label="on the top 3 cards" hint="share of card-linked spend on the most costly cards" />}
      <Fact value={show(inFlight)} label="on cards still open" hint="spend on cards not in a done column yet; it can still grow" /><Fact value={show(untracked)} hint="this machine's transcripts no card links to: work you did but didn't track" label={`not linked to a card · ${machine ? percent(untracked / machine) : "0%"}`} />
    </div>}
    {ranked.length === 0 ? <PanelEmpty>No card-linked agent work in this period.</PanelEmpty> : <div className="flex flex-col gap-2">
      <div className={`flex flex-row items-center gap-2 ${SECTION_LABEL}`}>
        <span className="flex-1" /><span className="w-[54px] shrink-0 text-right">COST</span><span className="w-[54px] shrink-0 text-right">TOKENS</span>
        <span className="w-[58px] shrink-0 text-right">PROMPTS</span><span className="w-[66px] shrink-0 text-right">SUBAGENTS</span>
      </div>
      {ranked.slice(0, 10).map(([id, card]) => {
        const session = sessions.get(id);
        const project = session?.client_id ? projects.get(session.client_id) : undefined;
        const status = session ? statuses.get(session.status) : undefined;
        return <div key={id} className="flex min-w-0 flex-row items-center gap-2 text-[12.5px]">
          <button type="button" onClick={() => onOpenSession(id)} className="flex w-[36%] min-w-0 shrink-0 flex-row items-center gap-2 text-left text-ink-soft hover:bg-hover">
            <EntityIcon icon={project?.icon} fallback={project ? "◎" : "◌"} />
            <span className="min-w-0 flex-1 truncate">{session?.title ?? "Deleted card"}</span>
            {status && <span className="shrink-0 rounded-full border border-line px-1.5 text-[10.5px]" style={{ color: status.color }}>{status.label.toLowerCase()}</span>}
          </button>
          {usage(card) > 0 ? <ShareBar ratio={usage(card) / Math.max(1e-9, usage(ranked[0][1]))} /> : <span className="flex-1" />}
          <span className={`w-[54px] shrink-0 text-right ${tone(byCost)}`}>{card.cost === null ? "—" : usd(card.cost)}</span>
          <span className={`w-[54px] shrink-0 text-right ${tone(!byCost)}`}>{fmt(card.tokens)}</span>
          <span className="w-[58px] shrink-0 text-right text-ink-faint">{card.prompts ? fmt(card.prompts) : "—"}</span>
          <span className="w-[66px] shrink-0 text-right text-ink-faint">{card.sub ? percent(card.sub / card.tokens) : "—"}</span>
        </div>;
      })}
    </div>}
  </div>;
}

function Cost({ data, current, previous, board, period, daily, onOpenSession, wide, tiles }: {
  data: Stats; current: WindowedStats; previous: WindowedStats | null; board: BoardData | null; period: Period;
  daily: boolean; onOpenSession: (id: string) => void; wide: boolean; tiles: boolean;
}) {
  return (
    <Section title="COST">
      <Tiles wide={tiles}>
        <Stat label="EST. COST" hint="list-price estimate of this machine's Claude tokens, cache reads and writes included" value={current.spend.usd} prev={previous?.spend.usd} format={usd} note={current.spend.covered < 0.995 ? `covers ${percent(current.spend.covered)} of tokens` : "at list prices"} />
        <Stat label="COST / CARD" hint="estimated cost of each card's linked transcripts" value={current.costCard.value} prev={previous?.costCard.value} format={usd} judge="down" note={cardsNote(current.costCard.count)} />
        <Stat label="TOKENS / CARD" hint="tokens of each card's linked transcripts, subagents included" value={current.tokensCard.value} prev={previous?.tokensCard.value} judge="down" note={cardsNote(current.tokensCard.count)} />
        <Stat label="CACHE HIT RATE" hint="share of agent input served from the prompt cache, this machine's transcripts" value={current.cache} prev={previous?.cache} format={percent} judge="up" points />
      </Tiles>
      <Spend data={data} current={current} wide={wide} />
      <Models data={data} current={current} period={period} daily={daily} wide={wide} />
      <TopCards current={current} board={board} onOpenSession={onOpenSession} />
    </Section>
  );
}

export function Insights({ board, onOpenSession }: { board: BoardData | null; onOpenSession: (id: string) => void }) {
  const [tab, setTab] = usePreference<"general" | "time">("trame:insightsTab", "general", (saved) => saved === "time" ? "time" : "general");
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
    return { period, prior, current: rangeStats(data, period), previous };
  }, [data, days]);
  if (error) return <EmptyState page><button type="button" onClick={() => { setError(null); setRequest((n) => n + 1); }}>Could not load insights · {error} · Retry</button></EmptyState>;
  if (!data || !view) return <EmptyState page>Reading the worklog and agent transcripts…</EmptyState>;
  return (
    <div id="insights" className="min-h-0 flex-1 overflow-y-auto" onLayout={(box) => setWidth(box.width)}>
      <div className="mx-auto flex w-full max-w-[1200px] flex-col gap-6 px-6 py-6">
        <div className="flex flex-row flex-wrap items-center justify-between gap-2">
          <div className="flex flex-row flex-wrap gap-1 text-[12.5px] text-ink-soft">
            <span>{shortDate(view.period.from)} – {shortDate(view.period.through)}</span>
            {view.previous && <span className="text-ink-faint">· vs {shortDate(view.prior.from)} – {shortDate(view.prior.through)}</span>}
          </div>
          <div className="flex flex-row flex-wrap items-center gap-2">
            <RangeButtons options={TABS} value={tab} onChange={(t) => setTab(t as "general" | "time")} />
            <RangeButtons options={RANGES} value={range} onChange={setRange} />
          </div>
        </div>
        {tab === "time" ? <TimeTab data={data} board={board} from={view.period.from} through={view.period.through} onOpenSession={onOpenSession} width={width} /> : <>
        <Activity data={data} current={view.current} previous={view.previous} wide={width >= 850} tiles={width >= 600} />
        <Flow current={view.current} previous={view.previous} board={board} loading={data.prs.pending && !data.prs.fetched} onOpenSession={onOpenSession} wide={width >= 850} tiles={width >= 600} />
        <Cost data={data} current={view.current} previous={view.previous} board={board} period={view.period} daily={days <= 30} onOpenSession={onOpenSession} wide={width >= 850} tiles={width >= 600} />
        <span className="text-[11px] text-ink-faint">Prompts and tokens come from the {fmt(data.scan.files)} Claude Code, Codex and Vibe transcripts on this machine{data.devices.others ? ` and ${data.devices.others} other ${data.devices.others === 1 ? "device" : "devices"} through the hub` : data.devices.hub ? " (other devices show up once they run this version)" : " only (no hub configured)"}. The worklog and cards come from Trame.</span>
        </>}
      </div>
    </div>
  );
}
