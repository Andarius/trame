// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/page/Page.tsx and page/page-hooks.ts (licenses/trame-MIT.txt).
import { useCallback, useEffect, useRef, useState } from "react";
import { Bookmark, FileText } from "lucide-react";
import { createPage, getSettings, openInBrowser, openPath, pageToSession, pageToStory, type BoardData, type Group, type PageDetail } from "../api";
import { RichBlockContext } from "../md/RichBlock";
import { PageActivityChip } from "../md/md-activity";
import type { HostRef } from "../reconciler";
import { pressed } from "../app/keymap";
import { PageFind, type FindState } from "./PageFind";
import { EditorViewport } from "../editor/BlockWindow";
import { PANE_SPAN, SpanContext, spanStyle, useSpanBox } from "../editor/span";
import { DocumentEditor, useAuthor } from "./DocumentEditor";
import { blockOf, FRONTEND_PLUGINS } from "../plugins";
import { PageHeaders } from "../plugins/slots";
import { PageBlocks } from "./PageBlocks";
import { CommentsPanel, CommentsToolbar, OrphanComments } from "./PageComments";
import { PageDatabase } from "./PageDatabase";
import { MarkdownPanel, PageMeta } from "./PageHeaderMenu";
import { PageSessions, pageSessions } from "./PageSessions";
import { PageChildren } from "./ProjectPage";
import { ProjectRepos } from "./ProjectRepos";
import { ProjectWorkspace } from "./ProjectWorkspace";
import { PresenceBar, usePagePresence } from "./PresenceBar";
import { usePageComments } from "./comments-state";
import { useWave, WavePanel, WaveToggle } from "./WavePanel";
import { blocksToMarkdown } from "./page-serialize";
import { trameScheme } from "./page-links";
import { useBlockDoc } from "./useBlockDoc";
import { useTrackSubView } from "../app/view-usage";

type Props = { pageId: string; board: BoardData; onRoute: (view: string) => void; onOpenSession: (id: string) => void; onChanged?: () => void };

export function Page({ pageId, ...props }: Props) {
  const doc = useBlockDoc(pageId);
  const presence = usePagePresence(pageId);
  const author = useAuthor();
  return <>
    {!!doc.error && <button className="px-6 py-2 text-xs text-blocked" onClick={doc.reload}>{doc.error} · Retry</button>}
    {doc.page ? <Document {...props} page={doc.page} doc={doc} author={author} presence={presence} /> :
      !doc.error && <span className="p-6 text-sm text-ink-muted">Loading page…</span>}
  </>;
}

