import { useState, type ReactNode } from "react";
import { Settings } from "lucide-react";
import { BoardIcon, BotIcon, CalendarIcon, ChartIcon, SidebarIcon } from "../ui/icons";
import { useBots } from "../agents/bot-api";
import { botState } from "../agents/bot-faces";
import type { AppStatus, PluginManifest } from "../api";
import { droppedOutside, popOutAgents, useTermDock, useTermSessions } from "../term/term-api";
import { useUpdateSnapshot, runUpdate } from "./update";
import { CountBadge } from "../ui/ui";
import { keysOf, showCombo, useKeymap } from "./keymap";

function RailButton({
  label,
  hint,
  id,
  active,
  disabled,
  onClick,
  badge,
  children,
  onDragOut,
}: {
  label: string;
  hint?: string;
  id?: string;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
  badge?: ReactNode;
  onDragOut?: () => void; // dragged and released outside the window
}) {
  const [hover, setHover] = useState(false);
  return (
    <button
      id={id ?? "rail-"+label.toLowerCase().replace(/ /g, "-")}
      aria-label={label}
      className={`relative flex h-9 w-9 items-center justify-center rounded-lg ${active ? "bg-active-row text-copper" : disabled ? "text-ink-muted opacity-30" : "text-ink-muted hover:bg-active-row hover:text-ink-soft"}`}
      onClick={disabled ? undefined : onClick}
      draggable={!!onDragOut}
      dragPreview={onDragOut && label}
      onDragStart={onDragOut && ((e) => e.dataTransfer.setData("application/x-trame-agents", "all"))}
      onDragEnd={onDragOut && ((e) => droppedOutside(e) && onDragOut())}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      {children}
      {badge}
      {hover && <RailTip label={label} hint={hint} />}
    </button>
  );
}

// beside the icon, centred on it (upstream's -translate-y-1/2 as a full-height row)
function RailTip({ label, hint }: { label: string; hint?: string }) {
  return (
    <span className="pointer-events-none absolute inset-y-0 left-full z-50 ml-2.5 flex flex-row items-center">
      <span role="tooltip" className="flex flex-row items-center gap-1.5 whitespace-nowrap rounded-md border border-line bg-panel px-2 py-1 text-[11.5px] font-medium text-ink shadow-lg">
        {label}
        {hint && <span className="font-normal text-ink-muted">· {hint}</span>}
      </span>
    </span>
  );
}

function SyncDot({ synced, label, hint }: { synced: boolean; label: string; hint?: string }) {
  const [hover, setHover] = useState(false);
  return (
    <div className="relative flex h-5 w-9 items-center justify-center" onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
      <div className={`h-[7px] w-[7px] rounded-full ${synced ? "bg-active" : "bg-done"}`} />
      {hover && <RailTip label={label} hint={hint} />}
    </div>
  );
}

