import { useCardFaces } from "../plugins/card-faces";
import { CardBadges } from "../plugins/slots";
// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/sessions/Board.tsx (licenses/trame-MIT.txt).
import { memo, useMemo, useRef, useState, type ReactNode } from "react";
import { setStatus, type BoardPage, type Group, type LiveAgent, type Project, type Session, type StatusDef, type Story } from "../api";
import { useRefreshAt } from "../app/clock";
import { readStored, writeStored } from "../app/stored";
import { filterSessions, hasTerm, queryValues, termOf, toggleTerm } from "../query";
import type { HostRef } from "../reconciler";
import { pagesById, projectOf, sessionAnchor, sessionTagKeys, storyOf } from "../tree";
import { boardStatuses, DAY, DEFAULT_SORT, lanesFor, sessionAge, sortSessions, type SessionAge, type Sort } from "./board-model";
import { clientColor } from "../components/client-color";
import { EntityIcon } from "../term/controls";
import { resumeInTerminals } from "../term/resume-cards";
import { useConfirmation } from "../screens/controls";
import { List } from "./List";
import { WindowedRows } from "../ui/WindowedRows";
import { Checkbox, SelectionBar, shiftRange, useSelection, type Selection } from "./selection";
import { ObjectiveChip, PageIcon, pageGlyph, ShellMarker, StaleChip, TagChips, useTagVocab } from "./session-chips";
import { sectionOrder, TAG_SECTIONS_CODEC, TAG_SECTIONS_KEY } from "./tag-sections";
import { useLocalStorage } from "../term/preferences";
import { SessionBar } from "./SessionBar";

const SESSION_DRAG = "application/x-trame-session";
const DONE_WINDOW_DAYS = 7;
const MIN_COLUMN_WIDTH = 110;
const EMPTY_PAGES: BoardPage[] = [];
const EMPTY_STORIES: Story[] = [];

type LiveCardAgent = { a: LiveAgent; state: "working" | "waiting" };
const EMPTY_AGENTS: LiveCardAgent[] = [];

export const BOARD_KEY = "trame:board-prefs";
export const BOARD_DEFAULTS = { query: "", sort: DEFAULT_SORT, group: "none" as Group, compact: false, hideEmpty: false };
export const loadBoardPreferences = (): typeof BOARD_DEFAULTS => ({
  ...BOARD_DEFAULTS,
  ...readStored<Partial<typeof BOARD_DEFAULTS>>(BOARD_KEY, {}, (v): v is Partial<typeof BOARD_DEFAULTS> => !!v && typeof v === "object"),
});

type CardProps = {
  session: Session;
  age: SessionAge;
  terminal: boolean;
  group: Group;
  compact: boolean;
  project?: Project;
  chipPage?: BoardPage;
  tags: string[];
  agent?: LiveCardAgent;
  hasShell?: boolean;
  dragging: boolean;
  saving: boolean;
  query: string;
  selected: boolean;
  onToggleSelect: (shift: boolean) => void;
  onOpen: (workspace?: boolean, full?: boolean) => void;
  onFilter: (term: string) => void;
  onDragStart: () => void;
  onDragEnd: () => void;
};

// a project: its logo, else a dot of its colour, and its name on a neutral chip (a tint of its colour clashed with tinted cards)
const chipHue = "flex shrink-0 flex-row items-center gap-1 whitespace-nowrap rounded bg-hover px-1.5 py-0.5 text-[10px] font-medium leading-none text-ink-soft hover:text-ink";

function ProjectChip({ project, query, onFilter, hostRef }: {
  project: Project;
  query: string;
  onFilter: (term: string) => void;
  hostRef: (node: HostRef | null) => void;
}) {
  const term = termOf("project", project.name);
  const hue = clientColor(project.name, project.color);
  return (
    <button
      ref={hostRef}
      aria-label={`Filter sessions by ${project.name}`}
      aria-pressed={hasTerm(query, term)}
      className={`${chipHue} focus-visible:ring-1 focus-visible:ring-copper ${hasTerm(query, term) ? "ring-1 ring-copper/70" : ""}`}
      onClick={() => onFilter(term)}
      title={`Show only “${project.name}”`}
    >
      {project.icon ? <EntityIcon icon={project.icon} size={11} /> : <span className="h-[6px] w-[6px] shrink-0 rounded-full" style={{ backgroundColor: hue }} />}
      {project.name}
    </button>
  );
}

