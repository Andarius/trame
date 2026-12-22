// Pure helpers of the Time deep dive: treemap layout, lane packing, bins, axis steps.

export type Box = { x: number; y: number; w: number; h: number };

// squarified treemap (Bruls et al.): values ≤ 0 are dropped, largest first
export function squarify<T>(items: readonly { item: T; value: number }[], box: Box): (Box & { item: T })[] {
  const list = items.filter((i) => i.value > 0).sort((a, b) => b.value - a.value);
  const total = list.reduce((n, i) => n + i.value, 0);
  const out: (Box & { item: T })[] = [];
  if (!total || box.w <= 0 || box.h <= 0) return out;
  const scale = (box.w * box.h) / total;
  const areas = list.map((i) => ({ item: i.item, area: i.value * scale }));
  const worst = (row: { area: number }[], side: number) => {
    const s = row.reduce((n, r) => n + r.area, 0);
    const max = Math.max(...row.map((r) => r.area)), min = Math.min(...row.map((r) => r.area));
    return Math.max((side * side * max) / (s * s), (s * s) / (side * side * min));
  };
  const place = (row: { item: T; area: number }[], b: Box): Box => {
    const s = row.reduce((n, r) => n + r.area, 0);
    if (b.w >= b.h) {
      const w = Math.min(b.w, s / b.h);
      let y = b.y;
      for (const r of row) { const h = r.area / w; out.push({ item: r.item, x: b.x, y, w, h }); y += h; }
      return { x: b.x + w, y: b.y, w: b.w - w, h: b.h };
    }
    const h = Math.min(b.h, s / b.w);
    let x = b.x;
    for (const r of row) { const w = r.area / h; out.push({ item: r.item, x, y: b.y, w, h }); x += w; }
    return { x: b.x, y: b.y + h, w: b.w, h: b.h - h };
  };
  let rest = { ...box };
  let row: { item: T; area: number }[] = [];
  for (let i = 0; i < areas.length;) {
    const side = Math.min(rest.w, rest.h);
    if (!row.length || worst([...row, areas[i]], side) <= worst(row, side)) row.push(areas[i++]);
    else { rest = place(row, rest); row = []; }
  }
  if (row.length) place(row, rest);
  return out;
}

// first-fit lanes for intervals sorted by start; past `max` lanes, the lane freed first takes it
export function packLanes(spans: readonly { a: number; b: number }[], max = 4): { lane: number[]; count: number } {
  const ends: number[] = [];
  const lane = spans.map(({ a, b }) => {
    let i = ends.findIndex((end) => end <= a);
    if (i < 0) i = ends.length < max ? ends.length : ends.indexOf(Math.min(...ends));
    ends[i] = Math.max(ends[i] ?? -Infinity, b);
    return i;
  });
  return { lane, count: Math.max(1, ends.length) };
}

// count and sum of values per bin, edges ascending: [edges[i], edges[i+1]), last bin open-ended
export function bin(values: readonly number[], edges: readonly number[]): { count: number; sum: number }[] {
  const out = edges.map(() => ({ count: 0, sum: 0 }));
  for (const v of values) {
    let i = edges.length - 1;
    while (i > 0 && v < edges[i]) i--;
    out[i].count++;
    out[i].sum += v;
  }
  return out;
}

// trailing mean over the last `n` values, the window shrinking at the start
export const trailing = (values: readonly number[], n: number) =>
  values.map((_, i) => { const w = values.slice(Math.max(0, i - n + 1), i + 1); return w.reduce((s, v) => s + v, 0) / w.length; });

// a round axis step giving about `ticks` intervals up to max
export function niceStep(max: number, ticks = 4): number {
  if (max <= 0) return 1;
  const raw = max / ticks;
  const p = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 2.5, 5, 10].map((k) => k * p).find((s) => s >= raw) ?? 10 * p;
}

// cumulative shares of values sorted desc, and the first ranks (1-based) reaching 50% and 80%
export function pareto(values: readonly number[]) {
  const sorted = values.filter((v) => v > 0).sort((a, b) => b - a);
  const total = sorted.reduce((n, v) => n + v, 0);
  let run = 0;
  const cum = sorted.map((v) => (run += v) / (total || 1));
  const reach = (q: number) => cum.findIndex((c) => c >= q - 1e-9) + 1;
  return { sorted, cum, half: reach(0.5), most: reach(0.8) };
}
