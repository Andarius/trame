// Deep dive 04 · Rhythm & cadence: 7×24 heatmap, hourly kind mix, activity calendar, off-hours spillover.
import { useState } from "react";
import { niceStep } from "./deep-calc";
import { type Derived, dashed, line, Plot, text } from "./deep-ui";
import {
  Bar, Cols, Dot, Empty, fmtClock, fmtDay, fmtH, fmtPct, Kpi, KpiRow, kindTone, Panel, Question, Seg, TONE, WEEKDAYS,
  type CanvasShape, type ViewProps,
} from "./kit";
import { DAY_END, DAY_START, type Grid, HOUR, quantile } from "./model";

type Props = ViewProps & { d: Derived };
const sumRow = (g: Grid) => g.map((r) => r.reduce((n, v) => n + v, 0));
const sumCol = (g: Grid) => Array.from({ length: 24 }, (_, h) => g.reduce((n, r) => n + r[h], 0));

export function Rhythm(props: Props) {
  const { model: m, wide } = props;
  const byHour = sumCol(m.heat.all);
  const peak = byHour.indexOf(Math.max(...byHour));
  const firsts = m.activeDays.flatMap((x) => x.first === null ? [] : [x.first]);
  const lasts = m.activeDays.flatMap((x) => x.last === null ? [] : [x.last]);
  const weekendDays = m.activeDays.filter((x) => x.dow >= 5).length;
  return <div className="flex flex-col gap-3">
    <Question title="When across the week and day do deep work, interruptions, parallel sessions and off-hours spillover happen?" />
    <KpiRow wide={wide}>
      <Kpi label="Peak hour" value={`${fmtClock(peak * 60)}`}
        note={`${fmtH(byHour[peak])} logged in that hour · typical span ${firsts.length ? fmtClock(quantile(firsts, 0.5)!) : "—"}–${lasts.length ? fmtClock(quantile(lasts, 0.5)!) : "—"}`} />
      <Kpi label="Off-hours spillover" value={fmtPct(m.off.wall / (m.all.total || 1))}
        note={`before ${DAY_START}:00 ${fmtH(m.off.early)} · from ${DAY_END}:00 ${fmtH(m.off.evening)} · weekends ${fmtH(m.off.weekend)}`} />
      <Kpi label="Weekend footprint" value={fmtH(m.off.weekend)} note={`${weekendDays} weekend days with work`} />
      <Kpi label="Parallelism rate" tone={TONE.overlap} value={fmtPct(m.overlap / (m.all.total || 1))}
        note={`${fmtH(m.overlap)} with ≥2 blocks running · max ${m.maxConcurrent} at once`} />
    </KpiRow>
    <Heatmap {...props} />
    <Cols wide={wide} ratios={[1.15, 0.85]}>
      <HourlyMix {...props} />
      <div className="flex flex-col gap-3">
        <Calendar {...props} />
        <Spillover {...props} />
      </div>
    </Cols>
  </div>;
}

type Series = "all" | "gen" | "demand" | "overlap" | "switches";

