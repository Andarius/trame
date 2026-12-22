import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import {
  applyUpdate,
  type AppStatus,
  type BoardData,
  createPage,
  createUdb,
  exportPage,
  getBoard,
  getPlugins,
  getStatus,
  getUpdate,
  restartApp,
  importPage,
  type ClaudeSession,
  listUdbs,
  movePage,
  openInBrowser,
  type PageMeta,
  type PluginManifest,
  pollBoard,
  pollPages,
  refreshDue,
  type SearchHit,
  setStatus as apiSetStatus,
  type Session,
  type Status,
  type UdbMeta,
  type UpdateInfo,
} from "../api";
import { AgentsContext } from "../agents/agents";
import { closeWorkspaces, onWorkspaceNavigate, openWorkspace, save, setWorkspaces, workspaceKeys } from "./workspaces";
import { AgentSessions } from "../agents/AgentSessions";
import { RecentSession } from "../agents/RecentSession";
import { AgentView } from "../agents/AgentView";
import { BotsColumn } from "../agents/Bots";
import { BotsPane, useRunBot } from "../agents/BotsView";
import { ArtifactsColumn, ArtifactsPane } from "../artifacts/Artifacts";
import { cachedScan } from "../agents/scan";
import { Board } from "../sessions/Board";
import { Drawer, TOPBAR_SLOT } from "../sessions/Drawer";
import { Explore } from "./Explore";
import { Insights } from "./Insights";
import { Timeline } from "./Timeline";
import { Diagnostics } from "./Diagnostics";
import { List } from "../sessions/List";
import { filterSessionBoard, sortSessionBoard, type Sort } from "../sessions/SessionSort";
import { SessionBar } from "../sessions/SessionBar";
import { ImportClaudeModal } from "../modals/ImportClaudeModal";
import { DemoBanner, WelcomeCard } from "./Demo";
import { NewSessionModal, NewUdbModal } from "../modals/modals";
import { DbActions, HeaderTitle, PageActions } from "./AppHeader";
import { DEFAULT_SORT, DisplayMenu } from "./DisplayMenu";
import { Download, RefreshCw } from "lucide-react";
import { Palette } from "./Palette";
import { UsageBar } from "../term/UsageBar";
import { useAgentsPoll, useSelection, useStarred, useSync } from "./app-hooks";
import { SelectionBar, UpdateBanner, useRebuildPoll } from "./UpdateBanner";
import { Sidebar } from "./Sidebar";
import type { View } from "./view";
import { type TreeCards, TreeCardsCtx } from "./sidebar-tree";
import { ShareModal } from "../modals/ShareModal";
import { Page } from "../page/Page";
import { ClientView } from "../sessions/ClientView";
import { BOOL_CODEC, Button, SegToggle, useLocalStorage, appConfirm, ConfirmHost, enumCodec, ExpandIcon, setStatuses, statusStyle, EmptyState } from "../ui/ui";
import { focusBlock } from "../ui/due";
import { FRONTEND_PLUGINS, setEnabledPlugins, useCardFaces } from "../plugins";
import { hasTerm, queryValues, termOf, toggleTerm } from "../query";
import { DEFAULT_SETTINGS_PAGE, Settings, settingsSection, SettingsNav } from "./Settings";
import { DatabaseView } from "../udb/DatabaseTable";
import { buildClock } from "../build-info";
import { resumeInTerminals } from "../term/resume-cards";
import { TermCards } from "../term/TermCards";
import { ciState, ContextRing, FollowUpsPanel, PrLine, PrPanel, RunsPanel, SessionPanel, type Tool, type ToolButton, TOOLS, ToolStripe, useBranchPr, useLiveCwd, useWide } from "../term/AgentTools";
import { liveRuns, runsBySession, usePolledRuns } from "../term/children";
import { followUpsOf, openCount, useFollowStarted } from "../term/follow-ups";
import { CardIcon, ChecklistIcon, FolderIcon, PrIcon, RunsIcon } from "../ui/icons";
import { readStore } from "../ui/storage";
import { openLink } from "../term/open-link";
import { projectFolders } from "../term/NewTerminalDialog";
import { FIND_TERMINAL, openTerminal, restoreTerminals, setDockOpen, useTermDock, useTermSessions, watchPopouts } from "../term/term-api";
import { pressed } from "./keymap";
// d3-force/zoom only load when the graph tab opens
const Graph = lazy(() => import("../sessions/Graph"));
const TerminalDock = lazy(() => import("../term/TerminalDock"));

const post = (path: string, body: unknown) =>
  fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });


// a borderless header action: icon, optional label
const VIEW_TABS = (["board", "list", "graph", "timeline"] as const).map((v) => ({ value: v, label: v[0].toUpperCase() + v.slice(1) }));

