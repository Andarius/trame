// Insights → Time → Overview: where the time went, in five plain sub-tabs (after the Codex "Where did my time go?").
import { useState } from "react";
import { usePreference } from "../controls";
import { useTrackSubView } from "../../app/view-usage";
import { Bar, CanvasPlot, type CanvasShape, Cols, Dot, Empty, fmtDay, fmtDur, fmtH, fmtPct, Legend, Note, Panel, Question, Seg, Stack, TabBar, TONE, type ViewProps } from "./kit";
import { HOUR, type StoryStat, type Totals } from "./model";
import { type Ctx, hoursFormat, KeyRow, LinkButton, Method, Metric, plural, SeriesPlot, StoryDetail, StoryRows, type Tab, TABS, weekBucket } from "./overview-kit";
import { dialPoint } from "./overview-lib";
import { Explorer, Fragmentation, Rhythm } from "./overview-tabs";

export function Overview(props: ViewProps) {
  const [tab, setTab] = usePreference<Tab>("trame:insightsTimeOverviewTab", "overview", (saved) => TABS.find((t) => t.value === saved)?.value ?? "overview");
  useTrackSubView(`time:overview:${tab}`);
  const [open, setOpen] = useState<{ story: string; at: string } | null>(null);
  const story = open ? props.model.stories.find((s) => s.id === open.story) ?? null : null;
  const ctx: Ctx = {
    ...props,
    pick: (id, at) => setOpen((o) => o?.story === id && o.at === at ? null : { story: id, at }),
    detail: (at) => story && open?.at === at ? <StoryDetail ctx={ctx} story={story} onClose={() => setOpen(null)} /> : null,
    goto: (t) => { setOpen(null); setTab(t); },
  };
  return <div className="flex flex-col gap-4">
    <TabBar tabs={TABS} value={tab} onChange={ctx.goto} />
    {tab === "overview" ? <OverviewTab ctx={ctx} />
      : tab === "feature" ? <FeatureTab ctx={ctx} />
      : tab === "stories" ? <Explorer ctx={ctx} />
      : tab === "fragmentation" ? <Fragmentation ctx={ctx} />
      : <Rhythm ctx={ctx} />}
    <Method model={props.model} mainTitle={props.mainTitle} />
  </div>;
}

// Overview

const RINGS = ["untagged", "focus", "demand"] as const;
const RING_LABEL = { untagged: "Untagged", focus: "Focus", demand: "Demand" };

function OverviewTab({ ctx }: { ctx: Ctx }) {
  const { model, wide, mainTitle } = ctx;
  const { all } = model;
  const top = model.stories[0];
  const mainIsTop = !!model.main && top?.id === model.main.id;
  return <div className="flex flex-col gap-3">
    <Question title="Where did my time go?">
      {`${model.main ? `${mainTitle} ${mainIsTop ? "was the largest story at" : "took"} ${fmtH(all.gen)} (${fmtPct(all.gen / (all.total || 1))} of active time). ` : ""}${model.main && !mainIsTop && top ? `The largest story was ${top.title} at ${fmtH(top.total)}. ` : ""}Demand accounted for ${fmtH(all.demand)}.`}
    </Question>
    <Cols wide={wide} ratios={[2, 3]}>
      <TimeByTag ctx={ctx} />
      <Activity ctx={ctx} />
    </Cols>
    <Panel title="Top stories" actions={<LinkButton onClick={() => ctx.goto("stories")}>Explore all {model.stories.length} →</LinkButton>}>
      <StoryRows ctx={ctx} list={model.stories.slice(0, 5)} at="top" />
      <Note>Share uses total active time. Stories can overlap. Select a story to see its cards.</Note>
    </Panel>
    {ctx.detail("top")}
  </div>;
}