function Document({page: mountedPage, board, onRoute, onOpenSession, onChanged = () => {}, doc, author, presence}: Omit<Props, "pageId"> & {
  page: PageDetail; doc: ReturnType<typeof useBlockDoc>; author: string; presence: ReturnType<typeof usePagePresence>;
}) {
  const page = doc.latest().page ?? mountedPage;
  const cv = usePageComments(page.id, page.content, page.comments);
  // a database attached to this page that is a wave opens beside it
  const wave = useWave(page.id, page.databases.map((db) => db.id));
  const waveFull = Boolean(wave.udb && wave.mode.open && wave.mode.full);
  useTrackSubView("page:wave", Boolean(wave.udb && wave.mode.open));
  const [selected, setSelected] = useState(false);
  const [editing, setEditing] = useState(true);
  const titleRef = useRef<HostRef>(null);
  const viewport = useRef<HostRef>(null);
  const span = useSpanBox(64);
  const [linkError, setLinkError] = useState("");
  const [idCopied, setIdCopied] = useState(false);
  const [markdownOpen, setMarkdownOpen] = useState(false);
  const [find, setFind] = useState<FindState | null>(null);
  const [findCount, setFindCount] = useState(0);
  useEffect(() => {
    const open = (event: KeyboardEvent) => {
      if (!pressed("page.find", event)) return;
      event.preventDefault();
      setFind((current) => ({ query: current?.query ?? "", current: current?.current ?? 0, opened: (current?.opened ?? 0) + 1 }));
    };
    window.addEventListener("keydown", open);
    return () => window.removeEventListener("keydown", open);
  }, []);
  const findQuery = find?.query.trim() ? find.query : undefined;
  const onOpenPage = useCallback((id: string) => onRoute("page:" + id), [onRoute]);
  const follow = useCallback(async (href: string) => {
    const target = trameScheme(href);
    if (target?.kind === "page") return onOpenPage(target.id);
    if (target?.kind === "db") return onRoute("db:" + target.id);
    if (target?.kind === "card") return onOpenSession(target.id);
    const openBoard = (q: string, group: Group) => onRoute("board?" + new URLSearchParams({q, group}).toString());
    if (target?.kind === "board") return openBoard(target.q, "none");
    if (target?.kind === "view") {
      const settings = await getSettings();
      const view = settings.boardViews.find((v) => v.name.toLowerCase() === target.name.toLowerCase());
      if (!view) throw new Error("Board view not found.");
      return openBoard(view.q, view.group);
    }
    if (/^file:\/\//i.test(href)) {
      const file = new URL(href);
      if (file.hostname && file.hostname !== "localhost") throw new Error("Expected a local file link.");
      const result = await openPath(decodeURIComponent(file.pathname));
      if (!result.ok) throw new Error(result.error || "Could not open this file.");
      return;
    }
    if (!/^(https?:\/\/|\/(?!\/)|#)/i.test(href)) throw new Error("Unsupported link.");
    const response = await openInBrowser(href.startsWith("#") ? `/?page=${page.id}${href}` : href);
    if (!response.ok) throw new Error("Could not open this link.");
  }, [onOpenPage, onRoute, onOpenSession, page.id]);
  const onLink = useCallback((href: string) => {
    setLinkError("");
    void follow(href).catch((e) => setLinkError(String(e)));
  }, [follow]);
  const scope = {page, board, onOpenPage, onOpenSession};
  const session = board.sessions.find((s) => s.specs_page_id === page.id);
  const linked = new Set(page.links.map((l) => l.session_id).filter(Boolean)).size;
  const project = board.projects.find((p) => p.id === (page.kind === "project" ? page.id : page.client_id));
  const placed = new Set(page.content.flatMap((b) => b.type === "database" ? [b.db_id] : []));
  const story = page.kind === "story";
  const {sessions, statuses} = pageSessions(page, board);
  const done = sessions.filter((s) => statuses.get(s.status)?.terminal).length;
  const copy = () => navigator.clipboard.writeText(blocksToMarkdown(page.title, page.content)).catch((e) => setLinkError(String(e)));
  const copyId = () => void navigator.clipboard.writeText(page.id).then(() => {
    setIdCopied(true);
    setTimeout(() => setIdCopied(false), 1500);
  }, (e) => setLinkError(String(e)));
  // as in Trame: a project, a story or a card's specs cannot become a card; a story cannot hold another story
  const canConvert = page.kind !== "project" && !story && !session;
  const byId = new Map(board.pages.map((p) => [p.id, p]));
  let underStory = false;
  for (let a = page.parent_id ? byId.get(page.parent_id) : undefined; a; a = a.parent_id ? byId.get(a.parent_id) : undefined) {
    if (a.kind === "story") underStory = true;
  }
  const toSession = () => void pageToSession(page.id).then((r) => {
    onChanged();
    onOpenSession(r.id);
  }, (e) => setLinkError(String(e)));
  const toStory = () => void pageToStory(page.id).then(() => {
    onChanged();
    doc.reload();
  }, (e) => setLinkError(String(e)));
  const newChild = () => void createPage({ parent_id: page.id, ...(page.kind === "project" ? { kind: "story" } : {}) })
    .then((child) => onOpenPage(child.id)).catch((e) => setLinkError(String(e)));

  const headerBlock = <>
    {story && <span className="-mb-3 text-[10.5px] font-semibold tracking-wide text-ink-muted">{page.mark_role === "ticket" ? "TICKET" : "USER STORY"}</span>}
    <div className="flex min-w-0 shrink-0 flex-row items-center gap-2">
      <div className="shrink-0 rounded-md p-1 leading-none">
        {page.icon?.startsWith("data:image/") ? <img src={page.icon} className="h-[22px] w-[22px] object-contain" /> :
          page.icon && !["ticket", "□", "◇"].includes(page.icon) ? <span className="text-[22px] leading-none">{page.icon}</span> :
          story ? <Bookmark size={22} className="text-active" /> : <FileText size={22} className="text-ink-muted" />}
      </div>
      {editing ? <input id="page-title" aria-label="Page title" placeholder="Untitled" ref={titleRef} value={page.title}
        className="min-w-0 flex-1 rounded text-[22px] font-semibold text-ink"
        onChange={(event) => doc.changeTitle(event.target.value)}
        onBlur={() => { doc.changeTitle(page.title.trim()); void doc.flush(); }}
        onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); titleRef.current?.blur(); } }} /> :
        <span className="min-w-0 flex-1 text-[22px] font-semibold">{page.title || "Untitled"}</span>}
      {linked > 0 && <PageActivityChip pageId={page.id} sessions={linked} onLink={onLink} />}
      {session && <button className="shrink-0 rounded-md border border-copper/40 bg-copper/[0.06] px-2 py-0.5 text-[11.5px] text-copper hover:border-copper/60 hover:bg-copper/10"
        title="Open the session this page is the specs of" onClick={() => onOpenSession(session.id)}>▦ Open session ↗</button>}
      {page.kind === "project" && project?.color && <div className="h-5 w-5 rounded-md border border-chipline" style={{backgroundColor: project.color}} />}
      <div className="flex shrink-0 flex-row items-center gap-1.5 pl-1">
        {wave.udb && <WaveToggle udb={wave.udb} live={wave.live} mode={wave.mode} setMode={wave.setMode} />}
        <PresenceBar people={presence} />
      </div>
    </div>
    <PageMeta page={page} saving={doc.saving} onTags={doc.changeTags} actions={[
      { id: "page-edit-toggle", label: editing ? "◫ Read mode" : "✎ Edit mode", run: () => { setSelected(false); setEditing(!editing); } },
      { id: "page-copy-id", label: idCopied ? "⧉ Copied ✓" : "⧉ Copy page id", run: copyId, keepOpen: true },
      { id: "page-show-markdown", label: "⌘ Show as Markdown", run: () => setMarkdownOpen(true) },
      ...(canConvert ? [{ id: "page-to-session", label: "▦ Convert to session", run: toSession }] : []),
      ...(canConvert && page.kind === "page" && !underStory ? [{ id: "page-to-story", label: "◇ Convert to user story", run: toStory }] : []),
    ]} />
    {markdownOpen && <MarkdownPanel markdown={blocksToMarkdown(page.title, page.content)} onClose={() => setMarkdownOpen(false)} />}
    {story && <div className="flex flex-row items-center gap-3 text-xs text-ink-muted">
      <span className="rounded bg-panel px-2 py-1">{page.status}</span>
      {project && <button onClick={() => onOpenPage(project.id)} className="rounded bg-panel px-2 py-1">{project.name}</button>}
      {sessions.length > 0 && <span>{done} / {sessions.length} done</span>}
    </div>}
    {!!page.brief && <span className="text-xs text-ink-soft">{page.brief}</span>}
    {FRONTEND_PLUGINS.some(plugin => plugin.PageHeader) && <PageHeaders doc={doc} />}
    {page.kind === "project" && <ProjectRepos board={board} project={page.id} onChanged={onChanged} />}
  </>;

  const notesBlock = <>
    <CommentsToolbar cv={cv} />
    {!!linkError && <span className="text-xs text-blocked">{linkError}</span>}
    {editing ? <EditorViewport.Provider value={viewport}>
      <DocumentEditor page={page} doc={doc} cv={cv} author={author} onOpenPage={onOpenPage} onOpenSession={onOpenSession} onLink={onLink} />
    </EditorViewport.Provider> :
      <PageBlocks page={page} saving={doc.saving} changeBlock={doc.changeBlock} cv={cv} author={author} onLink={onLink} onOpenSession={onOpenSession} />}
    <OrphanComments cv={cv} onLink={onLink} />
    {page.databases.filter((db) => !placed.has(db.id)).map((db) =>
      <div key={db.id} className="flex min-w-0 shrink-0 flex-col" style={page.kind === "project" ? undefined : spanStyle(span.box, PANE_SPAN)}>
        <PageDatabase pageId={page.id} dbId={db.id} fallback={db} comments={cv.comments} onLink={onLink} />
      </div>)}
  </>;

  return <RichBlockContext.Provider value={`/?page=${encodeURIComponent(page.id)}`}>
    <div id={"page-view-" + page.id} className="relative flex min-h-0 flex-1 flex-row">
      {/* the pane scrolls and is the web's @container; wide blocks span out of the text column into it */}
      {find && <PageFind find={find} count={findQuery ? findCount : 0} onChange={setFind}
        onClose={() => { setFind(null); viewport.current?.focus(); }} />}
      <div id="page-scroll" ref={viewport} tabIndex={0} onLayout={span.onContainer}
        findQuery={findQuery} findCurrent={find?.current} onFind={({ count }) => setFindCount(count)}
        className={`flex min-h-0 min-w-0 flex-1 flex-col ${page.kind === "project" ? "overflow-hidden" : "items-center overflow-y-auto"} ${waveFull ? "hidden" : ""}`}
        onMouseDown={() => setSelected(false)} onKeyDown={(e) => {
          if (editing || e.defaultPrevented) return;
          if (e.ctrlKey || e.metaKey) {
            if (e.key.toLowerCase() === "a") { e.preventDefault(); setSelected(true); }
            if (selected && e.key.toLowerCase() === "c") { e.preventDefault(); void copy(); }
          } else if (e.key !== "Control" && e.key !== "Meta") setSelected(false);
        }}>
        {page.kind === "project" ? (
          <div onLayout={span.onColumn} className="flex min-h-0 w-full flex-1 flex-col">
            <SpanContext.Provider value={span.box}>
              <ProjectWorkspace
                page={page}
                board={board}
                headerSlot={headerBlock}
                notesSlot={notesBlock}
                onOpenPage={onOpenPage}
                onOpenSession={onOpenSession}
                onOpenBoard={(q) => onRoute("board?" + new URLSearchParams({ q, group: "none" }).toString())}
                onChanged={onChanged}
                onNewStory={newChild}
              />
            </SpanContext.Provider>
          </div>
        ) : (
          <div onLayout={span.onColumn}
            className={`flex ${page.content.some((b) => blockOf(b.type)?.wide) ? "w-full" : "w-[820px]"} max-w-full shrink-0 flex-col gap-4 px-8 py-7 ${selected ? "rounded-lg bg-copper/10 ring-1 ring-copper/30" : ""}`}>
            <SpanContext.Provider value={span.box}>
              {headerBlock}
              <PageSessions {...scope} />
              {notesBlock}
              <div className="flex shrink-0 flex-col gap-0.5">
                <PageChildren {...scope} />
                <button id="page-new-child" type="button" onClick={newChild}
                  className="flex flex-row items-center gap-2 self-start rounded-md px-1.5 py-1 text-left text-[12px] text-ink-muted/70 hover:text-ink-soft">
                  <span className="text-[11px]">＋</span>New sub-page
                </button>
              </div>
            </SpanContext.Provider>
          </div>
        )}
      </div>
      {wave.udb && wave.mode.open && <WavePanel udb={wave.udb} live={wave.live} blocks={page.content} mode={wave.mode} setMode={wave.setMode} />}
      <CommentsPanel cv={cv} onLink={onLink} />
    </div>
  </RichBlockContext.Provider>;
}
