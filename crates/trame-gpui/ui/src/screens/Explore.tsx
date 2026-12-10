// Adapted from Trame app/web/src/app/Explore.tsx (licenses/trame-MIT.txt).
import { Layers } from "lucide-react";
import type { HostRef } from "../reconciler";
import { type MouseEvent, type ReactNode, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import {
  type BoardData,
  deleteReport,
  deleteReportFile,
  type FileHit,
  getReport,
  getReportFileContent,
  getReportFiles,
  getReports,
  getSettings,
  openInBrowser,
  patchSettings,
  type ReportMeta,
} from "../api";
import { publishExploreSidebar } from "./explore-sidebar";
import { Prose } from "../ui/ui";
import { WindowedRows, type WindowRow } from "../ui/WindowedRows";
import { SECTION_LABEL, EmptyState, timeAgo, useConfirmation, usePreference } from "./controls";
const decodeFolders = (raw: string) => new Set<string>(JSON.parse(raw));
const encodeFolders = (folders: Set<string>) => JSON.stringify([...folders]);
type Selected = {
  kind: "db" | "file";
  id?: string;
  path?: string;
  title: string;
  date?: string;
  html: string;
};

// pointer rest before a row's report is rendered ahead of the click
const WARM_DELAY_MS = 100;
const HOME_RE = /^\/home\/[^/]+\/|^\/Users\/[^/]+\//;
// section headers share the folder "collapsed" set under sentinel keys
const SEC_STARRED = "§starred";
const SEC_PUBLISHED = "§published";
const SEC_FILES = "§files";
// row heights at scale 1, until a chunk of rows has been laid out
const SECTION_ROW = 31;
const REPORT_ROW = 53;
const TITLE_LINE = 17;
const FOLDER_ROW = 24;
const FILE_ROW = 30;
const reportHeight = (title: string) => REPORT_ROW + TITLE_LINE * Math.max(0, Math.ceil(title.length / 30) - 1);

type FolderNode = {
  name: string;
  full: string;
  folders: FolderNode[];
  files: FileHit[];
  newest: string;
  count: number;
};

// the last lists and selection, so switching views and back shows them at once while they refresh
let kept: { reports: ReportMeta[]; files: FileHit[]; selected: Selected | null; selKey: string } | null = null;

export function resetExploreCache() {
  kept = null;
}

export function Explore({
  board,
  onOpenSettings,
  initialPath,
  onConsumed,
  onBack,
}: {
  board: BoardData;
  onOpenSettings?: () => void;
  initialPath?: string | null;
  onConsumed?: () => void;
  onBack?: () => void;
}) {
  const { confirm: appConfirm, overlay } = useConfirmation();
  const searchRef = useRef<HostRef>(null);
  const sidebarRef = useRef<HostRef>(null);
  const loadId = useRef(0);
  const previewId = useRef(0);
  const [error, setError] = useState("");
  const [reports, setReports] = useState<ReportMeta[]>(kept?.reports ?? []);
  const [files, setFiles] = useState<FileHit[]>(kept?.files ?? []);
  const [q, setQ] = useState("");
  const [selected, setSelected] = useState<Selected | null>(kept?.selected ?? null);
  const [selKey, setSelKey] = useState(kept?.selKey ?? "");
  useEffect(() => {
    kept = { reports, files, selected, selKey };
  }, [reports, files, selected, selKey]);
  const [multi, setMulti] = useState<Set<string>>(new Set()); // extra selKeys (ctrl/shift-click)
  const [refreshing, setRefreshing] = useState(false);
  const [starred, setStarred] = useState<string[]>([]);
  const [roots, setRoots] = useState<string[]>([]);
  // folder tree: collapsed dirs persist like a file explorer
  const [collapsed, setCollapsed] = usePreference(
    "trame:explore-collapsed",
    new Set<string>(),
    decodeFolders,
    encodeFolders,
  );
  const toggleFolder = (full: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      next.has(full) ? next.delete(full) : next.add(full);
      return next;
    });
  const [htmlFilter, setHtmlFilter] = useState<"smart" | "all">("smart");
  const [kindFilter, setKindFilter] = useState<"both" | "html" | "excalidraw">("both");
  const [kindMenu, setKindMenu] = useState(false);

  const load = (force = false, selectFirst = false) => {
    const id = ++loadId.current;
    setError("");
    setRefreshing(true);
    Promise.allSettled([
      getReports().then((list) => {
        if (id !== loadId.current || !Array.isArray(list)) return;
        setReports(list);
        if (selectFirst && !previewId.current && list.length) selectDb(list[0]);
      }),
      getReportFiles(force).then((f) => id === loadId.current && Array.isArray(f) && setFiles(f)),
      getSettings().then((s) => {
        if (id !== loadId.current) return;
        setStarred(s.starred ?? []);
        setHtmlFilter(s.htmlFilter ?? "smart");
        setRoots(s.paths ?? []);
      }),
    ]).then((results) => {
      if (id !== loadId.current) return;
      const failure = results.find((r) => r.status === "rejected");
      if (failure?.status === "rejected") setError(String(failure.reason));
      setRefreshing(false);
    });
  };
  // a revisit keeps what was open; only the first visit picks the first report
  const loadOnMount = useEffectEvent(() => load(false, !kept?.selected));
  useEffect(() => {
    loadOnMount();
  }, []);

  const toggleFilter = () => {
    const next = htmlFilter === "smart" ? "all" : "smart";
    setHtmlFilter(next);
    patchSettings({ htmlFilter: next })
      .then(() => load(true))
      .catch((e) => {
        setError(String(e));
        setHtmlFilter(htmlFilter);
      });
  };
  // one list for starred folders, files and reports (reports keyed "db:<id>")
  const toggleStar = (key: string) => {
    const next = starred.includes(key) ? starred.filter((d) => d !== key) : [...starred, key];
    setStarred(next);
    patchSettings({ starredPaths: next }).catch((e) => {
      setError(String(e));
      setStarred(starred);
    });
  };
  const ignoreFolder = async (dir: string) => {
    // warn only on first use — afterwards ⊘ applies immediately (undo lives in Settings)
    if (!localStorage.getItem("trame:ignore-warned")) {
      if (
        !(await appConfirm(
          `Ignore ${dir}?\n\nIgnored folders can be restored in Settings.\n(This warning is only shown once.)`,
          "Ignore",
        ))
      ) {
        return;
      }
      localStorage.setItem("trame:ignore-warned", "1");
    }
    getSettings()
      .then((s) => patchSettings({ ignorePaths: [...(s.ignore ?? []), dir] }))
      .then(() => load(true))
      .catch((e) => setError(String(e)));
  };

  // ctrl/⌘ toggles a row, shift extends from the current one (display order)
  const multiPick = (key: string, e?: MouseEvent) => {
    if (e?.ctrlKey || e?.metaKey) {
      setMulti((prev) => {
        const next = new Set(prev);
        if (selKey) next.add(selKey);
        next.has(key) ? next.delete(key) : next.add(key);
        return next;
      });
      return true;
    }
    if (e?.shiftKey && selKey) {
      const list = flatRef.current.map((f) => f.key);
      const [a, b] = [list.indexOf(selKey), list.indexOf(key)].sort((x, y) => x - y);
      if (a >= 0) {
        setMulti(new Set(list.slice(a, b + 1)));
        return true;
      }
    }
    setMulti(new Set());
    return false;
  };
  // the report under the pointer, rendered off screen so a click only swaps pictures
  const [warm, setWarm] = useState<(Selected & { key: string }) | null>(null);
  const warmed = useRef<(Selected & { key: string }) | null>(null);
  const warmTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const warmSeq = useRef(0);
  const warmUp = (key: string, load: () => Promise<Selected>) => {
    clearTimeout(warmTimer.current);
    if (warmed.current?.key === key || selKey === key) return;
    const seq = ++warmSeq.current;
    warmTimer.current = setTimeout(() => {
      load()
        .then((s) => {
          if (seq !== warmSeq.current) return;
          warmed.current = { ...s, key };
          setWarm(warmed.current);
        })
        .catch(() => {});
    }, WARM_DELAY_MS);
  };
  const warmedFor = (key: string): Selected | null => {
    clearTimeout(warmTimer.current);
    warmSeq.current++;
    const hit = warmed.current?.key === key ? warmed.current : null;
    warmed.current = null;
    setWarm(null);
    return hit;
  };
  const selectDb = (r: ReportMeta, e?: MouseEvent) => {
    if (multiPick(`db:${r.id}`, e)) return;
    const seq = ++previewId.current;
    // the previous preview stays until this one arrives, as on the web
    setSelKey(`db:${r.id}`);
    setError("");
    const hit = warmedFor(`db:${r.id}`);
    if (hit) return setSelected(hit);
    getReport(r.id)
      .then((full) => {
        if (seq === previewId.current)
          setSelected({ kind: "db", id: r.id, title: full.title, date: full.created_at, html: full.html });
      })
      .catch((e) => {
        if (seq === previewId.current) setError(String(e));
      });
  };
  const selectFile = (f: FileHit, e?: MouseEvent) => {
    if (multiPick(`file:${f.path}`, e)) return;
    const seq = ++previewId.current;
    setSelKey(`file:${f.path}`);
    setError("");
    const hit = warmedFor(`file:${f.path}`);
    if (hit) return setSelected(hit);
    getReportFileContent(f.path)
      .then((c) => {
        if (seq === previewId.current)
          setSelected({ kind: "file", path: f.path, title: f.name, date: f.mtime, html: c.html });
      })
      .catch((e) => {
        if (seq === previewId.current) setError(String(e));
      });
  };

  const warmReport = (r: ReportMeta) =>
    warmUp(`db:${r.id}`, () =>
      getReport(r.id).then((full) => ({ kind: "db", id: r.id, title: full.title, date: full.created_at, html: full.html })));
  const warmFile = (f: FileHit) =>
    warmUp(`file:${f.path}`, () =>
      getReportFileContent(f.path).then((c) => ({ kind: "file", path: f.path, title: f.name, date: f.mtime, html: c.html })));

  const openRequested = useEffectEvent((path: string) => {
    selectFile(files.find((f) => f.path === path) ?? { path, name: path.split("/").at(-1) ?? path, mtime: "" });
    onConsumed?.();
  });
  useEffect(() => {
    if (initialPath) openRequested(initialPath);
  }, [initialPath]);

  const needle = q.trim().toLowerCase();
  const shownReports = needle ? reports.filter((r) => r.title.toLowerCase().includes(needle)) : reports;
  const shownFiles = files.filter((f) => {
    if (needle && !f.path.toLowerCase().includes(needle)) return false;
    if (kindFilter === "both") return true;
    const isExcalidraw = f.name.endsWith(".excalidraw");
    return kindFilter === "excalidraw" ? isExcalidraw : !isExcalidraw;
  });

  const starredReports = shownReports.filter((r) => starred.includes(`db:${r.id}`));
  const starredFiles = shownFiles.filter((f) => starred.includes(f.path));

  // folder tree under the configured roots — single-child chains are merged
  // ("reports/2026"), starred folders pinned first, then freshest-first
  const tree = useMemo(() => {
    const nodes = new Map<string, FolderNode>();
    const ensure = (full: string, name: string): FolderNode => {
      let n = nodes.get(full);
      if (!n) {
        n = { name, full, folders: [], files: [], newest: "", count: 0 };
        nodes.set(full, n);
      }
      return n;
    };
    const tops: FolderNode[] = [];
    for (const f of shownFiles) {
      const dir = f.path.slice(0, f.path.lastIndexOf("/"));
      const root = roots.find((r) => dir === r || dir.startsWith(r + "/")) ?? dir;
      let cur = ensure(root, root.replace(HOME_RE, "~/"));
      if (!tops.includes(cur)) tops.push(cur);
      if (dir !== root) {
        let acc = root;
        for (const seg of dir.slice(root.length + 1).split("/")) {
          acc += "/" + seg;
          const child = ensure(acc, seg);
          if (!cur.folders.includes(child)) cur.folders.push(child);
          cur = child;
        }
      }
      cur.files.push(f);
    }
    const finish = (n: FolderNode): FolderNode => {
      // merge empty single-child folders into their parent's label
      while (n.files.length === 0 && n.folders.length === 1) {
        const only = n.folders[0];
        n = { ...only, name: `${n.name}/${only.name}` };
      }
      n.folders = n.folders.map(finish);
      n.count = n.files.length + n.folders.reduce((sum, c) => sum + c.count, 0);
      n.newest = [n.files[0]?.mtime ?? "", ...n.folders.map((c) => c.newest)].reduce((a, b) => (b > a ? b : a), "");
      n.folders.sort(
        (a, b) =>
          Number(starred.includes(b.full)) - Number(starred.includes(a.full)) || b.newest.localeCompare(a.newest),
      );
      return n;
    };
    return tops
      .map(finish)
      .sort(
        (a, b) =>
          Number(starred.includes(b.full)) - Number(starred.includes(a.full)) || b.newest.localeCompare(a.newest),
      );
  }, [shownFiles, starred, roots]);

  const allFolders = useMemo(() => {
    const out: string[] = [];
    const walk = (n: FolderNode) => {
      out.push(n.full);
      n.folders.forEach(walk);
    };
    tree.forEach(walk);
    return out;
  }, [tree]);
  const setAllFolders = (open: boolean) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      for (const f of allFolders) open ? next.delete(f) : next.add(f);
      return next;
    });

  // search forces every section and folder open
  const isActive = (key: string) => selKey === key || multi.has(key);
  const starOpen = !!needle || !collapsed.has(SEC_STARRED);
  const pubOpen = !!needle || !collapsed.has(SEC_PUBLISHED);
  const filesOpen = !!needle || !collapsed.has(SEC_FILES);

  // visible files in display order (search forces every folder open)
  const visibleFiles = useMemo(() => {
    const out: FileHit[] = [];
    if (!filesOpen) return out;
    const walk = (n: FolderNode) => {
      if (!needle && collapsed.has(n.full)) return;
      for (const c of n.folders) walk(c);
      out.push(...n.files);
    };
    for (const n of tree) walk(n);
    return out;
  }, [tree, collapsed, needle, filesOpen]);

  // ↑/↓ moves the selection through the visible list (reports then files, display order)
  const flat = [
    ...(pubOpen ? shownReports : []).map((r) => ({ key: `db:${r.id}`, sel: () => selectDb(r) })),
    ...visibleFiles.map((f) => ({ key: `file:${f.path}`, sel: () => selectFile(f) })),
  ];
  const flatRef = useRef(flat);
  flatRef.current = flat;
  const selKeyRef = useRef(selKey);
  selKeyRef.current = selKey;
  const onNavigate = (e: React.KeyboardEvent) => {
    if (e.key === "Delete" && !searchRef.current?.contains(e.target as unknown as HostRef)) {
      e.preventDefault();
      void deleteRef.current();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const list = flatRef.current;
    if (!list.length) return;
    e.preventDefault();
    const current = list.findIndex((item) => item.key === selKeyRef.current);
    const next = Math.max(0, Math.min(list.length - 1, current + (e.key === "ArrowDown" ? 1 : -1)));
    list[next].sel();
  };

  const openExternal = () => {
    if (!selected) return;
    const target =
      selected.kind === "db" ? `/report/${selected.id}` : `/report-file?path=${encodeURIComponent(selected.path!)}`;
    openInBrowser(target);
  };

  // current selection, one or many (ctrl/shift-click)
  const picked = multi.size ? [...multi] : selKey ? [selKey] : [];
  const pickedPaths = picked.filter((k) => k.startsWith("file:")).map((k) => k.slice(5));
  const pickedReports = picked.filter((k) => k.startsWith("db:")).map((k) => k.slice(3));

  // delete the selected file(s) (trash when available) and unpublish the selected
  // report(s) — button or Suppr key; a neighbor is selected after
  const deleteCurrent = async () => {
    const total = pickedPaths.length + pickedReports.length;
    if (!total) return;
    const what = total === 1 ? (selected?.title ?? picked[0]) : `${total} items`;
    const verb = pickedPaths.length ? "Delete" : "Unpublish";
    const note = pickedPaths.length ? "\n(files are moved to the system trash when available)" : "";
    if (!(await appConfirm(`${verb} ${what}?${note}`, verb))) return;
    const list = flatRef.current;
    const idx = list.findIndex((f) => f.key === selKeyRef.current);
    const gone = new Set(picked);
    const neighbor =
      list.slice(idx + 1).find((f) => !gone.has(f.key)) ??
      list
        .slice(0, idx)
        .reverse()
        .find((f) => !gone.has(f.key)) ??
      null;
    Promise.all([
      ...pickedPaths.map((p) => deleteReportFile(p).then((r) => r.ok)),
      ...pickedReports.map((id) => deleteReport(id).then((r) => r.ok)),
    ])
      .then((oks) => {
        // never fail silently — a stale server (404) would just leave the list unchanged
        if (!oks.every(Boolean)) return appConfirm(`${verb} failed.`, "OK");
        setMulti(new Set());
        if (neighbor) neighbor.sel();
        else {
          setSelected(null);
          setSelKey("");
        }
        load(true);
      })
      .catch(() => appConfirm(`${verb} failed.`, "OK"));
  };
  const deleteRef = useRef(deleteCurrent);
  deleteRef.current = deleteCurrent;

  const sectionLbl =
    "flex flex-row items-center gap-1 px-2 pb-1 pt-3 text-[10px] font-medium tracking-[0.7px] text-ink-muted/70";
  const sectionHeader = (key: string, label: string, open: boolean, count: number, extra?: ReactNode) => (
    <div className={sectionLbl}>
      <button
        type="button"
        onClick={() => toggleFolder(key)}
        className="flex flex-row items-center gap-1 hover:text-ink-soft"
      >
        <span className="w-[11px] text-[9px]">{open ? "▾" : "▸"}</span>
        {label}
        {!open && <span className="text-ink-muted/50">{count}</span>}
      </button>
      <span className="flex-1" />
      {open && extra}
    </div>
  );

  // one flat list: GPUI mounts only the chunks near the viewport
  const rows: WindowRow[] = [];
  const header = (key: string, label: string, open: boolean, count: number, extra?: ReactNode) =>
    rows.push({ key: `sec:${key}`, height: SECTION_ROW, render: () => sectionHeader(key, label, open, count, extra) });
  if (starredReports.length + starredFiles.length > 0)
    header(SEC_STARRED, "STARRED", starOpen, starredReports.length + starredFiles.length);
  // shortcuts: starred rows stay in their own section too, ↑↓ walks the sections below
  if (starOpen) {
    for (const r of starredReports)
      rows.push({
        key: `star:${r.id}`,
        height: reportHeight(r.title),
        render: () => (
          <ReportRow report={r} board={board} active={isActive(`db:${r.id}`)} isStarred onSelect={selectDb} onHover={warmReport} onStar={toggleStar} />
        ),
      });
    for (const f of starredFiles)
      rows.push({
        key: `star:${f.path}`,
        height: FILE_ROW,
        render: () => (
          <FileRow file={f} depth={0} active={isActive(`file:${f.path}`)} isStarred onSelect={selectFile} onHover={warmFile} onStar={toggleStar} />
        ),
      });
  }
  if (shownReports.length > 0) header(SEC_PUBLISHED, "PUBLISHED", pubOpen, shownReports.length);
  if (pubOpen)
    for (const r of shownReports)
      rows.push({
        key: `db:${r.id}`,
        height: reportHeight(r.title),
        render: () => (
          <ReportRow
            navKey={`db:${r.id}`}
            report={r}
            board={board}
            active={isActive(`db:${r.id}`)}
            isStarred={starred.includes(`db:${r.id}`)}
            onSelect={selectDb}
            onHover={warmReport}
            onStar={toggleStar}
          />
        ),
      });
  if (tree.length > 0)
    header(
      SEC_FILES,
      "FILES",
      filesOpen,
      shownFiles.length,
      <>
        <button
          type="button"
          onClick={() => setAllFolders(false)}
          className="tracking-normal hover:text-ink-soft"
          title="collapse all folders"
        >
          collapse all
        </button>
        <span className="text-ink-muted/40">·</span>
        <button
          type="button"
          onClick={() => setAllFolders(true)}
          className="tracking-normal hover:text-ink-soft"
          title="open all folders"
        >
          open all
        </button>
      </>,
    );
  // search forces every folder open
  const addFolder = (node: FolderNode, depth: number) => {
    const open = !!needle || !collapsed.has(node.full);
    rows.push({
      key: `dir:${node.full}`,
      height: FOLDER_ROW,
      render: () => (
        <FolderRow
          node={node}
          depth={depth}
          open={open}
          isStarred={starred.includes(node.full)}
          onToggle={toggleFolder}
          onStar={toggleStar}
          onIgnore={ignoreFolder}
        />
      ),
    });
    if (!open) return;
    for (const child of node.folders) addFolder(child, depth + 1);
    for (const f of node.files)
      rows.push({
        key: `file:${f.path}`,
        height: FILE_ROW,
        render: () => (
          <FileRow
            navKey={`file:${f.path}`}
            file={f}
            depth={depth}
            inset
            active={isActive(`file:${f.path}`)}
            isStarred={starred.includes(f.path)}
            onSelect={selectFile}
            onHover={warmFile}
            onStar={toggleStar}
          />
        ),
      });
  };
  if (filesOpen) for (const node of tree) addFolder(node, 0);

  const sidebar = (
      <div ref={sidebarRef} id="explore-sidebar" onKeyDown={onNavigate} className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 pb-3">
        {error && <span className="text-xs text-blocked">{error}</span>}
        {onBack && (
          <button
            type="button"
            onClick={onBack}
            className="mb-2 flex flex-row items-center gap-1.5 self-start rounded-md px-2 py-1 text-[11.5px] text-ink-muted transition-colors hover:bg-panel hover:text-ink-soft"
          >
            ← Retour à la page
          </button>
        )}
        <div className="mb-1 flex flex-row gap-1.5">
          <input
            id="explore-search"
            ref={searchRef}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search reports & files…  (↑↓ to browse)"
            className="min-w-0 flex-1 rounded-md border border-chipline bg-transparent px-2.5 py-1.5 text-xs text-ink outline-none placeholder:text-ink-faint hover:border-ink-faint/60 focus:border-copper/60"
          />
          <button
            type="button"
            onClick={toggleFilter}
            disabled={refreshing}
            title={
              htmlFilter === "smart"
                ? "smart: only self-contained reports (app/build html hidden) — click to show all"
                : "all: every html file — click to filter to reports only"
            }
            className={`flex flex-row h-[30px] items-center rounded-md border px-2 text-[10.5px] disabled:opacity-40 ${
              htmlFilter === "smart"
                ? "border-copper/50 text-copper"
                : "border-chipline text-ink-muted hover:text-ink-soft"
            }`}
          >
            {htmlFilter}
          </button>
          <div className="relative">
            <button
              type="button"
              onClick={() => setKindMenu((o) => !o)}
              title="Filter by file type"
              className={`flex flex-row h-[30px] items-center gap-1 rounded-md border px-2 text-[10.5px] ${
                kindFilter === "both"
                  ? "border-chipline text-ink-muted hover:text-ink-soft"
                  : "border-copper/50 text-copper"
              }`}
            >
              <Layers size={14} />
              {kindFilter === "both" ? "All" : kindFilter === "html" ? "HTML" : "Excal"}
              <span className="text-[8px]">▾</span>
            </button>
            {kindMenu && (
              <div className="absolute right-0 top-8 z-50 flex w-36 flex-col rounded-md border border-line bg-panel-modal p-1">
                <div className={`px-2 pb-1 pt-1 ${SECTION_LABEL}`}>FILE TYPE</div>
                {(
                  [
                    ["both", "All types"],
                    ["html", "HTML"],
                    ["excalidraw", "Excalidraw"],
                  ] as const
                ).map(([v, label]) => (
                  <button
                    key={v}
                    onClick={() => {
                      setKindFilter(v);
                      setKindMenu(false);
                    }}
                    className={`flex flex-row rounded px-2 py-1 text-xs ${kindFilter === v ? "bg-active-row" : ""}`}
                  >
                    <span className="flex-1">{label}</span>
                    {kindFilter === v && <span className="text-[11px] text-copper">✓</span>}
                  </button>
                ))}
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => load(true)}
            disabled={refreshing}
            title="Rescan folders"
            className="flex flex-row h-[30px] items-center rounded-md border border-chipline px-2 text-[13px] text-ink-muted hover:text-ink-soft disabled:opacity-40"
          >
            <span className={refreshing ? "inline-block animate-spin" : ""}>↻</span>
          </button>
        </div>
        <WindowedRows rows={rows} scroller={sidebarRef} />
        {files.length === 0 && (
          <Prose className="px-2 py-2 text-[11px] leading-relaxed text-ink-muted/80">
            No indexed files —
            <button
              type="button"
              className="text-ink-soft underline underline-offset-2 hover:text-copper"
              onClick={onOpenSettings}
            >
              configure folders
            </button>
            to search HTML reports and `.excalidraw` drawings on disk.
          </Prose>
        )}
        {reports.length === 0 && (
          <Prose className="px-2 py-2 text-[11px] leading-relaxed text-ink-muted/80">
            No published reports yet — ask Claude to use the `trame_report` MCP tool.
          </Prose>
        )}
      </div>
  );
  useEffect(() => {
    publishExploreSidebar(sidebar);
  });
  useEffect(() => () => publishExploreSidebar(null), []);

  return (
    <div id="explore" onKeyDown={onNavigate} className="flex flex-row min-h-0 flex-1">
      {overlay}
      <div className="relative flex min-w-0 flex-1 flex-col">
        {warm && (
          <div className="invisible pointer-events-none absolute inset-y-0 left-5 right-5 flex flex-col">
            <webview
              id="explore-warm"
              html={warm.html}
              kind={warm.path?.endsWith(".excalidraw") ? "excalidraw" : undefined}
              height="auto"
              className="min-h-0 flex-1 w-full rounded-lg"
            />
          </div>
        )}
        {selected ? (
          <>
            <div className="flex flex-row items-center gap-2.5 border-b border-line px-5 py-2.5">
              <span className="text-[12.5px] font-medium text-ink">{selected.title}</span>
              {selected.path && (
                <span className="max-w-[380px] truncate text-[10.5px] text-ink-muted" title={selected.path}>
                  {selected.path.replace(HOME_RE, "~/")}
                </span>
              )}
              {selected.date && <span className="text-[11px] text-ink-muted">{timeAgo(selected.date)}</span>}
              <span className="flex-1" />
              {picked.length > 0 && (
                <button
                  type="button"
                  className="text-[11.5px] text-ink-muted hover:text-blocked"
                  title="delete files / unpublish reports (Suppr) — ctrl/shift-click to select several"
                  onClick={deleteCurrent}
                >
                  {pickedPaths.length ? "🗑 Delete" : "⊘ Unpublish"}
                  {picked.length > 1 ? ` ${picked.length}` : ""}
                </button>
              )}
              <button
                type="button"
                className="text-[11.5px] text-ink-muted hover:text-ink-soft"
                onClick={openExternal}
              >
                ↗ Open in browser
              </button>
            </div>
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-5">
              <webview
                id="explore-preview"
                html={selected.html}
                kind={selected.path?.endsWith(".excalidraw") ? "excalidraw" : undefined}
                height="auto"
                className="min-h-0 flex-1 w-full rounded-lg"
              />
            </div>
          </>
        ) : (
          <EmptyState page>Select a report</EmptyState>
        )}
      </div>
    </div>
  );
}

// A folder's header in the FILES tree; its rows follow it in the flat list.
function FolderRow({
  node,
  depth,
  open,
  isStarred,
  onToggle,
  onStar,
  onIgnore,
}: {
  node: FolderNode;
  depth: number;
  open: boolean;
  isStarred: boolean;
  onToggle: (full: string) => void;
  onStar: (full: string) => void;
  onIgnore: (full: string) => void;
}) {
  // ml-2: the FILES section's inset
  return (
    <div
      className="group ml-2 flex flex-row items-center gap-1 rounded px-1 pb-0.5 pt-1.5"
      style={{ paddingLeft: 4 + depth * 12 }}
    >
      <button
        type="button"
        onClick={() => onToggle(node.full)}
        className="flex flex-row min-w-0 flex-1 items-center gap-1 text-left"
        title={node.full}
      >
        <span className="w-[11px] shrink-0 text-[9px] text-ink-muted/70">{open ? "▾" : "▸"}</span>
        <span className="min-w-0 truncate text-[10.5px] text-ink-muted/80">{node.name}</span>
        {!open && <span className="shrink-0 text-[9.5px] text-ink-muted/50">{node.count}</span>}
      </button>
      <StarButton on={isStarred} what="folder" onClick={() => onStar(node.full)} />
      <button
        type="button"
        onClick={() => onIgnore(node.full)}
        title="ignore this folder"
        className="text-[11px] leading-none text-ink-muted/40 hover:text-blocked"
      >
        ⊘
      </button>
    </div>
  );
}

// A published report or an on-disk file: click to preview, ★ to pin it in STARRED.
// navKey is the ↑↓ anchor — omitted on the STARRED copies so the keys stay unique.
function ReportRow({
  report,
  board,
  active,
  isStarred,
  navKey,
  onSelect,
  onHover,
  onStar,
}: {
  report: ReportMeta;
  board: BoardData;
  active: boolean;
  isStarred: boolean;
  navKey?: string;
  onSelect: (r: ReportMeta, e: MouseEvent) => void;
  onHover?: (r: ReportMeta) => void;
  onStar: (key: string) => void;
}) {
  const client = board.projects.find((c) => c.id === report.client_id);
  return (
    <div
      onMouseEnter={() => onHover?.(report)}
      className={`group flex flex-row items-center gap-1 rounded-lg pr-2 ${active ? "bg-active-row" : "hover:bg-hover"}`}
    >
      <button
        type="button"
        data-key={navKey}
        id={`explore-report-${report.id}`}
        onClick={(e) => onSelect(report, e)}
        className="flex min-w-0 flex-1 flex-col items-start gap-1 px-2.5 py-2 text-left"
      >
        <span className={`text-[12.5px] font-medium leading-snug ${active ? "" : "text-ink-soft"}`}>
          {report.title}
        </span>
        <span className="flex flex-row items-center gap-1.5">
          {client && (
            <span className="rounded bg-well px-1 text-[10px]" style={{ color: client.color ?? undefined }}>
              {client.name}
            </span>
          )}
          <span className="text-[10.5px] text-ink-muted">{timeAgo(report.created_at)}</span>
        </span>
      </button>
      <StarButton on={isStarred} what="report" onClick={() => onStar(`db:${report.id}`)} />
    </div>
  );
}

function FileRow({
  file,
  depth,
  inset,
  active,
  isStarred,
  navKey,
  onSelect,
  onHover,
  onStar,
}: {
  file: FileHit;
  depth: number;
  inset?: boolean;
  active: boolean;
  isStarred: boolean;
  navKey?: string;
  onSelect: (f: FileHit, e: MouseEvent) => void;
  onHover?: (f: FileHit) => void;
  onStar: (key: string) => void;
}) {
  return (
    <div
      onMouseEnter={() => onHover?.(file)}
      className={`group flex flex-row items-center gap-1 rounded-lg pr-2 ${inset ? "ml-2 " : ""}${active ? "bg-active-row" : "hover:bg-hover"}`}
      style={{ paddingLeft: 16 + depth * 12 }}
    >
      <button
        type="button"
        id={`explore-file-${file.path}`}
        data-key={navKey}
        onClick={(e) => onSelect(file, e)}
        className="flex flex-row min-w-0 flex-1 items-center gap-2 py-1.5 text-left"
      >
        <span
          className={`min-w-0 flex-1 truncate text-[12.5px] font-medium leading-snug ${active ? "" : "text-ink-soft"}`}
        >
          {file.name}
        </span>
        {file.mtime && <span className="shrink-0 text-[10px] text-ink-muted">{timeAgo(file.mtime)}</span>}
      </button>
      <StarButton on={isStarred} what="file" onClick={() => onStar(file.path)} />
    </div>
  );
}

function StarButton({ on, what, onClick }: { on: boolean; what: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={on ? "unstar" : `star — pin this ${what} on top`}
      className={`shrink-0 text-[11px] leading-none ${on ? "text-copper" : "text-ink-muted/40 "} hover:text-copper`}
    >
      ★
    </button>
  );
}
