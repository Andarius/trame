import { CanvasPlot, chartColor, Legend, shortLabel } from "./CanvasPlot";
import type { CanvasShape, Point } from "../reconciler/canvas";
import { type ChartValue, addValues, categoryTicks, chartExtent, compactNumber, linearScale, monotoneX, validValue } from "./scales";

export type CartesianDatum = { label: string; values: readonly ChartValue[]; color?: string };
export type CartesianProps = {
  data: readonly CartesianDatum[];
  series: readonly { label: string; color?: string }[];
  height?: number;
  formatValue?: (value: number, seriesIndex: number) => string;
  /** value axis labels; formatValue of the first series by default */
  formatTick?: (value: number) => string;
  showLegend?: boolean;
};

type ChartProps = CartesianProps & { kind: "bar" | "line" | "area"; stacked?: boolean; horizontal?: boolean };

// recharts as the web reader's chart sets it up: 11px ticks, a 56px value axis, a 30px category axis
const TICK = 11;
const BAR_GAP = 4;
const MAX_BAR = 28;
// Inter's average advance at the tick size, for label collisions
const textWidth = (text: string) => text.length * TICK * 0.55;

function CartesianChart({ data, series, height = 230, kind, stacked = false, horizontal = false, formatValue = compactNumber,
  formatTick, showLegend = series.length > 1 }: ChartProps) {
  const extent = chartExtent(data.map(({ values }) => values.slice(0, series.length)), stacked);
  const legend = series.map(({ label, color }, i) => ({ label, color: color ?? chartColor(i) }));
  const colorAt = (row: CartesianDatum, index: number) => (series.length === 1 && row.color) || legend[index].color;
  const tickLabel = formatTick ?? ((value: number) => formatValue(value, 0));

  return (
    <div className="w-full min-w-0">
      <CanvasPlot height={height} label={`${kind} chart of ${series.map(({ label }) => label).join(", ")}`} draw={(width, hover) => {
        const shapes: CanvasShape[] = [];
        if (!data.length || !series.length || width < 60 || height < 42) return { shapes };
        const axisWidth = horizontal ? Math.min(120, width / 3) : Math.min(56, width / 4);
        const left = axisWidth;
        const right = width - 16;
        const top = 8;
        const bottom = height - 30;
        const span = horizontal ? bottom - top : right - left;
        const categoryStart = horizontal ? top : left;
        // a line's categories are points reaching both ends; bars sit in bands
        const points = kind !== "bar" && !horizontal && data.length > 1;
        const slot = points ? span / (data.length - 1) : span / data.length;
        const center = (i: number) => categoryStart + (points ? i : i + 0.5) * slot;
        const scale = horizontal ? linearScale(extent, left, right) : linearScale(extent, bottom, top);
        const pos = scale.position;
        const zero = pos(0);
        const inside = hover && hover.x >= left && hover.x < right && hover.y >= top && hover.y < bottom;
        const along = inside ? (horizontal ? hover.y : hover.x) - categoryStart : 0;
        const hovered = !inside ? -1 : Math.max(0, Math.min(data.length - 1, points ? Math.round(along / slot) : Math.floor(along / slot)));

        if (hovered >= 0 && kind !== "bar") {
          const x = center(hovered);
          shapes.push({ kind: "path", points: horizontal ? [[left, x], [right, x]] : [[x, top], [x, bottom]], stroke: 1, color: "line" });
        } else if (hovered >= 0) {
          shapes.push({ kind: "rect", x: horizontal ? left : center(hovered) - slot / 2, y: horizontal ? center(hovered) - slot / 2 : top,
            width: horizontal ? right - left : slot, height: horizontal ? slot : bottom - top, color: "hover" });
        }
        for (const tick of scale.ticks) {
          const p = pos(tick);
          const line: Point[] = horizontal ? [[p, top], [p, bottom]] : [[left, p], [right, p]];
          shapes.push({ kind: "path", points: line, stroke: 1, color: "line-soft" });
          const align = horizontal ? (tick === scale.ticks.at(-1) ? "end" : "center") : "end";
          shapes.push({ kind: "text", x: horizontal ? p : left - 8, y: horizontal ? bottom + 7 : p - TICK * 0.65,
            text: shortLabel(tickLabel(tick), horizontal ? 13 : Math.floor(axisWidth / 6)), align, size: TICK, color: "ink-muted" });
        }
        shapes.push({ kind: "path", points: horizontal ? [[left, top], [left, bottom]] : [[left, bottom], [right, bottom]], stroke: 1, color: "line" });

        if (horizontal) {
          const length = Math.max(3, Math.floor((axisWidth - 6) / 6));
          const every = Math.max(1, Math.ceil(data.length / Math.max(1, Math.floor(span / 19))));
          data.forEach(({ label }, i) => {
            if (i % every === 0) shapes.push({ kind: "text", x: left - 6, y: center(i) - 6, text: shortLabel(label, length), align: "end", size: 10, color: "ink-muted" });
          });
        } else {
          const labels = data.map(({ label }, i) => ({ x: center(i), size: textWidth(label) }));
          for (const { index, x } of categoryTicks(labels, left, right)) {
            shapes.push({ kind: "text", x, y: bottom + 7, text: data[index].label, align: "center", size: TICK, color: "ink-muted" });
          }
        }

        if (kind === "bar") {
          // recharts' band: 10% gap either side, 4px between series, bars floored to whole pixels and capped at 28
          const groups = stacked ? 1 : series.length;
          const inset = slot * 0.1;
          const room = (slot - 2 * inset - (groups - 1) * BAR_GAP) / groups;
          const sub = room > 1 ? Math.floor(room) : room;
          const thickness = Math.min(sub, MAX_BAR);
          data.forEach((row, i) => {
            let positive = 0;
            let negative = 0;
            for (let j = 0; j < series.length; j++) {
              const value = row.values[j];
              if (!validValue(value) || value === 0) continue;
              const base = !stacked ? 0 : value < 0 ? negative : positive;
              const end = addValues(base, value);
              if (stacked && value < 0) negative = end;
              if (stacked && value > 0) positive = end;
              const start = Math.min(pos(base), pos(end));
              const length = Math.abs(pos(end) - pos(base));
              const offset = center(i) - slot / 2 + inset + (stacked ? 0 : j) * (sub + BAR_GAP) + (sub - thickness) / 2;
              const color = colorAt(row, j);
              const rect = horizontal ? { x: start, y: offset, width: length, height: thickness } : { x: offset, y: start, width: thickness, height: length };
              if (stacked) {
                // the web strokes stacked segments with 2px of surface
                shapes.push({ kind: "rect", color, ...(horizontal ? { ...rect, x: rect.x + 1, width: Math.max(0, rect.width - 2) }
                  : { ...rect, y: rect.y + 1, height: Math.max(0, rect.height - 2) }) });
              } else {
                // rounded only at the value's end: a rounded bar, squared off again at its base
                const radius = Math.min(4, thickness / 2, length);
                const shift = value > 0 === horizontal ? 0 : radius;
                shapes.push({ kind: "rect", color, radius, ...rect });
                shapes.push({ kind: "rect", color, ...(horizontal ? { ...rect, x: rect.x + shift, width: Math.max(0, rect.width - radius) }
                  : { ...rect, y: rect.y + shift, height: Math.max(0, rect.height - radius) }) });
              }
            }
          });
        } else {
          legend.forEach(({ color }, j) => {
            let run: Point[] = [];
            const dots: Point[] = [];
            const finish = () => {
              if (run.length > 1) {
                if (kind === "area") shapes.push({ kind: "path", points: [[run[0][0], zero], ...run, [run[run.length - 1][0], zero]], color, opacity: 0.19 });
                shapes.push({ kind: "path", points: kind === "line" ? monotoneX(run) : run, color, stroke: kind === "line" ? 2 : 1.75 });
              }
              run = [];
            };
            data.forEach((row, i) => {
              const value = row.values[j];
              if (!validValue(value)) { finish(); return; }
              const x = center(i);
              const y = pos(value);
              run.push([x, y]);
              dots.push([x, y]);
            });
            finish();
            // the web's dots: r=4 in the series colour ringed 2px in the surface; the hovered one grows by one
            const active = hovered >= 0 ? center(hovered) : NaN;
            for (const [x, y] of dots) {
              shapes.push({ kind: "circle", x, y, radius: x === active ? 6 : 5, color: "panel" });
              shapes.push({ kind: "circle", x, y, radius: x === active ? 4 : 3, color });
            }
          });
        }

        const row = data[hovered];
        const tip = hover && row ? { ...hover, label: row.label, items: legend.map(({ label }, i) => {
          const value = row.values[i];
          return { label, color: kind === "bar" ? colorAt(row, i) : legend[i].color, value: validValue(value) ? formatValue(value, i) : "—" };
        }) } : undefined;
        return { shapes, tip };
      }} />
      {showLegend && <Legend items={legend} />}
    </div>
  );
}

export function BarChart(props: CartesianProps & { stacked?: boolean; horizontal?: boolean }) {
  return <CartesianChart {...props} kind="bar" />;
}

export function LineChart(props: CartesianProps) {
  return <CartesianChart {...props} kind="line" />;
}

export function AreaChart(props: CartesianProps) {
  return <CartesianChart {...props} kind="area" />;
}
