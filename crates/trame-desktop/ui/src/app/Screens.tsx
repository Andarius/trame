import type { BoardData, DueTodo, AppStatus, PageMeta, UdbMeta, PluginManifest } from "../api";
import { DatabaseView, type DatabaseActions } from "../udb/DatabaseView";
import { Insights } from "../screens/Insights";
import { Timeline } from "../screens/Timeline";
import { Explore } from "../screens/Explore";
import { ClientView } from "../sessions/ClientView";
import { Graph } from "../sessions/Graph";
import { Settings } from "../settings/Settings";
import { Diagnostics } from "../settings/Diagnostics";
import { useSessionFilter } from "./SessionFilterBar";

export function screenTitle(
  view: string,
  board: BoardData | null,
  pages: PageMeta[],
  databases: UdbMeta[],
  plugins: PluginManifest[],
) {
  const [kind, id] = view.split(":");
  if (kind === "client") return board?.projects.find((project) => project.id === id)?.name || "Project";
  if (kind === "card") return board?.sessions.find((card) => card.id === id)?.title || "Session";
  if (kind === "page") return pages.find((page) => page.id === id)?.title || "Page";
  if (kind === "db") return databases.find((database) => database.id === id)?.name || "Database";
  if (kind === "plugin") return plugins.find((plugin) => plugin.id === id)?.label || "Plugin";
  return view[0].toUpperCase() + view.slice(1);
}

export function Screens({
  due,
  view,
  board,
  status,
  open,
  onOpen,
  onClose,
  onRoute,
  onBack,
  onProject,
  refresh,
  section,
  onSection,
  onOpenTerminals,
  onOpenUntracked,
  onDatabaseActions,
  exploreTarget,
  onExploreConsumed,
  onExploreBack,
}: {
  exploreTarget?: string | null;
  onExploreConsumed?: () => void;
  onExploreBack?: () => void;
  due: DueTodo[];
  onDatabaseActions: (actions: DatabaseActions | null) => void;
  view: string;
  board: BoardData;
  status: AppStatus | null;
  open: string | null;
  onOpen: (id: string) => void;
  onClose: () => void;
  onRoute: (route: string) => void;
  onBack: () => void;
  onProject: (id: string) => void;
  refresh: () => void;
  section: string;
  onSection: (s: string) => void;
  onOpenTerminals?: (id: string) => void;
  onOpenUntracked?: () => void;
}) {
  const filter = useSessionFilter(board, onOpenTerminals);
  if (view.startsWith("client:"))
    return (
      <ClientView
        key={view}
        id={view.slice(7)}
        board={board}
        onPage={(id) => onRoute("page:" + id)}
        onSession={onOpen}
        refresh={refresh}
      />
    );
  if (view.startsWith("db:"))
    return (
      <DatabaseView
        standalone
        onActions={onDatabaseActions}
        onDeleted={() => {
          refresh();
          onRoute("board");
        }}
        key={view}
        databaseId={view.slice(3)}
        onChanged={refresh}
      />
    );
  switch (view) {
    case "insights":
      return (
        <Insights
          board={board}
          onOpenSession={onOpen}
          onOpenProject={(id) => onRoute("page:" + id)}
          onOpenBoard={(q) => onRoute("board?" + new URLSearchParams({ q, group: "none" }).toString())}
          onOpenUntracked={onOpenUntracked}
        />
      );
    case "graph":
      return (
        <>
        {filter.bar(refresh)}
        <Graph
          due={due}
          board={{ ...board, sessions: board.sessions.filter((x) => filter.board.sessions.some((y) => y.id === x.id)) }}
          openId={open}
          onOpen={onOpen}
          onOpenFull={(id) => onRoute("card:" + id)}
          onClose={onClose}
          onFilterProject={onProject}
        />
        </>
      );
    case "timeline":
      return (
        <>
          {filter.bar(refresh)}
          <Timeline board={filter.board} onOpenSession={onOpen} />
        </>
      );
    case "explore":
      return (
        <Explore
          board={board}
          initialPath={exploreTarget}
          onConsumed={onExploreConsumed}
          onBack={onExploreBack}
          onOpenSettings={() => {
            onSection("explore");
            onRoute("settings");
          }}
        />
      );
    case "diagnostics":
      return <Diagnostics />;
    case "settings":
      return (
        <Settings
          status={status}
          section={section}
          onSection={onSection}
          onOpenDiagnostics={() => onRoute("diagnostics")}
          refresh={refresh}
        />
      );
    default:
      return (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2">
          <span className="text-base font-semibold">{view === "agents" ? "Terminals" : view}</span>
          <span className="text-sm text-ink-muted">
            {view === "agents" ? "Terminal actions are not ported yet (M4)." : "This plugin has no native panel."}
          </span>
        </div>
      );
  }
}
