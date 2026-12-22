// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/term/NewTerminalDialog.tsx (licenses/trame-MIT.txt).

import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { isProvider, startRun, useAgentDest } from "../agents/agent-run";
import { AccountDot, AccountTag, useClaudeAccounts } from "../agents/claude-accounts";
import { type BoardData, type ProjectAgent, projectAgents, saveProjectAgent } from "../api";
import type { HostRef } from "../reconciler";
import { GitBranch as BranchIcon, Terminal as TerminalIcon } from "lucide-react";
import { AgentIcon, EntityIcon, Modal, SECTION_LABEL, timeAgo } from "./controls";
import { useFleet } from "./fleet";
import { useLocalStorage } from "./preferences";
import { MachineChips, RemoteStart } from "./RemoteStart";
import { agentCmd } from "./resume";
import { cachedScan, useScan } from "../agents/scan";
import { repoOf, topic } from "../agents/RecentList";
import { boardRepos, searchRepos } from "./repo-search";
import { openTerminal, pickTermFolder, type TermAgent, termAgents, termWorktrees, useTermSessions } from "./term-api";
import { useView } from "../reconciler";

// the project's folders: its listed repos checked out here, then its cards' other folders, most recent first
export function projectFolders(board: BoardData | null, project: string): string[] {
  const repos = (board?.projects.find((p) => p.id === project)?.repos ?? [])
    .flatMap((r) => (r.path ? [r.path.replace(/\/+$/, "")] : []));
  const cards = (board?.sessions ?? [])
    .filter((s) => s.client_id === project && s.repo_path)
    .sort((a, b) => b.last_touched.localeCompare(a.last_touched));
  return [...new Set([...repos, ...cards.map((s) => s.repo_path!.replace(/\/+$/, ""))])].slice(0, 8);
}

const short = (path: string) => path.split("/").slice(-2).join("/");
const RECORD_CODEC = {
  parse: (raw: string): Record<string, string> => {
    try {
      const v: unknown = JSON.parse(raw);
      return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, string> : {};
    } catch {
      return {};
    }
  },
  stringify: (v: Record<string, string>) => JSON.stringify(v),
};
const SHELL = "shell";
const STRING_CODEC = { parse: (r: string) => r, stringify: (v: string) => v };

