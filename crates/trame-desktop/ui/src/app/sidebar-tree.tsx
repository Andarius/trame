// Adapted from Trame app/web/src/app/sidebar-tree.tsx at v0.37.0 (licenses/trame-MIT.txt).
import { createContext, type ReactNode, useContext, useState } from "react";
import type { PageMeta, Session, StatusDef, UdbMeta } from "../api";
import type { Live } from "../agents/presence";
import { EntityIcon, pageGlyph } from "../screens/controls";
import { PresenceDot } from "../term/controls";
import { LiveRing } from "../ui/icons";

// open cards per user story, for the sidebar tree
export type TreeCards = {
  byStory: Map<string, Session[]>;
  open: (id: string) => void;
  current: string | null;
  statuses: StatusDef[];
  live: Live[];
};
export const TreeCardsCtx = createContext<TreeCards>({
  byStory: new Map(), open: () => {}, current: null, statuses: [], live: [],
});

export type LiveCount = { working: number; waiting: number; own: boolean };
// live agents per page, rolled up the tree so a collapsed parent still shows them
export const LiveCounts = createContext<{ counts: Map<string, LiveCount>; motion: boolean }>({ counts: new Map(), motion: false });

// the page being dragged; drop targets read what it may land on
export type PageDrag = { id: string; kind: string } | null;
export const PAGE_DRAG = "application/x-trame-page";
export type DragState = { dragged: PageDrag; start: (drag: NonNullable<PageDrag>) => void; end: () => void; drop: (id: string, target: string | null) => void };
export const DragCtx = createContext<DragState>({ dragged: null, start: () => {}, end: () => {}, drop: () => {} });

export function LiveMarker({ id }: { id: string }) {
  const { counts, motion } = useContext(LiveCounts);
  const c = counts.get(id);
  if (!c) return null;
  return (
    <span className="ml-auto flex shrink-0 flex-row items-center gap-1.5 pl-1 font-mono text-[10.5px] font-semibold text-ink-soft">
      {c.working > 0 && (
        <span className="inline-flex flex-row items-center gap-1">
          {c.own
            ? <LiveRing spin={motion} />
            : <PresenceDot state="working" />}
          {(c.working > 1 || !c.own) && c.working}
        </span>
      )}
      {c.waiting > 0 && (
        <span className="inline-flex flex-row items-center gap-1">
          <PresenceDot state="waiting" />
          {(c.waiting > 1 || !c.own) && c.waiting}
        </span>
      )}
    </span>
  );
}

// A root page owned by another hub user reached us via a share. Ownerless pages count as mine.
export function isSharedIn(p: PageMeta, meId: string | null): boolean {
  return meId != null && p.owner_id != null && p.owner_id !== meId;
}

// archived stories leave the main list, starred ones ride on top
export const splitArchived = (kids: PageMeta[], starred: Set<string>) => ({
  normal: kids.filter((k) => k.status !== "archived").sort((a, b) => Number(starred.has(b.id)) - Number(starred.has(a.id))),
  archived: kids.filter((k) => k.status === "archived"),
});

// "Show more" on RECENTLY MODIFIED, parked in `expanded` like `archived:<parent>`
export const RECENTS_KEY = "recents:more";
export const RECENTS_SHORT = 5;
export const RECENTS_LONG = 20;

const statusColor = (statuses: StatusDef[], key: string) => statuses.find((s) => s.key === key)?.color ?? "#6b7280";
const statusLabel = (statuses: StatusDef[], key: string) => statuses.find((s) => s.key === key)?.label ?? key;

export type NodeProps = {
  p: PageMeta;
  depth: number;
  childrenOf: Map<string | null, PageMeta[]>;
  dbsOf: Map<string, UdbMeta[]>;
  expanded: Set<string>;
  onToggle: (id: string) => void;
  current: string | null;
  currentDb: string | null;
  onOpenPage: (id: string) => void;
  onOpenDb: (id: string) => void;
  onNewChild: (parentId: string) => void;
  onStar: (id: string) => void;
  starred: Set<string>;
  meId: string | null;
};

