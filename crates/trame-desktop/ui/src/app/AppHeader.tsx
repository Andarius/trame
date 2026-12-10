// Adapted from Trame app/web/src/app/AppHeader.tsx (licenses/trame-MIT.txt).
import { useEffect, useRef, useState } from "react";
import type { DatabaseActions } from "../udb/DatabaseView";
import { Download, Plus, RefreshCw, Star } from "lucide-react";
import { ExpandIcon } from "../ui/icons";
import { deletePage, exportPage, listUdbIcons, syncNow, updateUdb, type BoardData, type PageMeta, type UdbMeta } from "../api";
import { Popover } from "../modals/modal-ui";
import { EntityIcon } from "../plugins/web-api-controls";
import type { HostRef } from "../reconciler";
import type { Rect } from "../reconciler/services";
import { appConfirm } from "../term/controls";
import { Button, SegToggle } from "../ui/ui";
import { Tip } from "../ui/Tip";
import { useStarred } from "./stored";
import { keysOf, showCombo } from "./keymap";
import { TopbarSlot } from "../sessions/topbar-slot";

export const tabs = ["board", "list", "graph", "timeline"];
const VIEW_TABS = tabs.map((v) => ({ value: v, id: `tab-${v}`, label: v[0].toUpperCase() + v.slice(1) }));

const hintOf = (id: string) => keysOf(id).map((k) => showCombo(k)).join(", ");
const crumbBtn = "flex max-w-[160px] items-center gap-1 hover:text-ink-soft";

function ancestors(pages: PageMeta[], start: string | null | undefined) {
  const byId = new Map(pages.map((p) => [p.id, p]));
  const out: PageMeta[] = [];
  for (let p = byId.get(start ?? ""), hops = 0; p && hops < 20; p = byId.get(p.parent_id ?? ""), hops++) out.unshift(p);
  return out;
}

function Crumbs({ trail, last, onOpenPage, children }: {
  trail: PageMeta[]; last: React.ReactNode; onOpenPage: (id: string) => void; children?: React.ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-center gap-1 text-[13px] text-ink-muted">
      {trail.map((c) => (
        <span key={c.id} className="flex items-center gap-1">
          <button type="button" className={crumbBtn} onClick={() => onOpenPage(c.id)}>
            <EntityIcon icon={c.icon} className="text-[11px]" size={14} />
            <span className="truncate">{c.title || "Untitled"}</span>
          </button>
          <span className="text-ink-muted/50">/</span>
        </span>
      ))}
      <span className="flex min-w-0 items-center gap-1 font-medium text-ink">{last}</span>
      {children}
    </div>
  );
}

function DatabaseTitle({ db, onRefresh }: { db: UdbMeta; onRefresh: () => void }) {
  const [picker, setPicker] = useState<{ anchor: Rect } | null>(null);
  const [icons, setIcons] = useState<string[]>([]);
  const button = useRef<HostRef>(null);
  const [name, setName] = useState(db.name);
  useEffect(() => setName(db.name), [db.name]);
  const save = (patch: { name?: string; icon?: string | null }) => void updateUdb(db.id, patch).then(onRefresh);
  return (
    <div className="flex items-center gap-1">
      <button id="db-icon" ref={button} type="button" aria-label="database icon" className="rounded-md p-1 text-[15px] leading-none hover:bg-panel"
        onClick={() => {
          const rect = button.current?.getBoundingClientRect();
          if (!rect) return;
          void listUdbIcons().then((r) => setIcons(Array.isArray(r) ? r : [])).catch(() => {});
          setPicker({ anchor: rect });
        }}>
        <EntityIcon icon={db.icon} fallback="⌗" className={db.icon ? "" : "text-ink-muted"} />
      </button>
      {picker && (
        <Popover anchor={picker.anchor} width={260} maxHeight={220} onClose={() => setPicker(null)}>
          <div className="flex flex-row flex-wrap gap-0.5">
            {["📊", "📌", "🗂️", "🧪", "🧾", "🚀", "📅", "💡", ...icons.slice(0, 96)].map((icon) => (
              <button key={icon} type="button" aria-label={icon} className="rounded p-1 hover:bg-hover"
                onClick={() => { setPicker(null); save({ icon }); }}>
                <EntityIcon icon={icon} />
              </button>
            ))}
            {db.icon && (
              <button type="button" className="w-full rounded px-2 py-1 text-left text-[11.5px] text-ink-muted hover:bg-hover"
                onClick={() => { setPicker(null); save({ icon: null }); }}>Remove icon</button>
            )}
          </div>
        </Popover>
      )}
      <input id="db-name" aria-label="Database name" value={name} onChange={(e) => setName(e.target.value)}
        className="w-[260px] rounded-md border border-transparent bg-transparent px-1 py-0.5 text-[15px] font-semibold text-ink hover:bg-panel/60 focus:border-chipline focus:bg-panel"
        onBlur={(e) => {
          const next = name.trim();
          if (next && next !== db.name) save({ name: next });
          else setName(db.name);
        }}
        onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} />
    </div>
  );
}

