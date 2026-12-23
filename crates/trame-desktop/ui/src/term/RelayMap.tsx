// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// The agent relay as a map: one column per project, an edge per pair of agents that talked, the thread aside.
import { useMemo, useState } from "react";
import type { BoardData } from "../api";
import type { CanvasShape, Point } from "../reconciler/canvas";
import { AgentIcon, EntityIcon } from "./controls";
import { shellProject } from "./project-for";
import { agentLabel, type RelayAgent, type RelayGraph, type RelayLink, relayLinks } from "./relay-model";
import { QuestionActions, useDismissed } from "./RelayLines";
import { useRelayGraph, useTermDock, useTermSessions } from "./term-api";
import { TermAge, age } from "./TermCards";

const COL_W = 210;
const COL_GAP = 96; // a same-column loop and its label sit in the gap
const CARD_W = 178;
const CARD_H = 52;
const ROW_GAP = 46;
const HEAD = 44;
const PAD = 16;
const FRESH_MS = 10 * 60_000;
const ACTIVE_MS = 30 * 60_000;

type Card = { agent: RelayAgent; label: string; x: number; y: number };
type Column = { project: string | null; label: string; icon: string | null; cards: Card[]; x: number };

const linkTone = (l: RelayLink, now: number) => (l.unread ? "wait" : !l.lost && now - l.last.at <= FRESH_MS ? "live" : "chipline");

// a quadratic curve from a's edge to b's, bulging sideways when both sit in one column
function curve(a: Card, b: Card): Point[] {
  const same = a.x === b.x;
  const [p, q]: [Point, Point] = same
    ? [[a.x + CARD_W, a.y + CARD_H / 2], [b.x + CARD_W, b.y + CARD_H / 2]]
    : a.x < b.x
    ? [[a.x + CARD_W, a.y + CARD_H / 2], [b.x, b.y + CARD_H / 2]]
    : [[a.x, a.y + CARD_H / 2], [b.x + CARD_W, b.y + CARD_H / 2]];
  const c: Point = same
    ? [p[0] + 18 + Math.abs(q[1] - p[1]) * 0.12, (p[1] + q[1]) / 2]
    : [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2 - Math.min(40, Math.abs(q[0] - p[0]) * 0.1)];
  return Array.from({ length: 17 }, (_, i): Point => {
    const t = i / 16;
    return [(1 - t) ** 2 * p[0] + 2 * (1 - t) * t * c[0] + t ** 2 * q[0], (1 - t) ** 2 * p[1] + 2 * (1 - t) * t * c[1] + t ** 2 * q[1]];
  });
}

// an arrowhead at the end of `pts`, pointing along its last segment
function arrow(pts: Point[], size: number): Point[] {
  const [[x1, y1], [x2, y2]] = pts.slice(-2);
  const a = Math.atan2(y2 - y1, x2 - x1);
  const wing = (s: number): Point => [x2 - size * Math.cos(a + s), y2 - size * Math.sin(a + s)];
  return [wing(0.5), [x2, y2], wing(-0.5)];
}

// dashes along a polyline, for links still waiting on an answer
function dashes(pts: Point[], on: number, off: number): Point[][] {
  const out: Point[][] = [];
  let draw = true, left = on, cur: Point[] = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    let [x, y] = pts[i - 1];
    const [tx, ty] = pts[i];
    let seg = Math.hypot(tx - x, ty - y);
    while (seg > 0) {
      const step = Math.min(left, seg), k = step / seg;
      x += (tx - x) * k, y += (ty - y) * k, seg -= step, left -= step;
      if (draw) cur.push([x, y]);
      if (left <= 0) {
        if (draw) out.push(cur);
        draw = !draw, left = draw ? on : off, cur = [[x, y]];
      }
    }
  }
  if (draw && cur.length > 1) out.push(cur);
  return out;
}

