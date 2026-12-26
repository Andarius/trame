// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/term/TerminalDock.tsx (licenses/trame-MIT.txt).

import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { AgentPresence } from "../agents/presence";
import { createPortal, type HostRef, useView, useWindowFocused } from "../reconciler";
import { addKeyListener } from "../reconciler/services";
import type { BoardData, Project } from "../api";
import { shellProject } from "./project-for";
import { AgentIcon, appConfirm, EntityIcon, IconButton, MenuRow, Popover, PresenceDot } from "./controls";
import { useLocalStorage } from "./preferences";
import { needsYou } from "./attention";
import { ChevronIcon, MaximizeIcon, PinIcon, PlusIcon, PopOutIcon, SidebarIcon, SplitDownIcon, SplitRightIcon, TerminalIcon } from "../ui/icons";
import { moveIn } from "./move-in";
import { keysOf, pressed, showCombo } from "../app/keymap";
import { AccountDot, AccountTag, useClaudeAccounts } from "../agents/claude-accounts";
import { NewTerminalDialog } from "./NewTerminalDialog";
import { TerminalView, useTermLook } from "./TerminalView";
import { claudeEnv } from "./shell-quote";
import {
  closeTab,
  dismissTerminals,
  droppedOutside,
  handOff,
  ownTab,
  type DropSide,
  findTerminal,
  focusPane,
  leaves,
  liveCwd,
  seeTerm,
  termNow,
  sessionName,
  useTermSessions,
  useUnseenTerms,
  mergeTab,
  MAX_PANES,
  moveTerm,
  groups,
  isGroup,
  joinPane,
  type PaneGroup,
  type PaneNode,
  resizeSplit,
  type SplitDir,
  type TermTab,
  openTerminal,
  openTerminalAt,
  popOut,
  selectTab,
  setDockMax,
  setDockOpen,
  NEW_TERMINAL,
  setTermDrag,
  splitTerminal,
  tabCards,
  type TermAgent,
  type TermDrag,
  type TermNow,
  termAgents,
  useTermDock,
} from "./term-api";

// a tab's mark: its project's icon (or colour), else the agent running in it, else a plain shell's
function TabMark({ project, agent }: { project: Project | null; agent?: string | null }) {
  if (project?.icon) return <EntityIcon icon={project.icon} size={14} />;
  if (project?.color) return <span className="inline-block h-2 w-2 shrink-0 rounded-full" style={{ background: project.color }} />;
  if (agent) return <AgentIcon a={{ harness: agent, icon: null }} />;
  return <span className="shrink-0 text-ink-faint"><TerminalIcon size={13} /></span>;
}

// the board, for the pane strips' project marks
const BoardContext = createContext<BoardData | null>(null);

const HEIGHT_CODEC = { parse: (r: string) => Math.max(120, Number(r) || 300), stringify: String };
// pinned shells, by terminal id (ids survive restarts; tab ids don't)
const PINS_CODEC = {
  parse: (r: string): string[] => {
    const v: unknown = JSON.parse(r);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  },
  stringify: (v: string[]) => JSON.stringify(v),
};

// the card's project, else the shell's own, else its folder's
const projectOf = (
  board: BoardData | null | undefined,
  card: string | null | undefined,
  cwd: string | undefined,
  project?: string | null,
) => {
  const id = shellProject(board, { card, cwd, project });
  return board?.projects.find((p) => p.id === id) ?? null;
};

// The Terminals view narrows the dock to one card's tabs, a project's shells, plain ones, or keeps all of them.
export type DockScope = { all?: boolean; term?: string | null; card: string | null; project: string | null; cwd: string | null };

