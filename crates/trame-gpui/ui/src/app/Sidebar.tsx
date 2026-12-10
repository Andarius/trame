import { useEffect, useMemo, useState, type ReactNode } from "react";
import { createPage, getIdentity, getSettings, movePage, type BoardData, type PageMeta, type UdbMeta } from "../api";
import type { AgentPresence, Live } from "../agents/presence";
import { useRefreshAt } from "./clock";
import { recentRows } from "./recents";
import type { TermInfo } from "../term/term-api";
import { PresenceDot } from "../term/controls";
import { scrollElementIntoView } from "../reconciler";
import { useStarred } from "./stored";
import { EntityIcon, FoldLabel, pageGlyph, SET_CODEC, useFold, usePreference } from "../screens/controls";
import {
  ArchivedFold,
  DragCtx,
  isSharedIn,
  type LiveCount,
  LiveCounts,
  LiveMarker,
  PageNode,
  type PageDrag,
  RECENTS_KEY,
  RECENTS_LONG,
  RECENTS_SHORT,
  splitArchived,
  TreeCardsCtx,
  UnfiledZone,
} from "./sidebar-tree";
import { WorkingNow } from "./WorkingNow";

// Adapted from Trame app/web/src/app/Sidebar.tsx at v0.37.0 (licenses/trame-MIT.txt).
const SECTION = "flex shrink-0 flex-row px-2 pb-1.5 pt-4 text-[10.5px] font-medium tracking-[0.8px] text-ink-muted/70";
const row =
  "flex min-w-0 shrink-0 flex-row items-center gap-1.5 rounded-md pr-1 py-[5px] text-left text-[13px]";

// the "New …" chip under a section; `indent` is the x of the section's icon column
// "N working · N needs you" under the column; a click scrolls to WORKING NOW
export function LiveFooter({ live }: { live: Live[] }) {
  if (!live.length) return null;
  return (
    <button
      type="button"
      title="show the running agents"
      className="flex shrink-0 flex-row items-center gap-3 border-t border-line px-5 py-2 text-[11.5px] text-ink-muted hover:text-ink"
      onClick={() => scrollElementIntoView("working-now")}
    >
      {(["working", "waiting"] as const).map((st) => {
        const n = live.filter((l) => l.state === st).length;
        return n > 0 && (
          <span key={st} className="inline-flex flex-row items-center gap-2">
            <PresenceDot state={st} size="md" />
            {n} {st === "working" ? "working" : "needs you"}
          </span>
        );
      })}
    </button>
  );
}

export function NewChip({ label, indent, onClick, id, disabled }: { label: string; indent: number; onClick: () => void; id?: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      id={id}
      disabled={disabled}
      className="mt-0.5 flex w-fit shrink-0 self-start flex-row items-center gap-1.5 rounded-md border border-dashed border-chipline px-2 py-1 text-[12px] text-ink-muted/70 hover:border-copper/60 hover:text-copper"
      style={{ marginLeft: indent - 9 }}
      onClick={onClick}
    >
      <span className="text-[11px]">＋</span> {label}
    </button>
  );
}

// the ancestor titles of a page, for a row's tooltip
function pathOf(p: PageMeta, byId: Map<string, PageMeta>) {
  const path: string[] = [];
  for (let a = byId.get(p.parent_id ?? ""); a; a = byId.get(a.parent_id ?? "")) path.unshift(a.title);
  return [...path, p.title].join(" / ");
}

function timeAgo(seconds: number): [string, number] {
  const days = seconds / 86400;
  if (seconds < 90) return ["now", 90];
  if (days >= 1 && days < 2) return ["yesterday", 2 * 86400];
  const [step, unit] = seconds < 3600 ? [60, "m"] : days < 1 ? [3600, "h"] : days < 7 ? [86400, "d"] : [7 * 86400, "w"];
  const count = Math.floor(seconds / step);
  return [`${count}${unit} ago`, (count + 1) * step];
}

function RecentAge({ iso }: { iso: string }) {
  const touched = Date.parse(iso);
  const [label, nextAge] = timeAgo((Date.now() - touched) / 1000);
  useRefreshAt(touched + nextAge * 1000);
  return <span className="shrink-0 text-[10.5px] text-ink-muted/60">{label}</span>;
}