export function PageNode(props: NodeProps) {
  const { p, depth, childrenOf, dbsOf, expanded, onToggle, current, currentDb, onOpenPage, onOpenDb, onNewChild, onStar, starred, meId } = props;
  const allKids = childrenOf.get(p.id) ?? [];
  const { normal: kids, archived } = splitArchived(allKids, starred);
  const dbs = dbsOf.get(p.id) ?? [];
  const treeCards = useContext(TreeCardsCtx);
  const drag = useContext(DragCtx);
  const [over, setOver] = useState(false);
  const [hover, setHover] = useState(false);
  const cards = treeCards.byStory.get(p.id) ?? [];
  const hasKids = allKids.length + dbs.length + cards.length > 0;
  const open = expanded.has(p.id);
  const active = p.id === current;
  const sharedIn = isSharedIn(p, meId);
  const canDrag = (p.kind === "page" || p.kind === "story") && !sharedIn;
  // pages file under any node; stories only re-home across projects
  const canDrop = !sharedIn && !!drag.dragged && drag.dragged.id !== p.id && (p.kind === "project" || drag.dragged.kind === "page");
  const kidProps = { ...props, depth: depth + 1 };
  return (
    <>
      <div
        id={`tree-row-${p.id}`}
        draggable={canDrag}
        dragPreview={p.title || "Untitled"}
        className={`group/node flex min-w-0 shrink-0 flex-row items-center gap-1 rounded-md py-[5px] pr-1 text-left text-[13px] ${
          active ? "bg-active-row font-medium text-ink" : "text-ink-muted hover:text-ink-soft"
        }${over && canDrop ? " bg-copper/10 ring-1 ring-copper/40" : ""}${drag.dragged?.id === p.id ? " opacity-40" : ""}`}
        style={{ paddingLeft: 8 + depth * 14 }}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        onDragStart={(event) => {
          event.dataTransfer.setData(PAGE_DRAG, p.id);
          drag.start({ id: p.id, kind: p.kind });
        }}
        onDragEnd={drag.end}
        onDragEnter={canDrop ? () => setOver(true) : undefined}
        onDragLeave={canDrop ? () => setOver(false) : undefined}
        onDragOver={canDrop ? (event) => event.preventDefault() : undefined}
        onDrop={canDrop ? () => {
          setOver(false);
          drag.drop(drag.dragged!.id, p.id);
        } : undefined}
      >
        <button
          type="button"
          id={"expand-page-" + p.id}
          className={`w-[14px] shrink-0 text-[9px] ${hasKids ? "text-ink-muted/70 hover:text-ink" : "text-transparent"}`}
          onClick={() => hasKids && onToggle(p.id)}
        >
          {open ? "▾" : "▸"}
        </button>
        <button
          type="button"
          id={"page-tree-" + p.id}
          className="flex min-w-0 flex-1 flex-row items-center gap-1.5"
          onClick={() => onOpenPage(p.id)}
        >
          <span
            className={active && !(p.kind === "project" && p.color) ? "text-copper" : ""}
            style={p.kind === "project" && p.color ? { color: p.color } : undefined}
          >
            <EntityIcon icon={p.icon || p.plugin_icon} fallback={pageGlyph(p.kind, p.mark_role)} size={12} />
          </span>
          <span className={`min-w-0 truncate ${p.title ? "" : "italic text-ink-muted/60"}`}>{p.title || "Untitled"}</span>
          <LiveMarker id={p.id} />
        </button>
        {(hover || starred.has(p.id)) && (
          <>
        <button
          type="button"
          id={"star-" + p.id}
          className={`shrink-0 rounded px-1 text-[11px] hover:text-copper ${
            starred.has(p.id) ? "text-copper" : "text-ink-muted"
          }`}
          title={starred.has(p.id) ? "unstar" : "star — pin this page on top"}
          onClick={() => onStar(p.id)}
        >
          ★
        </button>
        {hover && <button
          type="button"
          id={"new-child-" + p.id}
          className="shrink-0 rounded px-1 text-[12px] text-ink-muted opacity-0 hover:text-ink group-hover/node:opacity-100"
          title="new sub-page"
          onClick={() => onNewChild(p.id)}
        >
          ＋
        </button>}
          </>
        )}
      </div>
      {open && cards.map((c) => {
        const on = treeCards.live.find(({ a }) => a.session_id === c.id);
        return (
          <button
            type="button"
            key={c.id}
            onClick={() => treeCards.open(c.id)}
            className={`flex min-w-0 shrink-0 flex-row items-center gap-1.5 rounded-md py-[5px] pr-1 text-left text-[13px] ${
              c.id === treeCards.current ? "bg-active-row font-medium text-ink" : "text-ink-muted hover:text-ink-soft"
            }`}
            style={{ paddingLeft: 8 + (depth + 1) * 14 + 14 }}
            title={`${c.title} — ${statusLabel(treeCards.statuses, c.status)}`}
          >
            <span className="text-[11px]">▦</span>
            <span className="min-w-0 flex-1 truncate">{c.title}</span>
            {on && <PresenceDot state={on.state} className="shrink-0" />}
            <span className="h-[6px] w-[6px] shrink-0 rounded-full" style={{ backgroundColor: statusColor(treeCards.statuses, c.status) }} />
          </button>
        );
      })}
      {open && dbs.map((d) => {
        const dbActive = d.id === currentDb;
        return (
          <button
            type="button"
            key={d.id}
            id={"sidebar-db-" + d.id}
            onClick={() => onOpenDb(d.id)}
            className={`flex min-w-0 shrink-0 flex-row items-center gap-1.5 rounded-md py-[5px] pr-2 text-left text-[13px] ${
              dbActive ? "bg-active-row font-medium text-ink" : "text-ink-muted hover:text-ink-soft"
            }`}
            style={{ paddingLeft: 8 + (depth + 1) * 14 + 14 }}
          >
            <span className={dbActive ? "text-copper" : ""}><EntityIcon icon={d.icon} fallback="⌗" size={12} /></span>
            <span className="min-w-0 flex-1 truncate">{d.name}</span>
            <span className="text-[10.5px] text-ink-muted/60">{d.row_count || ""}</span>
          </button>
        );
      })}
      {open && kids.map((k) => <PageNode key={k.id} {...kidProps} p={k} />)}
      {open && archived.length > 0 && (
        <ArchivedFold
          parentKey={p.id}
          kids={archived}
          depth={depth + 1}
          expanded={expanded}
          onToggle={onToggle}
          node={(k) => <PageNode key={k.id} {...kidProps} p={k} />}
        />
      )}
    </>
  );
}

