import type { ReactNode } from "react";
import type { AppStatus, PluginManifest, Session, UpdateInfo } from "../api";
import { useAgents } from "../agents/agents";
import { useBots } from "../agents/bot-api";
import { botState } from "../agents/bot-faces";
import { FRONTEND_PLUGINS } from "../plugins";
import { droppedOutside, popOutAgents, useTermDock, useTermSessions } from "../term/term-api";
import { ArtifactIcon, BoardIcon, BotIcon, CalendarIcon, ChartIcon, GearIcon, LogoMark, SidebarIcon } from "../ui/icons";
import { CountBadge } from "../ui/ui";
import type { View } from "./view";
import { WorkspaceBar } from "./WorkspaceBar";
import { keyHint, useKeymap } from "./keymap";

export const NAV: { key: "sessions" | "agents" | "terminals" | "bots" | "artifacts" | "explore" | "insights"; glyph: ReactNode; label: string; view: View }[] = [
  { key: "sessions", glyph: <BoardIcon />, label: "Sessions", view: "board" },
  { key: "terminals", glyph: "›_", label: "Agents", view: "terminals" },
  { key: "bots", glyph: <BotIcon />, label: "Bots", view: "bots" },
  { key: "artifacts", glyph: <ArtifactIcon />, label: "Artifacts", view: "artifacts" },
  { key: "explore", glyph: "✦", label: "Explore", view: "explore" },
  { key: "insights", glyph: <ChartIcon />, label: "Insights", view: "insights" },
];

// the rail's tab for the current view: plugins are their own, page/db/card views belong to Sessions
export const railKey = (view: View, pluginId: string | null) =>
  view === "plugin" ? `plugin:${pluginId}` : view === "diagnostics" || view === "settings" ? view : NAV.find((n) => n.view === view)?.key ?? "sessions";

// shown beside the icon after a short hover (native titles wait ~1s and can't be styled)
export function RailTip({ label, hint }: { label: string; hint?: string }) {
  return (
    <span
      role="tooltip"
      className="pointer-events-none absolute left-full top-1/2 z-50 ml-2.5 flex -translate-x-1 -translate-y-1/2 items-center gap-1.5 whitespace-nowrap rounded-md border border-line bg-panel px-2 py-1 text-[11.5px] font-medium text-ink opacity-0 shadow-lg transition duration-100 group-hover/rail:translate-x-0 group-hover/rail:opacity-100 group-hover/rail:delay-75 group-focus-visible/rail:translate-x-0 group-focus-visible/rail:opacity-100"
    >
      {label}
      {hint && <span className="font-normal text-ink-muted">· {hint}</span>}
    </span>
  );
}

function RailButton(
  { label, hint, active, disabled, onClick, children, badge, onDragOut }: {
    label: string;
    hint?: string;
    active: boolean;
    disabled?: boolean;
    onClick: () => void;
    children: React.ReactNode;
    badge?: React.ReactNode;
    onDragOut?: () => void; // dragged and released outside the window
  },
) {
  return (
    <button
      type="button"
      aria-label={hint ? `${label}, ${hint}` : label}
      aria-current={active ? "page" : undefined}
      disabled={disabled}
      onClick={onClick}
      draggable={!!onDragOut}
      onDragStart={onDragOut && ((e) => {
        e.dataTransfer.setData("application/x-trame-agents", "all");
        e.dataTransfer.effectAllowed = "move";
      })}
      onDragEnd={onDragOut && ((e) => droppedOutside(e.nativeEvent) && onDragOut())}
      className={`group/rail relative grid h-9 w-9 place-items-center rounded-lg text-[14px] ${
        active
          ? "bg-active-row text-copper"
          : disabled
          ? "text-ink-muted opacity-30"
          : "text-ink-muted hover:bg-active-row/60 hover:text-ink-soft"
      }`}
    >
      {children}
      {badge}
      <RailTip label={label} hint={hint} />
    </button>
  );
}

const dot = (color: string) => (
  <span className="absolute right-1 top-1 h-[7px] w-[7px] rounded-full ring-2 ring-sidebar" style={{ background: color }} />
);
const count = (n: number, tone?: string) => <CountBadge n={n} tone={tone} />;