// Bottom panel of embedded terminals: a tab strip that stays when collapsed, shells kept mounted.
// With a `scope` it is the Terminals view's center instead: always open, full size, one card's tabs.
// Both are the same mounted component, so moving between them never remounts (and replays) a shell.
export default function TerminalDock(
  { board, scope, onScope, details = null, onToggleDetails, cover: coverNode, kept, keptActive = false, onUncover, onAgent, presence, onLink, visible = true }: {
    board?: BoardData | null;
    visible?: boolean;
    presence: AgentPresence;
    onLink: (url: string) => void;
    scope?: DockScope | null;
    onScope?: (card: string | null, project: string | null) => void; // show another card's or project's shells
    details?: boolean | null; // the side panel (a tool window of the right stripe) is shown; null = nothing to show in it
    onToggleDetails?: () => void;
    kept?: React.ReactNode; // covers that stay mounted while hidden (agent runs); they position themselves over the panes
    keptActive?: boolean; // a kept cover is showing
    cover?: React.ReactNode; // shown over the panes (a past session, All sessions); the tabs stay above it
    onUncover?: (term: string) => void; // a tab clicked while covered, or a shell dropped on the tabs: show that shell's group
    onAgent?: (run: string) => void; // a new session the user sends to the agent view
  },
) {
  const cover = coverNode ?? (keptActive ? true : null);
  const dock = useTermDock();
  const { terms, tabs: allTabs } = dock;
  // the window this dock is in: the main one (null), or a project's own
  const view = useView();
  // a shell running a /rename-d agent session is called by that name, and shows the agent's icon
  const sessions = useTermSessions(visible);
  const named = new Map(sessions.map((x) => [x.term, sessionName(x)]));
  const agentIn = new Map(sessions.map((x) => [x.term, x.agent]));
  const sessionIn = new Map(sessions.map((x) => [x.term, x]));
  const unseen = useUnseenTerms(visible);
  const inScope = (t: TermTab) => {
    if (scope!.all) return true;
    if (scope!.term && leaves(t.root).includes(scope!.term)) return true;
    const onBoard = (c: string) => !!board?.sessions.some((s) => s.id === c);
    const known = (p: string | null | undefined) => (p && board?.projects.some((x) => x.id === p) ? p : null);
    const cardProject = (c: string | null | undefined) => known(board?.sessions.find((s) => s.id === c)?.client_id);
    // a shell's project, as the sidebar groups it
    const projectOf = (id: string) => shellProject(board, terms[id]);
    const lead = scope!.term ? terms[scope!.term] : undefined;
    const card = lead ? (lead.card && onBoard(lead.card) ? lead.card : null) : scope!.card;
    // a project's agent or card: every tab of that project, so projects don't share one strip
    const project = lead ? projectOf(scope!.term!) : card ? cardProject(card) : known(scope!.project);
    // a card with no shell yet keeps its own empty strip, with its start buttons
    const bare = !lead && card !== null && !allTabs.some((x) => tabCards(x, terms).includes(card));
    if (project && !bare) return leaves(t.root).some((id) => projectOf(id) === project);
    // no project: the card's tabs, else the shells with no card on this board and no project
    const cards = tabCards(t, terms);
    if (card !== null) return cards.includes(card);
    if (cards.some(onBoard)) return false;
    return leaves(t.root).every((id) => !projectOf(id));
  };
  // a pinned tab comes first and shows in every scope; its own key, as the sidebar's agent pins use trame:termPinned
  const [pins, setPins] = useLocalStorage<string[]>("trame:termTabPins", [], PINS_CODEC);
  const pinned = (t: TermTab) => leaves(t.root).some((id) => pins.includes(id));
  const togglePin = (t: TermTab) => {
    const ids = leaves(t.root);
    const on = pinned(t);
    setPins((p) => [...p.filter((id) => terms[id] && !ids.includes(id)), ...(on ? [] : ids)]);
  };
  const shownTabs = scope ? allTabs.filter((t) => pinned(t) || inScope(t)) : allTabs;
  const tabs = [...shownTabs.filter(pinned), ...shownTabs.filter((t) => !pinned(t))];
  // the scoped card's Claude runs in a terminal outside Trame: offer to move it here
  const { live } = presence;
  const scopeCard = scope?.card ? board?.sessions.find((s) => s.id === scope.card) : undefined;
  const scopedRunning = scopeCard && Object.values(terms).some((term) => term.card === scopeCard.id);
  const outside = !scopedRunning && scopeCard?.claude_id && scopeCard.agent === "claude" && live.some((l) => l.a.session_id === scopeCard.id) ? scopeCard : null;
  const [moveError, setMoveError] = useState<string | null>(null);
  const moveHere = async () => {
    setMoveError(null);
    try {
      await moveIn({ session: outside!.claude_id!, card: outside!.id, title: `Claude · ${outside!.title}` }, view);
    } catch (e) {
      setMoveError(e instanceof Error ? e.message : String(e));
    }
  };
  const active = tabs.some((t) => t.id === dock.active) ? dock.active : tabs[0]?.id ?? null;
  const open = visible && (!!scope || dock.open);
  const full = !!scope || (open && dock.max);
  const [height, setHeight] = useLocalStorage<number>("trame:termHeight", 300, HEIGHT_CODEC);
  const resize = useRef<{ y: number; h: number } | null>(null);
  const [resizing, setResizing] = useState(false);
  const root = useRef<HostRef>(null);
  const [error, setError] = useState<string | null>(null);
  const { look, zoom } = useTermLook(open);
  // the window's height: the dock grows up to it less 120px
  const [windowHeight, setWindowHeight] = useState(0);
  const current = tabs.find((t) => t.id === active);
  const canSplit = !!current && groups(current.root).length < MAX_PANES;
  // the New terminal dialog (+, ⌘T, the empty view), optionally with an agent preselected
  // `into`: ⌘T opens it as a tab of the focused pane, + as a new dock tab
  const [newTerm, setNewTerm] = useState<{ agent?: string; cwd?: string | null; into?: boolean } | null>(null);
  // its "Here" is the folder the focused shell is in now
  const openNew = async (agent?: string, into = false) =>
    setNewTerm({ agent, cwd: current ? await liveCwd(current.focus) : null, into });
  // the agents' own window's + asks for it as the tab bar's + does
  const latestNew = useRef(openNew);
  latestNew.current = openNew;
  useEffect(() => {
    const on = () => void latestNew.current();
    window.addEventListener(NEW_TERMINAL, on);
    return () => window.removeEventListener(NEW_TERMINAL, on);
  }, []);
  // the pane filling its tab (Konsole's Ctrl+Shift+E), the others kept mounted behind it
  const [zoomed, setZoomed] = useState<string | null>(null);
  const split = (dir: "row" | "col") => {
    setZoomed(null);
    if (current && dock.active !== current.id) selectTab(current.id);
    void splitTerminal(dir, view).catch((e: Error) => setError(e.message));
  };
  // a tab or a shell being dragged onto the panes (Konsole-style layout)
  const drag = dock.drag;
  const hoverTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // a shell dragged from a pane it shares, or from the sidebar, over the tab row: the tab it would land before (null: last)
  const [slot, setSlot] = useState<string | null>();
  const tabNodes = useRef(new Map<string, HostRef>()).current;
  const from = drag?.kind === "term" ? dock.tabs.find((t) => leaves(t.root).includes(drag.id)) : undefined;
  const loose = drag?.kind === "term" && !dock.out[drag.id] && !(from && leaves(from.root).length === 1) ? drag.id : null;
  const slotAt = (e: React.DragEvent, i: number) => {
    const r = tabNodes.get(tabs[i].id)?.getBoundingClientRect();
    const next = tabs.slice(r && e.clientX > r.left + r.width / 2 ? i + 1 : i);
    return next.find((t) => !pinned(t))?.id ?? null;
  };
  const toRow = (at: (e: React.DragEvent) => string | null) => loose ? {
    onDragOver: (e: React.DragEvent) => {
      e.preventDefault();
      setSlot(at(e));
    },
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      clearTimeout(hoverTimer.current);
      setSlot(undefined);
      setTermDrag(null);
      ownTab(loose, at(e), view ?? undefined);
      if (cover || (scope && !scope.all)) onUncover?.(loose);
    },
  } : {};
  const landing = loose ? slot : undefined;
  // the tab right-clicked: close the others, or those to its left or right
  const [tabMenu, setTabMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const closeTabs = async (ids: string[]) => {
    const n = ids.length;
    if (!(await appConfirm(`Close ${n} tab${n === 1 ? "" : "s"}? Agents keep running, in the sidebar; other shells end.`, "Close", view))) return;
    for (const id of ids) await closeTab(id);
  };
  // the tab shown before the current one: dragging what the current tab holds drops it beside that one
  const [last, setLast] = useState<string | null>(null);
  const shownTab = useRef(active);
  useEffect(() => {
    if (active && active !== shownTab.current) setLast(shownTab.current);
    shownTab.current = active;
  }, [active]);
  // all the shown tab holds is being dragged (its row, card or tab): it can't split with itself, so over the panes
  // the tab before it shows until the drag ends
  const held = drag && (drag.kind === "card"
    ? drag.tab
    : drag.kind === "tab" ? drag.id : allTabs.find((t) => leaves(t.root).length === 1 && t.focus === drag.id)?.id);
  const [over, setOver] = useState<TermDrag | null>(null);
  const beside = held && held === active
    ? (allTabs.find((t) => t.id === last && t.id !== active) ?? tabs.find((t) => t.id !== active))?.id
    : undefined;
  const [agents, setAgents] = useState<TermAgent[] | null>(null);
  useEffect(() => { if (scope && !tabs.length) void termAgents().then(setAgents); }, [!!scope, tabs.length]);
  useEffect(() => () => clearTimeout(hoverTimer.current), []);
  // the focused pane of the shown tab, in a focused window, has been seen
  const windowFocused = useWindowFocused();
  const seen = open && !cover && windowFocused ? current?.focus : undefined;
  useEffect(() => {
    if (seen) seeTerm(seen);
  }, [seen, unseen]);
  const lead = current ? terms[current.focus] : null;
  const cwd = lead?.cwd ?? scope?.cwd ?? null;
  const card = scope && !scope.all ? scope.card : lead?.card ?? null;
  // one agent session's view hides any other shell: switch to the new one's card or project
  const opened = (c: string | null, p: string | null) => {
    if (scope && !scope.all && (scope.term || c !== scope.card || (!c && p !== scope.project))) onScope?.(c, p);
  };
  // ⌘N: a new session of the focused pane's agent, on its account and in its folder, as a tab of that pane
  // (not one hidden under a cover; the agent view answers it itself)
  const agentHere = !cover && current ? sessions.find((s) => s.term === current.focus) : undefined;
  const accounts = useClaudeAccounts();
  const starting = useRef(false);
  const openSame = async () => {
    if (!current || !agentHere || starting.current) return;
    starting.current = true;
    try {
      const { agent, account } = agentHere;
      const label = (await termAgents()).find((a) => a.command.split(" ").pop() === agent)?.label ?? agent;
      const mark = accounts.find((a) => !a.default && a.dir === account)?.name;
      const project = shellProject(board, lead);
      const run = { command: `${claudeEnv(account)}${agent}`, title: mark ? `${label} · ${mark}` : label };
      await openTerminal({ cwd: await liveCwd(current.focus), card: null, project, ...run }, { tab: current.id, term: current.focus }, view);
      opened(null, project);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      starting.current = false;
    }
  };
  const maxHeight = windowHeight ? windowHeight - 120 : Infinity;
  const onDrag = (e: React.MouseEvent) => {
    if (!resize.current) return;
    setHeight(Math.min(maxHeight, Math.max(120, resize.current.h + resize.current.y - e.clientY)));
  };

  const onTermKey: React.KeyboardEventHandler = (e) => {
    if (e.defaultPrevented) return;
    const run = (action: () => void) => {
      e.preventDefault();
      e.stopPropagation();
      action();
    };
    const on = (id: string) => pressed(id, e);
    const step = (by: number) => {
      const index = tabs.findIndex((t) => t.id === active);
      run(() => selectTab(tabs[(index + by + tabs.length) % tabs.length].id));
    };
    if (zoom(e)) run(() => {});
    else if (on("term.newHere")) run(() => void openNew(undefined, true));
    else if (agentHere && on("term.newSame")) run(() => void (e.repeat || openSame()));
    else if (on("term.new")) run(() => void openNew());
    else if (on("term.close") && current) {
      run(() => void dismissTerminals([current.focus]));
    } else if (on("app.findTerminal")) run(findTerminal);
    else if (on("term.splitRight")) run(() => split("row"));
    else if (on("term.splitDown")) run(() => split("col"));
    else if (on("term.zoom") && current) {
      run(() => groups(current.root).length > 1
        ? setZoomed(zoomed === current.focus ? null : current.focus)
        : !scope && setDockMax(!full));
    } else if (tabs.length > 1 && on("term.prevTab")) step(-1);
    else if (tabs.length > 1 && on("term.nextTab")) step(1);
    else if (!on("app.agents") && !on("term.findAgent")) e.stopPropagation();
  };
  useEffect(() => {
    if (!visible || newTerm) return;
    const shortcut = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const same = !!agentHere && pressed("term.newSame", e);
      if (!same && !pressed("term.newHere", e)) return;
      e.preventDefault();
      if (!same) void openNew(undefined, true);
      else if (!e.repeat) void openSame();
    };
    return addKeyListener(view, shortcut);
  }, [visible, newTerm, current?.focus, agentHere, view]);
  return (
    <>
    <div
      id="terminal-dock"
      ref={root}
      className={`relative flex flex-col bg-panel ${full ? "min-h-0 flex-1" : "shrink-0 border-t border-line"}`}
      style={open && !full ? { height: Math.min(height, maxHeight) } : undefined}
    >
      {!full && createPortal(
        <div className="pointer-events-none absolute inset-0" onLayout={(box) => setWindowHeight(box.height)} />,
      )}
      {open && !full && (
        <div className="absolute -top-1 left-0 right-0 z-10 h-2 cursor-row-resize"
          onMouseDown={(e) => {
            if (e.button !== 0) return;
            resize.current = { y: e.clientY, h: root.current?.getBoundingClientRect().height ?? height };
            setResizing(true);
          }}
        />
      )}
      {/* over the whole window while dragging, so the drag never loses the mouse */}
      {resizing && createPortal(<div className="absolute inset-0 z-50 cursor-row-resize"
        onMouseMove={onDrag} onMouseUp={(e) => {
          onDrag(e);
          resize.current = null;
          setResizing(false);
        }} />)}
      <div className="flex h-9 shrink-0 flex-row items-center gap-1 px-2 text-xs" {...toRow(() => null)}
        onDragLeave={loose ? () => setSlot(undefined) : undefined}>
        <span className="pr-1 text-[11px] font-medium text-ink-muted">{scope ? "Agents" : "Terminal"}</span>
        {/* scrollbar hidden: it overlays the tab labels; the wheel scrolls the strip sideways */}
        <div
          className="flex min-w-0 flex-row items-stretch self-stretch border-l border-line overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          onWheel={(e) => {
            if (e.deltaX === 0) e.currentTarget.scrollLeft += e.deltaY;
          }}
        >
          {tabs.map((t, i) => {
            const panes = leaves(t.root);
            const lead = terms[t.focus];
            const name = named.get(t.focus) ?? panes.map((p) => named.get(p)).find(Boolean) ?? lead?.title;
            const agent = agentIn.get(t.focus) ?? panes.map((p) => agentIn.get(p)).find(Boolean);
            const project = projectOf(board, lead?.card, lead?.cwd, lead?.project);
            const exited = panes.every((p) => terms[p]?.exited);
            const why = needsYou(panes.map((p) => sessionIn.get(p)), unseen);
            return (
              <div
                key={t.id}
                ref={(node) => { if (node) tabNodes.set(t.id, node); else tabNodes.delete(t.id); }}
                draggable
                {...toRow((e) => slotAt(e, i))}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setTabMenu({ id: t.id, x: e.clientX, y: e.clientY });
                }}
                title="drag onto a pane to split it with this tab"
                onDragStart={(e) => {
                  e.dataTransfer.setData("application/x-trame-tab", t.id);
                  setTermDrag({ kind: "tab", id: t.id });
                }}
                // dropped outside the window: its focused shell gets a window of its own
                onDragEnd={(e) => {
                  clearTimeout(hoverTimer.current);
                  setTermDrag(null);
                  if (droppedOutside(e)) popOut(t.focus);
                }}
                // hovering another tab while dragging shows it, to drop into its panes
                onDragEnter={() => {
                  clearTimeout(hoverTimer.current);
                  if (drag && !(drag.kind === "tab" && drag.id === t.id)) {
                    hoverTimer.current = setTimeout(() => selectTab(t.id), 400);
                  }
                }}
                onDragLeave={() => {
                  clearTimeout(hoverTimer.current);
                  setSlot(undefined);
                }}
                className={`group relative flex w-56 min-w-0 shrink-0 cursor-grab flex-row items-center gap-1 border-r border-line pl-3 pr-1.5 text-[13px] ${
                  t.id === active && open && !cover
                    ? `bg-tab-active ${why ? "text-wait" : "text-ink"}`
                    : why
                    ? "bg-wait/10 text-wait"
                    : "text-ink-muted hover:bg-hover hover:text-ink-soft"
                } ${drag?.kind === "tab" && drag.id === t.id ? "opacity-50" : ""}`}
              >
                {(landing === t.id || (landing === null && i === tabs.length - 1)) && (
                  <span className={`pointer-events-none absolute bottom-0 top-0 w-[2px] bg-copper ${landing ? "left-0" : "right-0"}`} />
                )}
                <button
                  type="button"
                  title={[name, project ? `${project.name} · ${lead?.cwd}` : lead?.cwd].filter(Boolean).join("\n")}
                  className="flex min-w-0 flex-1 flex-row items-center gap-2 self-stretch"
                  onClick={() => {
                    if (cover) onUncover?.(t.focus);
                    if (t.id === active && open && !scope) setDockOpen(false);
                    else selectTab(t.id);
                  }}
                >
                  <TabMark project={project ?? null} agent={agent} />
                  <span className={`min-w-0 truncate ${exited ? "opacity-50" : ""}`}>{name}</span>
                  {why && (
                    <span title={why} className="flex">
                      <PresenceDot state="waiting" />
                    </span>
                  )}
                  {panes.length > 1 && <span className="pl-1 text-[10px] text-ink-faint">{panes.length}</span>}
                </button>
                {pinned(t) ? (
                  <IconButton
                    aria-label={`Unpin ${name}`}
                    title="pinned: first in the strip, in every project (click to unpin)"
                    className="shrink-0 px-1 text-copper"
                    onClick={() => togglePin(t)}
                  >
                    <PinIcon size={12} />
                  </IconButton>
                ) : (
                  <IconButton
                    tone="close"
                    aria-label={`Close ${name}`}
                    title="close (an agent keeps running, in the sidebar)"
                    className={`shrink-0 px-1 ${t.id === active && open && !cover ? "" : "opacity-0 group-hover:opacity-100"}`}
                    onClick={() => void closeTab(t.id)}
                  >
                    ×
                  </IconButton>
                )}
                {tabMenu?.id === t.id && (
                  <Popover point={tabMenu} onClose={() => setTabMenu(null)} className="w-48">
                    <MenuRow
                      onClick={() => {
                        setTabMenu(null);
                        togglePin(t);
                      }}
                    >
                      {pinned(t) ? "Unpin tab" : "Pin tab"}
                    </MenuRow>
                    {/* pinned tabs are left out: unpin one, or Ctrl+Shift+W, to close it */}
                    {([
                      ["Close other tabs", tabs.filter((x) => x.id !== t.id)],
                      ["Close tabs to the left", tabs.slice(0, i)],
                      ["Close tabs to the right", tabs.slice(i + 1)],
                    ] as const).map(([label, all]) => [label, all.filter((x) => !pinned(x))] as const).map(([label, group]) => (
                      <MenuRow
                        key={label}
                        disabled={group.length === 0}
                        className="hover:text-blocked disabled:opacity-40"
                        onClick={() => {
                          setTabMenu(null);
                          void closeTabs(group.map((x) => x.id));
                        }}
                      >
                        {label}
                      </MenuRow>
                    ))}
                  </Popover>
                )}
              </div>
            );
          })}
        </div>
        <div className="relative shrink-0">
          <IconButton
            id="term-new"
            tone="close"
            className="flex h-7 w-7 items-center justify-center rounded-md hover:bg-hover"
            title={`new tab: terminal or agent (${keysOf("term.newHere").map((k) => showCombo(k)).join(", ")}) · same agent, same folder (${keysOf("term.newSame").map((k) => showCombo(k)).join(", ")})`}
            aria-label="New terminal or agent"
            onClick={() => void openNew()}
          >
            <PlusIcon size={16} />
          </IconButton>
        </div>
        <div className="flex-1" />
        {canSplit && (
          <>
            <IconButton tone="close" className="flex h-7 w-7 items-center justify-center rounded-md hover:bg-hover" id="term-split-right" title="split right (⌘D, Ctrl+()" aria-label="Split right" onClick={() => split("row")}>
              <SplitRightIcon size={16} />
            </IconButton>
            <IconButton tone="close" className="flex h-7 w-7 items-center justify-center rounded-md hover:bg-hover" id="term-split-down" title="split down (⌘⇧D, Ctrl+))" aria-label="Split down" onClick={() => split("col")}>
              <SplitDownIcon size={16} />
            </IconButton>
          </>
        )}
        {current && (
          <IconButton
            tone="close"
            className="flex h-7 w-7 items-center justify-center rounded-md hover:bg-hover"
            id="term-popout"
            title="open the focused shell in its own window"
            aria-label="Pop out the focused shell"
            onClick={() => popOut(current.focus)}
          >
            <PopOutIcon />
          </IconButton>
        )}
        {scope && details !== null && (
          <IconButton
            tone="close"
            className="flex h-7 w-7 items-center justify-center rounded-md hover:bg-hover"
            title={`${details ? "hide" : "show"} the side panel (${keysOf("app.details").map((k) => showCombo(k)).join(", ")})`}
            aria-label={details ? "Hide the side panel" : "Show the side panel"}
            onClick={onToggleDetails}
          >
            <SidebarIcon right />
          </IconButton>
        )}
        {!scope && (
        <>
        <IconButton
          tone="close"
          className="flex h-7 w-7 items-center justify-center rounded-md hover:bg-hover"
          id="term-maximize"
          title={full ? "restore (Ctrl+Shift+`)" : "fill the view (Ctrl+Shift+`)"}
          aria-label={full ? "Restore terminal" : "Maximize terminal"}
          onClick={() => setDockMax(!full)}
        >
          <MaximizeIcon restore={full} />
        </IconButton>
        <IconButton
          tone="close"
          className="flex h-7 w-7 items-center justify-center rounded-md hover:bg-hover"
          id="term-hide"
          title={open ? "hide (Ctrl+`)" : "show (Ctrl+`)"}
          aria-label={open ? "Hide terminal" : "Show terminal"}
          onClick={() => setDockOpen(!open)}
        >
          <ChevronIcon up={!open} />
        </IconButton>
        </>
        )}
      </div>
      {error && <button className="px-2 py-1 text-xs text-blocked" onClick={() => setError(null)}>{error} ×</button>}
      <div id="terminal-panes" className={`relative min-h-0 flex-1 bg-block ${open ? "" : "hidden"}`}>
        {coverNode && <div className="absolute inset-0 z-20 flex min-h-0 flex-col overflow-auto bg-panel">{coverNode}</div>}
        {kept}
        {scope && !cover && tabs.length === 0 && (
          <div
            className={`absolute inset-0 flex flex-col items-center justify-center gap-3 text-xs text-ink-muted ${
              drag?.kind === "card" ? "outline-2 -outline-offset-8 outline-dashed outline-copper/60" : ""
            }`}
            onDragOver={(e) => {
              if (drag?.kind !== "card") return;
              e.preventDefault();
            }}
            onDrop={(e) => {
              if (drag?.kind !== "card") return;
              e.preventDefault();
              setTermDrag(null);
              if (!drag.tab) void openTerminal({ cwd: drag.cwd, card: drag.id }, null, view).catch((e: Error) => setError(e.message));
              onScope?.(drag.id, null);
            }}
          >
            {outside
              ? (
                <>
                  <span>Its Claude runs in a terminal outside Trame.</span>
                  <button
                    type="button"
                    className="rounded-md border border-copper/60 bg-copper/10 px-3 py-1.5 text-ink"
                    title="stop it in the other terminal and resume it in a tab here"
                    onClick={() => void moveHere()}
                  >
                    ↘ Move into Trame
                  </button>
                  {moveError && <span className="text-blocked">{moveError}</span>}
                  <span className="mt-2 text-ink-faint">or start something else</span>
                </>
              )
              : <span>{scope.card ? "No terminal for this card yet." : scope.all ? "No terminals yet." : "No other shells."}</span>}
            <div className="flex flex-row gap-2">
              <button type="button" className="rounded-md border border-line px-3 py-1.5 hover:text-ink" onClick={() => void openNew("shell")}>
                New terminal
              </button>
              {agents?.filter((a) => onAgent || !a.agentOnly).map((a) => (
                <button
                  key={a.command}
                  type="button"
                  className="flex flex-row items-center gap-1.5 rounded-md border border-line px-3 py-1.5 hover:text-ink"
                  onClick={() => void openNew(a.command)}
                >
                  <AccountDot dir={a.account}><AgentIcon a={{ harness: a.agentProvider ?? a.command, icon: null }} /></AccountDot>
                  {a.label}
                  <AccountTag dir={a.account} />
                </button>
              ))}
            </div>
          </div>
        )}
        {beside && over !== drag && (
          <div className="absolute inset-0 z-20" onDragEnter={() => setOver(drag)} onDragOver={() => setOver(drag)} />
        )}
        {drag?.kind === "tab" && (
          <div className="pointer-events-none absolute inset-x-0 top-4 z-30 flex flex-row justify-center">
            <div className="rounded-md border border-line bg-panel px-3 py-1.5 text-xs text-ink-muted shadow">
              {tabs.length > 1
                ? "Drop onto a pane to split it with this tab"
                : "Open a second tab to split it with this one"}
            </div>
          </div>
        )}
        {/* every tab's shells in one list keyed by shell id: hiding or moving a shell to another tab never remounts it */}
        <BoardContext.Provider value={board ?? null}>
        <Panes
          tabs={allTabs}
          shown={open && !cover ? (over === drag && beside) || active : null}
          fontSize={look.fontSize}
          theme={look.theme}
          glyphHinting={look.glyphHinting}
          glyphContrast={look.glyphContrast}
          onKeyDown={onTermKey}
          onLink={onLink}
          onError={(e) => setError(e.message)}
          zoomed={zoomed}
          onZoom={(tab, id) => {
            focusPane(tab, id);
            setZoomed(zoomed === id ? null : id);
          }}
          drag={drag}
        />
        </BoardContext.Provider>
      </div>
    </div>
    {newTerm && (
      <NewTerminalDialog
        board={board ?? null}
        here={{ cwd: newTerm.cwd ?? cwd, card, project: scope?.project ?? lead?.project ?? null }}
        agent={newTerm.agent}
        into={newTerm.into && current ? { tab: current.id, term: current.focus } : null}
        onClose={() => setNewTerm(null)}
        onAgent={onAgent}
        onOpened={opened}
      />
    )}
    </>
  );
}