export function AppHeader({
  view,
  title,
  drawerOpen,
  database,
  onRoute,
  back,
  forward,
  refresh,
  onCreate,
  board,
  pages,
  dbs,
  workspace,
  onZen,
}: {
  view: string;
  title: string;
  drawerOpen: boolean;
  database?: DatabaseActions | null;
  onRoute: (name: string) => void;
  back: () => void;
  forward: () => void;
  refresh: () => void;
  onCreate: () => void;
  board: BoardData | null;
  pages: PageMeta[];
  dbs: UdbMeta[];
  workspace: string | null;
  onZen: () => void;
}) {
  const sessions = tabs.includes(view);
  const [message, setMessage] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [exportFlash, setExportFlash] = useState<string | null>(null);
  const { starred, toggleStar } = useStarred();
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const exportTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => { clearTimeout(timer.current); clearTimeout(exportTimer.current); }, []);
  async function sync() {
    if (syncing) return;
    setSyncing(true);
    let text: string;
    try {
      const result = await syncNow();
      refresh();
      text = `Synced · ${result ? (result.pulled || result.pushed ? `${result.pulled}↓ ${result.pushed}↑` : "up to date") : "offline"}`;
    } catch (e) {
      text = `Sync failed · ${e instanceof Error ? e.message : "error"}`;
    } finally {
      setSyncing(false);
    }
    setMessage(text);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setMessage(""), 2500);
  }
  const pageId = view.startsWith("page:") ? view.slice(5).split("#")[0] : null;
  const currentPage = pageId ? pages.find((p) => p.id === pageId) ?? null : null;
  const card = view.startsWith("card:") ? board?.sessions.find((x) => x.id === view.slice(5)) ?? null : null;
  const currentDb = view.startsWith("db:") ? dbs.find((d) => d.id === view.slice(3)) ?? null : null;
  const flash = (text: string | null, hold = 2600) => {
    clearTimeout(exportTimer.current);
    setExportFlash(text);
    if (text && hold) exportTimer.current = setTimeout(() => setExportFlash(null), hold);
  };
  function exportCurrent(id: string) {
    flash("Saving…", 0);
    exportPage(id).then((r) => (r.path ? flash("Saved ✓") : r.cancelled ? flash(null) : flash(r.error ?? "failed")), () => flash("failed"));
  }
  async function removePage(page: PageMeta) {
    const ok = await appConfirm(`Delete "${page.title || "Untitled"}" and everything inside it (sub-pages and attached databases)?`, "Delete");
    if (!ok) return;
    await deletePage(page.id);
    onRoute(page.parent_id ? "page:" + page.parent_id : "board");
    refresh();
  }
  const openPage = (id: string) => onRoute("page:" + id);
  const navBtn = "flex h-6 w-6 items-center justify-center rounded-md text-ink-muted hover:bg-hover";
  const outline = "shrink-0 whitespace-nowrap rounded-md border border-line px-2.5 py-1 text-[11.5px] text-ink-muted hover:text-ink-soft";
  return (
    <div
      className={`flex shrink-0 flex-row flex-wrap items-center gap-3 px-6 pt-3 ${sessions ? "pb-1.5" : "border-b border-line pb-3"}`}
    >
      <div className="-ml-2 flex shrink-0 flex-row">
        <Tip text={`Back (${hintOf("app.back")})`}>
          <button aria-label="Back" className={navBtn} onClick={back}>‹</button>
        </Tip>
        <Tip text={`Forward (${hintOf("app.forward")})`}>
          <button aria-label="Forward" className={navBtn} onClick={forward}>›</button>
        </Tip>
      </div>
      {workspace && (
        <span className="flex min-w-0 max-w-[180px] shrink-0 items-center gap-1 text-[13px] text-copper">
          <span className="truncate">{workspace}</span>
          <span className="text-ink-muted/50">›</span>
        </span>
      )}
      {card ? (
        <Crumbs
          trail={ancestors(pages, card.page_id)}
          onOpenPage={openPage}
          last={<>
            <EntityIcon icon={pages.find((x) => x.id === card.specs_page_id)?.icon} fallback="▦" className="text-[11px]" size={14} />
            <span className="truncate">{card.title}</span>
          </>}
        />
      ) : currentPage ? (
        <Crumbs
          trail={ancestors(pages, currentPage.parent_id)}
          onOpenPage={openPage}
          last={<>
            <EntityIcon icon={currentPage.icon} className="text-[11px]" size={14} />
            <span className="truncate">{currentPage.title || "Untitled"}</span>
          </>}
        >
          <Tip text={starred.has(currentPage.id) ? "unstar" : "star — pin this page in the sidebar"}>
            <button type="button" aria-label="Star page" className={`ml-1 shrink-0 hover:text-copper ${starred.has(currentPage.id) ? "text-copper" : "text-ink-muted/40"}`}
              onClick={() => toggleStar(currentPage.id)}>
              <Star size={14} strokeWidth={1.75} fill={starred.has(currentPage.id) ? "currentColor" : "none"} />
            </button>
          </Tip>
        </Crumbs>
      ) : currentDb ? (
        <DatabaseTitle db={currentDb} onRefresh={refresh} />
      ) : database ? (
        <button className="truncate text-[15px] font-semibold" onClick={database.rename}>
          ⌗　{title}
        </button>
      ) : (
        <span className="truncate text-[15px] font-semibold">{sessions ? "Sessions" : title}</span>
      )}
      {sessions && <SegToggle size="md" options={VIEW_TABS} value={view} onChange={onRoute} />}
      <div className="flex-1" />
      {sessions && (
        <Button id="import-claude" variant="ghost" className="px-2" title="Import sessions from Claude Code and Codex"
          onClick={() => onRoute("Import from Claude Code + Codex")}>
          <Download size={14} strokeWidth={1.75} />
          Import
        </Button>
      )}
      <TopbarSlot />
      <Button
        id="sync-now"
        variant="ghost"
        className="px-2"
        aria-busy={syncing}
        aria-label="Sync now"
        title={syncing ? "Syncing…" : "Sync now: pull teammates' changes and push yours to the hub"}
        onClick={() => void sync()}
      >
        <span className={syncing ? "inline-block animate-spin" : "inline-block"}><RefreshCw size={14} strokeWidth={1.75} /></span>
        {message && <span className="tabular-nums">{message}</span>}
      </Button>
      {currentPage && (
        <>
          <Tip text="Full screen — hide the sidebar and this bar">
            <button type="button" id="page-zen" aria-label="Full screen" className="flex shrink-0 items-center rounded-md border border-line px-2 py-[5px] text-ink-muted hover:text-ink-soft" onClick={onZen}>
              <ExpandIcon open={false} />
            </button>
          </Tip>
          <Button id="share-page" variant="ghost" className="px-2" onClick={() => onRoute("Share")}>Share</Button>
          <button type="button" id="page-export" className={outline} onClick={() => exportCurrent(currentPage.id)}>{exportFlash ?? "Export"}</button>
          <button type="button" id="page-delete" className="rounded-md border border-blocked/40 px-2.5 py-1 text-[11.5px] text-blocked/80 hover:bg-blocked/15 hover:text-blocked"
            onClick={() => void removePage(currentPage)}>Delete</button>
        </>
      )}
      {database && (
        <button type="button" id="db-delete" className="rounded-md border border-blocked/40 px-2.5 py-1 text-[11.5px] text-blocked/80 hover:bg-blocked/15 hover:text-blocked"
          onClick={database.remove}>Delete</button>
      )}
      {database?.addRow && (
        <Button id="udb-header-add-row" variant="primary" onClick={database.addRow}>
          <Plus size={14} strokeWidth={2} /> New row
        </Button>
      )}
      {sessions && (
        <Button variant="primary" onClick={onCreate}>
          <Plus size={14} strokeWidth={2} /> New session
        </Button>
      )}
    </div>
  );
}
