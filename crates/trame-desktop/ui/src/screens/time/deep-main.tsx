// Deep dive 02 · Main story vs interruptions: weekly budget, protection skyline, interrupters, stretch depth.
import { useState } from "react";
import { bin, niceStep } from "./deep-calc";
import { type Derived, line, Plot, text } from "./deep-ui";
import {
  Bar, Chip, Cols, Dot, Empty, fmtDay, fmtDur, fmtH, fmtPct, Kpi, KpiRow, kindTone, Note, Panel, Question, Seg, Stack, TONE,
  type CanvasShape, type ViewProps,
} from "./kit";
import { HOUR, MINUTE, quantile } from "./model";

type Props = ViewProps & { d: Derived };

export function MainVsInterruptions(props: Props) {
  const { model: m, wide, mainTitle, d } = props;
  const main = m.main;
  if (!main) return <Empty>No main story in this period.</Empty>;
  const genWall = m.days.reduce((n, x) => n + x.t.gen, 0);
  const genExcl = m.days.reduce((n, x) => n + x.genExclusive, 0);
  const punctures = m.days.reduce((n, x) => n + x.interruptions, 0);
  const inside = m.days.reduce((n, x) => n + x.sky.interrupt, 0);
  const interrupters = m.stories.filter((s) => s.interrupt.overlap + s.interrupt.inWindow > 0).length;
  const genDays = m.days.filter((x) => x.t.gen > 0).length;
  const kindSum = m.all.focus + m.all.demand + m.all.untagged;
  return <div className="flex flex-col gap-3">
    <Question title={`How much protected time did ${mainTitle} get compared to interruptions and competing work?`} />
    <KpiRow wide={wide}>
      <Kpi label={`${mainTitle} effort`} tone={TONE.gen} value={fmtH(main.total)}
        note={`${fmtPct(main.total / (d.storySum || 1))} of summed · on ${genDays} of ${m.activeDays.length} active days`} />
      <Kpi label="Solo protection" value={fmtPct(genExcl / (genWall || 1))} note={`${fmtH(genExcl)} with no other story · ${fmtH(genWall - genExcl)} shared`} />
      <Kpi label="In-window punctures" value={punctures} note={`${interrupters} interrupting stories · ${fmtH(inside)} inside ${mainTitle} windows`} />
      <Kpi label="Demand & competing load" tone={TONE.demand} value={fmtH(m.all.demand)} note={`${fmtPct(m.all.demand / (kindSum || 1))} of kind time · ${m.stories.length - 1} competing stories`} />
    </KpiRow>
    <WeeklyBudget {...props} />
    <Skyline {...props} />
    <Cols wide={wide} ratios={[1.15, 0.85]}>
      <Interrupters {...props} />
      <InsideMain {...props} />
    </Cols>
  </div>;
}

const BUCKETS = (main: string) => [
  { key: "gen", label: main, color: TONE.gen },
  { key: "focus", label: "Other focus", color: TONE.focus },
  { key: "demand", label: "Demand", color: TONE.demand },
  { key: "untagged", label: "Other untagged", color: TONE.untagged },
] as const;

