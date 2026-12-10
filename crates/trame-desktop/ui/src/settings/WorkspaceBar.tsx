import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Session } from "../api";
import type { Live } from "../agents/presence";
import { Footer, Modal, Popover, input, label } from "../modals/modal-ui";
import type { HostRef } from "../reconciler";
import type { Rect } from "../reconciler/services";
import { keysOf, pressed, showCombo, useKeymap } from "../app/keymap";

const HOME = "home";
const KEY = "trame:native-workspaces";
type Workspace = { id: string; name: string | null; route: string; card: string | null };
type Workspaces = { list: Workspace[]; active: string; mru: string[] };
const home: Workspace = { id: HOME, name: null, route: "board", card: null };
const empty = { list: [home], active: HOME, mru: [HOME] };

const storageKey = (scope: string) => scope === "main" ? KEY : `${KEY}:${scope}`;

function load(scope: string): Workspaces {
  try {
    const raw = globalThis.localStorage?.getItem(storageKey(scope));
    if (!raw) return empty;
    const value: Partial<Workspaces> = JSON.parse(raw);
    if (!value || !Array.isArray(value.list)) return empty;
    const known = new Map<string, Workspace>();
    for (const tab of value.list) {
      if (!tab || typeof tab.id !== "string" || typeof tab.route !== "string") continue;
      known.set(tab.id, {
        id: tab.id,
        route: tab.route,
        name: typeof tab.name === "string" ? tab.name : null,
        card: typeof tab.card === "string" ? tab.card : null,
      });
    }
    const list = [known.get(HOME) ?? home, ...[...known.values()].filter((tab) => tab.id !== HOME)];
    const active = value.active && known.has(value.active) ? value.active : HOME;
    const mru = Array.isArray(value.mru) ? value.mru.filter((id) => id !== active && known.has(id)) : [];
    return { list, active, mru: [active, ...new Set(mru)] };
  } catch {
    return empty;
  }
}

const states = new Map<string, Workspaces>();
function get(scope: string) {
  let value = states.get(scope);
  if (!value) {
    value = load(scope);
    states.set(scope, value);
  }
  return value;
}
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
function store(scope: string, next: Workspaces) {
  states.set(scope, next);
  try {
    globalThis.localStorage?.setItem(storageKey(scope), JSON.stringify(next));
  } catch {
    // Keep the session's tabs available in memory.
  }
  listeners.forEach((listener) => listener());
}
export function resetDemoTabs() {
  store("demo", empty);
}

type Navigation = {
  scope?: string | null;
  route: string;
  currentSession?: string | null;
  onRoute: (route: string) => void;
  onOpenSession: (id: string | null) => void;
};

const scopeOf = (nav: Navigation) => nav.scope === undefined ? "main" : nav.scope;

function go(tab: Workspace, nav: Navigation) {
  nav.onRoute(tab.route);
  nav.onOpenSession(tab.card);
}

function switchTab(id: string, nav: Navigation, newTab?: Workspace) {
  const scope = scopeOf(nav);
  if (!scope) return;
  const state = get(scope);
  const tab = state.list.find((item) => item.id === id) ?? newTab;
  if (!tab || tab.id === state.active) return;
  const list = state.list.map((item) => item.id === state.active
    ? { ...item, route: nav.route, card: nav.currentSession ?? null }
    : item);
  if (newTab && !list.some((item) => item.id === id)) list.push(newTab);
  store(scope, { list, active: id, mru: [id, ...state.mru.filter((item) => item !== id)] });
  go(tab, nav);
}

function closeTabs(ids: readonly string[], nav: Navigation) {
  const scope = scopeOf(nav);
  if (!scope) return;
  const state = get(scope);
  const gone = new Set(ids.filter((id) => id !== HOME));
  const list = state.list.filter((tab) => !gone.has(tab.id));
  const mru = state.mru.filter((id) => !gone.has(id));
  const active = gone.has(state.active) ? mru[0] ?? HOME : state.active;
  const changed = active !== state.active;
  store(scope, { list, mru: mru.length ? mru : [HOME], active });
  if (changed) go(list.find((tab) => tab.id === active) ?? home, nav);
}
function moveTab(scope: string, id: string, offset: -1 | 1) {
  const state = get(scope);
  const index = state.list.findIndex((tab) => tab.id === id);
  const to = index + offset;
  if (index < 1 || to < 1 || to >= state.list.length) return;
  const list = [...state.list];
  [list[index], list[to]] = [list[to], list[index]];
  store(scope, { ...state, list });
}
function open(nav: Navigation, id: string) {
  switchTab(id, nav, { id, name: null, route: `card:${id}`, card: null });
}

