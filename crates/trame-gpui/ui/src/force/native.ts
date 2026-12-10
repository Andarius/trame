// d3-force's API with the ticks run natively (src/force.rs), for the graphs Hermes lays out too slowly.
// Each force reads its accessors when it joins the simulation or a setter runs, as d3 does.
import * as d3 from "d3-force";

type Datum = { index?: number; x?: number; y?: number; vx?: number; vy?: number; fx?: number | null; fy?: number | null };
type Accessor<T> = number | ((d: T, i: number, all: T[]) => number);
type End<N> = N | string | number;

declare global {
  var __trameForceTicks: ((state: ArrayBuffer, params: ArrayBuffer) => void) | undefined;
}

const HEADER = 7;
const NATIVE = Symbol("native force");
const fn = <T>(v: Accessor<T>) => (typeof v === "function" ? v : () => +v);

// a force's record in the params buffer (layout in src/force.rs); `readBack` keeps what the ticks changed
type Native = { record: Float64Array; readBack?: (params: Float64Array, at: number) => void };
type NativeForce = { [NATIVE]: Native; initialize: (nodes: Datum[]) => void };

function record(head: number[], body: ArrayLike<number> = []) {
  const out = new Float64Array(head.length + body.length);
  out.set(head);
  out.set(body, head.length);
  return out;
}

export function forceLink<N extends Datum, L extends { source: End<N>; target: End<N>; index?: number }>(links: L[] = []) {
  let id: (d: N, i: number, all: N[]) => string | number = (d) => d.index!;
  let strength: Accessor<L> | null = null;
  let distance: Accessor<L> = 30;
  let iterations = 1;
  let nodes: N[] | null = null;
  const native: Native = { record: record([1, 1, 0]) };
  const at = (d: End<N>) => (d as N).index!;
  const update = () => {
    if (!nodes) return;
    const all = nodes;
    const byId = new Map(all.map((d, i) => [id(d, i, all), d]));
    const find = (v: End<N>) => {
      if (typeof v === "object") return v;
      const node = byId.get(v);
      if (!node) throw new Error("node not found: " + v);
      return node;
    };
    const count = new Array<number>(all.length).fill(0);
    links.forEach((link, i) => {
      link.index = i;
      link.source = find(link.source);
      link.target = find(link.target);
      count[at(link.source)] += 1;
      count[at(link.target)] += 1;
    });
    const s = strength === null ? (l: L) => 1 / Math.min(count[at(l.source)], count[at(l.target)]) : fn(strength);
    const d = fn(distance);
    const body = new Float64Array(links.length * 5);
    links.forEach((l, i) => {
      const bias = count[at(l.source)] / (count[at(l.source)] + count[at(l.target)]);
      body.set([at(l.source), at(l.target), +d(l, i, links), +s(l, i, links), bias], i * 5);
    });
    native.record = record([1, iterations, links.length], body);
  };
  const force = {
    [NATIVE]: native,
    initialize: (all: Datum[]) => ((nodes = all as N[]), update()),
    links: (v: L[]) => ((links = v), update(), force),
    id: (v: typeof id) => ((id = v), force),
    iterations: (v: number) => ((iterations = +v), update(), force),
    strength: (v: Accessor<L>) => ((strength = v), update(), force),
    distance: (v: Accessor<L>) => ((distance = v), update(), force),
  };
  return force;
}

export function forceManyBody<N extends Datum>() {
  let strength: Accessor<N> = -30;
  let theta2 = 0.81, min2 = 1, max2 = Infinity;
  let nodes: N[] | null = null;
  const native: Native = { record: record([2, theta2, min2, max2]) };
  const update = () => {
    if (nodes) native.record = record([2, theta2, min2, max2], nodes.map((d, i, all) => +fn(strength)(d, i, all)));
  };
  const force = {
    [NATIVE]: native,
    initialize: (all: Datum[]) => ((nodes = all as N[]), update()),
    strength: (v: Accessor<N>) => ((strength = v), update(), force),
    theta: (v: number) => ((theta2 = v * v), update(), force),
    distanceMin: (v: number) => ((min2 = v * v), update(), force),
    distanceMax: (v: number) => ((max2 = v * v), update(), force),
  };
  return force;
}

