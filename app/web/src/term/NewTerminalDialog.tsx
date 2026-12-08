import { isProvider, startRun, useAgentDest } from "../agents/agent-run";
import { useEffect, useRef, useState } from "react";
import { AgentIcon } from "../agents/agents";
import { AccountTag, useClaudeAccounts } from "../agents/claude-accounts";
import type { BoardData } from "../api";
import { BranchIcon, TerminalIcon } from "../ui/icons";
import { EntityIcon, Modal, SECTION_LABEL, timeAgo, useLocalStorage } from "../ui/ui";
import { agentCmd } from "../agents/AgentSessions";
import { useScan } from "../agents/scan";
import { boardRepos, searchRepos } from "./repo-search";
import { openTerminal, pickTermFolder, type TermAgent, termAgents, termWorktrees, useTermSessions } from "./term-api";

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
const FOLDERS_CODEC = {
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
// any folder). Run and project start on the last picks; `project` (or here's) overrides the project.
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
    onAgent?: (run: string) => void;
  },
) {
  const [agents, setAgents] = useState<TermAgent[] | null>(null);
  const [last, setLast] = useLocalStorage<string>("trame:termAgent", SHELL, STRING_CODEC);
  const [run, setRun] = useState(preset ?? last);
  const hereProject = here?.card
    ? board?.sessions.find((s) => s.id === here.card)?.client_id ?? null
    : here?.project ?? null;
  const [lastProject, setLastProject] = useLocalStorage<string>("trame:termProject", "", STRING_CODEC);
  const known = (id: string | null | undefined) => (id && board?.projects.some((p) => p.id === id) ? id : null);
  const [project, setProject] = useState<string | null>(
    known(presetProject) ?? known(hereProject) ?? known(lastProject),
  );
  const [error, setError] = useState<string | null>(null);
  // the folder last opened per project ("" = none), preselected the next time
  const [lastFolders, setLastFolders] = useLocalStorage<Record<string, string>>("trame:termFolders", {}, FOLDERS_CODEC);
  const lastFolder = presetFolder ?? lastFolders[project ?? ""] ?? null;
  // a listed repo's checkout shows the repo's name
  const repoNames = new Map(
    (board?.projects ?? []).flatMap((p) => (p.repos ?? []).flatMap((r) => (r.path ? [[r.path.replace(/\/+$/, ""), r.name]] : []))),
  );
  const list = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  // typed in the search box: repos of every project, not just the chosen one
  const [query, setQuery] = useState("");
  // the choice ↑↓ moved to while typing (focus stays in the search box); null = none yet
  const [cursor, setCursor] = useState<number | null>(null);
  // past sessions of the last week: their folders are searched too, and some are resumable below
  const scan = useScan(7);
  const repos = boardRepos(board, (scan?.groups ?? []).flatMap((g) => g.sessions.flatMap((x) => (x.repoPath ? [x.repoPath] : []))));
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
  // the search box takes the keys at once; Enter opens the preselected folder while it is empty
  useEffect(() => search.current?.focus({ preventScroll: true }), []);
  const choices = () => [...(list.current?.querySelectorAll<HTMLButtonElement>("[data-choice]") ?? [])];
  useEffect(() => {
    choices().forEach((b, i) => {
      b.toggleAttribute("data-active", i === cursor);
      if (i === cursor) b.scrollIntoView({ block: "nearest" });
    });
  });
  const preselected = () => {
    const all = [...(list.current?.querySelectorAll<HTMLButtonElement>("[data-choice]") ?? [])];
    return all.find((b) => b.dataset.folder === lastFolder) ?? all[0];
  };
  const availableAgents = agents?.filter((a) => onAgent || !a.agentOnly);
  const chosen = availableAgents?.find((a) => a.command === run);
  // a terminal's title names a non-default Claude account
  const accounts = useClaudeAccounts();
  const marked = accounts.find((a) => !a.default && a.dir === chosen?.account);
  const chosenTitle = chosen && (marked ? `${chosen.label} · ${marked.name}` : chosen.label);
  // a Claude account's command starts with its config dir
  const source = chosen?.agentProvider === "claude" ? "claude" : chosen?.command.split(/\s/)[0].split("/").at(-1);
  const provider = chosen?.agentProvider !== undefined ? chosen.agentProvider : isProvider(source) ? source : null;
  const [dest] = useAgentDest(provider ?? "claude");
  const viaAgent = !!onAgent && !!provider && (dest === "agent" || chosen?.agentOnly);
  const openAgent = async (cwd: string, resume?: string) => {
    if (!chosen || !provider || !onAgent) return;
    try {
      const r = await startRun({ cwd, resume, provider, account: chosen.account ?? undefined });
      setLast(chosen.command);
      onAgent(r.id);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  // `forProject`: a repo found by search opens for its own project
  const open = async (cwd: string | null, card: string | null = null, forProject = project) => {
    const owner = { cwd, card, project: card ? null : forProject };
    if (viaAgent && cwd) return openAgent(cwd);
    if (chosen?.agentOnly) return setError("Choose a folder for the agent.");
    try {
      await openTerminal(chosen ? { ...owner, command: chosen.command, title: chosenTitle } : owner, into);
      setLast(chosen ? chosen.command : SHELL);
      setLastProject(forProject ?? "");
      if (cwd) setLastFolders({ ...lastFolders, [forProject ?? ""]: cwd });
      onOpened(card, owner.project);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  const other = async () => {
    const start = (project ? projectFolders(board, project)[0] : null) ?? here?.cwd;
    const picked = await pickTermFolder(start).catch((e: Error) => ({ error: e.message }));
    if (typeof picked === "string") return open(picked.replace(/\/+$/, ""));
    if ("error" in picked) setError(picked.error);
  };

  const projectRepos = project ? projectFolders(board, project) : [];
  const folders = projectRepos.filter((f) => !worktrees.has(f));
  const projectWorktrees = projectRepos.filter((f) => worktrees.has(f));
  const found = query.trim() ? searchRepos([...repos.keys()].filter((f) => !missing.has(f)), query, worktrees) : [];
  // past sessions of the chosen agent in these folders, not running now: picked up with --resume
  const running = new Set(useTermSessions().map((x) => x.id));
  const where = new Set([...folders, ...(project === null && here?.cwd ? [here.cwd] : [])].map((f) => f.replace(/\/+$/, "")));
  const resumable = source === "claude" || source === "codex" || source === "agy"
    ? (scan?.groups ?? []).flatMap((g) => g.sessions)
      .filter((x) => x.source === source && !x.ignored && !running.has(x.claudeId))
      .filter((x) => chosen?.account === undefined || (x.account ?? null) === chosen.account)
      .filter((x) => x.repoPath && where.has(x.repoPath.replace(/\/+$/, "")))
      .sort((a, b) => b.lastActive.localeCompare(a.lastActive))
      .slice(0, 5)
    : [];
  const resume = async (x: (typeof resumable)[number]) => {
    const card = board?.sessions.find((s) => s.id === x.claudeId || s.claude_id === x.claudeId)?.id ?? null;
    if (viaAgent && x.repoPath) return openAgent(x.repoPath, x.claudeId);
    try {
      await openTerminal({ cwd: x.repoPath, card, project: card ? null : project, command: agentCmd(x), title: `${chosenTitle} · ${x.title}` }, into);
      setLast(chosen!.command);
      onOpened(card, card ? null : project);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  // here is offered when it belongs to the chosen project (or no project is chosen)
  const showHere = !!here && (project === null || project === hereProject);
  const choice = "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12.5px] text-ink-soft outline-none hover:bg-active-row hover:text-ink focus-visible:bg-active-row focus-visible:text-ink data-[active]:bg-copper/10 data-[active]:text-ink data-[active]:ring-1 data-[active]:ring-inset data-[active]:ring-copper/40";
  // the main checkout a worktree belongs to, when it is nested in one (`.scratch/wt-*`, `.claude/worktrees/*`)
  const mainOf = (f: string) =>
    [...repos.keys()].filter((r) => !worktrees.has(r) && f.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0];
  const folder = (f: string, onClick = () => void open(f), label = repoNames.get(f) ?? short(f)) => {
    const wt = worktrees.has(f);
    const main = wt ? mainOf(f) : undefined;
    return (
      <button key={f} type="button" data-choice data-folder={f} className={choice} title={f} onClick={onClick}>
        <span className={wt ? "text-copper" : "text-ink-muted"}>{wt ? <BranchIcon /> : <TerminalIcon />}</span>
        <span className="truncate">{wt ? f.split("/").at(-1) : label}</span>
        {wt && (
          <span className="shrink-0 rounded border border-copper/40 px-1 text-[10.5px] text-copper">
            {main ? `worktree of ${main.split("/").at(-1)}` : "worktree"}
          </span>
        )}
        <span className="ml-auto max-w-[45%] truncate text-[11px] text-ink-faint">{f}</span>
      </button>
    );
  };
  const projectChip = (id: string | null, label: string, icon: React.ReactNode) => (
    <button
      key={id ?? "none"}
      type="button"
      aria-pressed={project === id}
      onClick={() => setProject(id)}
      className={`flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[12px] ${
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
      className={`flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[12px] ${
        run === key ? "border-copper/60 bg-copper/10 text-ink" : "border-line text-ink-muted hover:text-ink"
      }`}
    >
      {icon}
      {label}
      {tag}
    </button>
  );

  return (
    <Modal label="New terminal" width={480} onClose={onClose}>
      <div className="flex flex-col gap-4 p-1">
        <h2 className="text-[15px] font-semibold">New terminal</h2>
        <div className="flex flex-col gap-1.5">
          <div className={SECTION_LABEL}>RUN</div>
          <div className="flex flex-wrap gap-1.5">
            {chip(SHELL, "Shell", <span className="text-ink-muted"><TerminalIcon size={14} /></span>)}
            {availableAgents?.map((a) =>
              chip(
                a.command,
                a.label,
                <AgentIcon a={{ harness: a.agentProvider ?? a.command, icon: null }} account={a.account} />,
                <AccountTag dir={a.account} />,
              )
            )}
            {agents === null && <span className="px-1 py-1 text-[11px] text-ink-faint">looking for agents…</span>}
          </div>
        </div>
        <div className="flex flex-col gap-1.5">
          <div className={SECTION_LABEL}>PROJECT</div>
          <div className="flex flex-wrap gap-1.5">
            {projectChip(null, "None", null)}
            {(board?.projects ?? []).map((p) =>
              projectChip(p.id, p.name, p.icon ? <EntityIcon icon={p.icon} size={14} /> : null)
            )}
          </div>
        </div>
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-2">
            <div className={SECTION_LABEL}>IN</div>
            <input
              ref={search}
              value={query}
              onChange={(e) => (setQuery(e.target.value), setCursor(null))}
              placeholder="type to search every repo…"
              aria-label="Search repos"
              className="min-w-0 flex-1 rounded-md border border-line bg-transparent px-2 py-1 text-[12px] text-ink outline-none placeholder:text-ink-faint focus:border-copper/50"
              onKeyDown={(e) => {
                const all = choices();
                if (e.key === "Enter") {
                  e.preventDefault();
                  (cursor !== null ? all[cursor] : query.trim() ? all[0] : preselected())?.click();
                } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && all.length) {
                  e.preventDefault();
                  const step = e.key === "ArrowDown" ? 1 : -1;
                  setCursor(cursor === null ? (step > 0 ? 0 : all.length - 1) : (cursor + step + all.length) % all.length);
                }
              }}
            />
          </div>
          <div
            ref={list}
            className="flex max-h-[50vh] flex-col overflow-y-auto"
            // ↑↓ between the choices; Enter clicks the focused one
            onKeyDown={(e) => {
              if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
              e.preventDefault();
              const all = [...list.current!.querySelectorAll<HTMLButtonElement>("[data-choice]")];
              const i = all.indexOf(document.activeElement as HTMLButtonElement);
              all[(i + (e.key === "ArrowDown" ? 1 : -1) + all.length) % all.length]?.focus({ preventScroll: true });
            }}
          >
            {query.trim()
              ? (
                <>
                  {found.map((f) =>
                    folder(f, () => void open(f, null, repos.get(f) ?? null))
                  )}
                  {found.length === 0 && <div className="px-2 py-1.5 text-[12px] text-ink-faint">No repo matches.</div>}
                </>
              )
              : (
                <>
                  {showHere &&
                    folder(here!.cwd ?? "~", () => void open(here!.cwd, here!.card), `Here · ${here!.cwd ? short(here!.cwd) : "~"}`)}
                  {folders.filter((f) => !(showHere && f === here!.cwd)).map((f) => folder(f))}
                  {lastFolder && !(showHere && lastFolder === here!.cwd) && !projectRepos.includes(lastFolder) &&
                    folder(lastFolder, undefined, `Last · ${short(lastFolder)}`)}
                  {projectWorktrees.length > 0 && (
                    <button
                      type="button"
                      data-choice
                      aria-expanded={showWorktrees}
                      className={choice}
                      onClick={() => setShowWorktrees((v) => !v)}
                    >
                      <span className="w-3.5 text-center text-ink-muted">{showWorktrees ? "▾" : "›"}</span>
                      <span className="text-ink-muted">Worktrees · {projectWorktrees.length}</span>
                    </button>
                  )}
                  {showWorktrees && projectWorktrees.filter((f) => !(showHere && f === here!.cwd)).map((f) =>
                    folder(f)
                  )}
                </>
              )}
            {(showHere || projectRepos.length > 0 || found.length > 0) && <div className="my-1 h-px bg-line" />}
            <button type="button" data-choice className={choice} onClick={() => void other()}>
              <span className="w-3.5 text-center text-ink-muted">…</span>
              <span>Other folder…</span>
              <span className="ml-auto text-[11px] text-ink-faint">file manager dialog</span>
            </button>
          </div>
        </div>
        {resumable.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <div className={SECTION_LABEL}>RESUME</div>
            <div className="flex flex-col">
              {resumable.map((x) => (
                <button key={x.claudeId} type="button" className={choice} title={x.repoPath ?? undefined} onClick={() => void resume(x)}>
                  <span className="w-3.5 text-center text-ink-muted">↻</span>
                  <span className="min-w-0 flex-1 truncate">{x.title}</span>
                  {x.branch && <span className="max-w-[30%] truncate text-[11px] text-ink-faint">{x.branch}</span>}
                  <span className="shrink-0 text-[11px] text-ink-faint">{timeAgo(x.lastActive)}</span>
                </button>
              ))}
            </div>
          </div>
        )}
        {error && <p className="text-[11.5px] text-blocked">{error}</p>}
      </div>
    </Modal>
  );
}
