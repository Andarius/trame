// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// who talks to whom over the local agent relay (GET /api/term/relay)
export type RelayAgent = {
  name: string;
  client: string | null;
  cwd: string | null;
  online: boolean;
  term: string | null; // the Trame shell it runs in
  session: string | null; // its session id there
};
export type RelayMessage = { id: string; from: string; to: string; at: number; read: boolean; body: string };
export type RelayGraph = { agents: RelayAgent[]; messages: RelayMessage[]; error?: string };

// the messages between two agents, both ways
export type RelayLink = {
  key: string; // the two names, sorted, joined by "|"
  a: string;
  b: string;
  messages: RelayMessage[]; // oldest first
  last: RelayMessage;
  unread: boolean; // the last message is unread, and its recipient can still read it
  lost: boolean; // the last message is unread and its recipient's process ended: nobody will read it
  dismissed: boolean; // the last message is unread, and the user wants no alert about it
  // unread and not an answer: its sender waits on the recipient
  waiting: boolean;
};

// the messages the user dismissed, kept on this machine; the agents' inboxes still have them
export const DISMISSED_KEY = "trame:termRelayDismissed";
const DISMISSED_MAX = 200;
export const dismissMessage = (ids: readonly string[], id: string) => [...ids.filter((x) => x !== id), id].slice(-DISMISSED_MAX);

// a mailbox of one process, `codex:<pid>:<start>`, gone with it; `claude:<session>` is read again on resume
const PROCESS_KEY = /^([a-z]+):\d+:\d+$/;

export const linkKey = (x: string, y: string) => [x, y].sort().join("|");

export function relayLinks(graph: RelayGraph, dismissedIds: readonly string[] = []): RelayLink[] {
  const byKey = new Map<string, RelayMessage[]>();
  const running = new Set(graph.agents.filter((a) => a.online || a.term).map((a) => a.name));
  for (const m of [...graph.messages].sort((p, q) => p.at - q.at)) {
    if (m.from === m.to) continue;
    const k = linkKey(m.from, m.to);
    byKey.set(k, [...(byKey.get(k) ?? []), m]);
  }
  return [...byKey].map(([key, messages]) => {
    const [a, b] = key.split("|");
    const last = messages[messages.length - 1];
    const before = messages[messages.length - 2];
    const answer = before?.from === last.to;
    const lost = !last.read && PROCESS_KEY.test(last.to) && !running.has(last.to);
    const dismissed = !last.read && !lost && dismissedIds.includes(last.id);
    const unread = !last.read && !lost && !dismissed;
    return { key, a, b, messages, last, unread, lost, dismissed, waiting: unread && !answer };
  }).sort((p, q) => Number(q.waiting) - Number(p.waiting) || Number(q.unread) - Number(p.unread) || q.last.at - p.last.at);
}

// one line under an agent's row: a peer, which way the last message went, and its state
export type PeerLine = {
  link: RelayLink;
  peer: string;
  // in: the last message came from the peer; out: this agent sent it
  dir: "in" | "out";
  // waiting: on the peer's answer; unread: the peer's message is; sent: its answer is not read yet; lost: the peer ended first
  state: "waiting" | "unread" | "sent" | "read" | "lost" | "dismissed";
};

// the agent's links seen from its side, those needing attention first, at most `max` within `recentMs`
export function peerLines(links: RelayLink[], name: string, now: number, recentMs: number, max = 3): PeerLine[] {
  return links
    .filter((l) => (l.a === name || l.b === name) && (l.unread || now - l.last.at <= recentMs))
    .slice(0, max)
    .map((link) => {
      const dir = link.last.from === name ? "out" as const : "in" as const;
      const state = link.lost ? "lost" as const : link.dismissed ? "dismissed" as const : !link.unread ? "read" as const : dir === "in" ? "unread" as const : link.waiting ? "waiting" as const : "sent" as const;
      return { link, peer: link.a === name ? link.b : link.a, dir, state };
    });
}

// the relay agent behind a Trame shell's agent session
export const relayAgentOf = (graph: RelayGraph, term: string, session: string) =>
  graph.agents.find((a) => a.term === term && a.session === session) ?? null;

// who else could answer `message`: the running agents but the two it is between; none once its sender is gone
export function otherAgents(graph: RelayGraph, message: RelayMessage): RelayAgent[] {
  const running = graph.agents.filter((a) => a.online || a.term);
  if (!running.some((a) => a.name === message.from)) return [];
  return running.filter((a) => a.name !== message.from && a.name !== message.to);
}

// mail waiting for `name`: unread messages and their senders, oldest first
export function unreadFor(graph: RelayGraph, name: string, dismissedIds: readonly string[] = []) {
  const msgs = graph.messages.filter((m) => m.to === name && !m.read && !dismissedIds.includes(m.id)).sort((x, y) => x.at - y.at);
  return { count: msgs.length, senders: [...new Set(msgs.map((m) => m.from))], since: msgs[0]?.at ?? null };
}

// a Trame session's own name when the user gave one, else the relay's; an ended process by its program
export const agentLabel = (relayName: string, session?: { name: string | null; named: boolean }) =>
  session?.named && session.name ? session.name : relayName.replace(PROCESS_KEY, "$1");
