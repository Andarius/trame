// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/api.ts (licenses/trame-MIT.txt).

// A status is now a user-defined column key (the built-ins are active/paused/blocked/done).
export type Status = string;
export type StatusDef = {
  id: string;
  key: string;
  label: string;
  color: string;
  terminal: boolean;
  sort_key: string;
};

export type Session = {
  id: string;
  title: string;
  status: Status;
  client_id: string | null;
  page_id: string | null;
  repo_path: string | null;
  repo_id: string | null;
  branch: string | null;
  next_step: string | null;
  specs_page_id: string | null;
  tags: string[];
  pr_url: string | null;
  summary: string;
  last_touched: string;
  claude_id: string | null;
  agent: string | null;
  origin?: string; // node that last wrote the card: where its agent ran
};
export type Story = {
  id: string;
  title: string;
  brief: string;
  client_id: string | null;
  status: string;
  tags: string[];
  mark_role?: "ticket" | "linked-story" | null;
};
// a project's repo, matched to folders by git remote; `path` is this machine's checkout
export type ProjectRepo = { id: string; name: string; remote: string; sort_key: string; path: string | null };
export type Project = {
  id: string;
  name: string;
  color: string | null;
  icon: string | null;
  repos: ProjectRepo[];
};
export type BoardPage = {
  id: string;
  parent_id: string | null;
  kind: string;
  title: string;
  icon: string | null;
  client_id: string | null;
  color: string | null;
  tags?: string[];
  mark_role?: "ticket" | "linked-story" | null;
};
export type BoardData = {
  projects: Project[];
  stories: Story[];
  sessions: Session[];
  pages: BoardPage[];
  statuses: StatusDef[];
};
export type AppStatus = {
  nodeId: string;
  remote: boolean;
  lastSync: { at: string; pulled: number; pushed: number } | null;
  dataDir?: string;
  desktop?: boolean;
  debug?: boolean; // a debug (dev) build of the backend
  version?: string;
  demo?: boolean; // the demo workspace is running
  boot?: string; // changes on every backend start
};

export type DiagProcess = {
  pid: number;
  ppid: number;
  name: string;
  role: string; // backend, renderer, plugin host, postgres server, terminal shell, ...
  terminal: boolean; // a terminal shell or what it runs (agents, builds): not Trame's own
  args: string[];
  cpuSeconds: number; // cumulative; the view derives a rate from two samples
  rss: number; // bytes
  swap: number | null;
  threads: number | null;
  fds: number | null;
  sockets: number | null;
};
export type Diagnostics = {
  sampledAt: string;
  uptimeSeconds: number;
  version: string;
  pid: number;
  processes: DiagProcess[]; // the backend first, then what it spawned
  system: { memTotal: number | null; memAvailable: number | null; load: [number, number, number] | null; cpus: number | null };
  traffic: {
    httpRequests: number;
    httpBytesIn: number;
    httpBytesOut: number;
    hubRequests: number;
    hubBytesIn: number;
    hubBytesOut: number;
    wsMessages: number;
    wsBytesIn: number;
  };
  lastSync: { at: string; pulled: number; pushed: number } | null;
  db: { size: number; connections: number } | null;
};
export const getDiagnostics = () =>
  fetch("/api/diagnostics").then((r) => {
    if (!r.ok) throw new Error(`diagnostics: ${r.status}`);
    return r.json() as Promise<Diagnostics>;
  });

export type ViewUsageEntry = {
  visits: number;
  dwellMs: number;
  firstSeen?: string;
  lastSeen?: string;
  days: string[];
};
export type ViewUsageStore = {
  version?: number;
  since: string | null;
  views: Record<string, ViewUsageEntry>;
};
export type ViewUsageEvent =
  | { view: string; kind: "visit"; at: string; day: string }
  | { view: string; kind: "dwell"; ms: number; at: string; day: string };

export const getViewUsage = () =>
  fetch("/api/view-usage").then((r) => {
    if (!r.ok) throw new Error(`view-usage: ${r.status}`);
    return r.json() as Promise<ViewUsageStore>;
  });
export const postViewUsage = (events: ViewUsageEvent[]) =>
  fetch("/api/view-usage", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ events }),
  }).then((r) => {
    if (!r.ok) throw new Error(`view-usage: ${r.status}`);
  });
export const resetViewUsage = () =>
  fetch("/api/view-usage/reset", { method: "POST" }).then((r) => {
    if (!r.ok) throw new Error(`view-usage reset: ${r.status}`);
    return r.json() as Promise<ViewUsageStore>;
  });

export type DemoState = {
  available: boolean; // desktop app: the backend can switch to the demo root
  active: boolean;
  seeded: boolean;
  phase: "idle" | "downloading" | "downloaded" | "seeding" | "ready" | "failed";
  received: number;
  total: number | null;
  done: number;
  ops: number;
  error: string | null;
};

export type ReportMeta = {
  id: string;
  title: string;
  client_id: string | null;
  page_id: string | null;
  created_at: string;
};
export type Report = ReportMeta & { html: string };

export type SessionEvent = {
  id: string;
  at: string;
  agent?: string | null;
  model?: string | null;
  tokens?: number | null;
  cost_usd?: number | null;
  agent_name?: string | null;
  summary: string | null;
  kind: string;
};

export type SearchHit = {
  kind: "session" | "client" | "page" | "database";
  id: string;
  title: string;
  sub: string;
  icon: string;
  meta: string; // session status, or page kind (story|page), or "database"
  color: string; // project (client) chip color, "" elsewhere
  at: string;
  mark_role?: "ticket" | "linked-story" | null;
  project?: string;
  match_in?: "title" | "sub" | "body" | "id" | "";
  excerpt?: string;
};
export const search = (q: string) =>
  fetch(`/api/search?q=${encodeURIComponent(q)}`).then((r) =>
    r.json() as Promise<SearchHit[]>
  );

