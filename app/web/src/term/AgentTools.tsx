import type { ReactNode } from "react";
import { useAgents } from "../agents/agents";
import { CloseIcon, PinIcon } from "../ui/icons";
import { IconButton } from "../ui/ui";
import { type FollowUp, followUpsOf, openCount, startFollowUp, useFollowStarted } from "./follow-ups";
import { revealTerminal, sessionLabel, type TermSession, useTermDock, useTermSessions } from "./term-api";
import { ForkState } from "./TermCards";

// the tool windows of the Terminals view's right stripe
export const TOOLS = ["card", "followups"] as const;
export type Tool = typeof TOOLS[number];
export type ToolButton = { id: Tool; label: string; icon: ReactNode; badge?: number };

// PyCharm-style stripe on the right edge: one button per tool window, a second click hides it
export function ToolStripe({ tools, open, onOpen, docked, onDocked }: {
  tools: ToolButton[];
  open: Tool | null;
  onOpen: (tool: Tool | null) => void;
  docked: boolean; // beside the terminal, else over it
  onDocked: (docked: boolean) => void;
}) {
  return (
    <nav aria-label="Tool windows" className="flex w-8 shrink-0 flex-col items-center gap-1 border-l border-line bg-sidebar py-2">
      {tools.map((t) => (
        <button
          key={t.id}
          type="button"
          title={`${open === t.id ? "hide" : "show"} ${t.label}`}
          aria-label={t.label}
          aria-pressed={open === t.id}
          onClick={() => onOpen(open === t.id ? null : t.id)}
          className={`relative grid h-7 w-7 place-items-center rounded-md ${
            open === t.id ? "bg-active-row text-ink" : "text-ink-muted hover:bg-hover hover:text-ink"
          }`}
        >
          {t.icon}
          {!!t.badge && (
            <span className="absolute right-0 top-0 min-w-[12px] rounded-full bg-copper px-[3px] text-center text-[8.5px] font-semibold leading-[12px] text-canvas">
              {t.badge}
            </span>
          )}
        </button>
      ))}
      <div className="flex-1" />
      <button
        type="button"
        title={docked ? "slide the panel over the terminal instead" : "dock the panel beside the terminal"}
        aria-label="Dock the panel beside the terminal"
        aria-pressed={docked}
        onClick={() => onDocked(!docked)}
        className={`grid h-7 w-7 place-items-center rounded-md hover:bg-hover ${docked ? "text-copper" : "text-ink-faint hover:text-ink"}`}
      >
        <PinIcon size={12} />
      </button>
    </nav>
  );
}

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
export function FollowUpsPanel({ x, onClose }: { x: TermSession; onClose: () => void }) {
  const { terms } = useTermDock();
  const sessions = useTermSessions();
  const started = useFollowStarted();
  const { live } = useAgents();
  const byCard = new Map(live.map((l) => [l.a.session_id, l]));
  const waiting = (s: TermSession) => !!s.waiting || byCard.get(terms[s.term]?.card ?? "")?.state === "waiting";
  const fu = followUpsOf(x, started, terms, sessions, waiting);
  const open = openCount(fu);
  const from = terms[x.term];
  return (
    <aside aria-label="Follow-ups" className="flex h-full w-[340px] shrink-0 flex-col border-l border-line bg-sidebar">
      <header className="flex h-9 shrink-0 items-center gap-2 border-b border-line pl-3 pr-1.5 text-[12px]">
        <span className="font-medium text-ink">Follow-ups</span>
        {open > 0 && <span className="rounded-full border border-copper/50 px-1.5 text-[11px] text-copper">{open} left</span>}
        <span className="min-w-0 flex-1 truncate text-ink-faint" title={sessionLabel(x)}>{sessionLabel(x)}</span>
        <IconButton tone="close" className="grid h-6 w-6 place-items-center rounded-md hover:bg-hover" title="hide" aria-label="Hide follow-ups" onClick={onClose}>
          <CloseIcon size={12} />
        </IconButton>
      </header>
      {!fu.length
        ? <p className="px-3 py-4 text-[12px] text-ink-muted">{x.busy ? "Working. Its last reply listed no follow-ups." : "Its last reply listed no follow-ups."}</p>
        : (
          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {x.busy && <p className="px-1 pb-2 text-[11.5px] text-ink-faint">From its previous reply, while it works on a new turn.</p>}
            <ul className="flex flex-col gap-1.5">
              {fu.map(({ item, state, term }) => (
                <li key={item}>
                  <button
                    type="button"
                    disabled={state === "done"}
                    title={term ? "show the agent on it" : state === "done" ? undefined : "start an agent on it"}
                    onClick={() => void (term ? revealTerminal(term) : startFollowUp(x, item, { cwd: from?.cwd, card: from?.card, project: from?.project }))}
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
                        {term ? "show ▸" : "start ▸"}
                      </span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
    </aside>
  );
}