function SessionCardView({ session, age, terminal, group, compact, project, chipPage, tags, agent, hasShell, dragging, saving, query, selected, onToggleSelect, onOpen, onFilter, onDragStart, onDragEnd }: CardProps) {
  const chips = useRef(new Map<string, HostRef>());
  const registerChip = (key: string) => (node: HostRef | null) => {
    if (node) chips.current.set(key, node);
    else chips.current.delete(key);
  };
  const idle = !terminal && !agent && !hasShell && age.days >= 14;
  const branch = session.branch?.split("\n", 1)[0];
  const showPage = !!chipPage && group === "none";
  const pageTerm = chipPage ? termOf(chipPage.kind === "story" ? "story" : "page", chipPage.title) : "";
  const ageLabel = saving ? "Moving…" : age.label;
  const badges = (
    <>
      {hasShell && <ShellMarker />}
      <CardBadges sessionId={session.id} />
    </>
  );
  const stale = !terminal && <StaleChip sessionId={session.id} prUrl={session.pr_url} short={compact} hostRef={registerChip("stale")} />;
  const pageChip = showPage && chipPage && (
    <ObjectiveChip
      title={chipPage.title}
      glyph={pageGlyph(chipPage.kind, chipPage.mark_role)}
      icon={chipPage.icon}
      active={hasTerm(query, pageTerm)}
      onClick={() => onFilter(pageTerm)}
      hostRef={registerChip("page")}
    />
  );
  const tagChips = <TagChips keys={tags} registerChip={registerChip} onClick={(key) => onFilter(termOf("tag", key))} />;
  return (
    <div
      id={`session-card-${session.id}`}
      draggable={!saving}
      dragPreview={session.title}
      role="button"
      tabIndex={0}
      aria-label={`Open ${session.title}`}
      className={`contain-content group relative flex min-w-0 shrink-0 flex-col border bg-card hover:border-chipline focus-visible:border-copper ${
        compact ? "gap-1 rounded-md px-2 py-1" : "gap-1.5 rounded-lg px-2.5 py-2"
      } ${dragging ? "border-copper opacity-50" : selected ? "border-copper/60" : idle ? "border-dashed border-chipline" : "border-line"} ${terminal ? "opacity-60" : ""}`}
      onClick={(event) => {
        // The native card and a chip can both receive the same pointer click.
        for (const node of chips.current.values()) {
          const { left, right, top, bottom, width, height } = node.getBoundingClientRect();
          if (width > 0 && height > 0 && event.clientX >= left && event.clientX < right && event.clientY >= top && event.clientY < bottom) return;
        }
        onOpen(event.ctrlKey || event.metaKey, event.detail === 2);
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
        event.preventDefault();
        onOpen(event.ctrlKey || event.metaKey);
      }}
      onDragStart={(event) => {
        event.dataTransfer.setData(SESSION_DRAG, session.id);
        onDragStart();
      }}
      onDragEnd={onDragEnd}
    >
      {compact ? (
        <div className="flex min-w-0 flex-row items-center gap-1.5 text-[12px]">
          <span className={`min-w-0 flex-1 truncate ${idle ? "text-ink-muted" : ""}`} title={session.title}>{session.title}</span>
          <span className="flex shrink-0 flex-row items-center gap-1">
            {badges}
            {stale}
            <span className={`shrink-0 text-[10.5px] tabular-nums ${idle ? "text-wait" : "text-ink-faint"}`} title={session.last_touched}>{ageLabel}</span>
          </span>
        </div>
      ) : (
        <div className="flex min-w-0 flex-row items-start gap-1.5">
          <span className={`min-w-0 flex-1 break-words text-[12.5px] leading-snug ${idle ? "text-ink-muted" : "font-medium"}`}>{session.title}</span>
          <span className="flex shrink-0 flex-row items-center gap-1">{badges}</span>
        </div>
      )}
      {compact ? ((pageChip || tags.length > 0 || branch) && (
        <div className="flex min-w-0 flex-row items-center gap-1.5 overflow-hidden whitespace-nowrap">
          {pageChip}
          {tagChips}
          {branch && <span className="min-w-0 shrink-0 truncate text-[10.5px] text-ink-muted">{branch}</span>}
        </div>
      )) : (
        <>
          {pageChip}
          {tagChips}
          <div className="flex min-w-0 flex-row flex-wrap items-center gap-x-1.5 gap-y-1">
            {project && <ProjectChip project={project} query={query} onFilter={onFilter} hostRef={registerChip("project")} />}
            {branch && <span className="min-w-0 max-w-full truncate text-[10.5px] text-ink-muted" title={session.branch ?? undefined}>{branch}</span>}
            {stale}
            <span className={`ml-auto shrink-0 text-[10.5px] tabular-nums ${idle ? "text-wait" : "text-ink-faint"}`} title={session.last_touched}>{ageLabel}</span>
          </div>
          {session.next_step && !terminal && (
            <div className="flex min-w-0 flex-row items-start gap-1 text-[11px] leading-snug text-ink-soft">
              <span className="min-w-0 flex-1 break-words">→ {session.next_step}</span>
            </div>
          )}
        </>
      )}
      <Checkbox
        id={`session-select-${session.id}`}
        on={selected}
        label={`Select ${session.title}`}
        hostRef={registerChip("select")}
        onToggle={onToggleSelect}
        className={`absolute right-2 ${compact ? "top-1.5" : "top-2"} ${selected ? "" : "opacity-0 group-hover:opacity-100"}`}
      />
    </div>
  );
}