// Codex-style icon rail: every view one click away, with what needs you as badges; the column beside it follows the view
export function Rail(
  { view, pluginId, plugins, onNav, onOpenPlugin, status, onSettings, update, updateState, onUpdate, sidebar, onToggleSidebar, cards, due, onToggleDue }: {
    view: View;
    due: { count: number; late: boolean; open: boolean }; // dated todos: the badge, and whether their column is shown
    onToggleDue: () => void;
    cards?: readonly Session[]; // to name the card workspaces
    pluginId: string | null;
    plugins: PluginManifest[];
    onNav: (v: View) => void;
    onOpenPlugin: (id: string) => void;
    status: AppStatus | null;
    onSettings: () => void;
    update: UpdateInfo | null;
    updateState: "idle" | "busy" | "done";
    onUpdate: () => void;
    sidebar: boolean | null; // the column beside the rail: shown, hidden, or none for this view
    onToggleSidebar: () => void;
  },
) {
  const { live } = useAgents();
  useKeymap(); // hints follow a remap
  const shells = Object.values(useTermDock().terms).filter((t) => !t.exited).length;
  const agents = useTermSessions().length;
  // asking you something: card agents reporting it, and agents in Trame shells (counted once per card)
  const asking = new Set([
    ...live.filter((l) => l.state === "waiting").map((l) => l.a.session_id),
    ...useTermSessions().filter((x) => x.waiting).map((x) => x.term),
  ]).size;
  const active = due.open ? "due" : railKey(view, pluginId);
  const synced = status?.remote && status.lastSync;
  // the bots' runs: counted here only, never in the Agents badge
  const states = useBots().bots.map((b) => botState(b));
  const botsAsking = states.filter((s) => s === "needs you").length;
  const botsWorking = states.filter((s) => s === "working").length;
  const hintOf = (key: string) =>
    key === "bots"
      ? botsAsking
        ? `${botsAsking} need${botsAsking > 1 ? "" : "s"} you`
        : botsWorking
        ? `${botsWorking} working`
        : undefined
      : key !== "terminals"
      ? undefined
      : asking
      ? `${asking} need${asking > 1 ? "" : "s"} you`
      : [live.length && `${live.length} live`, shells && `${shells} shell${shells > 1 ? "s" : ""}`, agents && "drag out: a window for the agents"]
        .filter(Boolean).join(" · ") ||
        undefined;
  // amber count when agents need you, else a green dot while any works, else the shell count
  const badgeOf = (key: string) =>
    key === "bots"
      ? botsAsking
        ? count(botsAsking, "bg-wait text-black")
        : botsWorking
        ? dot("var(--color-live)")
        : undefined
      : key !== "terminals"
      ? undefined
      : asking
      ? count(asking, "bg-wait text-black")
      : live.length > 0
      ? dot("var(--color-live)")
      : shells > 0
      ? count(shells)
      : undefined;
  const shown = plugins.filter((p) => p.enabled && FRONTEND_PLUGINS.some((f) => f.id === p.id && f.Panel));
  return (
    <nav aria-label="Views" className="flex w-[52px] shrink-0 flex-col items-center gap-1 border-r border-line py-3">
      <div className="mb-3">
        <LogoMark debug={status?.debug} />
      </div>
      <WorkspaceBar cards={cards} />
      <div className="my-1.5 h-px w-6 bg-line" />
      {/* always rendered, so the icons below never shift between views */}
      <RailButton
        label={sidebar === null ? "No sidebar in this view" : sidebar ? "Hide sidebar" : "Show sidebar"}
        hint={sidebar === null ? undefined : keyHint("app.sidebar") || undefined}
        active={false}
        disabled={sidebar === null}
        onClick={onToggleSidebar}
      >
        <SidebarIcon />
      </RailButton>
      {NAV.map((n) => (
        <RailButton
          key={n.key}
          label={n.label}
          hint={hintOf(n.key)}
          active={active === n.key}
          onClick={() => onNav(n.view)}
          badge={badgeOf(n.key)}
          // drag the agents out of the window: they move to one of their own
          onDragOut={n.key === "terminals" && agents > 0 ? popOutAgents : undefined}
        >
          {n.glyph}
        </RailButton>
      ))}
      <RailButton
        label="Due"
        hint={due.count ? `${due.count} this week${due.late ? ", some late" : ""}` : undefined}
        active={due.open}
        onClick={onToggleDue}
        badge={due.count ? count(due.count, due.late ? "bg-blocked/25 text-blocked" : undefined) : undefined}
      >
        <CalendarIcon />
      </RailButton>
      {shown.length > 0 && <div className="my-1.5 h-px w-6 bg-line" />}
      {shown.map((p) => (
        <RailButton
          key={p.id}
          label={p.label}
          hint={p.badge ? String(p.badge) : undefined}
          active={active === `plugin:${p.id}`}
          onClick={() => onOpenPlugin(p.id)}
          badge={p.badge ? count(p.badge, "bg-copper/25 text-copper") : undefined}
        >
          {p.glyph}
        </RailButton>
      ))}
      <div className="flex-1" />
      {(update?.available || update?.applied) && (
        <RailButton
          label={updateState === "done" ? "updated — restart Trame to finish" : `update to v${update.latest}`}
          active={false}
          onClick={onUpdate}
        >
          <span className="text-[12px] text-copper">{updateState === "done" ? "↻" : "↑"}</span>
        </RailButton>
      )}
      <span className="group/rail relative grid h-5 w-9 place-items-center" tabIndex={0}>
        <span className="h-[7px] w-[7px] rounded-full" style={{ background: synced ? "var(--color-active)" : "var(--color-done)" }} />
        <RailTip
          label={status ? (status.remote ? (status.lastSync ? "Synced" : "Sync pending…") : "Local only") : "…"}
          hint={status?.nodeId}
        />
      </span>
      <RailButton label="Settings" active={view === "settings"} onClick={onSettings}>
        <GearIcon />
      </RailButton>
    </nav>
  );
}