function WeeklyBudget({ model: m, mainTitle }: Props) {
  const [mode, setMode] = useState<"hours" | "share">("hours");
  const weeks = m.weeks;
  const buckets = BUCKETS(mainTitle);
  const range = weeks.length > 1 ? `${weeks[0].label} – ${weeks.at(-1)!.label}` : weeks[0]?.label ?? "";
  const max = Math.max(...weeks.map((w) => Math.max(w.summed, w.t.total)), 1) * 1.12;
  return <Panel title={`Weekly attention budget (${range})`} note="Summed block hours by bucket each week · the line is wall-clock time"
    actions={<Seg options={[{ value: "hours", label: "Hours / week" }, { value: "share", label: "% share" }]} value={mode} onChange={setMode} />}>
    <div className="flex flex-row flex-wrap gap-x-3 gap-y-1 text-[11px] text-ink-muted">
      {buckets.map((b) => <div key={b.key} className="flex flex-row items-center gap-1.5"><Dot color={b.color} />{b.label}</div>)}
      {mode === "hours" && <div className="flex flex-row items-center gap-1.5"><div className="h-0.5 w-3 bg-ink" />Wall-clock total</div>}
    </div>
    <Plot height={230} label="Weekly attention budget" draw={(width, hover) => {
      const l = 36, r = 8, t = 14, b = 20, w = width - l - r, h = 230 - t - b;
      const n = weeks.length, step = w / n, bw = Math.max(2, Math.min(56, step * 0.62));
      const top = mode === "hours" ? max : 1;
      const Y = (v: number) => t + h - (v / top) * h;
      const shapes: CanvasShape[] = [];
      const tick = mode === "hours" ? niceStep(top / HOUR) * HOUR : 0.25;
      for (let v = 0; v <= top + 1e-9; v += tick) { shapes.push(line(l, Y(v), l + w, Y(v))); shapes.push(text(l - 4, Y(v) - 6, mode === "hours" ? `${Math.round(v / HOUR)}h` : `${Math.round(v * 100)}%`, 9, "ink-faint", "end")); }
      const labelEvery = Math.max(1, Math.ceil(34 / step));
      const wall: [number, number][] = [];
      weeks.forEach((wk, i) => {
        const x = l + i * step + (step - bw) / 2;
        let y = Y(0);
        for (const bk of buckets) {
          const v = wk.mix[bk.key] / (mode === "hours" ? 1 : wk.summed || 1);
          const bh = (v / top) * h;
          if (bh > 0) shapes.push({ kind: "rect", x, y: y - bh, width: bw, height: bh, color: bk.color, opacity: 0.9 });
          y -= bh;
        }
        if (bw > 22 && wk.summed > 0) shapes.push(text(x + bw / 2, y - 12, mode === "hours" ? fmtH(wk.summed) : "100%", 9, "ink-muted", "center"));
        if (i % labelEvery === 0) shapes.push(text(x + bw / 2, t + h + 5, `${wk.label}${wk.partial ? "*" : ""}`, 9, "ink-faint", "center"));
        wall.push([x + bw / 2, Y(wk.t.total)]);
      });
      if (mode === "hours") {
        shapes.push({ kind: "path", color: "ink", stroke: 1.5, points: wall });
        if (step > 8) wall.forEach(([x, y]) => shapes.push({ kind: "circle", x, y, radius: 2.5, color: "ink" }));
      }
      let tip;
      const i = hover ? Math.floor((hover.x - l) / step) : -1;
      const wk = weeks[i];
      if (hover && wk) {
        shapes.unshift({ kind: "rect", x: l + i * step, y: t, width: step, height: h, color: "hover" });
        tip = { ...hover, label: `${wk.label} · from ${fmtDay(wk.days[0].d)} · ${wk.days.filter((x) => x.t.total > 0).length} active days`, items: [
          { label: "Wall-clock", color: "ink", value: fmtH(wk.t.total) },
          { label: "Summed", color: TONE.total, value: fmtH(wk.summed) },
          ...buckets.map((bk) => ({ label: bk.label, color: bk.color, value: `${fmtH(wk.mix[bk.key])} · ${fmtPct(wk.mix[bk.key] / (wk.summed || 1), 0)}` })),
        ] };
      }
      return { shapes, tip };
    }} />
    {weeks.some((w) => w.partial) && <Note>* Partial week. Parallel blocks count each, so stacks can exceed the wall-clock line.</Note>}
  </Panel>;
}