const shallowSame = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b || Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => Object.is(left[key], right[key]));
};

// Callbacks are stable proxies (see `useBind`), so a card renders again only when its data changes.
const SessionCard = memo(SessionCardView, (previous, next) =>
  (Object.keys(next) as (keyof CardProps)[]).every((key) => typeof next[key] === "function" || shallowSame(previous[key], next[key])));

type Handler = (...args: never[]) => void;

/** Stable function identities that call the latest closure registered under the same key. */
function useBind() {
  const latest = useRef(new Map<string, Handler>());
  const proxies = useRef(new Map<string, Handler>());
  return <F extends Handler>(key: string, fn: F): F => {
    latest.current.set(key, fn);
    let proxy = proxies.current.get(key);
    if (!proxy) {
      proxy = (...args) => (latest.current.get(key) as Handler | undefined)?.(...args);
      proxies.current.set(key, proxy);
    }
    return proxy as F;
  };
}

function StatusColumn({ id, status, sessions, grouped, compact, over, dropEnabled, selection, anchor, onAnchor, onOver, onLeave, onDrop, renderCard }: {
  id: string;
  status: StatusDef;
  sessions: Session[];
  grouped: boolean;
  compact: boolean;
  over: boolean;
  dropEnabled: boolean;
  selection: Selection;
  anchor: string | null;
  onAnchor: (id: string) => void;
  onOver: () => void;
  onLeave: () => void;
  onDrop: (sessionId: string) => void;
  renderCard: (session: Session, age: SessionAge, selected: boolean, onToggleSelect: (shift: boolean) => void) => ReactNode;
}) {
  const [windowDays, setWindowDays] = useState(DONE_WINDOW_DAYS);
  const scroller = useRef<HostRef>(null);
  const now = Date.now();
  const dated = sessions.map((session) => ({ session, age: sessionAge(session.last_touched, now) }));
  const pastWindow = status.terminal ? dated.filter(({ age }) => age.days > windowDays) : [];
  const shown = pastWindow.length ? dated.filter(({ age }) => !(age.days > windowDays)) : dated;
  useRefreshAt(shown.reduce((soonest, { age }) => {
    const olderAt = status.terminal ? age.touched + windowDays * DAY + 1 : Infinity;
    return Math.min(soonest, age.next, olderAt > now ? olderAt : Infinity);
  }, Infinity));
  const loadOlder = () => {
    const next = pastWindow.reduce((earliest, { age }) => Math.min(earliest, age.days), Infinity);
    if (Number.isFinite(next)) setWindowDays(Math.ceil(next / DONE_WINDOW_DAYS) * DONE_WINDOW_DAYS);
  };
  // shift-click ranges span this column only
  const toggle = (sessionId: string, shift: boolean) => {
    const range = shift ? shiftRange(shown.map(({ session }) => session.id), anchor, sessionId) : null;
    if (range) selection.selectMany(range, !selection.selected.has(sessionId));
    else selection.toggle(sessionId);
    onAnchor(sessionId);
  };
  return (
    <div
      id={id}
      className={`flex min-w-0 max-w-[380px] flex-1 flex-col gap-1.5 rounded-xl border p-2 ${
        over ? "border-copper bg-well" : "border-line bg-panel"
      } ${grouped ? "min-h-[100px]" : "contain-strict min-h-0"}`}
      aria-label={`${status.label} sessions`}
      onDragEnter={dropEnabled ? onOver : undefined}
      onDragLeave={dropEnabled ? onLeave : undefined}
      onDragOver={dropEnabled ? (event) => event.preventDefault() : undefined}
      onDrop={dropEnabled ? (event) => onDrop(event.dataTransfer.getData(SESSION_DRAG)) : undefined}
    >
      <div className="flex min-w-0 shrink-0 flex-row items-center gap-1.5 px-1 pt-0.5 pb-1">
        <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: status.color }} />
        <span className="min-w-0 truncate text-[12.5px] font-semibold text-ink">{status.label}</span>
        <span className="shrink-0 text-[11px] text-ink-muted">{sessions.length}</span>
      </div>
      <div
        ref={scroller}
        className={`flex min-h-0 flex-col ${compact ? "gap-1" : "gap-2"} ${grouped ? "" : "flex-1 overflow-y-auto"}`}
        onScroll={pastWindow.length > 0 && !grouped ? ({ scrollTop, clientHeight, scrollHeight }) => {
          if (scrollTop > 0 && scrollTop + clientHeight >= scrollHeight - 40) loadOlder();
        } : undefined}
      >
        {grouped
          ? shown.map(({ session, age }) => renderCard(session, age, selection.selected.has(session.id), (shift) => toggle(session.id, shift)))
          : <WindowedRows scroller={scroller} gap={compact ? "gap-1" : "gap-2"} rows={shown.map(({ session, age }) => ({
            key: session.id,
            height: compact ? 44 : 65,
            render: () => renderCard(session, age, selection.selected.has(session.id), (shift) => toggle(session.id, shift)),
          }))} />}
        {pastWindow.length > 0 && (
          <button className="self-start rounded px-1 py-1 text-xs text-ink-muted hover:bg-well focus-visible:bg-well" onClick={loadOlder}>
            {pastWindow.length} older…
          </button>
        )}
      </div>
    </div>
  );
}

