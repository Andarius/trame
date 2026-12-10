export type ChartValue = number | null | undefined;

export function validValue(value: ChartValue): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function addValues(a: number, b: number): number {
  return Math.max(-Number.MAX_VALUE, Math.min(Number.MAX_VALUE, a + b));
}

export function chartExtent(rows: readonly (readonly ChartValue[])[], stacked = false): [number, number] {
  let min = 0;
  let max = 0;
  for (const values of rows) {
    let positive = 0;
    let negative = 0;
    for (const value of values) {
      if (!validValue(value)) continue;
      if (!stacked) {
        min = Math.min(min, value);
        max = Math.max(max, value);
      } else if (value < 0) {
        negative = addValues(negative, value);
      } else {
        positive = addValues(positive, value);
      }
    }
    min = Math.min(min, negative);
    max = Math.max(max, positive);
  }
  return [min, max];
}

// recharts steps ticks in decimal arithmetic: an exact decimal, m × 10^e, keeps its ceilings exact
type Dec = { m: bigint; e: number };
const TEN = BigInt(10);
const ZERO: Dec = { m: BigInt(0), e: 0 };

function dec(value: number): Dec {
  const [mantissa, exponent = "0"] = String(value).split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  return { m: BigInt(whole + fraction), e: Number(exponent) - fraction.length };
}

const decNumber = ({ m, e }: Dec) => Number(`${m}e${e}`);

function aligned(a: Dec, b: Dec): [bigint, bigint, number] {
  const e = Math.min(a.e, b.e);
  return [a.m * TEN ** BigInt(a.e - e), b.m * TEN ** BigInt(b.e - e), e];
}

function decAdd(a: Dec, b: Dec, sign = 1): Dec {
  const [x, y, e] = aligned(a, b);
  return { m: sign < 0 ? x - y : x + y, e };
}

function decTimes(a: Dec, k: number): Dec {
  return { m: a.m * BigInt(k), e: a.e };
}

/** a / b to twenty more digits, then the nearest double, as decimal.js-light's div(...).toNumber(). */
function decRatio(a: Dec, b: Dec): number {
  const [x, y] = aligned(a, b);
  return decNumber({ m: x * TEN ** BigInt(20) / y, e: -20 });
}

function decTrunc(a: Dec, b: Dec): number {
  const [x, y] = aligned(a, b);
  return Number(x / y);
}

// floor(log10(|value|)) + 1, on the double as recharts' getDigitCount reads it
const digitCount = (value: number) => value === 0 ? 1 : Math.floor(Math.log10(Math.abs(value))) + 1;

// recharts 3's "adaptive" step: the rough step rounded up to a multiple of 0.05 or 0.1 of its magnitude
function adaptiveStep(rough: Dec, correction: number): Dec | null {
  if (rough.m <= BigInt(0)) return null;
  const digits = digitCount(decNumber(rough));
  const coarse = digits === 1;
  const units = Math.ceil(decNumber({ m: rough.m * BigInt(coarse ? 10 : 20), e: rough.e - digits })) + correction;
  return dec(Number(`${units * (coarse ? 1 : 5)}e${digits - (coarse ? 1 : 2)}`));
}

function niceStep(min: number, max: number, count: number, correction = 0): { step: Dec; middle: Dec; below: number; above: number } | null {
  if (!Number.isFinite((max - min) / (count - 1))) return null;
  // a domain around zero keeps a tick at 0 and one either side
  const n = min < 0 && max > 0 ? Math.max(count, 3) : count;
  const low = dec(min), high = dec(max);
  const span = decAdd(high, low, -1);
  // twenty digits, as decimal.js-light divides
  const rough = { m: span.m * TEN ** BigInt(20) / BigInt(n - 1), e: span.e - 20 };
  const step = adaptiveStep(rough, correction);
  if (!step || step.m <= BigInt(0) || !Number.isFinite(decNumber(step))) return null;
  let middle = ZERO;
  if (min > 0 || max < 0) {
    const sum = decAdd(low, high);
    middle = decTimes(step, decTrunc({ m: sum.m * BigInt(5), e: sum.e - 1 }, step));
  }
  let below = Math.ceil(decRatio(decAdd(middle, low, -1), step));
  let above = Math.ceil(decRatio(decAdd(high, middle, -1), step));
  const total = below + above + 1;
  if (total > n) return niceStep(min, max, n, correction + 1);
  if (total < n && max > 0) above += n - total;
  else if (total < n) below += n - total;
  return { step, middle, below, above };
}

/** recharts' getNiceTickValues for a number axis whose domain is [0, "auto"]: ticks may reach past the data. */
export function niceTicks(extent: readonly [number, number], count = 5): number[] {
  const [min, max] = extent[0] > extent[1] ? [extent[1], extent[0]] : extent;
  if (min === max) {
    let step = 1;
    let middle = min;
    if (!Number.isInteger(min) && Math.abs(min) < 1) {
      step = 10 ** (digitCount(min) - 1);
      middle = Math.floor(Number((min / step).toPrecision(12))) * step;
    } else if (!Number.isInteger(min)) middle = Math.floor(min);
    else if (min === 0) middle = Math.floor((count - 1) / 2);
    const center = Math.floor((count - 1) / 2);
    return Array.from({ length: count }, (_, i) => Number((middle + (i - center) * step).toPrecision(12)));
  }
  const nice = niceStep(min, max, Math.max(count, 2));
  if (!nice) return min < 0 && max > 0 ? [min, 0, max] : [min, max];
  const { step, middle, below, above } = nice;
  return Array.from({ length: below + above + 1 }, (_, i) => decNumber(decAdd(middle, decTimes(step, i - below))));
}

