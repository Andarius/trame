// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/agents/AgentSessions.tsx (licenses/trame-MIT.txt).
import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import { Copy } from "lucide-react";
import { probeResume, resumeSession, runClaudeImport, type AgentKind, type BoardData, type ClaudeGroup, type ClaudeSession, type ResumeInfo, type ResumeMode } from "../api";
import { clientColor } from "../components/client-color";
import { Select } from "../modals/modal-ui";
import { Popover } from "../plugins/web-api-overlays";
import { matchQuery, parseQuery } from "../query";
import { agentMark } from "../term/agent-mark";
import { MenuRow, timeAgo } from "../term/controls";
import { useLocalStorage } from "../term/preferences";
import { agentCmd, resumeCmd } from "../term/resume";
import { openTerminal, revealTerminal, runningAgents, TermError, useTermDock } from "../term/term-api";
import { AccountDot, AccountTag } from "./claude-accounts";
import { agentLabel, notLaunched, RESUME_DONE, RESUME_MODES, useResumeMode } from "./resume-modes";
import { archiveSession, cachedScan, loadScan, starSession, subscribeScans } from "./scan";
import { ArchiveIcon } from "../ui/icons";

const COPIED_MS = 60_000; // how long a copied row stays highlighted
const RUNNING_POLL_MS = 10_000;
const STRING_CODEC = { parse: (r: string) => r, stringify: (v: string) => v };

