import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import {
  type BoardData,
  type ClaudeSession,
  probeResume,
  type ResumeInfo,
  type ResumeMode,
  resumeSession,
} from "../api";
import { matchQuery, parseQuery } from "../query";
import { clientColor, MenuRow, Popover, PresenceDot, SECTION_LABEL, STRING_CODEC, useLocalStorage, Select, timeAgo } from "../ui/ui";
import { claudeEnv } from "../term/shell-quote";
import { openTerminal, revealTerminal, runningAgents, TermError, useTermDock } from "../term/term-api";
import { AgentIcon, Elapsed, type Live, useAgents } from "./agents";
import { AccountDot, AccountTag } from "./claude-accounts";
import { cachedScan, loadScan, starSession, subscribeScans } from "./scan";
import { agentLabel, notLaunched, RESUME_DONE, RESUME_MODES, useResumeMode } from "./resume-modes";

const shq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`; // POSIX single-quote
// a background session can't be resumed while it runs: attach to it instead
export const agentCmd = (s: ClaudeSession) =>
  s.source === "codex"
    ? `codex resume ${s.claudeId}`
    : s.source === "agy"
    ? `agy --resume ${s.claudeId}`
    : s.live?.kind === "bg" && s.live.job
    ? `${claudeEnv(s.account)}claude attach ${s.live.job}`
    : `${claudeEnv(s.account)}claude --resume ${s.claudeId}`;
export const resumeCmd = (s: ClaudeSession) => s.repoPath ? `cd ${shq(s.repoPath)} && ${agentCmd(s)}` : agentCmd(s);
const COPIED_MS = 60_000; // how long a copied row stays highlighted
const RUNNING_POLL_MS = 10_000;

function SourceIcon(
  { source, account, onClick }: { source: string; account?: string; onClick: () => void },
) {
  return (
    <button
      type="button"
      title={`${source === "agy" ? "gemini" : source} — click to filter`}
      onClick={onClick}
      className="flex w-4 shrink-0 items-center justify-center text-ink-soft hover:brightness-125"
    >
      <AccountDot dir={account}>
        <AgentIcon a={{ harness: source, icon: null }} />
      </AccountDot>
    </button>
  );
}

function SessionRow(
  {
    s,
    repoName,
    repoColor,
    showRepo,
    card,
    term,
    copied,
    onCopied,
    onResumed,
    modePick,
    onOpenSession,
    onFilterRepo,
    onFilterStatus,
    onFilterSource,
  }: {
    s: ClaudeSession;
    repoName: string;
    repoColor: string;
    showRepo: boolean;
    card: { id: string } | undefined;
    // the Trame shell this session runs in right now
    term: string | undefined;
    copied: boolean;
    onCopied: () => void;
    onResumed?: (term: string) => void;
    modePick: ModePick; // one for the whole list, so a pick on any row drives every row
    onOpenSession: (id: string) => void;
    onFilterRepo: () => void;
    onFilterStatus: () => void;
    onFilterSource: () => void;
  },
) {
  return (
    <div className={copied ? "rounded-md bg-copper/10 py-1 pr-1 ring-1 ring-copper/40" : undefined}>
      <div className="flex items-center gap-2 pl-2 text-[12px]">
        <button
          type="button"
          title={s.starred ? "Unstar" : "Star: keep it at the top, however long ago it ran"}
          aria-label={s.starred ? "Unstar session" : "Star session"}
          aria-pressed={!!s.starred}
          onClick={() => starSession(s, !s.starred)}
          className={`w-3.5 shrink-0 text-[13px] leading-none ${
            s.starred ? "text-copper" : "text-ink-muted/50 hover:text-copper"
          }`}
        >
          {s.starred ? "★" : "☆"}
        </button>
        <SourceIcon source={s.source} account={s.account} onClick={onFilterSource} />
        <button
          type="button"
          onClick={onFilterStatus}
          title={s.suggestedStatus === "active"
            ? "Touched in the last 48 h — click to filter"
            : "Idle for more than 48 h — click to filter"}
          className={`w-[50px] shrink-0 rounded px-1.5 py-px text-center text-[9.5px] hover:brightness-125 ${
            s.suggestedStatus === "active"
              ? "border border-chip-active-border bg-chip-active-bg text-active"
              : "border border-chipline text-ink-muted"
          }`}
        >
          {s.suggestedStatus === "active" ? "current" : "past"}
        </button>
        {showRepo && (
          <button
            type="button"
            title={`Filter on ${repoName}`}
            onClick={onFilterRepo}
            className="flex w-32 shrink-0 items-center gap-1.5 hover:brightness-125"
          >
            <span
              className="h-[7px] w-[7px] shrink-0 rounded-full"
              style={{ background: repoColor }}
            />
            <span className="truncate text-[10.5px]" style={{ color: repoColor }}>
              {repoName}
            </span>
          </button>
        )}
        {term && (
          <button
            type="button"
            title="Running in a Trame terminal — click to show it"
            onClick={() => void revealTerminal(term)}
            className="shrink-0 rounded border border-copper/50 bg-copper/10 px-1.5 py-px text-[9.5px] text-copper hover:brightness-125"
          >
            ▣ in Trame
          </button>
        )}
        <span
          className={`min-w-0 flex-1 text-ink-soft ${copied ? "break-words" : "truncate"}`}
          title={s.title}
        >
          {s.title}
        </span>
        <AccountTag dir={s.account} />
        {s.branch && (
          <span className="shrink-0 text-[10.5px] text-ink-muted">
            ⎇ {s.branch}
          </span>
        )}
        <span className="w-14 shrink-0 text-right text-[10.5px] text-ink-muted/80">
          {timeAgo(s.lastActive)}
        </span>
        {card && (
          <button
            type="button"
            title="Open the tracked card"
            onClick={() => onOpenSession(card.id)}
            className="shrink-0 whitespace-nowrap text-[10.5px] text-ink-muted hover:text-copper"
          >
            tracked ↗
          </button>
        )}
        <ResumeButton session={s} card={card?.id} onCopied={onCopied} onResumed={onResumed} modePick={modePick} />
      </div>
      {copied && (
        <div className="select-all break-all pl-8 pt-0.5 font-mono text-[10.5px] text-copper">
          {resumeCmd(s)}
        </div>
      )}
    </div>
  );
}

// agents reporting presence right now — what the sidebar's "N live" pill counts
function LiveAgents(
  { live, onOpenSession }: { live: Live[]; onOpenSession: (id: string) => void },
) {
  return (
    <div className="mb-4 flex flex-col gap-1 rounded-lg border border-line bg-well p-2.5">
      <div className="px-1 pb-0.5 text-[12.5px] font-medium text-ink-soft">Live · {live.length}</div>
      {live.map(({ a, state }) => (
        <button
          type="button"
          key={a.session_id}
          title="Open the tracked card"
          onClick={() => onOpenSession(a.session_id)}
          className={`flex items-center gap-2 rounded-md py-1 pl-2 pr-1 text-left text-[12px] hover:bg-active-row ${
            state === "waiting" ? "bg-wait/[0.1]" : ""
          }`}
        >
          <AgentIcon a={a} />
          <PresenceDot state={state} />
          <span className="min-w-0 flex-1 truncate text-ink-soft">{a.session_title}</span>
          <span
            className={`min-w-0 max-w-[40%] truncate text-[10.5px] ${
              state === "waiting" ? "italic text-ink-soft" : "text-ink-muted"
            }`}
          >
            {state === "waiting" ? `needs you: ${a.question ?? "waiting for input"}` : a.step ?? ""}
          </span>
          <span className="w-14 shrink-0 text-right font-mono text-[10.5px] tabular-nums text-ink-muted">
            <Elapsed since={a.since} state={state} />
          </span>
        </button>
      ))}
    </div>
  );
}

type FilterRow = { key: string; count: number; active: boolean; onClick: () => void };

// the AI Sessions sidebar column: who works, who waits for you, then repos and AIs to filter the list
function LiveColumn(
  { live, onOpenSession, repos, sources }: {
    live: Live[];
    onOpenSession: (id: string) => void;
    repos: FilterRow[];
    sources: FilterRow[];
  },
) {
  const filters = (label: string, rows: FilterRow[]) =>
    rows.length > 0 && (
      <section className="flex flex-col gap-0.5">
        <div className={`px-2 pb-1 pt-3 ${SECTION_LABEL}`}>{label}</div>
        {rows.map((r) => (
          <button
            type="button"
            key={r.key}
            onClick={r.onClick}
            title={r.active ? "clear this filter" : "show only these sessions"}
            className={`flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12.5px] ${
              r.active ? "bg-active-row font-medium text-ink" : "text-ink-muted hover:text-ink-soft"
            }`}
          >
            <span className="min-w-0 flex-1 truncate">{r.key}</span>
            <span className="text-[10.5px] tabular-nums text-ink-faint">{r.count}</span>
          </button>
        ))}
      </section>
    );
  const waiting = live.filter((l) => l.state === "waiting");
  const working = live.filter((l) => l.state === "working");
  const section = (label: string, list: Live[]) =>
    list.length > 0 && (
      <section className="flex flex-col gap-0.5">
        <div className={`px-2 pb-1 pt-3 ${SECTION_LABEL}`}>{label} · {list.length}</div>
        {list.map(({ a, state }) => (
          <button
            type="button"
            key={a.session_id}
            title={a.question ?? a.step ?? "Open the tracked card"}
            onClick={() => onOpenSession(a.session_id)}
            className={`flex flex-col rounded-md px-2 py-1.5 text-left hover:bg-active-row ${state === "waiting" ? "bg-wait/[0.08]" : ""}`}
          >
            <span className="flex w-full items-center gap-2 text-[12.5px] text-ink">
              <AgentIcon a={a} />
              <span className="min-w-0 flex-1 truncate">{a.session_title}</span>
              <span className="shrink-0 font-mono text-[10px] tabular-nums text-ink-faint">
                <Elapsed since={a.since} state={state} />
              </span>
            </span>
            <span className={`truncate pl-[22px] text-[11px] ${state === "waiting" ? "italic text-wait" : "text-ink-muted"}`}>
              {state === "waiting" ? a.question ?? "waiting for input" : a.step ?? a.model ?? a.harness}
            </span>
          </button>
        ))}
      </section>
    );
  return (
    <div className="flex flex-col">
      {section("NEEDS YOU", waiting)}
      {section("WORKING", working)}
      {live.length === 0 && <p className="px-2 pt-3 text-[11.5px] text-ink-muted">No agent is live right now.</p>}
      {filters("REPOS", repos)}
      {filters("AIS", sources)}
    </div>
  );
}

// the card drawer's split button, for a transcript: same modes, shared last pick
export type ModePick = readonly [ResumeMode, (m: ResumeMode) => void];

export function ResumeButton(
  { session, card, onCopied, onResumed, modePick: [storedMode, setMode] }: {
    session: ClaudeSession;
    card?: string;
    onCopied: () => void;
    onResumed?: (term: string) => void; // opened in a Trame terminal: show it
    modePick: ModePick;
  },
) {
  const [msg, setMsg] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const [info, setInfo] = useState<ResumeInfo | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  if (!session.repoPath) return null;
  const local = { repoPath: session.repoPath, agent: session.source };
  const cmd = resumeCmd(session);
  // Claude Desktop and Gemini CLI sessions open in a terminal
  const unavailable = (m: ResumeMode) =>
    m !== "desktop"
      ? null
      : local.agent === "claude"
      ? "Claude Desktop can't resume a CLI session"
      : local.agent === "agy"
      ? "Gemini CLI sessions open in a terminal"
      : info?.desktop?.codex === false
      ? "Codex desktop app not installed"
      : null;
  const mode = unavailable(storedMode) ? "embedded" : storedMode;
  const active = RESUME_MODES.find((m) => m.mode === mode) ?? RESUME_MODES[0];
  const flash = (text: string, ms = 2500) => {
    setMsg(text);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setMsg(null), ms);
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(cmd);
      onCopied();
      flash("copied");
    } catch {
      flash("clipboard blocked");
    }
  };
  const resume = async (m: ResumeMode) => {
    setMenu(false);
    setMode(m);
    try {
      if (m === "embedded") {
        const title = `${agentLabel(local.agent)} · ${session.title}`;
        const info = await openTerminal({ cwd: local.repoPath, command: agentCmd(session), title, card });
        flash(RESUME_DONE.embedded);
        onResumed?.(info.id);
        return;
      }
      const r = await resumeSession(session.claudeId, m, local);
      flash(r.launched ? RESUME_DONE[m] : await notLaunched(r));
    } catch (e) {
      // a deleted worktree: its transcript can't be resumed anywhere else
      const gone = e instanceof TermError && e.info.code === "missing_cwd";
      flash(gone ? "folder gone" : e instanceof Error && e.message ? e.message : "failed", 6000);
    }
  };
  const openMenu = () => {
    setMenu((v) => !v);
    if (!info) probeResume(session.claudeId, local).then(setInfo).catch(() => {});
  };

  const btn = "shrink-0 whitespace-nowrap border border-chipline py-1 text-[11px] text-ink-muted hover:border-copper/60 hover:text-copper";
  return (
    <div className="relative flex shrink-0">
      <button
        type="button"
        title={`Resume — ${active.label}: ${active.hint}`}
        onClick={() => resume(mode)}
        className={`${btn} rounded-l-md px-2`}
      >
        {msg ?? "⏵ Resume"}
      </button>
      <button
        type="button"
        title="choose how to open it"
        aria-label="Resume options"
        onClick={openMenu}
        className={`${btn} -ml-px px-1 text-[9px]`}
      >
        ▾
      </button>
      <button
        type="button"
        title={`Copy to clipboard: ${cmd}`}
        aria-label="Copy resume command"
        onClick={copy}
        className={`${btn} -ml-px rounded-r-md px-1.5`}
      >
        ⧉
      </button>
      {menu && (
        <Popover portal onClose={() => setMenu(false)} className="min-w-[240px]">
          <div className="px-2 pb-0.5 pt-1.5 text-[10px] font-medium uppercase tracking-wide text-ink-muted/70">
            Open as
          </div>
          {RESUME_MODES.map((m) => {
            const why = unavailable(m.mode);
            return (
              <MenuRow
                key={m.mode}
                className={`items-start ${why ? "opacity-50" : ""}`}
                disabled={!!why}
                onClick={() => resume(m.mode)}
              >
                <span className="flex-1">
                  <span className="block text-xs text-ink-soft">{m.label}</span>
                  <span className="block text-[10px] text-ink-muted/70">{why ?? m.hint}</span>
                </span>
                {m.mode === mode && <span className="pt-0.5 text-[10px] text-copper">✓</span>}
              </MenuRow>
            );
          })}
        </Popover>
      )}
    </div>
  );
}

// Browse Claude Code + Codex transcripts found on this machine — current (touched
// recently) and past — with the card drawer's resume options (or a copy of the command), independent of
// whether the session has ever been tracked as a Trame board card. Mainly useful
// right after a reboot, when every terminal (and the memory of what was open) is gone.
// last scan per day range, kept across visits to the view
// starred sessions before the others, the order within each kept
const starFirst = (a: ClaudeSession, b: ClaudeSession) => Number(!!b.starred) - Number(!!a.starred);

export function AgentSessions(
  { board, onOpenSession, onResumed, slot, embedded = false }: {
    board: BoardData;
    onOpenSession: (id: string) => void;
    onResumed?: (term: string) => void; // a session resumed in a Trame terminal: show it
    // the sidebar column: the live agents go there instead of atop the list
    slot?: HTMLElement | null;
    embedded?: boolean; // inside the Agents view, whose sidebar already shows who is live
  },
) {
  const { live } = useAgents();
  const [days, setDays] = useState(7);
  const scan = useSyncExternalStore(subscribeScans, () => cachedScan(days));
  const [statusFilter, setStatusFilter] = useState<"active" | "paused" | "starred" | "parked" | "all">(
    "all",
  );
  const [sourceFilter, setSourceFilter] = useState("all");
  const [sortBy, setSortBy] = useState<"date" | "repo">("date");
  // persisted so a `-term` hide sticks across visits
  const [q, setQ] = useLocalStorage("trame:agentsQuery", "", STRING_CODEC);
  const modePick = useResumeMode();
  // transcript → the Trame shell running it; refreshed as shells open/close and while the view stays open
  const [inTrame, setInTrame] = useState<Record<string, string>>({});
  const shellIds = Object.keys(useTermDock().terms).sort().join();
  useEffect(() => {
    const poll = () => runningAgents().then(setInTrame, () => {});
    poll();
    const id = setInterval(poll, RUNNING_POLL_MS);
    return () => clearInterval(id);
  }, [shellIds]);
  const [allMsg, setAllMsg] = useState<string | null>(null);
  const allTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(allTimer.current), []);
  // claudeId → copy time; a row stays highlighted (and unfolded) for COPIED_MS
  const [copiedAt, setCopiedAt] = useState<Record<string, number>>({});
  const markCopied = (id: string) => {
    const at = Date.now();
    setCopiedAt((c) => ({ ...c, [id]: at }));
    setTimeout(() =>
      setCopiedAt((c) => {
        if (c[id] !== at) return c; // re-copied since — its own timer clears it
        const { [id]: _, ...rest } = c;
        return rest;
      }), COPIED_MS);
  };

  // a revisit shows the last scan while it reruns; only Rescan (or a range never scanned) clears it
  const load = (clear: boolean) => void loadScan(days, clear);
  useEffect(() => void loadScan(days), [days]);

  // every agent found by the scan — the picker adapts as new sources appear
  const sources: string[] = [
    ...new Set(
      (scan?.groups ?? []).flatMap((g) => g.sessions.map((s) => s.source)),
    ),
  ].sort();
  const dropStaleFilter = useEffectEvent(() => {
    if (sourceFilter !== "all" && !sources.includes(sourceFilter)) setSourceFilter("all");
  });
  useEffect(() => {
    if (scan) dropStaleFilter();
  }, [scan]);

  // board query syntax: bare words hit repo/title/branch, `-word` hides, repo:/title:/branch: scope
  const { terms } = parseQuery(q);
  const isVisible = (s: ClaudeSession, repoName: string) =>
    (statusFilter === "all" ||
      (statusFilter === "starred"
        ? !!s.starred
        : statusFilter === "parked"
        ? isParked(s)
        : s.suggestedStatus === statusFilter)) &&
    (sourceFilter === "all" || s.source === sourceFilter) &&
    matchQuery(terms, (key) => {
      const repo = repoName.toLowerCase(), title = s.title.toLowerCase(), branch = (s.branch ?? "").toLowerCase();
      return key === "repo" ? [repo] : key === "title" ? [title] : key === "branch" ? [branch] : [repo, title, branch];
    });

  // an imported (or /trame:track-created) card carries this transcript's uuid as
  // its own id, or in the claude_id column — either way, jump straight to it
  const cardFor = (s: ClaudeSession) =>
    board.sessions.find((row) =>
      row.id === s.claudeId || row.claude_id === s.claudeId
    );

  // its card carries the `parked` tag (set by /park) and is not done
  const isParked = (s: ClaudeSession) => {
    const card = cardFor(s);
    return !!card && card.status !== "done" && card.tags.includes("parked");
  };

  // tracked project's color when the repo name matches one, hash fallback otherwise
  const repoColor = (repoName: string) =>
    clientColor(
      repoName,
      board.projects.find((p) => p.name === repoName)?.color,
    );

  // click a project name / status badge / AI icon → filter on it (click again to clear)
  // toggles a `repo:` term, keeping the rest (e.g. `-term` hides) intact
  const toggleRepoFilter = (name: string) =>
    setQ((cur) => {
      const term = `repo:"${name}"`;
      return cur.includes(term) ? cur.replace(term, "").replace(/\s+/g, " ").trim() : `${cur} ${term}`.trim();
    });
  const toggleStatusFilter = (status: "active" | "paused") =>
    setStatusFilter((cur) => (cur === status ? "all" : status));
  const toggleSourceFilter = (source: string) =>
    setSourceFilter((cur) => (cur === source ? "all" : source));

  // everything currently visible and resumable — what "Copy all" copies
  const visibleAll = (scan?.groups ?? []).flatMap((g) =>
    g.sessions.filter((s) => isVisible(s, g.repoName) && s.repoPath)
  );
  const copyAll = async () => {
    if (!visibleAll.length) return;
    let msg: string;
    try {
      await navigator.clipboard.writeText(
        visibleAll.map(resumeCmd).join("\n"),
      );
      msg = `${visibleAll.length} copied`;
    } catch {
      msg = "clipboard blocked";
    }
    setAllMsg(msg);
    clearTimeout(allTimer.current);
    allTimer.current = setTimeout(() => setAllMsg(null), 2500);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1.5 border-b border-line px-6 py-2.5">
        {[7, 14, 30].map((d) => (
          <button
            key={d}
            type="button"
            className={`rounded-md border px-2 py-1 text-[11.5px] ${
              days === d
                ? "border-copper text-copper"
                : "border-chipline text-ink-muted hover:text-ink-soft"
            }`}
            onClick={() => setDays(d)}
          >
            {d}d
          </button>
        ))}
        <div className="ml-1 flex rounded-[7px] bg-panel p-[3px]">
          {(["all", "starred", "active", "paused", "parked"] as const).map((f) => (
            <button
              type="button"
              key={f}
              onClick={() => setStatusFilter(f)}
              title={f === "starred"
                ? "Starred sessions, whenever they ran"
                : f === "active"
                ? "Sessions touched in the last 48 h"
                : f === "paused"
                ? "Sessions idle for more than 48 h"
                : f === "parked"
                ? "Sessions whose card is parked (tag:parked), to resume them"
                : undefined}
              className={`rounded-[5px] px-2.5 py-[3px] text-[11px] ${
                statusFilter === f
                  ? "bg-tab-active font-medium text-ink"
                  : "text-ink-muted hover:text-ink-soft"
              }`}
            >
              {f === "all" ? "all" : f === "starred" ? "★ starred" : f === "active" ? "current" : f === "paused" ? "past" : "parked"}
            </button>
          ))}
        </div>
        <div className="w-28 shrink-0">
          <Select
            value={sourceFilter}
            onChange={setSourceFilter}
            options={[
              { value: "all", label: "all AIs" },
              ...sources.map((s) => ({ value: s, label: s === "agy" ? "gemini" : s })),
            ]}
            className="rounded-md border border-chipline bg-transparent px-2 py-1 text-[11px] text-ink-muted outline-none hover:text-ink-soft focus:border-copper/50"
          />
        </div>
        <div className="flex rounded-[7px] bg-panel p-[3px]">
          {(["date", "repo"] as const).map((s) => (
            <button
              type="button"
              key={s}
              onClick={() => setSortBy(s)}
              title={s === "date" ? "Sort by last activity" : "Group by repo"}
              className={`rounded-[5px] px-2.5 py-[3px] text-[11px] capitalize ${
                sortBy === s
                  ? "bg-tab-active font-medium text-ink"
                  : "text-ink-muted hover:text-ink-soft"
              }`}
            >
              {s}
            </button>
          ))}
        </div>
        <input
          className="ml-1 min-w-0 flex-1 rounded-md border border-chipline bg-transparent px-2 py-1 text-[11.5px] text-ink outline-none placeholder:text-ink-faint focus:border-copper/50"
          placeholder={scan ? `filter ${scan.total} sessions… (-word hides)` : "scanning…"}
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <button
          type="button"
          title="Copy the resume command of every visible session, one per line"
          onClick={copyAll}
          disabled={!visibleAll.length}
          className="shrink-0 whitespace-nowrap rounded-md border border-chipline px-2 py-1 text-[11.5px] text-ink-muted hover:border-copper/60 hover:text-copper disabled:opacity-50"
        >
          {allMsg ?? `⧉ Copy all · ${visibleAll.length}`}
        </button>
        <button
          type="button"
          title="Rescan"
          onClick={() => load(true)}
          className="shrink-0 rounded-md border border-chipline px-2 py-1 text-[11.5px] text-ink-muted hover:text-ink-soft"
        >
          ↻
        </button>
      </div>
      <div className="flex-1 overflow-y-auto px-6 py-4">
        {slot
          ? createPortal(
            <LiveColumn
              live={live}
              onOpenSession={onOpenSession}
              repos={(scan?.groups ?? []).map((g) => ({
                key: g.repoName,
                count: g.sessions.length,
                active: q.includes(`repo:"${g.repoName}"`),
                onClick: () => toggleRepoFilter(g.repoName),
              }))}
              sources={sources.map((src) => ({
                key: src,
                count: (scan?.groups ?? []).reduce((n, g) => n + g.sessions.filter((s) => s.source === src).length, 0),
                active: sourceFilter === src,
                onClick: () => toggleSourceFilter(src),
              }))}
            />,
            slot,
          )
          : !embedded && live.length > 0 && <LiveAgents live={live} onOpenSession={onOpenSession} />}
        {!scan && <p className="text-[12.5px] text-ink-muted">Scanning…</p>}
        {scan && !scan.groups.length && (
          <p className="py-8 text-center text-[12.5px] text-ink-muted">
            No Claude Code, Codex or Gemini sessions in the last {days} days.
          </p>
        )}
        {scan && sortBy === "repo" && scan.groups.map((g) => {
          const visible = g.sessions.filter((s) => isVisible(s, g.repoName)).sort(starFirst);
          if (!visible.length) return null;
          return (
            <div
              key={g.repoPath}
              className="mb-3 flex flex-col gap-1 rounded-lg border border-line bg-well p-2.5"
            >
              <div className="flex items-baseline gap-2 px-1 pb-0.5">
                <button
                  type="button"
                  title={`Filter on ${g.repoName}`}
                  onClick={() => toggleRepoFilter(g.repoName)}
                  className="flex items-center gap-2 hover:brightness-125"
                >
                  <span
                    className="h-[8px] w-[8px] shrink-0 rounded-full"
                    style={{ background: repoColor(g.repoName) }}
                  />
                  <span className="text-[12.5px] font-medium text-ink-soft">
                    {g.repoName}
                  </span>
                </button>
                <span className="min-w-0 truncate text-[10.5px] text-ink-muted">
                  {g.repoPath}
                </span>
              </div>
              {visible.map((s) => (
                <SessionRow
                  key={s.claudeId}
                  s={s}
                  repoName={g.repoName}
                  repoColor={repoColor(g.repoName)}
                  showRepo={false}
                  card={cardFor(s)}
                  term={inTrame[s.claudeId]}
                  copied={s.claudeId in copiedAt}
                  onCopied={() => markCopied(s.claudeId)}
                  modePick={modePick}
                  onResumed={onResumed}
                  onOpenSession={onOpenSession}
                  onFilterRepo={() => toggleRepoFilter(g.repoName)}
                  onFilterStatus={() => toggleStatusFilter(s.suggestedStatus)}
                  onFilterSource={() => toggleSourceFilter(s.source)}
                />
              ))}
            </div>
          );
        })}
        {scan && sortBy === "date" && (() => {
          const flat = scan.groups
            .flatMap((g) =>
              g.sessions
                .filter((s) => isVisible(s, g.repoName))
                .map((s) => ({ s, repoName: g.repoName }))
            )
            .sort((a, b) => starFirst(a.s, b.s) || b.s.lastActive.localeCompare(a.s.lastActive));
          if (!flat.length) {
            // no groups at all already says so above
            return scan.groups.length > 0 && (
              <p className="py-8 text-center text-[12.5px] text-ink-muted">
                Nothing matches the current filter.
              </p>
            );
          }
          return (
            <div className="flex flex-col gap-1 rounded-lg border border-line bg-well p-2.5">
              {flat.map(({ s, repoName }) => (
                <SessionRow
                  key={s.claudeId}
                  s={s}
                  repoName={repoName}
                  repoColor={repoColor(repoName)}
                  showRepo
                  card={cardFor(s)}
                  term={inTrame[s.claudeId]}
                  copied={s.claudeId in copiedAt}
                  onCopied={() => markCopied(s.claudeId)}
                  modePick={modePick}
                  onResumed={onResumed}
                  onOpenSession={onOpenSession}
                  onFilterRepo={() => toggleRepoFilter(repoName)}
                  onFilterStatus={() => toggleStatusFilter(s.suggestedStatus)}
                  onFilterSource={() => toggleSourceFilter(s.source)}
                />
              ))}
            </div>
          );
        })()}
      </div>
    </div>
  );
}