function Skyline({ model: m, mainTitle }: Props) {
  const days = m.days;
  const up = (x: (typeof days)[number]) => x.sky.gen + x.sky.focus;
  const dn = (x: (typeof days)[number]) => x.sky.interrupt + x.sky.demand + x.sky.untagged;
  const maxUp = Math.max(...days.map(up), HOUR), maxDn = Math.max(...days.map(dn), HOUR);
  const ratio = Math.max(0.32, Math.min(0.62, maxUp / (maxUp + maxDn)));
  const legend = [
    { label: mainTitle, color: TONE.gen }, { label: "Other focus", color: TONE.focus },
    { label: `Direct ${mainTitle} interruption`, color: TONE.overlap }, { label: "Other demand", color: TONE.demand }, { label: "Other untagged", color: TONE.untagged },
  ];
  return <Panel title="Day-by-day protection skyline" note="Main story and focus work rise above the line · in-window interruptions and competing work drop below">
    <div className="flex flex-row flex-wrap gap-x-3 gap-y-1 text-[11px] text-ink-muted">
      {legend.map((b) => <div key={b.label} className="flex flex-row items-center gap-1.5"><Dot color={b.color} />{b.label}</div>)}
    </div>
    <Plot height={260} label="Protection skyline" draw={(width, hover) => {
      const l = 34, r = 6, t = 16, b = 6, w = width - l - r, h = 260 - t - b;
      const zero = t + h * ratio, upH = h * ratio - 4, dnH = h * (1 - ratio) - 4;
      const n = days.length, step = w / n, bw = Math.max(1, step * 0.72);
      const shapes: CanvasShape[] = [];
      days.forEach((x, i) => { if (x.dow >= 5) shapes.push({ kind: "rect", x: l + i * step, y: t, width: step, height: h, color: "hover" }); });
      const weekEvery = Math.max(1, Math.ceil(44 / (step * 7)));
      let wi = 0;
      days.forEach((x, i) => {
        if (x.dow !== 0 && i !== 0) return;
        if (i) shapes.push(line(l + i * step, t - 2, l + i * step, t + h, "line"));
        if (wi++ % weekEvery === 0) shapes.push(text(l + i * step + 2, 0, m.weeks.find((wk) => wk.key === x.week)?.label ?? "", 9, "ink-faint"));
      });
      const upStep = niceStep(maxUp / HOUR, 3) * HOUR, dnStep = niceStep(maxDn / HOUR, 2) * HOUR;
      for (let v = upStep; v <= maxUp; v += upStep) { const y = zero - (v / maxUp) * upH; shapes.push(line(l, y, l + w, y, "line", 1, 0.6)); shapes.push(text(l - 4, y - 6, `${Math.round(v / HOUR)}h`, 9, "ink-faint", "end")); }
      for (let v = dnStep; v <= maxDn; v += dnStep) { const y = zero + (v / maxDn) * dnH; shapes.push(line(l, y, l + w, y, "line", 1, 0.6)); shapes.push(text(l - 4, y - 6, `-${Math.round(v / HOUR)}h`, 9, "ink-faint", "end")); }
      days.forEach((x, i) => {
        const bx = l + i * step + (step - bw) / 2;
        let y = zero;
        for (const [v, c] of [[x.sky.gen, TONE.gen], [x.sky.focus, TONE.focus]] as const) { const bh = (v / maxUp) * upH; if (bh > 0) shapes.push({ kind: "rect", x: bx, y: y - bh, width: bw, height: bh, color: c }); y -= bh; }
        y = zero;
        for (const [v, c] of [[x.sky.interrupt, TONE.overlap], [x.sky.demand, TONE.demand], [x.sky.untagged, TONE.untagged]] as const) { const bh = (v / maxDn) * dnH; if (bh > 0) shapes.push({ kind: "rect", x: bx, y, width: bw, height: bh, color: c }); y += bh; }
      });
      shapes.push(line(l, zero, l + w, zero, "ink-muted", 1));
      let tip;
      const i = hover ? Math.floor((hover.x - l) / step) : -1;
      const x = days[i];
      if (hover && x) {
        shapes.push({ kind: "rect", x: l + i * step, y: t, width: Math.max(1, step), height: h, color: "ink", opacity: 0.06 });
        tip = { ...hover, label: `${fmtDay(x.d, true)} · ${m.weeks.find((wk) => wk.key === x.week)?.label ?? ""}`, items: [
          { label: "Wall / summed", color: TONE.total, value: `${fmtH(x.t.total)} / ${fmtH(x.summed)}` },
          { label: mainTitle, color: TONE.gen, value: fmtH(x.sky.gen) },
          { label: "Other focus", color: TONE.focus, value: fmtH(x.sky.focus) },
          { label: `Interruptions (${x.interruptions})`, color: TONE.overlap, value: fmtH(x.sky.interrupt) },
          { label: "Other demand", color: TONE.demand, value: fmtH(x.sky.demand) },
          { label: "Other untagged", color: TONE.untagged, value: fmtH(x.sky.untagged) },
        ] };
      }
      return { shapes, tip };
    }} />
  </Panel>;
}