// the agent's mark, else its initial so a new source stays identifiable
function SourceIcon(
  { source, account, onClick }: { source: string; account?: string; onClick: () => void },
) {
  const mark = agentMark(source);
  return (
    <button
      type="button"
      title={`${source} — click to filter`}
      onClick={onClick}
      className="flex w-4 shrink-0 items-center justify-center text-ink-soft"
    >
      {mark
        ? <AccountDot dir={account}><img src={mark} width={12} height={12} className="shrink-0" /></AccountDot>
        : <span className="text-[10px] font-medium text-ink-muted">{source[0]?.toUpperCase() ?? "?"}</span>}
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
    tracking,
    onTrack,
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
    tracking: boolean;
    onTrack?: () => void;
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
    <div id={`all-session-${s.claudeId}`} className={`group/row flex shrink-0 flex-col ${copied ? "rounded-md bg-copper/10 py-1 pr-1 ring-1 ring-copper/40" : ""}`}>
      <div className="flex flex-row items-center gap-2 pl-2 text-[12px]">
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
          className={`w-[50px] shrink-0 rounded px-1.5 py-px text-center text-[9.5px] ${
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
            className="flex w-32 shrink-0 flex-row items-center gap-1.5"
          >
            <span className="h-[7px] w-[7px] shrink-0 rounded-full" style={{ background: repoColor }} />
            <span className="truncate text-[10.5px]" style={{ color: repoColor }}>{repoName}</span>
          </button>
        )}
        {term && (
          <button
            type="button"
            title="Running in a Trame terminal — click to show it"
            // the covered dock shows a revealed shell only once the view switches to it
            onClick={() => onResumed ? onResumed(term) : void revealTerminal(term)}
            className="shrink-0 rounded border border-copper/50 bg-copper/10 px-1.5 py-px text-[9.5px] text-copper"
          >
            ▣ in Trame
          </button>
        )}
        <span className={`min-w-0 flex-1 text-ink-soft ${copied ? "" : "truncate"}`} title={s.title}>{s.title}</span>
        <AccountTag dir={s.account} />
        {s.branch && <span className="shrink-0 text-[10.5px] text-ink-muted">⎇ {s.branch}</span>}
        <span className="w-14 shrink-0 text-right text-[10.5px] text-ink-muted/80">{timeAgo(s.lastActive)}</span>
        {card ? (
          <button
            type="button"
            title="Open the tracked card"
            onClick={() => onOpenSession(card.id)}
            className="shrink-0 whitespace-nowrap text-[10.5px] text-ink-muted hover:text-copper"
          >
            tracked ↗
          </button>
        ) : !s.ignored && onTrack && (
          <button
            type="button"
            disabled={tracking}
            title="Create a Trame card linked to this transcript"
            onClick={onTrack}
            className="shrink-0 whitespace-nowrap rounded border border-copper/50 bg-copper/10 px-1.5 py-px text-[10.5px] font-medium text-copper hover:border-copper disabled:opacity-50"
          >
            {tracking ? "Tracking…" : "＋ Track"}
          </button>
        )}
        <button
          type="button"
          title={s.ignored ? "Unarchive session" : "Archive session"}
          aria-label={s.ignored ? "Unarchive session" : "Archive session"}
          onClick={() => void archiveSession(s, !s.ignored).catch(() => {})}
          className={`flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-muted hover:bg-active-row hover:text-ink ${
            s.ignored ? "text-copper" : "opacity-0 focus-visible:opacity-100 group-hover/row:opacity-100"
          }`}
        >
          {s.ignored ? <span className="text-[11px] leading-none">↩</span> : <ArchiveIcon size={12} />}
        </button>
        <ResumeButton session={s} card={card?.id} onCopied={onCopied} onResumed={onResumed} modePick={modePick} />
      </div>
      {copied && (
        <span className="select-all break-all pl-8 pt-0.5 font-mono text-[10.5px] text-copper">{resumeCmd(s)}</span>
      )}
    </div>
  );
}

// starred sessions before the others, the order within each kept
const starFirst = (a: ClaudeSession, b: ClaudeSession) => Number(!!b.starred) - Number(!!a.starred);

export type AgentSessionsFilter = {
  status: "active" | "paused" | "starred" | "parked" | "untracked" | "archived" | "all";
  days?: number;
  seq: number;
};

// Browse Claude Code + Codex transcripts found on this machine, current and past, with the card drawer's resume
// options (or a copy of the command), tracked as a card or not. Here it is always the Agents view's All sessions,
// whose sidebar already shows who is live: the web's separate AI Sessions column is gone since v0.37.0.
export function AgentSessions(
  { board, onOpenSession, onResumed, initialFilter, onTracked }: {
    board: BoardData;
    onOpenSession: (id: string) => void;
    onResumed?: (term: string) => void; // a session resumed in a Trame terminal: show it
    initialFilter?: AgentSessionsFilter | null;
    onTracked?: () => void;
  },
) {
  const [days, setDays] = useState(initialFilter?.days ?? 7);
  const scan = useSyncExternalStore(subscribeScans, () => cachedScan(days));
  const [statusFilter, setStatusFilter] = useState<"active" | "paused" | "starred" | "parked" | "untracked" | "archived" | "all">(initialFilter?.status ?? "all");
  const [trackingIds, setTrackingIds] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    if (!initialFilter) return;
    setStatusFilter(initialFilter.status);
    if (initialFilter.days) setDays(initialFilter.days);
  }, [initialFilter?.seq]);
  const [sourceFilter, setSourceFilter] = useState("all");
  const [sortBy, setSortBy] = useState<"date" | "repo">("date");
  // persisted so a `-term` hide sticks across visits
  const [q, setQ] = useLocalStorage("trame:termAgentsQuery", "", STRING_CODEC);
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
  const load = (clear: boolean) => void loadScan(days, clear).catch(() => {});
  useEffect(() => void loadScan(days).catch(() => {}), [days]);

  // every agent found by the scan — the picker adapts as new sources appear
  const sources: string[] = [...new Set((scan?.groups ?? []).flatMap((g) => g.sessions.map((s) => s.source)))].sort();
  const dropStaleFilter = useEffectEvent(() => {
    if (sourceFilter !== "all" && !sources.includes(sourceFilter)) setSourceFilter("all");
  });
  useEffect(() => {
    if (scan) dropStaleFilter();
  }, [scan]);

  // board query syntax: bare words hit repo/title/branch, `-word` hides, repo:/title:/branch: scope
  const { terms } = parseQuery(q);
  const isVisible = (s: ClaudeSession, repoName: string) =>
    (statusFilter === "archived"
      ? !!s.ignored
      : !s.ignored &&
        (statusFilter === "all" ||
          (statusFilter === "starred"
            ? !!s.starred
            : statusFilter === "parked"
            ? isParked(s)
            : statusFilter === "untracked"
            ? !cardFor(s)
            : s.suggestedStatus === statusFilter))) &&
    (sourceFilter === "all" || s.source === sourceFilter) &&
    matchQuery(terms, (key) => {
      const repo = repoName.toLowerCase(), title = s.title.toLowerCase(), branch = (s.branch ?? "").toLowerCase();
      return key === "repo" ? [repo] : key === "title" ? [title] : key === "branch" ? [branch] : [repo, title, branch];
    });

  // an imported (or /trame:track-created) card carries this transcript's uuid as
  // its own id, or in the claude_id column — either way, jump straight to it
  const cardFor = (s: ClaudeSession) => board.sessions.find((row) => row.id === s.claudeId || row.claude_id === s.claudeId);

  const untrackedCount = (scan?.groups ?? []).reduce(
    (sum, g) => sum + g.sessions.filter((s) => !s.ignored && !cardFor(s)).length,
    0,
  );

  const trackOne = async (s: ClaudeSession, group: ClaudeGroup) => {
    setTrackingIds((prev) => new Set(prev).add(s.claudeId));
    try {
      const matched = board.projects.find(
        (p) => p.name.toLowerCase() === (group.suggestedClient || group.repoName).toLowerCase(),
      );
      await runClaudeImport([{
        source: s.source,
        claudeId: s.claudeId,
        title: s.title,
        repoPath: s.repoPath ?? group.repoPath ?? null,
        branch: s.branch,
        client: matched?.name ?? group.suggestedClient ?? "",
        project: matched?.id ?? null,
        status: s.suggestedStatus,
        lastActive: s.lastActive,
      }]);
      onTracked?.();
    } catch {
      // keep row available to retry
    } finally {
      setTrackingIds((prev) => {
        const next = new Set(prev);
        next.delete(s.claudeId);
        return next;
      });
    }
  };

  // its card carries the `parked` tag (set by /park) and is not done
  const isParked = (s: ClaudeSession) => {
    const card = cardFor(s);
    return !!card && card.status !== "done" && card.tags.includes("parked");
  };

  // tracked project's color when the repo name matches one, hash fallback otherwise
  const repoColor = (repoName: string) => clientColor(repoName, board.projects.find((p) => p.name === repoName)?.color);

  // click a project name / status badge / AI icon → filter on it (click again to clear)
  // toggles a `repo:` term, keeping the rest (e.g. `-term` hides) intact
  const toggleRepoFilter = (name: string) =>
    setQ((cur) => {
      const term = `repo:"${name}"`;
      return cur.includes(term) ? cur.replace(term, "").replace(/\s+/g, " ").trim() : `${cur} ${term}`.trim();
    });
  const toggleStatusFilter = (status: "active" | "paused") => setStatusFilter((cur) => (cur === status ? "all" : status));
  const toggleSourceFilter = (source: string) => setSourceFilter((cur) => (cur === source ? "all" : source));

  // everything currently visible and resumable — what "Copy all" copies
  const visibleAll = (scan?.groups ?? []).flatMap((g) => g.sessions.filter((s) => isVisible(s, g.repoName) && s.repoPath));
  const copyAll = async () => {
    if (!visibleAll.length) return;
    let msg: string;
    try {
      await navigator.clipboard.writeText(visibleAll.map(resumeCmd).join("\n"));
      msg = `${visibleAll.length} copied`;
    } catch {
      msg = "clipboard blocked";
    }
    setAllMsg(msg);
    clearTimeout(allTimer.current);
    allTimer.current = setTimeout(() => setAllMsg(null), 2500);
  };
  const row = (s: ClaudeSession, group: ClaudeGroup, showRepo: boolean) => (
    <SessionRow
      key={s.claudeId}
      s={s}
      repoName={group.repoName}
      repoColor={repoColor(group.repoName)}
      showRepo={showRepo}
      card={cardFor(s)}
      term={inTrame[s.claudeId]}
      copied={s.claudeId in copiedAt}
      tracking={trackingIds.has(s.claudeId)}
      onTrack={() => void trackOne(s, group)}
      onCopied={() => markCopied(s.claudeId)}
      modePick={modePick}
      onResumed={onResumed}
      onOpenSession={onOpenSession}
      onFilterRepo={() => toggleRepoFilter(group.repoName)}
      onFilterStatus={() => toggleStatusFilter(s.suggestedStatus)}
      onFilterSource={() => toggleSourceFilter(s.source)}
    />
  );
  const flat = (scan?.groups ?? [])
    .flatMap((g) => g.sessions.filter((s) => isVisible(s, g.repoName)).map((s) => ({ s, group: g })))
    .sort((a, b) => starFirst(a.s, b.s) || b.s.lastActive.localeCompare(a.s.lastActive));

  return (
    <div id="agent-transcripts" className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-row items-center gap-1.5 border-b border-line px-6 py-2.5">
        {[7, 14, 30].map((d) => (
          <button
            key={d}
            type="button"
            className={`rounded-md border px-2 py-1 text-[11.5px] ${
              days === d ? "border-copper text-copper" : "border-chipline text-ink-muted hover:text-ink-soft"
            }`}
            onClick={() => setDays(d)}
          >
            {d}d
          </button>
        ))}
        <div className="ml-1 flex flex-row rounded-[7px] bg-panel p-[3px]">
          {(["all", "starred", "active", "paused", "parked", "untracked", "archived"] as const).map((f) => (
            <button
              type="button"
              key={f}
              id={`all-sessions-${f}`}
              onClick={() => setStatusFilter(f)}
              title={f === "starred"
                ? "Starred sessions, whenever they ran"
                : f === "active"
                ? "Sessions touched in the last 48 h"
                : f === "paused"
                ? "Sessions idle for more than 48 h"
                : f === "parked"
                ? "Sessions whose card is parked (tag:parked), to resume them"
                : f === "untracked"
                ? "Transcripts not linked to any Trame card"
                : f === "archived"
                ? "Archived sessions, hidden from Recent"
                : undefined}
              className={`rounded-[5px] px-2.5 py-[3px] text-[11px] ${
                statusFilter === f
                  ? f === "untracked"
                    ? "bg-tab-active font-medium text-copper"
                    : "bg-tab-active font-medium text-ink"
                  : "text-ink-muted hover:text-ink-soft"
              }`}
            >
              {f === "all"
                ? "all"
                : f === "starred"
                ? "★ starred"
                : f === "active"
                ? "current"
                : f === "paused"
                ? "past"
                : f === "untracked" && untrackedCount > 0
                ? `untracked (${untrackedCount})`
                : f}
            </button>
          ))}
        </div>
        <div className="w-28 shrink-0">
          <Select
            value={sourceFilter}
            onChange={setSourceFilter}
            options={[{ value: "all", label: "all AIs" }, ...sources.map((s) => ({ value: s, label: s }))]}
            className="w-full rounded-md border border-chipline bg-transparent px-2 py-1 text-[11px] text-ink-muted hover:text-ink-soft focus:border-copper/50"
          />
        </div>
        <div className="flex flex-row rounded-[7px] bg-panel p-[3px]">
          {(["date", "repo"] as const).map((s) => (
            <button
              type="button"
              key={s}
              onClick={() => setSortBy(s)}
              title={s === "date" ? "Sort by last activity" : "Group by repo"}
              className={`rounded-[5px] px-2.5 py-[3px] text-[11px] capitalize ${
                sortBy === s ? "bg-tab-active font-medium text-ink" : "text-ink-muted hover:text-ink-soft"
              }`}
            >
              {s}
            </button>
          ))}
        </div>
        <input
          id="agent-transcript-query"
          className="ml-1 min-w-0 flex-1 rounded-md border border-chipline bg-transparent px-2 py-1 text-[11.5px] text-ink outline-none placeholder:text-ink-faint focus:border-copper/50"
          placeholder={scan ? `filter ${scan.total} sessions… (-word hides)` : "scanning…"}
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <button
          type="button"
          title="Copy the resume command of every visible session, one per line"
          onClick={() => void copyAll()}
          disabled={!visibleAll.length}
          className="flex shrink-0 flex-row items-center gap-1 whitespace-nowrap rounded-md border border-chipline px-2 py-1 text-[11.5px] text-ink-muted hover:border-copper/60 hover:text-copper disabled:opacity-50"
        >
          {allMsg ?? <><Copy size={11} /> Copy all · {visibleAll.length}</>}
        </button>
        <button
          type="button"
          title="Rescan"
          aria-label="Rescan transcripts"
          onClick={() => load(true)}
          className="shrink-0 rounded-md border border-chipline px-2 py-1 text-[11.5px] text-ink-muted hover:text-ink-soft"
        >
          ↻
        </button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-4">
        {!scan && <span className="text-[12.5px] text-ink-muted">Scanning…</span>}
        {scan && !scan.groups.length && (
          <span className="py-8 text-center text-[12.5px] text-ink-muted">
            No Claude Code or Codex sessions in the last {days} days.
          </span>
        )}
        {scan && sortBy === "repo" && scan.groups.map((g) => {
          const visible = g.sessions.filter((s) => isVisible(s, g.repoName)).sort(starFirst);
          if (!visible.length) return null;
          return (
            <div key={g.repoPath} className="mb-3 flex shrink-0 flex-col gap-1 rounded-lg border border-line bg-well p-2.5">
              <div className="flex flex-row items-baseline gap-2 px-1 pb-0.5">
                <button
                  type="button"
                  title={`Filter on ${g.repoName}`}
                  onClick={() => toggleRepoFilter(g.repoName)}
                  className="flex flex-row items-center gap-2"
                >
                  <span className="h-[8px] w-[8px] shrink-0 rounded-full" style={{ background: repoColor(g.repoName) }} />
                  <span className="text-[12.5px] font-medium text-ink-soft">{g.repoName}</span>
                </button>
                <span className="min-w-0 truncate text-[10.5px] text-ink-muted">{g.repoPath}</span>
              </div>
              {visible.map((s) => row(s, g, false))}
            </div>
          );
        })}
        {scan && sortBy === "date" && (flat.length
          ? (
            <div className="flex shrink-0 flex-col gap-1 rounded-lg border border-line bg-well p-2.5">
              {flat.map(({ s, group }) => row(s, group, true))}
            </div>
          )
          // no groups at all already says so above
          : scan.groups.length > 0 && (
            <span className="py-8 text-center text-[12.5px] text-ink-muted">Nothing matches the current filter.</span>
          ))}
      </div>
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
  const local = { repoPath: session.repoPath, agent: (session.source === "codex" ? "codex" : "claude") as AgentKind };
  const cmd = resumeCmd(session);
  // Claude Desktop can't pick up a CLI transcript
  const unavailable = (m: ResumeMode) =>
    m !== "desktop"
      ? null
      : local.agent === "claude"
      ? "Claude Desktop can't resume a CLI session"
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
        if (session.source === "codex" && session.ignored) await archiveSession(session, false);
        const title = `${agentLabel(session.source)} · ${session.title}`;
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
    <div className="relative flex shrink-0 flex-col">
      <div className="flex flex-row">
        <button
          type="button"
          id="resume-button"
          title={`Resume — ${active.label}: ${active.hint}`}
          onClick={() => void resume(mode)}
          className={`${btn} rounded-l-md px-2`}
        >
          {msg ?? "⏵ Resume"}
        </button>
        <button
          type="button"
          id="resume-options"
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
          onClick={() => void copy()}
          className={`${btn} -ml-px flex items-center rounded-r-md px-1.5`}
        >
          <Copy size={11} />
        </button>
      </div>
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
                className={`flex flex-row items-start ${why ? "opacity-50" : ""}`}
                disabled={!!why}
                onClick={() => void resume(m.mode)}
              >
                <span className="flex flex-1 flex-col">
                  <span className="text-xs text-ink-soft">{m.label}</span>
                  <span className="text-[10px] text-ink-muted/70">{why ?? m.hint}</span>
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