function TimeByTag({ ctx }: { ctx: Ctx }) {
  const { model } = ctx;
  const { all } = model;
  const active = model.activeDays.length;
  return <Panel title="Time by tag" note="A tag counts while at least one of its blocks is active, so tags can overlap." className="h-full">
    <div className="flex flex-row flex-wrap items-center justify-center gap-4">
      <div className="w-[210px] shrink-0">
        <CanvasPlot height={210} label="Active time by tag" draw={(width) => {
          const shapes: CanvasShape[] = [];
          const cx = width / 2, cy = 105;
          for (let i = 0; i < 72; i++) {
            const major = i % 6 === 0;
            shapes.push({ kind: "path", points: [dialPoint(cx, cy, i / 3, 103), dialPoint(cx, cy, i / 3, major ? 97 : 100)], stroke: 1, color: major ? "ink-faint" : "line" });
          }
          RINGS.forEach((k, i) => {
            const r = 88 - i * 14;
            shapes.push({ kind: "path", points: Array.from({ length: 97 }, (_, j) => dialPoint(cx, cy, j / 4, r)), stroke: 9, color: "hover" });
            const share = Math.min(1, all[k] / (all.total || 1));
            const steps = Math.max(2, Math.ceil(share * 96));
            if (share > 0) shapes.push({ kind: "path", points: Array.from({ length: steps + 1 }, (_, j) => dialPoint(cx, cy, (24 * share * j) / steps, r)), stroke: 9, color: TONE[k] });
          });
          shapes.push({ kind: "text", x: cx, y: cy - 20, text: (all.total / HOUR).toFixed(1), size: 26, weight: 600, align: "center", color: "ink" });
          shapes.push({ kind: "text", x: cx, y: cy + 12, text: "h active time", size: 11, align: "center", color: "ink-muted" });
          return { shapes };
        }} />
      </div>
      <div className="flex min-w-[170px] flex-1 flex-col">
        {RINGS.map((k) => <KeyRow key={k} color={TONE[k]} label={RING_LABEL[k]} value={fmtH(all[k])} note={fmtPct(all[k] / (all.total || 1))} />)}
      </div>
    </div>
    <div className="grid grid-cols-3 gap-3 border-t border-line pt-3">
      <Metric value={active} label="Active days" />
      <Metric value={fmtH(all.total / (active || 1))} label="Per active day" />
      <Metric value={model.blocks.length} label="Work blocks" />
    </div>
  </Panel>;
}

function Activity({ ctx }: { ctx: Ctx }) {
  const { model, mainTitle } = ctx;
  const [period, setPeriod] = useState<"daily" | "weekly">("daily");
  const series = [{ label: "All work", color: TONE.total }, ...(model.main ? [{ label: mainTitle, color: TONE.gen }] : []), { label: "Demand", color: TONE.demand }];
  const pick = (t: Totals) => [t.total, ...(model.main ? [t.gen] : []), t.demand].map((v) => v / HOUR);
  const rows = period === "daily"
    ? model.days.map((d) => ({ label: fmtDay(d.d), title: fmtDay(d.d, true), values: pick(d.t) }))
    : model.weeks.map((w) => ({ ...weekBucket(w.days, w.partial), values: pick(w.t) }));
  return <Panel title="Activity over time" className="h-full"
    actions={<Seg options={[{ value: "daily", label: "Daily" }, { value: "weekly", label: "Weekly" }]} value={period} onChange={setPeriod} />}>
    <SeriesPlot rows={rows} series={series} mode="area" peak height={240} label="Active hours over time" {...hoursFormat} />
    <Legend items={series} />
    <Note>{period === "weekly" ? "* Partial weeks. Dates mark the first day of each week." : "All work counts overlapping blocks once. Tags can overlap."}</Note>
  </Panel>;
}

// Feature vs demand