// collapsed per-parent bucket for archived stories, persisted under `archived:<parent>`
export function ArchivedFold(
  { parentKey, kids, depth, expanded, onToggle, node }: {
    parentKey: string;
    kids: PageMeta[];
    depth: number;
    expanded: Set<string>;
    onToggle: (id: string) => void;
    node: (k: PageMeta) => ReactNode;
  },
) {
  const key = `archived:${parentKey}`;
  const open = expanded.has(key);
  return (
    <>
      <button
        type="button"
        className="flex shrink-0 flex-row items-center gap-1 rounded-md py-[5px] pr-1 text-left text-[12px] text-ink-muted/70 hover:text-ink-soft"
        style={{ paddingLeft: 8 + depth * 14 }}
        onClick={() => onToggle(key)}
      >
        <span className="w-[14px] shrink-0 text-[9px]">{open ? "▾" : "▸"}</span>
        Archived ({kids.length})
      </button>
      {open && <div className="flex shrink-0 flex-col gap-1 opacity-50">{kids.map(node)}</div>}
    </>
  );
}

// drop zone covering the whole UNFILED section: dropping a page here un-files it
export function UnfiledZone({ children }: { children: ReactNode }) {
  const drag = useContext(DragCtx);
  const [over, setOver] = useState(false);
  return (
    <div
      id="unfiled-zone"
      className={`flex shrink-0 flex-col gap-1 ${over && drag.dragged ? "rounded-md bg-copper/5 ring-1 ring-copper/30" : ""}`}
      onDragEnter={() => setOver(true)}
      onDragLeave={() => setOver(false)}
      onDragOver={(event) => event.preventDefault()}
      onDrop={() => {
        setOver(false);
        if (drag.dragged) drag.drop(drag.dragged.id, null);
      }}
    >
      {children}
    </div>
  );
}
