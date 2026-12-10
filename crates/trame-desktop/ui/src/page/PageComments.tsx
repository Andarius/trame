// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/page/{PageComments,comments}.tsx (licenses/trame-MIT.txt).
import { MessageSquare, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { elapsed } from "../agents/presence";
import type { PageComment } from "../api";
import { clientColor } from "../components/client-color";
import { tableRowAnchor } from "../md/md-blocks";
import { Markdown } from "../md/md";
import type { HostRef } from "../reconciler";
import { commentAnchor, type CommentView } from "./comments-state";

const AGENT_AUTHOR_ID = "00000000-0000-4000-8000-0000000000aa";
const control = "rounded px-2 py-1 text-[11px] text-ink-muted hover:bg-active-row hover:text-ink";
const statusLabels = { seen: "saw this", answering: "is answering…", failed: "couldn’t answer" };

type LinkProps = { onLink?: (href: string) => void };
type ViewProps = { cv: CommentView } & LinkProps;

export function CommentsToolbar({ cv }: { cv: CommentView }) {
  const { openCount, resolvedCount, panelOpen, setPanelOpen, showResolved, toggleResolved, allOpen, toggleAll, threads } = cv;
  if (!openCount && !resolvedCount) return null;
  return (
    <div className="flex shrink-0 flex-row flex-wrap items-center gap-1">
      <button id="page-comments-toggle" aria-expanded={panelOpen} className={`flex flex-row items-center gap-1.5 ${control}`}
        onClick={() => setPanelOpen(!panelOpen)}>
        <MessageSquare size={13} />
        <span>{panelOpen ? "Hide comments" : `Comments (${openCount})`}</span>
      </button>
      {!panelOpen && threads.length > 0 && (
        <button id="page-comments-inline" className={control} onClick={toggleAll}>
          {allOpen ? "Collapse threads" : "Expand threads"}
        </button>
      )}
      {resolvedCount > 0 && (
        <button id="page-comments-resolved" aria-pressed={showResolved} className={control}
          onClick={toggleResolved}>
          {showResolved ? "Hide" : "Show"} {resolvedCount} resolved
        </button>
      )}
    </div>
  );
}

function noteQuote(comment: PageComment, text?: string) {
  const { anchor } = comment;
  if (!anchor) return null;
  if (text === undefined) return `“${anchor}”`;
  if (anchor === commentAnchor(text)) return null;
  if (!anchor.includes("|") && (/^\s*\|/.test(text) || text.split(/\r\n?|\n/).some((line) => {
    const content = line.replace(/^(?:\s*>\s*)+/, "");
    return content.includes("|") && tableRowAnchor(content) === anchor;
  }))) return `On row · “${anchor}”`;
  return text.includes(anchor) ? `“${anchor}”` : null;
}

function caption(text: string) {
  const line = text.trim().replace(/\s+/g, " ");
  return line.length > 120 ? `${line.slice(0, 117)}…` : line;
}

type Resolve = CommentView["setResolved"];

function CommentNote({ comment, quote, latestAnswer, onLink, onResolve }: {
  comment: PageComment; quote: string | null; latestAnswer: string; onResolve?: Resolve;
} & LinkProps) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const author = comment.author || "Unknown author";
  const at = Date.parse(comment.updated_at);
  const status = comment.agent_status;
  const badge = !comment.resolved && comment.author_id !== AGENT_AUTHOR_ID && latestAnswer <= comment.updated_at
    && status && status !== "answered" && statusLabels[status];
  return (
    <div className="flex min-w-0 shrink-0 flex-col gap-1 rounded-md border border-line-soft bg-panel px-2 py-1.5">
      {quote && <span className="w-full text-[11px] italic text-ink-muted">{caption(quote)}</span>}
      <div className="flex flex-row items-center gap-1.5">
        {comment.author_avatar && /^(?:data:image\/|https?:\/\/)/i.test(comment.author_avatar) && (
          <img className="h-4 w-4 shrink-0 rounded-full object-cover text-[10px]" src={comment.author_avatar} alt={author.charAt(0)} />
        )}
        <span className="min-w-0 truncate text-[11px] font-semibold" style={{ color: clientColor(author) }}>{author}</span>
        {Number.isFinite(at) && <span className="shrink-0 text-[10px] text-ink-muted">{elapsed(at, Date.now())} ago</span>}
        {comment.resolved && <span className="shrink-0 text-[10px] text-active">Resolved</span>}
        {onResolve && <button id={`comment-resolve-${comment.id}`} type="button" disabled={pending} className={`ml-auto ${control}`}
          onClick={async () => {
            if (pending) return;
            setPending(true);
            setError("");
            try {
              await onResolve(comment.id, !comment.resolved);
            } catch (error) {
              setError(error instanceof Error ? error.message : "Could not update the comment.");
            } finally {
              setPending(false);
            }
          }}>{comment.resolved ? "Reopen" : "Resolve"}</button>}
      </div>
      <Markdown text={comment.body} className="text-xs text-ink-soft" onLink={onLink} />
      {badge && <span className="text-[10px] text-ink-muted">{comment.agent_status_agent || "Agent"} {badge}</span>}
      {error && <span className="text-xs text-blocked">{error}</span>}
    </div>
  );
}

