// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// The agent relay in the agents list: who waits on whom, and each agent's recent peers.
import { AgentIcon, MenuRow, Popover, SECTION_LABEL } from "./controls";
import { TermAge } from "./TermCards";
import { useEffect, useState } from "react";
import {
  agentLabel, DISMISSED_KEY, dismissMessage, otherAgents, type PeerLine, peerLines, relayAgentOf, type RelayAgent, type RelayGraph, type RelayLink,
  unreadFor,
} from "./relay-model";
import { useLocalStorage } from "./preferences";
import { deliverRelay, forwardRelay, useTermSessions } from "./term-api";

const RECENT_MS = 30 * 60_000;
const RESEND_MS = 60_000;
const STATE_TONE = { waiting: "text-wait", unread: "text-wait", sent: "text-ink-faint", read: "text-ink-faint", lost: "text-ink-faint", dismissed: "text-ink-faint" } as const;
const IDS_CODEC = {
  parse: (raw: string): string[] => {
    const ids: unknown = JSON.parse(raw);
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
  },
  stringify: (ids: string[]) => JSON.stringify(ids),
};

// the messages the user dismissed, and how to dismiss one more
export function useDismissed() {
  const [ids, setIds] = useLocalStorage<string[]>(DISMISSED_KEY, [], IDS_CODEC);
  return [ids, (id: string) => setIds((all) => dismissMessage(all, id))] as const;
}

const clientOf = (graph: RelayGraph, name: string) => graph.agents.find((a) => a.name === name)?.client ?? "";

// "↗ peer · waiting 40s": one link seen from the agent above it
function PeerRow({ graph, line, onOpen }: { graph: RelayGraph; line: PeerLine; onOpen: (link: string) => void }) {
  const verb = line.state === "read" ? `${line.link.messages.length} msg` : line.state === "lost" ? "not read" : line.state;
  return (
    <button
      type="button"
      id={`relay-peer-${line.link.key}`}
      className="flex w-full flex-row items-center gap-1.5 rounded py-0.5 pl-6 pr-2 text-left text-[11px] text-ink-muted hover:bg-hover"
      title={`${line.dir === "out" ? "sent to" : "from"} ${line.peer}: ${line.link.last.body.slice(0, 200)}`}
      onClick={() => onOpen(line.link.key)}
    >
      <span className="w-3 shrink-0 text-center text-ink-faint">{line.dir === "out" ? "↗" : "↙"}</span>
      <AgentIcon a={{ harness: clientOf(graph, line.peer), icon: null }} size={11} />
      <span className="min-w-0 flex-1 truncate">{agentLabel(line.peer)}</span>
      <span className={`shrink-0 tabular-nums ${STATE_TONE[line.state]}`}>
        {verb} <TermAge since={line.link.last.at} />
      </span>
    </button>
  );
}

// under an agent's row: its links that need attention or moved in the last half hour
export function RelayPeers(
  { graph, links, dismissed, term, session, onOpen }: {
    graph: RelayGraph;
    links: RelayLink[];
    dismissed: readonly string[];
    term: string;
    session: string;
    onOpen: (link: string) => void;
  },
) {
  const me = relayAgentOf(graph, term, session);
  if (!me) return null;
  const lines = peerLines(links, me.name, Date.now(), RECENT_MS);
  const mail = unreadFor(graph, me.name, dismissed);
  if (!lines.length && !mail.count) return null;
  return (
    <div className="flex flex-col pb-0.5" aria-label={`relay links of ${me.name}`}>
      {mail.count > 0 && mail.since !== null && <MailRow term={term} count={mail.count} senders={mail.senders} since={mail.since} />}
      {lines.map((line) => <PeerRow key={line.link.key} graph={graph} line={line} onOpen={onOpen} />)}
    </div>
  );
}

// "✉ 2 waiting · Deliver": unread relay mail; Deliver types the notice into the agent, only on this click
function MailRow({ term, count, senders, since }: { term: string; count: number; senders: string[]; since: number }) {
  const [state, setState] = useState<"idle" | "sending" | "sent" | "failed">("idle");
  // the row stays until the agent reads its inbox: Deliver comes back after a minute, or with newer mail
  useEffect(() => {
    if (state !== "sent") return;
    const timer = setTimeout(() => setState("idle"), RESEND_MS);
    return () => clearTimeout(timer);
  }, [state]);
  useEffect(() => setState("idle"), [count]);
  return (
    <div
      id={`relay-mail-${term}`}
      className="flex w-full flex-row items-center gap-1.5 py-0.5 pl-6 pr-2 text-[11px] text-wait"
      title={state === "sent"
        ? "typed into the agent: this goes away once it reads its relay inbox"
        : `unread from ${senders.join(", ")}: Deliver types a line asking the agent to read its relay inbox`}
    >
      <span className="w-3 shrink-0 text-center">✉</span>
      <span className="min-w-0 flex-1 truncate tabular-nums">
        {count} waiting <TermAge since={since} />
      </span>
      <button
        type="button"
        id={`relay-deliver-${term}`}
        disabled={state === "sending" || state === "sent"}
        className="shrink-0 rounded border border-wait/40 px-1.5 hover:bg-wait/10 disabled:opacity-60"
        onClick={() => {
          setState("sending");
          deliverRelay(term).then(() => setState("sent"), () => setState("failed"));
        }}
      >
        {state === "failed" ? "Retry" : state === "sending" ? "Sending…" : state === "sent" ? "✓ Sent" : "Deliver"}
      </button>
    </div>
  );
}