type Rect = { x: number; y: number; w: number; h: number }; // percent of the tab body
const FULL: Rect = { x: 0, y: 0, w: 100, h: 100 };
// a split's divider: where it sits, the split's own rect, and the path to that split from the tab root
type Divider = { dir: SplitDir; split: Rect; ratio: number; path: string };
// each split gives `ratio` of its space to `a`
function layout(n: PaneNode, r: Rect, panes: [PaneGroup, Rect][], lines: Divider[], path = "") {
  if (isGroup(n)) {
    panes.push([n, r]);
    return;
  }
  const ratio = n.ratio ?? 0.5;
  lines.push({ dir: n.dir, split: r, ratio, path });
  if (n.dir === "row") {
    const w = r.w * ratio;
    layout(n.a, { ...r, w }, panes, lines, path + "a");
    layout(n.b, { ...r, x: r.x + w, w: r.w - w }, panes, lines, path + "b");
  } else {
    const h = r.h * ratio;
    layout(n.a, { ...r, h }, panes, lines, path + "a");
    layout(n.b, { ...r, y: r.y + h, h: r.h - h }, panes, lines, path + "b");
  }
}
const STRIP_PX = 28;
// a rect in the tab body, optionally below its pane's tab strip
const at = (r: Rect) => ({ left: `${r.x}%`, top: `${r.y}%`, width: `${r.w}%`, height: `${r.h}%` });