export function useWorkspaceNavigation(nav: Navigation) {
  const navigation = useRef(nav);
  const scope = scopeOf(nav);
  const lastPlace = useRef({ scope, route: nav.route, card: nav.currentSession ?? null });
  navigation.current = nav;
  useEffect(() => {
    if (!scope) return;
    const state = get(scope);
    const tab = state.list.find((item) => item.id === state.active);
    const { route, currentSession } = navigation.current;
    if (tab && (tab.route !== route || tab.card !== (currentSession ?? null))) go(tab, navigation.current);
    const shortcuts = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const current = get(scope);
      const digit = Array.from({ length: 9 }, (_, i) => i).find((i) => pressed(`tabs.go${i + 1}`, event));
      const id = pressed("tabs.previous", event)
        ? current.mru.find((item) => item !== current.active)
        : digit !== undefined ? current.list[digit]?.id : undefined;
      if (id === undefined) return;
      event.preventDefault();
      switchTab(id, navigation.current);
    };
    window.addEventListener("keydown", shortcuts);
    return () => window.removeEventListener("keydown", shortcuts);
  }, [scope]);
  useEffect(() => {
    const previous = lastPlace.current;
    const card = nav.currentSession ?? null;
    lastPlace.current = { scope, route: nav.route, card };
    if (!scope || previous.scope !== scope || (previous.route === nav.route && previous.card === card)) return;
    const state = get(scope);
    const tab = state.list.find((item) => item.id === state.active);
    if (tab && (tab.route !== nav.route || tab.card !== card)) {
      const list = state.list.map((item) => item === tab ? { ...tab, route: nav.route, card } : item);
      store(scope, { ...state, list });
    }
  }, [scope, nav.route, nav.currentSession]);
  // stable identities: both read the latest navigation through the ref
  return useMemo(() => ({
    openWorkspace: (id: string) => open(navigation.current, id),
    closeWorkspaces: (ids: readonly string[]) => closeTabs(ids, navigation.current),
  }), []);
}

const routeCard = (route: string) => route.startsWith("card:") ? route.slice(5) : null;
const sessionOf = (tab: Workspace) => routeCard(tab.route) ?? tab.id;

export const workspaceName = (tab: Workspace, cards: readonly Session[] | undefined) =>
  tab.id === HOME ? "Home" : tab.name || cards?.find((card) => card.id === sessionOf(tab))?.title || "Session";

/** The name of the active workspace, or null on Home (shown before the header title). */
export function useActiveWorkspaceName(scope: string | null | undefined, cards: readonly Session[] | undefined) {
  const state = useSyncExternalStore(subscribe, () => scope ? get(scope) : empty);
  const tab = state.list.find((item) => item.id === state.active);
  return tab && tab.id !== HOME ? workspaceName(tab, cards) : null;
}

function initials(name: string) {
  const [first = "?", next] = name.replace(/^[^—]*—\s*/, "").match(/[\p{L}\p{N}]+/gu) ?? [];
  const letters = Array.from(first);
  return (next ? letters[0] + Array.from(next)[0] : letters.slice(0, 2).join("")).toUpperCase();
}

