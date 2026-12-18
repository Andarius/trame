// Shared pieces of Insights → Time → Overview: story rows, the series plot, the inline story detail, the method note.
import { type ReactNode, useState } from "react";
import { monotoneX } from "../../charts/scales";
import { Bar, CanvasPlot, type CanvasShape, Dot, fmtDay, fmtDur, fmtH, fmtPct, fmtTok, KIND_LABEL, kindTone, LABEL, Note, PANEL, TONE, type ViewProps } from "./kit";
import { type Day, HOUR, localDay, type StoryStat, type TimeModel } from "./model";
import { axisStep, labelEvery } from "./overview-lib";

export type Tab = "overview" | "feature" | "stories" | "fragmentation" | "rhythm";
export const TABS: { value: Tab; label: string }[] = [
  { value: "overview", label: "Overview" }, { value: "feature", label: "Feature vs demand" }, { value: "stories", label: "Story explorer" },
  { value: "fragmentation", label: "Fragmentation" }, { value: "rhythm", label: "Work rhythm" },
];

// what every sub-tab gets: the view props, the inline story detail anchored at a spot, and tab switching
export type Ctx = ViewProps & {
  pick: (story: string, at: string) => void;
  detail: (at: string) => ReactNode;
  goto: (tab: Tab) => void;
};

// more than this many days: day-by-day sparklines and story charts go by week
const DAILY_LIMIT = 62;

// the period's columns for small per-story charts: days, or weeks on long periods
export type Bucket = { label: string; title: string; days: string[]; partial: boolean };
export function buckets(model: TimeModel): Bucket[] {
  if (model.days.length <= DAILY_LIMIT) return model.days.map((d) => ({ label: fmtDay(d.d), title: fmtDay(d.d, true), days: [d.d], partial: false }));
  return model.weeks.map((w) => weekBucket(w.days, w.partial));
}
export const weekBucket = (days: Day[], partial: boolean): Bucket => ({
  label: `${fmtDay(days[0].d)}${partial ? "*" : ""}`,
  title: `${fmtDay(days[0].d)} – ${fmtDay(days.at(-1)!.d)}${partial ? " (partial)" : ""}`,
  days: days.map((d) => d.d), partial,
});
export const bucketSum = (b: Bucket, byDay: ReadonlyMap<string, number>) => b.days.reduce((n, d) => n + (byDay.get(d) ?? 0), 0);

export const plural = (n: number, word: string) => `${n} ${n === 1 ? word : word === "story" ? "stories" : `${word}s`}`;
export const storyDays = (s: StoryStat) => s.byDay.size;
export const isMain = (model: TimeModel, s: StoryStat) => model.main?.id === s.id;
export const storyTone = (model: TimeModel, s: StoryStat) => isMain(model, s) ? TONE.gen : TONE.total;

// "3 Nov – 14 Dec 2026"
export function fmtPeriod(from: string, through: string) {
  const year = (d: string) => new Date(`${d}T00:00:00`).getFullYear();
  const long = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  return year(from) === year(through) ? `${fmtDay(from)} – ${long(through)}` : `${long(from)} – ${long(through)}`;
}

// a small figure with its label under it
export function Metric({ value, label, note }: { value: ReactNode; label: string; note?: ReactNode }) {
  return <div className="flex min-w-0 flex-col gap-0.5">
    <div className="flex flex-row items-baseline gap-1.5">
      <span className="text-[18px] font-semibold leading-[24px]">{value}</span>{note && <span className="text-[11px] text-ink-faint">{note}</span>}
    </div>
    <span className="text-[11px] text-ink-muted">{label}</span>
  </div>;
}