// where a drop lands: an edge splits the pane, the middle adds tabs to it
type DropZone = DropSide | "center";
const ZONE: Record<DropZone, React.CSSProperties> = {
  left: { left: 0, top: 0, width: "50%", height: "100%" },
  right: { right: 0, top: 0, width: "50%", height: "100%" },
  top: { left: 0, top: 0, width: "100%", height: "50%" },
  bottom: { left: 0, bottom: 0, width: "100%", height: "50%" },
  center: { left: "25%", top: "25%", width: "50%", height: "50%" },
};
const zoneAt = (e: React.DragEvent, node?: HostRef): DropZone => {
  const r = node?.getBoundingClientRect();
  if (!r?.width || !r.height) return "center";
  const x = (e.clientX - r.left) / r.width;
  const y = (e.clientY - r.top) / r.height;
  if (Math.abs(x - 0.5) < 0.25 && Math.abs(y - 0.5) < 0.25) return "center";
  const near: [DropSide, number][] = [["left", x], ["right", 1 - x], ["top", y], ["bottom", 1 - y]];
  return near.reduce((a, b) => (b[1] < a[1] ? b : a))[0];
};

// every tab's shells, absolutely placed so splitting or moving never remounts (and replays) one
function Panes(
  { tabs, shown, zoomed, onZoom, drag, fontSize, theme, glyphHinting, glyphContrast, onKeyDown, onLink, onError }: {
    tabs: TermTab[];
    shown: string | null; // the tab on screen, null when the dock is closed
    zoomed: string | null; // a shell whose pane fills its tab
    onZoom: (tab: string, term: string) => void;
    drag: TermDrag | null;
    fontSize: number;
    theme?: Record<string, string>;
    glyphHinting: string;
    glyphContrast: boolean;
    onKeyDown: React.KeyboardEventHandler;
    onLink: (url: string) => void;
    onError: (error: Error) => void;
  },
) {
  const body = useRef<HostRef>(null);
  const measuredTargets = useRef(new Map<string, HostRef>()).current;
  const [hover, setHover] = useState<{ id: string; zone: DropZone } | null>(null);
  const shells: { id: string; r: Rect; strip: boolean; up: boolean; tab: TermTab; mate?: string }[] = [];
  const strips: { g: PaneGroup; r: Rect; tab: TermTab; zoomed: boolean }[] = [];
  let lines: Divider[] = [];
  for (const tab of tabs) {
    const mine: [PaneGroup, Rect][] = [];
    const tabLines: Divider[] = [];
    layout(tab.root, FULL, mine, tabLines);
    const zg = zoomed ? mine.find(([g]) => g.terms.includes(zoomed))?.[0] : undefined;
    // a lone shell stays bare; 2+ panes or tabs get strips
    const strip = mine.length > 1 || mine[0][0].terms.length > 1;
    for (const [g, r] of mine) {
      const rect = zg === g ? FULL : r;
      const hidden = !!zg && zg !== g;
      for (const id of g.terms) shells.push({ id, r: rect, strip, up: id === g.active && !hidden, tab, mate: g.terms.find((x) => x !== id) });
      if (strip && tab.id === shown && !hidden) strips.push({ g, r: rect, tab, zoomed: zg === g });
    }
    if (tab.id === shown && !zg) lines = tabLines;
  }
  // stable order by id: React moves nothing when a tree changes shape or a shell changes tab or pane
  shells.sort((a, b) => a.id.localeCompare(b.id));
  const shellsOf = (tabId: string) => {
    const t = tabs.find((x) => x.id === tabId);
    return t ? leaves(t.root) : [];
  };
  const drop = (zone: DropZone, tab: TermTab, id: string, mate?: string) => {
    if (!drag) return;
    if (drag.kind === "card" && !drag.tab) {
      const at = { tab: tab.id, term: id };
      const opts = { cwd: drag.cwd, card: drag.id };
      const opening = zone === "center" ? openTerminal(opts, at) : openTerminalAt(opts, { ...at, side: zone });
      void opening.catch(onError);
      return;
    }
    // a whole tab: the dragged one, or the card's
    const src = drag.kind === "card" ? drag.tab : drag.kind === "tab" ? drag.id : null;
    if (zone === "center") joinPane(src ? shellsOf(src) : [drag.id], tab.id, id);
    else if (src) mergeTab(src, tab.id, id, zone);
    else moveTerm(drag.id, tab.id, drag.id === id && mate ? mate : id, zone);
  };
  return (
    <div ref={body} className="absolute inset-0">
      {shells.map(({ id, r, strip, up, tab, mate }) => {
        const visible = tab.id === shown && up;
        // a tab dragged onto itself, or a card's own tab, takes no drop; a shell splits off a pane it shares
        const own = drag?.kind === "term" && drag.id === id;
        const dropping = drag && visible && !(own && !mate) &&
          !(drag.kind === "tab" && drag.id === tab.id) && !(drag.kind === "card" && drag.tab === tab.id);
        return (
          <div key={id} className={`absolute flex flex-col ${visible ? "" : "hidden"}`}
            style={{ ...at(r), paddingTop: strip ? STRIP_PX : 0 }}>
            <TerminalView id={id} visible={visible} focused={tab.focus === id}
              fontSize={fontSize} theme={theme} glyphHinting={glyphHinting} glyphContrast={glyphContrast} onLink={onLink} onKeyDown={onKeyDown}
              onFocus={() => focusPane(tab.id, id)} />
            {dropping && (
              <div
                ref={(node) => { if (node) measuredTargets.set(id, node); else measuredTargets.delete(id); }}
                className="absolute inset-0 z-20"
                style={{ top: strip ? STRIP_PX : 0 }}
                onDragOver={(e) => {
                  e.preventDefault();
                  const zone = zoneAt(e, measuredTargets.get(id));
                  if (hover?.id !== id || hover.zone !== zone) setHover({ id, zone });
                }}
                onDragLeave={() => setHover(null)}
                onDrop={(e) => {
                  e.preventDefault();
                  drop(zoneAt(e, measuredTargets.get(id)), tab, id, mate);
                  setHover(null);
                  setTermDrag(null);
                }}
              >
                {hover?.id === id && !(own && hover.zone === "center") && (
                  <div className="pointer-events-none absolute border-2 border-copper bg-copper/15" style={ZONE[hover.zone]} />
                )}
              </div>
            )}
          </div>
        );
      })}
      {strips.map(({ g, r, tab, zoomed }) => (
        <PaneStrip key={g.group} g={g} tab={tab} zoomed={zoomed} onError={onError} onZoom={() => onZoom(tab.id, g.active)} style={at(r)} />
      ))}
      {shown && lines.map((d) => <SplitDivider key={`${shown}:${d.path}`} tab={shown} d={d} body={body} />)}
    </div>
  );
}

