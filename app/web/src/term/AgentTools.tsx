import { type ReactNode, useEffect, useState } from "react";
import { AgentIcon, useAgents } from "../agents/agents";
import { type BranchPr, branchPr, openInBrowser, type PrCheck } from "../api";
import { keysOf, showCombo } from "../app/keymap";
import { BranchIcon, CloseIcon, PinIcon, PrIcon } from "../ui/icons";
import { Button, CountBadge, FIELD_LABEL, fmtMem, IconButton, Pill } from "../ui/ui";
import { type FollowUp, followUpsOf, startFollowUp, useFollowStarted } from "./follow-ups";
import { forkCommand } from "./shell-quote";
import { liveCwd, revealTerminal, sessionLabel, type TermSession, useTermDock, useTermSessions } from "./term-api";
import { AdviceCard, ForkCard, SubagentCard, WorkerCard } from "./ChildCard";
import { runsBySession, usePolledRuns } from "./children";
import { ADVISOR_HARNESS, ForkState } from "./TermCards";
import { FollowBar } from "./FollowBar";

// the tool windows of the Terminals view's right stripe
export const TOOLS = ["followups", "runs", "pr", "card", "session"] as const;
export type Tool = typeof TOOLS[number];
// badge: a count on the button (tone: its colours); dot: a state on its corner (a bg- class)
export type ToolButton = { id: Tool; label: string; icon: ReactNode; badge?: number; tone?: string; dot?: string };

// PyCharm-style stripe on the right edge: one button per tool window, a second click hides it; the pin keeps the
// window docked beside the terminal (else it docks on a wide window only); `foot` sits at the bottom
export function ToolStripe({ tools, open, onOpen, pinned, onPinned, foot }: {
  tools: ToolButton[];
  open: Tool | null;
  onOpen: (tool: Tool | null) => void;
  pinned: boolean;
  onPinned: (pinned: boolean) => void;
  foot?: ReactNode;
}) {
  return (
    <nav aria-label="Tool windows" className="flex w-8 shrink-0 flex-col items-center gap-1 border-l border-line bg-sidebar py-2">
      {tools.map((t) => (
        <IconButton
          key={t.id}
          tone={open === t.id ? undefined : "close"}
          title={`${open === t.id ? "hide" : "show"} ${t.label}`}
          aria-label={t.label}
          aria-pressed={open === t.id}
          onClick={() => onOpen(open === t.id ? null : t.id)}
          className={`relative grid h-7 w-7 place-items-center rounded-md ${open === t.id ? "bg-active-row text-ink" : ""}`}
        >
          {t.icon}
          {!!t.badge && <CountBadge n={t.badge} size="sm" tone={t.tone ?? "bg-copper/25 text-copper"} />}
          {t.dot && <span className={`absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full ring-2 ring-sidebar ${t.dot}`} />}
        </IconButton>
      ))}
      <div className="flex-1" />
      <IconButton
        tone={pinned ? undefined : "close"}
        title={pinned ? "dock the panel only on a wide window" : "keep the panel docked beside the terminal"}
        aria-label="Keep the panel docked"
        aria-pressed={pinned}
        onClick={() => onPinned(!pinned)}
        className={`grid h-7 w-7 place-items-center rounded-md ${pinned ? "text-copper hover:bg-hover" : ""}`}
      >
        <PinIcon size={12} />
      </IconButton>
      {foot}
    </nav>
  );
}

// the window is wide enough to dock a tool window beside the terminal without squeezing it
export function useWide(px = 1360) {
  const query = `(min-width: ${px}px)`;
  const [wide, setWide] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const m = matchMedia(query);
    const on = () => setWide(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, [query]);
  return wide;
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
  const [pr, setPr] = useState<BranchPr | null>(null);
  useEffect(() => {
    setPr(null);
    if (!cwd) return;
    let gone = false;
    const load = () => !document.hidden && branchPr(cwd).then((p) => !gone && setPr(p));
    load();
    const t = setInterval(load, 60_000);
    return () => {
      gone = true;
      clearInterval(t);
    };
  }, [cwd]);
  return pr;
}

