// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Bookmark, ChevronDown, ChevronLeft, ChevronRight, FileText, GitPullRequest, Ticket } from "lucide-react";
import { getDue, getStats, setStatus, type BoardData, type BoardPage, type DueTodo, type PageChild, type PageDetail, type Session, type StatusDef } from "../api";
import { CanvasPlot, chartColor } from "../charts/CanvasPlot";
import { useCardFaces } from "../plugins/card-faces";
import { filterSessions, queryValues } from "../query";
import type { CanvasShape } from "../reconciler/canvas";
import { Timeline } from "../screens/Timeline";
import { usd, type CostParts } from "../screens/insights-stats";
import { TimeTab } from "../screens/time/TimeTab";
import { useTrackSubView } from "../app/view-usage";
import { Graph } from "../sessions/Graph";
import { sortSessions } from "../sessions/board-model";
import { TagChips } from "../sessions/session-chips";
import { QueryBox } from "../sessions/SessionBar";
import { SECTION_LABEL } from "../term/controls";
import { CountProgress, SessionRow } from "./PageSessions";
import { ProjectRepos } from "./ProjectRepos";
import {
  ageBucketOf,
  projectTagBreakdown,
  type AgeBucket,
  type ProjectStatsSlice,
  type ProjectWorkItem,
  type WorkItemKind,
} from "./project-view-model";

const PANEL = "flex min-w-0 flex-col gap-2.5 rounded-xl border border-line bg-panel p-3.5";
const FRAMELESS = "flex min-w-0 flex-col gap-2";
const LEVELS = [1, 0.35, 0.55, 0.75, 1];
const FOLD = 3;
const HOUR = 3_600_000;
const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const fmt = (n: number) => (n < 10_000 ? n.toLocaleString() : compact.format(n));
const percent = (n: number) => `${(n * 100).toFixed(n < 0.01 || n > 0.99 ? 1 : 0)}%`;
const duration = (d: number) => (d < 1 ? `${Math.round(d * 24)}h` : `${d.toFixed(d < 10 ? 1 : 0)}d`);
const fmtHours = (ms: number) => {
  const h = ms / HOUR;
  return `${h < 10 ? h.toFixed(1) : fmt(Math.round(h))}h`;
};

type RawStats = Awaited<ReturnType<typeof getStats>>;

export type WidgetCtx = {
  page: PageDetail;
  board?: BoardData | null;
  byId: Map<string, BoardPage>;
  statuses: Map<string, StatusDef>;
  displayed: Session[];
  openSessions: Session[];
  doneSessions: Session[];
  recentlyFinished: Session[];
  finishedStates: Map<string, "merged" | "closed">;
  storyById: Map<string, PageChild>;
  storyBySession: Map<string, string>;
  stories: ProjectWorkItem[];
  tickets: ProjectWorkItem[];
  cards: ProjectWorkItem[];
  allItems: ProjectWorkItem[];
  stats: ProjectStatsSlice | null;
  rawStats: RawStats | null;
  rangePeriod: { from: string; through: string } | null;
  statsLoading: boolean;
  stalledDays: number;
  range: string;
  triageCollapsed: boolean;
  ageBucket: AgeBucket | "all";
  onAgeBucket: (b: AgeBucket | "all") => void;
  onOpenPage: (id: string) => void;
  onOpenSession: (id: string) => void;
  onOpenBoard?: (q: string) => void;
  onChanged: () => void;
  onNewStory: () => void;
  notesSlot: ReactNode;
};

function ageTone(days: number, stalledDays: number) {
  if (days >= stalledDays * 2) return "border-blocked/35 bg-blocked/10 text-blocked";
  if (days >= stalledDays) return "border-paused/35 bg-paused/10 text-paused";
  return "border-transparent text-ink-faint";
}

export function WorkItemIcon({ kind, statusColor }: { kind: WorkItemKind; statusColor?: string }) {
  if (kind === "us") return <Bookmark size={13} className="shrink-0 text-active" />;
  if (kind === "ticket") return <Ticket size={13} className="shrink-0 text-copper" />;
  return <span className="h-[7px] w-[7px] shrink-0 rounded-full" style={{ backgroundColor: statusColor ?? "#8b93a3" }} />;
}

export function AgeBadge({ days, stalledDays, suffix = "d" }: { days: number; stalledDays: number; suffix?: string }) {
  return (
    <span className={`shrink-0 rounded border px-1 font-mono text-[10px] leading-4 ${ageTone(days, stalledDays)}`}>
      {days}{suffix}
    </span>
  );
}

/** Header pill + expandable drawer for PR-merged cards (used by Command Sheet). */
export function useTriageState(ctx: WidgetCtx) {
  const [expanded, setExpanded] = useState(!ctx.triageCollapsed);
  const [busy, setBusy] = useState(false);
  const [closedIds, setClosedIds] = useState<Set<string>>(() => new Set());
  const visible = ctx.recentlyFinished.filter((s) => !closedIds.has(s.id));

  const closeOne = async (id: string) => {
    setClosedIds((prev) => new Set(prev).add(id));
    await setStatus(id, "done").catch(() => {});
    ctx.onChanged();
  };
  const closeAll = async () => {
    if (busy || !visible.length) return;
    setBusy(true);
    const ids = visible.map((s) => s.id);
    setClosedIds((prev) => new Set([...prev, ...ids]));
    await Promise.all(ids.map((id) => setStatus(id, "done").catch(() => {})));
    setBusy(false);
    setExpanded(false);
    ctx.onChanged();
  };
  return { visible, expanded, setExpanded, busy, closeOne, closeAll };
}

