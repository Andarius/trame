// Adapted from Trame app/web/src/sessions/Graph.tsx (licenses/trame-MIT.txt).
import { useEffect, useMemo, useRef, useState, type MouseEvent, type WheelEvent } from "react";
import { X } from "lucide-react";
import { dueLabel, dueTone } from "../screens/due-label";
import type { BoardData, DueTodo } from "../api";
import { ChartTooltip, pointerPosition, shortLabel } from "../charts/CanvasPlot";
import { useCardFaces } from "../plugins/card-faces";
import type { CardFace } from "../plugins/types";
import type { CanvasShape } from "../reconciler/canvas";
import { boardStatuses, daysSince, shortAge } from "./board-model";
import { buildGraph, graphCards, graphLayout, nodeRadius, NO_PROJECT, type GraphNode, type Position } from "./graph-model";

type GraphProps = {
  board: BoardData;
  due: DueTodo[];
  openId: string | null;
  onOpen: (id: string) => void;
  onOpenFull: (id: string) => void;
  onClose: () => void;
  onFilterProject: (projectId: string) => void;
};
type Camera = Position & { scale: number };
type Drag = { start: Position; last: Position; node?: string };

const DEFAULT_CAMERA = { x: 0, y: 0, scale: 1 };
// Hermes runs the force layout slower than a browser: a short synchronous settle keeps the tab responsive
const SETTLE_TICKS = 160;
const TICKS_PER_FRAME = 2;
const TOOL = "flex size-7 shrink-0 items-center justify-center rounded border border-line bg-panel text-ink-soft hover:bg-hover hover:text-ink";

// positions survive board refreshes and remounts, so a new card doesn't reshuffle the whole graph
const placed = new Map<string, Position>();