// how full the agent's context window is, as a ring; windows past 200k tokens are the 1M ones
export function ContextRing({ tokens }: { tokens: number }) {
  const window = tokens > 200_000 ? 1_000_000 : 200_000;
  const pct = Math.min(100, Math.round((tokens / window) * 100));
  const r = 10, c = 2 * Math.PI * r;
  return (
    <span title={`context: ${Math.round(tokens / 1000)}k of ${window / 1000}k tokens (${pct}%)`} className="relative grid h-7 w-7 place-items-center">
      <svg viewBox="0 0 24 24" aria-hidden="true" className="absolute inset-0 h-7 w-7 -rotate-90">
        <circle cx="12" cy="12" r={r} fill="none" strokeWidth="2.2" className="stroke-line" />
        <circle cx="12" cy="12" r={r} fill="none" strokeWidth="2.2" strokeLinecap="round" className={pct > 80 ? "stroke-wait" : "stroke-copper"} strokeDasharray={`${(c * pct) / 100} ${c}`} />
      </svg>
      <span className="font-mono text-[8.5px] text-ink-soft">{pct}</span>
    </span>
  );
}

// a tool window's frame: title, count, the agent it is about, its keys, close; Esc in it closes it
export function ToolWindow({ label, title, count, x, footer, onClose, children }: {
  label: string;
  title: string;
  count?: ReactNode;
  x: TermSession;
  footer?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <aside
      aria-label={label}
      onKeyDown={(e) => e.key === "Escape" && onClose()}
      className="flex h-full w-[340px] shrink-0 flex-col border-l border-line bg-sidebar"
    >
      <header className="flex h-9 shrink-0 items-center gap-2 border-b border-line pl-3 pr-1.5 text-[12px]">
        <span className="font-medium text-ink">{title}</span>
        {count}
        <span className="min-w-0 flex-1 truncate text-ink-faint" title={sessionLabel(x)}>{sessionLabel(x)}</span>
        <span className="font-mono text-[10px] text-ink-faint">{showCombo(keysOf("app.details")[0] ?? "")}</span>
        <IconButton tone="close" className="grid h-6 w-6 place-items-center rounded-md hover:bg-hover" title="hide (Esc)" aria-label={`Hide ${label}`} onClick={onClose}>
          <CloseIcon size={12} />
        </IconButton>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">{children}</div>
      {footer && <footer className="flex shrink-0 items-center gap-2 border-t border-line px-3 py-2 font-mono text-[10.5px] text-ink-faint">{footer}</footer>}
    </aside>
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
export const ciState = (pr: BranchPr) =>
  pr.checks.some((c) => c.state === "failed") ? "failed" : pr.checks.some((c) => c.state === "running") ? "running" : pr.checks.length ? "done" : null;
const ciTone = (pr: BranchPr) => ({ failed: "text-blocked", running: "text-wait", done: "text-live" })[ciState(pr) ?? "done"];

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

// the open follow-ups of `x`'s last reply in full, each starting an agent on it or showing the one started
export function FollowUpsPanel({ x, footer, onClose }: { x: TermSession; footer?: ReactNode; onClose: () => void }) {
  const { terms } = useTermDock();
  const sessions = useTermSessions();
  const started = useFollowStarted();
  const { live } = useAgents();
  const byCard = new Map(live.map((l) => [l.a.session_id, l]));
  const waiting = (s: TermSession) => !!s.waiting || byCard.get(terms[s.term]?.card ?? "")?.state === "waiting";
  const fu = followUpsOf(x, started, terms, sessions, waiting);
  // done: the ones its last reply dropped (see follow_ups_done) and the ones whose agent finished; listed on the header's hover
  const done = [...(x.follow_ups_done ?? []), ...fu.filter((f) => f.state === "done").map((f) => f.item)];
  const open = fu.filter((f) => f.state !== "done");
  const from = terms[x.term];
  const fork = !!forkCommand(x);
  return (
    <ToolWindow
      label="Follow-ups"
      title="Follow-ups"
      count={done.length + open.length > 0 && <FollowProgress done={done} open={open} />}
      x={x}
      footer={footer}
      onClose={onClose}
    >
      {!open.length
        ? (
          <p className="px-1 py-2 text-[12px] text-ink-muted">
            {done.length ? "Nothing left to do." : x.busy ? "Working. Its last reply listed no follow-ups." : "Its last reply listed no follow-ups."}
          </p>
        )
        : (
          <>
            {x.busy && <p className="px-1 pb-2 text-[11.5px] text-ink-faint">From its previous reply, while it works on a new turn.</p>}
            <ul className="flex flex-col gap-1.5">
              {open.map(({ item, state, term }) => (
                <li key={item}>
                  <FollowUpRow
                    item={item}
                    state={state}
                    started={!!term}
                    fork={fork}
                    onClick={() => void (term ? revealTerminal(term) : startFollowUp(x, item, { cwd: from?.cwd, card: from?.card, project: from?.project }))}
                  />
                </li>
              ))}
            </ul>
          </>
        )}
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
    <span className="relative" onMouseEnter={() => setShown(true)} onMouseLeave={() => setShown(false)}>
      <button
        type="button"
        aria-label={counts}
        aria-expanded={shown}
        onClick={() => setShown(!shown)}
        onFocus={() => setShown(true)}
        onBlur={() => setShown(false)}
        className="flex items-center gap-1.5 rounded px-1 py-0.5 hover:bg-hover"
      >
        <FollowBar fu={all} />
        <span className="font-mono text-[10px] text-ink-faint">{done.length}/{all.length}</span>
      </button>
      {shown && (
        <div role="tooltip" className="absolute left-0 top-full z-20 mt-1 w-60 rounded-md border border-line bg-panel p-2 shadow-lg">
          <div className={`text-[11.5px] text-ink-soft ${done.length ? "pb-1" : ""}`}>{counts}</div>
          {done.length > 0 && (
            <ul className="flex flex-col">
              {done.map((item, i) => (
                <li key={i} className="flex items-start gap-2 py-0.5">
                  <span className="mt-[3px]"><ForkState state="done" /></span>
                  <span className="text-[12px] leading-[1.4] text-ink-faint line-through">{item}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </span>
  );
}

// one follow-up: its text and progress; a click starts an agent on it (a `fork` of the agent's conversation), or shows the one `started`
export function FollowUpRow(
  { item, state, started, fork = false, onClick }: { item: string; state: FollowUp["state"]; started: boolean; fork?: boolean; onClick: () => void },
) {
  return (
    <button
      type="button"
      disabled={state === "done"}
      title={started ? "show the agent on it" : state === "done" ? undefined : fork ? "fork this conversation to work on it" : "start an agent on it"}
      onClick={onClick}
      className={`group/fu flex w-full items-start gap-2 rounded-md border px-2.5 py-2 text-left ${
        state === "done"
          ? "border-transparent"
          : state === "waiting"
          ? "border-wait/45 bg-panel hover:bg-hover"
          : "border-line bg-panel hover:bg-hover"
      }`}
    >
      <span className="mt-[3px] flex h-3 w-3 shrink-0 items-center justify-center">
        {state === "todo"
          ? <span aria-hidden="true" className="h-[9px] w-[9px] rounded-[2px] border border-current text-ink-faint" />
          : <ForkState state={state === "started" ? "idle" : state} />}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className={`text-[12.5px] leading-[1.4] ${state === "done" ? "text-ink-faint line-through" : "text-ink"}`}>{item}</span>
        <span className={`text-[11px] ${STATE_TONE[state]}`}>{STATE_LABEL[state]}</span>
      </span>
      {state !== "done" && (
        <span className="mt-px shrink-0 text-[11px] text-copper opacity-70 group-hover/fu:opacity-100">
          {started ? "show ▸" : fork ? "fork ▸" : "start ▸"}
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
type Run = { key: string; state: string; agent: string; name: string; kind: string; at: number | null; live: boolean; card: () => ReactNode };

// the agent's runs (subagents, forks, workers, /advices), running ones first; a click shows its hover card's details in place
export function RunsPanel({ x, footer, onClose }: { x: TermSession; footer?: ReactNode; onClose: () => void }) {
  const r = runsBySession(usePolledRuns(x.agent === "claude" ? [x.id] : []), [x]).get(x.id);
  const [shown, setShown] = useState<string | null>(null);
  const parent = sessionLabel(x);
  const runs: Run[] = [
    ...(r?.forks ?? []).map((f): Run => {
      const state = f.state === "blocked" ? "waiting" : f.state === "done" ? "done" : "running";
      return { key: `fork:${f.id}`, state, agent: "claude", name: f.name ?? f.intent ?? "fork", kind: "fork", at: f.updated_at ? Date.parse(f.updated_at) : null, live: state !== "done",
        card: () => <ForkCard f={f} parent={parent} label={f.name ?? "fork"} state={<ForkState state={state} />} pinned={false} inline /> };
    }),
    ...(x.workers ?? []).map((w): Run => ({
      key: `worker:${w.pid}`, state: "running", agent: w.agent, name: w.prompt ?? `${w.agent} exec`, kind: "worker", at: w.started_at, live: true,
      card: () => <WorkerCard w={w} parent={parent} state={<ForkState state="running" />} pinned={false} inline />,
    })),
    ...(r?.subs ?? []).map((a): Run => ({
      key: `sub:${a.id}`, state: a.done ? "done" : "running", agent: "claude", name: a.description ?? a.kind ?? "subagent", kind: "subagent", at: a.started_at, live: !a.done,
      card: () => <SubagentCard a={a} parent={parent} state={<ForkState state={a.done ? "done" : "running"} />} pinned={false} inline />,
    })),
    ...(r?.advices ?? []).map((a): Run => {
      const state = !a.done ? "running" : a.advisors.some((v) => v.status === "failed") ? "failed" : "done";
      const harness = (n: string) => ADVISOR_HARNESS[n] ?? n;
      return { key: `advice:${a.run}`, state, agent: harness(a.advisors[0]?.name ?? "claude"), name: a.question.split("\n")[0], kind: "advices", at: a.asked_at, live: !a.done,
        card: () => <AdviceCard a={a} parent={parent} state={<ForkState state={state} />} pinned={false} harness={harness} inline /> };
    }),
  ];
  const live = runs.filter((u) => u.live);
  const ended = runs.filter((u) => !u.live);
  const row = (u: Run) => (
    <div key={u.key} className={`rounded-md ${shown === u.key ? "border border-line bg-panel" : ""}`}>
      <button
        type="button"
        aria-expanded={shown === u.key}
        onClick={() => setShown(shown === u.key ? null : u.key)}
        className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] ${shown === u.key ? "text-ink" : "text-ink-soft hover:bg-hover"}`}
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
    <ToolWindow label="Runs" title="Runs" count={live.length > 0 && <Pill tone="live">{live.length} live</Pill>} x={x} footer={footer} onClose={onClose}>
      {!runs.length && <p className="px-1 py-2 text-[12px] text-ink-muted">No subagent, fork, worker or /advices run.</p>}
      {live.length > 0 && <div className={`px-1 pb-1 uppercase ${FIELD_LABEL}`}>Running</div>}
      <div className="flex flex-col gap-0.5">{live.map(row)}</div>
      {ended.length > 0 && <div className={`px-1 pb-1 pt-3 uppercase ${FIELD_LABEL}`}>Finished</div>}
      <div className="flex flex-col gap-0.5">{ended.map(row)}</div>
    </ToolWindow>
  );
}

// the PR of the agent's branch and its CI checks
export function PrPanel({ x, pr, onClose }: { x: TermSession; pr: BranchPr | null; onClose: () => void }) {
  const passed = pr?.checks.filter((c) => c.state === "done" || c.state === "skipped").length ?? 0;
  const tone = pr ? ({ failed: "bad", running: "wait", done: "live" } as const)[ciState(pr) ?? "done"] : "plain";
  const dur = (c: PrCheck) =>
    c.state === "running" ? (c.started ? `running · ${ago(c.started)}` : "running") : c.seconds !== null ? `${Math.floor(c.seconds / 60)}m ${String(c.seconds % 60).padStart(2, "0")}s` : "";
  return (
    <ToolWindow label="PR and CI" title="PR & CI" count={pr && pr.checks.length > 0 && <Pill tone={tone}>{`CI ${passed}/${pr.checks.length}`}</Pill>} x={x} onClose={onClose}>
      {!pr
        ? <p className="px-1 py-2 text-[12px] text-ink-muted">No pull request for this agent's branch.</p>
        : (
          <div className="flex flex-col gap-1.5 rounded-md border border-line bg-panel p-2.5">
            <div className="flex items-start gap-2 text-[12px]">
              <span className="mt-px"><PrIcon size={13} /></span>
              <span className="min-w-0 flex-1 font-medium text-ink">#{pr.number} {pr.title}</span>
              {(pr.draft || pr.state !== "OPEN") && <Pill>{pr.draft ? "draft" : pr.state.toLowerCase()}</Pill>}
            </div>
            <div className="flex items-center gap-1.5 pl-[21px] font-mono text-[10.5px] text-ink-faint">
              <BranchIcon size={11} />
              <span className="min-w-0 truncate">{pr.head} → {pr.base}</span>
              <span className="ml-auto text-live">+{pr.additions}</span>
              <span className="text-blocked">−{pr.deletions}</span>
            </div>
            {pr.checks.length > 0 && (
              <div className="mt-1 flex flex-col">
                {pr.checks.map((c, i) => (
                  <div key={`${c.name}:${i}`} className="flex items-center gap-2 border-t border-line py-1 text-[11.5px]">
                    <ForkState state={c.state === "skipped" ? "idle" : c.state} />
                    <span className={`min-w-0 flex-1 truncate ${c.state === "skipped" ? "text-ink-faint" : "text-ink-soft"}`}>{c.name}</span>
                    <span className="font-mono text-[10.5px] text-ink-faint">{c.state === "skipped" ? "skipped" : dur(c)}</span>
                  </div>
                ))}
              </div>
            )}
            <div className="mt-1 flex gap-1.5">
              <Button size="sm" variant="outline" onClick={() => void openInBrowser(pr.url)}>Open on GitHub</Button>
              <Button size="sm" variant="ghost" onClick={() => void navigator.clipboard?.writeText(pr.head)}>Copy branch</Button>
            </div>
          </div>
        )}
    </ToolWindow>
  );
}

// where and how the agent runs: folder, branch, model, account, context, memory, start
export function SessionPanel({ x, cwd, pr, footer, onClose }: { x: TermSession; cwd: string | null; pr: BranchPr | null; footer?: ReactNode; onClose: () => void }) {
  const rows: [string, string | null][] = [
    ["Folder", cwd?.replace(/^\/home\/[^/]+|^\/Users\/[^/]+/, "~") ?? null],
    ["Branch", pr?.head ?? null],
    ["Model", x.model ?? null],
    ["Account", x.agent === "claude" ? (x.account?.split("/").pop() ?? "default") : null],
    ["Context", x.context ? `${Math.round(x.context / 1000)}k tokens` : null],
    ["Memory", x.rss ? fmtMem(x.rss) : null],
    ["Started", x.started_at ? `${new Date(x.started_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} · ${ago(x.started_at)} ago` : null],
  ];
  return (
    <ToolWindow label="Session" title="Session" x={x} footer={footer} onClose={onClose}>
      <div className="flex flex-col gap-1.5">
        {rows.filter(([, v]) => v).map(([k, v]) => (
          <div key={k} className="flex items-baseline gap-2 px-1 text-[11.5px]">
            <span className="w-16 shrink-0 text-ink-faint">{k}</span>
            <span className="min-w-0 flex-1 font-mono text-[11px] text-ink-soft [overflow-wrap:anywhere]">{v}</span>
          </div>
        ))}
      </div>
    </ToolWindow>
  );
}