function Heatmap({ model: m, mainTitle, d }: Props) {
  const [series, setSeries] = useState<Series>("all");
  const g = m.heat[series];
  const color = { all: "copper", gen: TONE.gen, demand: TONE.demand, overlap: TONE.overlap, switches: "chart-5" }[series];
  const fmt = (v: number) => series === "switches" ? String(v) : fmtH(v);
  const rowT = sumRow(g), colT = sumCol(g);
  const maxCell = Math.max(...g.flat(), 1e-9), maxRow = Math.max(...rowT, 1e-9), maxCol = Math.max(...colT, 1e-9);
  return <Panel title="7 × 24 heatmap" note={`Weekday by local hour, summed over the period, with hourly and weekday totals · dashed box marks ${DAY_START}:00–${DAY_END}:00`}
    actions={<Seg options={[{ value: "all", label: "All activity" }, { value: "gen", label: mainTitle }, { value: "demand", label: "Demand" }, { value: "overlap", label: "Parallel" }, { value: "switches", label: "Switches" }]}
      value={series} onChange={setSeries} />}>
    <Plot height={7 * 28 + 56} label="Weekday by hour heatmap" draw={(width, hover) => {
      const l = 34, rm = 70, top = 34, ch = 26, gap = 2;
      const cw = (width - l - rm) / 24;
      const shapes: CanvasShape[] = [];
      colT.forEach((v, h) => { const bh = (v / maxCol) * 26; if (bh > 0) shapes.push({ kind: "rect", x: l + h * cw + 1, y: top - 4 - bh, width: Math.max(1, cw - 2), height: bh, radius: 1, color, opacity: 0.55 }); });
      g.forEach((row, r) => {
        const y = top + r * (ch + gap);
        shapes.push(text(0, y + ch / 2 - 6, WEEKDAYS[r], 10, r >= 5 ? "ink-faint" : "ink-muted"));
        row.forEach((v, h) => {
          const x = l + h * cw;
          shapes.push({ kind: "rect", x: x + 1, y, width: Math.max(1, cw - 2), height: ch, radius: 2, color: r >= 5 ? "card" : "line", opacity: 0.8 });
          if (v > 0) shapes.push({ kind: "rect", x: x + 1, y, width: Math.max(1, cw - 2), height: ch, radius: 2, color, opacity: 0.12 + 0.84 * (v / maxCell) ** 0.72 });
        });
        const bw = (rowT[r] / maxRow) * (rm - 30);
        shapes.push({ kind: "rect", x: l + 24 * cw + 6, y: y + 6, width: bw, height: ch - 12, radius: 2, color, opacity: r >= 5 ? 0.35 : 0.65 });
        shapes.push(text(l + 24 * cw + 8 + bw, y + ch / 2 - 6, series === "switches" ? String(rowT[r]) : `${Math.round(rowT[r] / HOUR)}h`, 9, "ink-faint"));
      });
      const by = top + 7 * (ch + gap);
      for (let h = 0; h < 24; h += cw < 22 ? 2 : 1) {
        shapes.push(text(l + h * cw + cw / 2, by + 2, String(h).padStart(2, "0"), 9, h >= DAY_START && h < DAY_END ? "ink-muted" : "ink-faint", "center", h >= DAY_START && h < DAY_END ? 600 : undefined));
      }
      const fx = l + DAY_START * cw, fw = (DAY_END - DAY_START) * cw, fy = top - 2, fh = 7 * (ch + gap) + 2;
      shapes.push(...dashed(fx, fy, fx + fw, fy), ...dashed(fx, fy + fh, fx + fw, fy + fh), ...dashed(fx, fy, fx, fy + fh), ...dashed(fx + fw, fy, fx + fw, fy + fh));
      let tip;
      if (hover) {
        const r = Math.floor((hover.y - top) / (ch + gap)), h = Math.floor((hover.x - l) / cw);
        if (r >= 0 && r < 7 && h >= 0 && h < 24) {
          const topStory = [...m.heat.top[r][h]].sort((a, b) => b[1] - a[1])[0];
          tip = { ...hover, label: `${WEEKDAYS[r]} ${fmtClock(h * 60)}–${fmtClock((h + 1) * 60)}`, items: [
            { label: "This series", color, value: fmt(g[r][h]) },
            { label: "All activity", color: "copper", value: fmtH(m.heat.all[r][h]) },
            { label: mainTitle, color: TONE.gen, value: fmtH(m.heat.gen[r][h]) },
            ...(topStory ? [{ label: d.storyTitle.get(topStory[0]) ?? "", color: TONE.total, value: fmtH(topStory[1]) }] : []),
          ] };
        }
      }
      return { shapes, tip };
    }} />
  </Panel>;
}