const MIN_PANE_PX = 80;
// a split's line; dragging it resizes the panes live (shells hear the new size once the drag settles)
function SplitDivider({ tab, d, body }: { tab: string; d: Divider; body: React.RefObject<HostRef | null> }) {
  const [dragging, setDragging] = useState(false);
  const [hover, setHover] = useState(false);
  // a second press soon after the first is a double-click (the drag layer takes the first release)
  const pressedAt = useRef(0);
  const frame = useRef<number | null>(null);
  const row = d.dir === "row";
  const move = (e: React.MouseEvent) => {
    const b = body.current?.getBoundingClientRect();
    if (!b) return;
    const extent = row ? b.width * d.split.w / 100 : b.height * d.split.h / 100;
    if (extent <= 0) return;
    const start = row ? b.left + b.width * d.split.x / 100 : b.top + b.height * d.split.y / 100;
    const min = Math.min(0.5, MIN_PANE_PX / extent);
    const ratio = Math.min(1 - min, Math.max(min, ((row ? e.clientX : e.clientY) - start) / extent));
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => resizeSplit(tab, d.path, ratio));
  };
  useEffect(() => () => { if (frame.current !== null) cancelAnimationFrame(frame.current); }, []);
  const pos = row ? d.split.x + d.split.w * d.ratio : d.split.y + d.split.h * d.ratio;
  const line = row ? { left: `${pos}%`, top: `${d.split.y}%`, height: `${d.split.h}%` }
    : { top: `${pos}%`, left: `${d.split.x}%`, width: `${d.split.w}%` };
  return (
    <>
      <div id={`term-divider-${tab}-${d.path || "root"}`} role="separator" aria-orientation={row ? "vertical" : "horizontal"}
        title="drag to resize · double-click to even out"
        className={`absolute z-20 ${row ? "-ml-[3px] w-[7px] cursor-col-resize" : "-mt-[3px] h-[7px] cursor-row-resize"}`}
        style={line}
        onMouseDown={(e) => {
          if (e.button !== 0) return;
          const now = Date.now();
          if (now - pressedAt.current < 400) {
            pressedAt.current = 0;
            resizeSplit(tab, d.path, 0.5);
            return;
          }
          pressedAt.current = now;
          setDragging(true);
        }}
        onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)} />
      {/* the separator, like Orca's: a visible line, copper while hovered or dragged */}
      <div className={`pointer-events-none absolute z-10 ${row ? "-ml-px w-[2px]" : "-mt-px h-[2px]"} ${
        dragging ? "bg-copper" : hover ? "bg-copper/60" : "bg-chipline"}`}
        style={line} />
      {dragging && <div className={`absolute inset-0 z-40 ${row ? "cursor-col-resize" : "cursor-row-resize"}`}
        onMouseMove={move} onMouseUp={(e) => { move(e); setDragging(false); }} />}
    </>
  );
}

