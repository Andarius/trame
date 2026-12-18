// Shared bits of the Time deep dive: a clickable canvas plot, outlines, row helpers.
import { useState, type ReactNode } from "react";
import { pointerPosition } from "../../charts/CanvasPlot";
import { ChartTooltip, type CanvasShape } from "./kit";
import type { TimeModel } from "./model";

export type Tip = { x: number; y: number; label: string; items: { label: string; color: string; value?: string }[] };
export type Drawn = { shapes: CanvasShape[]; tip?: Tip; pick?: (p: { x: number; y: number }) => void };

// CanvasPlot with a click handler: `pick` comes from the same draw as the shapes, so it sees their layout
export function Plot({ height, label, draw }: { height: number; label: string; draw: (width: number, hover: { x: number; y: number } | null) => Drawn }) {
  const [width, setWidth] = useState(0);
  const [hover, setHover] = useState<{ x: number; y: number } | null>(null);
  const out: Drawn = width > 0 ? draw(width, hover) : { shapes: [] };
  return (
    <div className={`relative w-full shrink-0 ${out.pick ? "cursor-pointer" : ""}`} style={{ height }} onLayout={(box) => setWidth(box.width)}
      onMouseMove={(e) => setHover(pointerPosition(e))} onMouseLeave={() => setHover(null)}
      onClick={(e) => out.pick?.(pointerPosition(e))}>
      <canvas className="pointer-events-none absolute inset-0 size-full" draw={out.shapes} role="img" aria-label={label} />
      {out.tip && <ChartTooltip tip={out.tip} width={width} height={height} />}
    </div>
  );
}

// a rectangle's outline as a stroked path
export const outline = (x: number, y: number, w: number, h: number, color: string, stroke = 1.5): CanvasShape =>
  ({ kind: "path", color, stroke, points: [[x, y], [x + w, y], [x + w, y + h], [x, y + h], [x, y]] });

export const line = (x1: number, y1: number, x2: number, y2: number, color = "line", stroke = 1, opacity?: number): CanvasShape =>
  ({ kind: "path", color, stroke, opacity, points: [[x1, y1], [x2, y2]] });

// a dashed segment, as short strokes
export function dashed(x1: number, y1: number, x2: number, y2: number, color = "ink-faint", dash = 4): CanvasShape[] {
  const len = Math.hypot(x2 - x1, y2 - y1);
  const out: CanvasShape[] = [];
  for (let s = 0; s < len; s += dash * 2) {
    const e = Math.min(len, s + dash);
    out.push(line(x1 + ((x2 - x1) * s) / len, y1 + ((y2 - y1) * s) / len, x1 + ((x2 - x1) * e) / len, y1 + ((y2 - y1) * e) / len, color, 1));
  }
  return out;
}

export const text = (x: number, y: number, t: string, size = 10, color = "ink-faint", align: "start" | "center" | "end" = "start", weight?: number): CanvasShape =>
  ({ kind: "text", x, y, text: t, size, color, align, weight });

// width of a text in px, roughly, to truncate canvas labels
export const fit = (t: string, px: number, size = 10) => {
  const n = Math.floor(px / (size * 0.56));
  return n <= 1 ? "" : t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

// small caps column header
export function Head({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <span className={`text-[10px] font-medium tracking-[0.6px] text-ink-faint ${className}`}>{children}</span>;
}

// story-level helpers every sub-tab reads
export function derive(model: TimeModel) {
  const storySum = model.stories.reduce((n, s) => n + s.total, 0); // Σ union time per story: a minute shared by 3 stories counts 3×
  const cardTitle = new Map(model.cards.map((c) => [c.id, c.title]));
  const storyTitle = new Map(model.stories.map((s) => [s.id, s.title]));
  const mainId = model.main?.id ?? null;
  return { storySum, cardTitle, storyTitle, mainId };
}
export type Derived = ReturnType<typeof derive>;