function BoardView({ onOpenTerminals, sessions, projects, statuses, pages = EMPTY_PAGES, stories = EMPTY_STORIES, agents = EMPTY_AGENTS, cardsWithShells, initialView, list = false, onWorkspace, onOpenFull, onOpen, refresh }: {
  list?: boolean;
  onOpenTerminals?: (id: string) => void;
  onOpenFull?: (id: string) => void;
  onWorkspace?: (id: string) => void;
  initialView?: Pick<typeof BOARD_DEFAULTS, "query" | "group">;
  sessions: Session[];
  projects: Project[];
  statuses?: StatusDef[];
  pages?: BoardPage[];
  stories?: Story[];
  agents?: LiveCardAgent[];
  cardsWithShells?: ReadonlySet<string>;
  onOpen: (id: string) => void;
  refresh: () => void;
}) {
  const faces = useCardFaces();
  const [preferences, setPreferences] = useState(() => ({ ...loadBoardPreferences(), ...initialView }));
  const { query, sort, group, compact, hideEmpty } = preferences;
  const changePreferences = (patch: Partial<typeof BOARD_DEFAULTS>) => {
    const next = { ...preferences, ...patch };
    writeStored(BOARD_KEY, next);
    setPreferences(next);
  };
  const onQuery = (query: string) => changePreferences({ query });
  const onSort = (sort: Sort[]) => changePreferences({ sort });
  const [dragging, setDragging] = useState<{ id: string; laneId: string } | null>(null);
  const [hoveredColumn, setHoveredColumn] = useState<string | null>(null);
  const [saving, setSaving] = useState(() => new Set<string>());
  const pending = useRef(new Set<string>());
  const [moveMessage, setMoveMessage] = useState<string | null>(null);
  const [anchor, setAnchor] = useState<string | null>(null);
  const { selection, deleteSelected, clear, overlay } = useSelection(refresh);
  const resume = useConfirmation();
  const lastDragEnd = useRef(0);
  const bind = useBind();
  const board = useMemo(() => ({ sessions, projects, pages, stories, statuses: boardStatuses(sessions, statuses) }), [sessions, projects, pages, stories, statuses]);
  const byId = useMemo(() => pagesById(pages), [pages]);
  const presence = useMemo(() => {
    const result = new Map<string, LiveCardAgent>();
    for (const agent of agents) {
      if (result.get(agent.a.session_id)?.state !== "working") result.set(agent.a.session_id, agent);
    }
    return result;
  }, [agents]);
  const values = useMemo(() => queryValues(board, faces), [board, faces]);
  const filtered = useMemo(() => {
    try {
      return { sessions: sortSessions(filterSessions(sessions, board, query, faces), board, sort), error: null };
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      return { sessions: [], error: "The date filter is out of range." };
    }
  }, [sessions, query, board, sort, faces]);
  // tag lanes follow the agents list's sections
  const vocab = useTagVocab();
  const [keptSections] = useLocalStorage(TAG_SECTIONS_KEY, [] as string[], TAG_SECTIONS_CODEC);
  const tagLanes = useMemo(() => ({ order: sectionOrder(keptSections, vocab?.values() ?? []), tags: vocab ?? new Map() }), [vocab, keptSections]);
  const lanes = useMemo(() => lanesFor(board, filtered.sessions, group, tagLanes), [board, filtered.sessions, group, tagLanes]);
  const shownStatuses = useMemo(() => {
    if (!hideEmpty) return board.statuses;
    const present = new Set(filtered.sessions.map((session) => session.status));
    return board.statuses.filter(({ key }) => present.has(key));
  }, [board.statuses, filtered.sessions, hideEmpty]);
  const move = async (id: string, status: StatusDef, laneId: string) => {
    if (!dragging || dragging.id !== id || dragging.laneId !== laneId || pending.current.has(id)) return;
    const saved = sessions.find((session) => session.id === id);
    if (!saved || saved.status === status.key) return;
    pending.current.add(id);
    setSaving(new Set(pending.current));
    setMoveMessage(null);
    try {
      const response = await setStatus(id, status.key);
      const result = (await response.json().catch(() => null)) as { ok?: boolean; error?: string; note?: string } | null;
      if (!response.ok || result?.ok !== true) throw new Error(result?.error ?? `HTTP ${response.status}`);
      if (result.note) setMoveMessage(result.note);
    } catch (error) {
      setMoveMessage(`Could not move ${saved.title}. ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      pending.current.delete(id);
      setSaving(new Set(pending.current));
      refresh();
    }
  };

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-canvas">
      {overlay}
      {resume.overlay}
      <SessionBar
        query={query}
        onQuery={onQuery}
        queryError={filtered.error}
        values={values}
        sort={sort}
        onSort={onSort}
        group={group}
        onGroup={(group) => changePreferences({ group })}
        compact={compact}
        onCompact={() => changePreferences({ compact: !compact })}
        hideEmpty={hideEmpty}
        onHideEmpty={() => changePreferences({ hideEmpty: !hideEmpty })}
        list={list}
        statuses={board.statuses}
        onStatusesChanged={refresh}
        onResumeAll={async () => {
          const cards = filtered.sessions;
          if (!cards.length || !(await resume.confirm(`Resume ${cards.length} sessions, each in a Trame terminal?`, "Resume"))) return;
          const failed = await resumeInTerminals(cards);
          const first = cards.find((card) => !failed.some((entry) => entry.id === card.id));
          if (first) onOpenTerminals?.(first.id);
          if (failed.length) await resume.confirm(`Not resumable on this machine: ${failed.map((card) => card.title).join(", ")}`, "OK");
        }}
        onView={({ q, group }) => changePreferences({ query: q, group })}
        count={(viewQuery) => {
          try { return filterSessions(sessions, board, viewQuery, faces).length; }
          catch (error) { if (error instanceof RangeError) return 0; throw error; }
        }}
      />
      {moveMessage && (
        <div className="flex shrink-0 flex-row items-center gap-2 border-b border-line bg-well px-4 py-1.5 text-xs text-ink-soft">
          <span className="min-w-0 flex-1">{moveMessage}</span>
          <button onClick={() => setMoveMessage(null)} className="rounded px-1 py-0.5 hover:bg-panel" aria-label="Dismiss message">×</button>
        </div>
      )}
      {list ? <List board={{...board, sessions:filtered.sessions}} sort={sort} selection={selection} query={query} onSort={onSort} onOpen={onOpen} onOpenFull={onOpenFull} cardsWithShells={cardsWithShells}
        onFilter={(term) => onQuery(toggleTerm(query, term))} onWorkspace={onWorkspace} refresh={refresh}/> : (
      <div className={`flex min-h-0 min-w-0 flex-1 flex-col gap-4 px-5 pt-4 pb-5 ${group === "none" ? "overflow-x-auto" : "overflow-auto"}`}>
        {lanes.map((lane) => (
          <div key={lane.id} className={`flex min-w-0 flex-col gap-2 ${group === "none" ? "min-h-0 flex-1" : "shrink-0"}`}>
            {lane.title && (
              <div className="flex shrink-0 flex-row items-center gap-2 px-1 text-xs text-ink-soft">
                <PageIcon glyph={lane.glyph} size={10} color={lane.color ?? undefined} />
                <span className="text-[12.5px] font-semibold text-ink">{lane.title}</span>
                <span className="text-[11px] text-ink-muted">{lane.sessions.length}</span>
              </div>
            )}
            <div
              className={`flex min-h-0 flex-row gap-3.5 ${group === "none" ? "flex-1" : ""}`}
              style={{ minWidth: shownStatuses.length ? shownStatuses.length * MIN_COLUMN_WIDTH + (shownStatuses.length - 1) * 14 : 0 }}
            >
              {shownStatuses.map((status) => {
                const column = `${lane.id}:${status.key}`;
                return (
                  <StatusColumn
                    key={status.key}
                    id={group === "none" ? `status-column-${status.key}` : `status-column-${status.key}-${lane.id}`}
                    status={status}
                    sessions={lane.sessions.filter((session) => session.status === status.key)}
                    grouped={group !== "none"}
                    compact={compact}
                    over={hoveredColumn === column}
                    dropEnabled={dragging?.laneId === lane.id && (statuses === undefined || statuses.some(({ key }) => key === status.key))}
                    selection={selection}
                    anchor={anchor}
                    onAnchor={setAnchor}
                    onOver={() => setHoveredColumn(column)}
                    onLeave={() => setHoveredColumn((current) => current === column ? null : current)}
                    onDrop={(id) => { void move(id, status, lane.id); }}
                    renderCard={(session, age, selected, onToggleSelect) => {
                      const story = storyOf(session, byId);
                      const project = projects.find((entry) => entry.id === projectOf(session, byId));
                      return (
                        <SessionCard
                          key={session.id}
                          session={session}
                          age={age}
                          terminal={status.terminal}
                          group={group}
                          compact={compact}
                          project={project}
                          chipPage={story ?? sessionAnchor(session, byId)}
                          tags={sessionTagKeys(session, byId)}
                          agent={presence.get(session.id)}
                          hasShell={cardsWithShells?.has(session.id)}
                          dragging={dragging?.id === session.id}
                          saving={saving.has(session.id)}
                          query={query}
                          selected={selected}
                          onToggleSelect={bind(`${session.id}:toggle`, onToggleSelect)}
                          onOpen={bind(`${session.id}:open`, (workspace?: boolean, full?: boolean) => {
                            if (!dragging && Date.now() - lastDragEnd.current > 250) {
                              if (workspace && onWorkspace) onWorkspace(session.id);
                              else if (full && onOpenFull) onOpenFull(session.id);
                              else onOpen(session.id);
                            }
                          })}
                          onFilter={bind(`${session.id}:filter`, (term: string) => onQuery(toggleTerm(query, term)))}
                          onDragStart={bind(`${session.id}:dragstart`, () => setDragging({ id: session.id, laneId: lane.id }))}
                          onDragEnd={bind(`${session.id}:dragend`, () => {
                            lastDragEnd.current = Date.now();
                            setDragging(null);
                            setHoveredColumn(null);
                          })}
                        />
                      );
                    }}
                  />
                );
              })}
            </div>
          </div>
        ))}
      </div>)}
      {selection.selected.size > 0 && <SelectionBar count={selection.selected.size} onDelete={() => void deleteSelected()} onClear={clear} />}
    </div>
  );
}

// The drawer's open card is App state the board does not read; stable props skip its render.
export const Board = memo(BoardView);
