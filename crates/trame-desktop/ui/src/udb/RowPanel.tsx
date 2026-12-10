// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/udb/RowPanel.tsx (licenses/trame-MIT.txt).
import { useEffect, useState } from "react";
import { ArrowUpRight, Maximize2, MessageSquare, Minimize2, Trash2, X } from "lucide-react";
import { createComment, deleteComment, deleteUdbRow, getIdentity, listComments, openInBrowser, patchUdbRow, updateComment, type PageComment, type UdbProp, type UdbRow } from "../api";
import { CommentThread } from "../page/PageComments";
import { ROW_COMMENT_PREFIX } from "../page/comments-state";
import { createPortal } from "../reconciler";
import { overlayOpen } from "../modals/modal-ui";
import { canEdit, CellValue, rowTitle } from "./cells";
import { caption, checked, control, errorMessage, field, primary } from "./controls";
import { IconField, PropertyMark } from "./PropertyEditor";

const NO_COMMENTS: PageComment[] = [];

export function useRowComments(pageId: string | null | undefined, initial?: PageComment[]) {
  const [snapshot, setSnapshot] = useState<{ pageId: string; items: PageComment[] }>();
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!pageId) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll(page: string) {
      try {
        const comments = await listComments(page);
        if (active && Array.isArray(comments)) {
          const items = comments.filter(({ block_id }) => block_id.startsWith(ROW_COMMENT_PREFIX));
          setSnapshot((previous) => previous?.pageId === page && JSON.stringify(previous.items) === JSON.stringify(items)
            ? previous : { pageId: page, items });
        }
      } catch {
        // Keep comments visible during a failed poll.
      } finally {
        if (active) timer = setTimeout(() => void poll(page), 5000);
      }
    }
    void poll(pageId);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [pageId, version]);
  return {
    comments: snapshot?.pageId === pageId ? snapshot?.items ?? NO_COMMENTS : initial ?? NO_COMMENTS,
    refresh: () => setVersion((previous) => previous + 1),
  };
}

function RowThread({ row, title, pageId, comments, refresh, focus, onLink }: {
  row: UdbRow; title: string; pageId?: string | null; comments: PageComment[];
  refresh: () => void; focus: boolean; onLink?: (href: string) => void;
}) {
  const [author, setAuthor] = useState<string | null>(null);
  const [showResolved, setShowResolved] = useState(false);
  const [body, setBody] = useState("");
  const [edit, setEdit] = useState<{ id: string; body: string }>();
  const [remove, setRemove] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { void getIdentity().then(({ userId }) => setAuthor(userId)).catch(() => {}); }, []);
  const visible = comments.filter(({ resolved }) => showResolved || !resolved);
  const resolved = comments.length - comments.filter((item) => !item.resolved).length;

  async function change(action: () => Promise<unknown>, onSuccess?: () => void) {
    if (busy) return;
    setBusy(true);
    setError("");
    try { await action(); onSuccess?.(); refresh(); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(false); }
  }
  function add() {
    if (!pageId || !body.trim()) return;
    void change(async () => {
      const result = await createComment({ page_id: pageId, block_id: ROW_COMMENT_PREFIX + row.id, anchor: title.slice(0, 300), body: body.trim() });
      if (!result.id) throw new Error("Could not post comment.");
    }, () => setBody(""));
  }
  return <div className="flex min-w-0 shrink-0 flex-col gap-2 border-t border-line-soft pt-3">
    <div className="flex flex-row items-center gap-2">
      <MessageSquare size={14} className="text-ink-muted" /><span className={`flex-1 ${caption}`}>Comments</span>
      {resolved > 0 && <button className={control} aria-pressed={showResolved} onClick={() => setShowResolved(!showResolved)}>
        {showResolved ? "Hide" : "Show"} {resolved} resolved
      </button>}
    </div>
    {visible.map((comment) => <div key={comment.id} className="flex min-w-0 shrink-0 flex-col gap-1">
      {edit?.id === comment.id ? <>
        <textarea autoFocus className={`min-h-20 ${field}`} value={edit.body} onChange={(event) => setEdit({ id: comment.id, body: event.target.value })} />
        <div className="flex flex-row justify-end gap-1">
          <button className={control} onClick={() => setEdit(undefined)}>Cancel</button>
          <button className={primary} disabled={busy || !edit.body.trim()} onClick={() =>
            void change(() => updateComment(comment.id, { body: edit.body.trim() }), () => setEdit(undefined))}>Save</button>
        </div>
      </> : <>
        <CommentThread comments={[comment]} onLink={onLink} />
        {pageId && <div className="flex flex-row justify-end gap-1">
          <button className={control} disabled={busy} onClick={() => void change(() => updateComment(comment.id, { resolved: !comment.resolved }))}>
            {comment.resolved ? "Reopen" : "Resolve"}
          </button>
          {author && author === comment.author_id && <>
            <button className={control} disabled={busy} onClick={() => setEdit({ id: comment.id, body: comment.body })}>Edit</button>
            {remove === comment.id ? <>
              <button className={control} onClick={() => setRemove(undefined)}>Cancel</button>
              <button className={`${control} text-blocked`} disabled={busy} onClick={() =>
                void change(async () => checked(await deleteComment(comment.id)), () => setRemove(undefined))}>Delete comment</button>
            </> : <button className={control} disabled={busy} onClick={() => setRemove(comment.id)}>Delete</button>}
          </>}
        </div>}
      </>}
    </div>)}
    {pageId && <>
      <textarea id="udb-row-comment" autoFocus={focus} className={`min-h-16 ${field}`} placeholder="Add a comment…" value={body}
        onChange={(event) => setBody(event.target.value)} onKeyDown={(event) => {
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); add(); }
        }} />
      <button id="udb-row-comment-submit" className={`${primary} self-end`} disabled={busy || !body.trim()} onClick={add}>Post comment</button>
    </>}
    {!pageId && <span className={caption}>Attach this database to a page to add comments.</span>}
    {error && <span className="text-xs text-blocked">{error}</span>}
  </div>;
}

