// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/term/AgentTools.tsx and the tool stripe of app/web/src/app/App.tsx (licenses/trame-MIT.txt).

import { type ReactNode, useEffect, useState } from "react";
import { cardTasks, extraPrLinks, linkedPr, type RunSidebar, type ToolPr } from "../agents/agent-sidebar";
import { getPrInfo } from "../md/chips";
import type { AgentPresence } from "../agents/presence";
import { type BoardData, type BranchPr, branchPr, getPage, openInBrowser, type PrCheck, type Session, sessionPrs } from "../api";
import Icon from "../components/lucide";
import { keysOf, showCombo } from "../app/keymap";
import { createPortal } from "../reconciler";
import { AllToolsIcon, BranchIcon, CardIcon, ChecklistIcon, CloseIcon, ExpandIcon, FolderIcon, PinIcon, PrIcon, RunsIcon } from "../ui/icons";
import { Button, CountBadge, fmtMem, IconButton, Pill } from "../ui/ui";
import { AdviceCard, clock, FIELD_LABEL, ForkCard, SubagentCard, WorkerCard } from "./ChildCard";
import { AgentIcon } from "./controls";
import { ownWorkers } from "./attention";
import { advicesBySubagent, liveRuns, runsBySession, subagentName, usePolledRuns } from "./children";
import { type FollowUp, followUpsOf, openCount, startFollowUp, useFollowStarted } from "./follow-ups";
import { FollowBar } from "./FollowBar";
import { BOOL_CODEC, enumCodec, useLocalStorage } from "./preferences";
import { UUID } from "./trame-links";
import { forkCommand } from "./shell-quote";
import { type Advice, liveCwd, revealTerminal, sessionLabel, type Subagent, type TermSession, useTermDock, useTermSessions } from "./term-api";
import { ADVISOR_HARNESS, ForkState } from "./TermCards";
import { ForgeMark, isGitLab, PR_STATE_COLOR } from "./LinkPreview";
import { partitionPrs, type PrEntry, type PrStack } from "./pr-stacks";

// the tool windows of the Terminals view's right stripe
export const TOOLS = ["all", "followups", "runs", "pr", "card", "session"] as const;
export type Tool = typeof TOOLS[number];
// badge: a count on the button (tone: its colours); dot: a state on its corner (a bg- class)
export type ToolButton = { id: Tool; label: string; icon: ReactNode; badge?: number; tone?: string; dot?: string };
const TOOL_CODEC = enumCodec(["", ...TOOLS] as const);

type ToolSession = TermSession & { card?: Session | null; conversation?: RunSidebar["conversation"] };

function claudeSession(x: ToolSession | null) {
  return x?.agent === "claude" && x.id !== x.conversation?.runId && UUID.test(x.id) ? x.id : null;
}

function useCardTasks(page: string | null, busy?: boolean) {
  const [tasks, setTasks] = useState<{ page: string; value: ReturnType<typeof cardTasks> }>();
  useEffect(() => {
    if (!page) return;
    let gone = false;
    const load = () => void getPage(page).then(({ content }) => {
      if (!gone) setTasks({ page, value: cardTasks(content) });
    }).catch(() => {});
    load();
    const timer = setInterval(load, 60_000);
    return () => {
      gone = true;
      clearInterval(timer);
    };
  }, [page, busy]);
  return tasks?.page === page ? tasks.value : undefined;
}

// the stripe's state for the agent (`term`) or card shown: its buttons, the window open, whether it docks;
// a card drawer open elsewhere (`drawer`) takes the card details' place
export function useTermTools({ board, presence, term, card, visible, drawer = false, run }: {
  run?: RunSidebar | null;
  board: BoardData | null;
  presence: AgentPresence;
  term: string | null;
  card: Session | null;
  visible: boolean;
  drawer?: boolean;
}) {
  const { terms } = useTermDock();
  const sessions = useTermSessions(visible);
  const started = useFollowStarted();
  const terminalTool = useLocalStorage<Tool | "">("trame:termTool", "card", TOOL_CODEC);
  const runTool = useLocalStorage<Tool | "">("trame:termRunTool", "all", TOOL_CODEC);
  const terminalPinned = useLocalStorage("trame:termToolPinned", false, BOOL_CODEC);
  const runPinned = useLocalStorage("trame:termRunToolPinned", true, BOOL_CODEC);
  const [tool, setTool] = run ? runTool : terminalTool;
  const [pinned, setPinned] = run ? runPinned : terminalPinned;
  const source = run ?? (term ? sessions.find((x) => x.term === term) : null);
  const cardId = source && (terms[source.term]?.card ?? presence.live.find(({ a }) => a.agent_id === source.id)?.a.session_id);
  const toolCard = card ?? (source && board
    ? board.sessions.find((s) => s.id === cardId) ?? board.sessions.find((s) => s.claude_id === source.id || s.id === source.id) ?? null
    : null);
  const tasks = useCardTasks(run && visible ? toolCard?.specs_page_id ?? null : null, run?.busy);
  const agent: ToolSession | null = source ? { ...source, ...tasks, card: toolCard } : null;
  const live = useLiveCwd(visible && agent && !run ? agent.term : null, agent ? terms[agent.term]?.cwd ?? null : null);
  const cwd = run?.conversation.cwd ?? live;
  const pr = useBranchPr(visible ? cwd : null);
  const session = claudeSession(agent);
  const runs = runsBySession(usePolledRuns(session ? [session] : []), agent ? [agent] : []);
  const byCard = new Map(presence.live.map((l) => [l.a.session_id, l]));
  const waiting = (s: TermSession) => !!s.waiting || byCard.get(terms[s.term]?.card ?? "")?.state === "waiting";
  const ci = pr && ciState(pr);
  const tools: ToolButton[] = [
    ...(agent
      ? [
        { id: "all" as const, label: "everything", icon: <AllToolsIcon /> },
        {
          id: "followups" as const,
          label: "the follow-ups",
          icon: <ChecklistIcon />,
          badge: openCount(followUpsOf(agent, started, terms, sessions, waiting)),
        },
        { id: "runs" as const, label: "its runs", icon: <RunsIcon />, badge: liveRuns(runs.get(agent.id), agent), tone: "bg-live/25 text-live" },
        { id: "pr" as const, label: "its PR and CI", icon: <PrIcon />, dot: ci ? ({ failed: "bg-blocked", running: "bg-wait", done: "bg-live" } as const)[ci] : undefined },
      ]
      : []),
    ...(toolCard && !drawer ? [{ id: "card" as const, label: "the card's details", icon: <CardIcon /> }] : []),
    ...(agent ? [{ id: "session" as const, label: "its session", icon: <FolderIcon /> }] : []),
  ];
  const shown = visible && tools.some((t) => t.id === tool) ? (tool || null) as Tool | null : null;
  const toggle = () => setTool(shown ? "" : tools[0]?.id ?? "");
  return { tools, shown, open: (t: Tool | null) => setTool(t ?? ""), toggle, pinned, setPinned, agent, card: toolCard, cwd, pr, waiting };
}
export type TermTools = ReturnType<typeof useTermTools>;