async function readJson<T>(path: string, response: Response): Promise<T> {
  if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}`);
  return response.json() as Promise<T>;
}

export const getBoard = () =>
  fetch("/api/board").then((response) => readJson<BoardData>("/api/board", response));
export const getProjects = () => getBoard().then((b) => b.projects);

// The caller keeps the ETag with its snapshot.
async function pollChanged<T>(path: string, etag: string | null): Promise<{ data: T; etag: string | null } | null> {
  const response = await fetch(path, {
    cache: "no-store",
    headers: etag ? { "if-none-match": etag } : {},
  });
  if (response.status === 304) return null;
  return { data: await readJson<T>(path, response), etag: response.headers.get("etag") };
}
export const pollBoard = (etag: string | null) => pollChanged<BoardData>("/api/board", etag);
export const pollPages = (etag: string | null) => pollChanged<PageMeta[]>("/api/pages", etag);

export const getStatus = () =>
  fetch("/api/status").then((response) => readJson<AppStatus>("/api/status", response));
export const getReports = () =>
  fetch("/api/reports").then((r) => r.json() as Promise<ReportMeta[]>);
export const getReport = (id: string) =>
  fetch(`/api/reports/${id}`).then((r) => r.json() as Promise<Report>);
// unpublish — soft deletes the row, the list refetch drops it
export const deleteReport = (id: string) =>
  post(`/api/reports/${id}/delete`, {}).then((r) =>
    r.json() as Promise<{ ok: boolean }>
  );
export const getEvents = (id: string) =>
  fetch(`/api/sessions/${id}/events`).then((r) =>
    r.json() as Promise<SessionEvent[]>
  );
// the page's merged worklog — each entry carries the session it came from
export type PageEvent = SessionEvent & {
  session_id: string;
  session_title: string | null;
  session_status: string;
};
export const getPageEvents = (id: string) =>
  fetch(`/api/pages/${id}/events`).then((r) =>
    r.json() as Promise<PageEvent[]>
  );

export type FileHit = { path: string; name: string; mtime: string };
export const BOARD_GROUPS = ["none", "story", "project", "tag"] as const;
export type Group = typeof BOARD_GROUPS[number];
// a group named in a link or a saved view; anything else is no grouping
export const boardGroup = (value: string | null | undefined): Group => BOARD_GROUPS.find((group) => group === value) ?? "none";
export type BoardView = { name: string; q: string; group: Group };
export type ProjectShell = "mission";
export type ProjectRange = "7" | "30" | "90" | "365";
export type ProjectWidgetId =
  | "triage"
  | "kpis"
  | "open-us"
  | "open-tickets"
  | "oldest"
  | "age-radar"
  | "in-progress"
  | "repos"
  | "notes-docs"
  | "graph"
  | "timeline"
  | "time"
  | "insights.heatmap"
  | "insights.spend"
  | "insights.models"
  | "insights.top-cards"
  | "insights.tags";
export type ProjectViewConfig = {
  shell: ProjectShell;
  range: ProjectRange;
  stalledDays: number;
  triageCollapsed: boolean;
  slots?: Record<string, ProjectWidgetId[]>;
};
export type ProjectViewPatch = Partial<ProjectViewConfig>;
export type ProjectViewsSettings = {
  default: ProjectViewConfig;
  overrides: Record<string, ProjectViewPatch>;
};
export type Settings = {
  embedHosts: string[]; // hostnames the embed block may frame; empty = embeds off
  paths: string[];
  ignore: string[];
  starred: string[];
  htmlFilter: "smart" | "all";
  source: "settings" | "env";
  hubApi: string; // the token never comes back to the UI
  hubSource: "settings" | "env" | null;
  hubHasToken: boolean;
  authorName: string;
  authorAvatar: string;
  agentPresence: AgentPresenceSettings;
  terminalLimit: number; // the most awake shells at once (suspended tabs don't count); the server clamps it to 8–256
  autoSuspendMinutes?: number; // idle minutes before an agent is suspended; 0: never
  relayWake?: boolean; // an idle agent is told of its relay mail right away; on when unset
  agyMode?: AgyMode; // default Gemini flags: none, --sandbox --mode auto, or --sandbox --dangerously-skip-permissions
  agySandboxSkipPermissions?: boolean; // legacy mirror of agyMode === "skip"
  remoteControl?: RemoteControl; // what this user's other machines may do with this machine's runs
  remoteAllowedRoots?: string[]; // folders they may start agents in, besides the projects' checkouts
  remoteSandbox?: boolean; // agents they start run sandboxed
  boardViews: BoardView[]; // saved session queries, this machine only
  projectViews?: ProjectViewsSettings; // configurable project page layouts + per-project overrides
};
export type AgyMode = "default" | "auto" | "skip";
// mirrors app/files.ts — the server fills defaults and clamps
export type AgentPresenceSettings = {
  marker: "ring" | "rail";
  activity: "always" | "hover" | "off";
  fields: { harness: boolean; provider: boolean; model: boolean; tokens: boolean; step: boolean };
  chip: boolean;
  tint: boolean;
  timer: boolean;
  motion: boolean;
  liveMinutes: number;
  staleMinutes: number;
};
// one agent session as its harness last reported it (core/agent-presence.ts)
export type LiveAgent = {
  session_id: string;
  state: "working" | "waiting" | "idle";
  harness: string;
  name: string | null;
  icon: string | null;
  provider: string | null;
  model: string | null;
  tokens: number | null;
  context_max: number | null;
  step: string | null;
  question: string | null;
  page_id: string | null; // current target; links are history
  block_id: string | null;
  since: number;
  at: number;
  session_title: string;
  agent_id?: string | null; // the harness's own session id (Claude's), matching a shell's agent
  links: { page_id: string; block_id: string | null; anchor: string; page_title: string }[];
};
export const getAgentPresence = async (): Promise<LiveAgent[]> => {
  const r = await fetch("/api/agent-presence");
  if (!r.ok) throw new Error(`agent-presence: ${r.status}`);
  const data = await r.json();
  if (!Array.isArray(data)) throw new Error("agent-presence: not a list");
  return data as LiveAgent[];
};
export type DueTodo = {
  page_id: string;
  page_title: string;
  block_id: string | null;
  card_id: string | null;
  text: string;
  due: string;
};

export const DUE_CHANGED = "trame:due-changed";
export const PAGES_CHANGED = "trame:pages-changed";
export const TAGS_CHANGED = "trame:tags-changed";
const changeListeners = {
  [DUE_CHANGED]: new Set<() => void>(),
  [PAGES_CHANGED]: new Set<() => void>(),
  [TAGS_CHANGED]: new Set<() => void>(),
};

export function subscribeApiChange(event: keyof typeof changeListeners, listener: () => void) {
  const listeners = changeListeners[event];
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function notifyApiChange(event: keyof typeof changeListeners) {
  for (const listener of [...changeListeners[event]]) {
    try { listener(); } catch (error) { console.error(error); }
  }
}

export const refreshDue = () => notifyApiChange(DUE_CHANGED);
export const getDue = async (): Promise<DueTodo[]> => {
  const r = await fetch("/api/due");
  if (!r.ok) throw new Error(`due: ${r.status}`);
  const data = await r.json();
  if (!Array.isArray(data)) throw new Error("due: not a list");
  return data;
};
export const getSettings = () =>
  fetch("/api/settings").then((r) => r.json() as Promise<Settings>);
export const patchSettings = (
  patch: {
    embedHosts?: string[];
    reportPaths?: string[];
    ignorePaths?: string[];
    starredPaths?: string[];
    htmlFilter?: "smart" | "all";
    hubApi?: string;
    hubApiToken?: string;
    authorName?: string;
    authorAvatar?: string;
    agentPresence?: AgentPresenceSettings;
    terminalLimit?: number;
    autoSuspendMinutes?: number;
    relayWake?: boolean;
    agyMode?: AgyMode;
    agySandboxSkipPermissions?: boolean;
    remoteControl?: RemoteControl;
    remoteAllowedRoots?: string[];
    remoteSandbox?: boolean;
    boardViews?: BoardView[];
    projectViews?: ProjectViewsSettings;
  },
) =>
  fetch("/api/settings", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  }).then((r) => r.json() as Promise<Settings>);
export type RemoteControl = "off" | "observe" | "control";
export const saveSettings = (reportPaths: string[], ignorePaths: string[]) =>
  patchSettings({ reportPaths, ignorePaths });
export const getReportFiles = (force = false) =>
  fetch(`/api/report-files${force ? "?force" : ""}`).then((r) =>
    r.json() as Promise<FileHit[]>
  );
export const deleteReportFile = (path: string) =>
  fetch("/api/report-files/delete", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path }),
  }).then((r) => r.json() as Promise<{ ok: boolean; trashed: boolean }>);
export const getReportFileContent = (path: string) =>
  fetch(`/api/report-files/content?path=${encodeURIComponent(path)}`)
    .then((r) => r.json() as Promise<{ path: string; html: string }>);
// Live directory listing for the folder block (gated to Explore's scanned roots).
export const listFolder = (path: string) =>
  fetch(`/api/folder?path=${encodeURIComponent(path)}`)
    .then((r) =>
      r.json() as Promise<
        { path: string; entries: FolderEntry[] } | { error: string }
      >
    );
// Reveal a filesystem path in the OS (file manager / default app).
export const openPath = (path: string) =>
  post("/api/open-path", { path }).then((r) =>
    r.json() as Promise<{ ok?: boolean; error?: string }>
  );

const post = (path: string, body: unknown) =>
  fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

export const getDemo = () =>
  fetch("/api/demo").then((r) => r.json() as Promise<DemoState>);
export const demoAction = async (action: "download" | "enter" | "exit" | "reset") => {
  const r = await post(`/api/demo/${action}`, {});
  if (!r.ok) throw new Error(((await r.json()) as { error?: string }).error ?? `demo ${action}: ${r.status}`);
};

// Pasted images — raw bytes up, {id} back; referenced as /api/assets/<id>.
export const uploadAsset = (file: Blob) =>
  fetch("/api/assets", {
    method: "POST",
    headers: { "content-type": file.type },
    body: file,
  }).then((r) => r.json() as Promise<{ id?: string; error?: string }>);

export const saveSession = (s: Record<string, unknown>) =>
  post("/api/sessions", s);
// moves a card to another project (only that field: a stale snapshot never clobbers an agent's edit)
export const moveCardToProject = (card: { id: string; branch: string | null }, project: string) =>
  saveSession({ card: card.id, no_event: true, branch: card.branch, client_id: project }).then(jsonOrThrow).then(() =>
    notifyApiChange(PAGES_CHANGED)
  );
// sets a card's own tags (only that field), then reloads the board
export const setCardTags = (card: { id: string; branch: string | null }, tags: string[]) =>
  saveSession({ card: card.id, no_event: true, branch: card.branch, tags }).then(jsonOrThrow).then(() =>
    notifyApiChange(PAGES_CHANGED)
  );
// find-or-create the session's spec page (deterministic id server-side)
export const ensureSpecsPage = (id: string) =>
  post(`/api/sessions/${id}/specs-page`, {}).then((r) =>
    r.json() as Promise<{ page_id: string }>
  );
export const deleteSession = (id: string) =>
  post(`/api/sessions/${id}/delete`, {});
// turn a page into a card whose specs ARE that page; same page, same card
export const pageToSession = (id: string) =>
  post(`/api/pages/${id}/session`, {}).then(jsonOrThrow) as Promise<
    { id: string; created: boolean }
  >;
export const pageToStory = (id: string) =>
  post(`/api/pages/${id}/story`, {}).then(jsonOrThrow) as Promise<{ id: string }>;
export const addLog = (id: string, summary: string) =>
  post(`/api/sessions/${id}/events`, { summary });
export const updateStory = (id: string, patch: Record<string, unknown>) =>
  post(`/api/stories/${id}`, patch);
// target: app-relative path ("/report/…") or an absolute http(s) URL.
export const openInBrowser = (target: string) => post("/api/open", { target });
export const resolveBoardView = (view: string) =>
  post("/api/open", { view }).then(jsonOrThrow) as Promise<{ query: string }>;
export type PrInfo = {
  state: string; // open, draft, merged, closed, unknown
  title?: string;
  base?: string;
  head?: string;
  merged_at?: string | null;
  checks?: PrCheck[];
  // human label when part of a gh-stack chain, e.g. "stacked on fix/x" or "#42 stacked on top"
  stack?: string;
};
export const prInfo = (url: string) =>
  post("/api/pr-state", { url })
    .then((r) => r.json() as Promise<PrInfo>)
    .catch(() => ({ state: "unknown" } as PrInfo));
// the pull request of the branch checked out in a folder, with its CI checks (null: none, or no `gh`)
export type PrCheck = {
  name: string;
  state: "done" | "failed" | "running" | "skipped";
  seconds: number | null;
  started: number | null;
  url?: string | null; // the job's log
  workflow?: string | null; // GitHub workflow, GitLab stage
};
export type BranchPr = {
  number: number;
  title: string;
  url: string;
  state: string; // OPEN, MERGED, CLOSED
  draft: boolean;
  head: string;
  base: string;
  additions: number;
  deletions: number;
  checks: PrCheck[];
  author?: { login: string; avatar: string | null } | null;
};
export const branchPr = (cwd: string) =>
  post("/api/pr-branch", { cwd })
    .then((r) => r.json() as Promise<BranchPr | null>)
    .catch(() => null);
export const sessionPrs = (session: string) =>
  post("/api/pr-session", { session })
    .then((r) => (r.ok ? r.json() as Promise<BranchPr[]> : []))
    .catch(() => [] as BranchPr[]);
export const completePath = (path: string) =>
  fetch(`/api/fs/complete?path=${encodeURIComponent(path)}`)
    .then((r) => r.json() as Promise<{ dirs: string[] }>)
    .then((d) => d.dirs ?? [])
    .catch(() => [] as string[]);
export type ResumeMode = "window" | "tab" | "existing" | "desktop" | "embedded";
export type ResumeInfo = {
  ok: boolean;
  launched: boolean;
  local?: boolean;
  transcriptId?: string;
  homeNode?: string | null;
  cmd: string;
  command: string; // `cmd` without the leading cd, for a shell already in `repo`
  repo?: string;
  mode?: ResumeMode;
  reason?: "no-konsole" | "api-disabled" | "no-desktop-app";
  url?: string; // desktop-app deep link (mode "desktop")
  desktop?: Record<AgentKind, boolean>; // which agents' desktop apps are installed
  agent?: AgentKind;
  fresh?: boolean; // started the agent on the card's context instead of resuming
};
export type AgentKind = "claude" | "codex";
// `local` carries {repoPath, agent} for a transcript found by scanning this machine's
// own ~/.claude/~.codex (the Sessions view) — skips the sessions-table lookup entirely,
// so it works whether or not the session has ever been tracked as a Trame card.
// `open` picks the agent for a card: its own local transcript resumes, else it starts fresh.
export const resumeSession = (
  id: string,
  mode?: ResumeMode,
  local?: { repoPath: string; agent: "claude" | "codex" },
  open?: AgentKind,
) =>
  post("/api/resume", {
    id,
    mode,
    open,
    repoPath: local?.repoPath,
    agent: local?.agent,
  }).then((r) => r.json() as Promise<ResumeInfo>);
export const probeResume = (
  id: string,
  local?: { repoPath: string; agent: "claude" | "codex" },
) =>
  post("/api/resume", {
    id,
    probe: true,
    repoPath: local?.repoPath,
    agent: local?.agent,
  }).then((r) => r.json() as Promise<ResumeInfo>);
// The resume/open command without launching it, for an embedded terminal.
export const resumeCommand = (id: string, open?: AgentKind) =>
  post("/api/resume", { id, open, probe: true }).then((r) => r.json() as Promise<ResumeInfo>);
// Bulk resume: konsole → one window with a tab per session; ghostty/others → one
// window per session.
export const resumeAllSessions = (
  sessions: { id: string; repoPath: string; agent: "claude" | "codex" }[],
) =>
  post("/api/resume-all", { sessions }).then((r) =>
    r.json() as Promise<
      { ok: boolean; launched: number; mode: string; error?: string }
    >
  );

async function repoPost(path: string, body?: unknown) {
  const r = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const v = await r.json();
  if (!r.ok) throw new Error(v.error ?? r.statusText);
  return v;
}
export const addRepo = (project_id: string, path: string, name?: string): Promise<ProjectRepo> =>
  repoPost("/api/repos", { project_id, path, name });
export const updateRepo = (id: string, patch: { name?: string; path?: string }) => repoPost(`/api/repos/${id}`, patch);
export const removeRepo = (id: string) => repoPost(`/api/repos/${id}/delete`);
// checkouts this project's cards worked in that it doesn't list yet
export const repoSuggestions = (project: string): Promise<{ path: string; remote: string; name: string }[]> =>
  fetch(`/api/repos/suggest?project=${project}`).then((r) => (r.ok ? r.json() : []));

// this user's agent per project, synced through the hub: provider + Claude account name ("" = default)
export type ProjectAgent = { provider: string; account: string };
export const projectAgents = (): Promise<Record<string, ProjectAgent>> =>
  fetch("/api/project-agents").then((r) => (r.ok ? r.json() : {}), () => ({}));
export const saveProjectAgent = (project_id: string, agent: ProjectAgent) =>
  repoPost("/api/project-agents", { project_id, ...agent });

export const setStatus = (id: string, status: Status) =>
  fetch(`/api/sessions/${id}/status`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status }),
  });

export const createStatus = (
  s: { label: string; color: string; terminal?: boolean },
) => post("/api/statuses", s).then((r) => r.json() as Promise<{ id: string }>);
export const updateStatus = (
  id: string,
  patch: { label?: string; color?: string; terminal?: boolean },
) => post(`/api/statuses/${id}`, patch);
export const moveStatus = (id: string, dir: -1 | 1) =>
  post(`/api/statuses/${id}/move`, { dir });
export const deleteStatus = (id: string) =>
  post(`/api/statuses/${id}/delete`, {});

export const syncNow = () =>
  fetch("/api/sync", { method: "POST" }).then(async (r) => {
    const body = await r.json().catch(() => null);
    if (!r.ok) throw new Error(body?.error ?? `HTTP ${r.status}`);
    return body as { pulled: number; pushed: number } | null;
  });
export const testHub = (hubApi: string, hubApiToken: string) =>
  fetch("/api/hub/test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ hubApi, hubApiToken }),
  }).then((r) =>
    r.json() as Promise<{ ok: boolean; tls?: boolean; error?: string }>
  );

// user-defined databases

export type PropType =
  | "title"
  | "text"
  | "number"
  | "select"
  | "multi_select"
  | "date"
  | "url"
  | "checkbox"
  | "relation"
  | "formula"
  | "rollup";

export type SelectOption = { id: string; name: string; color: string };
export type ColorRule = { lt?: number; color: string };
export type PropConfig = {
  format?: "plain" | "euro" | "dollar" | "percent";
  unit?: string; // free-text suffix (e.g. "s", "kg") — rendered muted after the value
  unit_prop?: string; // per-row unit from a sibling select/text column; unit is the fallback
  precision?: number;
  icon?: string | null; // custom column icon (emoji or image data-uri); else the type glyph
  // number visualization (Notion-style "Show as"): plain number, bar, or ring
  show_as?: "number" | "bar" | "ring";
  color?: string; // fixed color (bar/ring fill, or value color when color_apply is set)
  // value-dependent color: fixed single color, continuous good→bad scale, or threshold rules
  color_mode?: "fixed" | "scale" | "rules";
  color_apply?: "none" | "text" | "pill" | "dot" | "cell"; // where the color shows on plain numbers
  good?: "low" | "high"; // scale direction: which end of the range is green (default low)
  scale_min?: number; // manual scale range; unset = auto from the visible column values
  scale_max?: number;
  rules?: ColorRule[]; // ordered ladder: first rule with v < lt wins; lt unset = otherwise
  max?: number; // value that reads as 100% (default 100)
  show_value?: boolean; // show the numeric label next to the bar/ring (default true)
  options?: SelectOption[];
  end?: boolean;
  target_db?: string;
  pair?: string;
  owner?: boolean;
  reverse_name?: string;
  expr?: string;
  relation_prop?: string;
  target_prop?: string;
  agg?: "count" | "sum" | "avg" | "min" | "max" | "latest";
  date_prop?: string;
  source?: string | null; // id of the SQL source that fills this column (read-only here); null = detached
  source_name?: string; // display name of that source
  source_column?: string;
};

export type UdbProp = {
  id: string;
  db_id: string;
  name: string;
  type: PropType;
  config: PropConfig;
  sort_key: string;
  width: number | null;
};

export type UdbMeta = {
  id: string;
  name: string;
  icon: string | null;
  page_id: string | null;
  sort_key: string;
  row_count: number;
};
export type RelChip = { id: string; title: string; icon?: string | null };
export type Derived = number | string | null | { error: string };
export type UdbRow = {
  id: string;
  icon: string | null;
  sort_key: string;
  vals: Record<string, unknown>;
  relations: Record<string, RelChip[]>;
  derived: Record<string, Derived>;
};
// db.views holds the ViewTabs bundle (typed loosely here to avoid a cycle with udb/view.tsx; that module validates it)
export type Udb = {
  db: { id: string; name: string; icon: string | null; views: unknown };
  properties: UdbProp[];
  rows: UdbRow[];
};

const jsonOrThrow = async (r: Response) => {
  const body = await r.json();
  if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
  return body;
};

export const listUdbs = () =>
  fetch("/api/udb").then((r) => r.json() as Promise<UdbMeta[]>);
export const getUdb = (id: string) =>
  fetch(`/api/udb/${id}`).then((r) => r.json() as Promise<Udb>);
export const createUdb = (name: string) =>
  post("/api/udb", { name }).then((r) => readJson<{ id: string }>("/api/udb", r));
export const updateUdb = (
  id: string,
  patch: { name?: string; icon?: string | null; views?: unknown },
) => post(`/api/udb/${id}`, patch);
export const deleteUdb = (id: string) => post(`/api/udb/${id}/delete`, {});
export const createUdbProp = (
  dbId: string,
  p: { name: string; type: PropType; config?: PropConfig },
) =>
  post(`/api/udb/${dbId}/props`, p).then(jsonOrThrow) as Promise<
    { id: string }
  >;
export const updateUdbProp = (
  id: string,
  patch: {
    name?: string;
    config?: PropConfig;
    width?: number | null;
    sort_key?: string;
  },
) => post(`/api/udb/props/${id}`, patch).then(jsonOrThrow);
export const deleteUdbProp = (id: string) =>
  post(`/api/udb/props/${id}/delete`, {});
export const createUdbRow = (
  dbId: string,
  vals?: Record<string, unknown>,
  icon?: string | null,
) =>
  post(`/api/udb/${dbId}/rows`, { vals, icon }).then((r) =>
    r.json() as Promise<{ id: string }>
  );
export const patchUdbRow = (
  id: string,
  vals: Record<string, unknown>,
  icon?: string | null,
) =>
  post(`/api/udb/rows/${id}`, icon === undefined ? { vals } : { vals, icon });
export const deleteUdbRow = (id: string) =>
  post(`/api/udb/rows/${id}/delete`, {});
export const setUdbLink = (
  propId: string,
  fromRow: string,
  toRow: string,
  remove = false,
) =>
  post("/api/udb/links", {
    prop_id: propId,
    from_row: fromRow,
    to_row: toRow,
    remove,
  });
export const listUdbIcons = () =>
  fetch("/api/udb/icons").then((r) => r.json() as Promise<string[]>);

export type UpdateInfo = {
  current: string;
  latest: string | null;
  available: boolean;
  // false when GitHub could not be reached (`error` says why); absent when update checks are off
  checked?: boolean;
  error?: string;
  // why update checks are off
  off?: string;
  releaseUrl: string;
  canSelfUpdate: boolean;
  applied: boolean;
  // a local plugin build: updating rebuilds it, and plugin releases count too
  rebuild?: boolean;
  plugins?: { id: string; current: string; latest: string }[];
  // plugins.json repos this build lacks (a stock release installed over a plugin build)
  missing?: string[];
  // a rebuild in progress: the phase its log reached and its last line
  building?: { phase: string; line: string; elapsedSecs: number; lastSecs?: number | null };
};
/** What an update brings: a Trame release, or only plugin releases for a local plugin build. */
export const updateLabel = (u: UpdateInfo) =>
  u.latest && u.latest !== u.current
    ? `Trame v${u.latest}`
    : u.missing?.length && !u.plugins?.length
    ? `your plugins (${u.missing.map((r) => r.split("/").pop()).join(", ")})`
    : `${u.plugins?.map((p) => `${p.id} v${p.latest}`).join(", ")}`;
// `force` asks GitHub now instead of the backend's answer from the last hour
export const getUpdate = (force = false) =>
  fetch(force ? "/api/update?force" : "/api/update").then((r) => r.json() as Promise<UpdateInfo>);
export const applyUpdate = () =>
  post("/api/update", {}).then((r) =>
    r.json() as Promise<{ ok: boolean; error?: string }>
  );
export const restartApp = () =>
  post("/api/update/restart", {}).then((r) =>
    r.json() as Promise<{ ok: boolean; error?: string }>
  );

export type WhatsNew = { current: string; releases: { version: string; title: string | null; body: string }[] };
// the release notes after `since` (newest first, at most 5); only the running version's without it
export const getWhatsNew = (since?: string) =>
  fetch(since ? `/api/whats-new?since=${encodeURIComponent(since)}` : "/api/whats-new").then((r) => r.json() as Promise<WhatsNew>);

// pages — the nestable tree: project | story | page

export type PageKind = "page" | "story" | "project";
export type Block =
  | {
    type: "text" | "heading" | "todo";
    text: string;
    done?: boolean;
    indent?: number;
    numbered?: boolean; // an ordered todo: shows its place in its list
    id?: string;
  }
  | { type: "database"; db_id: string; id?: string }
  | { type: "subpage"; page_id: string }
  | { type: "folder"; path: string; view?: "list" | "gallery"; id?: string }
  | { type: "embed"; url: string; height?: number; id?: string }
  | {
    type: "html";
    html: string;
    data?: unknown;
    height?: number;
    wide?: boolean; // breaks out of the text column to the pane's width
    width?: number; // dragged width in px, centred on the column and capped by the pane
    id?: string;
  };
export type FolderEntry = {
  name: string;
  path: string;
  kind: "file" | "dir";
  ext: string;
  isHtml: boolean;
};
export type PageComment = {
  id: string;
  page_id: string;
  block_id: string;
  anchor: string;
  body: string;
  author: string;
  author_avatar: string;
  author_id: string | null;
  resolved: boolean;
  updated_at: string;
  meta: string | null; // JSON string of agent generation stats, or null
  agent_status: "seen" | "answering" | "failed" | "answered" | null;
  agent_status_agent: string;
};

export type Identity = { userId: string | null; name: string; avatar: string };
export const getIdentity = () =>
  fetch("/api/identity").then((r) => r.json() as Promise<Identity>);

export type Presence = {
  id: string;
  kind: "viewer" | "watcher";
  name: string;
  avatar: string;
  page_id: string;
};
export const pingPresence = (pageId: string) =>
  fetch("/api/presence", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ page_id: pageId }),
  }).catch(() => {});
export const getPresence = (pageId: string) =>
  fetch(`/api/presence?page=${pageId}`).then((r) =>
    r.json() as Promise<Presence[]>
  );
export const startWatcher = (agent: string, pageId: string) =>
  fetch("/api/watcher/start", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agent, page: pageId }),
  }).then((r) =>
    r.json() as Promise<{ ok: boolean; launched: boolean; cmd: string }>
  );
export type PageMeta = {
  id: string;
  parent_id: string | null;
  kind: PageKind;
  title: string;
  icon: string | null;
  status: string;
  client_id: string | null;
  color: string | null;
  /** tag keys, not ids — a page stays readable before the vocabulary arrives */
  tags: string[];
  mark_role?: "ticket" | "linked-story" | null;
  /** from a plugin whose blocks the page holds, shown when `icon` is unset */
  plugin_icon?: string | null;
  sort_key: string;
  owner_id: string | null;
  updated_at: string;
};
// a sub-page row as getPage lists it: meta plus its todo progress
export type PageChild = PageMeta & { todos?: number; todos_done?: number };
export type PageDetail = PageMeta & {
  brief: string;
  content: Block[];
  children: PageChild[];
  databases: {
    id: string;
    name: string;
    icon: string | null;
    row_count: number;
  }[];
  sessions: Session[];
  comments: PageComment[];
  links: SessionLink[];
};

// session <-> page-item link (anchored like comments: block id + text snapshot)
export type SessionLink = {
  id: string;
  session_id?: string;
  page_id?: string;
  block_id: string | null;
  anchor: string;
  page_title?: string;
  session_title?: string;
  session_status?: Status;
};
export const getSessionLinks = (id: string) =>
  fetch(`/api/sessions/${id}/links`).then((r) =>
    r.json() as Promise<SessionLink[]>
  );
export const addSessionLink = (
  sessionId: string,
  l: { page_id: string; block_id?: string | null; anchor?: string },
) => post(`/api/sessions/${sessionId}/links`, l);
export const deleteSessionLink = (id: string) =>
  post(`/api/links/${id}/delete`, {});

export const listPages = () =>
  fetch("/api/pages").then((r) => r.json() as Promise<PageMeta[]>);
export const getPage = (id: string) =>
  fetch(`/api/pages/${id}`).then((r) => readJson<PageDetail>(`/api/pages/${id}`, r));
export const createPage = (
  p: {
    title?: string;
    parent_id?: string | null;
    kind?: PageKind;
    icon?: string | null;
    client_id?: string | null;
  },
) => post("/api/pages", p).then((r) => readJson<{ id: string }>("/api/pages", r)).then((result) => {
  notifyApiChange(PAGES_CHANGED);
  return result;
});
export const updatePage = (
  id: string,
  patch: {
    title?: string;
    icon?: string | null;
    brief?: string;
    status?: string;
    client_id?: string | null;
    content?: Block[];
    color?: string | null;
    tags?: string[];
  },
) =>
  post(`/api/pages/${id}`, patch).then(jsonOrThrow).then((v) => {
    if (patch.content) refreshDue();
    else if (patch.title !== undefined) notifyApiChange(PAGES_CHANGED);
    return v;
  });

export type Tag = {
  id: string;
  key: string;
  label: string;
  color: string;
  sort_key: string;
};
export const listTags = () =>
  fetch("/api/tags").then((r) => r.json() as Promise<Tag[]>);
export let tagRevision = 0;
function tagsChanged<T>(value: T): T {
  tagRevision++;
  notifyApiChange(TAGS_CHANGED);
  return value;
}
// find-or-create: the same label always resolves to the same tag
export const ensureTag = (label: string, color?: string) =>
  post("/api/tags", { label, color }).then((r) =>
    r.json() as Promise<{ id: string; key: string }>
  ).then(tagsChanged);
export const updateTag = (id: string, patch: { label?: string; color?: string }) =>
  post(`/api/tags/${id}`, patch).then(jsonOrThrow).then(tagsChanged);
export const deleteTag = (id: string) => post(`/api/tags/${id}/delete`, {}).then(tagsChanged);
export const deletePage = (id: string) => post(`/api/pages/${id}/delete`, {}).then((r) => (refreshDue(), r));
export const movePage = (
  id: string,
  to: { parent_id?: string | null; before_id?: string; after_id?: string },
) => post(`/api/pages/${id}/move`, to).then(jsonOrThrow).then((result) => {
  notifyApiChange(PAGES_CHANGED);
  return result;
});
export const attachUdbToPage = (dbId: string, pageId: string | null) =>
  post(`/api/udb/${dbId}`, { page_id: pageId });

// Inline page comments (block-level notes anchored by Block.id).
export const listComments = (pageId: string) =>
  fetch(`/api/comments?page=${encodeURIComponent(pageId)}`).then(jsonOrThrow) as Promise<PageComment[]>;
export const createComment = (
  c: { page_id: string; block_id: string; anchor?: string; body: string },
) => post("/api/comments", c).then(jsonOrThrow) as Promise<{ id: string }>;
export const updateComment = (
  id: string,
  patch: { body?: string; resolved?: boolean },
) => post(`/api/comments/${id}`, patch).then(jsonOrThrow);
export const deleteComment = (id: string) =>
  post(`/api/comments/${id}/delete`, {});

// Share a page across Trame instances: export the subtree to a file (native save
// dialog), import a bundle file back (native open dialog). Both hit native dialogs
// server-side, so the browser gets a result, not a download.
export const exportPage = (id: string) =>
  post(`/api/pages/${id}/export`, {}).then((r) =>
    r.json() as Promise<{ path?: string; cancelled?: boolean; error?: string }>
  );
export const importPage = (parentId: string | null = null) =>
  post("/api/pages/import", { parent_id: parentId })
    .then((r) =>
      r.json() as Promise<{ id?: string; cancelled?: boolean; error?: string }>
    );

export type SessionSource = "claude" | "codex" | "agy" | "vibe";

// Claude Code + Codex + Gemini import
export type ClaudeSession = {
  source: SessionSource;
  claudeId: string;
  title: string;
  repoPath: string | null;
  branch: string | null;
  lastActive: string;
  suggestedStatus: "active" | "paused";
  suggestedClient: string;
  suggestedProject: string;
  alreadyImported: boolean;
  ignored: boolean;
  starred?: boolean; // kept at the top of the Agents list, and listed past the scan window
  // how its last turn ended: asked you (`text`: the question), done, or stopped mid-work (`text`: "interrupted")
  ended?: { kind: "asked" | "done" | "stopped"; text: string | null };
  // a Claude process holds it right now: the background daemon ("bg", attach with `job`) or a terminal
  live?: { kind: string | null; job: string | null };
  account?: string; // the Claude config dir it ran on, when not the default account
};
export type ClaudeGroup = {
  repoPath: string;
  repoName: string;
  suggestedClient: string;
  sessions: ClaudeSession[];
};
export type ClaudeScan = {
  groups: ClaudeGroup[];
  total: number;
  dir: string;
  node: string;
};
export type ClaudeImportItem = {
  source: SessionSource;
  claudeId: string;
  title: string;
  repoPath: string | null;
  branch: string | null;
  client: string;
  project: string | null;
  status: "active" | "paused";
  lastActive: string;
};
export const scanClaudeImport = (days: number) =>
  fetch(`/api/import/claude?days=${days}`).then((r) =>
    r.json() as Promise<ClaudeScan>
  );
// where a past session left off: its last steps, tool calls folded (`more`: earlier ones exist)
export type TailStep = { role: "user" | "agent" | "note"; text: string } | { role: "tools"; tools: string[] };
export const transcriptTail = (source: string, id: string) =>
  fetch(`/api/import/claude/tail?source=${encodeURIComponent(source)}&id=${encodeURIComponent(id)}`).then(async (r) => {
    if (!r.ok) throw new Error(r.status === 404 ? "transcript not found on this machine" : `tail: ${r.status}`);
    return r.json() as Promise<{ steps: TailStep[]; more: boolean }>;
  });
// a session's full history, a page of whole transcript lines in [start, end)
export type HistoryItem =
  & { ts?: string }
  & (
    // `from`: who sent a prompt through a run's inbox (a hook, another run)
    // `images`: how many went with it; `pictures`: small ones of them, which only a run Trame still holds has
    | { kind: "user" | "assistant" | "thinking"; text: string; truncated: boolean; from?: string | null; images?: number; pictures?: Picture[] }
    | { kind: "note"; text: string }
    | { kind: "compaction" }
    | { kind: "tool"; id: string; name: string; input: Record<string, unknown> }
    | { kind: "result"; toolId: string; text: string; error: boolean; truncated: boolean }
  );
/** What a conversation shows of a sent image; `thumb` is a data URL. */
export type Picture = { name: string; width: number; height: number; thumb: string };
export type HistoryPage = { items: HistoryItem[]; start: number; end: number; more: boolean; reset?: boolean };
export const transcriptHistory = (source: string, id: string, at: { before?: number; after?: number } = {}) => {
  const q = new URLSearchParams({ source, id });
  if (at.before !== undefined) q.set("before", String(at.before));
  if (at.after !== undefined) q.set("after", String(at.after));
  return fetch(`/api/import/claude/history?${q}`).then(async (r) => {
    if (!r.ok) throw new Error(r.status === 404 ? "transcript not found on this machine" : `history: ${r.status}`);
    return r.json() as Promise<HistoryPage>;
  });
};
export const runClaudeImport = (items: ClaudeImportItem[]) =>
  post("/api/import/claude", { items }).then((r) =>
    r.json() as Promise<{ imported: number; skipped: number }>
  );
export const setClaudeStarred = (claudeId: string, starred: boolean, source: SessionSource = "claude") =>
  post("/api/import/claude/star", { claudeId, starred, source });
export const setClaudeIgnored = (
  claudeId: string,
  ignored: boolean,
  source: SessionSource = "claude",
) => post("/api/import/claude/ignore", { claudeId, ignored, source });

// Plugins — first-party panels, compile-time registered (web/src/plugins/),
// enabled per device via settings. Plugin-specific endpoints live with the plugin.
export type PluginManifest = {
  id: string;
  label: string;
  glyph: string;
  description: string;
  enabled: boolean;
  badge: number | null;
  version?: string;
  repo?: string;
  web?: boolean;
  /** a WebAssembly package: the hosts it may fetch */
  hosts?: string[];
  /** runs as its own program */
  process?: boolean;
  /** a WebAssembly package that failed to load, and why */
  error?: string;
};
export const getPlugins = () =>
  fetch("/api/plugins").then((r) => r.json() as Promise<PluginManifest[]>);
// only plugins declaring `version` + `repo`; empty offline
export type PluginUpdate = {
  id: string;
  current: string;
  latest: string | null;
  available: boolean;
  releaseUrl: string | null;
};
// one row per day, project (or repo outside a project), agent and model; see crates/trame-local/src/stats.rs
export type StatsRow = {
  d: string;
  p: string | null;
  r: string | null;
  a: string;
  m: string | null;
  prompts: number;
  entries: number;
  tokens: number;
  done: number;
  prs: number;
  merged: number;
  reopened: number; // cards moved out of a done column
  // this machine's split of `tokens` (zero on other devices' rows): local input+output, output, cache reads, cache writes
  local?: number;
  out: number;
  cached: number;
  written: number;
};
// one row per card and day: tokens and prompts of the transcripts linked to the card
export type CardUsage = {
  s: string;
  d: string;
  m: string | null; // null on the row carrying the day's prompts
  tokens: number;
  out: number;
  cached: number;
  written: number;
  prompts: number;
  sub: number; // of `tokens`, spent in subagents
};
import type { Sitting } from "./screens/time/model";
export const getStats = () =>
  fetch("/api/stats").then(async (r) => {
    if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? r.statusText);
    return r.json() as Promise<{
      today: string;
      from: string; // first day covered
      rows: StatsRow[];
      cards: CardUsage[]; // this machine's transcripts, by the card they link to
      hours: { d: string; h: number; n: number }[]; // prompts per day and local hour
      closed: { s: string; p: string | null; d: string; days: number }[]; // closed cards and how long they were open
      agent_time: { d: string; p?: string | null; a: string; ms: number }[]; // agent time on cards, from presence
      parallel: { d: string; peak: number; ms: number }[]; // most agents at once, and time with two or more
      sittings: Sitting[]; // estimated work on cards: worklog entries and agent joins clustered into sittings
      scan: { files: number; parsed: number; ms: number };
      prs: { pending: boolean; fetched: boolean }; // merged PRs come from GitHub/GitLab in the background
      // other devices' prompts and tokens, from the hub in the background
      devices: { others: number; pending: boolean; hub: boolean };
    }>;
  });
// worklog entries of the last `days` days (newest first) and each touched card's first and last entry
export type TimelineEntry = { id: string; session_id: string; at: string; summary: string | null; agent: string | null; agent_name: string | null };
export type TimelineSpan = { session_id: string; first: string; last: string; n: number };
export const getTimeline = (days: number) =>
  fetch(`/api/timeline?days=${days}`).then(async (r) => {
    if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? r.statusText);
    return r.json() as Promise<{ entries: TimelineEntry[]; spans: TimelineSpan[] }>;
  });
export const getPluginUpdates = () =>
  fetch("/api/plugin-updates").then((r) => r.json() as Promise<PluginUpdate[]>);
export const setPluginEnabled = (id: string, enabled: boolean) =>
  post(`/api/plugins/${id}/enable`, { enabled });
export const getPluginSettings = (id: string) =>
  fetch(`/api/plugins/${id}/settings`).then((r) =>
    r.json() as Promise<Record<string, unknown>>
  );
export const savePluginSettings = (
  id: string,
  patch: Record<string, unknown>,
) =>
  post(`/api/plugins/${id}/settings`, patch).then((r) =>
    r.json() as Promise<Record<string, unknown>>
  );

// Sharing (phase 7): per-page grants for guest users, enforced by the hub API.
export type UserInfo = { id: string; name: string; role: "member" | "guest" };
export type PageShare = {
  id: string;
  user_id: string;
  role: "viewer" | "editor";
  name: string;
};
export const listUsers = () =>
  fetch("/api/users").then((r) => r.json() as Promise<UserInfo[]>);
export const listShares = (pageId: string) =>
  fetch(`/api/shares?page=${pageId}`).then((r) =>
    r.json() as Promise<PageShare[]>
  );
export const setShare = (
  s: { page_id: string; user_id: string; role: "viewer" | "editor" },
) => post("/api/shares", s).then((r) => r.json() as Promise<{ id: string }>);
export const revokeShare = (id: string) => post(`/api/shares/${id}/delete`, {});

// Public share links (read-only browser view). `url` is null when the link was
// created on another device (the raw token only lives where it was minted) or
// when linkBase isn't configured.
export type PageLink = { id: string; updated_at: string; url: string | null };
export const createShareLink = (pageId: string) =>
  post("/api/page-links", { page_id: pageId }).then((r) =>
    r.json() as Promise<{ id: string; url: string | null; token: string }>
  );
export const listShareLinks = (pageId: string) =>
  fetch(`/api/page-links?page=${pageId}`).then((r) =>
    r.json() as Promise<{ base: string | null; links: PageLink[] }>
  );
export const revokeShareLink = (id: string) =>
  post(`/api/page-links/${id}/delete`, {});