export function LinkButton({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return <button type="button" onClick={onClick} className="shrink-0 rounded px-1 text-[11.5px] font-medium text-ink-soft hover:bg-hover hover:text-ink">{children}</button>;
}

// a row of a legend or a breakdown: dot, label, value
export function KeyRow({ color, label, value, note }: { color: string; label: ReactNode; value: ReactNode; note?: ReactNode }) {
  return <div className="flex flex-row items-center gap-2 border-b border-line-soft py-1.5 text-[12.5px]">
    <Dot color={color} /><span className="min-w-0 flex-1 truncate text-ink-soft">{label}</span>
    <span className="shrink-0 font-semibold">{value}</span>{note !== undefined && <span className="w-[46px] shrink-0 text-right text-[11px] text-ink-faint">{note}</span>}
  </div>;
}

// Bars of one story's time per column, scaled to `max`; empty columns get a stub.
function Spark({ values, max, color }: { values: number[]; max: number; color: string }) {
  return <div className="w-[150px] shrink-0">
    <CanvasPlot height={24} label="Story activity" draw={(width) => {
      const shapes: CanvasShape[] = [];
      const step = width / Math.max(1, values.length);
      const bw = Math.max(1, step * 0.7);
      values.forEach((v, i) => {
        const h = v ? Math.max(3, (22 * v) / (max || 1)) : 1.5;
        shapes.push({ kind: "rect", x: i * step, y: 23 - h, width: bw, height: h, radius: Math.min(1, bw / 2), color: v ? color : "line" });
      });
      return { shapes };
    }} />
  </div>;
}

// Ranked story rows: index, name, time bar, days, share, activity; a click opens the story's detail at `at`.
export function StoryRows({ ctx, list, offset = 0, at }: { ctx: Ctx; list: StoryStat[]; offset?: number; at: string }) {
  const { model, wide } = ctx;
  const cols = buckets(model);
  const top = model.stories[0]?.total ?? 1;
  const sparkMax = Math.max(1, ...model.stories.flatMap((s) => cols.map((b) => bucketSum(b, s.byDay))));
  return <div className="flex flex-col">
    <div className={`flex flex-row items-center gap-3 border-b border-line pb-1.5 ${LABEL}`}>
      <span className="min-w-0 flex-1">STORY</span><span className={wide ? "w-[220px] shrink-0" : "w-[120px] shrink-0"}>TIME SPENT</span>
      {wide && <span className="w-[60px] shrink-0 text-right">DAYS</span>}
      <span className="w-[48px] shrink-0 text-right">SHARE</span>
      {wide && <span className="w-[150px] shrink-0 text-center">ACTIVITY</span>}
      <span className="w-3 shrink-0" />
    </div>
    {list.map((s, i) => {
      const color = storyTone(model, s);
      return <button key={s.id} type="button" onClick={() => ctx.pick(s.id, at)} title={`${s.title} · view cards`}
        className="flex flex-row items-center gap-3 border-b border-line-soft py-2 text-left text-[12.5px] hover:bg-hover">
        <span className="w-[22px] shrink-0 text-[11px] text-ink-faint">{String(i + 1 + offset).padStart(2, "0")}</span>
        <span className={`min-w-0 flex-1 truncate ${isMain(model, s) ? "font-semibold" : ""}`}>{s.title}</span>
        <div className={`flex shrink-0 flex-row items-center gap-2 ${wide ? "w-[220px]" : "w-[120px]"}`}>
          <Bar ratio={s.total / top} color={color} height="h-1.5" /><span className="w-[44px] shrink-0 text-right font-medium">{fmtH(s.total)}</span>
        </div>
        {wide && <span className="w-[60px] shrink-0 text-right text-ink-soft">{plural(storyDays(s), "day")}</span>}
        <span className="w-[48px] shrink-0 text-right text-ink-soft">{fmtPct(s.total / (model.all.total || 1))}</span>
        {wide && <Spark values={cols.map((b) => bucketSum(b, s.byDay))} max={sparkMax} color={color} />}
        <span className="w-3 shrink-0 text-ink-faint">›</span>
      </button>;
    })}
  </div>;
}

export type PlotRow = { label: string; title: string; values: number[] };

// Columns over time, as areas with lines or as grouped bars, with a hover read-out. Values are in the
// plot's unit; `format` writes one.
export function SeriesPlot({ rows, series, mode, height = 230, format, tick, peak = false, valueLabels = false, label }: {
  rows: PlotRow[]; series: { label: string; color: string }[]; mode: "area" | "bars"; height?: number;
  format: (v: number) => string; tick: (v: number) => string; peak?: boolean; valueLabels?: boolean; label: string;
}) {
  return <CanvasPlot height={height} label={label} draw={(width, hover) => {
    const shapes: CanvasShape[] = [];
    const n = rows.length;
    if (!n || width < 80) return { shapes };
    const left = 38, right = 8, top = peak || valueLabels ? 22 : 10, base = height - 22;
    const pw = width - left - right;
    const peakValue = Math.max(0, ...rows.flatMap((r) => r.values));
    const step = axisStep(peakValue || 1, 4);
    const max = Math.max(step, Math.ceil(peakValue / step) * step);
    const Y = (v: number) => base - (v / max) * (base - top);
    const bars = mode === "bars";
    const band = pw / (bars ? n : Math.max(1, n - 1));
    const X = (i: number) => bars ? left + (i + 0.5) * band : n === 1 ? left + pw / 2 : left + i * band;
    const hovered = hover && hover.x >= left - band / 2 && hover.x <= width - right + band / 2 && hover.y <= base
      ? Math.max(0, Math.min(n - 1, bars ? Math.floor((hover.x - left) / band) : Math.round((hover.x - left) / band))) : -1;

    for (let v = 0; v <= max + 1e-9; v += step) {
      shapes.push({ kind: "path", points: [[left, Y(v)], [width - right, Y(v)]], stroke: 1, color: v ? "line-soft" : "line" });
      shapes.push({ kind: "text", x: left - 6, y: Y(v) - 7, text: tick(v), size: 10.5, align: "end", color: "ink-faint" });
    }
    const every = labelEvery(n, pw, 62);
    rows.forEach((r, i) => {
      if (i !== n - 1 && (i % every || n - 1 - i < every * 0.6)) return;
      const x = X(i);
      shapes.push({ kind: "text", x: Math.max(left + 14, Math.min(width - right - 14, x)), y: base + 6, text: r.label, size: 10.5, align: "center", color: "ink-faint" });
    });
    if (bars) {
      if (hovered >= 0) shapes.push({ kind: "rect", x: X(hovered) - band / 2, y: top, width: band, height: base - top, color: "hover" });
      const g = series.length;
      const inset = band * 0.14;
      const bw = Math.max(1, Math.min(28, (band - 2 * inset - (g - 1) * 2) / g));
      const showValues = valueLabels && n <= 16 && width >= 460;
      rows.forEach((r, i) => series.forEach((s, j) => {
        const v = r.values[j];
        if (!v) return;
        const x = X(i) - (g * bw + (g - 1) * 2) / 2 + j * (bw + 2);
        const y = Y(v);
        shapes.push({ kind: "rect", x, y, width: bw, height: base - y, radius: Math.min(3, bw / 3), color: s.color });
        if (showValues) shapes.push({ kind: "text", x: x + bw / 2, y: y - 14, text: format(v), size: 10, align: "center", color: "ink-muted" });
      }));
    } else {
      if (hovered >= 0) shapes.push({ kind: "path", points: [[X(hovered), top - 6], [X(hovered), base]], stroke: 1, color: "ink-faint" });
      series.forEach((s, j) => {
        const pts = rows.map((r, i) => [X(i), Y(r.values[j])] as [number, number]);
        const line = n > 2 ? monotoneX(pts) : pts;
        shapes.push({ kind: "path", points: [[pts[0][0], base], ...line, [pts.at(-1)![0], base]], color: s.color, opacity: 0.1 });
        shapes.push({ kind: "path", points: line, stroke: j ? 1.75 : 2.25, color: s.color });
        if (n <= 60) rows.forEach((r, i) => { if (r.values[j] > 0) shapes.push({ kind: "circle", x: X(i), y: Y(r.values[j]), radius: 2.2, color: s.color }); });
        if (hovered >= 0) {
          shapes.push({ kind: "circle", x: X(hovered), y: Y(rows[hovered].values[j]), radius: 5, color: "panel" });
          shapes.push({ kind: "circle", x: X(hovered), y: Y(rows[hovered].values[j]), radius: 3.5, color: s.color });
        }
      });
      if (peak && hovered < 0 && peakValue > 0) {
        const i = rows.findIndex((r) => r.values[0] === peakValue);
        if (i >= 0) {
          shapes.push({ kind: "circle", x: X(i), y: Y(peakValue), radius: 3.5, color: series[0].color });
          shapes.push({ kind: "text", x: Math.max(left + 16, Math.min(width - right - 16, X(i))), y: Y(peakValue) - 19, text: format(peakValue), size: 11, weight: 600, align: "center", color: "ink" });
        }
      }
    }
    const row = rows[hovered];
    const tip = hover && row ? { ...hover, label: row.title, items: series.map((s, j) => ({ label: s.label, color: s.color, value: format(row.values[j]) })) } : undefined;
    return { shapes, tip };
  }} />;
}

export const hoursFormat = { format: (v: number) => `${v.toFixed(1)}h`, tick: (v: number) => `${Number(v.toFixed(1))}h` };

// A story's detail, inline: totals, its time per day (or week), and its cards, each opening the card.
export function StoryDetail({ ctx, story, onClose }: { ctx: Ctx; story: StoryStat; onClose: () => void }) {
  const { model, wide, onOpenSession } = ctx;
  const cols = buckets(model);
  const color = storyTone(model, story);
  const weekly = cols.length !== model.days.length;
  return <div className={`${PANEL} border-chipline`}>
    <div className="flex flex-row items-start justify-between gap-2">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className={LABEL}>STORY</span>
        <span className="text-[15px] font-semibold">{story.title}</span>
      </div>
      <button type="button" onClick={onClose} aria-label="Close story" className="shrink-0 rounded px-1.5 text-[13px] text-ink-muted hover:bg-hover hover:text-ink">✕</button>
    </div>
    <div className={`grid gap-3 ${wide ? "grid-cols-4" : "grid-cols-2"}`}>
      <Metric value={fmtH(story.total)} label="Story time" />
      <Metric value={storyDays(story)} label="Active days" />
      <Metric value={fmtH(story.solo)} label="Solo time" />
      <Metric value={fmtTok(story.tok)} label="Recorded tokens" />
    </div>
    <span className="text-[12px] font-medium text-ink-soft">{weekly ? "Weekly activity" : "Daily activity"}</span>
    <SeriesPlot rows={cols.map((b) => ({ label: b.label, title: b.title, values: [bucketSum(b, story.byDay) / HOUR] }))}
      series={[{ label: "Story time", color }]} mode="bars" height={150} label={`${story.title} per ${weekly ? "week" : "day"}`} {...hoursFormat} />
    <span className="text-[12px] font-medium text-ink-soft">{plural(story.cards.length, "card")} in the period</span>
    <div className="flex flex-col">
      {story.cards.map((c) => <button key={c.id} type="button" onClick={() => onOpenSession(c.id)} title="Open card"
        className="flex flex-col gap-0.5 border-b border-line-soft px-1 py-1.5 text-left hover:bg-hover">
        <div className="flex flex-row items-center gap-2 text-[12.5px]">
          <span className="min-w-0 flex-1 truncate">{c.title}</span><span className="shrink-0 font-medium">{fmtH(c.total)}</span>
        </div>
        <div className="flex flex-row items-center gap-1.5 text-[11px] text-ink-faint">
          <Dot color={kindTone(c.kind)} /><span>{KIND_LABEL[c.kind]} · {plural(c.days.size, "day")} · {fmtTok(c.tok)} recorded tokens</span>
        </div>
      </button>)}
    </div>
    <Note>Card times can overlap. Story time counts shared minutes once.</Note>
  </div>;
}

// "How time is counted", folded by default
export function Method({ model, mainTitle }: { model: TimeModel; mainTitle: string }) {
  const [open, setOpen] = useState(false);
  const summed = model.stories.reduce((n, s) => n + s.total, 0);
  const runs = model.runs.length;
  return <div className="flex flex-col gap-2">
    <button type="button" onClick={() => setOpen(!open)} className="self-start rounded px-1 text-[11.5px] text-ink-muted hover:bg-hover hover:text-ink">
      {open ? "▾" : "▸"} How time is counted
    </button>
    {open && <div className={`${PANEL} gap-2 text-[12px] text-ink-soft`}>
      <MethodPart title="What Trame estimates">{`${plural(model.blocks.length, "work block")} from ${plural(model.cards.length, "card")} across ${plural(model.stories.length, "story")}. Card events up to 30 minutes apart form one block, plus 10 minutes after the last event, so blocks can include idle time.`}</MethodPart>
      <MethodPart title="One clock, several stories">{`Merging all overlapping blocks gives ${fmtH(model.all.total)} of active time. Adding each story's time gives ${fmtH(summed)}. Several stories ran at once for ${fmtH(model.all.total - model.all.solo)}; such a minute counts once per story in the sum.`}</MethodPart>
      <MethodPart title="Tags and interruptions">Each ring shows the share of active time covered by a tag. Tags can overlap across cards. Focus includes stories beyond the main one. Demand is a proxy for interruptions; untagged work may be either.</MethodPart>
      <MethodPart title="Feature time">{model.main ? `The feature is the story “${model.main.title}”. Its ${fmtH(model.all.gen)} include ${fmtDur(model.all.both)} that also count in the ${fmtH(model.all.demand)} of demand. An overlap says two estimates coincide, not that one task interrupted the other.` : `No main story in this period (${mainTitle}).`}</MethodPart>
      <MethodPart title="Days and weeks">{`${fmtPeriod(model.from, model.through)}, in local time. Blocks are split at local midnight; weeks run Monday to Sunday${model.weeks.some((w) => w.partial) ? ", and partial weeks are starred" : ""}.`}</MethodPart>
      <MethodPart title="Fragmentation">{`Daily medians use the ${plural(model.activeDays.length, "day")} with activity. A block crossing midnight counts on both days. A single-story stretch is a continuous interval with just one story active on one day; the median uses all ${runs} of them.${model.burst ? ` The ${model.burst.size} blocks starting at the same minute on ${fmtDay(localDay(model.burst.at))} are included.` : ""}`}</MethodPart>
    </div>}
  </div>;
}

function MethodPart({ title, children }: { title: string; children: ReactNode }) {
  return <div className="flex flex-col gap-0.5"><span className="text-[12px] font-semibold text-ink">{title}</span><span>{children}</span></div>;
}

