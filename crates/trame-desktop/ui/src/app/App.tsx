import type { DatabaseActions } from "../udb/DatabaseView";
import { registry } from "../plugins";
import { PluginsPage } from "../plugins/PluginsPage";
import { PluginSlot } from "../plugins/PluginSlot";
import { subscribePluginSettings } from "../plugins/web-api-state";
import type { HostRef } from "../reconciler";
import { Page } from "../page/Page";
import { ExpandIcon } from "../ui/icons";
import { type ComponentProps, useCallback, useEffect, useMemo, useState, useRef } from "react";
import { RelayMap } from "../term/RelayMap";
import { AgentSessions, type AgentSessionsFilter } from "../agents/AgentSessions";
import type { RunSidebar } from "../agents/agent-sidebar";
import { AgentView } from "../agents/AgentView";
import { RecentSession } from "../agents/RecentSession";
import { boardGroup, openInBrowser, resolveBoardView, type ClaudeSession, type Group } from "../api";
import { TerminalConfirmation } from "../term/controls";
import { projectFolders } from "../term/NewTerminalDialog";
import { TermCards } from "../term/TermCards";
import { BotsBoard, BotsColumn } from "../agents/Bots";
import { BotsPane, useRunBot } from "../agents/BotsView";
import { BOTS_WINDOW, BotsPopped, BotsPoppedLink, BotsWindow } from "../agents/BotsWindow";
import { TermToolsRow, useTermTools } from "../term/AgentTools";
import TerminalDock from "../term/TerminalDock";
import { TermWindows } from "../term/TermGroupPopout";
import { UsageBar } from "../term/UsageBar";
import { FORGET_CLOSED_MS, liveCards, onFindTerminal, openTerminal, popOutAgents, restoreTerminals, revealTerminal, useHandoffTarget, useTermDock } from "../term/term-api";
import { subscribeDesktopLinks, trameHttpTarget, trameScheme } from "../term/trame-links";
import { useAgentPresence } from "../agents/presence";
import { LiveTodos, usePresenceSettings } from "../agents/live";
import { Board } from "../sessions/Board";
import { Drawer } from "../sessions/Drawer";
import { pagesById, projectOf } from "../tree";
import { AppHeader } from "./AppHeader";
import { useWorkspace } from "./data";
import { AppDialogs, dialogs } from "./AppDialogs";
import { activateWindow, scrollElementIntoView } from "../reconciler";
import { resetExploreCache } from "../screens/Explore";
import { Screens, screenTitle } from "./Screens";
import { DemoBanner, onWorkspaceRestart, WelcomeCard } from "./Demo";
import { UpdateBanner } from "../screens/UpdateBanner";
import { WhatsNew, openWhatsNew } from "../screens/WhatsNew";
import { DueList } from "../screens/DueList";
import { useExploreSidebar } from "../screens/explore-sidebar";
import { ringBlock } from "../page/ring-block";
import { DEFAULT_SETTINGS_PAGE, SettingsNav } from "../settings/Settings";
import { useTheme, useScale } from "../settings/preferences";
import { BOOL_CODEC, readStore, useLocalStorage, writeStore } from "../term/preferences";
import { WorkspaceBar, useActiveWorkspaceName, useWorkspaceNavigation } from "../settings/WorkspaceBar";
import { Rail } from "./Rail";
import { LiveFooter, Sidebar } from "./Sidebar";
import { pressed } from "./keymap";
import { buildClock, reloadWindow, takeReloadState } from "./reload";
import { useWelcomeHidden } from "./stored";
import { onOpenReport } from "./explore-link";
import { touchViewActivity, useTrackPrimaryViews } from "./view-usage";

// the Bots window, open at quit: reopened at launch
const BOTS_OPEN = "trame:termBotsWindow";

export function App() {
  const [epoch, setEpoch] = useState(0);
  useEffect(
    () =>
      onWorkspaceRestart(() => {
        resetExploreCache();
        setEpoch((n) => n + 1);
      }),
    [],
  );
  return <Workspace key={epoch} />;
}

function ExploreSidebar() {
  return <>{useExploreSidebar()}</>;
}

