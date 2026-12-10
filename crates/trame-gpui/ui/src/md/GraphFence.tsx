// Adapted from Trame app/web/src/md/md-diagrams.tsx (GraphBlock, licenses/trame-MIT.txt).
import { useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";
import type { HostRef } from "../reconciler";
import { resolvedTheme, subscribeResolvedTheme } from "../reconciler/services";
import { edgeGeometry, parseGraph, type EdgeGeo, type GNode, type Graph, type GraphStyle, type Rect, type Tone } from "./graph";
import { CodeBlock } from "./md-highlight";
import { Inline, type LinkHandler } from "./md-inline";

// Class fragments a tone overrides; backgrounds stay opaque since the lit ring is a shadow under the box.
type Paint = { bg: string; border: string; text: string; dashed?: boolean };
type Look = {
  frame: string;
  shape: string; // node radius and border widths
  base: Paint;
  tones: Record<Tone, Partial<Paint>>;
  group: string;
  groupBorder: string;
  groupTones: Record<Tone, string>;
  sub: string;
  halo: string; // edge-label background: the frame's surface colour
  edge: string; // colours below are rasterized into the edge layer
  edgeTones: Record<Tone, string>;
  width: number;
  outline?: { base: string; tones: Record<Tone, string> }; // sketch: wobbly outlines drawn with the edges
  flow?: boolean; // every line dashed
  glow?: boolean;
};

const LIT = "#c98a63";
// tones never rely on colour alone
const MARK: Record<Tone, string> = { bad: "✕", warn: "!", good: "✓" };

function lookSet(dark: boolean): Record<GraphStyle, Look> {
  return {
    plain: {
      frame: "border border-line bg-block text-ink",
      shape: "rounded-lg border",
      base: { bg: "bg-panel", border: "border-chipline", text: "text-ink" },
      tones: {
        bad: { border: "border-blocked/70", text: "text-blocked" },
        warn: { border: "border-paused/70" },
        good: { border: "border-active/70", text: "text-active", dashed: true },
      },
      group: `rounded-xl border ${dark ? "bg-[#101217]" : "bg-[#f5f6f8]"}`,
      groupBorder: "border-line",
      groupTones: { bad: "border-blocked/60", warn: "border-paused/60", good: "border-active/60" },
      sub: "text-ink-muted",
      halo: dark ? "#0e1014" : "#eef0f3",
      edge: dark ? "#8b93a3" : "#626a7c",
      edgeTones: { bad: "#e06c75", warn: "#e3c567", good: "#7bd88f" },
      width: 1.6,
    },
    workshop: {
      frame: "border border-[#dde2dc] bg-[#f2f4f1] text-[#1c2321]",
      shape: "rounded-lg border",
      base: { bg: "bg-[#f2f4f1]", border: "border-transparent", text: "text-[#1c2321]" },
      tones: {
        bad: { bg: "bg-[#f7e3df]", text: "text-[#b23a2e]" },
        warn: { bg: "bg-[#f5ead3]", text: "text-[#8a5a12]" },
        good: { bg: "bg-[#dceae4]", text: "text-[#2f6f62]", border: "border-[#2f6f62]", dashed: true },
      },
      group: "rounded-xl border-[1.5px] bg-white",
      groupBorder: "border-[#8d958e]",
      groupTones: { bad: "border-[#b23a2e]", warn: "border-[#a8701a]", good: "border-[#2f6f62]" },
      sub: "text-[#66716a]",
      halo: "#f2f4f1",
      edge: "#7d857f",
      edgeTones: { bad: "#b23a2e", warn: "#a8701a", good: "#2f6f62" },
      width: 1.8,
    },
    sketch: {
      frame: "bg-[#fbf6ea] text-[#2b2a27]",
      shape: "rounded-md",
      base: { bg: "bg-[#fbf6ea]", border: "", text: "text-[#2b2a27]" },
      tones: {
        bad: { bg: "bg-[#f6e7db]", text: "text-[#c0392b]" },
        warn: { bg: "bg-[#f9edce]", text: "text-[#9a6b00]" },
        good: { text: "text-[#2e7d5b]" },
      },
      group: "rounded-xl bg-[#fbf6ea]",
      groupBorder: "",
      groupTones: { bad: "", warn: "", good: "" },
      sub: "opacity-70",
      halo: "#fbf6ea",
      edge: "#2b2a27",
      edgeTones: { bad: "#c0392b", warn: "#9a6b00", good: "#2e7d5b" },
      width: 2,
      outline: { base: "#2b2a27", tones: { bad: "#c0392b", warn: "#c99a2e", good: "#2e7d5b" } },
    },
    neon: {
      frame: "bg-[#07090d] font-mono text-[#c8f7ff]",
      shape: "rounded border-l-2",
      base: { bg: "bg-[#08161c]", border: "border-[#1fe0ff]", text: "text-[#c8f7ff]" },
      tones: {
        bad: { border: "border-[#ff3b9a]", text: "text-[#ff8cc4]" },
        warn: { border: "border-[#ffe15a]", text: "text-[#fff0a0]" },
        good: { border: "border-[#7cff6b]", text: "text-[#b9ffb0]" },
      },
      group: "rounded-md border bg-[#07090d]",
      groupBorder: "border-[#1fe0ff]",
      groupTones: { bad: "border-[#ff3b9a]", warn: "border-[#ffe15a]", good: "border-[#7cff6b]" },
      sub: "opacity-60",
      halo: "#07090d",
      edge: "#1fe0ff",
      edgeTones: { bad: "#ff3b9a", warn: "#ffe15a", good: "#7cff6b" },
      width: 1.6,
      flow: true,
      glow: true,
    },
  };
}

const LOOKS = { light: lookSet(false), dark: lookSet(true) };

type Outline = { rect: Rect; color: string; dashed: boolean; group: boolean; id: string };
type Geometry = { width: number; height: number; edges: EdgeGeo[]; outlines: Outline[] };

const relative = (rect: Rect, frame: Rect): Rect => ({
  left: rect.left - frame.left, top: rect.top - frame.top, right: rect.right - frame.left,
  bottom: rect.bottom - frame.top, width: rect.width, height: rect.height,
});

// Edges and sketch outlines as one 2x SVG under a single filter pass (one per path rasterizes the canvas each time).
function edgeLayer({ width, height, edges, outlines }: Geometry, look: Look, litEdges?: Set<string>, litNodes?: Set<string>) {
  const colors = new Map<string, string>();
  const marker = (color: string) => {
    if (!colors.has(color)) colors.set(color, `m${colors.size}`);
    return colors.get(color)!;
  };
  const lines = edges.map((edge) => {
    const lit = litEdges?.has(edge.id);
    const color = lit ? LIT : edge.tone ? look.edgeTones[edge.tone] : look.edge;
    const dash = edge.dashed || look.flow ? ' stroke-dasharray="6 5"' : "";
    return `<g opacity="${litEdges && !lit ? 0.25 : 1}"><path d="${edge.d}" fill="none" stroke="${color}" stroke-width="${look.width}"${dash} marker-end="url(#${marker(color)})"/></g>`;
  });
  const boxes = outlines.map(({ rect, color, dashed, group, id }) =>
    `<rect x="${rect.left + 0.9}" y="${rect.top + 0.9}" width="${Math.max(0, rect.width - 1.8)}" height="${Math.max(0, rect.height - 1.8)}" rx="${group ? 12 : 6}" fill="none" stroke="${color}" stroke-width="1.8"${dashed ? ' stroke-dasharray="5 4"' : ""} opacity="${litNodes && !litNodes.has(id) ? 0.4 : 1}"/>`);
  const area = `id="f" filterUnits="userSpaceOnUse" x="0" y="0" width="${width}" height="${height}"`;
  const filter = look.glow
    ? `<filter ${area}><feGaussianBlur stdDeviation="2.4" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>`
    : look.outline
    ? `<filter ${area}><feTurbulence type="fractalNoise" baseFrequency="0.035" numOctaves="2" seed="4" result="n"/><feDisplacementMap in="SourceGraphic" in2="n" scale="3.2"/></filter>`
    : "";
  const markers = [...colors].map(([color, id]) =>
    `<marker id="${id}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5 0 10z" fill="${color}"/></marker>`);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width * 2}" height="${height * 2}" viewBox="0 0 ${width} ${height}"><defs>${markers.join("")}${filter}</defs><g${filter ? ' filter="url(#f)"' : ""}>${boxes.join("")}${lines.join("")}</g></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

export function GraphBlock({ source, onLink }: { source: string; onLink?: LinkHandler }) {
  const graph = useMemo(() => parseGraph(source), [source]);
  return graph ? <GraphDiagram key={source} graph={graph} onLink={onLink} /> : <CodeBlock language="graph" source={source} />;
}

function GraphDiagram({ graph, onLink }: { graph: Graph; onLink?: LinkHandler }) {
  // a lifecycle with prose opens on its first beat; a bare diagram opens whole
  const [step, setStep] = useState(() => graph.steps.some((beat) => beat.body) ? 0 : -1);
  const [geometry, setGeometry] = useState<Geometry>();
  const [layout, relayout] = useReducer((count: number) => count + 1, 0);
  const viewport = useRef<HostRef>(null);
  const frame = useRef<HostRef>(null);
  const boxes = useRef(new Map<string, HostRef>());
  const look = LOOKS[useSyncExternalStore(subscribeResolvedTheme, resolvedTheme)][graph.style];
  const beat = step >= 0 ? graph.steps[step] : undefined;
  const litNodes = useMemo(() => beat && new Set([...beat.nodes, ...beat.edges.flatMap((edge) => edge.split(">"))]), [beat]);
  const litEdges = useMemo(() => beat && new Set(beat.edges), [beat]);
  const grouped = graph.groups.length > 0;
  const columnCount = graph.columns.length;
  const widest = grouped ? 88 : 80; // the web reader's column gap
  const [gap, setGap] = useState(widest);
  const paint = (tone?: Tone): Paint => ({ ...look.base, ...(tone ? look.tones[tone] : {}) });

  // Ports follow the laid-out boxes; onLayout re-measures after a resize.
  useLayoutEffect(() => {
    const bounds = frame.current?.getBoundingClientRect();
    if (!bounds?.width || !bounds.height) return;
    const rectOf = (id: string) => {
      const rect = boxes.current.get(id)?.getBoundingClientRect();
      return rect?.width ? rect : null;
    };
    // the native text column is narrower than the web's: tighten the gap before scrolling
    const room = viewport.current?.getBoundingClientRect().width ?? 0;
    const used = grouped ? columnCount * 170 + 8
      : graph.columns.reduce((sum, _, index) => sum + (rectOf(`column:${index}`)?.width ?? 0), 0);
    const fit = columnCount > 1 ? Math.max(40, Math.min(widest, Math.floor((room - used) / (columnCount - 1)))) : widest;
    if (room && fit !== gap) {
      setGap(fit);
      return;
    }
    const outlines: Outline[] = [];
    if (look.outline) {
      const { base, tones } = look.outline;
      for (const [id, tone, group] of [
        ...graph.groups.map((gp) => [gp.id, gp.tone, true] as const),
        ...[...graph.nodes.values()].map((node) => [node.id, node.tone, false] as const),
      ]) {
        const rect = rectOf(id);
        if (rect) outlines.push({ id, rect: relative(rect, bounds), color: tone ? tones[tone] : base, dashed: tone === "good", group });
      }
    }
    const next = {
      width: Math.ceil(bounds.width),
      height: Math.ceil(bounds.height),
      edges: edgeGeometry(bounds, rectOf, graph.edges),
      outlines,
    };
    setGeometry((previous) => JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
  }, [graph, layout, look.outline, gap, grouped, columnCount, widest]);

  const edgeImage = useMemo(
    () => geometry && (geometry.edges.length || geometry.outlines.length) ? edgeLayer(geometry, look, litEdges, litNodes) : undefined,
    [geometry, look, litEdges, litNodes],
  );
  const remember = (id: string) => (element: HostRef | null) => {
    if (element) boxes.current.set(id, element);
    else boxes.current.delete(id);
  };
  const dim = (id: string) => litNodes && !litNodes.has(id) ? "opacity-40" : "";
  const lit = (id: string) => litNodes?.has(id) ? "ring-2 ring-copper/50" : "";
  const nodeBox = (node: GNode, inGroup: boolean) => {
    const { bg, border, text, dashed } = paint(node.tone);
    return (
      <div
        key={node.id}
        ref={remember(node.id)}
        className={`relative flex flex-col text-sm ${inGroup
          ? "items-start px-2.5 py-1.5 text-left"
          : "min-w-[116px] max-w-[200px] items-center px-3 py-1.5 text-center font-medium"} ${look.shape} ${bg} ${border} ${text} ${
          dashed ? "border-dashed" : ""} ${lit(node.id)} ${dim(node.id)}`}
      >
        <span>{node.tone ? `${MARK[node.tone]} ` : ""}{node.title}</span>
        {node.sub && <span className={`mt-0.5 text-xs font-normal leading-snug ${look.sub}`}>{node.sub}</span>}
      </div>
    );
  };

  return (
    <div id="graph-fence" className={`my-1 flex min-w-0 flex-col gap-1 rounded-lg px-3 py-2 ${look.frame}`}>
      <div ref={viewport} onLayout={relayout} className="flex w-full min-w-0 flex-row overflow-x-auto py-1">
        <div
          ref={frame}
          onLayout={relayout}
          // groups share the row's width (scrolling past their minimum); ungrouped graphs size to content
          className={grouped ? "relative flex min-w-0 flex-1 flex-row items-start p-1" : "relative flex shrink-0 flex-row items-stretch"}
          style={{ columnGap: gap, minWidth: grouped ? columnCount * 170 + (columnCount - 1) * gap + 8 : undefined }}
        >
          {graph.columns.map((column, index) => {
            const group = graph.columnGroups[index];
            const width = grouped ? "min-w-[170px] flex-1" : "shrink-0";
            if (!group) {
              return (
                <div key={index} ref={grouped ? undefined : remember(`column:${index}`)} className={`z-10 flex flex-col justify-center gap-4 ${width}`}>
                  {column.map((node) => nodeBox(node, false))}
                </div>
              );
            }
            return (
              <div
                key={index}
                ref={remember(group.id)}
                className={`relative z-10 flex flex-col gap-2 p-3 ${width} ${look.group} ${
                  group.tone ? look.groupTones[group.tone] : look.groupBorder} ${lit(group.id)} ${dim(group.id)}`}
              >
                <div className="flex flex-col">
                  <span className="font-semibold leading-tight">{graph.style === "neon" ? "$ " : ""}{group.title}</span>
                  {group.sub && <span className={`text-xs font-normal ${look.sub}`}>{group.sub}</span>}
                </div>
                {column.map((node) => nodeBox(node, true))}
              </div>
            );
          })}
          {geometry && edgeImage && (
            <img
              id="graph-edge-layer"
              alt=""
              className="pointer-events-none absolute left-0 top-0 z-20"
              width={geometry.width}
              height={geometry.height}
              src={edgeImage}
            />
          )}
          {geometry?.edges.filter((edge) => edge.label).map((edge) => {
            const middle = edge.anchor === "middle";
            // a box around the anchor, kept inside the frame so it never widens the scroll range
            const half = Math.max(0, Math.min(120, edge.lx, geometry.width - edge.lx));
            const left = middle ? edge.lx - half : edge.lx;
            const color = litEdges?.has(edge.id) ? LIT : edge.tone ? look.edgeTones[edge.tone] : look.edge;
            return (
              <div
                key={edge.key}
                className={`pointer-events-none absolute z-30 flex flex-row ${middle ? "justify-center" : "justify-start"}`}
                style={{ left, top: edge.ly - 11, width: middle ? 2 * half : Math.max(0, geometry.width - edge.lx),
                  opacity: litEdges && !litEdges.has(edge.id) ? 0.25 : undefined }}
              >
                <span className="whitespace-nowrap rounded px-0.5 text-[11px] leading-[14px]" style={{ color, backgroundColor: look.halo }}>
                  {edge.label}
                </span>
              </div>
            );
          })}
        </div>
      </div>
      {graph.steps.length > 0 && (
        <div className="flex flex-row flex-wrap gap-1.5">
          {graph.steps.map(({ title }, index) => (
            <button
              key={index}
              id={`graph-step-${index}`}
              type="button"
              aria-pressed={index === step}
              className={`flex flex-row items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs ${index === step
                ? "border-copper bg-copper/10" : "border-chipline opacity-80 hover:opacity-100"}`}
              onClick={(event) => {
                event.stopPropagation(); // don't select or edit the block behind
                setStep((current) => current === index ? -1 : index);
              }}
            >
              <span className="font-mono text-[10px] font-bold text-copper">{index + 1}</span>
              <span>{title}</span>
            </button>
          ))}
        </div>
      )}
      {beat && (beat.body || beat.note) && (
        <div className="mt-1 flex flex-row gap-5 rounded-xl border border-line bg-panel p-4 text-ink">
          <div className="flex min-w-0 grow-[1.4] basis-0 flex-col gap-2">
            <span className="text-base font-semibold leading-snug">{beat.title}</span>
            {/* first paragraph = the scenario line, the rest is the detail */}
            {beat.body?.split("\n\n").map((paragraph, index, all) => (
              <Inline key={index} text={paragraph} onLink={onLink}
                className={index === 0 && all.length > 1 ? "text-sm text-ink-muted" : "text-sm text-ink-soft"} />
            ))}
            <div className="mt-1 flex flex-row items-center gap-2 text-xs">
              {([["← Previous", -1, "prev"], ["Next →", 1, "next"]] as const).map(([label, delta, name]) => (
                <button
                  key={name}
                  id={`graph-step-${name}`}
                  type="button"
                  className="rounded-lg border border-chipline px-2 py-1 text-ink-soft hover:text-ink"
                  onClick={(event) => {
                    event.stopPropagation();
                    setStep((current) => (current + delta + graph.steps.length) % graph.steps.length);
                  }}
                >
                  {label}
                </button>
              ))}
              <span className="text-ink-muted">Beat {step + 1} of {graph.steps.length}</span>
            </div>
          </div>
          {beat.note && (
            <div className="flex min-w-0 grow basis-0 flex-col border-l-2 border-copper pl-4">
              <Inline text={beat.note} className="text-sm text-ink-soft" onLink={onLink} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