export function TriageChip({ count, expanded, onToggle }: { count: number; expanded: boolean; onToggle: () => void }) {
  if (!count) return null;
  return (
    <button
      id="project-triage-toggle"
      type="button"
      onClick={onToggle}
      className="flex flex-row items-center gap-1.5 rounded-md border border-paused/35 bg-paused/10 px-2.5 py-1 text-[11px] font-medium text-paused hover:bg-paused/20"
    >
      <GitPullRequest size={12} className="shrink-0" />
      <span>{count} PR{count === 1 ? "" : "s"} merged</span>
      {expanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
    </button>
  );
}

export function TriageDrawer({
  ctx,
  visible,
  busy,
  onCloseOne,
  onCloseAll,
  onHide,
}: {
  ctx: WidgetCtx;
  visible: Session[];
  busy: boolean;
  onCloseOne: (id: string) => void;
  onCloseAll: () => void;
  onHide: () => void;
}) {
  if (!visible.length) return null;
  return (
    <div id="page-finished-sessions" className="flex min-w-0 flex-col rounded-lg border border-paused/30 bg-paused/[0.06]">
      <div className="flex flex-row flex-wrap items-center gap-2 border-b border-paused/20 px-3 py-1.5">
        <span className={`${SECTION_LABEL} text-paused`}>RECENTLY FINISHED · {visible.length} PRS MERGED</span>
        <span className="min-w-0 flex-1" />
        <button
          id="project-triage-close-all"
          type="button"
          disabled={busy}
          onClick={onCloseAll}
          className="rounded border border-paused/45 bg-paused/15 px-2 py-0.5 text-[11px] font-medium text-paused hover:bg-paused/25 disabled:opacity-40"
        >
          ✓ Mark all {visible.length} done
        </button>
        <button
          type="button"
          onClick={onHide}
          className="rounded border border-line px-2 py-0.5 text-[11px] text-ink-muted hover:bg-hover hover:text-ink"
        >
          Close ✕
        </button>
      </div>
      <div className="flex max-h-[220px] flex-col gap-0.5 overflow-y-auto p-1.5">
        {visible.map(({ id, title }) => (
          <div key={id} className="flex min-w-0 flex-row items-center gap-2 rounded px-1.5 py-1 hover:bg-active-row">
            <button
              id={`page-session-${id}`}
              type="button"
              onClick={() => ctx.onOpenSession(id)}
              className="flex min-w-0 flex-1 flex-row items-center gap-2 text-left"
            >
              <GitPullRequest size={12} className="shrink-0 text-paused" />
              <span className="min-w-0 flex-1 truncate text-xs text-ink-soft">{title}</span>
            </button>
            <span className="shrink-0 text-[10px] text-ink-muted">{`PR ${ctx.finishedStates.get(id) ?? "merged"}`}</span>
            <button
              type="button"
              onClick={() => onCloseOne(id)}
              className="shrink-0 rounded border border-paused/35 px-1.5 py-0.5 text-[10px] text-paused hover:bg-paused/20"
            >
              ✓ done
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Collapsible PR-merged triage bar with per-row and bulk Mark all done. */
export function TriageWidget({ ctx, compactMode }: { ctx: WidgetCtx; compactMode?: boolean }) {
  const { visible, expanded, setExpanded, busy, closeOne, closeAll } = useTriageState(ctx);
  if (!visible.length) return null;
  return (
    <div id="page-finished-sessions" className="flex min-w-0 shrink-0 flex-col rounded-lg border border-paused/35 bg-paused/10">
      <div className="flex min-w-0 flex-row flex-wrap items-center gap-2 px-3 py-1.5">
        <GitPullRequest size={13} className="shrink-0 text-paused" />
        <span className="text-xs font-medium text-paused">
          {visible.length === 1 ? "1 card looks finished" : `${visible.length} cards look finished`}
        </span>
        {!compactMode && <span className="text-[11px] text-ink-muted">PR merged or closed</span>}
        <span className="min-w-0 flex-1" />
        <TriageChip count={visible.length} expanded={expanded} onToggle={() => setExpanded((v) => !v)} />
        <button
          id="project-triage-close-all"
          type="button"
          disabled={busy}
          onClick={() => void closeAll()}
          className="rounded border border-paused/45 bg-paused/15 px-2 py-0.5 text-[11px] font-medium text-paused hover:bg-paused/25 disabled:opacity-40"
        >
          ✓ Mark all {visible.length} done
        </button>
      </div>
      {expanded && (
        <div className="flex max-h-[240px] flex-col gap-0.5 overflow-y-auto border-t border-paused/20 p-1.5">
          {visible.map(({ id, title }) => (
            <div key={id} className="flex min-w-0 flex-row items-center gap-2 rounded px-1.5 py-1 hover:bg-active-row">
              <button
                id={`page-session-${id}`}
                type="button"
                onClick={() => ctx.onOpenSession(id)}
                className="flex min-w-0 flex-1 flex-row items-center gap-2 text-left"
              >
                <GitPullRequest size={12} className="shrink-0 text-ink-muted" />
                <span className="min-w-0 flex-1 truncate text-xs text-ink-soft">{title}</span>
              </button>
              <span className="shrink-0 text-[10px] text-ink-muted">{`PR ${ctx.finishedStates.get(id) ?? "merged"}`}</span>
              <button
                type="button"
                onClick={() => void closeOne(id)}
                className="shrink-0 rounded border border-paused/35 px-1.5 py-0.5 text-[10px] text-paused hover:bg-paused/20"
              >
                ✓ done
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function deltaInfo(value: number | null, prev: number | null | undefined, judge?: "up" | "down") {
  if (value === null || prev == null || !prev) return null;
  const change = Math.round(((value - prev) / prev) * 100);
  if (!change) return null;
  const up = change > 0;
  const text = `${up ? "↗" : "↘"} ${Math.abs(change)}%`;
  const tone = !judge ? "text-ink-muted" : up === (judge === "up") ? "text-live" : "text-blocked";
  return { text, tone };
}

function KpiTile({ label, value, prev, note, format = fmt, judge, loading, compact }: {
  label: string; value: number | null; prev?: number | null; note?: string;
  format?: (n: number) => string; judge?: "up" | "down"; loading?: boolean; compact?: boolean;
}) {
  const delta = deltaInfo(value, prev, judge);
  return (
    <div className={`flex min-w-0 flex-col gap-1 rounded-xl border border-line bg-panel ${compact ? "p-2.5" : "p-3.5"}`}>
      <span className={SECTION_LABEL}>{label}</span>
      <span className={`${compact ? "text-lg" : "text-[22px]"} font-semibold leading-tight ${value === null || !value ? "text-ink-faint" : "text-ink"}`}>
        {loading ? "…" : value === null ? "—" : format(value)}
      </span>
      <div className="flex flex-row flex-wrap items-center gap-x-2 text-[10.5px] text-ink-faint">
        {delta && <span className={`font-medium ${delta.tone}`}>{delta.text}</span>}
        {note && <span className="truncate">{note}</span>}
      </div>
    </div>
  );
}

/** Borderless typographic 6-column KPI hairline strip (Open, Done, PRs, Cycle, Agent Hours, Spend). */
export function KpisStrip({ ctx, cols = 6 }: { ctx: WidgetCtx; cols?: 2 | 3 | 6 }) {
  const cur = ctx.stats?.current;
  const prev = ctx.stats?.previous;
  const openParts = [
    `${ctx.stories.length} ${ctx.stories.length === 1 ? "story" : "stories"}`,
    ...(ctx.tickets.length > 0 ? [`${ctx.tickets.length} ${ctx.tickets.length === 1 ? "ticket" : "tickets"}`] : []),
  ].join(" · ");
  const agentSplit = cur?.byAgent.slice(0, 2).map(([a, ms]) => `${a} ${fmtHours(ms)}`).join(" · ") || undefined;
  const tiles: { label: string; value: number | null; prev?: number | null; note?: string; format?: (n: number) => string; judge?: "up" | "down"; instant?: boolean }[] = [
    { label: "OPEN CARDS", value: ctx.openSessions.length, note: openParts, instant: true },
    { label: `CARDS DONE (${ctx.range}D)`, value: cur?.done ?? null, prev: prev?.done, judge: "up", note: cur ? `${cur.reopened} reopened` : undefined },
    { label: "PRS MERGED", value: cur?.merged ?? null, prev: prev?.merged, judge: "up", note: cur ? `${cur.prs} with PR` : undefined },
    { label: "MEDIAN CYCLE", value: cur?.cycle ?? null, prev: prev?.cycle, format: duration, judge: "down", note: cur?.closedCount ? `${cur.closedCount} closed` : undefined },
    { label: "AGENT HOURS", value: cur ? (cur.agentMs > 0 ? cur.agentMs : null) : null, prev: prev && prev.agentMs > 0 ? prev.agentMs : null, format: fmtHours, note: agentSplit },
    { label: "EST. SPEND", value: cur ? cur.spendUsd : null, prev: prev?.spendUsd, format: usd, note: cur?.cache != null ? `${percent(cur.cache)} cache` : cur?.costCard != null ? `${usd(cur.costCard)}/card` : undefined },
  ];
  const gridCls = cols === 6 ? "grid-cols-6" : cols === 3 ? "grid-cols-3" : "grid-cols-2";
  return (
    <div id="project-kpi-strip" className={`grid border-y border-line ${gridCls}`}>
      {tiles.map((t, i) => {
        const delta = deltaInfo(t.value, t.prev, t.judge);
        const rightLine = (i + 1) % cols !== 0 && i < tiles.length - 1;
        const bottomLine = i + cols < tiles.length;
        return (
          <div
            key={t.label}
            className={`flex min-w-0 flex-col gap-1 px-4 py-3.5 ${rightLine ? "border-r border-line-soft" : ""} ${bottomLine ? "border-b border-line-soft" : ""}`}
          >
            <span className={SECTION_LABEL}>{t.label}</span>
            <div className="flex flex-row items-baseline gap-2">
              <span className={`font-mono text-[22px] font-semibold leading-tight ${t.value === null || (!t.value && !t.instant) ? "text-ink-faint" : "text-ink"}`}>
                {!t.instant && ctx.statsLoading ? "…" : t.value === null ? "—" : (t.format ?? fmt)(t.value)}
              </span>
              {delta && <span className={`text-[11px] font-medium ${delta.tone}`}>{delta.text}</span>}
            </div>
            {t.note && <span className="truncate text-[11px] text-ink-faint">{t.note}</span>}
          </div>
        );
      })}
    </div>
  );
}

/** Compact header pill showing untagged cards in this project, jumping to Board with `project:"..." no:tags`. */
export function UntaggedChip({ count, projectTitle, onOpenBoard }: {
  count: number; projectTitle: string; onOpenBoard?: (q: string) => void;
}) {
  if (count === 0 || !onOpenBoard) return null;
  const query = `project:"${projectTitle.replaceAll('"', "")}" no:tags`;
  return (
    <button
      id="project-untagged-chip"
      type="button"
      onClick={() => onOpenBoard(query)}
      title={`Open Board filtered to ${query}`}
      className="flex flex-row items-center gap-1.5 rounded-md border border-copper/45 bg-copper/10 px-2.5 py-1 text-[11.5px] font-medium text-copper hover:border-copper"
    >
      <span>◌ {count} untagged</span>
      <span className="opacity-80">Board ↗</span>
    </button>
  );
}

/** 6px hairline Aging Rule tucked under the project header (click any segment to filter). */
export function AgingRule({ ctx }: { ctx: WidgetCtx }) {
  const counts: Record<AgeBucket, number> = { fresh: 0, mid: 0, aging: 0, stale: 0 };
  for (const item of ctx.allItems) counts[ageBucketOf(item.idleDays)]++;
  const maxUs = ctx.stories.reduce((m, s) => Math.max(m, s.idleDays), 0);
  const maxTk = ctx.tickets.reduce((m, t) => Math.max(m, t.idleDays), 0);
  const maxCard = ctx.cards.reduce((m, c) => Math.max(m, c.idleDays), 0);
  const segs: { id: AgeBucket; label: string; bar: string; text: string }[] = [
    { id: "fresh", label: "<3d", bar: "bg-active/70", text: "text-active" },
    { id: "mid", label: "3–7d", bar: "bg-chipline", text: "text-ink-soft" },
    { id: "aging", label: "7–14d", bar: "bg-paused/75", text: "text-paused" },
    { id: "stale", label: "14d+", bar: "bg-blocked/80", text: "text-blocked" },
  ];

  return (
    <div id="project-age-radar" className="flex min-w-0 flex-col gap-1.5">
      <div className="flex flex-row flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px] text-ink-faint">
        <span className="mr-1">Aging:</span>
        {segs.map(({ id, label, text }) => (
          <button
            key={id}
            type="button"
            onClick={() => ctx.onAgeBucket(ctx.ageBucket === id ? "all" : id)}
            className={`rounded px-1.5 py-0.5 font-mono ${
              ctx.ageBucket === id
                ? "border border-copper bg-copper/15 font-semibold text-copper"
                : `${text} hover:bg-hover`
            }`}
          >
            {label} · {counts[id]}
          </button>
        ))}
        {ctx.ageBucket !== "all" && (
          <button type="button" onClick={() => ctx.onAgeBucket("all")} className="rounded px-1.5 py-0.5 text-copper hover:bg-hover">
            Reset ✕
          </button>
        )}
        <span className="min-w-0 flex-1" />
        <span>
          Oldest: US {ctx.stories.length ? `${maxUs}d` : "—"} · Tkt {ctx.tickets.length ? `${maxTk}d` : "—"} · Card {ctx.cards.length ? `${maxCard}d` : "—"}
        </span>
      </div>
      <div className="flex h-[18px] flex-row gap-1">
        {segs.map(({ id, label, bar }) => {
          const n = counts[id];
          if (!n) return null;
          const active = ctx.ageBucket === id;
          return (
            <button
              key={id}
              type="button"
              title={`Filter ${label} (${n})`}
              onClick={() => ctx.onAgeBucket(active ? "all" : id)}
              style={{ flexGrow: n, flexBasis: 0 }}
              className={`flex h-full min-w-[28px] flex-row items-center justify-center rounded ${bar} ${
                ctx.ageBucket !== "all" && !active ? "opacity-25" : "hover:brightness-110"
              } ${active ? "ring-2 ring-copper" : ""}`}
            >
              <span className="truncate px-1 font-mono text-[9.5px] font-semibold text-canvas">{n}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** 4 project-scoped Insights KPI tiles (Cards done, PRs merged, Median cycle, Est. spend). */
export function KpisWidget({ ctx, cols = 4, compact }: { ctx: WidgetCtx; cols?: 2 | 4; compact?: boolean }) {
  const cur = ctx.stats?.current;
  const prev = ctx.stats?.previous;
  return (
    <div className={`grid gap-2.5 ${cols === 4 ? "grid-cols-4" : "grid-cols-2"}`}>
      <KpiTile
        label={`CARDS DONE (${ctx.range}D)`}
        value={cur?.done ?? null}
        prev={prev?.done}
        judge="up"
        note={cur ? `${cur.reopened} reopened` : undefined}
        loading={ctx.statsLoading}
        compact={compact}
      />
      <KpiTile
        label="PRS MERGED"
        value={cur?.merged ?? null}
        prev={prev?.merged}
        judge="up"
        note={cur ? `${cur.prs} with PR` : undefined}
        loading={ctx.statsLoading}
        compact={compact}
      />
      <KpiTile
        label="MEDIAN CYCLE"
        value={cur?.cycle ?? null}
        prev={prev?.cycle}
        format={duration}
        judge="down"
        note={cur?.closedCount ? `${cur.closedCount} closed` : undefined}
        loading={ctx.statsLoading}
        compact={compact}
      />
      <KpiTile
        label="EST. SPEND"
        value={cur ? cur.spendUsd : null}
        prev={prev?.spendUsd}
        format={usd}
        note={cur?.cache != null ? `${percent(cur.cache)} cache` : cur?.costCard != null ? `${usd(cur.costCard)}/card` : undefined}
        loading={ctx.statsLoading}
        compact={compact}
      />
    </div>
  );
}

/** Open User Stories preview widget. */
export function OpenStoriesWidget({ ctx, limit = 6, filterBucket = false, frameless = false, onShowAll }: {
  ctx: WidgetCtx; limit?: number; filterBucket?: boolean; frameless?: boolean; onShowAll?: () => void;
}) {
  const list = filterBucket && ctx.ageBucket !== "all"
    ? ctx.stories.filter((s) => ageBucketOf(s.idleDays) === ctx.ageBucket)
    : ctx.stories;
  return (
    <div id="project-open-us" className={frameless ? FRAMELESS : PANEL}>
      <div className="flex flex-row items-center justify-between gap-2">
        <div className="flex flex-row items-center gap-1.5">
          <Bookmark size={12} className="shrink-0 text-active" />
          <span className={SECTION_LABEL}>OPEN USER STORIES · {list.length}</span>
        </div>
        {onShowAll ? (
          <button type="button" onClick={onShowAll} className="text-[11px] text-copper hover:underline">All →</button>
        ) : (
          <button type="button" onClick={ctx.onNewStory} className="text-[11px] text-ink-muted hover:text-copper">＋ New</button>
        )}
      </div>
      {list.length === 0 ? (
        <span className="py-1 text-xs text-ink-faint">No open user stories.</span>
      ) : (
        <div className="flex flex-col gap-0.5">
          {list.slice(0, limit).map((s) => (
            <button
              key={s.id}
              type="button"
              onClick={() => ctx.onOpenPage(s.id)}
              className="flex min-w-0 flex-row items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-hover"
            >
              <Bookmark size={13} className="shrink-0 text-active" />
              <span className="min-w-0 flex-1 truncate text-xs font-medium text-ink">{s.title}</span>
              {s.priority && <span className="shrink-0 rounded bg-blocked/15 px-1 text-[10px] text-blocked">{s.priority}</span>}
              {s.todosTotal > 0 && <CountProgress done={s.todosDone} total={s.todosTotal} />}
              {s.openCards > 0 && (
                <span className="shrink-0 rounded bg-card px-1 font-mono text-[10px] text-ink-muted">
                  {s.openCards} {s.openCards === 1 ? "card" : "cards"}
                </span>
              )}
              <AgeBadge days={s.idleDays} stalledDays={ctx.stalledDays} />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Open Tickets preview widget (`mark_role === "ticket"`). */
export function OpenTicketsWidget({ ctx, limit = 6, filterBucket = false, frameless = false, onShowAll }: {
  ctx: WidgetCtx; limit?: number; filterBucket?: boolean; frameless?: boolean; onShowAll?: () => void;
}) {
  const list = filterBucket && ctx.ageBucket !== "all"
    ? ctx.tickets.filter((t) => ageBucketOf(t.idleDays) === ctx.ageBucket)
    : ctx.tickets;
  return (
    <div id="project-open-tickets" className={frameless ? FRAMELESS : PANEL}>
      <div className="flex flex-row items-center justify-between gap-2">
        <div className="flex flex-row items-center gap-1.5">
          <Ticket size={12} className="shrink-0 text-copper" />
          <span className={SECTION_LABEL}>OPEN TICKETS · {list.length}</span>
        </div>
        {onShowAll && (
          <button type="button" onClick={onShowAll} className="text-[11px] text-copper hover:underline">All →</button>
        )}
      </div>
      {list.length === 0 ? (
        <span className="py-1 text-xs text-ink-faint">No open tickets.</span>
      ) : (
        <div className="flex flex-col gap-0.5">
          {list.slice(0, limit).map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => ctx.onOpenPage(t.id)}
              className="flex min-w-0 flex-row items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-hover"
            >
              <span className="h-[7px] w-[7px] shrink-0 rounded-full" style={{ backgroundColor: t.statusColor }} />
              {t.repo && <span className="shrink-0 rounded bg-card px-1 font-mono text-[10px] text-ink-muted">{t.repo}</span>}
              <span className="min-w-0 flex-1 truncate text-xs text-ink-soft">{t.title}</span>
              <AgeBadge days={t.idleDays} stalledDays={ctx.stalledDays} />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Unified Oldest & Stalled items widget across US, Tickets, and Cards. */
export function OldestWidget({ ctx, limit = 5, compact, filterBucket = false, frameless = false, showFilters = true }: {
  ctx: WidgetCtx; limit?: number; compact?: boolean; filterBucket?: boolean; frameless?: boolean; showFilters?: boolean;
}) {
  const [kind, setKind] = useState<WorkItemKind | "all">("all");
  const base = ctx.allItems.filter((item) => !filterBucket || ctx.ageBucket === "all" || ageBucketOf(item.idleDays) === ctx.ageBucket);
  const stalledOnly = base.filter((item) => item.idleDays >= ctx.stalledDays);
  const source = stalledOnly.length > 0 ? stalledOnly : base;
  const filtered = kind === "all" ? source : source.filter((item) => item.kind === kind);
  const open = (item: ProjectWorkItem) => (item.kind === "card" ? ctx.onOpenSession(item.id) : ctx.onOpenPage(item.id));

  return (
    <div id="project-oldest" className={frameless ? FRAMELESS : PANEL}>
      <div className="flex flex-row flex-wrap items-center justify-between gap-2">
        <span className={`${SECTION_LABEL} text-paused`}>
          {stalledOnly.length > 0 ? `OLDEST & STALLED (${ctx.stalledDays}D+) · ${stalledOnly.length}` : `OLDEST OPEN · ${source.length}`}
        </span>
        {showFilters && (
          <div className="flex flex-row items-center gap-0.5 rounded-md bg-well p-0.5">
            {(["all", "us", "ticket", "card"] as const).map((k) => (
              <button
                key={k}
                type="button"
                onClick={() => setKind(k)}
                className={`rounded px-1.5 py-0.5 text-[10px] ${kind === k ? "bg-tab-active font-medium text-ink" : "text-ink-muted hover:text-ink-soft"}`}
              >
                {k === "all" ? "All" : k === "us" ? "US" : k === "ticket" ? "Ticket" : "Card"}
              </button>
            ))}
          </div>
        )}
      </div>
      {filtered.length === 0 ? (
        <span className="py-1 text-xs text-ink-faint">Nothing stalled.</span>
      ) : (
        <div className="flex flex-col gap-1">
          {filtered.slice(0, limit).map((item) => (
            <button
              key={`${item.kind}-${item.id}`}
              type="button"
              onClick={() => open(item)}
              className="flex min-w-0 flex-col gap-0.5 rounded-md px-2 py-1.5 text-left hover:bg-hover"
            >
              <div className="flex min-w-0 flex-row items-center gap-2">
                <WorkItemIcon kind={item.kind} statusColor={item.statusColor} />
                <span className="min-w-0 flex-1 truncate text-xs text-ink">{item.title}</span>
                {item.createdDays !== null && item.createdDays > item.idleDays && !compact && (
                  <span className="shrink-0 font-mono text-[10px] text-ink-faint">age {item.createdDays}d</span>
                )}
                <AgeBadge days={item.idleDays} stalledDays={ctx.stalledDays} suffix="d idle" />
              </div>
              {!compact && item.nextStep && (
                <span className="truncate pl-5 text-[10.5px] text-ink-faint">→ {item.nextStep}</span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Interactive Aging Distribution Bar (<3d, 3-7d, 7-14d, 14d+). */
export function AgeRadarWidget({ ctx }: { ctx: WidgetCtx }) {
  const counts: Record<AgeBucket, number> = { fresh: 0, mid: 0, aging: 0, stale: 0 };
  for (const item of ctx.allItems) counts[ageBucketOf(item.idleDays)]++;
  const maxUs = ctx.stories.reduce((m, s) => Math.max(m, s.idleDays), 0);
  const maxTk = ctx.tickets.reduce((m, t) => Math.max(m, t.idleDays), 0);
  const maxCard = ctx.cards.reduce((m, c) => Math.max(m, c.idleDays), 0);
  const segs: { id: AgeBucket; label: string; cls: string }[] = [
    { id: "fresh", label: "<3d", cls: "border-active/35 bg-active/15 text-active" },
    { id: "mid", label: "3–7d", cls: "border-chipline bg-card text-ink-soft" },
    { id: "aging", label: "7–14d", cls: "border-paused/35 bg-paused/15 text-paused" },
    { id: "stale", label: "14d+", cls: "border-blocked/40 bg-blocked/15 text-blocked" },
  ];

  return (
    <div id="project-age-radar" className={PANEL}>
      <div className="flex flex-row items-center justify-between gap-2">
        <span className={SECTION_LABEL}>AGING RADAR · CLICK BUCKET TO FILTER</span>
        {ctx.ageBucket !== "all" ? (
          <button type="button" onClick={() => ctx.onAgeBucket("all")} className="text-[11px] text-copper hover:underline">
            Clear filter ✕
          </button>
        ) : (
          <span className="text-[11px] text-ink-faint">{ctx.allItems.length} open items</span>
        )}
      </div>
      <div className="flex h-7 flex-row gap-1">
        {segs.map(({ id, label, cls }) => {
          const n = counts[id];
          if (!n) return null;
          const active = ctx.ageBucket === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => ctx.onAgeBucket(active ? "all" : id)}
              style={{ flexGrow: n, flexBasis: 0 }}
              className={`flex flex-row items-center justify-center rounded-md border text-[11px] font-medium ${cls} ${active ? "ring-2 ring-copper" : ""}`}
            >
              <span className="truncate">{label} · {n}</span>
            </button>
          );
        })}
        {ctx.allItems.length === 0 && (
          <span className="text-xs text-ink-faint">No open items to bucket.</span>
        )}
      </div>
      <div className="flex flex-row flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-ink-muted">
        <span>Open: {ctx.cards.length} cards · {ctx.stories.length} stories · {ctx.tickets.length} tickets</span>
        <span className="text-ink-faint">·</span>
        <span>Oldest US: {ctx.stories.length ? `${maxUs}d` : "—"}</span>
        <span>Oldest Ticket: {ctx.tickets.length ? `${maxTk}d` : "—"}</span>
        <span>Oldest Card: {ctx.cards.length ? `${maxCard}d` : "—"}</span>
      </div>
    </div>
  );
}

const IN_PROGRESS_PAGE_SIZE = 8;

/** Story-grouped In-Progress sessions with QueryBox, priority toggle, pagination, and folded completed sessions. */
export function InProgressWidget({ ctx, frameless = false }: { ctx: WidgetCtx; frameless?: boolean }) {
  const faces = useCardFaces();
  const [query, setQuery] = useState("");
  const [priority, setPriority] = useState(false);
  const [pageIdx, setPageIdx] = useState(0);
  const [expandedStories, setExpandedStories] = useState<Set<string>>(() => new Set());
  const [showDone, setShowDone] = useState(false);

  useEffect(() => {
    setPageIdx(0);
  }, [query, priority, ctx.page.id]);

  const queryBoard = {
    projects: ctx.board?.projects ?? [],
    stories: ctx.board?.stories ?? [],
    pages: [...ctx.byId.values()],
    sessions: ctx.displayed,
    statuses: [...ctx.statuses.values()],
  };
  let filtered: Session[] = [];
  let queryError = "";
  try {
    filtered = filterSessions(ctx.openSessions, queryBoard, query, faces);
  } catch (e) {
    if (!(e instanceof RangeError)) throw e;
    queryError = "The date filter is out of range.";
  }
  const ordered = sortSessions(
    filtered,
    queryBoard,
    priority ? [{ key: "priority", dir: 1 }, { key: "touched", dir: -1 }] : [{ key: "touched", dir: -1 }],
  );

  const groups = new Map<string, Session[]>();
  const totals = new Map<string, { count: number; done: number }>();
  for (const s of ctx.displayed) {
    const sid = ctx.storyBySession.get(s.id);
    if (!sid || !ctx.storyById.has(sid)) continue;
    const t = totals.get(sid) ?? { count: 0, done: 0 };
    totals.set(sid, { count: t.count + 1, done: t.done + Number(Boolean(ctx.statuses.get(s.status)?.terminal)) });
  }
  const loose: Session[] = [];
  for (const s of ordered) {
    const sid = ctx.storyBySession.get(s.id);
    if (!sid || !ctx.storyById.has(sid)) loose.push(s);
    else {
      const g = groups.get(sid);
      if (g) g.push(s);
      else groups.set(sid, [s]);
    }
  }

  type Entry =
    | { kind: "story"; id: string; story: PageChild; sessions: Session[]; total: { count: number; done: number } }
    | { kind: "loose"; session: Session };

  const entries: Entry[] = [];
  for (const [id, sessions] of groups) {
    const story = ctx.storyById.get(id);
    const total = totals.get(id);
    if (story && total) entries.push({ kind: "story", id, story, sessions, total });
  }
  for (const session of loose) entries.push({ kind: "loose", session });

  const pageCount = Math.max(1, Math.ceil(entries.length / IN_PROGRESS_PAGE_SIZE));
  const safePage = Math.min(pageIdx, pageCount - 1);
  const start = safePage * IN_PROGRESS_PAGE_SIZE;
  const pageEntries = entries.slice(start, start + IN_PROGRESS_PAGE_SIZE);
  const pageStories = pageEntries.filter((e): e is Extract<Entry, { kind: "story" }> => e.kind === "story");
  const pageLoose = pageEntries.filter((e): e is Extract<Entry, { kind: "loose" }> => e.kind === "loose");

  return (
    <div id="page-sessions" className={frameless ? FRAMELESS : PANEL}>
      <div className="flex min-w-0 flex-row flex-wrap items-center gap-2">
        <span className={`flex shrink-0 flex-row items-center gap-1 ${SECTION_LABEL}`}>
          IN PROGRESS <span className="font-normal text-ink-faint">· {ordered.length} {ordered.length === 1 ? "card" : "cards"} · {groups.size} {groups.size === 1 ? "story" : "stories"}</span>
          <button
            id="project-story-order"
            type="button"
            aria-pressed={priority}
            onClick={() => setPriority(!priority)}
            className="ml-1 font-normal tracking-normal text-ink-faint hover:text-ink-soft"
          >
            {priority ? "by priority" : "by activity"}
          </button>
        </span>
        <span className="min-w-0 flex-1" />
        <QueryBox query={query} onQuery={setQuery} values={queryValues(queryBoard, faces)} />
      </div>
      {pageStories.map(({ id, story, sessions, total }) => {
        const expanded = expandedStories.has(id);
        const toggle = () => setExpandedStories((prev) => {
          const next = new Set(prev);
          if (next.has(id)) next.delete(id); else next.add(id);
          return next;
        });
        return (
          <div key={id} className="flex min-w-0 flex-col">
            <button
              id={`page-child-${story.id}`}
              type="button"
              onClick={() => ctx.onOpenPage(story.id)}
              className="flex min-w-0 flex-row items-center gap-2 rounded-md px-1.5 py-1 text-left hover:bg-active-row"
            >
              {story.mark_role === "ticket" ? <Ticket size={13} className="shrink-0 text-copper" /> : <Bookmark size={13} className="shrink-0 text-active" />}
              <span className="min-w-0 flex-1 truncate text-xs font-medium text-ink">{story.title || "Untitled story"}</span>
              <CountProgress done={total.done} total={total.count} />
            </button>
            <div className="ml-3.5 flex min-w-0 flex-col border-l border-line-soft pl-1.5">
              {(expanded ? sessions : sessions.slice(0, FOLD)).map((s) => (
                <SessionRow key={s.id} session={s} status={ctx.statuses.get(s.status)} onOpen={() => ctx.onOpenSession(s.id)} />
              ))}
              {sessions.length > FOLD && (
                <button
                  type="button"
                  onClick={toggle}
                  className="self-start rounded px-2 py-0.5 text-[11px] text-ink-muted hover:bg-active-row hover:text-ink"
                >
                  {expanded ? "Show fewer" : `${sessions.length - FOLD} more`}
                </button>
              )}
            </div>
          </div>
        );
      })}
      {pageLoose.length > 0 && (
        <div className="flex flex-col gap-0.5">
          <span className="px-1.5 text-[11px] font-medium text-ink-muted">No user story ({loose.length})</span>
          {pageLoose.map(({ session }) => (
            <SessionRow key={session.id} session={session} status={ctx.statuses.get(session.status)} onOpen={() => ctx.onOpenSession(session.id)} />
          ))}
        </div>
      )}
      {query && !ordered.length && (
        <span className="px-1.5 text-[11px] text-ink-muted">{queryError || "No matching sessions"}</span>
      )}
      {!query && ctx.openSessions.length === 0 && (
        <span className="px-1.5 text-xs text-ink-faint">No active sessions in progress.</span>
      )}
      {pageCount > 1 && (
        <div id="project-in-progress-pager" className="flex flex-row items-center justify-between gap-2 border-t border-line-soft pt-2">
          <span className="font-mono text-[10.5px] text-ink-faint">
            {start + 1}–{Math.min(start + IN_PROGRESS_PAGE_SIZE, entries.length)} of {entries.length}
          </span>
          <div className="flex flex-row items-center gap-1">
            <button
              id="project-in-progress-prev"
              type="button"
              disabled={safePage === 0}
              onClick={() => setPageIdx((p) => Math.max(0, p - 1))}
              className="flex flex-row items-center gap-0.5 rounded border border-line px-1.5 py-0.5 text-[11px] text-ink-soft hover:bg-hover disabled:opacity-35"
            >
              <ChevronLeft size={12} />
              <span>Prev</span>
            </button>
            <span className="px-1.5 font-mono text-[10.5px] text-ink-muted">
              {safePage + 1} / {pageCount}
            </span>
            <button
              id="project-in-progress-next"
              type="button"
              disabled={safePage >= pageCount - 1}
              onClick={() => setPageIdx((p) => Math.min(pageCount - 1, p + 1))}
              className="flex flex-row items-center gap-0.5 rounded border border-line px-1.5 py-0.5 text-[11px] text-ink-soft hover:bg-hover disabled:opacity-35"
            >
              <span>Next</span>
              <ChevronRight size={12} />
            </button>
          </div>
        </div>
      )}
      {ctx.doneSessions.length > 0 && (
        <div className="flex flex-col gap-0.5 border-t border-line-soft pt-2">
          <button
            type="button"
            onClick={() => setShowDone((v) => !v)}
            className="flex flex-row items-center gap-1 self-start rounded px-1.5 py-0.5 text-[11px] font-medium text-ink-muted hover:bg-active-row"
          >
            {showDone ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            <span>Completed sessions ({ctx.doneSessions.length})</span>
          </button>
          {showDone && ctx.doneSessions.map((s) => (
            <SessionRow key={s.id} session={s} status={ctx.statuses.get(s.status)} onOpen={() => ctx.onOpenSession(s.id)} />
          ))}
        </div>
      )}
    </div>
  );
}

/** Project-scoped 18-week activity heatmap + streak (ported from Insights). */
export function InsightsHeatmapWidget({ ctx, frameless = false }: { ctx: WidgetCtx; frameless?: boolean }) {
  const hm = ctx.stats?.heatmap;
  const cur = ctx.stats?.current;
  return (
    <div id="project-insights-heatmap" className={frameless ? FRAMELESS : PANEL}>
      <div className="flex flex-row flex-wrap items-baseline justify-between gap-2">
        <span className="text-xs font-semibold text-ink">
          {hm ? `${hm.streak} day streak` : "Activity streak"}
        </span>
        <span className="text-[10.5px] text-ink-faint">
          {hm && cur ? `longest ${hm.longest}d · ${fmt(cur.prompts)} prompts · ${cur.entries} entries` : ctx.statsLoading ? "Loading…" : "No data"}
        </span>
      </div>
      {hm ? (
        <CanvasPlot
          height={128}
          label="Project activity by date"
          draw={(width, hover) => {
            const shapes: CanvasShape[] = [];
            const cols = hm.columns.length;
            const left = 24;
            const step = (width - left - 2) / cols;
            const top = 14;
            const cell = Math.min(13, Math.max(4, step - 3));
            const rowStep = cell + 3;
            if (step < 2) return { shapes };
            let lastLabel = -100;
            hm.columns.forEach((col, j) => {
              if (!col || (j - lastLabel) * step < 26) return;
              lastLabel = j;
              shapes.push({ kind: "text", x: left + j * step, y: 0, text: col, size: 9.5, color: "ink-faint" });
            });
            ["M", "", "W", "", "F", "", ""].forEach((day, i) => {
              if (day) shapes.push({ kind: "text", x: 0, y: top + i * rowStep, text: day, size: 9.5, color: "ink-faint" });
              hm.grid[i].forEach((value, j) => {
                if (value === null) return;
                const x = left + j * step;
                const y = top + i * rowStep;
                if (j === cols - 1 && hm.todayRow === i) {
                  shapes.push({ kind: "rect", x: x - 1, y: y - 1, width: cell + 2, height: cell + 2, radius: 3, color: "ink-muted" });
                }
                shapes.push({ kind: "rect", x, y, width: cell, height: cell, radius: 2, color: "line" });
                if (value > 0) {
                  shapes.push({ kind: "rect", x, y, width: cell, height: cell, radius: 2, color: "copper", opacity: LEVELS[hm.level(value)] });
                }
              });
            });
            const i = hover ? Math.floor((hover.y - top) / rowStep) : -1;
            const j = hover ? Math.floor((hover.x - left) / step) : -1;
            const value = hm.grid[i]?.[j];
            const tip = hover && value != null ? { ...hover, label: `${hm.weeks[j]} · ${fmt(value)} prompts & entries`, items: [] } : undefined;
            return { shapes, tip };
          }}
        />
      ) : (
        <span className="py-1 text-xs text-ink-faint">{ctx.statsLoading ? "Reading project transcripts…" : "No activity yet."}</span>
      )}
    </div>
  );
}

const PARTS: { key: keyof CostParts; label: string; color: string }[] = [
  { key: "read", label: "Cache reads", color: "chart-1" },
  { key: "write", label: "Cache writes", color: "chart-2" },
  { key: "input", label: "Input", color: "chart-3" },
  { key: "out", label: "Output", color: "chart-4" },
];

/** Project-scoped month spend + token kind split bar (ported from Insights). */
export function InsightsSpendWidget({ ctx, frameless = false }: { ctx: WidgetCtx; frameless?: boolean }) {
  const spend = ctx.stats?.burn;
  const parts = ctx.stats?.costParts;
  const total = parts ? PARTS.reduce((s, { key }) => s + parts[key], 0) : 0;
  const active = parts ? PARTS.filter(({ key }) => parts[key] > 0) : [];
  return (
    <div id="project-insights-spend" className={frameless ? FRAMELESS : PANEL}>
      <div className="flex flex-row items-baseline justify-between gap-2">
        <span className={SECTION_LABEL}>MONTH SPEND &amp; SPLIT</span>
        {spend && <span className="text-[10.5px] text-ink-faint">last mo {usd(spend.last)}</span>}
      </div>
      {spend ? (
        <div className="grid grid-cols-3 gap-2">
          <div className="rounded-lg bg-hover px-2.5 py-1.5">
            <div className="text-sm font-semibold text-ink">{usd(spend.mtd)}</div>
            <div className="text-[10px] text-ink-muted">so far</div>
          </div>
          <div className="rounded-lg bg-hover px-2.5 py-1.5">
            <div className="text-sm font-semibold text-ink">{usd(spend.projected)}</div>
            <div className="text-[10px] text-ink-muted">on pace</div>
          </div>
          <div className="rounded-lg bg-hover px-2.5 py-1.5">
            <div className="text-sm font-semibold text-ink">{usd(spend.last)}</div>
            <div className="text-[10px] text-ink-muted">last month</div>
          </div>
        </div>
      ) : null}
      {parts && total > 0 ? (
        <>
          <CanvasPlot
            height={12}
            label="Project token cost split"
            draw={(width) => {
              const shapes: CanvasShape[] = [];
              const usable = Math.max(0, width - Math.max(0, active.length - 1) * 2);
              let x = 0;
              for (const { key, color } of active) {
                const w = (usable * parts[key]) / total;
                shapes.push({ kind: "rect", x, y: 1, width: w, height: 10, radius: Math.min(3, w / 2), color });
                x += w + 2;
              }
              return { shapes };
            }}
          />
          <div className="grid grid-cols-2 gap-x-3 gap-y-1">
            {PARTS.map(({ key, label, color }) => (
              <div key={key} className="flex min-w-0 flex-row items-center gap-1.5 text-[11px] text-ink-muted">
                <div className="size-2 shrink-0 rounded-sm" style={{ backgroundColor: color }} />
                <span className="min-w-0 flex-1 truncate">{label}</span>
                <span className="text-ink-soft">{usd(parts[key])}</span>
              </div>
            ))}
          </div>
        </>
      ) : (
        <span className="text-xs text-ink-faint">{ctx.statsLoading ? "Loading…" : "No priced tokens in this period."}</span>
      )}
    </div>
  );
}

/** Project-scoped agents & models mix (ported from Insights). */
export function InsightsModelsWidget({ ctx, frameless = false }: { ctx: WidgetCtx; frameless?: boolean }) {
  const models = ctx.stats?.models ?? [];
  return (
    <div id="project-insights-models" className={frameless ? FRAMELESS : PANEL}>
      <div className="flex flex-row items-baseline justify-between gap-2">
        <span className={SECTION_LABEL}>AGENTS &amp; MODELS ({ctx.range}D)</span>
        {ctx.stats && <span className="text-[10.5px] text-ink-faint">{fmt(ctx.stats.current.tokens)} tok</span>}
      </div>
      {models.length === 0 ? (
        <span className="text-xs text-ink-faint">{ctx.statsLoading ? "Loading…" : "No agent tokens in this period."}</span>
      ) : (
        <div className="flex flex-col gap-2">
          <CanvasPlot
            height={10}
            label="Model token share"
            draw={(width) => {
              const shapes: CanvasShape[] = [];
              const total = models.reduce((s, m) => s + m.tokens, 0) || 1;
              const usable = Math.max(0, width - Math.max(0, models.length - 1) * 2);
              let x = 0;
              for (const m of models) {
                const w = Math.max(2, (usable * m.tokens) / total);
                shapes.push({
                  kind: "rect", x, y: 1, width: w, height: 8, radius: 2,
                  color: m.colorIndex >= 0 ? chartColor(m.colorIndex) : "ink-faint",
                });
                x += w + 2;
              }
              return { shapes };
            }}
          />
          <div className="flex flex-col gap-1">
            {models.map((m) => (
              <div key={m.name} className="flex min-w-0 flex-row items-center gap-2 text-[11px]">
                <div
                  className="size-2 shrink-0 rounded-sm"
                  style={{ backgroundColor: m.colorIndex >= 0 ? chartColor(m.colorIndex) : "ink-faint" }}
                />
                <span className="min-w-0 flex-1 truncate text-ink-soft">{m.name}</span>
                <span className="shrink-0 font-mono text-[10.5px] text-ink-faint">{fmt(m.tokens)}</span>
                <span className="w-11 shrink-0 text-right font-mono text-[10.5px] text-ink">
                  {m.cost !== null ? usd(m.cost) : "—"}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/** Most costly cards scoped to this project (ported from Insights). */
export function InsightsTopCardsWidget({ ctx, frameless = false }: { ctx: WidgetCtx; frameless?: boolean }) {
  const top = ctx.stats?.topCards ?? [];
  const sessions = new Map((ctx.board?.sessions ?? ctx.displayed).map((s) => [s.id, s]));
  const maxVal = top[0] ? (top[0].cost ?? top[0].tokens) : 1;
  return (
    <div id="project-insights-top-cards" className={frameless ? FRAMELESS : PANEL}>
      <span className={SECTION_LABEL}>MOST COSTLY CARDS ({ctx.range}D)</span>
      {top.length === 0 ? (
        <span className="text-xs text-ink-faint">{ctx.statsLoading ? "Loading…" : "No card-linked transcripts."}</span>
      ) : (
        <div className="flex flex-col gap-1.5">
          {top.slice(0, 5).map((card) => {
            const session = sessions.get(card.id);
            const ratio = Math.max(0.04, (card.cost ?? card.tokens) / Math.max(1e-9, maxVal));
            return (
              <button
                key={card.id}
                type="button"
                onClick={() => ctx.onOpenSession(card.id)}
                className="flex min-w-0 flex-row items-center gap-2 rounded px-1 py-0.5 text-left hover:bg-hover"
              >
                <span className="w-[48%] min-w-0 shrink-0 truncate text-[11.5px] text-ink-soft">
                  {session?.title ?? "Card"}
                </span>
                <div className="h-2 min-w-[20px] flex-1 overflow-hidden rounded-full bg-hover">
                  <div className="h-full rounded-full bg-copper" style={{ width: `${Math.round(ratio * 100)}%` }} />
                </div>
                <span className="w-11 shrink-0 text-right font-mono text-[11px] text-ink">
                  {card.cost !== null ? usd(card.cost) : fmt(card.tokens)}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Project-scoped By tag breakdown (optional widget) with pinned Untagged jump to Board. */
export function InsightsTagsWidget({ ctx, frameless = false }: { ctx: WidgetCtx; frameless?: boolean }) {
  const { tags, untagged } = useMemo(
    () => projectTagBreakdown(ctx.displayed, ctx.byId, ctx.stats?.cardUsage),
    [ctx.displayed, ctx.byId, ctx.stats?.cardUsage],
  );
  const projectFilter = `project:"${ctx.page.title.replaceAll('"', "")}"`;
  return (
    <div id="project-insights-tags" className={frameless ? FRAMELESS : PANEL}>
      <div className="flex flex-row items-baseline justify-between gap-2">
        <span className={SECTION_LABEL}>BY TAG ({ctx.range}D)</span>
        <span className="text-[10.5px] text-ink-faint">story tags inherited</span>
      </div>
      {tags.length === 0 && untagged.count === 0 ? (
        <span className="py-1 text-xs text-ink-faint">No cards in this project.</span>
      ) : (
        <div className="flex flex-col gap-1">
          {tags.slice(0, 6).map((row) => (
            <button
              key={row.key}
              type="button"
              onClick={() => ctx.onOpenBoard?.(`${projectFilter} tag:${row.key}`)}
              className="flex min-w-0 flex-row items-center gap-2 rounded-md px-1 py-0.5 text-left text-[11.5px] hover:bg-hover"
            >
              <TagChips keys={[row.key]} />
              <span className="min-w-0 flex-1" />
              <span className="shrink-0 tabular-nums text-ink-muted">{row.count} {row.count === 1 ? "card" : "cards"}</span>
              {row.cost !== null && <span className="w-12 shrink-0 text-right tabular-nums text-ink-soft">{usd(row.cost)}</span>}
            </button>
          ))}
          {untagged.count > 0 && (
            <button
              type="button"
              onClick={() => ctx.onOpenBoard?.(`${projectFilter} no:tags`)}
              className="mt-1 flex min-w-0 flex-row items-center gap-2 rounded-md border-t border-dashed border-line px-1 pt-1.5 text-left text-[11.5px] hover:bg-hover"
            >
              <span className="rounded-full border border-dashed border-copper/60 px-2 py-px text-[10px] font-medium text-copper">◌ Untagged</span>
              <span className="min-w-0 flex-1" />
              <span className="shrink-0 font-medium tabular-nums text-ink">{untagged.count} {untagged.count === 1 ? "card" : "cards"}</span>
              {untagged.cost !== null && <span className="w-12 shrink-0 text-right tabular-nums text-ink-soft">{usd(untagged.cost)}</span>}
              <span className="text-[11px] text-copper">↗</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Project repos wrapper widget. */
export function ReposWidget({ ctx }: { ctx: WidgetCtx }) {
  if (!ctx.board) return null;
  return (
    <div id="project-repos-widget" className={PANEL}>
      <ProjectRepos board={ctx.board} project={ctx.page.id} onChanged={ctx.onChanged} />
    </div>
  );
}

/** Notes editor + project child documents & databases widget. */
export function NotesDocsWidget({ ctx, frameless = false }: { ctx: WidgetCtx; frameless?: boolean }) {
  const docs = ctx.page.children.filter((c) => c.kind !== "story" && c.status !== "archived");
  const archived = ctx.page.children.filter((c) => c.status === "archived");
  const [showArchived, setShowArchived] = useState(false);

  return (
    <div id="project-notes-docs" className={frameless ? FRAMELESS : PANEL}>
      <div className="flex flex-row items-center justify-between gap-2">
        <span className={SECTION_LABEL}>NOTES &amp; DOCS</span>
        <button type="button" onClick={ctx.onNewStory} className="text-[11px] text-ink-muted hover:text-copper">
          ＋ New story
        </button>
      </div>
      <div className="flex min-w-0 flex-col gap-3">{ctx.notesSlot}</div>
      {docs.length > 0 && (
        <div className="flex flex-col gap-0.5 border-t border-line-soft pt-2">
          <span className={SECTION_LABEL}>DOCUMENTS · {docs.length}</span>
          {docs.map((doc) => (
            <button
              key={doc.id}
              type="button"
              onClick={() => ctx.onOpenPage(doc.id)}
              className="flex min-w-0 flex-row items-center gap-2 rounded-md px-1.5 py-1 text-left hover:bg-hover"
            >
              <FileText size={13} className="shrink-0 text-ink-muted" />
              <span className="min-w-0 flex-1 truncate text-xs text-ink-soft">{doc.title || "Untitled"}</span>
              {doc.todos ? <CountProgress done={doc.todos_done ?? 0} total={doc.todos} /> : null}
            </button>
          ))}
        </div>
      )}
      {archived.length > 0 && (
        <div className="flex flex-col gap-0.5 border-t border-line-soft pt-2">
          <button
            type="button"
            onClick={() => setShowArchived((v) => !v)}
            className="flex flex-row items-center gap-1 self-start rounded px-1 py-0.5 text-[11px] text-ink-muted hover:bg-active-row"
          >
            {showArchived ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
            <span>Archived ({archived.length})</span>
          </button>
          {showArchived && archived.map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => ctx.onOpenPage(c.id)}
              className="flex min-w-0 flex-row items-center gap-2 rounded-md px-1.5 py-1 text-left opacity-60 hover:bg-hover"
            >
              <FileText size={12} className="shrink-0 text-ink-muted" />
              <span className="min-w-0 flex-1 truncate text-xs text-ink-muted">{c.title || "Untitled"}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function useScopedBoard(ctx: WidgetCtx): BoardData | null {
  return useMemo(() => {
    if (!ctx.board) return null;
    const project = ctx.board.projects.find((p) => p.id === ctx.page.id);
    const sessionIds = new Set(ctx.displayed.map((s) => s.id));
    const pageIds = new Set<string>([ctx.page.id, ...ctx.page.children.map((c) => c.id)]);
    return {
      projects: project ? [project] : [],
      stories: ctx.board.stories.filter((st) => st.client_id === ctx.page.id || pageIds.has(st.id)),
      pages: ctx.board.pages.filter((p) => p.id === ctx.page.id || p.client_id === ctx.page.id || pageIds.has(p.id)),
      sessions: ctx.board.sessions.filter((s) => sessionIds.has(s.id)),
      statuses: ctx.board.statuses,
    };
  }, [ctx.board, ctx.page.id, ctx.page.children, ctx.displayed]);
}

/** Inline stage for lazy Scoped Graph, Scoped Timeline or Scoped Time inside Command Sheet's intelligence footer. */
export function DeepViewsStage({
  ctx,
  showGraph,
  showTimeline,
  showTime,
}: {
  ctx: WidgetCtx;
  showGraph: boolean;
  showTimeline: boolean;
  showTime: boolean;
}) {
  const [active, setActive] = useState<"graph" | "timeline" | "time" | null>(null);
  const [tall, setTall] = useState(false);
  const [stageWidth, setStageWidth] = useState(960);
  const [due, setDue] = useState<DueTodo[]>([]);
  const scopedBoard = useScopedBoard(ctx);
  const sessionKey = useMemo(() => ctx.displayed.map((s) => s.id).sort().join(","), [ctx.displayed]);

  useEffect(() => {
    if (active !== "graph") return;
    let alive = true;
    const ids = new Set(sessionKey ? sessionKey.split(",") : []);
    void getDue()
      .then((list) => {
        if (alive) setDue(list.filter((d) => d.card_id && ids.has(d.card_id)));
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [active, ctx.page.id, sessionKey]);

  useTrackSubView(active ? `project:deep:${active}` : null);

  if ((!showGraph && !showTimeline && !showTime) || !scopedBoard) return null;

  return (
    <div id="project-deep-views" className="flex min-w-0 flex-col border-t border-line" onLayout={(box) => setStageWidth(box.width)}>
      <div className="flex flex-row flex-wrap items-center gap-2 bg-panel px-4 py-2.5">
        <span className={SECTION_LABEL}>DEEP VIEWS</span>
        {showGraph && (
          <button
            id="project-deep-graph"
            type="button"
            onClick={() => setActive((cur) => (cur === "graph" ? null : "graph"))}
            className={`flex flex-row items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] font-medium ${
              active === "graph" ? "border-copper text-copper bg-copper/10" : "border-line text-ink-soft hover:border-chipline hover:text-ink"
            }`}
          >
            <span>◎ Scoped Graph ({ctx.openSessions.length})</span>
            {active === "graph" ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
          </button>
        )}
        {showTimeline && (
          <button
            id="project-deep-timeline"
            type="button"
            onClick={() => setActive((cur) => (cur === "timeline" ? null : "timeline"))}
            className={`flex flex-row items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] font-medium ${
              active === "timeline" ? "border-copper text-copper bg-copper/10" : "border-line text-ink-soft hover:border-chipline hover:text-ink"
            }`}
          >
            <span>◷ Scoped Timeline</span>
            {active === "timeline" ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
          </button>
        )}
        {showTime && (
          <button
            id="project-deep-time"
            type="button"
            onClick={() => setActive((cur) => (cur === "time" ? null : "time"))}
            className={`flex flex-row items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] font-medium ${
              active === "time" ? "border-copper text-copper bg-copper/10" : "border-line text-ink-soft hover:border-chipline hover:text-ink"
            }`}
          >
            <span>◔ Scoped Time</span>
            {active === "time" ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
          </button>
        )}
        <span className="min-w-0 flex-1" />
        {active === "graph" && (
          <button
            type="button"
            onClick={() => setTall((v) => !v)}
            className="rounded border border-line px-2 py-0.5 text-[10.5px] text-ink-muted hover:bg-hover hover:text-ink"
          >
            {tall ? "Compact" : "Expand"}
          </button>
        )}
        {!active && <span className="text-[10.5px] text-ink-faint">Lazy-loaded on demand</span>}
      </div>
      {active === "graph" && (
        <div
          className="flex min-w-0 overflow-hidden border-t border-line-soft bg-canvas"
          style={{ height: tall ? 560 : 380 }}
        >
          <Graph
            board={scopedBoard}
            due={due}
            openId={null}
            onOpen={ctx.onOpenSession}
            onOpenFull={ctx.onOpenSession}
            onClose={() => setActive(null)}
            onFilterProject={() => {}}
          />
        </div>
      )}
      {active === "timeline" && (
        <div className="border-t border-line-soft bg-canvas p-4">
          <Timeline board={scopedBoard} onOpenSession={ctx.onOpenSession} embedded />
        </div>
      )}
      {active === "time" && (
        <div className="border-t border-line-soft bg-canvas p-4">
          {ctx.rawStats && ctx.rangePeriod ? (
            <TimeTab
              data={ctx.rawStats}
              board={ctx.board ?? null}
              from={ctx.rangePeriod.from}
              through={ctx.rangePeriod.through}
              onOpenSession={ctx.onOpenSession}
              width={stageWidth}
              projectId={ctx.page.id}
            />
          ) : (
            <span className="text-xs text-ink-muted">Loading time data…</span>
          )}
        </div>
      )}
    </div>
  );
}

/** Project-scoped force-directed Graph view (collapsed by default so Hermes skips d3-force until opened). */
export function ProjectGraphWidget({ ctx }: { ctx: WidgetCtx }) {
  const [open, setOpen] = useState(false);
  const [tall, setTall] = useState(false);
  const [due, setDue] = useState<DueTodo[]>([]);
  const scopedBoard = useScopedBoard(ctx);
  const sessionKey = useMemo(() => ctx.displayed.map((s) => s.id).sort().join(","), [ctx.displayed]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    const ids = new Set(sessionKey ? sessionKey.split(",") : []);
    void getDue()
      .then((list) => {
        if (!active) return;
        setDue(list.filter((d) => d.card_id && ids.has(d.card_id)));
      })
      .catch(() => {});
    return () => { active = false; };
  }, [open, ctx.page.id, sessionKey]);

  if (!scopedBoard) return null;

  return (
    <div id="project-graph-widget" className={PANEL}>
      <div className="flex flex-row items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex flex-row items-center gap-1.5 text-left"
        >
          {open ? <ChevronDown size={12} className="text-ink-muted" /> : <ChevronRight size={12} className="text-ink-muted" />}
          <span className={SECTION_LABEL}>SCOPED GRAPH · {ctx.openSessions.length} OPEN {ctx.openSessions.length === 1 ? "CARD" : "CARDS"}</span>
          {!open && <span className="text-[10.5px] text-ink-faint">· Click to load</span>}
        </button>
        {open && (
          <button
            type="button"
            onClick={() => setTall((v) => !v)}
            className="rounded border border-line px-2 py-0.5 text-[10.5px] text-ink-muted hover:bg-hover hover:text-ink"
          >
            {tall ? "Compact" : "Expand"}
          </button>
        )}
      </div>
      {open && (
        <div
          className="flex min-w-0 overflow-hidden rounded-lg border border-line-soft bg-canvas"
          style={{ height: tall ? 580 : 380 }}
        >
          <Graph
            board={scopedBoard}
            due={due}
            openId={null}
            onOpen={ctx.onOpenSession}
            onOpenFull={ctx.onOpenSession}
            onClose={() => {}}
            onFilterProject={() => {}}
          />
        </div>
      )}
    </div>
  );
}

/** Project-scoped Timeline view (collapsed by default so worklog fetch & Gantt render stay lazy). */
export function ProjectTimelineWidget({ ctx }: { ctx: WidgetCtx }) {
  const [open, setOpen] = useState(false);
  const scopedBoard = useScopedBoard(ctx);
  if (!scopedBoard) return null;

  return (
    <div id="project-timeline-widget" className={PANEL}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex flex-row items-center gap-1.5 self-start text-left"
      >
        {open ? <ChevronDown size={12} className="text-ink-muted" /> : <ChevronRight size={12} className="text-ink-muted" />}
        <span className={SECTION_LABEL}>SCOPED TIMELINE · GANTT &amp; JOURNAL</span>
        {!open && <span className="text-[10.5px] text-ink-faint">· Click to load</span>}
      </button>
      {open && <Timeline board={scopedBoard} onOpenSession={ctx.onOpenSession} embedded />}
    </div>
  );
}