function Workspace() {
  const takeHandoff = useHandoffTarget();
  const { board, pages, dbs, due, dueLate, plugins, pluginChanged, status, error, refresh } = useWorkspace();
  const presence = useAgentPresence();
  const presenceCfg = usePresenceSettings();
  const liveTodos = useMemo(() => ({ live: presence.live, cfg: presenceCfg }), [presence.live, presenceCfg]);
  const [reloaded] = useState(takeReloadState);
  const [history, setHistory] = useState({ entries: [reloaded?.route ?? "board"], index: 0 });
  const route = history.entries[history.index];
  const boardLink = route.startsWith("board?") ? new URLSearchParams(route.slice(6)) : null;
  const group = boardLink?.get("group");
  const [pageRoute, block] = route.startsWith("page:") || route.startsWith("card:") ? route.split("#block=") : [route];
  const view = boardLink ? "board" : pageRoute;
  useEffect(() => {
    if (!block) return;
    const until = Date.now() + 5000;
    const timer = setInterval(() => {
      if (scrollElementIntoView("block-" + block)) { ringBlock(block); clearInterval(timer); } else if (Date.now() >= until) clearInterval(timer);
    }, 50);
    return () => clearInterval(timer);
  }, [route, block]);
  const [hidden, setHidden] = useState(false);
  // Due from the rail takes the sidebar over whatever view is open, until the rail moves on
  const [dueOpen, setDueOpen] = useLocalStorage("trame:dueColumn", false, BOOL_CODEC);
  const [open, setOpen] = useState<string | null>(reloaded?.open ?? null);
  const [databaseActions, setDatabaseActions] = useState<DatabaseActions | null>(null);
  const [dialog, setDialog] = useState("");
  const [section, setSection] = useState(DEFAULT_SETTINGS_PAGE);
  const [settingsSearch, setSettingsSearch] = useState(0); // bumped by Ctrl/Cmd+, to focus the Settings search
  const [welcomeHidden, setWelcomeHidden] = useWelcomeHidden();
  const [zen, setZen] = useState(false);
  const [exploreTarget, setExploreTarget] = useState<string | null>(null);
  const [exploreReturn, setExploreReturn] = useState<string | null>(null);
  const theme = useTheme(),
    scale = useScale();
  const [column, setColumn] = useState<HostRef | null>(null);
  const pluginId = view.startsWith("plugin:") ? view.slice(7) : undefined;
  const plugin = pluginId && plugins.some((p) => p.id === pluginId && p.enabled) ? registry.find(pluginId) : undefined;
  const settings = view === "settings" || view.startsWith("settings:plugin:");
  const settingsId = view.startsWith("settings:plugin:") ? view.slice("settings:plugin:".length) : undefined;
  const bare = !!pluginId && !plugin?.column;
  const [termSel, setTermSel] = useState(reloaded?.termSel ?? "all");
  const [agentsFilter, setAgentsFilter] = useState<AgentSessionsFilter | null>(null);
  const [recent, setRecent] = useState<ClaudeSession | null>(null);
  // the Bots view's selection: null for All bots, "new", "run:<id>", else a bot id
  const [botSel, setBotSel] = useState<string | null>(null);
  // the Bots view in a window of its own (`trame://window/bots`), sharing that selection
  // reopened at launch; a close is forgotten after a moment, as a shutdown closes every window first
  const [botsWindow, setBotsWindow] = useState(() => readStore(BOTS_OPEN) === "1");
  useEffect(() => {
    if (botsWindow) return void writeStore(BOTS_OPEN, "1");
    const t = setTimeout(() => writeStore(BOTS_OPEN, "0"), FORGET_CLOSED_MS);
    return () => clearTimeout(t);
  }, [botsWindow]);
  const popOutBots = useCallback((bot?: string) => {
    if (bot) setBotSel(bot);
    setBotsWindow(true);
    activateWindow(BOTS_WINDOW);
  }, []);
  const [termError, setTermError] = useState("");
  const dock = useTermDock();
  const shells = useMemo(() => Object.values(dock.terms), [dock.terms]);
  const cardsWithShells = useMemo(() => liveCards(dock.terms), [dock.terms]);
  const [project, setProject] = useState<string | null>(null);
  const byPage = useMemo(() => pagesById(board?.pages ?? []), [board?.pages]);
  const sidebarPages = useMemo(() => {
    const specs = new Set(board?.sessions.map((card) => card.specs_page_id));
    return pages.filter((page) => !specs.has(page.id));
  }, [board, pages]);
  const sessions = useMemo(() => {
    const all = board?.sessions ?? [];
    return project ? all.filter((s) => projectOf(s, byPage) === project) : all;
  }, [board, byPage, project]);

  const closeDrawer = useCallback(() => setOpen(null), []);
  const boardQuery = boardLink?.get("q") ?? "";
  const boardView = useMemo(
    () => (boardLink ? { query: boardQuery, group: boardGroup(group) } : undefined),
    [!!boardLink, boardQuery, group],
  );
  // The board stays mounted (hidden) once shown, so coming back to it costs no remount.
  const onBoard = view === "board" || view === "list";
  const welcome = view === "board" && !!board && !board.sessions.length && !!status && !status.demo && !welcomeHidden;
  const kept = useRef<{ route: string; list: boolean; view: typeof boardView } | null>(null);
  if (onBoard && !welcome && (!kept.current || kept.current.route !== route)) kept.current = { route, list: view === "list", view: boardView };
  const keptBoard = kept.current;
  const closeDialog = useCallback(() => setDialog(""), []);
  // Ctrl+Shift+P in a shell, which keeps its keys: the palette on the terminals
  useEffect(() => onFindTerminal(() => setDialog((current) => (current === "Find a terminal" ? "" : "Find a terminal"))), []);
  const navigate = useCallback(
    (target: string) => {
      if (dialogs.includes(target)) {
        setDialog(target);
        return;
      }
      if (target === "whats-new") {
        openWhatsNew();
        return;
      }
      if (target === "due") {
        setDueOpen(true);
        setHidden(false);
        return;
      }
      closeDialog();
      closeDrawer();
      if (target.startsWith("board?")) setProject(null);
      if (target !== "explore") setExploreReturn(null);
      if (target === "agents") setHidden(false);
      setHistory((h) =>
        h.entries[h.index] === target
          ? h
          : { entries: [...h.entries.slice(0, h.index + 1), target], index: h.index + 1 },
      );
    },
    [closeDrawer, closeDialog],
  );
  const openFull = useCallback((id: string) => navigate("card:" + id), [navigate]);
  const routeRef = useRef(route);
  routeRef.current = route;
  useEffect(() => onOpenReport((path) => {
    const current = routeRef.current;
    setExploreReturn(current.startsWith("page:") ? current.slice(5).split("#")[0] : null);
    setExploreTarget(path);
    navigate("explore");
  }), [navigate]);
  const openSettings = useCallback((id: string) => navigate("settings:plugin:" + id), [navigate]);
  function chooseSection(next: string) {
    if (next === "plugins" || next.startsWith("plugin:")) openSettings(next.slice(7));
    else {
      setSection(next);
      navigate("settings");
    }
  }
  useEffect(() => subscribePluginSettings(openSettings), [openSettings]);
  const move = useCallback(
    (delta: number) => {
      closeDrawer();
      closeDialog();
      setHistory((h) => ({ ...h, index: Math.max(0, Math.min(h.entries.length - 1, h.index + delta)) }));
    },
    [closeDrawer, closeDialog],
  );
  const nav = {
    scope: status ? (status.demo ? "demo" : "main") : null,
    route,
    currentSession: open,
    onRoute: navigate,
    onOpenSession: setOpen,
  };
  const { openWorkspace, closeWorkspaces } = useWorkspaceNavigation(nav);
  const workspaceName = useActiveWorkspaceName(nav.scope, board?.sessions);
  // a card marked done takes its workspace with it
  const doneCards = (board?.sessions ?? []).filter((x) => x.status === "done").map((x) => x.id).join(",");
  useEffect(() => {
    if (doneCards) closeWorkspaces(doneCards.split(","));
  }, [doneCards]);
  // a card's spec page is storage: its link opens the card, replacing the entry
  const specOwner = view.startsWith("page:") ? board?.sessions.find((x) => x.specs_page_id === view.slice(5)) : undefined;
  useEffect(() => {
    if (!specOwner) return;
    setHistory((h) => ({ ...h, entries: h.entries.map((e, i) => (i === h.index ? "card:" + specOwner.id : e)) }));
  }, [specOwner?.id]);
  function home() {
    setProject(null);
    navigate("board");
  }
  const openTerminals = useCallback((id: string) => {
    navigate("agents");
    setTermSel(id);
  }, [navigate]);
  const openUntracked = useCallback(() => {
    setAgentsFilter((prev) => ({ status: "untracked", days: 30, seq: (prev?.seq ?? 0) + 1 }));
    navigate("agents");
    setTermSel("history");
  }, [navigate]);
  const showTerm = useCallback((id: string) => {
    navigate("agents");
    setTermSel(`term:${id}`);
    void revealTerminal(id).catch((e: Error) => setTermError(e.message));
  }, [navigate]);
  const [sidebar, setSidebar] = useState<RunSidebar | null>(null);
  const [agentsSeen, setAgentsSeen] = useState<string[]>([]);
  const closeAgent = useCallback((id: string) => {
    setAgentsSeen((seen) => seen.filter((x) => x !== id));
    setTermSel((sel) => (sel === `agent:${id}` ? "all" : sel));
  }, []);
  const openAgent = useCallback((id: string) => setTermSel(`agent:${id}`), []);
  const openTerminalLink = useCallback((url: string) => {
    const boardView = (query: string, group: Group = "none") => {
      navigate("board?" + new URLSearchParams({ q: query, group }).toString());
    };
    const showError = (error: Error) => setTermError(error.message);
    const target = trameScheme(url) ?? trameHttpTarget(url, "");
    if (target?.kind === "card") setOpen(target.id);
    else if (target?.kind === "agent") {
      navigate("agents");
      setTermSel(`agent:${target.run}`);
    } else if (target?.kind === "page") navigate(`page:${target.id}`);
    else if (target?.kind === "db") navigate(`db:${target.id}`);
    else if (target?.kind === "board") boardView(target.q, target.group);
    else if (target?.kind === "window") {
      if (target.name === "agents") popOutAgents();
      else popOutBots();
    } else if (target?.kind === "view") {
      void resolveBoardView(target.name).then(({ query }) => {
        const params = new URLSearchParams(query);
        boardView(params.get("q") ?? "", boardGroup(params.get("group")));
      }, showError);
    } else if (/^(https?|file):\/\//i.test(url)) {
      void openInBrowser(url).then((response) => {
        if (response.status === 400 && /^file:/i.test(url)) throw new Error(`Not on this machine: ${decodeURI(url.slice("file://".length))}`);
        if (!response.ok) throw new Error(`Could not open link (HTTP ${response.status})`);
      }).catch(showError);
    }
  }, [navigate]);
  useEffect(() => status ? subscribeDesktopLinks(openTerminalLink) : undefined, [!!status, openTerminalLink]);
  useEffect(() => { void restoreTerminals(); }, []);
  // Ctrl/⌘+] hides or shows the Agents view's tool window
  const toggleTool = useRef(() => {});
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      touchViewActivity();
      if (event.defaultPrevented) return;
      if (pressed("app.agents", event)) {
        if (view !== "agents") {
          navigate("agents");
          const active = dock.tabs.find((tab) => tab.id === dock.active);
          if (active) setTermSel(`term:${active.focus}`);
          else setTermSel("all");
        }
        if (!dock.tabs.length) {
          void openTerminal({ cwd: null }).then((terminal) => setTermSel(`term:${terminal.id}`),
            (e: Error) => setTermError(e.message));
        }
      } else if (pressed("app.sidebar", event)) setHidden((h) => !h);
      else if (pressed("app.findTerminal", event)) setDialog((current) => (current === "Find a terminal" ? "" : "Find a terminal"));
      else if (pressed("app.find", event)) setDialog((current) => (current === "Command palette" ? "" : "Command palette"));
      else if (pressed("app.details", event) && view === "agents") toggleTool.current();
      else if (pressed("app.back", event)) move(-1);
      else if (pressed("app.forward", event)) move(1);
      else if (pressed("app.settings", event)) {
        navigate("settings");
        setHidden(false);
        setSettingsSearch((n) => n + 1);
      } else if (pressed("app.reload", event)) reloadWindow({ route, open, termSel });
      else return;
      event.preventDefault();
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [navigate, move, dock.active, dock.tabs, view, route, open, termSel]);
  useEffect(() => {
    if (globalThis.__trameTrace && board) console.debug("sessions_board", board.sessions.length);
  }, [board]);

  const term = termSel.startsWith("term:") ? termSel.slice(5) : null;
  const termProject = termSel.startsWith("project:") ? termSel.slice(8) : null;
  const termHistory = termSel === "history";
  // the relay map, and the link it shows ("" for none)
  const termRelay = termSel === "relay" ? "" : termSel.startsWith("relay:") ? termSel.slice(6) : null;
  // the Bots view's run, and the bot that started it (the column marks that bot)
  const botRunId = view === "bots" && botSel?.startsWith("run:") ? botSel.slice("run:".length) : null;
  const botOfRun = useRunBot(botRunId);
  const termRecent = termSel.startsWith("recent:") ? recent : null;
  // a run Trame owns in the agent view ("agent:<run id>")
  const termAgent = termSel.startsWith("agent:") ? termSel.slice(6) : null;
  // runs visited stay mounted (hidden): coming back costs no reconnect or transcript remount
  if (termAgent && !agentsSeen.includes(termAgent)) setAgentsSeen([...agentsSeen, termAgent].slice(-3));
  const termCard = board?.sessions.find((s) => s.id === termSel) ?? null;
  const termAll = termSel === "all";
  const scope = view === "agents" ? {
    all: termAll || termHistory || termRelay !== null || !!termRecent || !!termAgent,
    term,
    card: termCard?.id ?? null,
    project: termProject,
    cwd: termCard?.repo_path ?? (termProject ? projectFolders(board, termProject)[0] ?? null : null),
  } : null;
  // the right stripe's tool windows: the agent's follow-ups, runs, PR and session, the card's details
  const tools = useTermTools({
    board, presence, term, card: termCard, visible: view === "agents", drawer: open !== null,
    run: scope && sidebar?.conversation.runId === termAgent ? sidebar : null,
  });
  toggleTool.current = tools.toggle;
  const selectScope = (card: string | null, project: string | null) =>
    setTermSel(card ?? (project ? `project:${project}` : "plain"));
  const pageKind = view.startsWith("page:") ? (byPage.get(view.slice(5))?.kind ?? null) : null;
  useTrackPrimaryViews({ view, termSel, botSel, botsWindow, dueOpen, pageKind }, !!status);
  const title = settings ? "Settings" : screenTitle(view, board, pages, dbs, plugins);
  return (
    <LiveTodos.Provider value={liveTodos}>
    <BotsBoard.Provider value={board ?? null}>
    <div
      systemTheme={theme === "system"}
      onMouseMove={() => {
        touchViewActivity();
        takeHandoff();
      }}
      uiScale={scale}
      className={`flex h-full w-full flex-row bg-canvas text-ink ${theme === "dark" ? "dark" : ""}`}
    >
      {!zen && <Rail
        view={view}
        onRoute={(target) => {
          if (target !== "settings") setDueOpen(false);
          navigate(target);
        }}
        onHome={() => {
          setDueOpen(false);
          home();
        }}
        workspaces={<WorkspaceBar {...nav} onHome={home} live={presence.live} cards={board?.sessions} />}
        sidebar={bare || view === "explore" || view === "insights" ? null : !hidden}
        toggleSidebar={() => setHidden((h) => !h)}
        dueOpen={dueOpen}
        onPopOutBots={popOutBots}
        onToggleDue={() => {
          setDueOpen((open) => !open);
          setHidden(false);
        }}
        status={status}
        waiting={presence.live.filter((l) => l.state === "waiting").map((l) => l.a.session_id)}
        working={presence.live.length}
        dueCount={due.length}
        plugins={plugins.filter((p) => p.enabled && (registry.find(p.id)?.Panel || registry.failures.has(p.id)))}
        late={dueLate}
      />}
      {!zen && !hidden && !bare && view !== "insights" && (
        <div className={`contain-strict flex h-full shrink-0 flex-col border-r border-line bg-sidebar ${view === "explore" ? "w-[320px]" : "w-[240px]"}`}>
          <div className="flex h-12 shrink-0 flex-row items-center gap-2.5 px-5">
            <span className="text-[15px] font-semibold">Trame</span>
            {status?.debug && <span className="text-[10px] font-medium text-[#5b8fd6]">DEBUG</span>}
          </div>
          {board &&
            (dueOpen ? (
              <>
                <DueList
                  due={due}
                  board={board}
                  refreshDue={refresh}
                  onOpenCard={(card, block) => navigate("card:" + card + (block ? "#block=" + block : ""))}
                  onOpenTerminals={openTerminals}
                  onOpenPage={(id, block) => navigate("page:" + id + (block ? "#block=" + block : ""))}
                />
                <LiveFooter live={presence.live} />
              </>
            ) : plugin?.column ? <div key={plugin.id} id="plugin-sidebar" ref={setColumn} className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2" /> : view === "agents" ? (
              <>
                <div id="agents-sidebar" className="flex min-h-0 flex-1 flex-col px-2 pb-3">
                  <TermCards board={board} presence={presence} selected={termCard?.id ?? null}
                    all={termAll} selectedProject={termProject} selectedTerm={term}
                    recent={termRecent?.claudeId ?? null} history={termHistory}
                    onSelectAll={() => setTermSel("all")} onSelectTerm={(id) => setTermSel(`term:${id}`)}
                    onSelect={(id) => selectScope(id, null)} onSelectProject={(id) => selectScope(null, id)}
                    agentRun={termAgent} onSelectAgent={openAgent}
                    relayShown={termRelay !== null} onSelectRelay={(link) => setTermSel(link ? `relay:${link}` : "relay")}
                    onSelectHistory={() => setTermSel("history")} onSelectRecent={(session) => {
                      setRecent(session);
                      setTermSel(`recent:${session.claudeId}`);
                    }} />
                </div>
                <UsageBar />
              </>
            ) : view === "bots" ? (
              <div id="bots-sidebar" className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2 pb-3">
                {botsWindow
                  ? <BotsPoppedLink onShow={() => popOutBots()} />
                  : <BotsColumn selected={botRunId ? botOfRun : botSel} onSelect={setBotSel} onPopOut={popOutBots} />}
              </div>
            ) : view === "explore" ? (
              <ExploreSidebar />
            ) : settings ? (
              <SettingsNav plugins={plugins} section={settingsId === undefined ? section : settingsId ? "plugin:" + settingsId : "plugins"} onSection={chooseSection} focusSearch={settingsSearch} version={status?.version} />
            ) : (
              <Sidebar
                board={board}
                pages={sidebarPages}
                dbs={dbs}
                presence={presence}
                shells={shells}
                onOpenTerminals={openTerminals}
                activeDatabase={view.startsWith("db:") ? view.slice(3) : null}
                activePage={view.startsWith("page:") ? view.slice(5) : null}
                onOpen={setOpen}
                onRoute={navigate}
              />
            ))}
        </div>
      )}
      <div className="contain-strict relative flex h-full min-w-0 flex-1 flex-col">
        {status?.demo && <DemoBanner />}
        {zen && (
          <button type="button" aria-label="Leave full screen" onClick={() => setZen(false)}
            className="absolute right-3 top-3 z-30 flex items-center rounded-md border border-line bg-panel px-1.5 py-1 text-ink-muted hover:text-ink">
            <ExpandIcon open />
          </button>
        )}
        {view !== "agents" && view !== "bots" && !zen && <AppHeader
          view={settings ? "settings" : view}
          title={title}
          database={view.startsWith("db:") ? databaseActions : null}
          drawerOpen={open !== null}
          onRoute={navigate}
          back={() => move(-1)}
          forward={() => move(1)}
          refresh={refresh}
          onCreate={() => navigate("New session")}
          board={board}
          pages={pages}
          dbs={dbs}
          workspace={workspaceName}
          onZen={() => setZen(true)}
        />}
        {error && (
          <button className="px-6 py-2 text-xs text-blocked" onClick={refresh}>
            Refresh failed · {error} · Retry
          </button>
        )}
        {termError && <button className="px-6 py-2 text-xs text-blocked" onClick={() => setTermError("")}>{termError} ×</button>}
        {!board ? (
          <span className="p-6 text-sm text-ink-muted">Loading…</span>
        ) : view === "board" && !board.sessions.length && status && !status.demo && !welcomeHidden ? (
          <WelcomeCard
            onImport={() => navigate("Import from Claude Code + Codex")}
            onDismiss={() => setWelcomeHidden(true)}
          />
        ) : view === "board" || view === "list" ? null : view.startsWith("card:") && !board.sessions.some((x) => x.id === view.slice(5)) ? (
          <span className="p-6 text-sm text-ink-muted">Session not found.</span>
        ) : view.startsWith("card:") ? (
          <Drawer
            full
            onOpenTerminals={openTerminals}
            key={view}
            id={view.slice(5)}
            board={board}
            presence={presence}
            onClose={() => {
              const anchor = board.sessions.find((x) => x.id === view.slice(5))?.page_id;
              if (anchor) navigate("page:" + anchor);
              else home();
            }}
            onRoute={navigate}
            refresh={refresh}
          />
        ) : pluginId ? (
          <PluginSlot key={pluginId} id={pluginId}>{plugin?.Panel
            ? <plugin.Panel column={plugin.column && !hidden ? column : null} onOpenSettings={() => openSettings(pluginId)}
                onOpenPage={(id) => navigate("page:" + id)} onOpenSession={setOpen} />
            : <button className="m-4 self-start text-sm text-copper" onClick={() => openSettings(pluginId)}>Open plugin settings</button>}
          </PluginSlot>
        ) : view.startsWith("page:") ? (
          <Page key={view} pageId={view.slice(5)} board={board} onRoute={navigate} onOpenSession={setOpen} onChanged={refresh} />
        ) : view === "bots" && botsWindow ? (
          <BotsPopped onShow={() => popOutBots()} onBack={() => setBotsWindow(false)} />
        ) : view === "bots" ? (
          <BotsPane
            sel={botSel}
            onSelect={setBotSel}
            onTerminal={(id) => {
              navigate("agents");
              setTermSel(`term:${id}`);
            }}
          />
        ) : view === "agents" ? null : settingsId !== undefined ? (
          <PluginsPage key={settingsId} id={settingsId || undefined} plugins={plugins} changed={pluginChanged} onOpen={openSettings} />
        ) : (
          <Screens
            exploreTarget={exploreTarget}
            onExploreConsumed={() => setExploreTarget(null)}
            onExploreBack={exploreReturn ? () => navigate("page:" + exploreReturn) : undefined}
            due={due}
            onDatabaseActions={setDatabaseActions}
            view={view}
            board={
              view === "graph" && project
                ? { ...board, sessions, projects: board.projects.filter((item) => item.id === project) }
                : board
            }
            status={status}
            open={open}
            onOpen={setOpen}
            onRoute={navigate}
            onClose={closeDrawer}
            onBack={() => move(-1)}
            onProject={(id) => setProject((current) => (id === current ? null : id))}
            refresh={refresh}
            onOpenTerminals={openTerminals}
            onOpenUntracked={openUntracked}
            section={section}
            onSection={setSection}
          />
        )}
        {board && keptBoard && (
          // a cached region, so rebuilding the pane while the board is hidden does not rebuild it
          <div className={onBoard && !welcome ? "contain-strict flex min-h-0 flex-1 flex-col" : "contain-strict hidden"}>
            {project && onBoard && (
              <button
                className="mx-6 mt-2 self-start rounded bg-well px-2 py-1 text-xs text-ink-soft"
                onClick={() => setProject(null)}
              >
                {board.projects.find((p) => p.id === project)?.name || "Project"} ×
              </button>
            )}
            <FrozenBoard
              visible={onBoard && !welcome}
              key={keptBoard.route}
              cardsWithShells={cardsWithShells}
              list={keptBoard.list}
              onWorkspace={openWorkspace}
              onOpenTerminals={openTerminals}
              onOpenFull={openFull}
              initialView={keptBoard.view}
              sessions={sessions}
              projects={board.projects}
              statuses={board.statuses}
              pages={board.pages}
              stories={board.stories}
              agents={presence.live}
              onOpen={setOpen}
              refresh={refresh}
            />
          </div>
        )}
        {board && (
          // a cached region: typing in a page or the board does not rebuild the hidden shells
          <div className={scope ? "contain-strict flex min-h-0 flex-1 flex-row" : "contain-strict hidden"}>
            <TermToolsRow t={tools} card={(c, close) => <Drawer key={c.id} id={c.id} board={board} presence={presence} onClose={close}
              onRoute={navigate} onOpenTerminals={openTerminals} refresh={refresh} docked />}>
            <TerminalDock board={board} presence={presence} scope={scope} visible={!!scope}
              onScope={selectScope} onUncover={(id) => setTermSel(`term:${id}`)} onAgent={(id) => setTermSel(`agent:${id}`)}
              details={scope && tools.tools.length ? !!tools.shown : null}
              onToggleDetails={tools.toggle}
              onLink={openTerminalLink}
              keptActive={!!(scope && termAgent)}
              kept={agentsSeen.map((id) => (
                <div key={id} className={scope && termAgent === id ? "absolute inset-0 z-20 flex min-h-0 flex-col overflow-auto bg-panel" : "hidden"}>
                  {/* a cached region: a hidden run is not rebuilt with the pane */}
                  <div className="contain-strict flex min-h-0 flex-1 flex-col">
                    <AgentView runId={id} thisNode={status?.nodeId} onSidebar={setSidebar} active={!!scope && termAgent === id} onClosed={closeAgent} onTerminal={showTerm} onOpenRun={openAgent} />
                  </div>
                </div>
              ))}
              cover={scope && termRelay !== null ? <RelayMap board={board} selected={termRelay || null}
                  onSelect={(link) => setTermSel(link ? `relay:${link}` : "relay")} onOpenTerm={(id) => setTermSel(`term:${id}`)} />
                : scope && termHistory ? <AgentSessions board={board} onOpenSession={setOpen} onResumed={showTerm} initialFilter={agentsFilter} onTracked={refresh} />
                : scope && termRecent ? <RecentSession key={termRecent.claudeId} session={termRecent} board={board}
                    onOpenSession={setOpen} onResumed={showTerm} onAgent={(id) => setTermSel(`agent:${id}`)}
                    onLink={openTerminalLink} /> : undefined} />
            </TermToolsRow>
          </div>
        )}
      </div>
      <TerminalConfirmation />
      <TermWindows board={board} presence={presence} onLink={openTerminalLink}
        card={(c, close) => board && <Drawer key={c.id} id={c.id} board={board} presence={presence} onClose={close}
          onRoute={navigate} onOpenTerminals={openTerminals} refresh={refresh} docked />} />
      {botsWindow && (
        <BotsWindow
          sel={botSel}
          onSelect={setBotSel}
          onClose={() => setBotsWindow(false)}
          onBack={() => {
            setBotsWindow(false);
            navigate("bots");
          }}
          onTerminal={showTerm}
        />
      )}
      {board && open && (
        <Drawer
          key={open}
          id={open}
          board={board}
          presence={presence}
          onClose={closeDrawer}
          onRoute={navigate}
          onOpenTerminals={openTerminals}
          refresh={refresh}
        />
      )}
      {board && dialog && (
        <AppDialogs
          key={dialog}
          name={dialog}
          view={view}
          project={project}
          board={board}
          refresh={refresh}
          onClose={closeDialog}
          onRoute={navigate}
          onOpen={setOpen}
          onTerminal={showTerm}
        />
      )}
      <UpdateBanner />
      <WhatsNew status={status} fresh={board ? !board.sessions.length : null} />
      {status?.debug && <ReloadPill />}
    </div>
    </BotsBoard.Provider>
    </LiveTodos.Provider>
  );
}

type BoardProps = ComponentProps<typeof Board>;

// While hidden the board keeps its last props, so a poll or an unrelated state change does not render 1,300 cards again.
function FrozenBoard({ visible, ...props }: BoardProps & { visible: boolean }) {
  const last = useRef(props);
  if (visible) last.current = props;
  return <Board {...last.current} />;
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
    <div className="pointer-events-none absolute inset-x-0 top-3 z-50 flex flex-row justify-center">
      <div className="flex flex-row items-center gap-1 rounded-full border border-[#5b8fd6]/40 bg-panel px-3 py-1 text-[11px] text-ink-soft shadow-lg">
        <span className="text-[#5b8fd6]">●</span> Reloaded · built {buildClock()}
      </div>
    </div>
  );
}