function toward<N extends Datum>(kind: 3 | 4, target: Accessor<N> = 0) {
  let strength: Accessor<N> = 0.1;
  let nodes: N[] | null = null;
  const native: Native = { record: record([kind]) };
  const update = () => {
    if (!nodes) return;
    native.record = record([kind], nodes.flatMap((d, i, all) => {
      const t = +fn(target)(d, i, all);
      return [t, Number.isNaN(t) ? 0 : +fn(strength)(d, i, all)];
    }));
  };
  const force = {
    [NATIVE]: native,
    initialize: (all: Datum[]) => ((nodes = all as N[]), update()),
    strength: (v: Accessor<N>) => ((strength = v), update(), force),
  };
  return force;
}

export const forceX = <N extends Datum>(x?: Accessor<N>) => toward<N>(3, x);
export const forceY = <N extends Datum>(y?: Accessor<N>) => toward<N>(4, y);

export function forceCollide<N extends Datum>(radius: Accessor<N> = 1) {
  let strength = 1, iterations = 1;
  let nodes: N[] | null = null;
  const native: Native = { record: record([5, strength, iterations]) };
  const update = () => {
    if (nodes) native.record = record([5, strength, iterations], nodes.map((d, i, all) => +fn(radius)(d, i, all)));
  };
  const force = {
    [NATIVE]: native,
    initialize: (all: Datum[]) => ((nodes = all as N[]), update()),
    radius: (v: Accessor<N>) => ((radius = v), update(), force),
    strength: (v: number) => ((strength = +v), update(), force),
    iterations: (v: number) => ((iterations = +v), update(), force),
  };
  return force;
}

export type LabelGeometry = { label: boolean; r: number; w: number; fs: number; h: number; half: number };
const SIDES = ["r", "l", "t", "b"] as const;
type Side = (typeof SIDES)[number];

// the k8s graph's label force: boxes pushed apart, each label moved to its least crowded side (`side`)
export function forceLabelBoxes(geometry: LabelGeometry[], push: number, pickEvery: number) {
  let nodes: (Datum & { side?: Side })[] = [];
  const native: Native = {
    record: record([6, push, pickEvery, 0]),
    readBack: (params, at) => {
      const n = nodes.length;
      native.record.set(params.subarray(at, at + native.record.length));
      nodes.forEach((d, i) => void (d.side = SIDES[native.record[4 + n * 6 + i]]));
    },
  };
  return {
    [NATIVE]: native,
    initialize: (all: Datum[]) => {
      if (all.length !== geometry.length) throw new Error("label geometry does not match the nodes");
      nodes = all;
      const n = all.length;
      const body = new Float64Array(n * 8);
      geometry.forEach((g, i) => body.set([g.label ? 1 : 0, g.r, g.w, g.fs, g.h, g.half], i * 6));
      nodes.forEach((d, i) => {
        body[n * 6 + i] = Math.max(0, SIDES.indexOf(d.side ?? "r"));
        body[n * 7 + i] = i;
      });
      native.record = record([6, push, pickEvery, 0], body);
    },
  };
}

// pulls each node to `depth * ring` from its root; `info` is [root index or -1, depth] per node
export function forceRingsTo(info: [number, number][], ring: number) {
  const native: Native = { record: record([7, ring], info.flat()) };
  return {
    [NATIVE]: native,
    initialize: (all: Datum[]) => {
      if (all.length !== info.length) throw new Error("ring info does not match the nodes");
    },
  };
}

type Get<T, S> = { (): T; (v: T): S };
export type Simulation<N> = {
  tick: (iterations?: number) => Simulation<N>;
  restart: () => Simulation<N>;
  stop: () => Simulation<N>;
  nodes: Get<N[], Simulation<N>>;
  alpha: Get<number, Simulation<N>>;
  alphaMin: Get<number, Simulation<N>>;
  alphaDecay: Get<number, Simulation<N>>;
  alphaTarget: Get<number, Simulation<N>>;
  velocityDecay: Get<number, Simulation<N>>;
  force: (name: string, ...set: unknown[]) => unknown;
  on: (name: string, listener: ((this: unknown) => void) | null) => Simulation<N>;
};