// the Terminals view's center (`children`) with the stripe on its right; `card` draws the card's details
export function TermToolsRow({ t, card, children }: { t: TermTools; card: (c: Session, close: () => void) => ReactNode; children: ReactNode }) {
  const docked = t.pinned;
  const close = () => t.open(null);
  const footer = t.pr ? <PrLine pr={t.pr} /> : undefined;
  const agent = t.agent;
  const panel = !t.shown ? null : t.shown === "card" && t.card
    ? card(t.card, close)
    : agent && (t.shown === "all"
      ? <AllPanel key={agent.term} x={agent} cwd={t.cwd} pr={t.pr} waiting={t.waiting} onClose={close} />
      : t.shown === "runs"
      ? <RunsPanel key={agent.term} x={agent} footer={footer} onClose={close} />
      : t.shown === "pr"
      ? <PrPanel key={agent.term} x={agent} pr={t.pr} onClose={close} />
      : t.shown === "session"
      ? <SessionPanel key={agent.term} x={agent} cwd={t.cwd} pr={t.pr} footer={footer} onClose={close} />
      : <FollowUpsPanel key={agent.term} x={agent} waiting={t.waiting} footer={footer} onClose={close} />);
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-row">
      {/* slid over the terminal: a click back in the terminal hides it */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col" onMouseDownCapture={() => panel && !docked && close()}>{children}</div>
      {t.tools.length > 0 && (
        <div className="relative flex shrink-0 flex-row">
          {panel && (
            <div
              role={docked ? undefined : "dialog"}
              aria-label={t.tools.find((tool) => tool.id === t.shown)?.label}
              className={docked ? "flex flex-row" : "absolute bottom-0 right-full top-0 z-20 flex flex-row shadow-2xl"}
            >
              {panel}
            </div>
          )}
          <ToolStripe
            tools={t.tools}
            open={t.shown}
            onOpen={t.open}
            pinned={t.pinned}
            onPinned={t.setPinned}
            foot={agent?.context
              ? <ContextRing tokens={agent.context} open={t.shown === "session"} onClick={() => t.open(t.shown === "session" ? null : "session")} />
              : undefined}
          />
        </div>
      )}
    </div>
  );
}

// PyCharm-style stripe on the right edge: one button per tool window, a second click hides it; the pin keeps the
// window docked beside the terminal (else it slides over it); `foot` sits at the bottom
export function ToolStripe({ tools, open, onOpen, pinned, onPinned, foot }: {
  tools: ToolButton[];
  open: Tool | null;
  onOpen: (tool: Tool | null) => void;
  pinned: boolean;
  onPinned: (pinned: boolean) => void;
  foot?: ReactNode;
}) {
  return (
    <div aria-label="Tool windows" className="flex w-8 shrink-0 flex-col items-center gap-1 border-l border-line bg-sidebar py-2">
      {tools.map((t) => (
        <IconButton
          key={t.id}
          id={`term-tool-${t.id}`}
          tone={open === t.id ? undefined : "close"}
          title={`${open === t.id ? "hide" : "show"} ${t.label}`}
          aria-label={t.label}
          aria-pressed={open === t.id}
          onClick={() => onOpen(open === t.id ? null : t.id)}
          className={`relative flex h-7 w-7 items-center justify-center rounded-md ${open === t.id ? "bg-active-row text-ink" : ""}`}
        >
          {t.icon}
          {!!t.badge && <CountBadge n={t.badge} size="sm" tone={t.tone ?? "bg-copper/25 text-copper"} />}
          {t.dot && <span className={`absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full ring-2 ring-sidebar ${t.dot}`} />}
        </IconButton>
      ))}
      <div className="flex-1" />
      <IconButton
        tone={pinned ? undefined : "close"}
        title={pinned ? "slide the panel over the workspace" : "keep the panel docked beside the workspace"}
        aria-label="Keep the panel docked"
        aria-pressed={pinned}
        onClick={() => onPinned(!pinned)}
        className={`flex h-7 w-7 items-center justify-center rounded-md ${pinned ? "text-copper hover:bg-hover" : ""}`}
      >
        <PinIcon size={12} />
      </IconButton>
      {foot}
    </div>
  );
}

// the region this renders in is at least `px` wide
export function useWide(px: number) {
  const [width, setWidth] = useState(Infinity);
  const probe = createPortal(<div className="pointer-events-none absolute inset-0" onLayout={(box) => setWidth(box.width)} />);
  return { wide: width >= px, probe };
}

// the PRs Claude session `id` linked to, newest first, refreshed every minute like the branch's
export function useSessionPrs(id: string | null) {
  const [prs, setPrs] = useState<BranchPr[]>([]);
  useEffect(() => {
    setPrs([]);
    if (!id) return;
    let gone = false;
    const load = () => void sessionPrs(id).then((p) => !gone && setPrs(p));
    load();
    const t = setInterval(load, 60_000);
    return () => {
      gone = true;
      clearInterval(t);
    };
  }, [id]);
  return prs;
}

// the folder shell `term` is in now (`start` until read), re-read every 10 s: an agent may have cd'd since
export function useLiveCwd(term: string | null, start: string | null) {
  const [cwd, setCwd] = useState<{ term: string | null; cwd: string | null }>({ term, cwd: start });
  useEffect(() => {
    if (!term) return;
    let gone = false;
    const load = () => void liveCwd(term).then((c) => !gone && setCwd({ term, cwd: c ?? start }));
    load();
    const t = setInterval(load, 10_000);
    return () => {
      gone = true;
      clearInterval(t);
    };
  }, [term, start]);
  return cwd.term === term ? cwd.cwd : start;
}

// the PR of the branch checked out in `cwd`, refreshed every minute (the backend caches as long)
export function useBranchPr(cwd: string | null) {
  const [current, setCurrent] = useState<{ cwd: string; pr: BranchPr | null }>();
  useEffect(() => {
    if (!cwd) return;
    let gone = false;
    const load = () => void branchPr(cwd).then((pr) => !gone && setCurrent({ cwd, pr }));
    load();
    const t = setInterval(load, 60_000);
    return () => {
      gone = true;
      clearInterval(t);
    };
  }, [cwd]);
  return current?.cwd === cwd ? current.pr : null;
}

// the ring's arc from 12 o'clock, on the 24px icon grid
const arc = (pct: number) => {
  if (pct >= 100) return [["circle", { cx: 12, cy: 12, r: 10 }]] as [string, Record<string, number | string>][];
  const a = (pct / 100) * 2 * Math.PI;
  const x = 12 + 10 * Math.sin(a), y = 12 - 10 * Math.cos(a);
  return [["path", { d: `M12 2A10 10 0 ${pct > 50 ? 1 : 0} 1 ${x.toFixed(2)} ${y.toFixed(2)}` }]] as [string, Record<string, number | string>][];
};

// how full the agent's context window is: windows past 200k tokens are the 1M ones
const contextUse = (tokens: number) => {
  const window = tokens > 200_000 ? 1_000_000 : 200_000;
  return { window, pct: Math.min(100, Math.round((tokens / window) * 100)) };
};
const contextLabel = (tokens: number) => {
  const { window, pct } = contextUse(tokens);
  return `${Math.round(tokens / 1000)}k of ${window / 1000}k tokens (${pct}%)`;
};