export function RelayMap(
  { board, selected, onSelect, onOpenTerm }: {
    board: BoardData | null;
    selected: string | null; // a link's key
    onSelect: (link: string | null) => void;
    onOpenTerm: (term: string) => void;
  },
) {
  const graph = useRelayGraph();
  const sessions = useTermSessions();
  const { terms } = useTermDock();
  const [activeOnly, setActiveOnly] = useState(false);
  const now = Date.now();
  const [dismissed, dismiss] = useDismissed();
  const all = useMemo(() => relayLinks(graph, dismissed), [graph, dismissed]);
  const links = activeOnly ? all.filter((l) => l.waiting || now - l.last.at <= ACTIVE_MS) : all;

  const { columns, byName, width, height } = useMemo(() => layout(graph, links, board, sessions, terms), [graph, links, board, sessions, terms]);
  const shapes: CanvasShape[] = [], labels: CanvasShape[] = [];
  for (const l of links) {
    const a = byName.get(l.last.from), b = byName.get(l.last.to);
    if (!a || !b) continue;
    const pts = curve(a, b);
    const color = linkTone(l, now);
    const stroke = Math.min(1.5 + l.messages.length * 0.25, 4) + (l.key === selected ? 1 : 0);
    for (const d of l.waiting ? dashes(pts, 6, 4) : [pts]) shapes.push({ kind: "path", points: d, stroke, color });
    shapes.push({ kind: "path", points: arrow(pts, 7), stroke: 1.8, color });
    const [mx, my] = pts[8];
    const label = `${l.waiting ? "waiting" : l.unread ? "unread" : l.lost ? "not read" : l.messages.length > 1 ? `${l.messages.length} msgs` : "1 msg"} · ${age(l.last.at)}`;
    const tone = l.unread ? "wait" : "ink-muted";
    // beside a loop's middle, on its outer side; else on the line, over a background that cuts it
    if (a.x === b.x || mx > (a.x + b.x) / 2 + CARD_W / 2) {
      labels.push({ kind: "text", x: mx + 6, y: my + 4, text: label, size: 10.5, color: tone });
    } else {
      const w = label.length * 5.6 + 8;
      labels.push({ kind: "rect", x: mx - w / 2, y: my - 8, width: w, height: 16, radius: 4, color: "canvas" });
      labels.push({ kind: "text", x: mx, y: my - 7, text: label, size: 10.5, align: "center", color: tone });
    }
  }

  const link = all.find((l) => l.key === selected) ?? null;
  const waiting = all.filter((l) => l.waiting).length;
  return (
    <div id="relay-map" className="flex min-h-0 flex-1 flex-row bg-canvas">
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex shrink-0 flex-row items-center gap-3 border-b border-line px-4 py-2.5 text-[12px] text-ink-muted">
          <span className="text-[13px] font-semibold text-ink">Agent relay</span>
          <span>{all.length} {all.length === 1 ? "link" : "links"} today</span>
          {waiting > 0 && <span className="rounded-full border border-wait/40 bg-wait/10 px-2 text-wait">{waiting} awaiting a reply</span>}
          <span className="flex-1" />
          <button
            type="button"
            id="relay-active-only"
            aria-pressed={activeOnly}
            className={`rounded-full border px-2.5 py-0.5 ${activeOnly ? "border-copper/50 bg-copper/10 text-ink" : "border-line hover:bg-hover"}`}
            onClick={() => setActiveOnly(!activeOnly)}
          >
            Last 30 min
          </button>
        </div>
        {graph.error ? (
          <div className="p-6 text-[12.5px] text-ink-muted">Agent relay: {graph.error}</div>
        ) : !links.length ? (
          <div className="p-6 text-[12.5px] text-ink-muted">
            {activeOnly ? "No relay message in the last 30 minutes." : "No message between agents today. Agents talk with `agent-relay local send`."}
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-auto">
            <div className="relative" style={{ width, height }}>
              {columns.map((c) => (
                <div key={c.project ?? "none"} className="absolute rounded-xl border border-line bg-panel/60"
                  style={{ left: c.x - 8, top: PAD, width: CARD_W + 16, height: height - PAD * 2 }}>
                  <div className="flex flex-row items-center gap-1.5 px-2.5 py-2 text-[10.5px] font-medium tracking-[0.8px] text-ink-muted">
                    {c.icon && <EntityIcon icon={c.icon} size={12} />}
                    <span className="truncate">{c.label.toUpperCase()}</span>
                  </div>
                </div>
              ))}
              <canvas id="relay-edges" className="pointer-events-none absolute inset-0 size-full" draw={[...shapes, ...labels]} />
              {columns.flatMap((c) => c.cards).map((card) => {
                const mine = links.filter((l) => l.a === card.agent.name || l.b === card.agent.name);
                const asked = mine.find((l) => l.waiting && l.last.from === card.agent.name);
                const toRead = mine.find((l) => l.unread && l.last.to === card.agent.name);
                const since = (asked ?? toRead)?.last.at ?? (mine.length ? Math.max(...mine.map((l) => l.last.at)) : undefined);
                const on = link && (link.a === card.agent.name || link.b === card.agent.name);
                return (
                  <button
                    key={card.agent.name}
                    type="button"
                    id={`relay-card-${card.agent.name}`}
                    className={`absolute flex flex-col justify-center gap-0.5 rounded-lg border px-2.5 text-left ${
                      on ? "border-copper bg-card" : asked ? "border-wait/50 bg-card" : "border-chipline/60 bg-card hover:border-chipline"
                    } ${card.agent.online || card.agent.term ? "" : "opacity-60"}`}
                    style={{ left: card.x, top: card.y, width: CARD_W, height: CARD_H }}
                    title={`${card.agent.name}${card.agent.cwd ? ` · ${card.agent.cwd}` : ""}`}
                    onClick={() => onSelect(mine[0]?.key ?? null)}
                  >
                    <span className="flex w-full flex-row items-center gap-1.5 text-[12px]">
                      <AgentIcon a={{ harness: card.agent.client ?? "", icon: null }} size={13} />
                      <span className="min-w-0 flex-1 truncate">{card.label}</span>
                    </span>
                    <span className="flex w-full flex-row items-center gap-1.5 text-[10.5px] text-ink-faint">
                      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${asked || toRead ? "bg-wait" : card.agent.online ? "bg-active" : "bg-done"}`} />
                      <span className="truncate">
                        {asked ? "waiting on a reply" : toRead ? "has an unread message" : card.agent.term ? "in Trame" : card.agent.online ? "running" : "ended"}
                      </span>
                      {since !== undefined && <span className="ml-auto shrink-0"><TermAge since={since} /></span>}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
      <Thread graph={graph} links={links} link={link} byName={byName} onSelect={onSelect} onOpenTerm={onOpenTerm} onDismiss={dismiss} />
    </div>
  );
}

function layout(
  graph: RelayGraph,
  links: RelayLink[],
  board: BoardData | null,
  sessions: ReturnType<typeof useTermSessions>,
  terms: ReturnType<typeof useTermDock>["terms"],
) {
  const linked = new Set(links.flatMap((l) => [l.a, l.b]));
  const lastAt = new Map<string, number>();
  for (const l of links) for (const n of [l.a, l.b]) lastAt.set(n, Math.max(lastAt.get(n) ?? 0, l.last.at));
  const groups = new Map<string | null, RelayAgent[]>();
  for (const agent of graph.agents) {
    if (!linked.has(agent.name)) continue;
    const t = agent.term ? terms[agent.term] : null;
    const project = shellProject(board, t ?? { cwd: agent.cwd });
    groups.set(project, [...(groups.get(project) ?? []), agent]);
  }
  const ordered = [...groups].sort(([, a], [, b]) =>
    Math.max(...b.map((x) => lastAt.get(x.name) ?? 0)) - Math.max(...a.map((x) => lastAt.get(x.name) ?? 0)));
  const byName = new Map<string, Card>();
  const columns: Column[] = ordered.map(([project, agents], i) => {
    const x = PAD + 8 + i * (COL_W + COL_GAP);
    const p = board?.projects.find((p) => p.id === project);
    const cards = agents
      .sort((a, b) => (lastAt.get(b.name) ?? 0) - (lastAt.get(a.name) ?? 0))
      .map((agent, j): Card => {
        const s = agent.term ? sessions.find((x) => x.term === agent.term && x.id === agent.session) : undefined;
        const card = { agent, label: agentLabel(agent.name, s), x, y: PAD + HEAD + j * (CARD_H + ROW_GAP) };
        byName.set(agent.name, card);
        return card;
      });
    return { project, label: p?.name ?? "No project", icon: p?.icon ?? null, cards, x };
  });
  const rows = Math.max(1, ...columns.map((c) => c.cards.length));
  return {
    columns,
    byName,
    width: PAD * 2 + columns.length * (COL_W + COL_GAP) + 80, // room for the last column's edge labels
    height: PAD * 2 + HEAD + rows * (CARD_H + ROW_GAP),
  };
}

// the selected link's messages, or every link to pick one
function Thread(
  { graph, links, link, byName, onSelect, onOpenTerm, onDismiss }: {
    graph: RelayGraph;
    links: RelayLink[];
    link: RelayLink | null;
    byName: Map<string, Card>;
    onSelect: (link: string | null) => void;
    onOpenTerm: (term: string) => void;
    onDismiss: (message: string) => void;
  },
) {
  const client = (name: string) => graph.agents.find((a) => a.name === name)?.client ?? "";
  const label = (name: string) => byName.get(name)?.label ?? agentLabel(name);
  const who = (name: string) => (
    <span className="flex min-w-0 flex-row items-center gap-1.5">
      <AgentIcon a={{ harness: client(name), icon: null }} size={12} />
      <span className="truncate">{label(name)}</span>
    </span>
  );
  return (
    <div id="relay-thread" className="flex w-[340px] shrink-0 flex-col border-l border-line bg-panel">
      {link ? (
        <>
          <div className="flex shrink-0 flex-row items-center gap-2 border-b border-line px-3 py-2.5 text-[12.5px] font-semibold">
            {who(link.a)}
            <span className="text-ink-faint">⇄</span>
            {who(link.b)}
            <span className="flex-1" />
            <button type="button" className="text-ink-faint hover:text-ink" title="back to every link" onClick={() => onSelect(null)}>✕</button>
          </div>
          {link.lost && (
            <div className="mx-3 mt-3 rounded-lg border border-line px-2.5 py-2 text-[12px] text-ink-muted">
              {label(link.last.to)} ended before reading the last message
            </div>
          )}
          {link.unread && (
            <div className="mx-3 mt-3 flex flex-col gap-1.5 rounded-lg border border-wait/40 bg-wait/10 px-2.5 py-2 text-[12px] text-wait">
              <span>
                {link.waiting
                  ? `${label(link.last.from)} waits on ${label(link.last.to)}, who hasn't read the question yet`
                  : `${label(link.last.to)} hasn't read ${label(link.last.from)}'s answer yet`}
              </span>
              {link.waiting && <QuestionActions key={link.last.id} graph={graph} link={link} onDismiss={onDismiss} />}
            </div>
          )}
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto py-1">
            {link.messages.map((m) => (
              <div key={m.id} className="flex flex-col gap-1 border-b border-line-soft px-3 py-2">
                <span className="flex flex-row items-center gap-1.5 text-[11px] text-ink-faint">
                  {who(m.from)}
                  <span>· <TermAge since={m.at} /></span>
                  {!m.read && <span className="text-wait">· unread</span>}
                </span>
                <span className="whitespace-pre-wrap break-words text-[12px] text-ink-soft">
                  {m.body.length > 1200 ? `${m.body.slice(0, 1200)}…` : m.body}
                </span>
              </div>
            ))}
          </div>
          <div className="flex shrink-0 flex-row flex-wrap gap-1.5 border-t border-line px-3 py-2">
            {[link.a, link.b].map((name) => {
              const term = graph.agents.find((a) => a.name === name)?.term;
              return term && (
                <button key={name} type="button" className="rounded-md border border-line px-2 py-0.5 text-[11.5px] text-ink-muted hover:bg-hover"
                  onClick={() => onOpenTerm(term)}>
                  Open {label(name)}
                </button>
              );
            })}
          </div>
        </>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          <div className="px-3 py-2.5 text-[10.5px] font-medium tracking-[0.8px] text-ink-muted/70">CONVERSATIONS</div>
          {links.map((l) => (
            <button key={l.key} type="button" id={`relay-link-${l.key}`}
              className="flex flex-col gap-0.5 px-3 py-1.5 text-left hover:bg-hover" onClick={() => onSelect(l.key)}>
              <span className="flex w-full flex-row items-center gap-1.5 text-[12px]">
                {who(l.last.from)}
                <span className="shrink-0 text-ink-faint">→</span>
                {who(l.last.to)}
                <span className={`ml-auto shrink-0 text-[11px] tabular-nums ${l.unread ? "text-wait" : "text-ink-faint"}`}>
                  {l.waiting ? "waiting " : l.unread ? "unread " : l.lost ? "not read " : ""}<TermAge since={l.last.at} />
                </span>
              </span>
              <span className="w-full truncate text-[11px] text-ink-muted">{l.last.body.split("\n")[0]}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