export function RowPanel({ row, dbName, props, pageId, comments, focusComments, onClose, onEdit,
  run, refresh, onLink, cellOpen }: {
  row: UdbRow; dbName: string; props: UdbProp[]; pageId?: string | null; comments: PageComment[]; focusComments: boolean;
  onClose: () => void; onEdit: (row: UdbRow, prop: UdbProp) => void;
  run: <T>(change: () => Promise<T>) => Promise<T>; refresh: () => void; onLink?: (href: string) => void; cellOpen: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [showIcon, setShowIcon] = useState(false);
  const [icon, setIcon] = useState(row.icon ?? "");
  const [remove, setRemove] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const title = rowTitle(row, props);
  const titleId = `udb-row-title-${row.id}`;
  const titleProp = props.find(({ type }) => type === "title");

  useEffect(() => {
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.defaultPrevented && !busy && !cellOpen && !overlayOpen()) {
        event.preventDefault();
        onClose();
      }
    }
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [cellOpen, busy, onClose]);

  async function change(action: () => Promise<Response>, done: () => void) {
    if (busy) return;
    setBusy(true);
    setError("");
    try { await run(async () => checked(await action())); done(); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(false); }
  }

  return createPortal(
    <div className="absolute inset-0 flex flex-row justify-end">
      <div className="absolute inset-0 bg-black/30" onClick={busy ? undefined : onClose} />
      <div id="udb-row-panel" role="dialog" aria-labelledby={titleId} className={`relative flex min-h-0 max-w-full flex-col border-l border-line bg-panel-modal shadow-lg ${expanded ? "w-full" : "w-[520px]"}`}>
        <div className="flex shrink-0 flex-row items-center justify-between gap-2 border-b border-line-soft px-4 py-2">
          <span className={`min-w-0 flex-1 truncate ${caption}`}>{dbName}</span>
          <button className={control} aria-label={expanded ? "Restore row panel" : "Expand row panel"} onClick={() => setExpanded(!expanded)}>
            {expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>
          <button className={control} aria-label="Close row" disabled={busy} onClick={onClose}><X size={16} /></button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
          <div className="flex shrink-0 flex-row items-center justify-between gap-2">
            <button id={titleId} className="min-w-0 truncate text-left text-xl font-semibold text-ink hover:text-copper"
              disabled={!titleProp || !canEdit(titleProp)} onClick={() => { if (titleProp) onEdit(row, titleProp); }}>{title}</button>
            <button className={control} onClick={() => setShowIcon(!showIcon)}>{showIcon ? "Hide icon" : "Row icon"}</button>
          </div>
          {showIcon && <div className="flex shrink-0 flex-col gap-2 rounded border border-line-soft p-2">
            <IconField value={icon} onChange={setIcon} />
            <button className={`${primary} self-end`} disabled={busy} onClick={() =>
              void change(() => patchUdbRow(row.id, {}, icon || null), () => setShowIcon(false))}>Save icon</button>
          </div>}
          <div className="flex shrink-0 flex-col gap-1">
            {props.filter(({ type }) => type !== "title").map((prop) => (
              <div key={prop.id} className="flex min-w-0 shrink-0 flex-row items-center gap-2 rounded border border-line-soft p-1">
                <span className="flex w-36 shrink-0 flex-row items-center gap-1.5 pl-1">
                  <PropertyMark prop={prop} /><span className="min-w-0 truncate text-xs text-ink-muted">{prop.name}</span>
                </span>
                {canEdit(prop) ? <button className="flex min-h-7 min-w-0 flex-1 flex-row items-center gap-1 overflow-hidden rounded px-2 text-left text-xs text-ink-soft hover:bg-active-row"
                  aria-label={`Edit ${prop.name}`} onClick={() => onEdit(row, prop)}><CellValue prop={prop} row={row} properties={props} /></button>
                  : <span className="flex min-h-7 min-w-0 flex-1 flex-row items-center gap-1 overflow-hidden px-2 text-xs text-ink-soft">
                    <CellValue prop={prop} row={row} properties={props} />
                  </span>}
                {prop.type === "url" && typeof row.vals[prop.id] === "string" && /^https?:\/\//i.test(String(row.vals[prop.id])) &&
                  <button className={control} aria-label="Open link" onClick={() => {
                    const href = String(row.vals[prop.id]);
                    if (onLink) onLink(href);
                    else void openInBrowser(href).catch((failure) => setError(errorMessage(failure)));
                  }}><ArrowUpRight size={13} /></button>}
              </div>
            ))}
          </div>
          <RowThread row={row} title={title} pageId={pageId} comments={comments} refresh={refresh} focus={focusComments} onLink={onLink} />
          {error && <span className="text-xs text-blocked">{error}</span>}
          <div className="flex shrink-0 flex-row items-center justify-end gap-2 border-t border-line-soft pt-2">
            {remove ? <>
              <span className="flex-1 text-xs text-ink-soft">Delete this row and its comments?</span>
              <button className={control} disabled={busy} onClick={() => setRemove(false)}>Cancel</button>
              <button className={`${control} text-blocked`} disabled={busy}
                onClick={() => void change(() => deleteUdbRow(row.id), () => { refresh(); onClose(); })}>Delete row</button>
            </> : <button className={`${control} text-blocked`} onClick={() => setRemove(true)}><Trash2 size={13} /> Delete row</button>}
          </div>
        </div>
      </div>
    </div>,
  );
}