function Interrupters({ model: m, mainTitle, d }: Props) {
  const list = m.stories.filter((s) => s.id !== d.mainId && s.interrupt.events > 0)
    .sort((a, b) => b.interrupt.events - a.interrupt.events || b.interrupt.ms - a.interrupt.ms).slice(0, 12);
  const max = list[0]?.interrupt.events || 1;
  return <Panel title={`Top interrupters of ${mainTitle}`} note={`Stories that overlapped it, fell inside its window that day, or came right after it (≤30 min)`}>
    {!list.length ? <Empty>No story interrupted {mainTitle}.</Empty> : <div className="flex flex-col gap-1.5">
      {list.map((s) => <div key={s.id} className="flex flex-row items-center gap-2 text-[12px]"
        title={`${s.interrupt.events} events across ${s.interrupt.days.size} ${mainTitle} days · overlap ${s.interrupt.overlap}, inside window ${s.interrupt.inWindow}, after a session ${s.interrupt.follow} · ${fmtH(s.interrupt.ms)} interrupting · ${fmtH(s.total)} total`}>
        <span className="w-[38%] min-w-0 shrink-0 truncate text-ink-soft">{s.title}</span>
        <div className="flex min-w-0 flex-1 flex-row items-center">
          <div className="h-0.5 rounded-full" style={{ width: `${(s.interrupt.events / max) * 100}%`, backgroundColor: kindTone(s.dom) }} />
          <Dot color={kindTone(s.dom)} />
        </div>
        <span className="w-[86px] shrink-0 text-right text-[11px] text-ink-muted">{s.interrupt.events}× · {fmtH(s.interrupt.ms)}</span>
      </div>)}
    </div>}
  </Panel>;
}

function InsideMain({ model: m, mainTitle, d, onOpenSession }: Props) {
  const main = m.main!;
  const runs = m.stretches.filter((s) => s.story === d.mainId).map((s) => s.active);
  const [short, mid, long] = bin(runs, [0, 15 * MINUTE, 45 * MINUTE]);
  const parts = [
    { label: "<15m", n: short.count, color: TONE.untagged },
    { label: "15–45m", n: mid.count, color: TONE.demand },
    { label: "45m+", n: long.count, color: TONE.gen },
  ];
  const med = quantile(runs, 0.5);
  return <Panel title={`Inside ${mainTitle}: cards & stretch depth`} note="How long solo stretches lasted, and which cards took the time">
    <div className="flex flex-row flex-wrap items-baseline justify-between gap-2 text-[11.5px]">
      <span className="text-ink-soft">Solo stretch depth ({runs.length} runs)</span>
      {runs.length > 0 && <span className="text-ink-muted">median {fmtDur(med ?? 0)} · max {fmtDur(Math.max(...runs))}</span>}
    </div>
    <Stack parts={parts.map((p) => ({ value: p.n, color: p.color }))} scale={runs.length} height="h-3" />
    <div className="flex flex-row flex-wrap gap-1.5">{parts.map((p) => <Chip key={p.label} color={p.color}>{p.label}: {p.n}</Chip>)}</div>
    <div className="flex flex-col gap-1.5 pt-1">
      {main.cards.map((c) => <button key={c.id} type="button" onClick={() => onOpenSession(c.id)} className="flex flex-col gap-1 rounded px-1 py-0.5 text-left hover:bg-hover">
        <div className="flex flex-row items-center gap-2 text-[12px]">
          <Chip color={TONE[c.kind]}>{c.kind}</Chip>
          <span className="min-w-0 flex-1 truncate text-ink-soft">{c.title}</span>
          <span className="shrink-0 text-[11px] text-ink-muted">{fmtH(c.total)} · {c.days.size}d</span>
        </div>
        <Bar ratio={c.total / (main.cards[0]?.total || 1)} color={TONE.gen} height="h-1.5" />
      </button>)}
    </div>
  </Panel>;
}