export function forceSimulation<N extends Datum>(nodes: N[] = []) {
  let alpha = 1, alphaMin = 0.001, alphaDecay = 1 - Math.pow(alphaMin, 1 / 300), alphaTarget = 0, velocityDecay = 0.6;
  let random = 1; // d3's lcg seed
  const forces = new Map<string, NativeForce>();
  const listeners = new Map<string, (this: unknown) => void>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let state = new Float64Array(0);

  const emit = (type: string) => {
    for (const [name, listener] of listeners) if (name.split(".")[0] === type) listener.call(simulation);
  };
  // d3-timer: one step a frame until alpha drops below alphaMin
  const step = () => {
    timer = null;
    tick();
    emit("tick");
    if (alpha < alphaMin) emit("end");
    else if (timer === null) timer = setTimeout(step, 1000 / 60);
  };
  const initializeNodes = () => {
    const initialRadius = 10, initialAngle = Math.PI * (3 - Math.sqrt(5));
    nodes.forEach((node, i) => {
      node.index = i;
      if (node.fx != null) node.x = node.fx;
      if (node.fy != null) node.y = node.fy;
      if (isNaN(node.x as number) || isNaN(node.y as number)) {
        const radius = initialRadius * Math.sqrt(0.5 + i), angle = i * initialAngle;
        node.x = radius * Math.cos(angle);
        node.y = radius * Math.sin(angle);
      }
      if (isNaN(node.vx as number) || isNaN(node.vy as number)) node.vx = node.vy = 0;
    });
  };
  const tick = (iterations = 1): Simulation<N> => {
    const ticks = globalThis.__trameForceTicks;
    if (!ticks) throw new Error("native force ticks are not available");
    const n = nodes.length;
    const all = [...forces.values()].map((f) => f[NATIVE]);
    const params = new Float64Array(all.reduce((sum, f) => sum + f.record.length, 0));
    const offsets: number[] = [];
    all.reduce((at, f) => (offsets.push(at), params.set(f.record, at), at + f.record.length), 0);
    if (state.length !== HEADER + n * 6) state = new Float64Array(HEADER + n * 6);
    state.set([alpha, alphaTarget, alphaDecay, velocityDecay, random, iterations, n]);
    nodes.forEach((d, i) => state.set([d.x!, d.y!, d.vx!, d.vy!, d.fx ?? NaN, d.fy ?? NaN], HEADER + i * 6));
    ticks(state.buffer as ArrayBuffer, params.buffer as ArrayBuffer);
    alpha = state[0];
    random = state[4];
    nodes.forEach((d, i) => {
      const at = HEADER + i * 6;
      d.x = state[at];
      d.y = state[at + 1];
      d.vx = state[at + 2];
      d.vy = state[at + 3];
    });
    all.forEach((f, i) => f.readBack?.(params, offsets[i]));
    return simulation;
  };
  const prop = (get: () => number, set: (v: number) => void) =>
    ((...a: number[]) => (a.length ? (set(+a[0]), simulation) : get())) as Get<number, Simulation<N>>;

  initializeNodes();
  timer = setTimeout(step, 1000 / 60);
  const simulation: Simulation<N> = {
    tick,
    restart: () => ((timer ??= setTimeout(step, 1000 / 60)), simulation),
    stop: () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      return simulation;
    },
    nodes: ((...a: N[][]) => (a.length ? ((nodes = a[0]), initializeNodes(), forces.forEach((f) => f.initialize(nodes)), simulation) : nodes)) as Get<N[], Simulation<N>>,
    alpha: prop(() => alpha, (v) => (alpha = v)),
    alphaMin: prop(() => alphaMin, (v) => (alphaMin = v)),
    alphaDecay: prop(() => alphaDecay, (v) => (alphaDecay = v)),
    alphaTarget: prop(() => alphaTarget, (v) => (alphaTarget = v)),
    velocityDecay: prop(() => 1 - velocityDecay, (v) => (velocityDecay = 1 - v)),
    force: (name: string, ...set: unknown[]) => {
      if (!set.length) return forces.get(name);
      const force = set[0];
      if (force == null) forces.delete(name);
      else if (typeof force !== "object" || !(NATIVE in force)) throw new Error(`force "${name}" has no native version`);
      else {
        (force as NativeForce).initialize(nodes);
        forces.set(name, force as NativeForce);
      }
      return simulation;
    },
    on: (name: string, listener: ((this: unknown) => void) | null) => {
      if (listener) listeners.set(name, listener);
      else listeners.delete(name);
      return simulation;
    },
  };
  return simulation;
}

export const nativeForces = { forceSimulation, forceLink, forceManyBody, forceX, forceY, forceCollide, forceLabelBoxes, forceRingsTo };

// d3's own where the host has no native ticks (node tests)
export const forces = (typeof globalThis.__trameForceTicks === "function" ? nativeForces : d3) as unknown as
  Pick<typeof d3, "forceSimulation" | "forceLink" | "forceManyBody" | "forceX" | "forceY" | "forceCollide">;
