// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/term/term-api.ts (licenses/trame-MIT.txt).

// Embedded terminals: the backend owns the shells (crates/trame-local/src/pty.rs); this module
// holds the per-launch token in memory and the dock's tab list.
import type { RelayGraph } from "./relay-model";
import { useEffect, useSyncExternalStore } from "react";
import type { Provider } from "../agents/agent-run-state";
import { activateWindow, useView } from "../reconciler";
import { readStore, writeStore } from "./preferences";
import { keptOnClose, nextUnseen, type TermSession } from "./attention";
import { activate, addTerms, type DropSide, group, groupOf, groups, insertAt, isGroup, leaves, type PaneNode, pick, prune, putBack, type SplitDir, splitAt } from "./pane-tree";
export { type DropSide, groups, isGroup, leaves, type PaneGroup, type PaneNode, type SplitDir } from "./pane-tree";

export type { TermSession };

// `card`: the card the shell was opened for (Open in agent, the Terminals view), else null
// `project`: the project a shell without a card was opened for
export type TermInfo = {
  id: string;
  title: string;
  cwd: string;
  card: string | null;
  project?: string | null;
  exited: boolean;
  open?: boolean; // asked to resume a conversation a shell already has: this is that shell
};
export type TermOpts = {
  cwd?: string | null;
  command?: string;
  title?: string;
  card?: string | null;
  project?: string | null;
};
export const TOKEN_HEADER = "x-trame-term";
// close codes from pty.rs
export const CLOSE_AUTH = 4401;
export const CLOSE_GONE = 4404;
export const CLOSE_SUPERSEDED = 4000;
export const CLOSE_STOPPING = 4503; // Trame quit: the shell ended with it, its pane stays

let token: Promise<string> | null = null;
// fetched once per page and kept out of storage; `fresh` refetches after the backend restarted
export const termToken = (fresh = false) => {
  if (fresh || !token) {
    token = fetch("/api/term/token", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`term token: ${r.status}`))))
      .then((d: { token: string }) => d.token);
    token.catch(() => (token = null));
  }
  return token;
};

// Ghostty's font and colors when it is installed, else Konsole's colors (pty.rs reads their configs); null without either
export type TermTheme = {
  source: string;
  fontFamily: string | null;
  fontSize: number | null;
  theme: Record<string, string>;
};
let theme: Promise<TermTheme | null> | null = null;
export const termTheme = () =>
  (theme ??= call("/api/term/theme").then((t) => (t as TermTheme | null), () => null));

// agent CLIs installed for the user (pty.rs asks their login shell), for the + menu
// `agentProvider`: the agent-view provider it runs as; `agentOnly`: offered only there
// `account`: Claude on this config dir (null: the default one), listed when there are several accounts
export type TermAgent = { command: string; label: string; agentProvider?: Provider | null; agentOnly?: boolean; account?: string | null };
let agents: Promise<TermAgent[]> | null = null;
export const termAgents = () =>
  (agents ??= call("/api/term/agents").then((a) => a as TermAgent[], () => {
    agents = null; // retry next time the menu opens
    return [];
  }));

const call = async (path: string, init: RequestInit = {}) => {
  const r = await fetch(path, {
    ...init,
    headers: { ...init.headers, [TOKEN_HEADER]: await termToken(), "content-type": "application/json" },
  });
  if (!r.ok) {
    const info = (await r.json().catch(() => ({}))) as Record<string, string>;
    throw new TermError(info, info.error ?? `terminal: ${r.status}`);
  }
  return r.status === 204 ? null : r.json();
};

// a refused request with the backend's details, e.g. `code: "missing_cwd"`
export class TermError extends Error {
  constructor(readonly info: Record<string, string>, message: string) {
    super(message);
  }
}

// the folders among `paths` that are git worktrees, and those that no longer exist
export const termWorktrees = (paths: string[]) =>
  (call("/api/term/worktrees", { method: "POST", body: JSON.stringify({ paths }) }) as Promise<{ worktrees: string[]; missing?: string[] }>)
    .then(
      (r) => ({ worktrees: new Set(r.worktrees), missing: new Set(r.missing ?? []) }),
      () => ({ worktrees: new Set<string>(), missing: new Set<string>() }),
    );

// any folder to open a shell in, from the native folder dialog opened at `start`
export const pickTermFolder = (start?: string | null) =>
  call("/api/term/pick", { method: "POST", body: JSON.stringify({ start }) }) as Promise<
    string | { cancelled: true } | { error: string }
  >;

export const MAX_PANES = 6;
// a dock tab: a split tree of panes; `focus` gets the keyboard and is always its pane's active shell
// `win`: the window of its own whose dock holds it (TermGroupPopout), else the main window's
// `from`: a shell in a window of its own (TermPopout) goes back to its place in tab `tab`, laid out as `root`, or beside `near`
export type TermTab = { id: string; root: PaneNode; focus: string; win?: string; from?: { tab: string; root: PaneNode; near: string | null } };
// what is being dragged onto the panes: a whole tab, one shell (from a tab or the sidebar), or a card from the
// Terminals column (its tab when it has one, else a new shell in its folder)
export type TermDrag =
  | { kind: "tab" | "term"; id: string }
  | { kind: "card"; id: string; tab: string | null; cwd: string | null };