export function App() {
  const params = new URLSearchParams(location.search);
  const [board, setBoard] = useState<BoardData | null>(null);
  const [status, setStatus] = useState<AppStatus | null>(null);
  const [view, setView] = useState<View>(() => {
    // a card link (or a legacy full-screen session link) opens the card view
    if (params.get("card") || (params.get("session") && params.get("full") !== "0")) return "card";
    const v = params.get("view") as View | null;
    if (v) return v;
    if (params.get("new") === "settings") return "settings"; // the old Settings modal link
    // bare entity links (?page=, ?db=, ...) imply their view
    if (params.get("page")) return "page";
    if (params.get("db")) return "database";
    if (params.get("client")) return "client";
    if (params.get("plugin")) return "plugin";
    return "board";
  });
  // zen = chrome-less view (no sidebar, no header) for reading/writing a page
  const [zen, setZen] = useState(params.get("zen") === "1");
  const [group, setGroup] = useState<"none" | "story" | "project">(() => {
    const g = params.get("group");
    return g === "story"
      ? "story"
      : g === "project"
      ? "project"
      : "none";
  });
  const [sessionSort, setSessionSort] = useState<Sort[]>(DEFAULT_SORT);
  // `nospecs=1` predates the query's no:specs
  const [sessionQuery, setSessionQuery] = useState(
    [params.get("q"), params.get("nospecs") === "1" && "no:specs"].filter(Boolean).join(" "),
  );
  const faces = useCardFaces();
  const sessionQueryValues = useMemo(() => board ? queryValues(board, faces) : {}, [board, faces]);
  const sortedBoard = useMemo(
    () => board ? sortSessionBoard(filterSessionBoard(board, sessionQuery, faces), sessionSort) : null,
    [board, sessionQuery, sessionSort, faces],
  );
  // a card's story/project/tag chip toggles the matching query term
  const chipTerm = (id: string) => {
    if (id.startsWith("tag:")) return termOf("tag", id.slice(4));
    const project = board?.projects.find((p) => p.id === id);
    const page = board?.pages.find((p) => p.id === id);
    return project || page?.kind === "project"
      ? termOf("project", project?.name ?? page?.title ?? id)
      : termOf("story", page?.title ?? id);
  };
  const toggleChip = (id: string) => setSessionQuery((q) => toggleTerm(q, chipTerm(id)));
  const chipActive = (id: string) => hasTerm(sessionQuery, chipTerm(id));
  // column order + the status set itself now live in the synced DB (board.statuses);
  // only "hide empty" stays a per-device preference.
  const [dense, setDense] = useLocalStorage("trame:denseBoard", false, BOOL_CODEC);
  const [hideEmpty, setHideEmpty] = useLocalStorage("trame:hideEmpty", false, BOOL_CODEC);
  const [welcomeHidden, setWelcomeHidden] = useLocalStorage("trame:welcomeHidden", false, BOOL_CODEC);
  const [modal, setModal] = useState<
    | "session"
    | "udb"
    | "import"
    | null
  >(
    (params.get("new") === "settings" ? null : params.get("new") as "session" | "udb" | "import" | null) ??
      null,
  );
  // the side panel only; a full session is the card view (cardId)
  const [openId, setOpenId] = useState<string | null>(params.get("full") === "0" ? params.get("session") : null);
  // the Terminals view's card: an id, "plain" for shells opened for no card, null to pick the first
  const [termSel, setTermSel] = useState<string | null>(params.get("term"));
  const [recentPick, setRecentPick] = useState<ClaudeSession | null>(null); // the past session clicked in Recent
  // the Bots view's selection: null for All bots, "new", "run:<id>", else a bot id
  const [botSel, setBotSel] = useState<string | null>(params.get("bot"));
  // the Artifacts view's artifact; null shows the newest
  const [artifactSel, setArtifactSel] = useState<string | null>(params.get("artifact"));
  // bots lived in the Agents view ("bots", "bot:<id>"); their old links land in the Bots view
  useEffect(() => {
    if (view !== "terminals" || !(termSel === "bots" || termSel?.startsWith("bot:"))) return;
    setBotSel(termSel === "bots" ? null : termSel.slice("bot:".length));
    setTermSel(null);
    setView("bots");
  }, [view, termSel]);
  // AI Sessions lives on as Agents → All sessions; its old links land there
  useEffect(() => {
    if (view !== "agents") return;
    setTermSel("history");
    setView("terminals");
  }, [view]);
  // the tool window open right of the terminals ("" none); the card details were the only one, under trame:termDetails
  const [termTool, setTermTool] = useLocalStorage<Tool | "">(
    "trame:termTool",
    readStore("trame:termDetails") === "0" ? "" : "card",
    enumCodec(["", ...TOOLS] as const),
  );
  // beside the terminal when pinned or on a wide window, else slid over it until a click in the terminal
  const [toolPinned, setToolPinned] = useLocalStorage("trame:termToolPinned", false, BOOL_CODEC);
  const wide = useWide();
  const toolDocked = toolPinned || wide;
  const termToolsRef = useRef<HTMLDivElement>(null);
  const [cardId, setCardId] = useState<string | null>(
    params.get("card") ?? (params.get("full") !== "0" ? params.get("session") : null),
  );
  // double-click in the Sessions list opens the drawer already expanded; mirrored
  // to the URL so a refresh restores it. A session link WITHOUT &full defaults to
  // the full ticket (a direct link means "show me this session") — only an
  // explicit full=0 (written when collapsing in-app) keeps the side panel.
  const [drawerFull, setDrawerFull] = useState(false);
  // ctrl/⌘ held on the click that navigates: open that location in a new tab instead
  const modClick = useRef(false);
  useEffect(() => {
    const mark = (e: MouseEvent) => {
      modClick.current = e.ctrlKey || e.metaKey;
      setTimeout(() => (modClick.current = false)); // only the handlers of this very click
    };
    addEventListener("click", mark, true);
    return () => removeEventListener("click", mark, true);
  }, []);
  const inNewTab = (params: Record<string, string>) => {
    if (!modClick.current) return false;
    modClick.current = false;
    const u = new URL(location.pathname, location.origin);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    // the desktop webview has no window.open: the system browser gets it
    if (!globalThis.open?.(u, "_blank")) openInBrowser(u.href);
    return true;
  };
  // ctrl/⌘ on a card: a new workspace, not a browser tab
  const inWorkspace = (card: string, search: string, name?: string) => {
    if (!modClick.current) return false;
    modClick.current = false;
    openWorkspace(card, search, name);
    return true;
  };
  const openSession = (id: string, full = false) => {
    if (inWorkspace(id, `?view=card&card=${encodeURIComponent(id)}`)) return;
    setDrawerFull(false);
    if (full) {
      // a session opens as its own view, inside the app chrome like a page
      setOpenId(null);
      setCardId(id);
      setView("card");
    } else setOpenId(id);
  };
  const [exploreEpoch, setExploreEpoch] = useState(0); // bump to rescan files after settings change
  const agentsCtx = useAgentsPoll(exploreEpoch);
  const [exploreTarget, setExploreTarget] = useState<string | null>(null); // report path to pre-open in Explore
  const [exploreReturn, setExploreReturn] = useState<string | null>(null); // page id to go back to from Explore
  const [udbs, setUdbs] = useState<UdbMeta[]>([]);
  const [pages, setPages] = useState<PageMeta[]>([]);
  const [dbId, setDbId] = useState<string | null>(params.get("db"));
  const [pageId, setPageId] = useState<string | null>(params.get("page"));
  const [clientId, setClientId] = useState<string | null>(params.get("client"));
  const [plugins, setPlugins] = useState<PluginManifest[]>([]);
  const [pluginId, setPluginId] = useState<string | null>(params.get("plugin"));
  // Settings is a view with pages, each change saved as it is made; Ctrl/Cmd+, opens it with its search focused
  const [settingsPage, setSettingsPage] = useState(() => settingsSection(params.get("section")));
  const [settingsSearch, setSettingsSearch] = useState(0);
  const openSettings = (section: string = DEFAULT_SETTINGS_PAGE) => {
    setSettingsPage(section);
    setView("settings");
  };
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (!pressed("app.settings", e)) return;
      e.preventDefault();
      setView("settings");
      setSettingsSearch((n) => n + 1);
    };
    addEventListener("keydown", h);
    return () => removeEventListener("keydown", h);
  }, []);
  // a plugin's settings opened from elsewhere than its panel (openPluginSettings)
  useEffect(() => {
    const h = (e: Event) => openSettings(`plugin:${(e as CustomEvent<string>).detail}`);
    addEventListener("trame:plugin-settings", h);
    return () => removeEventListener("trame:plugin-settings", h);
  }, []);
  const [udbEpoch, setUdbEpoch] = useState(0); // bump to refetch the open database view
  const [dbReadOnly, setDbReadOnly] = useState(false); // active db tab is a read-only summary view
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  const [updateState, setUpdateState] = useState<"idle" | "busy" | "done">(
    "idle",
  );
  const [updateDismissed, setUpdateDismissed] = useState(false);
  const [updateError, setUpdateError] = useState<string>();
  // "terms": Ctrl+Shift+P lists only the open terminals
  const [paletteOpen, setPaletteOpen] = useState<false | "all" | "terms">(false);
  const [shareFlash, setShareFlash] = useState<string | null>(null); // transient Export-button label
  const [sharePageId, setSharePageId] = useState<string | null>(null); // ShareModal target
  const shareFlashTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const termDock = useTermDock();
  // the restored layout must not switch views at launch
  const restored = useRef(false);
  useEffect(() => {
    void restoreTerminals().finally(() => {
      setDockOpen(false);
      restored.current = true;
    });
    return watchPopouts();
  }, []);
  // Ctrl/Cmd+Shift+\\ hides or shows the tool window right of the terminals
  const toggleTool = useRef(() => {});
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (pressed("app.details", e)) {
        e.preventDefault();
        toggleTool.current();
      }
    };
    addEventListener("keydown", h);
    return () => removeEventListener("keydown", h);
  }, []);

  // Ctrl/Cmd+\\ hides or shows the sidebar column (Ctrl+B is bold in the editor)
  const [sidebarHidden, setSidebarHidden] = useLocalStorage("trame:sidebarHidden", false, BOOL_CODEC);
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (pressed("app.sidebar", e)) {
        e.preventDefault();
        setSidebarHidden((v) => !v);
      }
    };
    addEventListener("keydown", h);
    return () => removeEventListener("keydown", h);
  }, [setSidebarHidden]);

  // Ctrl/Cmd+P — Notion-style quick find (preventDefault beats the print dialog); with Shift, terminals only
  useEffect(() => {
    const toggle = (mode: "all" | "terms") => setPaletteOpen((v) => (v === mode ? false : mode));
    const h = (e: KeyboardEvent) => {
      const mode = pressed("app.findTerminal", e) ? "terms" : pressed("app.find", e) ? "all" : null;
      if (mode) {
        e.preventDefault();
        toggle(mode);
      }
    };
    // the shell keeps its keys, so the dock relays Ctrl+Shift+P as this event
    const fromShell = () => toggle("terms");
    addEventListener("keydown", h);
    addEventListener(FIND_TERMINAL, fromShell);
    return () => {
      removeEventListener("keydown", h);
      removeEventListener(FIND_TERMINAL, fromShell);
    };
  }, []);

  // Ctrl/Cmd+R and F5 reload the desktop window (WebKitGTK has no reload shortcut)
  useEffect(() => {
    if (!status?.desktop) return;
    const h = (e: KeyboardEvent) => {
      if (pressed("app.reload", e)) {
        e.preventDefault();
        location.reload();
      }
    };
    addEventListener("keydown", h);
    return () => removeEventListener("keydown", h);
  }, [status?.desktop]);

  const onPalettePick = (h: SearchHit) => {
    setPaletteOpen(false);
    if (h.kind === "session") openSession(h.id);
    else if (h.kind === "client") openClient(h.id);
    else if (h.kind === "database") openDb(h.id);
    else openPage(h.id);
  };

  // keep state identity when a poll returns unchanged data, so re-renders only happen on real changes
  const keepSame = <T,>(next: T) => (prev: T | null): T =>
    prev !== null && JSON.stringify(prev) === JSON.stringify(next)
      ? prev
      : next;
  const refresh = () => {
    pollBoard().then((b) => {
      if (!b) return;
      setBoard(keepSame(b));
      setStatuses(b.statuses); // keep the status registry (labels/colors) in sync with the board
    }).catch(() => {});
    getStatus().then((s) => setStatus(keepSame(s))).catch(() => {});
    listUdbs().then((d) => Array.isArray(d) && setUdbs(keepSame(d))).catch(
      () => {},
    );
    // a page changed (here or by an agent): its todos may be due
    pollPages().then((d) => Array.isArray(d) && (setPages(keepSame(d)), refreshDue())).catch(
      () => {},
    );
    getPlugins().then((p) => {
      if (!Array.isArray(p)) return;
      setPlugins(keepSame(p));
      setEnabledPlugins(p.filter((x) => x.enabled).map((x) => x.id));
    }).catch(() => {});
  };

  // multi-select on the sessions views (board + list): checkboxes fill `selected`,
  // a floating bar bulk-deletes. Cleared on view change, Escape, and after delete.
  const { selected, setSelected, toggleSelected, selectMany, deleteSelected } = useSelection(view, refresh);

  // "Sync now" is otherwise silent when nothing moves (0↓0↑) — flash the result so it reads as alive
  const { syncing, syncFlash, doSync } = useSync(refresh);
  // a location (view + the entity it shows) is a browser-history entry; filters and the
  // drawer only rewrite the current one
  const locKey = (
    v: View,
    ids: {
      page?: string | null;
      db?: string | null;
      client?: string | null;
      plugin?: string | null;
      card?: string | null;
      term?: string | null;
      bot?: string | null;
      artifact?: string | null;
    },
  ) =>
    [v, v === "page" ? ids.page : "", v === "database" ? ids.db : "", v === "client" ? ids.client : "",
      v === "plugin" ? ids.plugin : "", v === "card" ? ids.card : "", v === "terminals" ? ids.term : "", v === "bots" ? ids.bot : "",
      v === "artifacts" ? ids.artifact : ""].join("|");
  const lastLoc = useRef(
    locKey(view, { page: pageId, db: dbId, client: clientId, plugin: pluginId, card: cardId, term: termSel, bot: botSel, artifact: artifactSel }),
  );
  // the last place outside the Agents view, where Ctrl+` returns
  const away = useRef<string | null>(null);
  // mirror the navigational state into the URL so a refresh/reload restores it
  useEffect(() => {
    const u = new URL(location.href);
    const p = u.searchParams;
    const put = (
      k: string,
      v: string | null,
    ) => (v ? p.set(k, v) : p.delete(k));
    put("view", view === "board" ? null : view); // board is the default, keep it out
    put("page", view === "page" ? pageId : null);
    put("db", view === "database" ? dbId : null);
    put("client", view === "client" ? clientId : null);
    put("plugin", view === "plugin" ? pluginId : null);
    put("card", view === "card" ? cardId : null);
    put("term", view === "terminals" ? termSel : null);
    put("bot", view === "bots" ? botSel : null);
    put("artifact", view === "artifacts" ? artifactSel : null);
    put("section", view === "settings" && settingsPage !== DEFAULT_SETTINGS_PAGE ? settingsPage : null);
    put("session", openId);
    put("full", openId ? (drawerFull ? "1" : "0") : null);
    put("group", group === "none" ? null : group);
    put("story", null);
    put("nospecs", null);
    put("q", sessionQuery.trim() || null);
    put("zen", zen ? "1" : null);
    if (view !== "terminals") away.current = u.search;
    const k = locKey(view, {
      page: pageId,
      db: dbId,
      client: clientId,
      plugin: pluginId,
      card: cardId,
      term: termSel,
      bot: botSel,
      artifact: artifactSel,
    });
    if (k !== lastLoc.current) {
      lastLoc.current = k;
      history.pushState(null, "", u);
    } else history.replaceState(null, "", u);
    setWorkspaces((s) => save(s, u.search)); // the active workspace keeps where it is
  }, [view, pageId, dbId, clientId, pluginId, cardId, termSel, botSel, artifactSel, settingsPage, openId, drawerFull, group, sessionQuery, zen]);
  // Browser Back from the full-screen ticket returns to the view behind it (the
  // board for a direct link) instead of leaving the app: the underlying view is
  // written as its own history entry beneath the ticket, and popstate closes it.
  // a `&block=<id>` link (tramecli due) rings that todo once its page renders
  useEffect(() => {
    const block = new URLSearchParams(location.search).get("block");
    if (block) focusBlock(block);
  }, []);
  // show a place written in a URL query: Back/Forward, and switching workspace
  const applyLocation = (q: URLSearchParams) => {
    const v = (q.get("view") as View | null) ??
      (q.get("card") ? "card" : q.get("page") ? "page" : q.get("db") ? "database" : q.get("client") ? "client" : q.get("plugin") ? "plugin" : "board");
    lastLoc.current = locKey(v, {
      page: q.get("page"),
      db: q.get("db"),
      client: q.get("client"),
      plugin: q.get("plugin"),
      card: q.get("card"),
      term: q.get("term"),
      bot: q.get("bot"),
      artifact: q.get("artifact"),
    });
    setView(v);
    if (v === "page") setPageId(q.get("page"));
    if (v === "database") setDbId(q.get("db"));
    if (v === "client") setClientId(q.get("client"));
    if (v === "plugin") setPluginId(q.get("plugin"));
    if (v === "card") setCardId(q.get("card"));
    if (v === "terminals") setTermSel(q.get("term"));
    if (v === "bots") setBotSel(q.get("bot"));
    if (v === "artifacts") setArtifactSel(q.get("artifact"));
    if (v === "settings") setSettingsPage(settingsSection(q.get("section")));
    setOpenId(q.get("session"));
    setDrawerFull(false);
    // a board link (trame://board, trame://view) carries its query and grouping
    if (q.has("q")) setSessionQuery(q.get("q") ?? "");
    if (q.has("group")) {
      const g = q.get("group");
      setGroup(g === "story" || g === "project" ? g : "none");
    }
  };
  // a link opened from outside (trame://, tramecli open): its own tab, like a terminal's links
  useEffect(() => {
    const w = window as { __trameOpen?: (query: string) => void };
    w.__trameOpen = (query) => openLink(`${location.origin}/?${query}`);
    return () => void delete w.__trameOpen;
  }, []);
  useEffect(() => {
    const off = onWorkspaceNavigate((search) => {
      const u = new URL(location.href);
      u.search = search;
      history.pushState(null, "", u);
      applyLocation(u.searchParams);
    });
    const keys = workspaceKeys();
    return () => {
      off();
      keys();
    };
  }, []);
  // a card marked done takes its workspace with it
  const doneCards = (board?.sessions ?? []).filter((x) => x.status === "done").map((x) => x.id).join(",");
  useEffect(() => {
    if (doneCards) closeWorkspaces(doneCards.split(","));
  }, [doneCards]);
  useEffect(() => {
    // Back/Forward: restore the location (and drawer) the entry was written with
    const onPop = () => applyLocation(new URLSearchParams(location.search));
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);
  useEffect(() => {
    if (!(openId && drawerFull)) return;
    const ticket = location.href;
    const under = new URL(ticket);
    under.searchParams.delete("session");
    under.searchParams.delete("full");
    history.replaceState(null, "", under);
    history.pushState(null, "", ticket);
  }, [openId, drawerFull]);
  // browser-tab title follows what's on screen (full session ticket > page/db/client/plugin view)
  useEffect(() => {
    const t = view === "card"
      ? board?.sessions.find((s) => s.id === cardId)?.title
      : view === "page"
      ? pages.find((p) => p.id === pageId)?.title
      : view === "database"
      ? udbs.find((d) => d.id === dbId)?.name
      : view === "client"
      ? board?.projects.find((c) => c.id === clientId)?.name ??
        pages.find((p) => p.id === clientId)?.title
      : view === "plugin"
      ? plugins.find((p) => p.id === pluginId)?.label
      : view === "diagnostics"
      ? "Diagnostics"
      : view === "bots"
      ? "Bots"
      : view === "artifacts"
      ? "Artifacts"
      : null;
    document.title = t ? `${t} — Trame` : "Trame";
  }, [view, pageId, dbId, clientId, pluginId, cardId, openId, drawerFull, board, pages, udbs, plugins]);
  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 5000);
    checkUpd();
    const u = setInterval(checkUpd, 30 * 60 * 1000);
    return () => {
      clearInterval(t);
      clearInterval(u);
    };
  }, []);

  useRebuildPoll(updateState === "busy" || !!update?.building, (u) => {
    setUpdate(u);
    if (u.applied) setUpdateState("done");
  });
  const checkUpd = (force = false) =>
    getUpdate(force).then((u) => {
      setUpdate(u);
      if (u.applied) setUpdateState("done");
    }).catch(() => {});

  const onUpdate = () => {
    if (!update || update.building) return;
    if (!update.canSelfUpdate) {
      openInBrowser(update.releaseUrl);
      return;
    }
    if (updateState === "done") {
      restartApp().catch(() => {});
      return;
    }
    if (updateState !== "idle") return;
    setUpdateState("busy");
    setUpdateError(undefined);
    applyUpdate().then((r) => {
      setUpdateState(r.ok ? "done" : "idle");
      setUpdateError(r.error);
    }).catch(() => setUpdateState("idle"));
  };

  const onMove = (id: string, s: Status) => {
    setBoard((b) =>
      b
        ? {
          ...b,
          sessions: b.sessions.map((x) =>
            x.id === id ? { ...x, status: s } : x
          ),
        }
        : b
    );
    // a failed move leaves the server board as it was: a poll would answer 304 and keep the optimistic status
    apiSetStatus(id, s).then(refresh).catch(() => getBoard().then((b) => setBoard(b)).catch(() => {}));
  };
  const createSession = (s: Record<string, unknown>) =>
    post("/api/sessions", s).then(() => {
      setModal(null);
      refresh();
    });

  const openDb = (id: string) => {
    if (inNewTab({ view: "database", db: id })) return;
    setExploreReturn(null);
    setDbId(id);
    setView("database");
  };
  const openPage = (id: string) => {
    if (inNewTab({ view: "page", page: id })) return;
    setExploreReturn(null);
    setPageId(id);
    setView("page");
  };
  const openClient = (id: string) => {
    if (inNewTab({ view: "client", client: id })) return;
    setExploreReturn(null);
    setClientId(id);
    setView("client");
  };
  const openPlugin = (id: string) => {
    setExploreReturn(null);
    setPluginId(id);
    setView("plugin");
  };
  // Jump to Explore and pre-open a report file (e.g. from a folder block's "Explore" button),
  // remembering the page to return to.
  const openReport = (path: string) => {
    setExploreReturn(pageId);
    setExploreTarget(path);
    setView("explore");
  };
  const newProject = () =>
    createPage({ kind: "project" }).then((r) => {
      refresh();
      openPage(r.id);
    });
  const newPage = (parentId: string | null) =>
    createPage({ parent_id: parentId }).then((r) => {
      refresh();
      openPage(r.id);
    });
  // sidebar drag-and-drop: re-file a page under a project (null = unfile)
  const movePageTo = (id: string, parentId: string | null) =>
    movePage(id, { parent_id: parentId }).then(refresh).catch((e) =>
      appConfirm(`Move failed: ${e?.message ?? "unknown error"}`, "OK")
    );

  // Export the page subtree to a bundle file; flash the outcome on the button.
  const flashShare = (msg: string | null, hold = 2600) => {
    clearTimeout(shareFlashTimer.current);
    setShareFlash(msg);
    if (msg) {
      shareFlashTimer.current = setTimeout(() => setShareFlash(null), hold);
    }
  };
  const sharePage = (id: string) => {
    flashShare("Saving…", 0);
    exportPage(id).then((r) => {
      if (r.path) flashShare("Saved ✓");
      else if (r.cancelled) flashShare(null);
      else flashShare(r.error ?? "failed");
    }).catch(() => flashShare("failed"));
  };
  // Import a bundle another Trame user sent; drop it at the top level, then open it.
  const importPageFile = () =>
    importPage(null).then((r) => {
      if (r.id) {
        refresh();
        openPage(r.id);
      } else if (r.error) {
        appConfirm(`Import failed: ${r.error}`, "OK");
      }
    }).catch(() => appConfirm("Import failed.", "OK"));
  useEffect(() => () => clearTimeout(shareFlashTimer.current), []);
  const newDb = () => setModal("udb");
  const currentDb = view === "database"
    ? udbs.find((d) => d.id === dbId) ?? null
    : null;

  const currentPage = view === "page"
    ? pages.find((p) => p.id === pageId) ?? null
    : null;

  const cardSession = view === "card" ? board?.sessions.find((x) => x.id === cardId) ?? null : null;
  // the card view's breadcrumb: its story and the story's ancestors
  const cardCrumbs = useMemo(() => {
    if (!cardSession?.page_id) return [];
    const byId = new Map(pages.map((p) => [p.id, p]));
    const out: PageMeta[] = [];
    for (let p = byId.get(cardSession.page_id); p; p = byId.get(p.parent_id ?? "")) out.unshift(p);
    return out;
  }, [cardSession, pages]);
  // open cards under their user story in the sidebar tree
  const treeCards = useMemo<TreeCards>(() => {
    const byStory = new Map<string, Session[]>();
    for (const x of board?.sessions ?? []) {
      if (!x.page_id || statusStyle(x.status).terminal) continue;
      byStory.set(x.page_id, [...(byStory.get(x.page_id) ?? []), x]);
    }
    return { byStory, open: (id) => openSession(id, true), current: view === "card" ? cardId : null };
  }, [board, view, cardId]);
  // the spec pages behind cards: storage, never shown as pages
  const specPageIds = useMemo(
    () => new Set((board?.sessions ?? []).map((x) => x.specs_page_id).filter(Boolean) as string[]),
    [board],
  );
  // an old link to a spec page opens its card (replacing the entry, not stacking it)
  useEffect(() => {
    if (view !== "page" || !pageId || !board) return;
    const owner = board.sessions.find((x) => x.specs_page_id === pageId);
    if (!owner) return;
    lastLoc.current = locKey("card", { card: owner.id });
    setCardId(owner.id);
    setView("card");
  }, [view, pageId, board]);
  // breadcrumb: ancestors of the open page (nearest last)
  const crumbs = useMemo(() => {
    if (!currentPage) return [];
    const byId = new Map(pages.map((p) => [p.id, p]));
    const out: PageMeta[] = [];
    for (
      let p = byId.get(currentPage.parent_id ?? "");
      p;
      p = byId.get(p.parent_id ?? "")
    ) out.unshift(p);
    return out;
  }, [currentPage, pages]);

  const isSessions = view === "board" || view === "list" || view === "graph" || view === "timeline";
  const terminals = view === "terminals";
  // Ctrl+` shows the Agents view (opening a home shell when there is none); from there, it goes back
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (!pressed("app.agents", e)) return;
      e.preventDefault();
      if (terminals && away.current !== null) {
        const u = new URL(location.href);
        u.search = away.current;
        history.pushState(null, "", u);
        applyLocation(u.searchParams);
      } else if (termDock.tabs.length === 0) void openTerminal({ cwd: null });
      else setDockOpen(true);
    };
    addEventListener("keydown", h);
    return () => removeEventListener("keydown", h);
  }, [termDock, terminals]);
  // no bottom dock: a shell opened or revealed from another view shows in the Agents view
  const shown = termDock.tabs.find((t) => t.id === termDock.active)?.focus ?? null;
  const shownCard = shown ? termDock.terms[shown]?.card ?? null : null;
  useEffect(() => {
    if (!termDock.open || !restored.current) return;
    setDockOpen(false);
    if (terminals || !shown) return;
    // a card's shell opens on its card, so the card can show on the right
    setTermSel(shownCard ?? `term:${shown}`);
    setOpenId(null);
    setView("terminals");
  }, [termDock.open, shown, shownCard, terminals]);
  // the sidebar column Explore and AI Sessions render their list into
  const [columnSlot, setColumnSlot] = useState<HTMLDivElement | null>(null);
  const pluginColumn = !!FRONTEND_PLUGINS.find((p) => p.id === pluginId)?.column;
  // Open in agent → Trame terminal lands here, on the card's shells
  const openTerminals = (card: string) => {
    setTermSel(card);
    setOpenId(null);
    setView("terminals");
  };
  // the Terminals view shows every shell ("all"), a card's, a project's without a card ("project:<id>"), or plain ones
  const termAll = termSel === "all";
  const termProject = termSel?.startsWith("project:") ? termSel.slice("project:".length) : null;
  // one shell, for an agent session running in it ("term:<id>")
  const termShell = termSel?.startsWith("term:") ? termSel.slice("term:".length) : null;
  // a past session ("recent:<transcript id>") or every one ("history"), over the shells
  const termHistory = termSel === "history";
  const termRecentId = termSel?.startsWith("recent:") ? termSel.slice("recent:".length) : null;
  // a run Trame owns in the agent view ("agent:<run id>")
  const termAgentId = termSel?.startsWith("agent:") ? termSel.slice("agent:".length) : null;
  // the Bots view's run, and the bot that started it (the column marks that bot)
  const botRunId = view === "bots" && botSel?.startsWith("run:") ? botSel.slice("run:".length) : null;
  const botOfRun = useRunBot(botRunId);
  const termRecent = termRecentId
    ? (recentPick?.claudeId === termRecentId ? recentPick : null) ??
      cachedScan(7)?.groups.flatMap((g) => g.sessions).find((s) => s.claudeId === termRecentId) ?? null
    : null;
  const termCard = termSel === "plain" || termAll || termProject || termShell || termHistory || termRecentId || termAgentId
    ? null
    : termSel ?? board?.sessions.find((s) => Object.values(termDock.terms).some((t) => t.card === s.id))?.id ?? null;
  const termSession = termCard ? board?.sessions.find((s) => s.id === termCard) ?? null : null;
  // the right stripe's tool windows: the card's details, and the follow-ups of the agent shown
  const termSessions = useTermSessions();
  const followStarted = useFollowStarted();
  const toolAgent = termShell ? termSessions.find((x) => x.term === termShell) ?? null : null;
  const toolCard = termSession ??
    (toolAgent
      ? board?.sessions.find((s) => s.id === termDock.terms[toolAgent.term]?.card || s.claude_id === toolAgent.id) ?? null
      : null);
  const toolCwd = useLiveCwd(terminals && toolAgent ? toolAgent.term : null, toolAgent ? termDock.terms[toolAgent.term]?.cwd ?? null : null);
  const toolPr = useBranchPr(terminals ? toolCwd : null);
  const toolRuns = runsBySession(usePolledRuns(toolAgent?.agent === "claude" ? [toolAgent.id] : []), toolAgent ? [toolAgent] : []);
  const ci = toolPr && ciState(toolPr);
  const tools: ToolButton[] = [
    ...(toolAgent
      ? [
        {
          id: "followups" as const,
          label: "the follow-ups",
          icon: <ChecklistIcon />,
          badge: openCount(followUpsOf(toolAgent, followStarted, termDock.terms, termSessions, (x) => !!x.waiting)),
        },
        { id: "runs" as const, label: "its runs", icon: <RunsIcon />, badge: liveRuns(toolRuns.get(toolAgent.id), toolAgent), tone: "bg-live/25 text-live" },
        { id: "pr" as const, label: "its PR and CI", icon: <PrIcon />, dot: ci ? ({ failed: "bg-blocked", running: "bg-wait", done: "bg-live" } as const)[ci] : undefined },
      ]
      : []),
    ...(toolCard && !openId ? [{ id: "card" as const, label: "the card's details", icon: <CardIcon /> }] : []),
    ...(toolAgent ? [{ id: "session" as const, label: "its session", icon: <FolderIcon /> }] : []),
  ];
  const prFooter = toolPr ? <PrLine pr={toolPr} /> : undefined;
  const shownTool = terminals && tools.some((t) => t.id === termTool) ? termTool || null : null;
  toggleTool.current = () => setTermTool(shownTool ? "" : tools[0]?.id ?? "");
  // slid over the terminal: a click back in the terminal hides it
  useEffect(() => {
    if (!shownTool || toolDocked) return;
    const h = (e: MouseEvent) => {
      const el = e.target as Element | null;
      if (el?.closest?.("[data-term-area]") && !termToolsRef.current?.contains(el)) setTermTool("");
    };
    addEventListener("mousedown", h, true);
    return () => removeEventListener("mousedown", h, true);
  }, [shownTool, toolDocked, setTermTool]);
  const currentClient = view === "client"
    ? board?.projects.find((c) => c.id === clientId) ?? null
    : null;
  const currentPlugin = view === "plugin"
    ? plugins.find((p) => p.id === pluginId) ?? null
    : null;
  const title = isSessions
    ? "Sessions"
    : view === "agents"
    ? "AI Sessions"
    : view === "database"
    ? currentDb?.name ?? "Database"
    : view === "client"
    ? currentClient?.name ?? "Client"
    : view === "plugin"
    ? currentPlugin?.label ?? "Plugin"
    : view === "insights"
    ? "Insights"
    : view === "diagnostics"
    ? "Diagnostics"
    : view === "settings"
    ? "Settings"
    : "Explore";

  // starred pages: per-browser shortcuts to deep pages (Soren → Weekly → …)
  const { starred, toggleStar } = useStarred();

  return (
    <AgentsContext.Provider value={agentsCtx}>
    <TreeCardsCtx.Provider value={treeCards}>
    <div className="flex h-full">
      {!zen && (
      <Sidebar
        view={view}
        starred={starred}
        toggleStar={toggleStar}
        onNav={(v) => {
          setExploreReturn(null);
          setView(v);
        }}
        status={status}
        onSettings={() => openSettings()}
        pages={pages.filter((x) => !specPageIds.has(x.id))}
        pageId={pageId}
        plugins={plugins}
        pluginId={pluginId}
        onOpenPlugin={openPlugin}
        onOpenPage={openPage}
        onNewPage={newPage}
        onNewProject={newProject}
        onImportPage={importPageFile}
        onMovePage={movePageTo}
        udbs={udbs}
        dbId={dbId}
        onOpenDb={openDb}
        onNewDb={newDb}
        update={update}
        updateState={updateState}
        onUpdate={onUpdate}
        board={board}
        onOpenSession={(id) => openSession(id)}
        onOpenTerminals={openTerminals}
        // a view's own list is its sidebar column: Terminals' cards, or a slot Explore / AI Sessions portal into
        column={terminals
          ? (
            <TermCards
              board={board}
              selected={termCard}
              selectedProject={termProject}
              all={termAll}
              selectedTerm={termShell}
              onSelectAll={() => setTermSel("all")}
              onSelectTerm={(id, name) => {
                const sel = `term:${id}`;
                if (!inWorkspace(sel, `?view=terminals&term=${encodeURIComponent(sel)}`, name)) setTermSel(sel);
              }}
              onSelect={(card) => {
                if (!card || !inWorkspace(card, `?view=terminals&term=${encodeURIComponent(card)}`)) setTermSel(card ?? "plain");
              }}
              onSelectProject={(p) => setTermSel(`project:${p}`)}
              recent={termRecentId}
              history={termHistory}
              onSelectRecent={(x) => {
                setRecentPick(x);
                setTermSel(`recent:${x.claudeId}`);
              }}
              onSelectHistory={() => setTermSel("history")}
              agentRun={termAgentId}
              onSelectAgent={(id) => setTermSel(`agent:${id}`)}
            />
          )
          : view === "bots"
          ? <BotsColumn selected={botRunId ? botOfRun : botSel} onSelect={setBotSel} />
          : view === "artifacts"
          ? <ArtifactsColumn selected={artifactSel} onSelect={setArtifactSel} />
          : view === "explore" || view === "agents" || (view === "plugin" && pluginColumn)
          ? <div ref={setColumnSlot} className="contents" />
          : view === "settings"
          ? <SettingsNav section={settingsPage} onSection={setSettingsPage} focusSearch={settingsSearch} version={update?.current} />
          : undefined}
        footer={terminals ? <UsageBar /> : undefined}
        wide={view === "explore"}
        bare={view === "insights" || (view === "plugin" && !pluginColumn)}
        hidden={sidebarHidden}
        onToggleHidden={() => setSidebarHidden((v) => !v)}
      />
      )}
      <main className="relative flex min-w-0 flex-1 flex-col">
        {status?.demo && <DemoBanner />}
        {zen && (
          <button
            type="button"
            onClick={() => setZen(false)}
            title="leave full screen"
            className="fixed right-3 top-3 z-30 flex items-center rounded-md border border-line bg-panel/80 px-1.5 py-1 text-ink-muted backdrop-blur transition-colors hover:text-ink"
          >
            <ExpandIcon open />
          </button>
        )}
        {!zen && !terminals && view !== "bots" && view !== "artifacts" && (
        <header className="flex flex-col gap-2 border-b border-line px-6 py-3">
          <div className="flex items-center gap-3">
            <HeaderTitle
              view={view}
              title={title}
              cardSession={cardSession}
              cardCrumbs={cardCrumbs}
              crumbs={crumbs}
              pages={pages}
              currentPage={currentPage}
              currentDb={currentDb}
              starred={starred}
              onToggleStar={toggleStar}
              onOpenPage={openPage}
              onRefresh={refresh}
              cards={board?.sessions}
            />
            {isSessions && (
              <SegToggle size="md" options={VIEW_TABS} value={view} onChange={setView} />
            )}
            <div className="flex-1" />
            {isSessions && (
              <Button variant="ghost" className="px-2" onClick={() => setModal("import")} title="Import sessions from Claude Code and Codex">
                <Download size={14} strokeWidth={1.75} />
                Import
              </Button>
            )}
            <div id={TOPBAR_SLOT} className="contents" />
            <Button
              variant="ghost"
              className="px-2"
              onClick={() => !syncing && doSync()}
              aria-busy={syncing}
              title={syncing ? "Syncing…" : "Sync now: pull teammates' changes and push yours to the hub"}
              aria-label="Sync now"
            >
              <RefreshCw size={14} strokeWidth={1.75} className={syncing ? "animate-spin" : ""} />
              {syncFlash && <span className="tabular-nums">{syncFlash}</span>}
            </Button>
            <PageActions
              view={view}
              currentPage={currentPage}
              setZen={setZen}
              setSharePageId={setSharePageId}
              sharePage={sharePage}
              shareFlash={shareFlash}
              openPage={openPage}
              setView={setView}
              setPageId={setPageId}
              refresh={refresh}
            />
            <DbActions
              view={view}
              currentDb={currentDb}
              dbId={dbId}
              dbReadOnly={dbReadOnly}
              isSessions={isSessions}
              setView={setView}
              setDbId={setDbId}
              refresh={refresh}
              setUdbEpoch={setUdbEpoch}
              setModal={setModal}
            />
          </div>
          {isSessions && board && (
            <SessionBar
              query={sessionQuery}
              onQuery={setSessionQuery}
              values={sessionQueryValues}
              onClear={() => setSessionQuery("")}
              group={group}
              onView={(v) => {
                setSessionQuery(v.q);
                setGroup(v.group);
              }}
              count={(q) => filterSessionBoard(board, q, faces).sessions.length}
              onResumeAll={async () => {
                const cards = filterSessionBoard(board, sessionQuery, faces).sessions;
                if (!await appConfirm(`Resume ${cards.length} sessions, each in a Trame terminal?`, "Resume")) return;
                const failed = await resumeInTerminals(cards);
                if (failed.length < cards.length) openTerminals(cards.find((c) => !failed.some((f) => f.id === c.id))!.id);
                if (failed.length) await appConfirm(`Not resumable on this machine: ${failed.map((c) => c.title).join(", ")}`, "OK");
              }}
            >
            <DisplayMenu
              view={view}
              group={group}
              onGroup={setGroup}
              dense={dense}
              onDense={setDense}
              hideEmpty={hideEmpty}
              onHideEmpty={setHideEmpty}
              sort={sessionSort}
              onSort={setSessionSort}
              statuses={board?.statuses ?? []}
              onStatusesChanged={refresh}
            />
            </SessionBar>
          )}
        </header>
        )}
        {/* one fixed spot for the dock in every view, so entering Terminals never remounts a shell */}
        <div className="flex min-h-0 flex-1">
        <div data-term-area className="flex min-w-0 flex-1 flex-col">
        <div className={`relative min-h-0 flex-1 flex-col ${terminals ? "hidden" : "flex"}`}>
        {!board
          ? <EmptyState page>Loading…</EmptyState>
          : view === "board" && !status?.demo && !welcomeHidden && board.sessions.length === 0
          ? <WelcomeCard onImport={() => setModal("import")} onDismiss={() => setWelcomeHidden(true)} />
          : view === "board"
          ? (
            <Board
              board={sortedBoard ?? board}
              group={group}
              onMove={onMove}
              onOpen={(id) => openSession(id)}
              onOpenFull={(id) => openSession(id, true)}
              chipActive={chipActive}
              onFilterStory={toggleChip}
              hideEmpty={hideEmpty}
              dense={dense}
              selected={selected}
              onToggleSelect={toggleSelected}
              onSelectMany={selectMany}
            />
          )
          : view === "list"
          ? (
            <List
              board={sortedBoard ?? board}
              sort={sessionSort}
              onSortChange={setSessionSort}
              onOpen={(id) => openSession(id)}
              onOpenFull={(id) => openSession(id, true)}
              chipActive={chipActive}
              onFilterStory={toggleChip}
              selected={selected}
              onToggleSelect={toggleSelected}
              onSelectMany={selectMany}
            />
          )
          : view === "graph"
          ? (
            <Suspense fallback={<EmptyState page>Loading…</EmptyState>}>
              <Graph
                board={sortedBoard ?? board}
                openId={openId}
                onOpen={(id) => openSession(id)}
                onOpenFull={(id) => openSession(id, true)}
                onClose={() => setOpenId(null)}
                onFilterProject={toggleChip}
              />
            </Suspense>
          )
          : view === "page"
          ? (pageId
            ? (
              <Page
                key={pageId}
                pageId={pageId}
                board={board}
                udbs={udbs}
                onOpenPage={openPage}
                onOpenSession={openSession}
                onOpenClient={openClient}
                onOpenReport={openReport}
                onChanged={refresh}
              />
            )
            : <EmptyState page>No page selected.</EmptyState>)
          : view === "card"
          ? (cardSession
            ? (
              <Drawer
                key={cardSession.id}
                session={cardSession}
                board={board}
                embedded
                onOpenPage={openPage}
                onOpenTerminals={openTerminals}
                // closing a card goes back to its story
                onClose={() => (cardSession.page_id ? openPage(cardSession.page_id) : setView("board"))}
                onSaved={refresh}
              />
            )
            : <EmptyState page>Session not found.</EmptyState>)
          : view === "database"
          ? (dbId
            ? (
              <DatabaseView
                key={dbId}
                dbId={dbId}
                epoch={udbEpoch}
                udbs={udbs}
                onReadOnly={setDbReadOnly}
              />
            )
            : <EmptyState page>No database selected.</EmptyState>)
          : view === "client"
          ? (clientId
            ? (
              <ClientView
                board={board}
                clientId={clientId}
                onOpenPage={openPage}
                onOpenSession={openSession}
                onChanged={refresh}
              />
            )
            : <EmptyState page>No client selected.</EmptyState>)
          : view === "plugin"
          ? (() => {
            const Panel = FRONTEND_PLUGINS.find((p) => p.id === pluginId)
              ?.Panel;
            return Panel
              ? (
                <Panel
                  column={columnSlot}
                  onOpenSettings={() => pluginId && openSettings(`plugin:${pluginId}`)}
                  onOpenPage={openPage}
                  onOpenSession={openSession}
                />
              )
              : <EmptyState page>Unknown plugin.</EmptyState>;
          })()
          : view === "terminals"
          ? null // the dock is the view (below)
          : view === "bots"
          ? (
            <BotsPane
              sel={botSel}
              onSelect={setBotSel}
              onTerminal={(term) => {
                setTermSel(`term:${term}`);
                setView("terminals");
              }}
            />
          )
          : view === "artifacts"
          ? <ArtifactsPane sel={artifactSel} onSelect={setArtifactSel} onFullScreen={() => setZen(true)} />
          : view === "insights"
          ? <Insights board={board} onOpenSession={(id) => openSession(id)} />
          : view === "timeline"
          ? <Timeline board={board} onOpenSession={(id) => openSession(id)} />
          : view === "agents"
          ? <AgentSessions board={board} onOpenSession={(id) => openSession(id)} slot={columnSlot} />
          : view === "diagnostics"
          ? <Diagnostics />
          : view === "settings"
          ? (
            <Settings
              section={settingsPage}
              onSection={setSettingsPage}
              onSaved={() => setExploreEpoch((e) => e + 1)}
              onOpenDiagnostics={() => setView("diagnostics")}
              update={update}
              updState={updateState}
              updError={updateError}
              onUpdate={onUpdate}
              onCheckUpdate={() => checkUpd(true)}
            />
          )
          : (
            <Explore
              key={exploreEpoch}
              board={board}
              onOpenSettings={() => openSettings("explore")}
              initialPath={exploreTarget}
              onConsumed={() => setExploreTarget(null)}
              onBack={exploreReturn ? () => openPage(exploreReturn) : undefined}
              slot={columnSlot}
            />
          )}
        </div>
        {terminals && (
          <Suspense fallback={null}>
            <TerminalDock
              board={board}
              scope={terminals
                ? {
                  all: termAll || termHistory || !!termRecentId || !!termAgentId,
                  term: termShell,
                  card: termCard,
                  project: termProject,
                  cwd: termSession?.repo_path ?? (termProject ? projectFolders(board, termProject)[0] ?? null : null),
                }
                : null}
              onScope={(c, p) => setTermSel(c ?? (p ? `project:${p}` : "plain"))}
              details={terminals && tools.length ? !!shownTool : null}
              onToggleDetails={() => toggleTool.current()}
              cover={!terminals || !board
                ? undefined
                : termAgentId
                ? (
                  <AgentView
                    key={termAgentId}
                    runId={termAgentId}
                    onClosed={() => setTermSel(null)}
                    onTerminal={(term) => setTermSel(`term:${term}`)}
                  />
                )
                : termHistory
                ? <AgentSessions board={board} onOpenSession={(id) => openSession(id)} onResumed={(term) => setTermSel(`term:${term}`)} embedded />
                : termRecent
                ? (
                  <RecentSession
                    session={termRecent}
                    board={board}
                    onOpenSession={(id) => openSession(id)}
                    onResumed={(term) => setTermSel(`term:${term}`)}
                    onAgent={(run) => setTermSel(`agent:${run}`)}
                  />
                )
                : termRecentId
                ? <EmptyState>This session isn't in the last week's scan.</EmptyState>
                : undefined}
              onUncover={(term) => setTermSel(`term:${term}`)}
              onAgent={(run) => setTermSel(`agent:${run}`)}
            />
          </Suspense>
        )}
        </div>
        {/* another card's drawer takes the docked details' place instead of opening beside them */}
        {terminals && board && tools.length > 0 && (
          <div ref={termToolsRef} className="relative flex shrink-0">
            {shownTool && (
              <div className={toolDocked ? "flex" : "absolute inset-y-0 right-full z-20 flex shadow-[-16px_0_40px_rgba(0,0,0,0.35)]"}>
                {shownTool === "card" && toolCard
                  ? (
                    <Drawer
                      key={toolCard.id}
                      session={toolCard}
                      board={board}
                      docked
                      onOpenPage={openPage}
                      onOpenTerminals={openTerminals}
                      onClose={() => setTermTool("")}
                      onSaved={refresh}
                    />
                  )
                  : toolAgent && (
                    shownTool === "runs"
                      ? <RunsPanel key={toolAgent.term} x={toolAgent} footer={prFooter} onClose={() => setTermTool("")} />
                      : shownTool === "pr"
                      ? <PrPanel key={toolAgent.term} x={toolAgent} pr={toolPr} onClose={() => setTermTool("")} />
                      : shownTool === "session"
                      ? <SessionPanel key={toolAgent.term} x={toolAgent} cwd={toolCwd} pr={toolPr} footer={prFooter} onClose={() => setTermTool("")} />
                      : <FollowUpsPanel key={toolAgent.term} x={toolAgent} footer={prFooter} onClose={() => setTermTool("")} />
                  )}
              </div>
            )}
            <ToolStripe
              tools={tools}
              open={shownTool}
              onOpen={(t) => setTermTool(t ?? "")}
              pinned={toolPinned}
              onPinned={setToolPinned}
              foot={toolAgent?.context ? <ContextRing tokens={toolAgent.context} /> : undefined}
            />
          </div>
        )}
        </div>
      </main>
      {isSessions && selected.size > 0 && (
        <SelectionBar count={selected.size} onDelete={deleteSelected} onClear={() => setSelected(new Set())} />
      )}
      {openId && board && (() => {
        const session = board.sessions.find((s) => s.id === openId);
        return session
          ? (
            <Drawer
              key={session.id}
              session={session}
              board={board}
              onExpandedChange={(full) => full && openSession(session.id, true)}
              onOpenPage={openPage}
              onOpenTerminals={openTerminals}
              onClose={() => setOpenId(null)}
              onSaved={refresh}
            />
          )
          : null;
      })()}
      {paletteOpen && (
        <Palette terminals={paletteOpen === "terms"} onClose={() => setPaletteOpen(false)} onPick={onPalettePick} />
      )}
      {modal === "import" && board && (
        <ImportClaudeModal
          board={board}
          onClose={() => setModal(null)}
          onDone={() => {
            setModal(null);
            refresh();
          }}
        />
      )}
      {modal === "session" && board && (
        <NewSessionModal
          board={board}
          onClose={() => setModal(null)}
          onCreate={createSession}
        />
      )}
      {modal === "udb" && (
        <NewUdbModal
          onClose={() => setModal(null)}
          onCreate={(name) =>
            createUdb(name).then((r) => {
              setModal(null);
              refresh();
              openDb(r.id);
            })}
        />
      )}
      {sharePageId && (
        <ShareModal
          pageId={sharePageId}
          onClose={() => setSharePageId(null)}
        />
      )}
      <UpdateBanner update={update} updateState={updateState} updateError={updateError} dismissed={updateDismissed} onUpdate={onUpdate} onDismiss={() => setUpdateDismissed(true)} />
      <ConfirmHost />
      {status?.debug && <ReloadPill />}
    </div>
    </TreeCardsCtx.Provider>
    </AgentsContext.Provider>
  );
}

// debug builds: a short pill on load, so a reload visibly picked up the new bundle
function ReloadPill() {
  const [shown, setShown] = useState(true);
  useEffect(() => {
    const t = setTimeout(() => setShown(false), 3000);
    return () => clearTimeout(t);
  }, []);
  if (!shown) return null;
  return (
    <div className="pointer-events-none fixed top-3 left-1/2 z-50 -translate-x-1/2 rounded-full border border-[#5b8fd6]/40 bg-panel px-3 py-1 text-[11px] text-ink-soft shadow-lg">
      <span className="text-[#5b8fd6]">●</span> Reloaded · built {buildClock()}
    </div>
  );
}
