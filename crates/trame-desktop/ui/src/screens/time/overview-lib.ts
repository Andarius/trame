// Pure helpers of Insights → Time → Overview: buckets, axis steps, the split treemap, the clock geometry.
export type Rect = { x: number; y: number; width: number; height: number };

// a y-axis step giving at most `count` gridlines up to `peak`
export function axisStep(peak: number, count = 5) {
  const steps = [0.5, 1, 2, 4, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000];
  return steps.find((s) => peak / s <= count) ?? 10 ** Math.ceil(Math.log10(peak / count));
}

// median of the values (mean of the two middle ones), 0 when empty
export function median(values: readonly number[]) {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return (s[Math.floor((s.length - 1) / 2)] + s[Math.floor(s.length / 2)]) / 2;
}

// how many items to skip between two shown labels so that each gets `room` px
export const labelEvery = (count: number, width: number, room = 64) => Math.max(1, Math.ceil(count / Math.max(1, Math.floor(width / room))));

// Binary split treemap: the list is cut where its running sum is closest to half, then each half is laid along
// the longer side, recursively. Returns one rect per input value, in input order; values ≤ 0 get none.
export function splitTreemap(values: readonly number[], box: Rect): (Rect | null)[] {
  const out: (Rect | null)[] = values.map(() => null);
  const items = values.flatMap((v, i) => v > 0 ? [i] : []);
  const divide = (list: number[], { x, y, width, height }: Rect) => {
    if (!list.length) return;
    if (list.length === 1) { out[list[0]] = { x, y, width, height }; return; }
    const total = list.reduce((s, i) => s + values[i], 0);
    let part = values[list[0]], cut = 1;
    while (cut < list.length - 1 && Math.abs(total / 2 - part) > Math.abs(total / 2 - part - values[list[cut]])) part += values[list[cut++]];
    const f = part / total;
    if (width >= height) {
      divide(list.slice(0, cut), { x, y, width: width * f, height });
      divide(list.slice(cut), { x: x + width * f, y, width: width * (1 - f), height });
    } else {
      divide(list.slice(0, cut), { x, y, width, height: height * f });
      divide(list.slice(cut), { x, y: y + height * f, width, height: height * (1 - f) });
    }
  };
  divide(items, box);
  return out;
}

// a point at `r` from (cx, cy), `hour` clockwise from 12 o'clock on a 24 h dial
export function dialPoint(cx: number, cy: number, hour: number, r: number): [number, number] {
  const a = (hour * Math.PI) / 12;
  return [cx + r * Math.sin(a), cy - r * Math.cos(a)];
}

// the polygon of one hour's sector, from radius r0 to r1, `half` hours either side of its centre
export function sector(cx: number, cy: number, hour: number, r0: number, r1: number, half = 0.38, steps = 8): [number, number][] {
  const outer = Array.from({ length: steps + 1 }, (_, i) => dialPoint(cx, cy, hour - half + (2 * half * i) / steps, r1));
  const inner = Array.from({ length: steps + 1 }, (_, i) => dialPoint(cx, cy, hour + half - (2 * half * i) / steps, r0));
  return [...outer, ...inner];
}

// the hour (0..23) under a point of the dial, null inside r0 or outside r1
export function dialHour(cx: number, cy: number, x: number, y: number, r0: number, r1: number) {
  const r = Math.hypot(x - cx, y - cy);
  if (r < r0 || r > r1) return null;
  const a = Math.atan2(x - cx, cy - y);
  return ((Math.round((a * 12) / Math.PI) % 24) + 24) % 24;
}

// runs by duration: < 15 min, 15–30, 30–60, ≥ 1 h
export const RUN_BINS = [{ lo: 0, hi: 15, label: "Under 15 min" }, { lo: 15, hi: 30, label: "15 to <30 min" }, { lo: 30, hi: 60, label: "30 to <60 min" }, { lo: 60, hi: Infinity, label: "1h or longer" }];
export function runBins(durations: readonly number[]) {
  return RUN_BINS.map((b) => ({ ...b, count: durations.filter((ms) => ms / 60_000 >= b.lo && ms / 60_000 < b.hi).length }));
}

// split a title into at most `lines` lines of about `chars` characters, the last one cut with an ellipsis
export function wrapText(text: string, chars: number, lines: number) {
  const cut = (s: string) => `${s.slice(0, Math.max(1, chars - 1))}…`;
  const out: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (next.length <= chars) line = next;
    else {
      if (line) out.push(line);
      line = word.length > chars ? cut(word) : word;
    }
  }
  if (line) out.push(line);
  if (out.length <= lines) return out;
  const kept = out.slice(0, lines);
  kept[lines - 1] = cut(`${kept[lines - 1]} ${out[lines]}`);
  return kept;
}
