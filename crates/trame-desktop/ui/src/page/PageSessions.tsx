import { CardBadges } from "../plugins/slots";
// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/page/{PageSessions.tsx,project-page.tsx,repo-title.ts} (licenses/trame-MIT.txt).
import { useEffect, useState } from "react";
import { GitPullRequest } from "lucide-react";
import type { BoardData, PageChild, PageDetail, Session, StatusDef } from "../api";
import { getPrInfo } from "../md/chips";
import { boardStatuses } from "../sessions/board-model";
import { StaleChip, TagChips } from "../sessions/session-chips";
import { inSubtree, pagesById } from "../tree";

export type PageSessionsProps = {
  page: PageDetail;
  board?: BoardData | null;
  onOpenSession: (id: string) => void;
  onOpenPage: (id: string) => void;
};

export function pageSessions(page: PageDetail, board?: BoardData | null) {
  const byId = pagesById([...(board?.pages ?? []), page, ...page.children]);
  const sessions = board
    ? board.sessions.filter((session) => session.specs_page_id === page.id || inSubtree(session, page.id, byId))
    : page.sessions;
  const todoIds = new Set(page.content.flatMap((block) => block.type === "todo" && block.id ? [block.id] : []));
  const linked = new Set(page.links.flatMap((link) => link.block_id && todoIds.has(link.block_id) ? [link.session_id] : []));
  const displayed = page.kind === "story" ? sessions : sessions.filter(({ id }) => !linked.has(id));
  const statuses = new Map(boardStatuses(sessions, board?.statuses).map((status) => [status.key, status]));
  return { sessions, displayed, statuses, byId };
}

export function CountProgress({ done, total }: { done: number; total: number }) {
  if (!total) return null;
  const percent = Math.min(100, Math.max(0, done / total * 100));
  return (
    <div className="flex shrink-0 flex-row items-center gap-1.5 text-[10px] text-ink-muted">
      <div className="h-1 w-10 overflow-hidden rounded-full bg-chipline">
        <div className="h-full rounded-full bg-active" style={{ width: `${percent}%` }} />
      </div>
      <span>{done}/{total}</span>
    </div>
  );
}

// a card as one line, as upstream's project-page SessionRow
export function SessionRow({ session, status, onOpen }: {
  session: Session; status?: StatusDef; spec?: PageChild; onOpen: () => void;
}) {
  const repoMatch = /^([\w.-]+) — (.+)$/.exec(session.title);
  const repo = repoMatch && !/^[A-Z]+-\d+$/.test(repoMatch[1]) ? repoMatch[1] : null;
  const title = repo ? repoMatch?.[2] : session.title;
  const done = status?.terminal ?? false;
  return (
    <button id={`page-session-${session.id}`} className="flex min-w-0 shrink-0 flex-row items-center gap-2 rounded px-1 py-1 text-left hover:bg-hover"
      onClick={onOpen}>
      <span className="h-[7px] w-[7px] shrink-0 rounded-full" style={{ backgroundColor: status?.color ?? "#8a91a0" }} />
      {repo && <span className="shrink-0 rounded bg-card px-1 font-mono text-[10px] text-ink-muted">{repo}</span>}
      <span className={`text-xs font-medium ${done ? "text-ink-muted" : ""}`}>{title || "Untitled session"}</span>
      {session.branch && <span className="shrink-0 text-[10.5px] text-ink-muted">{session.branch}</span>}
      <TagChips keys={session.tags} />
      <span className="min-w-0 flex-1" />
      <CardBadges sessionId={session.id} />
      {!done && <StaleChip sessionId={session.id} prUrl={session.pr_url} />}
      <span className="shrink-0 text-[10px] text-ink-muted/70">{status?.label ?? session.status}</span>
    </button>
  );
}

type FinishedState = "merged" | "closed";
const EMPTY_FINISHED = new Map<string, FinishedState>();