/** The axis scale: its nice ticks, and the domain widened to them as recharts does. */
export function linearScale(extent: readonly [number, number], from: number, to: number, count = 5) {
  const ticks = niceTicks(extent, count);
  const start = Math.min(extent[0], ticks[0]);
  const end = Math.max(extent[1], ticks[ticks.length - 1]);
  const span = end - start;
  const unit = Math.max(Math.abs(start), Math.abs(end)) || 1;
  const fraction = !span ? () => 0.5 : Number.isFinite(span)
    ? (value: number) => (value - start) / span
    : (value: number) => (value / unit - start / unit) / (end / unit - start / unit);
  return { ticks, position: (value: number) => from + fraction(value) * (to - from) };
}

export function compactNumber(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const magnitude = Math.abs(value);
  const scale = [1e12, 1e9, 1e6, 1e3].find((n) => magnitude >= n);
  if (scale) {
    const suffix = scale === 1e12 ? "T" : scale === 1e9 ? "B" : scale === 1e6 ? "M" : "K";
    return `${Number((value / scale).toFixed(1))}${suffix}`;
  }
  return magnitude > 0 && magnitude < 0.01 ? value.toExponential(1) : String(Number(value.toFixed(2)));
}

export type CategoryTick = { index: number; x: number };

/** recharts' "preserveStartEnd" interval: the last label always shows, shifted inside, then labels from the start that keep `gap`. */
export function categoryTicks(labels: readonly { x: number; size: number }[], start: number, end: number, gap = 5): CategoryTick[] {
  const fits = (x: number, size: number, from: number, to: number) =>
    x >= from && x <= to && x - size / 2 >= from && x + size / 2 <= to;
  const last = labels.length - 1;
  let tail: CategoryTick | null = null;
  let to = end;
  if (last >= 0) {
    const { x, size } = labels[last];
    const at = Math.min(x, end - size / 2);
    if (fits(at, size, start, to)) {
      tail = { index: last, x: at };
      to = at - size / 2 - gap;
    }
  }
  const shown: CategoryTick[] = [];
  let from = start;
  for (let index = 0; index < last; index++) {
    const { x, size } = labels[index];
    const at = index === 0 ? Math.max(x, start + size / 2) : x;
    if (!fits(at, size, from, to)) continue;
    shown.push({ index, x: at });
    from = at + size / 2 + gap;
  }
  return tail ? [...shown, tail] : shown;
}

type XY = readonly [number, number];
const slopeSign = (value: number) => value < 0 ? -1 : 1;

/** d3-shape's curveMonotoneX (recharts' type="monotone"), flattened to a polyline for the canvas. */
export function monotoneX(points: readonly XY[], samples = 12): [number, number][] {
  const n = points.length;
  if (n < 3) return points.map(([x, y]) => [x, y]);
  const tangents = new Array<number>(n).fill(0);
  for (let i = 1; i < n - 1; i++) {
    const [x0, y0] = points[i - 1], [x1, y1] = points[i], [x2, y2] = points[i + 1];
    const h0 = x1 - x0, h1 = x2 - x1;
    const s0 = (y1 - y0) / (h0 || (h1 < 0 ? -0 : 0)), s1 = (y2 - y1) / (h1 || (h0 < 0 ? -0 : 0));
    const p = (s0 * h1 + s1 * h0) / (h0 + h1);
    tangents[i] = (slopeSign(s0) + slopeSign(s1)) * Math.min(Math.abs(s0), Math.abs(s1), 0.5 * Math.abs(p)) || 0;
  }
  const end = (a: XY, b: XY, t: number) => {
    const h = b[0] - a[0];
    return h ? (3 * (b[1] - a[1]) / h - t) / 2 : t;
  };
  tangents[0] = end(points[0], points[1], tangents[1]);
  tangents[n - 1] = end(points[n - 2], points[n - 1], tangents[n - 2]);
  const out: [number, number][] = [[points[0][0], points[0][1]]];
  for (let i = 0; i < n - 1; i++) {
    const [x0, y0] = points[i], [x1, y1] = points[i + 1];
    const dx = (x1 - x0) / 3;
    const c0 = y0 + dx * tangents[i], c1 = y1 - dx * tangents[i + 1];
    for (let k = 1; k <= samples; k++) {
      const t = k / samples, u = 1 - t;
      out.push([u * u * u * x0 + 3 * u * u * t * (x0 + dx) + 3 * u * t * t * (x1 - dx) + t * t * t * x1,
        u * u * u * y0 + 3 * u * u * t * c0 + 3 * u * t * t * c1 + t * t * t * y1]);
    }
  }
  return out;
}
