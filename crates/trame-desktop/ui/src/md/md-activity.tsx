// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/md/md-activity.tsx (licenses/trame-MIT.txt).
import { useEffect, useRef, useState } from "react";
import { Activity, X } from "lucide-react";
import { agentName, elapsed } from "../agents/presence";
import { getEvents, getPageEvents, type PageEvent, type SessionEvent } from "../api";
import { createPortal, type HostRef } from "../reconciler";
import { Markdown } from "./md";
import type { LinkHandler } from "./md-inline";

type FeedEvent = SessionEvent & Partial<Pick<PageEvent, "session_title" | "session_status">>;
type Subject = { pageId: string; sessions: number } | { sessionId: string; title: string; color?: string; onOpenSession?: () => void };

const chip = "flex min-w-0 shrink-0 flex-row items-center gap-1.5 rounded-md border border-chipline bg-panel px-1.5 py-0.5 text-[11px] text-ink-muted hover:border-copper/60 hover:text-copper";
const statusColor: Record<string, string> = { active: "bg-active", done: "bg-live", paused: "bg-paused", blocked: "bg-blocked" };

function FeedList({ events, onLink }: { events: FeedEvent[]; onLink?: LinkHandler }) {
  return (
    <div className="ml-1 flex flex-col gap-3 border-l border-line pl-3">
      {events.map(event => {
        const when = Date.parse(event.at);
        const author = event.agent_name || (event.agent ? agentName(event.agent) : null);
        const meta = [event.kind, author, Number.isFinite(when) ? `${elapsed(when, Date.now())} ago` : null].filter(Boolean).join(" · ");
        return (
          <div key={event.id} className="relative flex min-w-0 flex-col gap-1">
            <span className="absolute -left-4 top-1 h-1.5 w-1.5 rounded-full bg-chipline" />
            {event.session_title && (
              <div className="flex min-w-0 flex-row items-center gap-1.5 text-[11px] font-medium text-ink-soft">
                <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusColor[event.session_status ?? ""] ?? "bg-chipline"}`} />
                <span className="min-w-0 truncate">{event.session_title}</span>
              </div>
            )}
            {event.summary && <Markdown text={event.summary} className="text-[13px]" onLink={onLink} />}
            <span className="text-[11px] text-ink-muted">{meta}</span>
          </div>
        );
      })}
    </div>
  );
}

function Feed({ subject, onClose, onLink }: { subject: Subject; onClose: () => void; onLink?: LinkHandler }) {
  const [events, setEvents] = useState<FeedEvent[] | "failed" | null>(null);
  const pageId = "pageId" in subject ? subject.pageId : null;
  const sessionId = "sessionId" in subject ? subject.sessionId : null;
  useEffect(() => {
    let active = true;
    const request = pageId !== null ? getPageEvents(pageId) : getEvents(sessionId!);
    void request.then(result => {
      if (active) setEvents(Array.isArray(result) ? result : "failed");
    }).catch(() => { if (active) setEvents("failed"); });
    return () => { active = false; };
  }, [pageId, sessionId]);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [onClose]);

  const session = "sessionId" in subject ? subject : null;
  const openSession = session?.onOpenSession;
  const limit = session ? 3 : undefined;
  const shown = Array.isArray(events) ? events.slice(0, limit) : [];
  const hidden = Array.isArray(events) ? events.length - shown.length : 0;
  const goToSession = () => {
    onClose();
    openSession?.();
  };
  return createPortal(
    <>
      <div className="absolute inset-0 bg-black/25" onMouseDown={onClose} />
      <div className="pointer-events-none absolute inset-0 flex items-center justify-center px-8 py-8">
        <div className="pointer-events-auto flex max-h-full w-[680px] max-w-full flex-col gap-3 rounded-xl border border-line bg-panel-modal p-4 shadow-lg" role="dialog" aria-label="Activity">
          <div className="flex min-w-0 shrink-0 flex-row items-center gap-3">
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-ink">{session?.title ?? "Page activity"}</span>
            {openSession && <button type="button" className="shrink-0 text-xs text-copper" onClick={goToSession}>Open card →</button>}
            <button type="button" autoFocus aria-label="Close activity" className="shrink-0 rounded p-1 text-ink-muted hover:bg-panel" onClick={onClose}>
              <X size={15} />
            </button>
          </div>
          <div className="flex min-h-0 flex-col gap-3 overflow-y-auto pr-2">
            {shown.length > 0
              ? <FeedList events={shown} onLink={onLink} />
              : <span className="text-xs text-ink-muted">{events === null ? "Loading…" : events === "failed" ? "Worklog unavailable" : "No entries yet"}</span>}
            {hidden > 0 && openSession && (
              <button type="button" className="self-start text-xs text-copper" onClick={goToSession}>{hidden} more in the card →</button>
            )}
          </div>
        </div>
      </div>
    </>,
  );
}

function ActivityChip({ subject, onLink }: { subject: Subject; onLink?: LinkHandler }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HostRef>(null);
  const session = "sessionId" in subject ? subject : null;
  return (
    <>
      <button ref={trigger} type="button" aria-expanded={open} className={`${chip} max-w-[240px]`} onClick={() => setOpen(true)}>
        {session?.color
          ? <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: session.color }} />
          : <Activity size={12} className="shrink-0" />}
        <span className="min-w-0 truncate">{session?.title ?? "Activity"}</span>
        {"sessions" in subject && <span className="shrink-0">{subject.sessions}</span>}
      </button>
      {open && (
        <Feed
          key={"pageId" in subject ? subject.pageId : subject.sessionId}
          subject={subject}
          onLink={onLink}
          onClose={() => {
            setOpen(false);
            trigger.current?.focus();
          }}
        />
      )}
    </>
  );
}

type PageActivityProps = Extract<Subject, { pageId: string }> & { onLink?: LinkHandler };
type LinkChipProps = Extract<Subject, { sessionId: string }> & { onLink?: LinkHandler };

export function PageActivityChip({ onLink, ...subject }: PageActivityProps) {
  return <ActivityChip subject={subject} onLink={onLink} />;
}

export function LinkChip({ onLink, ...subject }: LinkChipProps) {
  return <ActivityChip subject={subject} onLink={onLink} />;
}