// New terminal: what to run (a shell or an agent), for which project, then where (here, the project's folders,
// any folder). Run and project start on the last picks; `project` (a project group's +) overrides the project.
// `onOpened` gets the new shell's card and project.
export function NewTerminalDialog(
  { board, here, project: presetProject, folder: presetFolder, agent: preset, into = null, onClose, onOpened, onAgent }: {
    board: BoardData | null;
    here?: { cwd: string | null; card: string | null; project?: string | null } | null;
    project?: string;
    folder?: string; // preselect this folder instead of the last one opened
    agent?: string; // preselect this agent's command instead of the last pick
    onClose: () => void;
    onOpened: (card: string | null, project: string | null) => void;
    into?: { tab: string; term: string } | null; // open as a tab of the pane holding this shell
    onAgent?: (run: string) => void; // an agent opens in the agent view, when the user chose it
  },
) {
  const [agents, setAgents] = useState<TermAgent[] | null>(null);
  const [last, setLast] = useLocalStorage<string>("trame:termAgent", SHELL, STRING_CODEC);
  // the run last opened per project ("" = none), preselected when that project is chosen
  const [lastAgents, setLastAgents] = useLocalStorage<Record<string, string>>("trame:termAgents", {}, RECORD_CODEC);
  // the caller's preset holds until a run or project chip is clicked
  const [presetRun, setPresetRun] = useState<string | undefined>(preset);
  const hereProject = here?.card
    ? board?.sessions.find((s) => s.id === here.card)?.client_id ?? null
    : here?.project ?? null;
  const [lastProject, setLastProject] = useLocalStorage<string>("trame:termProject", "", STRING_CODEC);
  const known = (id: string | null | undefined) => (id && board?.projects.some((p) => p.id === id) ? id : null);
  // undefined until a chip is clicked: the default resolves again once the board has loaded
  const [picked, setProject] = useState<string | null | undefined>(undefined);
  const project = picked !== undefined ? picked : known(presetProject) ?? known(lastProject) ?? known(hereProject);
  // this user's pick per project from every machine (hub-synced), ahead of this machine's memory
  const [synced, setSynced] = useState<Record<string, ProjectAgent>>({});
  useEffect(() => void projectAgents().then(setSynced), []);
  // a clicked run becomes the project's run at once: switching back to the project shows it
  const setRun = (command: string) => {
    setPresetRun(undefined);
    setLastAgents({ ...lastAgents, [project ?? ""]: command });
    share(project, command);
  };
  const [error, setError] = useState<string | null>(null);
  // another machine the agent runs on, when one allows it and the agent view can show it here
  const fleet = useFleet();
  const [node, setNode] = useState<string | null>(null);
  const machine = fleet.find((d) => d.device === node && d.control === "control") ?? null;
  const elsewhere = !!onAgent && fleet.some((d) => d.control === "control" || d.control === "observe");
  const [opening, setOpening] = useState(false);
  const [picking, setPicking] = useState(false);
  // the folder last opened per project ("" = none), preselected the next time
  const [lastFolders, setLastFolders] = useLocalStorage<Record<string, string>>("trame:termFolders", {}, RECORD_CODEC);
  const lastFolder = presetFolder ?? lastFolders[project ?? ""] ?? null;
  // a listed repo's checkout shows the repo's name
  const repoNames = new Map(
    (board?.projects ?? []).flatMap((p) => (p.repos ?? []).flatMap((r) => (r.path ? [[r.path.replace(/\/+$/, ""), r.name]] : []))),
  );
  // typed in the search box: repos of every project, not just the chosen one
  const [query, setQuery] = useState("");
  // the choice ↑↓ moved to while typing (focus stays in the search box); null = none yet
  const [cursor, setCursor] = useState<number | null>(null);
  const cursorRef = useRef<HostRef>(null);
  useLayoutEffect(() => { cursorRef.current?.scrollIntoView(); }, [cursor]);
  // past sessions of the last week: their folders are searched too, and some are resumable below
  const scanned = (cachedScan(7)?.groups ?? []).flatMap((g) => g.sessions.flatMap((x) => (x.repoPath ? [x.repoPath] : [])));
  const repos = boardRepos(board, scanned);
  const [worktrees, setWorktrees] = useState<Set<string>>(new Set());
  // folders deleted since a card or session used them: not offered by search
  const [missing, setMissing] = useState<Set<string>>(new Set());
  const [showWorktrees, setShowWorktrees] = useState(false);
  useEffect(() => void termAgents().then(setAgents), []);
  const repoKey = [...repos.keys()].join("\n");
  useEffect(() =>
    void termWorktrees(repoKey ? repoKey.split("\n") : []).then((r) => {
      setWorktrees(r.worktrees);
      setMissing(r.missing);
    }), [repoKey]);
  // a shell opened from a window of its own goes in that window's dock
  const view = useView();
  const availableAgents = agents?.filter((a) => onAgent || !a.agentOnly);
  const accounts = useClaudeAccounts();
  // the portable name of a run: provider + Claude account name, the same on every machine
  const keyOf = (command: string): ProjectAgent => {
    if (command === SHELL) return { provider: SHELL, account: "" };
    const a = agents?.find((x) => x.command === command);
    const provider = a?.agentProvider ?? command.split(/\s/)[0].split("/").at(-1) ?? command;
    return { provider, account: accounts.find((x) => !x.default && x.dir === a?.account)?.name ?? "" };
  };
  // the synced pick, when this machine has that agent and account
  const fromSynced = (id: string | null): string | undefined => {
    const s = id ? synced[id] : undefined;
    if (!s) return undefined;
    if (s.provider === SHELL) return SHELL;
    return availableAgents?.find((a) => {
      const k = keyOf(a.command);
      return k.provider === s.provider && k.account === s.account;
    })?.command;
  };
  // a remembered agent that is gone falls back to the last pick, else a shell
  const offered = (command: string) => command === SHELL || !availableAgents || availableAgents.some((a) => a.command === command);
  const wanted = presetRun ?? fromSynced(project) ?? lastAgents[project ?? ""] ?? last;
  const run = offered(wanted) ? wanted : offered(last) ? last : SHELL;
  const chosen = availableAgents?.find((a) => a.command === run) ?? null;
  // a terminal's title names a non-default Claude account
  const marked = accounts.find((a) => !a.default && a.dir === chosen?.account);
  const chosenTitle = chosen && (marked ? `${chosen.label} · ${marked.name}` : chosen.label);
  // a Claude account's command starts with its config dir
  const source = chosen?.agentProvider === "claude" ? "claude" : chosen?.command.split(/\s/)[0].split("/").at(-1);
  const provider = chosen?.agentProvider !== undefined ? chosen.agentProvider : isProvider(source) ? source : null;
  const [dest] = useAgentDest(provider ?? "claude");
  const viaAgent = !!onAgent && !!provider && (dest === "agent" || !!chosen?.agentOnly);
  const share = (owner: string | null, command: string) => {
    if (!owner || !agents) return;
    const k = keyOf(command);
    setSynced({ ...synced, [owner]: k });
    void saveProjectAgent(owner, k).catch(() => {});
  };
  // the next dialog starts on these picks; the run and folder are remembered for `owner`, the project it opened for
  const remember = (command: string, cwd: string | null, owner = project) => {
    setLast(command);
    setLastProject(owner ?? "");
    setLastAgents({ ...lastAgents, [owner ?? ""]: command });
    share(owner, command);
    if (cwd) setLastFolders({ ...lastFolders, [owner ?? ""]: cwd });
  };
  // the agent view runs the agent itself in that folder, fresh or resuming `resume`
  const openAgent = async (cwd: string, resume?: string, forProject = project) => {
    if (!chosen || !provider || !onAgent) return;
    try {
      const r = await startRun({ cwd, resume, provider, account: chosen.account ?? undefined });
      remember(chosen.command, resume ? null : cwd, forProject);
      onAgent(r.id);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setOpening(false);
    }
  };

  // `forProject`: a repo found by search opens for its own project
  const open = async (cwd: string | null, card: string | null = null, forProject = project) => {
    // the agents are still loading: opening now would fall back to a shell
    if (opening || (agents === null && run !== SHELL)) return;
    setOpening(true);
    setError(null);
    const owner = { cwd, card, project: card ? null : forProject };
    if (viaAgent && cwd) return openAgent(cwd, undefined, forProject);
    if (chosen?.agentOnly) {
      setOpening(false);
      return setError("Choose a folder for the agent.");
    }
    try {
      await openTerminal(chosen ? { ...owner, command: chosen.command, title: chosenTitle ?? chosen.label } : owner, into, view);
      remember(chosen ? chosen.command : SHELL, cwd, forProject);
      onOpened(card, owner.project);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setOpening(false);
    }
  };
  const other = async () => {
    if (opening || picking) return;
    setPicking(true);
    const start = (project ? projectFolders(board, project)[0] : null) ?? here?.cwd;
    const picked = await pickTermFolder(start).catch((e: Error) => ({ error: e.message }));
    setPicking(false);
    if (typeof picked === "string") return open(picked.replace(/\/+$/, "") || "/");
    if ("error" in picked) setError(picked.error);
  };

  const projectRepos = project ? projectFolders(board, project) : [];
  const folders = projectRepos.filter((f) => !worktrees.has(f));
  const projectWorktrees = projectRepos.filter((f) => worktrees.has(f));
  const found = query.trim() ? searchRepos([...repos.keys()].filter((f) => !missing.has(f)), query, worktrees) : [];
  // past sessions of the chosen agent, not running now: picked up with --resume
  // in the project's folders, or any folder whose title or path matches the search
  const needle = query.trim().toLowerCase();
  const scan = useScan(7, source === "claude" || source === "codex" || !!query.trim());
  const running = new Set(useTermSessions().map((x) => x.id));
  const where = new Set([...folders, ...(project === null && here?.cwd ? [here.cwd] : [])].map((f) => f.replace(/\/+$/, "")));
  const resumable = source === "claude" || source === "codex"
    ? (scan?.groups ?? []).flatMap((g) => g.sessions)
      .filter((x) => x.source === source && !x.ignored && !running.has(x.claudeId))
      .filter((x) => chosen?.account === undefined || (x.account ?? null) === chosen.account)
      .filter((x) => x.repoPath && (needle
        ? x.title.toLowerCase().includes(needle) || x.repoPath.toLowerCase().includes(needle)
        : where.has(x.repoPath.replace(/\/+$/, ""))))
      .sort((a, b) => b.lastActive.localeCompare(a.lastActive))
      .slice(0, 5)
    : [];
  const resume = async (x: (typeof resumable)[number]) => {
    if (opening) return;
    setOpening(true);
    setError(null);
    const card = board?.sessions.find((s) => s.id === x.claudeId || s.claude_id === x.claudeId)?.id ?? null;
    if (viaAgent && x.repoPath) return openAgent(x.repoPath, x.claudeId);
    try {
      await openTerminal({ cwd: x.repoPath, card, project: card ? null : project, command: agentCmd(x), title: `${chosenTitle} · ${x.title}` }, into, view);
      remember(chosen!.command, null);
      onOpened(card, card ? null : project);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setOpening(false);
    }
  };
  // here is offered when it belongs to the chosen project (or no project is chosen)
  const showHere = here && (project === null || project === hereProject);
  const choice = "flex w-full flex-row items-center gap-2 rounded-md border px-2 text-left text-[12.5px] hover:bg-active-row focus-visible:bg-active-row";
  const mainOf = (f: string) =>
    [...repos.keys()].filter((r) => !worktrees.has(r) && f.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0];
  type Choice = { key: string; folder?: string; label: string; act: () => void; icon: ReactNode; metadata?: string; pill?: string };
  const folder = (f: string, act = () => void open(f), label = repoNames.get(f) ?? short(f), key = f): Choice => {
    const wt = worktrees.has(f);
    const main = wt ? mainOf(f) : undefined;
    return {
      key, folder: f, act, label: wt ? f.split("/").at(-1) ?? label : label,
      icon: wt ? <BranchIcon size={14} className="text-copper" /> : <TerminalIcon size={14} className="text-ink-muted" />,
      pill: wt ? (main ? `worktree of ${main.split("/").at(-1)}` : "worktree") : undefined,
      metadata: f === "~" ? undefined : f,
    };
  };
  const choices: Choice[] = [];
  const buttons = useRef<(HostRef | null)[]>([]);
  if (query.trim()) {
    choices.push(...found.map((f) => folder(f, () => void open(f, null, repos.get(f) ?? null))));
  } else {
    if (showHere) choices.push(folder(here.cwd ?? "~", () => void open(here.cwd, here.card),
      `Here · ${here.cwd ? short(here.cwd) : "~"}`, "term-open-here"));
    choices.push(...folders.filter((f) => !(showHere && f === here.cwd)).map((f) => folder(f)));
    if (lastFolder && !(showHere && lastFolder === here.cwd) && !folders.includes(lastFolder)
      && !(showWorktrees && projectWorktrees.includes(lastFolder)))
      choices.push(folder(lastFolder));
    if (projectWorktrees.length) choices.push({
      key: "worktrees", label: `Worktrees · ${projectWorktrees.length}`,
      act: () => setShowWorktrees((v) => !v), icon: <span>{showWorktrees ? "▾" : "›"}</span>,
    });
    if (showWorktrees) choices.push(...projectWorktrees.filter((f) => !(showHere && f === here.cwd)).map((f) => folder(f)));
  }
  choices.push({ key: "other", label: "Other folder…", act: () => void other(), icon: <span className="w-3.5 text-center text-ink-muted">…</span>, metadata: "file manager dialog" });
  // the row Enter opens: the ↑↓ cursor, else the project's last folder, else the first
  const lastAt = query.trim() ? -1 : choices.findIndex((c) => c.folder === lastFolder);
  // ↑↓ walk the folders then the resume rows; a search with no repo match lands on the first session
  const acts = [...choices.map((c) => c.act), ...resumable.map((x) => () => void resume(x))];
  const enterAt = cursor ?? (lastAt >= 0 ? lastAt : query.trim() && !found.length && resumable.length ? choices.length : 0);
  // the renderer orders conflicting classes itself: each state sets its own border, padding and ink
  const rowState = (i: number) =>
    i === cursor ? "border-copper/50 bg-copper/10 py-1.5 text-ink"
    : i === lastAt ? "rounded-l-none border-y-0 border-r-0 border-l-2 border-ink-muted py-[7px] text-ink"
    : "border-transparent py-1.5 text-ink-soft";
  const projectChip = (id: string | null, label: string, icon: React.ReactNode) => (
    <button
      key={id ?? "none"}
      type="button"
      aria-pressed={project === id}
      onClick={() => (setProject(id), setPresetRun(undefined), setCursor(null))}
      className={`flex flex-row items-center gap-1.5 rounded-md border px-2.5 py-1 text-[12px] ${
        project === id ? "border-copper/60 bg-copper/10 text-ink" : "border-line text-ink-muted hover:text-ink"
      }`}
    >
      {icon}
      {label}
    </button>
  );
  const chip = (key: string, label: string, icon: React.ReactNode, tag?: React.ReactNode) => (
    <button
      key={key}
      type="button"
      aria-pressed={run === key}
      onClick={() => setRun(key)}
      className={`flex flex-row items-center gap-1.5 rounded-md border px-2.5 py-1 text-[12px] ${
        run === key ? "border-copper/60 bg-copper/10 text-ink" : "border-line text-ink-muted hover:text-ink"
      }`}
    >
      {icon}
      {label}
      {tag}
    </button>
  );

  const projects = (
    <div className="flex flex-col gap-1.5">
      <div className={SECTION_LABEL}>PROJECT</div>
      <div className="flex flex-row flex-wrap gap-1.5">
        {projectChip(null, "None", null)}
        {(board?.projects ?? []).map((p) =>
          projectChip(p.id, p.name, p.icon ? <EntityIcon icon={p.icon} size={14} /> : null)
        )}
      </div>
    </div>
  );

  return (
    <Modal label="New terminal" width={480} onClose={() => { if (!opening && !picking) onClose(); }}>
      <div className="flex flex-col gap-4 p-1">
        <span className="text-[15px] font-semibold">New terminal</span>
        {/* on top: below the folder and resume lists it falls out of view */}
        {error && <span className="text-[11.5px] text-blocked">{error}</span>}
        {elsewhere && <MachineChips fleet={fleet} node={machine?.device ?? null} onPick={setNode} />}
        {machine && onAgent ? (
          <RemoteStart
            device={machine}
            repos={board?.projects.find((p) => p.id === project)?.repos ?? []}
            names={new Map((board?.projects ?? []).flatMap((p) => (p.repos ?? []).map((r) => [r.remote, r.name])))}
            projects={projects}
            onStarted={(r) => {
              onAgent(r);
              onClose();
            }}
          />
        ) : (
          <>
            <div className="flex flex-col gap-1.5">
              <div className={SECTION_LABEL}>RUN</div>
              <div className="flex flex-row flex-wrap gap-1.5">
                {chip(SHELL, "Shell", <span className="text-ink-muted"><TerminalIcon size={14} /></span>)}
                {availableAgents?.map((a) =>
                  chip(
                    a.command,
                    a.label,
                    <AccountDot dir={a.account}><AgentIcon a={{ harness: a.agentProvider ?? a.command, icon: null }} /></AccountDot>,
                    <AccountTag dir={a.account} />,
                  )
                )}
                {agents === null && <span className="px-1 py-1 text-[11px] text-ink-faint">looking for agents…</span>}
              </div>
            </div>
            {projects}
            <div className="flex flex-col gap-1.5">
              <div className="flex flex-row items-center gap-2">
                <div className={SECTION_LABEL}>IN</div>
                <input
                  autoFocus
                  value={query}
                  onChange={(e) => (setQuery(e.target.value), setCursor(null))}
                  placeholder="type to search repos and sessions…"
                  aria-label="Search repos and sessions"
                  className="min-w-0 flex-1 rounded-md border border-line bg-transparent px-2 py-1 text-[12px] text-ink outline-none placeholder:text-ink-faint focus:border-copper/50"
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      if (opening || picking) return;
                      acts[enterAt]?.();
                    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                      e.preventDefault();
                      const step = e.key === "ArrowDown" ? 1 : -1;
                      // from the ↵ row on the first press
                      setCursor((previous) => ((previous ?? enterAt) + step + acts.length) % acts.length);
                    }
                  }}
                />
              </div>
              <div className="flex max-h-[320px] flex-col overflow-y-auto">
                {query.trim() && found.length === 0 && <span className="px-2 py-1.5 text-[12px] text-ink-faint">{resumable.length ? "No repo matches — sessions below." : "No repo or session matches."}</span>}
                {choices.map(({ key, label, act, icon, metadata, pill, folder }, i) => (
                  <Fragment key={key}>
                    {key === "other" && i > 0 && <div className="my-1 h-px bg-line" />}
                    <button id={key === "term-open-here" ? key : undefined} type="button" title={folder}
                      ref={(el) => { buttons.current[i] = el; if (i === cursor) cursorRef.current = el; }} disabled={opening || picking}
                      className={`${choice} ${rowState(i)}`} onClick={act}
                      onKeyDown={(e) => {
                        if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
                        e.preventDefault();
                        buttons.current[(i + (e.key === "ArrowDown" ? 1 : -1) + acts.length) % acts.length]?.focus();
                      }}>
                      {icon}
                      <span className={metadata ? "min-w-0 truncate" : "min-w-0 flex-1 truncate"}>{label}</span>
                      {pill && <span className="shrink-0 rounded border border-copper/40 px-1 text-[10.5px] text-copper">{pill}</span>}
                      {i === lastAt && <span className="shrink-0 rounded border border-chipline px-1 text-[10.5px] text-ink-muted">last</span>}
                      {metadata && <span className="ml-auto max-w-[45%] truncate text-[11px] text-ink-faint">{metadata}</span>}
                      {i === enterAt && (
                        <span className={`shrink-0 rounded border px-1 font-mono text-[10px] ${i === cursor ? "border-copper/40 text-copper" : "border-line bg-well text-ink-muted"}`}>↵</span>
                      )}
                    </button>
                  </Fragment>
                ))}
              </div>
            </div>
            {resumable.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <div className={SECTION_LABEL}>{needle ? "RESUME · MATCHES" : "RESUME"}</div>
                <div className="flex flex-col">
                  {resumable.map((x, j) => (
                    <button key={x.claudeId} type="button" disabled={opening || picking} className={`${choice} ${rowState(choices.length + j)}`} title={x.repoPath ?? undefined} onClick={() => void resume(x)}
                      ref={(el) => { buttons.current[choices.length + j] = el; if (choices.length + j === cursor) cursorRef.current = el; }}>
                      <AccountDot dir={x.account}><AgentIcon a={{ harness: x.source, icon: null }} /></AccountDot>
                      <span className="min-w-0 flex-1 truncate">{topic(x)}</span>
                      {needle && repoOf(x) && <span className="max-w-[25%] shrink-0 truncate text-[11px] text-ink-muted">{repoOf(x)}</span>}
                      {x.branch && <span className="max-w-[30%] truncate text-[11px] text-ink-faint">{x.branch}</span>}
                      <span className="shrink-0 text-[11px] text-ink-faint">{timeAgo(x.lastActive)}</span>
                      {choices.length + j === enterAt && (
                        <span className={`shrink-0 rounded border px-1 font-mono text-[10px] ${choices.length + j === cursor ? "border-copper/40 text-copper" : "border-line bg-well text-ink-muted"}`}>↵</span>
                      )}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