function FeatureTab({ ctx }: { ctx: Ctx }) {
  const { model, wide, mainTitle } = ctx;
  const { all } = model;
  const main = model.main;
  if (!main) return <Empty>No main story in this period.</Empty>;
  const diff = all.gen - all.demand;
  // as in the Codex: the middle part is what is left, so parts can overlap when the main story has demand cards
  const parts = [
    { label: `${mainTitle} alone`, value: all.genSolo, color: TONE.gen },
    { label: "With other stories, no demand", value: Math.max(0, all.gen - all.genSolo - all.both), color: TONE.total },
    { label: "With demand", value: all.both, color: TONE.demand },
  ];
  const demand = model.stories.filter((s) => s.demand > 0).sort((a, b) => b.demand - a.demand);
  return <div className="flex flex-col gap-3">
    <Question title={`How did ${mainTitle} compare with interruptions?`}>
      {`${mainTitle} received ${fmtDur(Math.abs(diff))} ${diff >= 0 ? "more" : "less"} than demand-tagged work. The demand tag is a proxy for interruptions.`}
    </Question>
    <Cols wide={wide} ratios={[3, 2]}>
      <WeeklyComparison ctx={ctx} />
      <Panel title="Across the full period" className="h-full">
        {([["gen", main.title], ["demand", "Demand-tagged work"]] as const).map(([k, title]) => <div key={k} className="flex flex-col gap-1.5 border-b border-line-soft pb-3">
          <div className="flex flex-row items-center gap-2 text-[12.5px] text-ink-soft"><Dot color={TONE[k]} /><span className="min-w-0 flex-1 truncate">{title}</span></div>
          <div className="flex flex-row items-baseline justify-between gap-2">
            <span className="text-[22px] font-semibold">{fmtDur(all[k])}</span>
            <span className="text-[11px] text-ink-faint">{fmtPct(all[k] / (all.total || 1))} of time</span>
          </div>
          <Bar ratio={all[k] / (Math.max(all.gen, all.demand) || 1)} color={TONE[k]} />
        </div>)}
        <div className="flex flex-col gap-1">
          <span className="text-[13px] font-semibold">{fmtDur(all.both)} in common</span>
          <Note>Both were active for {fmtPct(all.both / (all.gen || 1))} of feature time. The blocks can't tell which task held your attention.</Note>
        </div>
      </Panel>
    </Cols>
    <Cols wide={wide}>
      <Panel title={`Inside ${mainTitle}`} className="h-full" actions={<LinkButton onClick={() => ctx.pick(main.id, "inside")}>View cards →</LinkButton>}>
        <Stack parts={parts} scale={parts.reduce((n, p) => n + p.value, 0)} height="h-3" />
        <div className="flex flex-col">{parts.map((p) => <KeyRow key={p.label} color={p.color} label={p.label} value={fmtDur(p.value)} />)}</div>
        <Note>{fmtPct(all.genSolo / (all.gen || 1))} of feature time had no other story active.</Note>
      </Panel>
      <DemandSources ctx={ctx} list={demand} />
    </Cols>
    {ctx.detail("inside")}
    {ctx.detail("demand")}
  </div>;
}

function WeeklyComparison({ ctx }: { ctx: Ctx }) {
  const { model, mainTitle } = ctx;
  const [unit, setUnit] = useState<"hours" | "pct">("hours");
  const series = [{ label: mainTitle, color: TONE.gen }, { label: "Demand", color: TONE.demand }];
  const share = unit === "pct";
  const rows = model.weeks.map((w) => ({
    ...weekBucket(w.days, w.partial),
    values: [w.t.gen, w.t.demand].map((v) => share ? (100 * v) / (w.t.total || 1) : v / HOUR),
  }));
  return <Panel title="Weekly comparison" className="h-full"
    actions={<Seg options={[{ value: "hours", label: "Hours" }, { value: "pct", label: "% of week" }]} value={unit} onChange={setUnit} />}>
    <SeriesPlot rows={rows} series={series} mode="bars" valueLabels height={230} label={`Weekly ${mainTitle} and demand`}
      {...(share ? { format: (v: number) => `${Math.round(v)}%`, tick: (v: number) => `${v}%` } : hoursFormat)} />
    <Legend items={series} />
    <Note>{model.weeks.some((w) => w.partial) ? "* Partial weeks. " : ""}Each pair starts on the date shown. Both bars include shared time.</Note>
  </Panel>;
}

function DemandSources({ ctx, list }: { ctx: Ctx; list: StoryStat[] }) {
  const [all, setAll] = useState(false);
  const shown = all ? list : list.slice(0, 4);
  return <Panel title="Largest sources of demand" className="h-full"
    actions={list.length > 4 && <LinkButton onClick={() => setAll(!all)}>{all ? "Top 4" : `All ${list.length} →`}</LinkButton>}>
    {list.length === 0 ? <Empty>No demand-tagged work in this period.</Empty> : <div className="flex flex-col">
      {shown.map((s) => <button key={s.id} type="button" onClick={() => ctx.pick(s.id, "demand")}
        className="flex flex-row items-center gap-2 border-b border-line-soft py-2 text-left text-[12.5px] hover:bg-hover">
        <span className="min-w-0 flex-1 truncate">{s.title}</span><span className="shrink-0 font-medium">{fmtH(s.demand)}</span><span className="text-ink-faint">›</span>
      </button>)}
    </div>}
    <Note>Time on demand-tagged cards within each story{list.length ? ` (${plural(list.length, "story")})` : ""}. Stories can overlap.</Note>
  </Panel>;
}
