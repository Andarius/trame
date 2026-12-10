import { CanvasPlot, chartColor, Legend } from "./CanvasPlot";
import type { CanvasShape, Point } from "../reconciler/canvas";
import { compactNumber, validValue } from "./scales";

const RADIAN = Math.PI / 180;

export function DonutChart({ data, height = 220, donut = true, formatValue = compactNumber, showLegend = true }: {
  data: readonly { label: string; value: number; color?: string }[];
  height?: number;
  donut?: boolean;
  formatValue?: (value: number) => string;
  showLegend?: boolean;
}) {
  const slices = data.map((item, i) => ({ ...item, color: item.color ?? chartColor(i) }))
    .filter(({ value }) => validValue(value) && value > 0);
  const max = slices.reduce((largest, { value }) => Math.max(largest, value), 0);
  const total = slices.reduce((sum, { value }) => sum + value / max, 0);
  return (
    <div className="min-w-0 w-full">
      <CanvasPlot height={height} label={donut ? "Donut chart" : "Pie chart"} draw={(width, hover) => {
        const shapes: CanvasShape[] = [];
        if (!total) return { shapes: [{ kind: "text", x: width / 2, y: height / 2 - 6, text: "No positive values", size: 11, color: "ink-muted", align: "center" }] };
        // recharts' Pie as the web sets it: 78% and 56% of the half box, from 3 o'clock anticlockwise, 1° apart
        const center = { x: width / 2, y: height / 2 };
        const half = Math.min(width - 10, height - 10) / 2;
        const radius = half * 0.78;
        const hole = donut ? half * 0.56 : 0;
        const padding = slices.length > 1 ? 1 : 0;
        const sweep = 360 - slices.length * padding;
        const at = (degrees: number, r: number): Point => [center.x + r * Math.cos(degrees * RADIAN), center.y - r * Math.sin(degrees * RADIAN)];
        const arc = (a: number, b: number, r: number): Point[] => {
          const count = Math.max(1, Math.ceil((b - a) / 3));
          return Array.from({ length: count + 1 }, (_, i) => at(a + ((b - a) * i) / count, r));
        };
        const r = hover ? Math.hypot(hover.x - center.x, hover.y - center.y) : -1;
        const angle = hover ? (Math.atan2(center.y - hover.y, hover.x - center.x) / RADIAN + 360) % 360 : -1;
        let start = 0;
        let picked: typeof slices[number] | undefined;
        slices.forEach((slice, i) => {
          if (i > 0) start += padding;
          const end = start + ((slice.value / max) / total) * sweep;
          if (r >= hole && r <= radius && angle >= start && angle < end) picked = slice;
          // the web strokes each sector 2px in the surface: its edges sit a pixel in
          const outer = arc(start + 1 / RADIAN / radius, end - 1 / RADIAN / radius, radius - 1);
          const inner: Point[] = hole ? arc(start + 1 / RADIAN / hole, end - 1 / RADIAN / hole, hole + 1).reverse() : [[center.x, center.y]];
          shapes.push({ kind: "path", points: [...outer, ...inner], color: slice.color });
          start = end;
        });
        const tip = hover && picked ? { ...hover, label: picked.label,
          items: [{ label: `${(((picked.value / max) / total) * 100).toFixed(1)}%`, value: formatValue(picked.value), color: picked.color }] } : undefined;
        return { shapes, tip };
      }} />
      {showLegend && <Legend items={slices} />}
    </div>
  );
}
