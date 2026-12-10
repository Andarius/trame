// Adapted from Trame app/web/src/sessions/graph-model.ts (licenses/trame-MIT.txt).
import type { SimulationLinkDatum, SimulationNodeDatum } from "d3-force";
import type { BoardData, Session } from "../api";
import { forces } from "../force/native.ts";
import { pagesById, projectOf } from "../tree.ts";

const { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY } = forces;

export type GraphNode =
  | { id: string; kind: "project"; label: string; color: string | null; icon: string | null; cards: number }
  | { id: string; kind: "repo"; label: string; cards: number }
  | { id: string; kind: "card"; label: string; projectId: string; session: Session };
export type GraphLink = { source: string; target: string };
export type BoardGraph = { nodes: GraphNode[]; links: GraphLink[] };
export type Position = { x: number; y: number };
export const NO_PROJECT = "project:none";
export const nodeRadius = { project: 14, repo: 6, card: 3.5 };

export function buildGraph(board: BoardData): BoardGraph {
  const byId = pagesById(board.pages);
  const terminal = new Set(board.statuses.filter((s) => s.terminal).map((s) => s.key));
  const projects = new Map(board.projects.map((project) => [project.id, project]));
  const nodes = new Map<string, GraphNode>();
  const links = new Map<string, GraphLink>();
  const link = (source: string, target: string) => links.set(JSON.stringify([source, target]), { source, target });
  const count = (id: string, create: () => Extract<GraphNode, { cards: number }>) => {
    const node = nodes.get(id) ?? create();
    if (node.kind !== "card") node.cards++;
    nodes.set(id, node);
  };

  for (const session of board.sessions) {
    if (terminal.has(session.status)) continue;
    const project = projects.get(projectOf(session, byId) ?? "");
    const projectId = project ? `project:${project.id}` : NO_PROJECT;
    count(projectId, () => ({ id: projectId, kind: "project", label: project?.name ?? "No project", color: project?.color ?? null, icon: project?.icon ?? null, cards: 0 }));
    const prefix = /^([\w.-]+) — (.+)$/.exec(session.title);
    const repo = prefix && !/^[A-Z]+-\d+$/.test(prefix[1]) ? prefix[1] : null;
    let parent = projectId;
    if (repo) {
      parent = `repo:${repo}`;
      count(parent, () => ({ id: parent, kind: "repo", label: repo, cards: 0 }));
      link(projectId, parent);
    }
    const id = `card:${session.id}`;
    nodes.set(id, { id, kind: "card", label: repo && prefix ? prefix[2] : session.title, projectId, session });
    link(parent, id);
  }
  return { nodes: [...nodes.values()], links: [...links.values()] };
}

// a card drifts away from its repo as it ages: 1d ≈ 34, 14d ≈ 63, 6w ≈ 80
function cardDistance(node: GraphNode): number {
  if (node.kind !== "card") return 32;
  const days = (Date.now() - Date.parse(node.session.last_touched)) / 86_400_000;
  return 24 + 10 * Math.log2(1 + (Number.isFinite(days) ? Math.max(0, Math.min(days, 365)) : 0));
}

type SimNode = SimulationNodeDatum & { id: string; kind: GraphNode["kind"] };
type SimLink = SimulationLinkDatum<SimNode> & { source: SimNode; target: SimNode };

export type GraphLayout = {
  fresh: boolean; // some node had no previous position
  positions: () => Map<string, Position>;
  tick: (count: number) => boolean; // true once the layout is at rest
};

// The web reader's d3-force layout, stepped by the caller; previous positions survive a board refresh.
export function graphLayout(graph: BoardGraph, previous?: ReadonlyMap<string, Position>): GraphLayout {
  const nodes: SimNode[] = graph.nodes.map(({ id, kind }) => ({ id, kind, ...previous?.get(id) }));
  // read before d3 seeds the missing positions
  const fresh = nodes.some((node) => node.x === undefined);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const graphNodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const links = graph.links.flatMap(({ source, target }): SimLink[] => {
    const a = byId.get(source), b = byId.get(target);
    return a && b ? [{ source: a, target: b }] : [];
  });
  const repoLink = ({ source, target }: SimLink) => source.kind === "project" && target.kind === "repo";
  const simulation = forceSimulation(nodes)
    .force("link", forceLink<SimNode, SimLink>(links)
      .distance((link) => repoLink(link) ? 90 : cardDistance(graphNodes.get(link.target.id)!) + (link.source.kind === "project" ? 8 : 0))
      .strength((link) => repoLink(link) ? 0.5 : 0.9))
    .force("charge", forceManyBody<SimNode>().strength(({ kind }) => kind === "project" ? -420 : kind === "repo" ? -140 : -36))
    .force("x", forceX(0).strength(0.04))
    .force("y", forceY(0).strength(0.06))
    .force("collide", forceCollide<SimNode>(({ kind }) => kind === "project" ? 44 : nodeRadius[kind] + 3))
    .stop();
  // a refresh nudges the settled graph instead of reshuffling it
  if (!fresh) simulation.alpha(0.15);
  const remaining = () => Math.ceil(Math.log(simulation.alphaMin() / simulation.alpha()) / Math.log(1 - simulation.alphaDecay()));
  return {
    fresh,
    positions: () => new Map(nodes.map(({ id, x, y }) => [id, { x: x ?? 0, y: y ?? 0 }])),
    tick: (count) => {
      const ticks = Math.min(count, remaining());
      if (ticks > 0) simulation.tick(ticks);
      return remaining() <= 0;
    },
  };
}

export function layoutGraph(graph: BoardGraph, previous?: ReadonlyMap<string, Position>): Map<string, Position> {
  const layout = graphLayout(graph, previous);
  layout.tick(Infinity);
  return layout.positions();
}

export function graphCards(graph: BoardGraph, id: string) {
  const targets = new Set(graph.links.filter(({ source }) => source === id).map(({ target }) => target));
  return graph.nodes.filter((node): node is Extract<GraphNode, { kind: "card" }> =>
    node.kind === "card" && (node.projectId === id || targets.has(node.id)))
    .sort((a, b) => b.session.last_touched.localeCompare(a.session.last_touched));
}
