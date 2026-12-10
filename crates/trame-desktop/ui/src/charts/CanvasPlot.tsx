import { useState, type MouseEvent } from "react";
import type { HostRef } from "../reconciler";
import type { CanvasShape } from "../reconciler/canvas";

export const chartColor = (i: number) => `chart-${(i % 8) + 1}`;
export const shortLabel = (text: string, length: number) => {
  const chars = Array.from(text);
  return chars.length > length ? `${chars.slice(0, Math.max(0, length - 1)).join("")}…` : text;
};

type Item = { label: string; color: string; value?: string };
type Tooltip = { x: number; y: number; label: string; items: Item[] };

export function pointerPosition(event: { currentTarget: EventTarget; clientX: number; clientY: number }) {
  const box = (event.currentTarget as unknown as HostRef).getBoundingClientRect();
  return { x: event.clientX - box.left, y: event.clientY - box.top };
}

function Dot({ color }: { color: string }) {
  return <div className="size-2 shrink-0 rounded-sm" style={{ backgroundColor: color }} />;
}

// recharts' legend: 9px squares, each name in its colour, sorted by name
export function Legend({ items }: { items: readonly Pick<Item, "label" | "color">[] }) {
  const sorted = [...items].sort((a, b) => a.label < b.label ? -1 : a.label > b.label ? 1 : 0);
  return (
    <div className="flex flex-row flex-wrap justify-center gap-x-2.5 gap-y-1 pt-2 text-[11.5px]">
      {sorted.map(({ label, color }, i) => (
        <div key={i} className="flex flex-row items-center gap-1">
          <div className="size-[9px] shrink-0" style={{ backgroundColor: color }} /><span style={{ color }}>{label}</span>
        </div>
      ))}
    </div>
  );
}

export function ChartTooltip({ tip, width, height }: { tip: Tooltip; width: number; height: number }) {
  if (!width || !height) return null;
  const tooltipWidth = Math.min(width, 180);
  const tooltipHeight = 28 + tip.items.length * 17;
  return (
    <div className="pointer-events-none absolute z-10 gap-1 rounded-md border border-overlay-border bg-panel-modal px-2 py-1.5 text-[11px] text-ink"
      style={{ width: tooltipWidth, left: Math.max(0, Math.min(width - tooltipWidth, tip.x + 12)), top: Math.max(0, Math.min(height - tooltipHeight, tip.y + 10)) }}>
      <span className="truncate font-medium">{tip.label}</span>
      {tip.items.map(({ label, value, color }, i) => (
        <div key={i} className="flex flex-row items-center gap-1.5 text-ink-soft">
          <Dot color={color} /><span className="min-w-0 flex-1 truncate">{label}</span><span className="shrink-0">{value}</span>
        </div>
      ))}
    </div>
  );
}

export function CanvasPlot({ height, label, draw }: {
  height: number;
  label: string;
  draw: (width: number, hover: { x: number; y: number } | null) => { shapes: CanvasShape[]; tip?: Tooltip };
}) {
  const [width, setWidth] = useState(0);
  const [hover, setHover] = useState<{ x: number; y: number } | null>(null);
  const { shapes, tip } = width > 0 ? draw(width, hover) : { shapes: [] };
  const move = (event: MouseEvent<HTMLDivElement>) => setHover(pointerPosition(event));
  return (
    <div className="relative w-full shrink-0" style={{ height }} onLayout={(box) => setWidth(box.width)}
      onMouseMove={move} onMouseLeave={() => setHover(null)}>
      <canvas className="pointer-events-none absolute inset-0 size-full" draw={shapes} role="img" aria-label={label} />
      {tip && <ChartTooltip tip={tip} width={width} height={height} />}
    </div>
  );
}
