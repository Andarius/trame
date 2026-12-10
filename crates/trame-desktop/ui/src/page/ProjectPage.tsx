// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/page/project-page.tsx (licenses/trame-MIT.txt).
import { useState, type ReactNode } from "react";
import { Bookmark, ChevronDown, ChevronRight, FileText, Ticket } from "lucide-react";
import type { PageChild, Session, StatusDef } from "../api";
import { useCardFaces } from "../plugins/card-faces";
import { filterSessions, queryValues } from "../query";
import { DAY, sessionAge, sortSessions } from "../sessions/board-model";
import { QueryBox } from "../sessions/SessionBar";
import { SECTION_LABEL } from "../term/controls";
import { storyOf } from "../tree";
import { CountProgress, FinishedCards, pageSessions, SessionRow, useFinishedPrs, type PageSessionsProps } from "./PageSessions";

const FOLD = 3;

function ChildIcon({ child }: { child: PageChild }) {
  const icon = child.icon || child.plugin_icon;
  const size = 14;
  if (icon && /^(?:data:image\/|https?:\/\/)/.test(icon)) {
    return <img src={icon} className="h-[14px] w-[14px] shrink-0 rounded-sm object-contain" />;
  }
  if (icon === "ticket" || (!icon && child.mark_role === "ticket")) return <Ticket size={size} className="shrink-0 text-copper" />;
  if (icon === "◇" || (!icon && (child.kind === "story" || child.mark_role === "linked-story"))) {
    return <Bookmark size={size} className="shrink-0 text-active" />;
  }
  if (icon && icon !== "□") return <span className="w-[14px] shrink-0 text-xs">{icon}</span>;
  return <FileText size={size} className="shrink-0 text-ink-muted" />;
}