// a pane's tab strip, like Orca's: its shells, then new tab, splits and maximize
function PaneStrip(
  { g, tab, zoomed, onZoom, onError, style }: {
    g: PaneGroup; tab: TermTab; zoomed: boolean; onZoom: () => void; onError: (error: Error) => void; style: React.CSSProperties;
  },
) {
  const { terms } = useTermDock();
  const focused = g.terms.includes(tab.focus);
  const split = (dir: SplitDir) => {
    focusPane(tab.id, g.active);
    void splitTerminal(dir, tab.win).catch(onError);
  };
  const icon = "flex h-6 w-6 items-center justify-center rounded-md hover:bg-hover";
  return (
    <div className="absolute z-10 flex flex-row items-center border-b border-line bg-panel pr-1" style={{ ...style, height: STRIP_PX }}>
      <div
        className="flex h-full min-w-0 flex-1 flex-row items-stretch overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        onWheel={(e) => {
          if (e.deltaX === 0) e.currentTarget.scrollLeft += e.deltaY;
        }}
      >
        {g.terms.map((id) => (
          <ShellTab key={id} id={id} tab={tab.id} shown={id === g.active} focused={focused && id === g.active} />
        ))}
      </div>
      <IconButton
        tone="close"
        className={icon}
        title="new terminal in this pane"
        aria-label="New terminal in this pane"
        onClick={() =>
          void liveCwd(g.active).then((cwd) =>
            openTerminal({ cwd, card: terms[g.active]?.card ?? null, project: terms[g.active]?.project ?? null },
              { tab: tab.id, term: g.active })
          ).catch(onError)}
      >
        <PlusIcon size={14} />
      </IconButton>
      <IconButton tone="close" className={icon} title="split right" aria-label="Split right" onClick={() => split("row")}>
        <SplitRightIcon size={14} />
      </IconButton>
      <IconButton tone="close" className={icon} title="split down" aria-label="Split down" onClick={() => split("col")}>
        <SplitDownIcon size={14} />
      </IconButton>
      <IconButton tone="close" className={icon} title="open in its own window" aria-label="Pop out" onClick={() => popOut(g.active)}>
        <PopOutIcon size={12} />
      </IconButton>
      <IconButton
        tone="close"
        className={icon}
        title={zoomed ? "restore the split (Ctrl+Shift+E)" : "maximize this pane (Ctrl+Shift+E)"}
        aria-label={zoomed ? "Restore split" : "Maximize pane"}
        onClick={onZoom}
      >
        <MaximizeIcon size={12} restore={zoomed} />
      </IconButton>
    </div>
  );
}