export function useFinishedPrs(sessions: Session[]) {
  const key = JSON.stringify(sessions.flatMap(({ id, pr_url }) => pr_url?.startsWith("https://") ? [[id, pr_url]] : []));
  const [snapshot, setSnapshot] = useState<{ key: string; finished: Map<string, FinishedState> }>();
  useEffect(() => {
    const urls = JSON.parse(key) as [string, string][];
    if (!urls.length) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      const checks = await Promise.all(urls.map(async ([id, url]) => {
        const info = await getPrInfo(url).catch(() => undefined);
        return [id, info?.state] as const;
      }));
      if (!active) return;
      const finished = new Map<string, FinishedState>();
      for (const [id, state] of checks) if (state === "merged" || state === "closed") finished.set(id, state);
      setSnapshot({ key, finished });
      if (checks.some(([id]) => !finished.has(id))) timer = setTimeout(refresh, 60_000);
    };
    void refresh();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [key]);
  return snapshot?.key === key ? snapshot.finished : EMPTY_FINISHED;
}

export function FinishedCards({ sessions, finished, onOpenSession }: {
  sessions: Session[]; finished: Map<string, FinishedState>; onOpenSession: (id: string) => void;
}) {
  if (!sessions.length) return null;
  return (
    <div id="page-finished-sessions" className="flex min-w-0 shrink-0 flex-col gap-1 rounded-md border border-paused/30 bg-paused/10 p-2">
      <span className="px-1 text-[11px] font-medium text-ink-muted">Recently finished</span>
      {sessions.map(({ id, title }) => (
        <button id={`page-session-${id}`} key={id} onClick={() => onOpenSession(id)}
          className="flex min-w-0 flex-row items-center gap-2 rounded px-1 py-1 text-left hover:bg-active-row">
          <GitPullRequest size={12} className="shrink-0 text-ink-muted" />
          <span className="min-w-0 flex-1 truncate text-xs text-ink-soft">{title}</span>
          <span className="shrink-0 text-[10px] text-ink-muted">{`PR ${finished.get(id)}`}</span>
        </button>
      ))}
    </div>
  );
}

export function PageSessions({ page, board, onOpenSession }: PageSessionsProps) {
  const [showDone, setShowDone] = useState(false);
  const { displayed, statuses } = pageSessions(page, board);
  const story = page.kind === "story";
  const current = displayed.filter((session) => !statuses.get(session.status)?.terminal);
  const finishedPrs = useFinishedPrs(story ? [] : current);
  if (!displayed.length) return null;
  const finished = displayed.filter((session) => statuses.get(session.status)?.terminal);
  const open = current.filter(({ id }) => !finishedPrs.has(id));
  const recentlyFinished = current.filter(({ id }) => finishedPrs.has(id));
  const visible = showDone ? [...(story ? open : []), ...finished] : open;
  const childById = new Map(page.children.map((child) => [child.id, child]));
  return (
    <div id="page-sessions" className="flex min-w-0 shrink-0 flex-col gap-1 border-b border-line-soft pb-2">
      <div className="flex flex-row items-center gap-2 px-2">
        <span className="text-[11px] font-semibold text-ink-muted">{story ? "Cards" : "Sessions"}</span>
        {story ? <span className="text-[10px] text-ink-muted">{current.length} open</span> : (
          <button aria-pressed={!showDone} onClick={() => setShowDone(false)}
            className={`rounded px-1.5 py-0.5 text-[11px] hover:bg-active-row ${showDone ? "text-ink-muted" : "bg-panel text-ink"}`}>
            Active {current.length}
          </button>
        )}
        {!story || finished.length > 0 ? (
          <button id="page-sessions-done" aria-pressed={showDone} onClick={() => setShowDone(story ? !showDone : true)}
            className={`rounded px-1.5 py-0.5 text-[11px] hover:bg-active-row ${showDone ? "bg-panel text-ink" : "text-ink-muted"}`}>
            {story ? `${showDone ? "Hide" : "Show"} ${finished.length} done` : `Done ${finished.length}`}
          </button>
        ) : null}
      </div>
      {!showDone && <FinishedCards sessions={recentlyFinished} finished={finishedPrs} onOpenSession={onOpenSession} />}
      {visible.map((session) => <SessionRow key={session.id} session={session} status={statuses.get(session.status)}
        spec={session.specs_page_id ? childById.get(session.specs_page_id) : undefined} onOpen={() => onOpenSession(session.id)} />)}
      {!visible.length && (showDone || !recentlyFinished.length) && (
        <span className="px-2 text-[11px] text-ink-muted">No {showDone ? "completed" : "active"} sessions</span>
      )}
    </div>
  );
}