export function Rail({
  view,
  onRoute,
  onHome,
  workspaces,
  sidebar,
  toggleSidebar,
  status,
  working,
  waiting: waitingCards,
  dueCount,
  late,
  dueOpen,
  onToggleDue,
  onPopOutBots,
  plugins,
}: {
  view: string;
  onRoute: (view: string) => void;
  onHome: () => void;
  workspaces: ReactNode;
  sidebar: boolean | null;
  toggleSidebar: () => void;
  status: AppStatus | null;
  working: number;
  waiting: string[]; // session ids of live card agents asking you something
  dueCount: number;
  late: boolean;
  dueOpen: boolean;
  onToggleDue: () => void;
  onPopOutBots: () => void;
  plugins: PluginManifest[];
}) {
  useKeymap(); // hints follow a remap
  const shells = Object.values(useTermDock().terms).filter((t) => !t.exited).length;
  const { info: update, state: updateState } = useUpdateSnapshot();
  const agents = useTermSessions().length;
  // asking you something: card agents reporting it, and agents in Trame shells (counted once per card)
  const waiting = new Set([...waitingCards, ...useTermSessions().filter((x) => x.waiting).map((x) => x.term)]).size;
  // the bots' runs: counted here only, never in the Agents badge
  const botStates = useBots().bots.map((b) => botState(b));
  const botsAsking = botStates.filter((s) => s === "needs you").length;
  const botsWorking = botStates.filter((s) => s === "working").length;
  const sessionsActive = !["agents", "bots", "explore", "insights", "diagnostics", "settings", "due"].includes(view) &&
    !view.startsWith("plugin:") && !view.startsWith("settings:");
  const synced = status?.remote && status.lastSync;
  const divider = <div className="my-1.5 h-px w-6 bg-line" />;
  const badge = (n: number, tone?: string) => n > 0 && <CountBadge n={n} tone={tone} />;
  const hintOf = (id: string) => keysOf(id).map((k) => showCombo(k)).join(", ") || undefined;
  return (
    <div className="relative z-10 flex h-full w-[52px] shrink-0 flex-col items-center gap-1 border-r border-line bg-sidebar py-3">
      <div
        className={`relative mb-3 h-[26px] w-[26px] rounded-[7px] ${status?.debug ? "bg-[#5b8fd6]" : "bg-copper"}`}
      >
        <div className="absolute left-[6px] top-[11px] h-[3.5px] w-[14px] rounded-full bg-copper-ink/85" />
        <div className="absolute left-[11.5px] top-[6px] h-[14px] w-[3.5px] rounded-full bg-copper-ink/55" />
      </div>
      {workspaces}
      {divider}
      <RailButton
        label={sidebar === null ? "No sidebar in this view" : sidebar ? "Hide sidebar" : "Show sidebar"}
        hint={sidebar === null ? undefined : hintOf("app.sidebar")}
        disabled={sidebar === null}
        onClick={toggleSidebar}
      >
        <SidebarIcon />
      </RailButton>
      <RailButton label="Sessions" active={sessionsActive} onClick={onHome}>
        <BoardIcon />
      </RailButton>
      <RailButton
        label="Agents"
        hint={waiting ? `${waiting} need${waiting > 1 ? "" : "s"} you` : [working && `${working} live`, shells && `${shells} shell${shells > 1 ? "s" : ""}`, agents && "drag out: a window for the agents"].filter(Boolean).join(" · ") || undefined}
        id="agents-toggle"
        active={view === "agents"}
        onClick={() => onRoute("agents")}
        // drag the agents out of the window: they move to one of their own
        onDragOut={agents > 0 ? popOutAgents : undefined}
        badge={
          waiting
            ? badge(waiting, "bg-wait text-black")
            : working > 0
            ? <div className="absolute right-1 top-1 h-[7px] w-[7px] rounded-full bg-live ring-2 ring-sidebar" />
            : badge(shells)
        }
      >
        <span className="text-[14px] leading-none">›_</span>
      </RailButton>
      <RailButton
        label="Bots"
        hint={botsAsking ? `${botsAsking} need${botsAsking > 1 ? "" : "s"} you` : botsWorking ? `${botsWorking} working` : "drag out: a window for the bots"}
        id="bots-toggle"
        active={view === "bots"}
        onClick={() => onRoute("bots")}
        onDragOut={onPopOutBots}
        badge={
          botsAsking
            ? badge(botsAsking, "bg-wait text-black")
            : botsWorking > 0
            ? <div className="absolute right-1 top-1 h-[7px] w-[7px] rounded-full bg-live ring-2 ring-sidebar" />
            : undefined
        }
      >
        <BotIcon />
      </RailButton>
      <RailButton label="Explore" active={view === "explore"} onClick={() => onRoute("explore")}>
        ✦
      </RailButton>
      <RailButton id="rail-insights" label="Insights" active={view === "insights"} onClick={() => onRoute("insights")}>
        <ChartIcon />
      </RailButton>
      <RailButton
        label="Due"
        hint={dueCount ? `${dueCount} this week${late ? ", some late" : ""}` : undefined}
        active={dueOpen}
        badge={badge(dueCount, late ? "bg-blocked/25 text-blocked" : undefined)}
        onClick={onToggleDue}
      >
        <CalendarIcon />
      </RailButton>
      {plugins.length > 0 && divider}
      {plugins.map((p) => (
        <RailButton
          key={p.id}
          id={"rail-plugin-" + p.id}
          label={p.label}
          active={view === "plugin:" + p.id}
          onClick={() => onRoute("plugin:" + p.id)}
          badge={badge(p.badge || 0, "bg-copper/25 text-copper")}
        >
          {p.glyph}
        </RailButton>
      ))}
      <div className="flex-1" />
      {(update?.available || update?.applied) && (
        <RailButton
          id="rail-update"
          label={updateState === "done" ? "updated — restart Trame to finish" : `update to v${update.latest}`}
          onClick={runUpdate}
        >
          <span className="text-[12px] text-copper">{updateState === "done" ? "↻" : "↑"}</span>
        </RailButton>
      )}
      <SyncDot synced={!!synced} label={status ? (status.remote ? (status.lastSync ? "Synced" : "Sync pending…") : "Local only") : "…"} hint={status?.nodeId} />
      <RailButton id="rail-settings" label="Settings" active={view === "settings" || view.startsWith("settings:plugin:")} onClick={() => onRoute("settings")}>
        <Settings size={15} />
      </RailButton>
    </div>
  );
}