// one shell in a pane's strip: "folder : process" (live while shown), its agent and whether it waits on you;
// drag it onto a pane to move it there, or onto the tab row for a tab of its own
function ShellTab({ id, tab, shown, focused }: { id: string; tab: string; shown: boolean; focused: boolean }) {
  const view = useView();
  const { terms } = useTermDock();
  const [now, setNow] = useState<TermNow | null>(null);
  useEffect(() => {
    if (!shown) return;
    let done = false;
    const load = () => void termNow(id).then((next) => {
      if (!done) setNow((previous) => next?.cwd === previous?.cwd && next?.process === previous?.process ? previous : next);
    });
    load();
    const t = setInterval(load, 2000);
    return () => {
      done = true;
      clearInterval(t);
    };
  }, [id, shown]);
  const cwd = now?.cwd ?? terms[id]?.cwd ?? null;
  const folder = cwd ? cwd.replace(/\/+$/, "").split("/").pop() || "/" : terms[id]?.title;
  const sessions = useTermSessions();
  const running = sessions.find((x) => x.term === id);
  const title = [sessionName(running) ?? folder, shown && now?.process].filter(Boolean).join(" : ");
  const why = needsYou([running], useUnseenTerms());
  const board = useContext(BoardContext);
  const t = terms[id];
  const project = projectOf(board, t?.card, cwd ?? t?.cwd, t?.project) || null;
  return (
    <div
      draggable
      title={`${cwd ? `${cwd} · ` : ""}drag onto a pane to move this shell there, onto the tabs above for its own tab, or out of the window for its own window`}
      onDragStart={(e) => {
        e.dataTransfer.setData("application/x-trame-term", id);
        setTermDrag({ kind: "term", id });
      }}
      onDragEnd={(e) => {
        setTermDrag(null);
        // onto another Trame window, else a window of its own
        if (droppedOutside(e)) handOff(id, view, () => popOut(id));
      }}
      onClick={() => focusPane(tab, id)}
      className={`group relative flex w-48 min-w-0 shrink-0 cursor-pointer flex-row items-center gap-1.5 border-r border-line pl-2.5 pr-1 text-[12px] ${
        why ? "text-wait" : shown ? "text-ink" : "text-ink-faint hover:bg-hover hover:text-ink-soft"
      } ${shown ? "bg-tab-active" : ""}`}
    >
      {focused && <span className="absolute bottom-0 left-0 right-0 h-[2px] bg-copper" />}
      <TabMark project={project} agent={running?.agent} />
      <span className="min-w-0 flex-1 truncate">{title}</span>
      {why && (
        <span title={why} className="flex">
          <PresenceDot state="waiting" />
        </span>
      )}
      <IconButton
        tone="close"
        className={`px-1 ${shown ? "" : "invisible group-hover:visible"}`}
        title="close (an agent keeps running, in the sidebar)"
        aria-label={`Close ${title}`}
        onClick={(e) => {
          e.stopPropagation();
          void dismissTerminals([id]);
        }}
      >
        ×
      </IconButton>
    </div>
  );
}