export function CommentThread({ comments, text, onLink, onResolve }: {
  comments: PageComment[]; text?: string; onResolve?: Resolve;
} & LinkProps) {
  const latestAnswer = comments.reduce((latest, { author_id, updated_at }) =>
    author_id === AGENT_AUTHOR_ID && updated_at > latest ? updated_at : latest, "");
  return (
    <div className="flex min-w-0 shrink-0 flex-col gap-1.5">
      {comments.map((comment) => <CommentNote key={comment.id} comment={comment} quote={noteQuote(comment, text)}
        latestAnswer={latestAnswer} onLink={onLink} onResolve={onResolve} />)}
    </div>
  );
}

function CommentComposer({ cv, target }: { cv: CommentView; target: NonNullable<CommentView["composer"]> }) {
  const [body, setBody] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HostRef>(null);
  useEffect(() => { input.current?.focus(); }, [target]);

  async function submit() {
    const text = body.trim();
    if (!text || pending) return;
    setPending(true);
    setError("");
    try {
      await cv.submitComment(target, text);
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not post the comment.");
    } finally {
      setPending(false);
    }
  }

  return <div className="flex min-w-0 shrink-0 flex-col gap-1 rounded-md border border-line-soft bg-panel p-2">
    {target.anchor && <span className="text-[11px] italic text-ink-muted">“{caption(target.anchor)}”</span>}
    <textarea id={`comment-body-${target.blockId}`} ref={input} aria-label="Comment" placeholder="Write a comment…" disabled={pending}
      className="min-h-14 min-w-0 rounded border border-line bg-well px-2 py-1 text-xs text-ink"
      value={body} onChange={(event) => setBody(event.target.value)} onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !pending) cv.closeComposer();
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          void submit();
        }
      }} />
    {error && <span className="text-xs text-blocked">{error}</span>}
    <div className="flex flex-row items-center gap-1.5 self-end">
      <button type="button" className={control} disabled={pending} onClick={cv.closeComposer}>Cancel</button>
      <button id={`comment-post-${target.blockId}`} type="button" disabled={pending || !body.trim()}
        className="rounded border border-copper/50 bg-copper/10 px-2 py-1 text-xs text-copper disabled:opacity-40"
        onClick={() => void submit()}>{pending ? "Posting…" : "Post comment"}</button>
    </div>
  </div>;
}

function Reply({ blockId, cv, inPanel = false }: { blockId: string; cv: CommentView; inPanel?: boolean }) {
  return <button id={`comment-reply-${blockId}`} type="button" className={`self-start ${control}`}
    onClick={() => cv.openComposer(blockId, undefined, inPanel)}>Reply</button>;
}