function HourlyMix({ model: m, mainTitle }: Props) {
  const buckets = [
    { key: "gen", label: mainTitle, color: TONE.gen }, { key: "focus", label: "Other focus", color: TONE.focus },
    { key: "demand", label: "Demand", color: TONE.demand }, { key: "untagged", label: "Untagged", color: TONE.untagged },
  ] as const;
  const tot = m.hourly.map((x) => x.gen + x.focus + x.demand + x.untagged);
  const max = Math.max(...tot, HOUR);
  return <Panel title="Hourly work-kind composition" note="Does protected focus happen in the morning while afternoons turn reactive? (summed block hours)">
    <div className="flex flex-row flex-wrap gap-x-3 gap-y-1 text-[11px] text-ink-muted">
      {buckets.map((b) => <div key={b.key} className="flex flex-row items-center gap-1.5"><Dot color={b.color} />{b.label}</div>)}
    </div>
    <Plot height={240} label="Hourly kind composition" draw={(width, hover) => {
      const l = 32, t = 6, b = 18, w = width - l - 4, h = 240 - t - b;
      const step = w / 24, bw = Math.max(2, step * 0.7);
      const Y = (v: number) => t + h - (v / max) * h;
      const shapes: CanvasShape[] = [];
      shapes.push({ kind: "rect", x: l, y: t, width: DAY_START * step, height: h, color: "hover" });
      shapes.push({ kind: "rect", x: l + DAY_END * step, y: t, width: (24 - DAY_END) * step, height: h, color: "hover" });
      const tick = niceStep(max / HOUR, 4) * HOUR;
      for (let v = 0; v <= max; v += tick) { shapes.push(line(l, Y(v), l + w, Y(v))); shapes.push(text(l - 4, Y(v) - 6, `${Math.round(v / HOUR)}h`, 9, "ink-faint", "end")); }
      m.hourly.forEach((x, i) => {
        let y = Y(0);
        for (const bk of buckets) { const bh = (x[bk.key] / max) * h; if (bh > 0) shapes.push({ kind: "rect", x: l + i * step + (step - bw) / 2, y: y - bh, width: bw, height: bh, color: bk.color, opacity: 0.9 }); y -= bh; }
        if (i % 2 === 0) shapes.push(text(l + i * step + step / 2, t + h + 5, String(i).padStart(2, "0"), 9, "ink-faint", "center"));
      });
      const i = hover ? Math.floor((hover.x - l) / step) : -1;
      const x = m.hourly[i];
      const tip = hover && x ? { ...hover, label: `${fmtClock(i * 60)}–${fmtClock((i + 1) * 60)} · ${fmtH(tot[i])}`, items: [
        ...buckets.map((bk) => ({ label: bk.label, color: bk.color, value: fmtH(x[bk.key]) })),
        { label: `${mainTitle} share`, color: TONE.gen, value: fmtPct(x.gen / (tot[i] || 1), 0) },
      ] } : undefined;
      return { shapes, tip };
    }} />
  </Panel>;
}