// on a question nobody answers: drop the alert, or ask another running agent instead
export function QuestionActions({ graph, link, onDismiss }: { graph: RelayGraph; link: RelayLink; onDismiss: (message: string) => void }) {
  const sessions = useTermSessions();
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null);
  const [state, setState] = useState<{ busy?: boolean; error?: string }>({});
  const message = link.last;
  const others = otherAgents(graph, message);
  const label = (a: RelayAgent) => agentLabel(a.name, sessions.find((s) => s.term === a.term && s.id === a.session));
  const send = (to: RelayAgent) => {
    setPoint(null);
    setState({ busy: true });
    forwardRelay(message.id, to.name).then(() => onDismiss(message.id), (e: Error) => setState({ error: e.message }));
  };
  const button = "shrink-0 rounded border border-wait/40 px-1.5 text-[11px] text-wait hover:bg-wait/10 disabled:opacity-60";
  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex flex-row items-center gap-1.5">
        <button type="button" id={`relay-dismiss-${message.id}`} className={button} disabled={state.busy}
          title="stop showing this question; it stays in the agent's inbox" onClick={() => onDismiss(message.id)}>
          Dismiss
        </button>
        {others.length > 0 && (
          <button type="button" id={`relay-send-to-${message.id}`} className={button} disabled={state.busy}
            title={`ask another running agent; ${agentLabel(message.from)} gets its answer`}
            onClick={(e) => setPoint({ x: e.clientX, y: e.clientY })}>
            {state.busy ? "Sending…" : "Send to…"}
          </button>
        )}
      </div>
      {state.error && <span className="text-[11px] text-blocked">{state.error}</span>}
      {point && (
        <Popover point={point} onClose={() => setPoint(null)} className="w-60">
          {others.map((a) => (
            <MenuRow key={a.name} id={`relay-target-${a.name}`} title={a.cwd ?? a.name} onClick={() => send(a)}>
              <AgentIcon a={{ harness: a.client ?? "", icon: null }} size={13} />
              <span className="min-w-0 flex-1 truncate">{label(a)}</span>
              {a.cwd && <span className="max-w-[90px] shrink-0 truncate text-[11px] text-ink-faint">{a.cwd.split("/").pop()}</span>}
            </MenuRow>
          ))}
        </Popover>
      )}
    </div>
  );
}

// above the agents: every agent waiting on another's answer, and the way to the relay map
export function RelayAwaiting(
  { graph, links, active, onOpen, onDismiss }: {
    graph: RelayGraph;
    links: RelayLink[];
    onDismiss: (message: string) => void;
    active: boolean; // the relay map is shown
    onOpen: (link: string | null) => void;
  },
) {
  const waiting = links.filter((l) => l.waiting);
  const recent = links.filter((l) => Date.now() - l.last.at <= RECENT_MS).length;
  if (!links.length) return null;
  return (
    <div className="flex flex-col gap-0.5" aria-label="Agent relay">
      <button
        type="button"
        id="relay-open"
        className={`flex flex-row items-center gap-1.5 rounded-md px-2 py-1 text-left hover:bg-hover ${SECTION_LABEL} ${active ? "bg-active-row" : ""}`}
        title="show who talks to whom over the agent relay"
        onClick={() => onOpen(null)}
      >
        <span>{waiting.length ? "AWAITING REPLY" : "RELAY"}</span>
        {waiting.length > 0 && <span className="tracking-normal tabular-nums text-wait">{waiting.length}</span>}
        <span className="ml-auto pr-1 tracking-normal text-ink-faint">{recent ? `${recent} active · map` : "map"}</span>
      </button>
      {waiting.slice(0, 4).map((l) => (
        <div key={l.key} className="flex flex-col gap-1 rounded-md bg-wait/[0.10] px-2 py-1.5 hover:bg-wait/[0.16]">
          <button
            type="button"
            id={`relay-waiting-${l.key}`}
            className="flex w-full flex-col gap-0.5 text-left"
            title={l.last.body.slice(0, 300)}
            onClick={() => onOpen(l.key)}
          >
            <span className="flex w-full flex-row items-center gap-1.5 text-[12px]">
              <AgentIcon a={{ harness: clientOf(graph, l.last.from), icon: null }} size={12} />
              <span className="min-w-0 truncate">{agentLabel(l.last.from)}</span>
              <span className="shrink-0 text-ink-faint">→</span>
              <AgentIcon a={{ harness: clientOf(graph, l.last.to), icon: null }} size={12} />
              <span className="min-w-0 flex-1 truncate">{agentLabel(l.last.to)}</span>
              <span className="shrink-0 text-[11px] tabular-nums text-wait"><TermAge since={l.last.at} /></span>
            </span>
            <span className="w-full truncate pl-[18px] text-[11px] text-ink-muted">{l.last.body.split("\n")[0]}</span>
          </button>
          <div className="pl-[18px]"><QuestionActions graph={graph} link={l} onDismiss={onDismiss} /></div>
        </div>
      ))}
    </div>
  );
}