function fitGraph(positions: ReadonlyMap<string, Position>, width: number, height: number): Camera {
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
  for (const { x, y } of positions.values()) {
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  const scale = Math.min(1.4, 0.9 * Math.min(width / (right - left + 80), height / (bottom - top + 80)));
  return { x: -(left + right) * scale / 2, y: -(top + bottom) * scale / 2, scale };
}

function FaceAvatar({ face, size }: { face: CardFace; size: number }) {
  const label = `Assigned by ${face.name}`;
  const style = { width: size, height: size };
  if (face.avatar) {
    return <img src={face.avatar} alt={label} title={label} className="shrink-0 rounded-full object-cover" style={style} />;
  }
  const initials = face.name.trim().split(/\s+/, 2).map((word) => Array.from(word)[0]).join("").toUpperCase();
  return <span aria-label={label} title={label} className="flex shrink-0 items-center justify-center rounded-full bg-chipline font-semibold text-ink"
    style={{ ...style, fontSize: size * 0.43 }}>{initials}</span>;
}

export function Graph({ board, due, openId, onOpen, onOpenFull, onClose, onFilterProject }: GraphProps) {
  const faces = useCardFaces();
  // upstream's useDue starts empty on every mount: the dues land after the first layout
  const [shownDue, setShownDue] = useState<DueTodo[]>([]);
  useEffect(() => setShownDue(due), [due]);
  const dueByCard = useMemo(() => {
    const earliest = new Map<string, string>();
    for (const todo of shownDue) {
      if (todo.card_id && (!earliest.has(todo.card_id) || earliest.get(todo.card_id)! > todo.due)) earliest.set(todo.card_id, todo.due);
    }
    return earliest;
  }, [shownDue]);
  const graph = useMemo(() => buildGraph(board), [board]);
  // rebuilt, as upstream, when a node's label, status, idleness, colour, face or due changes
  const shape = JSON.stringify([
    graph.nodes.map((node) => [node.id, node.label,
      node.kind === "card" ? `${node.session.status}${daysSince(node.session.last_touched) > 14 ? ":idle" : ""}` : node.kind === "project" ? node.color : "",
      node.kind === "card" ? [faces[node.session.id] ?? null, dueByCard.get(node.session.id) ?? null] : null]),
    graph.links.map(({ source, target }) => `${source}>${target}`),
  ]);
  // a fresh graph settles off-screen first so it opens laid out; a reshaped one is nudged in place
  const layout = useMemo(() => {
    const stepper = graphLayout(graph, placed);
    return { stepper, fresh: stepper.fresh, done: stepper.fresh && stepper.tick(SETTLE_TICKS), start: stepper.positions() };
  }, [shape]);
  const [frame, setFrame] = useState<{ layout: typeof layout; positions: ReadonlyMap<string, Position> }>();
  const positions = frame?.layout === layout ? frame.positions : layout.start;
  useEffect(() => {
    if (layout.done) return;
    let id = 0;
    const step = () => {
      const done = layout.stepper.tick(TICKS_PER_FRAME);
      setFrame({ layout, positions: layout.stepper.positions() });
      if (!done) id = requestAnimationFrame(step);
    };
    id = requestAnimationFrame(step);
    return () => cancelAnimationFrame(id);
  }, [layout]);
  useEffect(() => { for (const [id, p] of positions) placed.set(id, p); }, [positions]);

  const [bounds, setBounds] = useState({ width: 0, height: 0 });
  const { width, height } = bounds;
  const [camera, setCamera] = useState<{ layout: typeof layout; value: Camera }>();
  const [moved, setMoved] = useState<ReadonlyMap<string, Position>>(new Map());
  const [hover, setHover] = useState<Position | null>(null);
  const [peek, setPeek] = useState<string | null>(null);
  const drag = useRef<Drag | null>(null);
  const dragged = useRef(false);
  const lastClick = useRef<GraphNode | undefined>(undefined);
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const peeked = peek ? byId.get(peek) : undefined;
  const selected = openId ? `card:${openId}` : peek;
  const statuses = new Map(boardStatuses(board.sessions, board.statuses).map((status) => [status.key, status]));
  // as upstream: a fresh layout is framed once settled, a rebuilt one resets to 1:1 around the origin
  const framed = layout.fresh && graph.nodes.length && width && height ? fitGraph(layout.start, width, height) : DEFAULT_CAMERA;
  const visibleCamera = camera?.layout === layout ? camera.value : framed;
  const { x: offsetX, y: offsetY, scale } = visibleCamera;
  const originalPosition = (id: string) => moved.get(id) ?? positions.get(id);
  const onScreen = (p: Position): Position => ({ x: width / 2 + offsetX + p.x * scale, y: height / 2 + offsetY + p.y * scale });
  const screenPositions = new Map(graph.nodes.flatMap((node) => {
    const p = originalPosition(node.id);
    return p ? [[node.id, onScreen(p)] as const] : [];
  }));
  const color = (node: GraphNode) => {
    if (node.kind === "project") return node.color ?? "ink-soft";
    if (node.kind === "repo") return "chart-7";
    return statuses.get(node.session.status)?.color ?? "ink-faint";
  };
  const hit = (point: Position) => {
    let node: GraphNode | undefined;
    let best = Infinity;
    for (const current of graph.nodes) {
      const p = screenPositions.get(current.id);
      if (!p) continue;
      const distance = Math.hypot(point.x - p.x, point.y - p.y);
      if (distance < best && distance < Math.max(7, nodeRadius[current.kind] * scale + 4)) {
        best = distance;
        node = current;
      }
    }
    return node;
  };

  useEffect(() => {
    const node = selected ? positions.get(selected) : undefined;
    if (!node) return;
    const scale = Math.max(openId ? 1.6 : 1.2, visibleCamera.scale);
    setCamera({ layout, value: { scale, x: -node.x * scale, y: -node.y * scale } });
  }, [selected, layout]);
  useEffect(() => {
    if (!peek || openId) return;
    const close = (event: KeyboardEvent) => { if (event.key === "Escape") setPeek(null); };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [peek, openId]);

  const zoom = (factor: number, anchor: Position) => {
    const next = Math.max(0.3, Math.min(5, scale * factor));
    const ratio = next / scale;
    const x = anchor.x - width / 2;
    const y = anchor.y - height / 2;
    setCamera({ layout, value: { scale: next, x: x - (x - offsetX) * ratio, y: y - (y - offsetY) * ratio } });
  };
  const onWheel = (event: WheelEvent<HTMLCanvasElement>) => zoom(Math.exp(-event.deltaY * 0.0025), pointerPosition(event));
  const onMouseDown = (event: MouseEvent<HTMLCanvasElement>) => {
    if (event.button !== 0) return;
    const point = pointerPosition(event);
    drag.current = { start: point, last: point, node: hit(point)?.id };
    dragged.current = false;
  };
  const onMouseMove = (event: MouseEvent<HTMLCanvasElement>) => {
    const point = pointerPosition(event);
    const active = drag.current;
    if (!active || event.button !== 0) {
      drag.current = null;
      setHover(point);
      return;
    }
    if (!dragged.current && Math.hypot(point.x - active.start.x, point.y - active.start.y) < 4) return;
    dragged.current = true;
    const delta = { x: point.x - active.last.x, y: point.y - active.last.y };
    active.last = point;
    setHover(null);
    if (active.node !== undefined) {
      const id = active.node;
      setMoved((old) => {
        const p = old.get(id) ?? positions.get(id);
        return p ? new Map(old).set(id, { x: p.x + delta.x / scale, y: p.y + delta.y / scale }) : old;
      });
    } else setCamera((old) => {
      const from = old?.layout === layout ? old.value : visibleCamera;
      return { layout, value: { scale, x: from.x + delta.x, y: from.y + delta.y } };
    });
  };
  const onClick = (event: MouseEvent<HTMLCanvasElement>) => {
    if (dragged.current || event.button !== 0 || event.detail === 2) return;
    const node = hit(pointerPosition(event));
    lastClick.current = node;
    if (node?.kind === "card") onOpen(node.session.id);
    else if (node) setPeek(node.id);
    else {
      setPeek(null);
      onClose();
    }
  };
  const onDoubleClick = (event: MouseEvent<HTMLCanvasElement>) => {
    if (dragged.current || event.button !== 0) return;
    // Opening a drawer can move the original target between the two clicks.
    const node = lastClick.current;
    lastClick.current = undefined;
    if (node?.kind === "card") onOpenFull(node.session.id);
    if (node?.kind === "project" && node.id !== NO_PROJECT) onFilterProject(node.id.slice("project:".length));
  };

  const hovered = hover ? hit(hover) : undefined;
  const focal = hovered?.id ?? selected;
  const highlighted = new Set(focal ? [focal] : []);
  const adjacent = new Map<string, Set<string>>();
  const parents = new Map<string, string>();
  const connected = (id: string, neighbor: string) => {
    const peers = adjacent.get(id) ?? new Set();
    peers.add(neighbor);
    adjacent.set(id, peers);
  };
  for (const { source, target } of graph.links) {
    connected(source, target);
    connected(target, source);
    if (byId.get(target)?.kind === "card") parents.set(target, source);
  }
  if (focal) {
    for (const id of adjacent.get(focal) ?? []) highlighted.add(id);
    if (!hovered && selected) {
      const parent = parents.get(selected);
      if (parent) for (const id of adjacent.get(parent) ?? []) highlighted.add(id);
      if (byId.get(selected)?.kind === "project") for (const card of graphCards(graph, selected)) highlighted.add(card.id);
    }
  }
  const shapes: CanvasShape[] = [];
  for (const { source, target } of graph.links) {
    const a = screenPositions.get(source);
    const b = screenPositions.get(target);
    if (!a || !b) continue;
    const emphasis = hovered?.id === source || hovered?.id === target;
    const opacity = focal && (hovered ? !emphasis : !highlighted.has(source) || !highlighted.has(target)) ? 0.12 : 1;
    shapes.push({ kind: "path", points: [[a.x, a.y], [b.x, b.y]], stroke: byId.get(source)?.kind === "project" ? 1.3 : 0.8,
      color: emphasis ? "copper" : "chipline", opacity });
  }
  const labelBoxes: Array<{ left: number; right: number; top: number; bottom: number }> = [];
  const rank = { project: 0, repo: 1, card: 2 };
  const visible = graph.nodes.flatMap((node) => {
    const p = screenPositions.get(node.id);
    return p && p.x >= -30 && p.x <= width + 30 && p.y >= -30 && p.y <= height + 30
      ? [{ node, p, radius: Math.max(2, nodeRadius[node.kind] * scale), opacity: focal && !highlighted.has(node.id) ? 0.15 : 1 }] : [];
  });
  const logos: Array<{ id: string; url: string; x: number; y: number; size: number; opacity: number }> = [];
  const avatars: Array<{ id: string; face: CardFace; x: number; y: number; size: number; opacity: number }> = [];
  for (const { node, p, radius, opacity } of visible) {
    if (selected === node.id) {
      shapes.push({ kind: "circle", ...p, radius: radius + 5, color: "copper" });
      shapes.push({ kind: "circle", ...p, radius: radius + 3, color: "canvas" });
    }
    const fill = color(node);
    shapes.push({ kind: "circle", ...p, radius: radius + 1, color: "canvas", opacity });
    shapes.push({ kind: "circle", ...p, radius, color: fill, opacity });
    if (node.kind === "card" && daysSince(node.session.last_touched) > 14) {
      shapes.push({ kind: "circle", ...p, radius: Math.max(0.6, radius - 1.5), color: "canvas", opacity });
    }
    if (node.kind === "project" && node.icon && radius >= 5) {
      shapes.push({ kind: "circle", ...p, radius: radius - 1.5, color: "canvas", opacity: opacity * 0.8 });
      if (/^(https?:|data:)/.test(node.icon)) {
        const size = radius * 2 - 4;
        logos.push({ id: node.id, url: node.icon, x: p.x - size / 2, y: p.y - size / 2, size, opacity });
      } else {
        shapes.push({ kind: "text", ...p, y: p.y - radius * 0.56, text: node.icon, color: fill, size: radius, align: "center", opacity });
      }
    }
  }
  visible.sort((a, b) => b.opacity - a.opacity || rank[a.node.kind] - rank[b.node.kind] ||
    (a.node.kind === "card" && b.node.kind === "card" ? b.node.session.last_touched.localeCompare(a.node.session.last_touched) : 0));
  for (const { node, p, radius, opacity } of visible) {
    if (node.kind === "card" && (focal ? !highlighted.has(node.id) : scale < 1.5)) continue;
    const size = Math.min(19, (node.kind === "project" ? 13 : node.kind === "repo" ? 11 : 9.5) * Math.sqrt(scale));
    const label = node.kind === "repo" ? `#${node.label}` : node.kind === "card" ? shortLabel(node.label, 28) : node.label;
    const face = node.kind === "card" ? faces[node.session.id] : undefined;
    const due = node.kind === "card" ? dueByCard.get(node.session.id) : undefined;
    const flag = due ? `⚑ ${dueLabel(due)}` : "";
    const titleWidth = label.length * size * 0.54;
    const faceSize = size + 2;
    const faceWidth = face ? faceSize + 4 : 0;
    const flagWidth = flag ? flag.length * size * 0.48 + 9 : 0;
    const textWidth = titleWidth + faceWidth + flagWidth;
    const parentId = parents.get(node.id);
    const parent = parentId ? screenPositions.get(parentId) : undefined;
    const toLeft = node.kind === "card" && parent && p.x < parent.x;
    const x = node.kind === "card" ? p.x + (toLeft ? -1 : 1) * (radius + 4) : p.x;
    const top = node.kind === "card" ? p.y - size / 2 - 1 : p.y + radius + 3;
    const left = node.kind === "card" ? x - (toLeft ? textWidth : 0) : x - textWidth / 2;
    const box = { left, top, right: left + textWidth, bottom: top + size + 2 };
    if (left > width || box.right < 0 || top > height || box.bottom < 0) continue;
    if (labelBoxes.some((other) => box.left < other.right && box.right > other.left && box.top < other.bottom && box.bottom > other.top)) continue;
    if (visible.some((other) => other.node !== node && rank[other.node.kind] <= rank[node.kind] &&
      Math.hypot(other.p.x - Math.max(box.left, Math.min(other.p.x, box.right)), other.p.y - Math.max(box.top, Math.min(other.p.y, box.bottom))) < other.radius)) continue;
    labelBoxes.push(box);
    shapes.push({ kind: "text", x: node.kind === "card" ? left : x, y: top, size, text: label, align: node.kind === "card" ? "start" : "center",
      color: node.kind === "repo" ? "chart-7" : "ink-soft", opacity });
    if (face) avatars.push({ id: node.id, face, x: left + titleWidth + 4, y: top, size: faceSize, opacity });
    if (due) {
      const tone = dueTone(due);
      const color = tone === "late" ? "blocked" : tone === "soon" ? "wait" : "ink-soft";
      const flagLeft = left + titleWidth + faceWidth;
      shapes.push({ kind: "rect", x: flagLeft + 2, y: top, width: flagWidth - 2, height: size + 2, radius: 3, color, opacity: opacity * 0.15 });
      shapes.push({ kind: "text", x: flagLeft + 5, y: top, text: flag, size: size * 0.9, color, opacity });
    }
  }

  const hoverDue = hovered?.kind === "card" ? dueByCard.get(hovered.session.id) : undefined;
  const hoverFace = hovered?.kind === "card" ? faces[hovered.session.id] : undefined;
  const peekCards = peeked ? graphCards(graph, peeked.id) : [];
  const peekProjects = peeked?.kind === "repo"
    ? graph.links.filter((link) => link.target === peeked.id).map((link) => graph.nodes.find((node) => node.id === link.source)?.label).filter(Boolean)
    : [];
  const tip = hovered && hover && !drag.current ? { ...hover, label: hovered.label, items: [hovered.kind === "card"
    ? { label: statuses.get(hovered.session.status)?.label ?? hovered.session.status, color: color(hovered), value: [shortAge(daysSince(hovered.session.last_touched)), hoverDue && "⚑ " + dueLabel(hoverDue)].filter(Boolean).join(" · ") }
    : { label: `${hovered.cards} open ${hovered.cards === 1 ? "card" : "cards"}`, color: color(hovered) },
    ...(hoverFace ? [{ label: `Assigned by ${hoverFace.name}`, color: "chipline" }] : [])] } : null;

  return (
    <div className="flex min-h-0 flex-1 flex-row overflow-hidden bg-canvas">
      <div className="relative min-w-0 flex-1 overflow-hidden">
        <canvas id="sessions-graph" className="absolute inset-0 size-full select-none" draw={shapes}
          role="img" aria-label="Graph of projects, repos and open cards"
          onLayout={({ width, height }) => setBounds({ width, height })} onWheel={onWheel}
          onMouseDown={onMouseDown} onMouseMove={onMouseMove} onMouseUp={() => { drag.current = null; }}
          onMouseLeave={() => { setHover(null); drag.current = null; }} onClick={onClick} onDoubleClick={onDoubleClick} />
        {logos.map(({ id, url, x, y, size, opacity }) => <img key={id} src={url} className="pointer-events-none absolute rounded-full"
          style={{ left: x, top: y, width: size, height: size, opacity }} />)}
        {avatars.map(({ id, face, x, y, size, opacity }) => (
          <div key={id} className="pointer-events-none absolute" style={{ left: x, top: y, opacity }}>
            <FaceAvatar face={face} size={size} />
          </div>
        ))}
        {!graph.nodes.length && <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-sm text-ink-muted">No open cards match these filters.</div>}
        {!peeked && <div className="pointer-events-none absolute bottom-3 left-4 right-4 flex flex-row flex-wrap gap-x-4 text-[11px] text-ink-muted">
          <span>Projects link to their repos, cards hang off their repo.</span>
          <span>Scroll to zoom, drag to move. Click a card to open it, a repo or project to list its cards. Double-click a project to filter on it.</span>
        </div>}
        {tip && <ChartTooltip tip={tip} width={width} height={height} />}
      </div>
      {peeked && peeked.kind !== "card" && (
        <div id="sessions-graph-peek" className="flex w-[285px] shrink-0 flex-col gap-3 overflow-y-auto border-l border-line bg-sidebar px-3 py-3">
          <div className="flex flex-row items-start gap-2">
            <div className="min-w-0 flex-1">
              <div className={`truncate text-[15px] font-semibold ${peeked.kind === "repo" ? "text-chart-7" : "text-ink"}`}>{peeked.kind === "repo" ? `#${peeked.label}` : peeked.label}</div>
              <div className="text-xs text-ink-muted">{peekCards.length} open {peekCards.length === 1 ? "card" : "cards"}{peekProjects.length > 0 && ` · in ${peekProjects.join(", ")}`}</div>
            </div>
            <button type="button" className={TOOL} aria-label="Close cards" onClick={() => setPeek(null)}><X size={14} /></button>
          </div>
          {peeked.kind === "project" && peeked.id !== NO_PROJECT && <button type="button" className="self-start rounded border border-line px-2 py-1 text-xs text-ink-soft hover:bg-hover"
            onClick={() => onFilterProject(peeked.id.slice("project:".length))}>Filter by project</button>}
          <div className="flex flex-row flex-wrap gap-1.5">
            {[...statuses.values()].filter((status) => !status.terminal).map((status) => {
              const count = peekCards.filter((node) => node.session.status === status.key).length;
              return count > 0 && (
                <span key={status.key} className="flex flex-row items-center gap-1.5 rounded-full border border-chipline px-2 py-px text-[11px] text-ink-soft">
                  <span className="h-[7px] w-[7px] shrink-0 rounded-full" style={{ backgroundColor: status.color }} />
                  {count} {status.label.toLowerCase()}
                </span>
              );
            })}
          </div>
          <div className="flex flex-col gap-1">
            {peekCards.map((node) => {
              const face = faces[node.session.id];
              return (
                <button key={node.id} type="button" className={`flex flex-row items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-hover ${node.session.id === openId ? "bg-active-row" : "text-ink-soft"}`}
                  onClick={() => onOpen(node.session.id)} onDoubleClick={() => onOpenFull(node.session.id)}>
                  <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: color(node) }} />
                  <span className="min-w-0 flex-1 truncate">{node.label}</span>
                  {face && <FaceAvatar face={face} size={14} />}
                  <span className="text-[11px] text-ink-faint">{shortAge(daysSince(node.session.last_touched))}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

export default Graph;