export function Sidebar({
  board,
  pages,
  dbs,
  presence,
  shells,
  onOpenTerminals,
  activePage,
  activeDatabase,
  onOpen,
  onRoute,
}: {
  board: BoardData;
  pages: PageMeta[];
  dbs: UdbMeta[];
  presence: AgentPresence;
  shells: TermInfo[];
  onOpenTerminals: (id: string) => void;
  activePage: string | null;
  activeDatabase: string | null;
  onOpen: (id: string) => void;
  onRoute: (view: string) => void;
}) {
  // my user id (null in dev / before hub login), to split off shared-in roots
  const [meId, setMeId] = useState<string | null>(null);
  const [motion, setMotion] = useState(false);
  useEffect(() => {
    getIdentity().then((i) => setMeId(i.userId)).catch(() => {});
    getSettings().then((settings) => setMotion(!!settings.agentPresence?.motion)).catch(() => {});
  }, []);
  const [expanded, setExpanded] = usePreference("trame:expanded", new Set<string>(), SET_CODEC.decode, SET_CODEC.encode);
  const { starred, toggleStar } = useStarred(); // shared with the header star
  const [recentsFolded, setRecentsFolded] = useFold("recents");
  const [starredFolded, setStarredFolded] = useFold("starred");
  const [projectsFolded, setProjectsFolded] = useFold("projects");
  const [sharedFolded, setSharedFolded] = useFold("shared");
  const [unfiledFolded, setUnfiledFolded] = useFold("unfiled");
  const [dbsFolded, setDbsFolded] = useFold("databases");
  const byId = useMemo(() => new Map(pages.map((p) => [p.id, p])), [pages]);
  const childrenOf = useMemo(() => {
    const m = new Map<string | null, PageMeta[]>();
    for (const p of pages) {
      // a child whose parent hasn't synced yet shows at the root
      const key = p.parent_id && byId.has(p.parent_id) ? p.parent_id : null;
      m.set(key, [...(m.get(key) ?? []), p]);
    }
    return m;
  }, [pages, byId]);
  const dbsOf = useMemo(() => {
    const m = new Map<string, UdbMeta[]>();
    for (const d of dbs) if (d.page_id && byId.has(d.page_id)) m.set(d.page_id, [...(m.get(d.page_id) ?? []), d]);
    return m;
  }, [dbs, byId]);
  const looseDbs = dbs.filter((d) => !d.page_id || !byId.has(d.page_id));
  const { live } = presence;
  const counts = useMemo(() => {
    const m = new Map<string, LiveCount>();
    for (const { a, state } of live) {
      // one count per agent per page, even when it links several todos below it
      const seen = new Map<string, boolean>(); // page id -> own (directly linked)
      for (const l of a.page_id ? [{ page_id: a.page_id }] : a.links) {
        let own = true;
        for (let p = byId.get(l.page_id); p; p = p.parent_id ? byId.get(p.parent_id) : undefined) {
          seen.set(p.id, (seen.get(p.id) ?? false) || own);
          own = false;
        }
      }
      for (const [id, own] of seen) {
        const c = m.get(id) ?? { working: 0, waiting: 0, own: false };
        c[state]++;
        c.own ||= own;
        m.set(id, c);
      }
    }
    return m;
  }, [live, byId]);
  const liveCounts = useMemo(() => ({ counts, motion }), [counts, motion]);
  const treeCards = useMemo(() => {
    const byStory = new Map<string, BoardData["sessions"]>();
    for (const card of board.sessions) {
      if (!card.page_id || board.statuses.find((s) => s.key === card.status)?.terminal) continue;
      byStory.set(card.page_id, [...(byStory.get(card.page_id) ?? []), card]);
    }
    return { byStory, open: (id: string) => onRoute("card:" + id), current: null, statuses: board.statuses, live };
  }, [board, live, onRoute]);
  const recentsOpen = expanded.has(RECENTS_KEY);
  const recents = useMemo(() => recentRows(pages), [pages]);

  // opening a deep page expands its ancestors
  useEffect(() => {
    if (!activePage) return;
    setExpanded((prev) => {
      const next = new Set(prev);
      for (let p = byId.get(activePage); p; p = p.parent_id ? byId.get(p.parent_id) : undefined) {
        if (p.parent_id) next.add(p.parent_id);
        // an archived hop hides behind its parent's fold: open that too
        if (p.status === "archived") next.add(`archived:${p.parent_id ?? "root"}`);
      }
      return next.size === prev.size ? prev : next;
    });
  }, [activePage, byId, setExpanded]);
  const onToggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  // drag a page row onto a project/story (or the UNFILED zone) to re-file it
  const [dragged, setDragged] = useState<PageDrag>(null);
  const [dropError, setDropError] = useState("");
  const drag = useMemo(() => ({
    dragged,
    start: setDragged,
    end: () => setDragged(null),
    drop(id: string, target: string | null) {
      setDragged(null);
      const page = byId.get(id);
      if (!page || target === (page.parent_id ?? null)) return;
      if (target) {
        // pages land on any node, stories only on projects
        if (byId.get(target)?.kind !== "project" && page.kind !== "page") return;
        // cycle guard: the server rejects too, this skips the round-trip
        for (let a = byId.get(target); a; a = a.parent_id ? byId.get(a.parent_id) : undefined) if (a.id === id) return;
        setExpanded((prev) => new Set(prev).add(target)); // reveal the landing spot
      }
      setDropError("");
      movePage(id, { parent_id: target }).catch((error) => setDropError(String(error)));
    },
  }), [dragged, byId, setExpanded]);

  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");
  async function newPage(parentId: string | null) {
    setCreating(true);
    setCreateError("");
    try {
      const result = await createPage({ parent_id: parentId });
      if (parentId) setExpanded((prev) => new Set(prev).add(parentId));
      onRoute("page:" + result.id);
    } catch (error) {
      setCreateError(String(error));
    } finally {
      setCreating(false);
    }
  }
  const rootPages = childrenOf.get(null) ?? [];
  const rootsOwn = splitArchived(rootPages.filter((p) => p.kind === "project" && !isSharedIn(p, meId)), starred);
  const openPage = (id: string) => onRoute("page:" + id);
  const renderRoot = (p: PageMeta) => (
    <PageNode
      key={p.id}
      p={p}
      depth={0}
      childrenOf={childrenOf}
      dbsOf={dbsOf}
      expanded={expanded}
      onToggle={onToggle}
      current={activePage}
      currentDb={activeDatabase}
      onOpenPage={openPage}
      onOpenDb={(id) => onRoute("db:" + id)}
      onNewChild={(id) => void newPage(id)}
      onStar={toggleStar}
      starred={starred}
      meId={meId}
    />
  );
  const section = (label: string, folded: boolean, setFolded: (f: (old: boolean) => boolean) => void) => (
    <div className={SECTION}>
      <FoldLabel folded={folded} onToggle={() => setFolded((f) => !f)}>{label}</FoldLabel>
    </div>
  );
  const pageRow = (p: PageMeta, extra: ReactNode, key: string, at?: string, count = 0) => {
    const active = p.id === activePage;
    return (
      <button
        type="button"
        key={key}
        id={`${key.split(":")[0]}-page-${p.id}`}
        onClick={() => openPage(p.id)}
        title={pathOf(p, byId) + (count ? ` · ${count} pages changed` : "")}
        className={`${row} group/row pl-[22px] ${active ? "bg-active-row font-medium text-ink" : "text-ink-muted hover:text-ink-soft"}`}
      >
        <span className={active ? "text-copper" : ""}>
          <EntityIcon icon={p.icon || p.plugin_icon} fallback={pageGlyph(p.kind, p.mark_role)} size={12} />
        </span>
        <span className="min-w-0 flex-1 truncate">{p.title || "Untitled"}</span>
        {extra}
        {at && <RecentAge iso={at} />}
      </button>
    );
  };
  const starredPages = [...starred].flatMap((id) => byId.get(id) ?? []);
  const shared = rootPages.filter((p) => isSharedIn(p, meId));
  return (
    <DragCtx.Provider value={drag}>
      <LiveCounts.Provider value={liveCounts}>
        <TreeCardsCtx.Provider value={treeCards}>
          <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-3 pb-3">
            <div id="working-now" className="flex shrink-0 flex-col">
              <WorkingNow board={board} presence={presence} shells={shells} onRoute={onRoute} onOpen={onOpen}
                onOpenTerminals={onOpenTerminals} />
            </div>
            {!!recents.length && (
              <>
                {section("RECENTLY MODIFIED", recentsFolded, setRecentsFolded)}
                {!recentsFolded && recents.slice(0, recentsOpen ? RECENTS_LONG : RECENTS_SHORT).map((r) => {
                  // a bulk edit collapses to its parent, labelled with the page count
                  const p = r.kind === "page" ? r.page : byId.get(r.parentId);
                  if (!p) return null;
                  const count = r.kind === "group" ? r.pages.length : 0;
                  return pageRow(p, <>
                    <LiveMarker id={p.id} />
                    {count > 0 && (
                      <span className="shrink-0 rounded-full bg-copper/15 px-1.5 text-[10px] font-medium text-copper">{count}</span>
                    )}
                  </>, `recent:${r.kind === "group" ? r.pages[0].id : p.id}`, r.kind === "page" ? p.updated_at : r.pages[0].updated_at, count);
                })}
                {!recentsFolded && recents.length > RECENTS_SHORT && (
                  <button type="button" className={`${row} pl-2 text-[12px] text-ink-muted/70 hover:text-ink-soft`}
                    onClick={() => onToggle(RECENTS_KEY)}>
                    <span className="w-[14px] shrink-0 text-[9px]">{recentsOpen ? "▾" : "▸"}</span>
                    {recentsOpen ? "Show less" : "Show more"}
                  </button>
                )}
              </>
            )}
            {starredPages.length > 0 && (
              <>
                {section("STARRED", starredFolded, setStarredFolded)}
                {!starredFolded && starredPages.map((p) => pageRow(p, (
                  <span
                    className="shrink-0 px-1 text-[11px] text-copper opacity-0 group-hover/row:opacity-100"
                    title="unstar"
                    onClick={(event) => {
                      event.stopPropagation();
                      toggleStar(p.id);
                    }}
                  >★</span>
                ), `starred:${p.id}`))}
              </>
            )}
            {section("PROJECTS", projectsFolded, setProjectsFolded)}
            {!projectsFolded && rootsOwn.normal.map(renderRoot)}
            {!projectsFolded && rootsOwn.archived.length > 0 && (
              <ArchivedFold parentKey="root" kids={rootsOwn.archived} depth={0} expanded={expanded} onToggle={onToggle} node={renderRoot} />
            )}
            {!projectsFolded && <NewChip label="New project" indent={26} onClick={() => onRoute("New project")} />}
            {shared.length > 0 && (
              <>
                {section("SHARED WITH ME", sharedFolded, setSharedFolded)}
                {!sharedFolded && shared.map(renderRoot)}
              </>
            )}
            <UnfiledZone>
              {section("UNFILED", unfiledFolded, setUnfiledFolded)}
              {/* a story with no project is triage too: drag it onto a project to file it */}
              {!unfiledFolded && rootPages.filter((p) => (p.kind === "page" || p.kind === "story") && !isSharedIn(p, meId)).map(renderRoot)}
              {!unfiledFolded && (
                <div className="flex shrink-0 flex-row flex-wrap items-center gap-1.5">
                  <NewChip id="new-page" label="New page" indent={26} disabled={creating} onClick={() => void newPage(null)} />
                  <NewChip label="Import" indent={9} onClick={() => onRoute("Import")} />
                </div>
              )}
            </UnfiledZone>
            {!!(createError || dropError) && <span className="text-xs text-blocked">{createError || dropError}</span>}
            {section("DATABASES", dbsFolded, setDbsFolded)}
            {!dbsFolded && looseDbs.map((d) => {
              const active = d.id === activeDatabase;
              return (
                <button
                  type="button"
                  key={d.id}
                  id={"sidebar-db-" + d.id}
                  onClick={() => onRoute("db:" + d.id)}
                  className={`${row} pl-[26px] pr-2 py-[7px] text-[13.5px] ${active ? "bg-active-row font-medium text-ink" : "text-ink-muted hover:text-ink-soft"}`}
                >
                  <span className={active ? "text-copper" : ""}><EntityIcon icon={d.icon} fallback="⌗" size={13} /></span>
                  <span className="min-w-0 flex-1 truncate">{d.name}</span>
                  <span className="text-[10.5px] text-ink-muted/60">{d.row_count || ""}</span>
                </button>
              );
            })}
            {!dbsFolded && <NewChip id="sidebar-new-database" label="New database" indent={26} onClick={() => onRoute("New database")} />}
          </div>
          <LiveFooter live={live} />
        </TreeCardsCtx.Provider>
      </LiveCounts.Provider>
    </DragCtx.Provider>
  );
}