export function BlockComments({ blockId, cv, onLink, showAdd = true }: ViewProps & { blockId?: string; showAdd?: boolean }) {
  if (!blockId) return null;
  const thread = cv.threadsById.get(blockId);
  if (!thread) return null;
  const composer = cv.composer?.blockId === blockId && (!cv.composer.inPanel || !cv.panelOpen) ? cv.composer : undefined;
  const count = thread.comments.length;
  const expanded = !cv.panelOpen && cv.openThreads.has(blockId);
  if (!showAdd && !count && !composer) return null;
  return (
    <div className="flex min-w-0 shrink-0 flex-col gap-1" ref={(node) => {
      if (node) cv.blockAnchors.set(blockId, node);
      else cv.blockAnchors.delete(blockId);
    }}>
      {count > 0 && <button id={`block-comments-${blockId}`} aria-expanded={expanded} onClick={() => cv.toggleThread(blockId)}
        className="flex flex-row items-center gap-1 self-start rounded px-1.5 py-0.5 text-[11px] text-copper hover:bg-panel">
        <MessageSquare size={12} /><span>{count} {count === 1 ? "comment" : "comments"}</span>
      </button>}
      {showAdd && !count && !composer && <button id={`comment-add-${blockId}`} type="button" className={`self-start ${control}`}
        onClick={() => cv.openComposer(blockId)}>Add comment</button>}
      {expanded && count > 0 && <>
        <CommentThread comments={thread.comments} text={thread.text} onLink={onLink} onResolve={cv.setResolved} />
        {!composer && <Reply blockId={blockId} cv={cv} />}
      </>}
      {composer && <CommentComposer cv={cv} target={composer} />}
    </div>
  );
}

export function OrphanComments({ cv, onLink }: ViewProps) {
  if (cv.panelOpen || !cv.orphans.length) return null;
  return <RemovedComments cv={cv} onLink={onLink} />;
}

function RemovedComments({ cv, onLink }: ViewProps) {
  return (
    <div className="flex min-w-0 shrink-0 flex-col gap-2 rounded-md border border-line-soft p-2">
      <span className="text-[11px] font-medium text-ink-muted">Comments on removed text</span>
      {cv.orphans.map((comment) => <CommentNote key={comment.id} comment={comment} quote={noteQuote(comment)}
        latestAnswer="" onLink={onLink} onResolve={cv.setResolved} />)}
    </div>
  );
}

export function CommentsPanel({ cv, onLink }: ViewProps) {
  if (!cv.panelOpen) return null;
  return (
    <div id="comments-panel" className="flex min-h-0 w-[300px] shrink-0 flex-col border-l border-line bg-sidebar">
      <div className="flex shrink-0 flex-row items-center gap-2 border-b border-line-soft px-3 py-2">
        <span className="text-xs font-semibold text-ink">Comments</span>
        <span className="flex-1 text-[11px] text-ink-muted">{cv.openCount} open</span>
        {cv.resolvedCount > 0 && (
          <button id="comments-panel-resolved" aria-pressed={cv.showResolved} className={control} onClick={cv.toggleResolved}>
            {cv.showResolved ? "Hide resolved" : "Show resolved"}
          </button>
        )}
        <button aria-label="Close comments" className={control} onClick={() => cv.setPanelOpen(false)}><X size={14} /></button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
        {cv.threads.map(({ id, text, comments }) => (
          <div key={id} className="flex min-w-0 shrink-0 flex-col gap-1.5" ref={(node) => {
            if (node) cv.panelAnchors.set(id, node);
            else cv.panelAnchors.delete(id);
          }}>
            <button title="Jump to text" className="flex w-full flex-row border-l-2 border-chipline pl-2 text-left text-[11px] italic text-ink-muted hover:text-ink"
              onClick={() => cv.blockAnchors.get(id)?.scrollIntoView()}>
              <span className="min-w-0 flex-1">“{caption(text) || "…"}”</span>
            </button>
            <CommentThread comments={comments} text={text} onLink={onLink} onResolve={cv.setResolved} />
            {cv.composer?.blockId === id && cv.composer.inPanel ? <CommentComposer cv={cv} target={cv.composer} /> :
              <Reply blockId={id} cv={cv} inPanel />}
          </div>
        ))}
        {cv.orphans.length > 0 && <RemovedComments cv={cv} onLink={onLink} />}
        {!cv.threads.length && !cv.orphans.length && <span className="text-xs text-ink-muted">No visible comments</span>}
      </div>
    </div>
  );
}