// the context window's use as a ring; a click shows or hides the Session window, which spells it out
export function ContextRing({ tokens, open, onClick }: { tokens: number; open: boolean; onClick: () => void }) {
  const { pct } = contextUse(tokens);
  return (
    <IconButton
      id="term-tool-context"
      tone="close"
      title={`context: ${contextLabel(tokens)} · ${open ? "hide" : "show"} its session`}
      aria-label="its context"
      onClick={onClick}
      className="relative flex h-7 w-7 items-center justify-center rounded-md"
    >
      <Icon iconNode={[["circle", { cx: 12, cy: 12, r: 10 }]]} size={28} strokeWidth={2.2} className="absolute left-0 top-0 text-line" />
      {pct > 0 && <Icon iconNode={arc(pct)} size={28} strokeWidth={2.2} className={`absolute left-0 top-0 ${pct > 80 ? "text-wait" : "text-copper"}`} />}
      <span className="font-mono text-[8.5px] text-ink-soft">{pct}</span>
    </IconButton>
  );
}

// a tool window's frame: title, count, the agent it is about, its keys, close; Esc in it closes it
export function ToolWindow({ label, title, count, actions, x, footer, onClose, children }: {
  label: string;
  title: string;
  count?: ReactNode;
  actions?: ReactNode;
  x: TermSession;
  footer?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <div
      aria-label={label}
      id="term-tool-window"
      onKeyDown={(e) => e.key === "Escape" && onClose()}
      className="flex h-full w-[340px] shrink-0 flex-col border-l border-line bg-sidebar"
    >
      <div className="flex h-9 shrink-0 flex-row items-center gap-2 border-b border-line pl-3 pr-1.5 text-[12px]">
        <span className="font-medium text-ink">{title}</span>
        {count}
        <span className="min-w-0 flex-1 truncate text-ink-faint" title={sessionLabel(x)}>{sessionLabel(x)}</span>
        {actions}
        <span className="font-mono text-[10px] text-ink-faint">{showCombo(keysOf("app.details")[0] ?? "")}</span>
        <IconButton tone="close" className="flex h-6 w-6 items-center justify-center rounded-md hover:bg-hover" title="hide (Esc)" aria-label={`Hide ${label}`} onClick={onClose}>
          <CloseIcon size={12} />
        </IconButton>
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-2">{children}</div>
      {footer && <div className="flex shrink-0 flex-row items-center gap-2 border-t border-line px-3 py-2 font-mono text-[10.5px] text-ink-faint">{footer}</div>}
    </div>
  );
}

// the footer every window shares while the agent's branch has a PR: its number, CI, size
export function PrLine({ pr }: { pr: BranchPr }) {
  const passed = pr.checks.filter((c) => c.state === "done" || c.state === "skipped").length;
  return (
    <>
      <PrIcon size={12} />
      <span className="text-ink-soft">#{pr.number}</span>
      {pr.checks.length > 0 && <span className={ciTone(pr)}>CI {passed}/{pr.checks.length}</span>}
      <span className="ml-auto text-live">+{pr.additions}</span>
      <span className="text-blocked">−{pr.deletions}</span>
    </>
  );
}
// failed red, running amber, passed green
export const ciState = (pr: ToolPr) =>
  pr.checks.some((c) => c.state === "failed") ? "failed" : pr.checks.some((c) => c.state === "running") ? "running" : pr.checks.length ? "done" : null;
const ciTone = (pr: ToolPr) => ({ failed: "text-blocked", running: "text-wait", done: "text-live" })[ciState(pr) ?? "done"];

const STATE_LABEL: Record<FollowUp["state"], string> = {
  todo: "not started",
  running: "running",
  waiting: "needs you",
  started: "started, idle",
  done: "done",
};
const STATE_TONE: Record<FollowUp["state"], string> = {
  todo: "text-ink-faint",
  running: "text-live",
  waiting: "text-wait",
  started: "text-ink-muted",
  done: "text-ink-faint",
};

function useFollowUpData(x: TermSession, waiting: (s: TermSession) => boolean) {
  const { terms } = useTermDock();
  const sessions = useTermSessions();
  const started = useFollowStarted();
  const fu = followUpsOf(x, started, terms, sessions, waiting);
  // done: the ones its last reply dropped (see follow_ups_done) and the ones whose agent finished; listed on the header's hover
  const done = [...(x.follow_ups_done ?? []), ...fu.filter((f) => f.state === "done").map((f) => f.item)];
  const open = fu.filter((f) => f.state !== "done");
  const from = terms[x.term];
  const fork = !!forkCommand(x);
  return { done, open, from, fork };
}

function FollowUpsBody({ x, done, open, from, fork }: {
  x: ToolSession;
  done: string[];
  open: FollowUp[];
  from: ReturnType<typeof useTermDock>["terms"][string] | undefined;
  fork: boolean;
}) {
  return !open.length
    ? (
      <span className="px-1 py-2 text-[12px] text-ink-muted">
        {done.length ? "Nothing left to do." : x.busy ? "Working. Its last reply listed no follow-ups." : "Its last reply listed no follow-ups."}
      </span>
    )
    : (
      <>
        {x.busy && <span className="px-1 pb-2 text-[11.5px] text-ink-faint">From its previous reply, while it works on a new turn.</span>}
        <div className="flex flex-col gap-1.5">
          {open.map(({ item, state, term }) => (
            <FollowUpRow
              key={item}
              item={item}
              state={state}
              started={!!term}
              fork={fork}
              draft={!!x.conversation && !term}
              disabled={!term && !!x.conversation && !x.conversation.draft}
              onClick={() => {
                if (term) void revealTerminal(term);
                else if (x.conversation) x.conversation.draft?.(item);
                else void startFollowUp(x, item, { cwd: from?.cwd, card: from?.card, project: from?.project });
              }}
            />
          ))}
        </div>
      </>
    );
}

// the open follow-ups of `x`'s last reply in full, each starting an agent on it or showing the one started
// `waiting`: an agent asks for you, from its shell or through its hooks' presence
export function FollowUpsPanel({ x, waiting, footer, onClose }: {
  x: ToolSession; waiting: (s: TermSession) => boolean; footer?: ReactNode; onClose: () => void;
}) {
  const { done, open, from, fork } = useFollowUpData(x, waiting);
  return (
    <ToolWindow
      label="Follow-ups"
      title="Follow-ups"
      count={done.length + open.length > 0 && <FollowProgress done={done} open={open} />}
      x={x}
      footer={footer}
      onClose={onClose}
    >
      <FollowUpsBody x={x} done={done} open={open} from={from} fork={fork} />
    </ToolWindow>
  );
}