function Calendar({ model: m, mainTitle }: Props) {
  const weeks = m.weeks;
  const maxWall = Math.max(...m.days.map((x) => x.t.total), 1);
  const tall = weeks.length <= 10;
  const height = tall ? 18 + weeks.length * 38 : 16 + 7 * 15;
  return <Panel title={`${weeks.length}-week activity calendar`} note={`Daily wall-clock intensity · a dot marks days with ${mainTitle}`}>
    <Plot height={height} label="Activity calendar" draw={(width, hover) => {
      const shapes: CanvasShape[] = [];
      const cells: { x: number; y: number; w: number; h: number; day: (typeof m.days)[number] }[] = [];
      if (tall) {
        const l = 34, cw = (width - l) / 7, chh = 36;
        WEEKDAYS.forEach((wd, i) => shapes.push(text(l + i * cw + cw / 2, 0, wd, 9, i >= 5 ? "ink-faint" : "ink-muted", "center")));
        weeks.forEach((wk, r) => {
          shapes.push(text(0, 18 + r * 38 + chh / 2 - 6, wk.label, 9, "ink-faint"));
          for (const day of wk.days) cells.push({ x: l + day.dow * cw + 1, y: 18 + r * 38, w: cw - 2, h: chh, day });
        });
      } else {
        const l = 26, cs = Math.max(2, Math.min(14, (width - l) / weeks.length - 1));
        WEEKDAYS.forEach((wd, i) => { if (i % 2 === 0) shapes.push(text(0, 16 + i * 15 + cs / 2 - 6, wd, 9, "ink-faint")); });
        let last = -100;
        weeks.forEach((wk, c) => {
          const x = l + c * (cs + 1);
          if (x - last > 40) { shapes.push(text(x, 0, fmtDay(wk.days[0].d), 9, "ink-faint")); last = x; }
          for (const day of wk.days) cells.push({ x, y: 16 + day.dow * 15, w: cs, h: Math.min(cs, 14), day });
        });
      }
      for (const c of cells) {
        const v = c.day.t.total;
        shapes.push({ kind: "rect", x: c.x, y: c.y, width: c.w, height: c.h, radius: 3, color: v > 0 ? TONE.focus : "line", opacity: v > 0 ? 0.14 + Math.min(1, v / maxWall) * 0.78 : 0.7 });
        if (c.day.t.gen > 0) shapes.push({ kind: "circle", x: c.x + c.w - (tall ? 6 : c.w / 2), y: c.y + (tall ? 6 : c.h / 2), radius: tall ? 3 : Math.max(1, c.w / 5), color: TONE.gen });
        if (tall) {
          const strong = v / maxWall > 0.55;
          shapes.push(text(c.x + 4, c.y + 3, String(Number(c.day.d.slice(8))), 9, strong ? "white" : "ink-muted"));
          if (v > 0) shapes.push(text(c.x + 4, c.y + c.h - 15, fmtH(v), 10, strong ? "white" : "ink-soft", "start", 600));
        }
      }
      const hit = hover && cells.find((c) => hover.x >= c.x && hover.x < c.x + c.w + 1 && hover.y >= c.y && hover.y < c.y + c.h + 1);
      const tip = hover && hit ? { ...hover, label: fmtDay(hit.day.d, true), items: [
        { label: "Wall-clock", color: TONE.focus, value: fmtH(hit.day.t.total) },
        { label: mainTitle, color: TONE.gen, value: fmtH(hit.day.t.gen) },
        { label: "Stories / switches", color: TONE.total, value: `${hit.day.stories.size} / ${hit.day.switches}` },
      ] } : undefined;
      return { shapes, tip };
    }} />
  </Panel>;
}

function Spillover({ model: m, d }: Props) {
  const off = (s: (typeof m.stories)[number]) => s.off.early + s.off.evening + s.off.weekend;
  const list = m.stories.filter((s) => off(s) > 0).sort((a, b) => off(b) - off(a)).slice(0, 7);
  const max = list[0] ? off(list[0]) : 1;
  const part = (label: string, v: number) => v >= 0.05 * HOUR ? `${label} ${fmtH(v)}` : null;
  return <Panel title="Off-hours & weekend spillover" note={`Stories logged before ${DAY_START}:00, from ${DAY_END}:00, or on weekends (summed block time)`}>
    {!list.length ? <Empty>No off-hours or weekend blocks.</Empty> : <div className="flex flex-col gap-2">
      {list.map((s) => <div key={s.id} className="flex flex-col gap-1 text-[12px]">
        <div className="flex flex-row items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-ink-soft">{s.id === d.mainId ? "★ " : ""}{s.title}</span>
          <span className="shrink-0 text-[11px] text-ink-muted">{fmtH(off(s))} ({[part("early", s.off.early), part("eve", s.off.evening), part("wknd", s.off.weekend)].filter(Boolean).join(" · ")})</span>
        </div>
        <Bar ratio={off(s) / max} color={kindTone(s.dom, s.id === d.mainId)} height="h-1.5" />
      </div>)}
    </div>}
  </Panel>;
}