function ChildRow({ child, onOpen, hideTag }: { child: PageChild; onOpen: (id: string) => void; hideTag?: string }) {
  const age = sessionAge(child.updated_at, Date.now()).label;
  return (
    <button id={`page-child-${child.id}`} className="flex min-w-0 shrink-0 flex-row items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-active-row"
      onClick={() => onOpen(child.id)}>
      <ChildIcon child={child} />
      <span className="min-w-0 flex-1 truncate text-xs text-ink-soft">{child.title || "Untitled"}</span>
      {child.tags.filter((tag) => tag !== hideTag).map((tag) => <span key={tag} className="min-w-0 truncate text-[10px] text-ink-muted">#{tag}</span>)}
      {child.todos ? <CountProgress done={child.todos_done ?? 0} total={child.todos} /> : null}
      {age && <span className="w-[26px] shrink-0 text-right text-[10px] text-ink-muted">{age}</span>}
    </button>
  );
}

function ChildGroup({ label, children, count, folded = false, tag }: {
  label: string; children: ReactNode; count: number; folded?: boolean; tag?: string;
}) {
  const [open, setOpen] = useState(!folded);
  if (!count) return null;
  return (
    <div className="flex min-w-0 shrink-0 flex-col gap-0.5">
      {folded ? (
        <button aria-expanded={open} onClick={() => setOpen(!open)}
          className="flex flex-row items-center gap-1 self-start rounded px-2 py-1 text-[11px] font-medium text-ink-muted hover:bg-active-row">
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <span>{label} ({count})</span>
        </button>
      ) : <span className="px-2 py-1 text-[11px] font-medium text-ink-muted">{label}{tag && ` · #${tag}`}</span>}
      {open && children}
    </div>
  );
}

function sharedTag(children: PageChild[]) {
  if (children.length < 3) return undefined;
  const counts = new Map<string, number>();
  for (const child of children) for (const tag of child.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]).find(([, count]) => count > children.length / 2)?.[0];
}

export function PageChildren({ page, board, onOpenPage, shownStories }: Omit<PageSessionsProps, "onOpenSession"> & {
  shownStories?: Set<string>;
}) {
  const specs = new Set(page.kind === "story" ? pageSessions(page, board).sessions.map((session) => session.specs_page_id) : []);
  const children = page.children.filter((child) => !specs.has(child.id) && !shownStories?.has(child.id));
  if (!children.length) return null;
  const render = (child: PageChild, hideTag?: string) => <ChildRow key={child.id} child={child} hideTag={hideTag} onOpen={onOpenPage} />;
  const live = children.filter((child) => child.status !== "archived");
  const archived = children.filter((child) => child.status === "archived");
  const docs = live.filter((child) => child.kind !== "story");
  const stories = live.filter((child) => child.kind === "story");
  const byRecent = (a: PageChild, b: PageChild) => b.updated_at.localeCompare(a.updated_at);
  const now = Date.now();
  const daysSince = (iso: string) => (now - Date.parse(iso)) / DAY;
  const today = stories.filter((child) => daysSince(child.updated_at) < 1).sort(byRecent);
  const week = stories.filter((child) => {
    const age = daysSince(child.updated_at);
    return age >= 1 && age < 7;
  }).sort(byRecent);
  const older = stories.filter((child) => !(daysSince(child.updated_at) < 7)).sort(byRecent);
  const currentDocs = docs.filter((child) => daysSince(child.updated_at) < 7).sort(byRecent);
  const olderDocs = docs.filter((child) => !(daysSince(child.updated_at) < 7)).sort(byRecent);
  const storyTag = sharedTag(stories);
  const docTag = sharedTag(docs);
  return (
    <div id="page-children" className="flex min-w-0 shrink-0 flex-col gap-1">
      {page.kind === "project" ? (
        <>
          <ChildGroup label="Today" count={today.length} tag={storyTag}>{today.map((child) => render(child, storyTag))}</ChildGroup>
          <ChildGroup label="This week" count={week.length} tag={storyTag}>{week.map((child) => render(child, storyTag))}</ChildGroup>
          <ChildGroup label="Older stories" count={older.length} folded>{older.map((child) => render(child))}</ChildGroup>
          <ChildGroup label="Documents" count={currentDocs.length} tag={docTag}>{currentDocs.map((child) => render(child, docTag))}</ChildGroup>
          <ChildGroup label="Older docs" count={olderDocs.length} folded>{olderDocs.map((child) => render(child))}</ChildGroup>
        </>
      ) : <ChildGroup label={page.kind === "story" ? "Documents" : "Subpages"} count={live.length}>{live.map((child) => render(child))}</ChildGroup>}
      <ChildGroup label="Archived" count={archived.length} folded>{archived.map((child) => render(child))}</ChildGroup>
    </div>
  );
}

function ProjectStory({ story, sessions, total, done, statuses, onOpenPage, onOpenSession }: {
  story: PageChild; sessions: Session[]; total: number; done: number; statuses: Map<string, StatusDef>;
  onOpenPage: PageSessionsProps["onOpenPage"]; onOpenSession: PageSessionsProps["onOpenSession"];
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="flex min-w-0 flex-col">
      <button id={`page-child-${story.id}`} className="flex min-w-0 flex-row items-center gap-2 rounded-md px-2 py-1 text-left hover:bg-active-row"
        onClick={() => onOpenPage(story.id)}>
        <ChildIcon child={story} />
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-ink">{story.title || "Untitled story"}</span>
        {story.tags.map((tag) => <span key={tag} className="min-w-0 truncate text-[10px] text-ink-muted">#{tag}</span>)}
        <CountProgress done={done} total={total} />
      </button>
      <div className="ml-4 flex min-w-0 flex-col border-l border-line-soft pl-1">
        {(expanded ? sessions : sessions.slice(0, FOLD)).map((session) => (
          <SessionRow key={session.id} session={session} status={statuses.get(session.status)} onOpen={() => onOpenSession(session.id)} />
        ))}
        {sessions.length > FOLD && (
          <button id={`project-story-more-${story.id}`} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
            className="self-start rounded px-2 py-1 text-[11px] text-ink-muted hover:bg-active-row hover:text-ink">
            {expanded ? "Show fewer" : `${sessions.length - FOLD} more`}
          </button>
        )}
      </div>
    </div>
  );
}

export function ProjectPage(props: PageSessionsProps) {
  const faces = useCardFaces();
  const { page, board, onOpenPage, onOpenSession } = props;
  const [query, setQuery] = useState("");
  const [priority, setPriority] = useState(false);
  const { byId, displayed, statuses } = pageSessions(page, board);
  const current = displayed.filter((session) => !statuses.get(session.status)?.terminal);
  const done = displayed.filter((session) => statuses.get(session.status)?.terminal);
  const finished = useFinishedPrs(current);
  const recentlyFinished = current.filter(({ id }) => finished.has(id));
  const storyById = new Map(page.children.filter(({ kind }) => kind === "story").map((story) => [story.id, story]));
  const queryBoard = {
    projects: board?.projects ?? [], stories: board?.stories ?? [], pages: [...byId.values()], sessions: displayed,
    statuses: [...statuses.values()],
  };
  let open: Session[] = [];
  let queryError = "";
  try {
    open = filterSessions(current.filter(({ id }) => !finished.has(id)), queryBoard, query, faces);
  } catch (e) {
    if (!(e instanceof RangeError)) throw e;
    queryError = "The date filter is out of range.";
  }
  const ordered = sortSessions(open, queryBoard, priority ? [{ key: "priority", dir: 1 }, { key: "touched", dir: -1 }] : [{ key: "touched", dir: -1 }]);
  const groups = new Map<string, Session[]>();
  const totals = new Map<string, { count: number; done: number }>();
  const storyBySession = new Map<string, string>();
  for (const session of displayed) {
    const story = storyOf(session, byId);
    if (!story || !storyById.has(story.id)) continue;
    storyBySession.set(session.id, story.id);
    const total = totals.get(story.id) ?? { count: 0, done: 0 };
    totals.set(story.id, { count: total.count + 1, done: total.done + Number(Boolean(statuses.get(session.status)?.terminal)) });
  }
  const loose: Session[] = [];
  for (const session of ordered) {
    const storyId = storyBySession.get(session.id);
    if (!storyId) {
      loose.push(session);
      continue;
    }
    const existing = groups.get(storyId);
    if (existing) existing.push(session);
    else groups.set(storyId, [session]);
  }
  const row = (session: Session) => <SessionRow key={session.id} session={session} status={statuses.get(session.status)} onOpen={() => onOpenSession(session.id)} />;
  return (
    <div id="project-page" className="flex min-w-0 shrink-0 flex-col gap-3">
      <FinishedCards sessions={recentlyFinished} finished={finished} onOpenSession={onOpenSession} />
      {current.length > recentlyFinished.length && (
        <div id="page-sessions" className="flex min-w-0 flex-col gap-1">
          <div className="flex min-w-0 flex-row flex-wrap items-center gap-2">
            <span className={`flex shrink-0 flex-row items-center gap-1 px-1.5 ${SECTION_LABEL}`}>
              IN PROGRESS <span className="font-normal text-ink-faint">· {groups.size}</span>
              <button id="project-story-order" aria-pressed={priority} title="order stories by last activity or by priority tag (p1, p2…)"
                onClick={() => setPriority(!priority)} className="ml-1 font-normal tracking-normal text-ink-faint hover:text-ink-soft">
                {priority ? "by priority" : "by activity"}
              </button>
            </span>
            <QueryBox query={query} onQuery={setQuery} values={queryValues(queryBoard, faces)} />
          </div>
          {[...groups].map(([id, sessions]) => {
            const story = storyById.get(id);
            const total = totals.get(id);
            return story && total && <ProjectStory key={id} story={story} sessions={sessions} done={total.done}
              total={total.count} statuses={statuses} onOpenPage={onOpenPage} onOpenSession={onOpenSession} />;
          })}
          {loose.length > 0 && <ChildGroup label="No user story" count={loose.length}>{loose.map(row)}</ChildGroup>}
          {query && !ordered.length && <span className="px-2 text-[11px] text-ink-muted">{queryError || "No matching sessions"}</span>}
        </div>
      )}
      <ChildGroup label="Completed sessions" count={done.length} folded>{done.map(row)}</ChildGroup>
      <PageChildren page={page} board={board} onOpenPage={onOpenPage} shownStories={new Set(groups.keys())} />
    </div>
  );
}