// the header's progress: a notch per follow-up and "2/5"; hovering or focusing it gives the counts and the done ones
function FollowProgress({ done, open }: { done: string[]; open: FollowUp[] }) {
  const [shown, setShown] = useState(false);
  const all: FollowUp[] = [...done.map((item) => ({ item, state: "done" as const })), ...open];
  const started = open.filter((f) => f.state !== "todo").length;
  const counts = [
    `${done.length} done`,
    started > 0 && `${started} in progress`,
    open.length - started > 0 && `${open.length - started} to start`,
  ].filter(Boolean).join(" · ");
  return (
    <div className="relative flex flex-row" onMouseEnter={() => setShown(true)} onMouseLeave={() => setShown(false)}>
      <button
        type="button"
        aria-label={counts}
        aria-expanded={shown}
        onClick={() => setShown(!shown)}
        onFocus={() => setShown(true)}
        onBlur={() => setShown(false)}
        className="flex flex-row items-center gap-1.5 rounded px-1 py-0.5 hover:bg-hover"
      >
        <FollowBar fu={all} />
        <span className="font-mono text-[10px] text-ink-faint">{done.length}/{all.length}</span>
      </button>
      {shown && (
        <div role="tooltip" className="absolute left-0 top-full z-20 mt-1 flex w-60 flex-col rounded-md border border-line bg-panel p-2 shadow-lg">
          <span className={`text-[11.5px] text-ink-soft ${done.length ? "pb-1" : ""}`}>{counts}</span>
          {done.length > 0 && (
            <div className="flex flex-col">
              {done.map((item, i) => (
                <div key={i} className="flex flex-row items-start gap-2 py-0.5">
                  <span className="mt-[3px]"><ForkState state="done" /></span>
                  <span className="min-w-0 flex-1 text-[12px] leading-[1.4] text-ink-faint line-through">{item}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// one follow-up: its text and progress; a click starts an agent on it (a `fork` of the agent's conversation), or shows the one `started`
export function FollowUpRow(
  { item, state, started, fork = false, draft = false, disabled, onClick }: {
    item: string; state: FollowUp["state"]; started: boolean; fork?: boolean; draft?: boolean; disabled?: boolean; onClick: () => void;
  },
) {
  return (
    <button
      type="button"
      disabled={disabled || state === "done"}
      title={draft ? "add to your draft" : started ? "show the agent on it" : state === "done" ? undefined : fork ? "fork this conversation to work on it" : "start an agent on it"}
      onClick={onClick}
      className={`group/fu flex w-full disabled:opacity-60 flex-row items-start gap-2 rounded-md border px-2.5 py-2 text-left ${
        state === "done"
          ? "border-transparent"
          : state === "waiting"
          ? "border-wait/45 bg-panel hover:bg-hover"
          : "border-line bg-panel hover:bg-hover"
      }`}
    >
      <span className="mt-[3px] flex h-3 w-3 shrink-0 items-center justify-center">
        {state === "todo"
          ? <span aria-hidden="true" className="h-[9px] w-[9px] rounded-[2px] border border-ink-faint" />
          : <ForkState state={state === "started" ? "idle" : state} />}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className={`text-[12.5px] leading-[1.4] ${state === "done" ? "text-ink-faint line-through" : "text-ink"}`}>{item}</span>
        <span className={`text-[11px] ${STATE_TONE[state]}`}>{STATE_LABEL[state]}</span>
      </span>
      {state !== "done" && (
        <span className="mt-px shrink-0 text-[11px] text-copper opacity-70 group-hover/fu:opacity-100">
          {draft ? "draft ↙" : started ? "show ▸" : fork ? "fork ▸" : "start ▸"}
        </span>
      )}
    </button>
  );
}

// how long ago, coarse: 40s, 4m, 2h
const ago = (ms: number | null) => {
  if (ms === null) return "";
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h`;
};
type Run = { nested?: boolean; key: string; state: string; agent: string; name: string; kind: string; at: number | null; live: boolean; card: () => ReactNode };

function useRunsData(x: ToolSession) {
  const session = claudeSession(x);
  const r = runsBySession(usePolledRuns(session ? [session] : []), [x]).get(x.id);
  const parent = sessionLabel(x);
  const { of, rest } = advicesBySubagent(r ?? { forks: [], advices: [], subs: [] });
  // indented under the subagent that asked while both are running, or both finished
  const adviceRun = (a: Advice, by?: Subagent): Run => {
    const state = !a.done ? "running" : a.advisors.some((v) => v.status === "failed") ? "failed" : "done";
    const harness = (n: string) => ADVISOR_HARNESS[n] ?? n;
    return { nested: by?.done === a.done, key: `advice:${a.run}`, state, agent: harness(a.advisors[0]?.name ?? "claude"), name: a.question.split("\n")[0], kind: "advices", at: a.asked_at, live: !a.done,
      card: () => <AdviceCard a={a} parent={by ? subagentName(by) : parent} state={<ForkState state={state} />} pinned={false} harness={harness} inline /> };
  };
  const runs: Run[] = [
    ...(r?.forks ?? []).map((f): Run => {
      const state = f.state === "blocked" ? "waiting" : f.state === "done" ? "done" : "running";
      return { key: `fork:${f.id}`, state, agent: "claude", name: f.name ?? f.intent ?? "fork", kind: "fork", at: f.updated_at ? Date.parse(f.updated_at) : null, live: state !== "done",
        card: () => <ForkCard f={f} parent={parent} label={f.name ?? "fork"} state={<ForkState state={state} />} pinned={false} inline /> };
    }),
    ...ownWorkers(x, r?.advices).map((w): Run => ({
      key: `worker:${w.pid}`, state: "running", agent: w.agent, name: w.prompt ?? `${w.agent} exec`, kind: "worker", at: w.started_at, live: true,
      card: () => <WorkerCard w={w} parent={parent} state={<ForkState state="running" />} pinned={false} inline />,
    })),
    ...(r?.subs ?? []).flatMap((a): Run[] => [{
      key: `sub:${a.id}`, state: a.done ? "done" : "running", agent: "claude", name: subagentName(a), kind: a.kind === "fork" ? "fork" : "subagent", at: a.started_at, live: !a.done,
      card: () => <SubagentCard a={a} parent={parent} state={<ForkState state={a.done ? "done" : "running"} />} pinned={false} inline />,
    }, ...of.get(a.id)!.map((v) => adviceRun(v, a))]),
    ...rest.map((a) => adviceRun(a)),
  ];
  return { runs, live: runs.filter((u) => u.live), ended: runs.filter((u) => !u.live) };
}

function RunsBody({ runs, live, ended }: { runs: Run[]; live: Run[]; ended: Run[] }) {
  const [shown, setShown] = useState<string | null>(null);
  const row = (u: Run) => (
    <div key={u.key} className={`flex flex-col rounded-md ${u.nested ? "ml-5 " : ""}${shown === u.key ? "border border-line bg-panel" : ""}`}>
      <button
        type="button"
        aria-expanded={shown === u.key}
        onClick={() => setShown(shown === u.key ? null : u.key)}
        className={`flex w-full flex-row items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] ${shown === u.key ? "text-ink" : "text-ink-soft hover:bg-hover"}`}
      >
        <ForkState state={u.state} />
        <AgentIcon a={{ harness: u.agent, icon: null }} />
        <span className="min-w-0 flex-1 truncate">{u.name}</span>
        <Pill>{u.kind}</Pill>
        <span className="w-7 text-right font-mono text-[10.5px] text-ink-faint">{ago(u.at)}</span>
      </button>
      {shown === u.key && <div className="flex flex-col gap-2 border-t border-line p-2.5 text-[12px] text-ink-soft">{u.card()}</div>}
    </div>
  );
  return (
    <>
      {!runs.length && <span className="px-1 py-2 text-[12px] text-ink-muted">No subagent, fork, worker or /advices run.</span>}
      {live.length > 0 && <div className={`px-1 pb-1 uppercase ${FIELD_LABEL}`}>Running</div>}
      <div className="flex flex-col gap-0.5">{live.map(row)}</div>
      {ended.length > 0 && <div className={`px-1 pb-1 ${live.length > 0 ? "pt-3" : ""} uppercase ${FIELD_LABEL}`}>Finished</div>}
      <div className="flex flex-col gap-0.5">{ended.map(row)}</div>
    </>
  );
}

// the agent's runs (subagents, forks, workers, /advices), running ones first; a click shows its hover card's details in place
export function RunsPanel({ x, footer, onClose }: { x: TermSession; footer?: ReactNode; onClose: () => void }) {
  const { runs, live, ended } = useRunsData(x);
  return (
    <ToolWindow label="Runs" title="Runs" count={live.length > 0 && <Pill tone="live">{live.length} live</Pill>} x={x} footer={footer} onClose={onClose}>
      <RunsBody runs={runs} live={live} ended={ended} />
    </ToolWindow>
  );
}

function usePrData(x: ToolSession, pr: BranchPr | null) {
  const passed = pr?.checks.filter((c) => c.state === "done" || c.state === "skipped").length ?? 0;
  const tone = pr ? ({ failed: "bad", running: "wait", done: "live" } as const)[ciState(pr) ?? "done"] : ("plain" as const);
  const known = useSessionPrs(claudeSession(x)).filter((p) => p.url !== pr?.url);
  const urls = extraPrLinks(pr ? [pr, ...known] : known, x.card?.pr_url, x.conversation?.links ?? []);
  const [details, setDetails] = useState<Map<string, ToolPr>>(new Map());
  const key = urls.filter((url) => url.startsWith("https://")).slice(0, 20).join("\n");
  useEffect(() => {
    if (!key) return;
    let gone = false;
    const load = async () => {
      const pairs = await Promise.all(key.split("\n").map(async (url) => [url, linkedPr(url, await getPrInfo(url))] as const));
      if (!gone) setDetails(new Map(pairs));
    };
    void load();
    const timer = setInterval(load, 60_000);
    return () => {
      gone = true;
      clearInterval(timer);
    };
  }, [key]);
  const linked = [...known, ...urls.map((url) => details.get(url) ?? linkedPr(url))];
  return { linked, all: pr ? [pr, ...linked] : linked, passed, tone };
}

function PrCompactToggle({ compact, onToggle, id }: { compact: boolean; onToggle: () => void; id?: string }) {
  return (
    <IconButton
      id={id}
      className="flex h-6 w-6 items-center justify-center rounded-md hover:bg-hover"
      title={compact ? "show every check" : "compact: one line per PR, failing checks only"}
      aria-label={compact ? "Expand PRs" : "Compact PRs"}
      onClick={onToggle}
    >
      <ExpandIcon open={!compact} />
    </IconButton>
  );
}

function PrBody({ pr, linked, all, compact, filter, onFilter, hideMissingBranch = false }: {
  pr: ToolPr | null;
  linked: ToolPr[];
  all: ToolPr[];
  compact: boolean;
  filter: PrFilter;
  onFilter: (f: PrFilter) => void;
  hideMissingBranch?: boolean;
}) {
  // a filter whose PRs are all gone shows them all again
  const active = filter !== "all" && all.some((p) => prState(p) === filter) ? filter : "all";
  const { top, session, multiRepo } = partitionPrs(pr, linked, (p) => active === "all" || prState(p) === active);
  const primaryRepo = top[0]?.repo ?? null;
  const repoTag = (repo: string | null) => (multiRepo && repo && repo !== primaryRepo ? repo : null);
  const renderEntry = (e: PrEntry) =>
    e.kind === "stack"
      ? <PrStackLadder key={e.id} stack={e} compact={compact} currentUrl={pr?.url ?? null} multiRepo={multiRepo} />
      : compact
      ? <PrRow key={e.pr.url} pr={e.pr} repo={repoTag(e.repo)} />
      : <PrCard key={e.pr.url} pr={e.pr} repo={repoTag(e.repo)} />;
  return (
    <>
      {all.length > 1 && <PrFilters prs={all} filter={active} onFilter={onFilter} />}
      {pr
        ? top.length > 0 && <div className={`flex flex-col ${compact ? "gap-1.5" : "gap-2"}`}>{top.map(renderEntry)}</div>
        : (!hideMissingBranch || !linked.length) && <span className="px-1 py-2 text-[12px] text-ink-muted">No pull request for this agent's branch.</span>}
      {session.length > 0 && (
        <>
          <div className={`px-1 pb-1 ${top.length > 0 || (!pr && !hideMissingBranch) ? "pt-3" : ""} uppercase ${FIELD_LABEL}`}>From this session</div>
          <div className={`flex flex-col ${compact ? "gap-1.5" : "gap-2"}`}>{session.map(renderEntry)}</div>
        </>
      )}
    </>
  );
}

// the PR of the agent's branch and its CI checks
export function PrPanel({ x, pr, onClose }: { x: ToolSession; pr: BranchPr | null; onClose: () => void }) {
  const { linked, all, passed, tone } = usePrData(x, pr);
  const [compact, setCompact] = useLocalStorage("trame:prCompact", false, BOOL_CODEC);
  const [filter, setFilter] = useLocalStorage<PrFilter>("trame:prFilter", "all", PR_FILTER_CODEC);
  return (
    <ToolWindow
      label="PR and CI"
      title="PR & CI"
      count={pr && pr.checks.length > 0 && <Pill tone={tone}>{`CI ${passed}/${pr.checks.length}`}</Pill>}
      actions={<PrCompactToggle id="pr-compact" compact={compact} onToggle={() => setCompact(!compact)} />}
      x={x}
      onClose={onClose}
    >
      <PrBody pr={pr} linked={linked} all={all} compact={compact} filter={filter} onFilter={setFilter} />
    </ToolWindow>
  );
}

const checkDuration = (c: PrCheck) =>
  c.state === "running"
    ? (c.started ? `running · ${ago(c.started)}` : "running")
    : c.seconds !== null
    ? `${Math.floor(c.seconds / 60)}m ${String(c.seconds % 60).padStart(2, "0")}s`
    : "";

const CHECK_ORDER: Record<PrCheck["state"], number> = { failed: 0, running: 1, done: 2, skipped: 3 };
const COMPACT_CHECK_CAP = 5;

// a stack of linked PRs as a numbered base-to-tip ladder; clicking a rung opens its checks and actions inline
function PrStackLadder({ stack, compact, currentUrl, multiRepo }: {
  stack: PrStack;
  compact: boolean;
  currentUrl: string | null;
  multiRepo: boolean;
}) {
  const [folded, setFolded] = useState(false);
  // undefined = auto-select checked-out or first failing rung; null = explicitly closed by user
  const [picked, setPicked] = useState<string | null | undefined>(undefined);
  const [closedExpanded, setClosedExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [allChecks, setAllChecks] = useState<ReadonlySet<string>>(() => new Set());

  const defaultSelected = (currentUrl && stack.rungs.some((r) => r.pr.url === currentUrl) ? currentUrl : null)
    ?? stack.rungs.find((r) => ciState(r.pr) === "failed")?.pr.url
    ?? null;
  const selected = picked === undefined
    ? defaultSelected
    : picked && stack.rungs.some((r) => r.pr.url === picked)
    ? picked
    : null;

  const isDrawerOpen = (url: string) => compact ? selected === url : !closedExpanded.has(url);
  const toggleRung = (url: string) => {
    if (compact) {
      setPicked(selected === url ? null : url);
    } else {
      setClosedExpanded((prev) => {
        const next = new Set(prev);
        if (next.has(url)) next.delete(url);
        else next.add(url);
        return next;
      });
    }
  };

  const failed = stack.rungs.filter((r) => ciState(r.pr) === "failed").length;
  const running = stack.rungs.filter((r) => ciState(r.pr) === "running").length;
  const passedCount = stack.rungs.filter((r) => ciState(r.pr) === "done").length;
  const baseLabel = stack.basePr
    ? `→ #${stack.basePr.number} (${stack.basePr.state})`
    : multiRepo
    ? `${stack.repo} → ${stack.base}`
    : `→ ${stack.base}`;

  return (
    <div className="flex flex-col overflow-hidden rounded-[7px] border border-line bg-panel">
      <button
        type="button"
        aria-expanded={!folded}
        onClick={() => setFolded(!folded)}
        className={`flex w-full flex-row items-center gap-1.5 bg-well px-2 py-1.5 text-left hover:bg-hover ${folded ? "" : "border-b border-line"}`}
      >
        <span className="w-[10px] shrink-0 text-[9px] text-ink-faint">{folded ? "▸" : "▾"}</span>
        <Pill tone="copper" fill>{`STACK · ${stack.rungs.length}`}</Pill>
        <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-ink-faint" title={multiRepo && !stack.basePr ? baseLabel : `${stack.repo} · ${baseLabel}`}>{baseLabel}</span>
        {failed > 0
          ? <span className="shrink-0 font-mono text-[10px] font-semibold text-blocked">{failed} fail</span>
          : running > 0
          ? <span className="shrink-0 font-mono text-[10px] font-semibold text-wait">{running} running</span>
          : passedCount > 0 && <span className="shrink-0 font-mono text-[10px] text-live">{passedCount}/{stack.rungs.length} pass</span>}
      </button>
      {!folded && stack.rungs.map((rung, idx) => {
        const { pr } = rung;
        const open = isDrawerOpen(pr.url);
        const passed = pr.checks.filter((c) => c.state === "done" || c.state === "skipped").length;
        const state = prState(pr);
        const isCurrent = pr.url === currentUrl;
        const sortedChecks = [...pr.checks].sort((a, b) => CHECK_ORDER[a.state] - CHECK_ORDER[b.state]);
        const activeChecks = sortedChecks.filter((c) => c.state === "failed" || c.state === "running");
        const expandedAll = allChecks.has(pr.url);
        const shownChecks = !compact
          ? sortedChecks
          : expandedAll
          ? activeChecks
          : activeChecks.slice(0, COMPACT_CHECK_CAP);
        const hiddenCount = compact && !expandedAll ? Math.max(0, activeChecks.length - COMPACT_CHECK_CAP) : 0;

        return (
          <div key={pr.url} className={`flex flex-col ${idx > 0 ? "border-t border-line-soft" : ""}`}>
            <button
              id={`pr-rung-${pr.number}`}
              type="button"
              aria-expanded={open}
              title={`${pr.head} → ${pr.base}`}
              onClick={() => toggleRung(pr.url)}
              className={`flex w-full flex-row items-center gap-1.5 px-2 py-1.5 text-left text-[12px] ${open ? "bg-active-row" : "hover:bg-hover"}`}
            >
              <span
                className={`flex h-4 min-w-[20px] shrink-0 items-center justify-center rounded border bg-well px-1 font-mono text-[9.5px] font-semibold ${
                  open ? "border-copper text-ink" : rung.fork ? "border-copper/50 text-copper" : "border-line text-ink-muted"
                }`}
              >
                {rung.step}
              </span>
              {isCurrent && <span title="checked-out branch" className="size-[6px] shrink-0 rounded-full bg-copper" />}
              <span className="shrink-0 font-mono text-[11px] text-ink-soft">#{pr.number}</span>
              <span className="min-w-0 flex-1 truncate text-ink">{pr.title}</span>
              <PrAuthor pr={pr} size={14} />
              {state !== "open" && <PrStatePill pr={pr} />}
              {pr.checks.length > 0 && <span className={`shrink-0 font-mono text-[10.5px] ${ciTone(pr)}`}>{passed}/{pr.checks.length}</span>}
            </button>
            {open && (
              <div className="flex flex-col gap-1.5 border-t border-line bg-well px-2.5 py-2">
                <div className="flex flex-row items-center gap-1.5 font-mono text-[10.5px] text-ink-muted">
                  <BranchIcon size={11} />
                  <span className="min-w-0 flex-1 truncate">{pr.head} → {pr.base}</span>
                  {pr.additions !== undefined && <span className="shrink-0 text-live">+{pr.additions}</span>}
                  {pr.deletions !== undefined && <span className="shrink-0 text-blocked">−{pr.deletions}</span>}
                </div>
                {pr.checks.length > 0 && (
                  <div className="flex flex-col">
                    {compact && activeChecks.length === 0
                      ? (
                        <div className="flex flex-row items-center gap-1.5 border-t border-line-soft py-1 text-[11px] text-ink-soft">
                          <ForkState state="done" />
                          <span>All {pr.checks.length} checks passed</span>
                        </div>
                      )
                      : (
                        <>
                          {shownChecks.map((c, i) => (
                            <div key={`${c.name}:${i}`} className="flex flex-row items-center gap-1.5 border-t border-line-soft py-1 text-[11px]">
                              <ForkState state={c.state === "skipped" ? "idle" : c.state} />
                              <span className={`min-w-0 flex-1 truncate ${c.state === "skipped" ? "text-ink-faint" : "text-ink-soft"}`}>{c.name}</span>
                              <span className="shrink-0 font-mono text-[10px] text-ink-faint">{c.state === "skipped" ? "skipped" : checkDuration(c)}</span>
                            </div>
                          ))}
                          {hiddenCount > 0 && (
                            <button
                              type="button"
                              onClick={() => setAllChecks((prev) => new Set(prev).add(pr.url))}
                              className="border-t border-line-soft py-1 text-left text-[10.5px] text-ink-faint hover:text-ink-soft"
                            >
                              +{hiddenCount} more checks
                            </button>
                          )}
                        </>
                      )}
                  </div>
                )}
                <div className="flex flex-row items-center gap-1.5 pt-0.5">
                  <Button size="sm" variant="outline" onClick={() => void openInBrowser(pr.url)}>{`Open on ${forgeName(pr.url)}`}</Button>
                  <Button size="sm" variant="ghost" onClick={() => void navigator.clipboard?.writeText(pr.head)}>Copy branch</Button>
                  {state === "open" && <div className="ml-auto flex flex-row"><PrStatePill pr={pr} /></div>}
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function PrCard({ pr, repo }: { pr: ToolPr; repo?: string | null }) {
  return (
    <div className="flex flex-col gap-1.5 rounded-md border border-line bg-panel p-2.5">
      <div className="flex flex-row items-start gap-2 text-[12px]">
        <span className="mt-px"><ForgeMark url={pr.url} size={13} /></span>
        <span className="min-w-0 flex-1 font-medium text-ink">#{pr.number} {pr.title}</span>
        {repo && <span className="shrink-0 font-mono text-[10px] text-ink-faint">{repo}</span>}
        <PrAuthor pr={pr} size={16} />
        <PrStatePill pr={pr} />
      </div>
      {pr.head && pr.base && <div className="flex flex-row items-center gap-1.5 pl-[21px] font-mono text-[10.5px] text-ink-faint">
        <BranchIcon size={11} />
        <span className="min-w-0 truncate">{pr.head} → {pr.base}</span>
        {pr.additions !== undefined && <span className="ml-auto text-live">+{pr.additions}</span>}
        {pr.deletions !== undefined && <span className="text-blocked">−{pr.deletions}</span>}
      </div>}
      {pr.checks.length > 0 && (
        <div className="mt-1 flex flex-col">
          {pr.checks.map((c, i) => (
            <div key={`${c.name}:${i}`} className="flex flex-row items-center gap-2 border-t border-line py-1 text-[11.5px]">
              <ForkState state={c.state === "skipped" ? "idle" : c.state} />
              <span className={`min-w-0 flex-1 truncate ${c.state === "skipped" ? "text-ink-faint" : "text-ink-soft"}`}>{c.name}</span>
              <span className="font-mono text-[10.5px] text-ink-faint">{c.state === "skipped" ? "skipped" : checkDuration(c)}</span>
            </div>
          ))}
        </div>
      )}
      <div className="mt-1 flex flex-row gap-1.5">
        <Button size="sm" variant="outline" onClick={() => void openInBrowser(pr.url)}>{`Open on ${forgeName(pr.url)}`}</Button>
        {pr.head && <Button size="sm" variant="ghost" onClick={() => void navigator.clipboard?.writeText(pr.head)}>Copy branch</Button>}
      </div>
    </div>
  );
}

const PR_FILTERS = ["all", "open", "draft", "merged", "closed"] as const;
type PrFilter = typeof PR_FILTERS[number];
const PR_FILTER_CODEC = enumCodec(PR_FILTERS);
const prState = (pr: ToolPr): Exclude<PrFilter, "all"> | "unknown" =>
  pr.draft && pr.state === "OPEN" ? "draft" : pr.state === "MERGED" ? "merged" : pr.state === "CLOSED" ? "closed" : pr.state === "OPEN" ? "open" : "unknown";

// a PR's state in its color, as the link preview shows it: open green, draft grey, merged purple, closed red
function PrStatePill({ pr }: { pr: ToolPr }) {
  const state = prState(pr);
  if (state === "unknown") return null;
  const color = PR_STATE_COLOR[state];
  return <Pill style={{ color, borderColor: color }}>{state}</Pill>;
}

// the PR author's avatar, or the login's initial for a bot or when the image can't load
function PrAuthor({ pr, size }: { pr: ToolPr; size: number }) {
  const a = pr.author;
  if (!a) return null;
  const name = a.login.replace(/^app\//, "");
  return (
    <span title={`by ${name}`} className="flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-chipline text-[9px] font-semibold text-ink-soft" style={{ width: size, height: size }}>
      {a.avatar ? <img src={a.avatar} alt={name.charAt(0).toUpperCase()} className="rounded-full object-cover" style={{ width: size, height: size }} /> : name.charAt(0).toUpperCase()}
    </span>
  );
}

// one chip per state the PRs are in, with its count; a click shows only that state, again shows them all
function PrFilters({ prs, filter, onFilter }: { prs: ToolPr[]; filter: PrFilter; onFilter: (f: PrFilter) => void }) {
  const count = (f: PrFilter) => f === "all" ? prs.length : prs.filter((p) => prState(p) === f).length;
  return (
    <div className="flex flex-row flex-wrap items-center gap-1 px-1 pb-2 text-[10.5px]">
      {PR_FILTERS.filter((f) => count(f) > 0).map((f) => (
        <button
          key={f}
          id={`pr-filter-${f}`}
          type="button"
          onClick={() => onFilter(filter === f ? "all" : f)}
          className={`flex flex-row items-center gap-1 rounded-full border px-1.5 leading-[18px] ${
            filter === f ? "border-ink-faint bg-tab-active text-ink" : "border-chipline text-ink-soft hover:text-ink"
          }`}
        >
          {f !== "all" && <span className="size-[6px] rounded-full" style={{ backgroundColor: PR_STATE_COLOR[f] }} />}
          <span>{f}</span>
          <span className="font-semibold text-ink">{count(f)}</span>
        </button>
      ))}
    </div>
  );
}

const forgeName = (url: string) => isGitLab(url) ? "GitLab" : url.includes("github.") ? "GitHub" : "the forge";

// a PR on one line, its failing or running checks under it; a click opens it in the browser
function PrRow({ pr, repo }: { pr: ToolPr; repo?: string | null }) {
  const open = pr.checks.filter((c) => c.state === "failed" || c.state === "running");
  const passed = pr.checks.filter((c) => c.state === "done" || c.state === "skipped").length;
  return (
    <div
      className="flex cursor-pointer flex-col gap-0.5 rounded-md border border-line bg-panel px-2 py-1.5 hover:bg-hover"
      title={pr.head && pr.base ? `${pr.head} → ${pr.base} · open on ${forgeName(pr.url)}` : pr.url}
      onClick={() => void openInBrowser(pr.url)}
    >
      <div className="flex flex-row items-center gap-1.5 text-[12px]">
        <ForgeMark url={pr.url} size={12} />
        <span className="shrink-0 font-mono text-[11px] text-ink-soft">#{pr.number}</span>
        <span className="min-w-0 flex-1 truncate text-ink">{pr.title}</span>
        {repo && <span className="shrink-0 font-mono text-[10px] text-ink-faint">{repo}</span>}
        <PrAuthor pr={pr} size={14} />
        <PrStatePill pr={pr} />
        {pr.checks.length > 0 && <span className={`shrink-0 font-mono text-[10.5px] ${ciTone(pr)}`}>{passed}/{pr.checks.length}</span>}
      </div>
      {open.map((c, i) => (
        <div key={`${c.name}:${i}`} className="flex flex-row items-center gap-1.5 pl-[18px] text-[11px]">
          <ForkState state={c.state} />
          <span className="min-w-0 flex-1 truncate text-ink-soft">{c.name}</span>
        </div>
      ))}
    </div>
  );
}

function SessionBody({ x, cwd, pr }: { x: ToolSession; cwd: string | null; pr: BranchPr | null }) {
  const rows: [string, string | null][] = [
    ["Card", x.card?.title ?? null],
    ["Folder", cwd?.replace(/^\/home\/[^/]+|^\/Users\/[^/]+/, "~") ?? null],
    ["Branch", pr?.head ?? x.card?.branch ?? null],
    ["Model", x.model ?? null],
    ["Account", x.agent === "claude" ? (x.account?.split("/").pop() ?? "default") : null],
    ["Context", x.context ? contextLabel(x.context) : null],
    ["Memory", x.rss ? fmtMem(x.rss) : null],
    ["Started", x.started_at ? `${clock(x.started_at)} · ${ago(x.started_at)} ago` : null],
  ];
  return (
    <div className="flex flex-col gap-1.5">
      {rows.filter(([, v]) => v).map(([k, v]) => (
        <div key={k} className="flex flex-row items-baseline gap-2 px-1 text-[11.5px]">
          <span className="w-16 shrink-0 text-ink-faint">{k}</span>
          <span className="min-w-0 flex-1 font-mono text-[11px] text-ink-soft [overflow-wrap:anywhere]">{v}</span>
        </div>
      ))}
      {x.conversation?.changes}
    </div>
  );
}

// where and how the agent runs: folder, branch, model, account, context, memory, start
export function SessionPanel({ x, cwd, pr, footer, onClose }: { x: ToolSession; cwd: string | null; pr: BranchPr | null; footer?: ReactNode; onClose: () => void }) {
  return (
    <ToolWindow label="Session" title="Session" x={x} footer={footer} onClose={onClose}>
      <SessionBody x={x} cwd={cwd} pr={pr} />
    </ToolWindow>
  );
}

type AllSectionId = "followups" | "runs" | "pr" | "session";
const WORK_SECTIONS = ["followups", "runs", "pr"] as const;

// one collapsible section inside AllPanel: active ones open by default, empty ones fold to one muted header line
function AllSection({ id, title, icon, active, open, onToggle, count, inlineExtra, actions, first, children }: {
  id: AllSectionId;
  title: string;
  icon: ReactNode;
  active: boolean;
  open: boolean;
  onToggle: () => void;
  count?: ReactNode;
  inlineExtra?: ReactNode;
  actions?: ReactNode;
  first: boolean;
  children: ReactNode;
}) {
  return (
    <div className={`flex flex-col ${first ? "" : "mt-1 border-t border-line pt-1"}`}>
      <div className={`flex flex-row items-center gap-1 ${active ? "py-1" : "py-0.5"}`}>
        <button
          type="button"
          id={`all-section-${id}`}
          aria-expanded={open}
          onClick={onToggle}
          className={`flex flex-row items-center gap-1.5 rounded px-1 py-0.5 text-left hover:bg-hover ${
            inlineExtra ? "" : "min-w-0 flex-1"
          } ${active ? "text-ink-soft hover:text-ink" : "text-ink-faint hover:text-ink-muted"}`}
        >
          <span className="w-[10px] shrink-0 text-[9px] text-ink-faint">{open ? "▾" : "▸"}</span>
          {icon}
          <span className={`text-[11px] font-medium ${active ? "text-ink-soft" : "text-ink-faint"}`}>{title}</span>
          {count}
        </button>
        {inlineExtra}
        {inlineExtra && <button type="button" aria-label={`Toggle ${title}`} onClick={onToggle} className="h-5 min-w-0 flex-1" />}
        {actions}
      </div>
      {open && <div className="flex flex-col pb-1 pt-1">{children}</div>}
    </div>
  );
}

// Follow-ups, Runs, PR & CI and Session in one view: active sections open on top, empty ones folded to one muted line
export function AllPanel({ x, cwd, pr, waiting, onClose }: {
  x: ToolSession; cwd: string | null; pr: BranchPr | null; waiting: (s: TermSession) => boolean; onClose: () => void;
}) {
  const fu = useFollowUpData(x, waiting);
  const runs = useRunsData(x);
  const prs = usePrData(x, pr);
  const [compact, setCompact] = useLocalStorage("trame:allPrCompact", true, BOOL_CODEC);
  const [filter, setFilter] = useLocalStorage<PrFilter>("trame:prFilter", "all", PR_FILTER_CODEC);
  const [toggled, setToggled] = useState<Partial<Record<AllSectionId, boolean>>>({});

  const active = {
    followups: fu.open.length > 0,
    runs: runs.runs.length > 0,
    pr: prs.all.length > 0,
    session: true,
  };
  const order: AllSectionId[] = [
    ...WORK_SECTIONS.filter((s) => active[s]),
    "session",
    ...WORK_SECTIONS.filter((s) => !active[s]),
  ];
  const isOpen = (id: AllSectionId) => toggled[id] ?? active[id];
  const toggle = (id: AllSectionId) => setToggled((prev) => ({ ...prev, [id]: !(prev[id] ?? active[id]) }));

  const section = (id: AllSectionId, first: boolean) => {
    const open = isOpen(id);
    if (id === "followups") {
      const hasAny = fu.done.length + fu.open.length > 0;
      return (
        <AllSection
          key={id}
          id={id}
          title="Follow-ups"
          icon={<ChecklistIcon size={12} />}
          active={active.followups}
          open={open}
          onToggle={() => toggle(id)}
          count={!hasAny && <span className="font-mono text-[10px] text-ink-faint">0</span>}
          inlineExtra={hasAny && <FollowProgress done={fu.done} open={fu.open} />}
          first={first}
        >
          <FollowUpsBody x={x} done={fu.done} open={fu.open} from={fu.from} fork={fu.fork} />
        </AllSection>
      );
    }
    if (id === "runs") {
      return (
        <AllSection
          key={id}
          id={id}
          title="Runs"
          icon={<RunsIcon size={12} />}
          active={active.runs}
          open={open}
          onToggle={() => toggle(id)}
          count={runs.live.length > 0
            ? <Pill tone="live">{runs.live.length} live</Pill>
            : <span className="font-mono text-[10px] text-ink-faint">{runs.runs.length}</span>}
          first={first}
        >
          <RunsBody runs={runs.runs} live={runs.live} ended={runs.ended} />
        </AllSection>
      );
    }
    if (id === "pr") {
      return (
        <AllSection
          key={id}
          id={id}
          title="PR & CI"
          icon={<PrIcon size={12} />}
          active={active.pr}
          open={open}
          onToggle={() => toggle(id)}
          count={pr && pr.checks.length > 0
            ? <Pill tone={prs.tone}>{`CI ${prs.passed}/${pr.checks.length}`}</Pill>
            : <span className="font-mono text-[10px] text-ink-faint">{prs.all.length}</span>}
          actions={open && prs.all.length > 0 && <PrCompactToggle id="all-pr-compact" compact={compact} onToggle={() => setCompact(!compact)} />}
          first={first}
        >
          <PrBody pr={pr} linked={prs.linked} all={prs.all} compact={compact} filter={filter} onFilter={setFilter} hideMissingBranch />
        </AllSection>
      );
    }
    return (
      <AllSection
        key={id}
        id={id}
        title="Session"
        icon={<FolderIcon size={12} />}
        active={active.session}
        open={open}
        onToggle={() => toggle(id)}
        first={first}
      >
        <SessionBody x={x} cwd={cwd} pr={pr} />
      </AllSection>
    );
  };

  return (
    <ToolWindow label="All" title="All" x={x} onClose={onClose}>
      <div className="flex flex-col">{order.map((id, i) => section(id, i === 0))}</div>
    </ToolWindow>
  );
}