export function WorkspaceBar({ cards, live = [], onHome, ...nav }: Navigation & {
  cards: readonly Session[] | undefined;
  live?: readonly Live[];
  onHome: () => void;
}) {
  const scope = scopeOf(nav);
  const { list, active } = useSyncExternalStore(subscribe, () => scope ? get(scope) : empty);
  useKeymap(); // hints follow a remap
  const rail = useRef<HostRef>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ id: string; anchor: Rect } | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [name, setName] = useState("");
  const menuTab = menu && list.find((tab) => tab.id === menu.id);
  const menuIndex = list.findIndex((tab) => tab.id === menuTab?.id);

  function rename() {
    if (!scope) return;
    const state = get(scope);
    store(scope, { ...state, list: state.list.map((tab) => tab.id === renaming ? { ...tab, name: name.trim() || null } : tab) });
    setRenaming(null);
  }

  function presenceOf(id: string) {
    const agents = live.filter((agent) => agent.a.session_id === id);
    return agents.some((agent) => agent.state === "waiting") ? "waiting" : agents.length ? "working" : undefined;
  }

  const menuItem = (id: string, text: string, action: () => void, disabled = false, textId?: string) => (
    <button id={`workspace-menu-${id}`} type="button" className="rounded px-2 py-1.5 text-left text-xs text-ink-soft hover:bg-hover disabled:opacity-30"
      disabled={disabled} onClick={() => { setMenu(null); action(); }}><span id={textId}>{text}</span></button>
  );
  return (
    <div id="workspace-bar" ref={rail} className="flex shrink-0 flex-col items-center gap-1">
      {list.map((tab, index) => {
        const name = workspaceName(tab, cards);
        const isHome = tab.id === HOME;
        const isActive = tab.id === active;
        const presence = isHome ? undefined : presenceOf(sessionOf(tab));
        const hint = index < 9 ? keysOf(`tabs.go${index + 1}`).map((k) => showCombo(k)).join(", ") || undefined : undefined;
        return (
          <button key={tab.id} id={`workspace-${tab.id}`} type="button"
            aria-label={hint ? `${name}, ${hint}` : name} aria-current={isActive ? "true" : undefined}
            className={`relative flex h-8 w-8 shrink-0 items-center justify-center rounded-md border text-[11px] font-semibold ${isActive ? "border-copper bg-active-row text-ink" : "border-transparent text-ink-muted hover:bg-hover hover:text-ink"}`}
            onMouseEnter={() => { if (!menu) setHovered(tab.id); }}
            onMouseLeave={() => setHovered((id) => id === tab.id ? null : id)}
            onClick={() => {
              setHovered(null);
              // the active tab again: back to its own place (its card, or the home view)
              if (!isActive) switchTab(tab.id, nav);
              else if (isHome) onHome();
              else go({ ...tab, route: `card:${tab.id}`, card: null }, nav);
            }}
            onContextMenu={!isHome ? (event) => {
              event.preventDefault();
              setHovered(null);
              const x = (rail.current?.getBoundingClientRect().right || event.clientX) + 7;
              const y = event.clientY - 14;
              setMenu({ id: tab.id, anchor: { x, y, left: x, top: y, right: x, bottom: y, width: 0, height: 0 } });
            } : undefined}>
            {isHome ? <span className="text-[15px]">⌂</span> : initials(name)}
            {presence && <span title={presence === "waiting" ? "Agent waiting" : "Agent working"}
              className={`absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full border border-panel ${presence === "waiting" ? "bg-wait" : "bg-live"}`} />}
            {hovered === tab.id && (
              <div id={`workspace-tip-${tab.id}`} role="tooltip"
                className="pointer-events-none absolute left-10 top-0 z-50 flex shrink-0 flex-row items-center gap-1.5 whitespace-nowrap rounded-md border border-line bg-panel px-2 py-1 text-xs text-ink shadow-lg">
                <span className="max-w-[250px] truncate">{isHome && list.length === 1 ? "Home · Ctrl+click a card to open it in a tab" : name}</span>
                {hint && <span className="text-ink-muted">· {hint}</span>}
              </div>
            )}
          </button>
        );
      })}
      {scope && menu && menuTab && (
        <Popover anchor={menu.anchor} onClose={() => setMenu(null)}>
          {menuItem("rename", "Rename…", () => { setName(menuTab.name ?? ""); setRenaming(menuTab.id); })}
          {menuItem("move-left", "Move up", () => moveTab(scope, menuTab.id, -1), menuIndex < 2)}
          {menuItem("move-right", "Move down", () => moveTab(scope, menuTab.id, 1), menuIndex >= list.length - 1)}
          {menuItem("close", "Close workspace", () => closeTabs([menuTab.id], nav), false, `workspace-close-${menuTab.id}`)}
          {menuItem("close-others", "Close other workspaces", () => closeTabs(list.filter((tab) => tab.id !== menuTab.id).map((tab) => tab.id), nav), list.length < 3)}
          {menuItem("close-right", "Close workspaces below", () => closeTabs(list.slice(menuIndex + 1).map((tab) => tab.id), nav), menuIndex >= list.length - 1)}
        </Popover>
      )}
      {renaming && (
        <Modal id="workspace-rename" width={360} onClose={() => setRenaming(null)} onSubmit={rename}>
          <span className={label}>RENAME WORKSPACE</span>
          <input id="workspace-rename-name" autoFocus className={input} placeholder={cards?.find((card) => card.id === renaming)?.title ?? "Workspace name"} value={name} onChange={(event) => setName(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") rename(); }} />
          <Footer id="workspace-rename-save" action="Rename" onClose={() => setRenaming(null)} onSubmit={rename} />
        </Modal>
      )}
    </div>
  );
}