// `max`: the dock fills the main area instead of sitting under the current view
// `wins`: windows of their own (TermGroupPopout), in the order they opened, with the tab each shows
// `listed`: the shells in the agents list of each of them, with or without a tab
type DockState = {
  terms: Record<string, TermInfo>;
  tabs: TermTab[];
  active: string | null;
  open: boolean;
  max: boolean;
  drag: TermDrag | null;
  wins: Record<string, string | null>;
  listed: Record<string, string[]>;
};
let state: DockState = { terms: {}, tabs: [], active: null, open: false, max: false, drag: null, wins: {}, listed: {} };
const listeners = new Set<() => void>();
// each window saves its own layout, never over the dock's
const layoutKey = (win?: string) => (win ? `trame:termLayout:${win}` : "trame:termLayout");
// and the shell in front in it, shown again at launch
const frontKey = (win?: string) => (win ? `trame:termFront:${win}` : "trame:termFront");
const set = (next: Partial<DockState>) => {
  if (next.tabs) next = { ...next, tabs: next.tabs.map((t) => ({ ...t, root: activate(t.root, t.focus) })) };
  state = { ...state, ...next };
  if (next.wins) saveWins();
  for (const win of [undefined, ...Object.keys(state.wins).filter((w) => w.startsWith(GROUP_POPOUT))]) {
    if (next.tabs) writeStore(layoutKey(win), JSON.stringify(state.tabs.filter((t) => t.win === win).map((t) => t.root)));
    const front = activeTab(win)?.focus;
    if (front) writeStore(frontKey(win), front);
  }
  listeners.forEach((l) => l());
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
// the first window listing a shell no tab holds: only that one shows it
const listedIn = (id: string) => Object.keys(state.wins).find((win) => state.listed[win]?.includes(id));
// a window's dock: its tabs and active tab; `out`: the shells another window holds or lists, by its group (project or "all")
export type DockView = Omit<DockState, "wins" | "listed"> & { wins: string[]; out: Record<string, { group?: string }> };
let views = new Map<string | null, DockView>();
let viewed: DockState | null = null;
function dockView(win: string | null): DockView {
  if (viewed !== state) {
    viewed = state;
    views = new Map();
  }
  let view = views.get(win);
  if (!view) {
    const out: Record<string, { group?: string }> = {};
    for (const t of state.tabs) {
      if (!t.win || t.win === win) continue;
      const group = t.win.startsWith(GROUP_POPOUT) ? t.win.slice(GROUP_POPOUT.length) : undefined;
      for (const id of leaves(t.root)) out[id] = { group };
    }
    for (const id of new Set(Object.values(state.listed).flat())) {
      const home = placed(id) ? undefined : listedIn(id);
      if (home && home !== win) out[id] = { group: home.slice(GROUP_POPOUT.length) };
    }
    const { wins, listed: _, ...rest } = state;
    view = { ...rest, tabs: state.tabs.filter((t) => (t.win ?? null) === win), active: activeIn(win ?? undefined), wins: Object.keys(wins), out };
    views.set(win, view);
  }
  return view;
}
// the dock of the window this renders in
export const useTermDock = () => {
  const win = useView();
  return useSyncExternalStore(subscribe, () => dockView(win));
};
// the active tab of a window's dock (undefined: the main one), and the state that sets it
const activeIn = (win?: string) => (win ? state.wins[win] ?? null : state.active);
const withActive = (win: string | undefined, id: string | null): Partial<DockState> =>
  win ? { wins: { ...state.wins, [win]: id } } : { active: id };
const winOf = (tabId: string) => state.tabs.find((t) => t.id === tabId)?.win;

// the cards a tab works for (a merged tab can hold several); empty for plain shells
export const tabCards = (t: TermTab, terms: Record<string, TermInfo>) => [
  ...new Set(leaves(t.root).map((id) => terms[id]?.card).filter((c): c is string => !!c)),
];
// cards with a shell still running, for the board's live-shell marker
export const liveCards = (terms: Record<string, TermInfo>) =>
  new Set(Object.values(terms).filter((t) => t.card && !t.exited).map((t) => t.card!));
let lastTab = 0;
const tab = (root: PaneNode, focus?: string, win?: string): TermTab => ({
  id: `tab:${++lastTab}`,
  root,
  focus: focus ?? leaves(root).at(-1)!,
  ...(win ? { win } : {}),
});
const activeTab = (win?: string) => state.tabs.find((t) => t.id === activeIn(win));
// a new tab in a window's dock, shown there (`open`: the main dock opens)
const addTab = (t: TermTab): Partial<DockState> => ({ tabs: [...state.tabs, t], ...withActive(t.win, t.id), open: !t.win || state.open });

// re-adopt the shells that outlived a page reload, in the splits they were in
export async function restoreTerminals() {
  let list: TermInfo[];
  try {
    list = (await call("/api/term")) as TermInfo[];
  } catch {
    return; // not served here (link view, old backend)
  } finally {
    winsRestored = true;
  }
  // shells that exited while no window watched close now, as they would have live
  for (const t of list.filter((t) => t.exited)) void kill(t.id);
  list = list.filter((t) => !t.exited);
  if (!list.length) return;
  const terms = Object.fromEntries(list.map((t) => [t.id, t]));
  // a shell the saved layout holds had its tab back
  const shown = savedShells();
  const away = parked().filter((id) => terms[id] && !shown.includes(id));
  setParked(away);
  const tabs = savedTabs(list.filter((t) => !state.terms[t.id] && !away.includes(t.id)).map((t) => t.id));
  set({ terms: { ...terms, ...state.terms }, tabs: [...state.tabs, ...tabs], active: state.active ?? frontTab(tabs) });
  reopenWins(savedWins(), terms);
}

// Windows of their own open at quit, reopened at launch. A system shutdown closes every window just before the app
// ends, so a closed window is forgotten only after a moment.
const WINS_KEY = "trame:termWins";
export const FORGET_CLOSED_MS = 3000;
let winsRestored = false;
let forgetting: ReturnType<typeof setTimeout> | undefined;
function savedWins(): string[] {
  try {
    const wins: unknown = JSON.parse(readStore(WINS_KEY) ?? "[]");
    return Array.isArray(wins) ? wins.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
// a shell's own window that is closed; a project's keeps its settings for the next time it opens
export const windowGone = (win: string) => win.startsWith(TERM_POPOUT) && !(win in state.wins);
function saveWins() {
  if (!winsRestored) return; // the saved list is not reopened yet
  clearTimeout(forgetting);
  const write = () => writeStore(WINS_KEY, JSON.stringify(Object.keys(state.wins)));
  if (savedWins().every((w) => w in state.wins)) write();
  else forgetting = setTimeout(write, FORGET_CLOSED_MS);
}
function reopenWins(wins: string[], terms: Record<string, TermInfo>) {
  for (const win of wins) {
    if (win.startsWith(GROUP_POPOUT)) {
      const ids = savedShells(win).filter((id) => terms[id]);
      if (ids.length) popOutGroup(win.slice(GROUP_POPOUT.length), ids, true);
    } else if (win.startsWith(TERM_POPOUT) && terms[win.slice(TERM_POPOUT.length)]) {
      popOut(win.slice(TERM_POPOUT.length));
    }
  }
}

// shells whose tab was closed while an agent ran in them: alive without a tab, until revealed again
const PARKED_KEY = "trame:termParked";
function parked(): string[] {
  try {
    const ids: unknown = JSON.parse(readStore(PARKED_KEY) ?? "[]");
    return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
const setParked = (ids: string[]) => writeStore(PARKED_KEY, JSON.stringify(ids));
const unpark = (id: string) => parked().includes(id) && setParked(parked().filter((x) => x !== id));

// `ids` laid out as the window's saved layout left them, a tab each for the others
function savedTabs(ids: string[], win?: string) {
  let saved: PaneNode[] = [];
  try {
    saved = JSON.parse(readStore(layoutKey(win)) ?? "[]");
  } catch { /* corrupt layout: one tab per shell */ }
  return arrange(Array.isArray(saved) ? saved : [], ids, [readStore(frontKey(win))], win);
}
// `ids` in tabs for `win`, laid out as `roots` have them; `fronts`: the shells to focus
const arrange = (roots: PaneNode[], ids: string[], fronts: (string | undefined)[], win?: string) =>
  pick(roots, ids).map((root) => tab(root, leaves(root).find((id) => fronts.includes(id)) ?? groups(root).at(-1)!.active, win));

// the tab that was in front at quit, else the first
const frontTab = (tabs: TermTab[], win?: string) => (tabs.find((t) => t.focus === readStore(frontKey(win))) ?? tabs[0])?.id ?? null;

// the shells a window's saved layout holds
export function savedShells(win?: string) {
  try {
    const saved: unknown = JSON.parse(readStore(layoutKey(win)) ?? "[]");
    return Array.isArray(saved) ? saved.flatMap((root: PaneNode) => leaves(root)) : [];
  } catch {
    return [];
  }
}

const create = async (opts: TermOpts) => {
  const info = (await call("/api/term", { method: "POST", body: JSON.stringify(opts) })) as TermInfo;
  state = { ...state, terms: { ...state.terms, [info.id]: info } };
  return info;
};

// no cwd starts in the home directory; `command` runs first, then the shell stays;
// `into` adds it as a tab of the pane holding that shell, when that pane is still there, else a tab in `win`'s dock
export async function openTerminal(opts: TermOpts, into?: { tab: string; term: string } | null, win?: string | null) {
  const info = await create(opts);
  if (info.open) {
    await revealTerminal(info.id, win);
    return info;
  }
  const dst = into && state.tabs.find((t) => t.id === into.tab && leaves(t.root).includes(into.term));
  if (dst) {
    const next = { ...dst, root: addTerms(dst.root, into!.term, [info.id]), focus: info.id };
    set({ tabs: state.tabs.map((t) => (t === dst ? next : t)), ...withActive(dst.win, dst.id), open: true });
    return info;
  }
  set(addTab(tab(group([info.id]), undefined, win ?? undefined)));
  return info;
}

// a Claude session running in a terminal outside Trame: stopped there, resumed in a new tab here;
// refused with `code: "busy"` mid-turn unless `force`
export async function moveIntoTrame(opts: { session: string; card: string | null; title: string; force?: boolean }) {
  const info = (await call("/api/term/move-in", { method: "POST", body: JSON.stringify(opts) })) as TermInfo;
  state = { ...state, terms: { ...state.terms, [info.id]: info } };
  set(addTab(tab(group([info.id]))));
  return info;
}

// a new shell beside the `at` shell of a tab, or in a tab of its own without one (or when that tab is full)
export async function openTerminalAt(opts: TermOpts, at?: { tab: string; term: string; side: DropSide }, win?: string | null) {
  const fits = (t?: TermTab) => !!t && leaves(t.root).includes(at!.term) && groups(t.root).length < MAX_PANES;
  if (!at || !fits(state.tabs.find((t) => t.id === at.tab))) return openTerminal(opts, null, win);
  const home = winOf(at.tab);
  const info = await create(opts);
  if (info.open) {
    await revealTerminal(info.id, win);
    return info;
  }
  const dst = state.tabs.find((t) => t.id === at.tab);
  if (!fits(dst)) {
    set(addTab(tab(group([info.id]), undefined, home)));
    return info;
  }
  const next = { ...dst!, root: insertAt(dst!.root, at.term, at.side, group([info.id])), focus: info.id };
  set({ tabs: state.tabs.map((t) => (t.id === dst!.id ? next : t)), ...withActive(dst!.win, dst!.id), open: true });
  return info;
}

// a new shell next to the focused one, in the same folder
// the folder a shell is in now (it may have cd'd since it started), else the one it started in
// every live shell, for a window without the dock's state (TermGroupPopout)
export const listTerms = () => call("/api/term") as Promise<TermInfo[]>;

// the repo each folder belongs to, as the backend resolved it (worktrees, even deleted, name their main checkout)
const repoNames = new Map<string, string | null>();
const repoSubs = new Set<() => void>();
let repoVersion = 0;
let asking = new Set<string>();
const trimmed = (path: string) => path.replace(/\/+$/, "");

function resolveRepos(paths: string[]) {
  const fresh = paths.map(trimmed).filter((p) => p.startsWith("/") && !repoNames.has(p) && !asking.has(p));
  if (!fresh.length) return;
  const batch = new Set(fresh);
  asking = new Set([...asking, ...batch]);
  call("/api/term/repos", { method: "POST", body: JSON.stringify({ paths: [...batch] }) })
    .then((r) => (r as { repos: Record<string, string> }).repos)
    .catch(() => ({} as Record<string, string>))
    .then((repos) => {
      for (const p of batch) repoNames.set(p, repos[p] ?? null);
      asking = new Set([...asking].filter((p) => !batch.has(p)));
      repoVersion++;
      for (const f of repoSubs) f();
    });
}

// resolves these folders' repos once, re-rendering when they arrive
export function useRepoNames(paths: (string | null | undefined)[]) {
  const known = paths.filter((p): p is string => !!p);
  const key = [...new Set(known)].sort().join("\n");
  useEffect(() => resolveRepos(key ? key.split("\n") : []), [key]);
  return useSyncExternalStore((f) => {
    repoSubs.add(f);
    return () => repoSubs.delete(f);
  }, () => repoVersion);
}

// a repo's name from a path inside it; a worktree counts as its repo
export const repoName = (path: string | null) => {
  if (!path) return null;
  const resolved = repoNames.get(trimmed(path));
  if (resolved) return resolved;
  const root = trimmed(path).replace(/\/(\.scratch|\.worktrees|\.claude\/worktrees)\/[^/]+$/, "");
  return root.split("/").pop() || null;
};

export type TermNow = { cwd: string | null; process: string | null };
// the folder a shell is in now and what runs in its foreground (the shell itself when idle)
export const termNow = async (id: string) =>
  (await call(`/api/term/${id}/now`).catch(() => null)) as TermNow | null;
export const liveCwd = async (id: string) => (await termNow(id))?.cwd ?? state.terms[id]?.cwd ?? null;

// a new shell beside the focused pane of `win`'s dock, in the folder that pane's shell is in now
export async function splitTerminal(dir: SplitDir, win?: string | null) {
  const current = activeTab(win ?? undefined);
  if (!current) return openTerminal({ cwd: null }, null, win);
  if (groups(current.root).length >= MAX_PANES) return;
  const lead = state.terms[current.focus];
  const info = await create({ cwd: await liveCwd(current.focus), card: lead?.card ?? null, project: lead?.project ?? null });
  // re-read after the awaits: the tab may have changed, filled up or closed meanwhile
  const now = state.tabs.find((t) => t.id === current.id);
  const at = now && leaves(now.root).includes(current.focus) ? current.focus : now?.focus;
  if (!now || !at || groups(now.root).length >= MAX_PANES) {
    set(addTab(tab(group([info.id]), undefined, current.win)));
    return;
  }
  const next = { ...now, root: splitAt(now.root, at, dir, info.id), focus: info.id };
  set({ tabs: state.tabs.map((t) => (t.id === now.id ? next : t)), open: true });
}

// what went wrong when something was still left running, else null (a shell already gone is fine)
const remove = (path: string): Promise<string | null> =>
  call(path, { method: "DELETE" }).then(() => null, (e: Error) => (e instanceof TermError && e.info.error ? e.message : null));
const kill = (id: string) => remove(`/api/term/${id}`);

// the tabs without `id`: its tab goes when its last pane does
const unplace = (id: string): Partial<DockState> => {
  const from = state.tabs.find((t) => leaves(t.root).includes(id));
  const win = from?.win;
  const i = state.tabs.filter((t) => t.win === win).indexOf(from!);
  const tabs: TermTab[] = [];
  for (const t of state.tabs) {
    const order = leaves(t.root);
    if (!order.includes(id)) {
      tabs.push(t);
      continue;
    }
    const root = prune(t.root, (term) => term !== id);
    if (!root) continue;
    const rest = leaves(root);
    const near = rest[Math.min(order.indexOf(id), rest.length - 1)];
    tabs.push({ ...t, root, focus: t.focus === id ? near : t.focus });
  }
  const mine = tabs.filter((t) => t.win === win);
  const gone = !mine.some((t) => t.id === activeIn(win));
  const active = gone ? (mine[Math.min(i, mine.length - 1)]?.id ?? null) : activeIn(win);
  const docked = tabs.some((t) => !t.win);
  // a shell's own window closes with its shell
  if (win?.startsWith(TERM_POPOUT) && !mine.length) {
    const { [win]: _, ...wins } = state.wins;
    return { tabs, wins, open: state.open && docked, max: state.max && docked };
  }
  return { tabs, ...withActive(win, active), open: state.open && docked, max: state.max && docked };
};

// ends one shell, and the background `/fork` attached in it; returns the error when that one did not stop
export async function closeTerminal(id: string) {
  const { [id]: _, ...terms } = state.terms;
  set({ ...unplace(id), terms });
  unpark(id);
  return kill(id);
}

// closes shells from their tab or pane: one an agent runs in stays alive (the sidebar lists it), the others end
export async function dismissTerminals(ids: string[]) {
  const live = await (call("/api/term/sessions") as Promise<TermSession[]>).catch(() => sessions);
  const kept = keptOnClose(ids, live);
  for (const id of ids) {
    if (!kept.has(id)) await closeTerminal(id);
    else if (state.tabs.some((t) => leaves(t.root).includes(id))) {
      setParked([...parked().filter((x) => x !== id), id]);
      set(unplace(id));
    }
  }
}

// a background session `/fork` started, by the session it was forked from
export type Fork = {
  job: string; // what `claude attach` takes
  id: string;
  parent: string;
  name: string | null;
  intent: string | null;
  state: string | null; // blocked (waits on you), done, stopped, …
  cwd: string | null;
  updated_at: string | null;
  account: string | null; // the config dir `claude attach` needs, when not the default account
  closed: boolean; // closed by the user, with no activity since
};
// stops a fork no shell is attached to; returns the error when it did not stop
export const closeFork = (job: string) => remove(`/api/term/forks/${job}`);
export const termForks = () => call("/api/term/forks") as Promise<Fork[]>;
// an `/advices` run: other LLMs asked for a second opinion by agent session `session`
export type Advice = {
  run: string;
  session: string;
  subagent: string | null; // the subagent of that session that asked, when one did
  question: string; // without the standard no-tools preamble
  advisors: Advisor[];
  done: boolean;
  dir: string;
  asked_at: number | null;
  context_bytes: number | null;
  prompt_bytes: number | null;
};
export type Advisor = {
  name: string;
  status: string; // running, ok, failed, pending
  model: string | null;
  effort: string | null;
  seconds: number | null;
  exit_code: number | null;
};
export const termAdvices = () => call("/api/term/advices") as Promise<Advice[]>;
// a subagent a Claude session spawned, running or finished in the last minutes
export type Subagent = {
  session: string;
  id: string;
  kind: string | null;
  description: string | null;
  model: string | null;
  done: boolean;
  started_at: number | null;
  updated_at: number | null;
};
export const termSubagents = (sessions: string[]) =>
  call(`/api/term/subagents?sessions=${encodeURIComponent(sessions.join(","))}`) as Promise<Subagent[]>;
// what a subagent was asked and has done so far, for its hover card
export type SubagentDetail = {
  prompt: string | null;
  model: string | null; // as asked, e.g. sonnet
  resolved: string | null; // as run, e.g. claude-sonnet-5-5
  effort: string | null;
  background: boolean;
  depth: number | null;
  tools: [string, number][]; // calls by tool, most first
  now: string | null; // the call it waits on, while it runs
  context: number | null; // tokens in its latest request
  output: number; // tokens it wrote
};
export const termSubagent = (session: string, id: string) =>
  call(`/api/term/subagents/${encodeURIComponent(session)}/${encodeURIComponent(id)}`) as Promise<SubagentDetail>;

// stop an agent's current turn, as Esc in its shell would
// the Terminals footer: plan windows from settings' usageCommand, this host, the other hosts syncing with it
export type UsageBar = {
  usage: { tool: string; name: string | null; used: number; resets_at: number | null }[];
  host: string;
  hosts: string[];
};
export const termUsage = () => call("/api/term/usage") as Promise<UsageBar>;

export const interruptTerminal = (id: string) => call(`/api/term/${id}/interrupt`, { method: "POST" });
// stop an idle agent to free its memory; the tab sleeps and resume reopens the same conversation
export const suspendTerminal = (id: string) => call(`/api/term/${id}/suspend`, { method: "POST" });
// the idle agent in shell `id` writes a handoff document; resolves once it is written, with the prompt another agent resumes from
// ends the agent in shell `id` with its own exit command once it is idle: the one that handed its work off
export const exitAgent = (id: string) => call(`/api/term/${id}/exit`, { method: "POST" });
export const handoffTerminal = (id: string) => call(`/api/term/${id}/handoff`, { method: "POST" }) as Promise<{ file: string; prompt: string }>;
export const resumeTerminal = (id: string) => call(`/api/term/${id}/resume`, { method: "POST" });
// the agent stopped, in any state, and started again on its conversation
export const restartTerminal = (id: string) => call(`/api/term/${id}/restart`, { method: "POST" });
// Gemini stopped, in any state, and started again on its conversation with these flags
export type AgyFlags = { sandbox: boolean; mode: import("../api").AgyMode; skipPermissions?: boolean };
export const restartAgy = (id: string, flags: AgyFlags) =>
  call(`/api/term/${id}/restart`, { method: "POST", body: JSON.stringify(flags) });

export async function closeTab(tabId: string) {
  const t = state.tabs.find((x) => x.id === tabId);
  if (t) await dismissTerminals(leaves(t.root));
}

export const selectTab = (id: string) => set({ ...withActive(winOf(id), id), open: !winOf(id) || state.open });

// `{transcript id: term id}` for the Claude/Codex sessions running in a live shell
export const runningAgents = () => call("/api/term/running") as Promise<Record<string, string>>;

const SESSIONS_POLL_MS = 3000;
let sessions: TermSession[] = [];
// shells whose agent finished while you looked elsewhere
let unseen: ReadonlySet<string> = new Set();
const sessionListeners = new Set<() => void>();
let sessionTimer: ReturnType<typeof setTimeout> | undefined;
let sessionPolling = false;
const pollSessions = () => {
  if (sessionPolling) return;
  sessionPolling = true;
  void (call("/api/term/sessions") as Promise<TermSession[]>).then((next) => {
    if (JSON.stringify(next) === JSON.stringify(sessions)) return;
    unseen = nextUnseen(sessions, next, unseen);
    sessions = next;
    sessionListeners.forEach((l) => l());
  }, () => {}).finally(() => {
    sessionPolling = false;
    if (sessionListeners.size) sessionTimer = setTimeout(pollSessions, SESSIONS_POLL_MS);
  });
};
// the shell is in front of you: it no longer needs you for having finished
export const seeTerm = (term: string) => {
  if (!unseen.has(term)) return;
  unseen = new Set([...unseen].filter((t) => t !== term));
  sessionListeners.forEach((l) => l());
};
// polled while something shows them
const subscribeSessions = (l: () => void) => {
  sessionListeners.add(l);
  if (sessionListeners.size === 1) {
    pollSessions();
  }
  return () => {
    sessionListeners.delete(l);
    if (sessionListeners.size === 0) clearTimeout(sessionTimer);
  };
};
const inactiveSubscription = () => () => {};
export const useTermSessions = (enabled = true) =>
  useSyncExternalStore(enabled ? subscribeSessions : inactiveSubscription, () => sessions);
export const useUnseenTerms = (enabled = true) =>
  useSyncExternalStore(enabled ? subscribeSessions : inactiveSubscription, () => unseen);
// a conversation's title, else the start of its first prompt; null before one
export const sessionName = (s?: TermSession) => (s?.named && s.name) || s?.topic || null;
export const sessionLabel = (s: TermSession) => sessionName(s) ?? s.name ?? s.agent;

// opens the dock on the tab holding `term`, focused on it, and raises the window of its own holding it;
// a shell no tab holds (closed, or opened elsewhere) gets one in the dock of the window listing it, else in `win`'s
export async function revealTerminal(term: string, win?: string | null) {
  const t = state.tabs.find((x) => leaves(x.root).includes(term));
  if (t) {
    set({ tabs: state.tabs.map((x) => (x === t ? { ...x, focus: term } : x)), ...withActive(t.win, t.id), open: !t.win || state.open });
    if (t.win && t.win !== win) activateWindow(t.win);
    return true;
  }
  const info = (await listTerms()).find((x) => x.id === term && !x.exited);
  if (state.tabs.some((t) => leaves(t.root).includes(term))) return revealTerminal(term, win);
  if (!info) return false;
  unpark(term);
  state = { ...state, terms: { ...state.terms, [term]: info } };
  const home = win ?? listedIn(term);
  set(addTab(tab(group([term]), undefined, home)));
  if (home && home !== win) activateWindow(home);
  return true;
}
// a whole tab dropped onto a shell of another tab: its splits join that layout (Konsole-style)
export function mergeTab(source: string, target: string, at: string, side: DropSide) {
  const src = state.tabs.find((t) => t.id === source);
  const dst = state.tabs.find((t) => t.id === target);
  if (!src || !dst || src === dst || !leaves(dst.root).includes(at)) return false;
  if (groups(src.root).length + groups(dst.root).length > MAX_PANES) return false;
  const merged = { ...dst, root: insertAt(dst.root, at, side, src.root), focus: src.focus };
  set({ tabs: state.tabs.filter((t) => t.id !== source).map((t) => (t.id === target ? merged : t)), ...withActive(dst.win, target) });
  return true;
}

const placed = (term: string) => state.tabs.some((t) => leaves(t.root).includes(term));
// sidebar shells no tab holds (parked, or opened since this window loaded) joining a pane: unparked, info loaded
function adopt(terms: string[]) {
  const loose = terms.filter((id) => !placed(id));
  for (const id of loose) unpark(id);
  const unknown = loose.filter((id) => !state.terms[id]);
  if (!unknown.length) return;
  void listTerms().then((list) => {
    const found = list.filter((t) => unknown.includes(t.id) && !state.terms[t.id] && placed(t.id));
    if (found.length) set({ terms: { ...state.terms, ...Object.fromEntries(found.map((t) => [t.id, t])) } });
  }, () => {});
}

// one shell dropped beside another: it leaves its own tab (which closes when emptied), if it has one
export function moveTerm(term: string, target: string, at: string, side: DropSide) {
  const src = state.tabs.find((t) => leaves(t.root).includes(term));
  const dst = state.tabs.find((t) => t.id === target);
  if (!dst || term === at || !leaves(dst.root).includes(at)) return false;
  if (src && src !== dst && leaves(src.root).length === 1) return mergeTab(src.id, target, at, side);
  const rest = src ? prune(src.root, (id) => id !== term)! : null;
  if (groups(src === dst ? rest! : dst.root).length >= MAX_PANES) return false;
  adopt([term]);
  const tabs = state.tabs.map((t) => {
    const root = t === src ? rest! : t.root;
    if (t === dst) return { ...t, root: insertAt(root, at, side, group([term])), focus: term };
    return t === src ? { ...t, root, focus: t.focus === term ? leaves(root)[0] : t.focus } : t;
  });
  set({ tabs, ...withActive(dst.win, target) });
  return true;
}

// a split's divider moved: `path` walks from the tab's root ("a"/"b" per level)
export function resizeSplit(tabId: string, path: string, ratio: number) {
  const walk = (n: PaneNode, rest: string): PaneNode => {
    if (isGroup(n)) return n;
    if (!rest) return { ...n, ratio };
    return rest[0] === "a" ? { ...n, a: walk(n.a, rest.slice(1)) } : { ...n, b: walk(n.b, rest.slice(1)) };
  };
  set({ tabs: state.tabs.map((t) => (t.id === tabId ? { ...t, root: walk(t.root, path) } : t)) });
}

// shells dropped onto the middle of a pane: they leave their tabs (closing emptied ones) and join it as tabs
export function joinPane(terms: string[], target: string, at: string) {
  const dst = state.tabs.find((t) => t.id === target);
  const into = dst && groupOf(dst.root, at);
  const moving = into ? terms.filter((t) => !into.terms.includes(t)) : [];
  if (!moving.length) return false;
  adopt(moving);
  const tabs: TermTab[] = [];
  for (const t of state.tabs) {
    let root = prune(t.root, (id) => !moving.includes(id));
    if (!root) continue;
    if (t.id === target) root = addTerms(root, at, moving);
    const focus = t.id === target ? moving.at(-1)! : leaves(root).includes(t.focus) ? t.focus : leaves(root)[0];
    tabs.push({ ...t, root, focus });
  }
  set({ tabs, ...withActive(dst!.win, target) });
  return true;
}

// a shell dropped on a window's tab row: it leaves its pane for a tab of its own, before `before` (null: last)
export function ownTab(term: string, before: string | null, win?: string) {
  adopt([term]);
  const own = tab(group([term]), term, win);
  const tabs = [...(unplace(term).tabs ?? state.tabs)];
  const at = tabs.findIndex((t) => t.id === before);
  tabs.splice(at < 0 ? tabs.length : at, 0, own);
  set({ tabs, ...withActive(win, own.id), open: !win || state.open });
}

export const setTermDrag = (drag: TermDrag | null) => set({ drag });

export function focusPane(tabId: string, pane: string) {
  const tab = state.tabs.find((t) => t.id === tabId);
  if (!tab || !leaves(tab.root).includes(pane) || (activeIn(tab.win) === tabId && tab.focus === pane)) return;
  set({ ...withActive(tab.win, tabId), tabs: state.tabs.map((t) => (t === tab ? { ...t, focus: pane } : t)) });
}
export function setTermTitle(id: string, title: string) {
  const term = state.terms[id];
  if (!term || !title || term.title === title) return;
  set({ terms: { ...state.terms, [id]: { ...term, title } } });
}
export const setDockOpen = (open: boolean) => set({ open });
export const setDockMax = (max: boolean) => set({ max, open: true });

// links a running shell to a card (null unlinks): the card then lists and shows it
export async function linkTermCard(id: string, card: string | null) {
  const info = (await call(`/api/term/${id}`, { method: "PATCH", body: JSON.stringify({ card }) })) as TermInfo;
  const current = state.terms[id];
  if (current) set({ terms: { ...state.terms, [id]: { ...current, card: info.card } } });
}

// moves a running shell to a project: the sidebar then groups it there unless its card has a project
export async function setTermProject(id: string, project: string) {
  const info = (await call(`/api/term/${id}`, { method: "PATCH", body: JSON.stringify({ project }) })) as TermInfo;
  const current = state.terms[id];
  if (current) set({ terms: { ...state.terms, [id]: { ...current, project: info.project } } });
}

// Windows of their own: a project's agents (`g-<project>`), or every agent (`g-all`), in a second window with a dock
// of its own (tabs, splits). Their shells leave the main dock; closing the window brings them back.
export const GROUP_POPOUT = "g-";
// a project id is a uuid, never "all"
export const ALL_AGENTS = "all";
// asks this window's dock for its New terminal dialog (the agents' own window's +)
export const NEW_TERMINAL = "trame:term-new";

// the shells a window shows in its agents list
export const setListed = (win: string, ids: string[]) => set({ listed: { ...state.listed, [win]: ids } });
// a window's dock takes in `list`, but the shells another window holds and those whose tab was closed: laid out as in
// the main dock, or as the window was left when it is `reopened` at launch
export function adoptTerminals(win: string, list: TermInfo[], reopened = false) {
  const elsewhere = new Set(state.tabs.filter((t) => t.win).flatMap((t) => leaves(t.root)));
  const closed = new Set(reopened ? [] : parked().filter((id) => !placed(id)));
  const fresh = list.filter((t) => !t.exited && !elsewhere.has(t.id) && !closed.has(t.id) && left.get(t.id) !== win);
  if (!fresh.length || !(win in state.wins)) return;
  state = { ...state, terms: { ...state.terms, ...Object.fromEntries(fresh.filter((t) => !state.terms[t.id]).map((t) => [t.id, t])) } };
  const ids = fresh.map((t) => t.id);
  ids.forEach(unpark);
  // read before the moves below: each takes a shell out of the dock, and saves this window's layout, still empty
  const docked = state.tabs.filter((t) => !t.win);
  const own = reopened ? savedTabs(ids, win) : arrange(docked.map((t) => t.root), ids, docked.map((t) => t.focus), win);
  for (const t of fresh) if (state.tabs.some((x) => leaves(x.root).includes(t.id))) set(unplace(t.id));
  set({ tabs: [...state.tabs, ...own], ...withActive(win, activeIn(win) ?? frontTab(own, win)) });
}

// a project's agents (`ids`) move to a window of their own, opened or raised
export function popOutGroup(project: string, ids: string[], reopened = false) {
  const win = `${GROUP_POPOUT}${project}`;
  for (const id of ids) if (left.get(id) === win) left.delete(id);
  if (!(win in state.wins)) set({ wins: { ...state.wins, [win]: null } });
  // in id order, as the window's own adoption takes them, with the other shells its saved layout holds
  adoptTerminals(win, [...new Set([...ids, ...savedShells(win)])].sort().map((id) => state.terms[id]).filter(Boolean), reopened);
  activateWindow(win);
}
export const showGroupPopout = (project: string) => activateWindow(`${GROUP_POPOUT}${project}`);
// every agent in one window, but those another window holds
export const popOutAgents = () => popOutGroup(ALL_AGENTS, sessions.map((x) => x.term));

// a window closed: its tabs come back to the dock as they are (one shell, where it was)
export function closeWindow(win: string) {
  if (win.startsWith(TERM_POPOUT)) return popIn(win);
  const { [win]: front, ...wins } = state.wins;
  const tabs = state.tabs.filter((t) => t.win !== win);
  const back = state.tabs.filter((t) => t.win === win).map(({ win: _, ...t }) => t);
  if (!back.length) return set({ tabs, wins });
  set({ wins, tabs: [...tabs, ...back], active: front ?? back[0].id, open: true });
}

// A shell dragged out of its window goes to the Trame window the pointer enters next: a drag never sees past its own
// window (Wayland hides where windows are), but once the button is up the window under the pointer gets it.
// `fallback`: what the drag does when no window takes it in time.
const HANDOFF_MS = 1500;
// shells dragged out of a window of agents, by that window
const left = new Map<string, string>();
let handoff: { id: string; from: string | null; timer: ReturnType<typeof setTimeout> } | null = null;
export function handOff(id: string, from: string | null, fallback?: () => void) {
  if (handoff) clearTimeout(handoff.timer);
  const timer = setTimeout(() => {
    handoff = null;
    fallback?.();
  }, HANDOFF_MS);
  handoff = { id, from, timer };
}
// the pointer handler of a window's root: it takes a shell handed off from another window
export function useHandoffTarget() {
  const win = useView();
  return () => {
    if (!handoff || handoff.from === win) return;
    const { id, timer } = handoff;
    handoff = null;
    clearTimeout(timer);
    if (state.terms[id]) moveToWindow(id, win ?? undefined);
  };
}
// a shell leaves its pane for a tab of its own in `win`'s dock (undefined: the main one); a window of its own closes
function moveToWindow(id: string, win?: string) {
  const placed = state.tabs.find((t) => leaves(t.root).includes(id));
  if (placed && placed.win === win) return;
  const from = placed ? placed.win : listedIn(id);
  // a window of its agents would take it back from the main dock
  if (from?.startsWith(GROUP_POPOUT)) left.set(id, from);
  if (win && left.get(id) === win) left.delete(id);
  unpark(id);
  set(unplace(id));
  const own = tab(group([id]), id, win);
  let wins = state.wins;
  if (from?.startsWith(TERM_POPOUT)) {
    const { [from]: _, ...rest } = wins;
    wins = rest;
  }
  if (win) wins = { ...wins, [win]: own.id };
  set({ wins, tabs: [...state.tabs, own], ...(win ? {} : { active: own.id, open: true }) });
  if (win) activateWindow(win);
}

// One shell in a window of its own (`t-<id>`, TermPopout): it leaves its tab; closing the window brings it back.
export const TERM_POPOUT = "t-";
export function popOut(id: string) {
  const t = state.tabs.find((x) => leaves(x.root).includes(id));
  if (!t || t.win?.startsWith(TERM_POPOUT)) return;
  const near = groupOf(t.root, id)!.terms.find((x) => x !== id) ?? leaves(t.root).find((x) => x !== id) ?? null;
  const win = `${TERM_POPOUT}${id}`;
  set(unplace(id));
  const own = { ...tab(group([id]), id, win), from: { tab: t.id, root: t.root, near } };
  set({ tabs: [...state.tabs, own], wins: { ...state.wins, [win]: own.id } });
  activateWindow(win);
}

// back from its window: where it was, or into the pane it left when that is still there, else a tab of its own
function popIn(win: string) {
  const held = state.tabs.find((t) => t.win === win);
  const { [win]: _, ...wins } = state.wins;
  const tabs = state.tabs.filter((t) => t.win !== win);
  const id = held?.focus;
  if (!held || !id || !state.terms[id]) return set({ tabs, wins });
  const from = held.from;
  const dst = from && tabs.find((t) => t.id === from.tab && from.near && leaves(t.root).includes(from.near));
  if (dst) {
    const next = { ...dst, root: putBack(dst.root, id, from!.root, from!.near!), focus: id };
    return set({ wins, tabs: tabs.map((t) => (t === dst ? next : t)), ...withActive(dst.win, dst.id), open: !dst.win || state.open });
  }
  const own = tab(group([id]));
  set({ wins, tabs: [...tabs, own], active: own.id, open: true });
}

// Ctrl+Shift+P in a shell: the shell keeps its keys, so the dock asks the app for its terminals palette
const findListeners = new Set<() => void>();
export const findTerminal = () => findListeners.forEach((listen) => listen());
export function onFindTerminal(listen: () => void) {
  findListeners.add(listen);
  return () => void findListeners.delete(listen);
}

// an image a shell printed the path of, as a data: URL for its hover preview
export async function termImage(path: string) {
  const r = await fetch(`/api/term/file?path=${encodeURIComponent(path)}`, { headers: { [TOKEN_HEADER]: await termToken() } });
  if (!r.ok) {
    const info = (await r.json().catch(() => ({}))) as Record<string, string>;
    throw new TermError(info, info.error ?? `image: ${r.status}`);
  }
  const bytes = new Uint8Array(await r.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x2000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x2000));
  return `data:${r.headers.get("content-type") ?? "image/png"};base64,${btoa(binary)}`;
}

// a drag no drop target took, released outside the window (the host's drag end says both)
export function droppedOutside(e: object) {
  const end = e as { relatedTargetId?: number | null; outside?: boolean };
  return end.relatedTargetId == null && !!end.outside;
}

// pick a local folder for a card path that doesn't exist here; remembered by the backend
export const pickFolder = (from: string) =>
  call("/api/term/folders", { method: "POST", body: JSON.stringify({ from }) }) as Promise<
    { from: string; to: string } | { cancelled: true } | { error: string }
  >;

// who talks to whom over the local agent relay; polled while something shows it
const RELAY_POLL_MS = 5000;
const NO_RELAY: RelayGraph = { agents: [], messages: [] };
let relay: RelayGraph = NO_RELAY;
const relayListeners = new Set<() => void>();
let relayTimer: ReturnType<typeof setTimeout> | undefined;
const pollRelay = () => {
  void (call("/api/term/relay") as Promise<RelayGraph>).then((next) => {
    if (JSON.stringify(next) === JSON.stringify(relay)) return;
    relay = next;
    relayListeners.forEach((l) => l());
  }, () => {}).finally(() => {
    if (relayListeners.size) relayTimer = setTimeout(pollRelay, RELAY_POLL_MS);
  });
};
const subscribeRelay = (l: () => void) => {
  relayListeners.add(l);
  if (relayListeners.size === 1) pollRelay();
  return () => {
    relayListeners.delete(l);
    if (relayListeners.size === 0) clearTimeout(relayTimer);
  };
};
export const useRelayGraph = () => useSyncExternalStore(subscribeRelay, () => relay);
const refreshRelay = () => (clearTimeout(relayTimer), pollRelay());
// type the relay notice into the agent of shell `id`, then refresh the graph
export const deliverRelay = async (id: string) => {
  const r = (await call(`/api/term/${id}/relay-deliver`, { method: "POST" })) as { delivered: number };
  refreshRelay();
  return r;
};
// send a message on to the relay agent `to`; its sender gets the answer
export const forwardRelay = async (message: string, to: string) => {
  await call("/api/term/relay/forward", { method: "POST", body: JSON.stringify({ message, to }) });
  refreshRelay();
};
