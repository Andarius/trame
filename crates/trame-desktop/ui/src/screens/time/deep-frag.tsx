// Deep dive 03 · Daily fragmentation: chronogram, forensic day inspector, block vs stretch durations, switching trend.
import { useState } from "react";
import { Select } from "../../modals/modal-ui";
import { bin, niceStep, packLanes, trailing } from "./deep-calc";
import { type Derived, dashed, fit, line, outline, Plot, text } from "./deep-ui";
import {
  Chip, chartColor, Cols, Dot, Empty, fmtClock, fmtDay, fmtDur, fmtH, fmtPct, fmtTime, Kpi, KpiRow, KIND_LABEL, Note, Panel, Question, Seg, TONE,
  type CanvasShape, type ViewProps,
} from "./kit";
import { DAY_END, DAY_START, type Day, HOUR, MINUTE, quantile, type Segment } from "./model";

type Props = ViewProps & { d: Derived };
type Pick = { day: string | null | undefined; setDay: (d: string | null) => void };

const RECENT = 6; // weeks the chronogram shows at once

export function Fragmentation(props: Props) {
  const { model: m, wide } = props;
  const [day, setDay] = useState<string | null | undefined>(undefined);
  const [week, setWeek] = useState<string>("recent");
  const blockMs = m.blocks.map((k) => k.b - k.a);
  const runs = m.stretches.map((s) => s.active);
  const active = m.activeDays;
  const micro = blockMs.filter((x) => x < 15 * MINUTE).length;
  const long = blockMs.filter((x) => x >= 45 * MINUTE).length;
  const deep = runs.filter((x) => x >= 30 * MINUTE).reduce((n, x) => n + x, 0);
  const avg = (f: (x: Day) => number) => active.reduce((n, x) => n + f(x), 0) / (active.length || 1);
  const peak = active.reduce<Day | null>((p, x) => !p || x.stories.size > p.stories.size ? x : p, null);
  const pick = (d: string | null) => {
    setDay(d);
    const target = d && m.days.find((x) => x.d === d);
    if (target && !(week === "recent" ? recentWeeks(m).has(target.week) : week === target.week)) setWeek(target.week);
  };
  const sel: Pick = { day, setDay: pick };
  return <div className="flex flex-col gap-3">
    <Question title="How fragmented are my workdays, and how long do uninterrupted single-story stretches really last?" />
    <KpiRow wide={wide}>
      <Kpi label="Median block / solo stretch" value={`${fmtDur(quantile(blockMs, 0.5) ?? 0)} / ${fmtDur(quantile(runs, 0.5) ?? 0)}`}
        note={`P90 stretch ${fmtDur(quantile(runs, 0.9) ?? 0)} · longest ${fmtDur(runs.length ? Math.max(...runs) : 0)}`} />
      <Kpi label="Micro-blocks (<15m)" value={fmtPct(micro / (blockMs.length || 1))} note={`${micro} of ${blockMs.length} blocks · ${long} blocks ≥45m`} />
      <Kpi label="Daily context switching" value={avg((x) => x.switches).toFixed(1)}
        note={`switches per active day · ${avg((x) => x.stories.size).toFixed(1)} stories/day · peak ${peak?.stories.size ?? 0} on ${peak ? fmtDay(peak.d) : "—"}`} />
      <Kpi label="Deep-work ratio (≥30m solo)" value={fmtPct(deep / (m.all.total || 1))} note={`${fmtH(deep)} in solo stretches ≥30m · max ${m.maxConcurrent} parallel blocks`} />
    </KpiRow>
    <Chronogram {...props} {...sel} week={week} setWeek={setWeek} />
    <Cols wide={wide}>
      <Durations blockMs={blockMs} runs={runs} />
      <Trend {...props} {...sel} />
    </Cols>
  </div>;
}

const recentWeeks = (m: Props["model"]) => new Set(m.weeks.slice(-RECENT).map((w) => w.key));
const mostFragmented = (days: readonly Day[]) => days.reduce<Day | null>((p, x) => !p || x.switches > p.switches || (x.switches === p.switches && x.stories.size > p.stories.size) ? x : p, null);

function Chronogram({ model: m, wide, mainTitle, d, day, setDay, week, setWeek, onOpenSession }: Props & Pick & { week: string; setWeek: (w: string) => void }) {
  const [full, setFull] = useState(false);
  const [colour, setColour] = useState<"role" | "story" | "overlap">("role");
  const recent = recentWeeks(m);
  const weeks = week === "recent" ? m.weeks.filter((w) => recent.has(w.key)) : m.weeks.filter((w) => w.key === week);
  const rows = weeks.flatMap((w, wi) => w.days.filter((x) => x.segments.length).map((x) => ({ x, wi })));
  const chosen = day === undefined ? mostFragmented(m.activeDays) : day ? m.days.find((x) => x.d === day) ?? null : null;
  const [lo, hi] = full ? [0, 1440] : [7 * 60, 22 * 60];
  const top = [d.mainId, ...m.stories.filter((s) => s.id !== d.mainId).slice(0, 6).map((s) => s.id)].filter(Boolean) as string[];
  const tone = (s: Segment) => {
    if (colour === "role") return { c: s.story === d.mainId ? TONE.gen : TONE[s.kind], o: 0.9 };
    if (colour === "story") { const i = top.indexOf(s.story); return i < 0 ? { c: TONE.untagged, o: 0.45 } : { c: chartColor(i), o: 0.9 }; }
    return s.overlaps ? { c: TONE.overlap, o: 0.9 } : s.story === d.mainId ? { c: TONE.gen, o: 0.9 } : { c: TONE.untagged, o: 0.6 };
  };
  const legend = colour === "role" ? [{ label: mainTitle, color: TONE.gen }, { label: "Other focus", color: TONE.focus }, { label: "Demand", color: TONE.demand }, { label: "Untagged", color: TONE.untagged }]
    : colour === "story" ? [...top.map((id, i) => ({ label: d.storyTitle.get(id) ?? "", color: chartColor(i) })), { label: "Other stories", color: TONE.untagged }]
    : [{ label: "Parallel", color: TONE.overlap }, { label: `Solo ${mainTitle}`, color: TONE.gen }, { label: "Solo other", color: TONE.untagged }];
  const layout = rows.map(({ x, wi }) => {
    const segs = x.segments.filter((s) => s.endMin > lo && s.startMin < hi);
    const { lane, count } = packLanes(x.segments.map((s) => ({ a: s.startMin, b: s.endMin })));
    const laneH = count === 1 ? 12 : count === 2 ? 9 : 7;
    const maxRun = Math.max(0, ...x.stretches.map((s) => s.active));
    return { x, wi, segs, lane: new Map(x.segments.map((s, i) => [s, lane[i]])), count, laneH, h: Math.max(24, count * (laneH + 2) + 8), maxRun };
  });
  const head = 18;
  let y = head;
  const placed = layout.map((r, i) => { if (i && r.wi !== layout[i - 1].wi) y += 10; const out = { ...r, y }; y += r.h; return out; });
  const height = Math.max(60, y + 4);
  const weekOptions = [
    { value: "recent", label: m.weeks.length > RECENT ? `Last ${RECENT} weeks` : `All weeks (${m.activeDays.length}d)` },
    ...[...m.weeks].reverse().slice(0, 26).map((w) => ({ value: w.key, label: `${w.label} · ${fmtDay(w.days[0].d)}` })),
  ];
  return <Panel title="Multi-day chronogram" note="Every work block in local time · parallel blocks split into sub-lanes · click a day for its forensic breakdown"
    actions={<>
      <Seg options={[{ value: "day", label: "07:00–22:00" }, { value: "full", label: "Full 24h" }]} value={full ? "full" : "day"} onChange={(v) => setFull(v === "full")} />
      <Seg options={[{ value: "role", label: "Role / kind" }, { value: "story", label: "Top stories" }, { value: "overlap", label: "Parallel" }]} value={colour} onChange={setColour} />
      <Select value={week} onChange={setWeek} options={weekOptions} className="w-[170px] rounded-md border border-chipline px-2 py-1 text-[11.5px] text-ink" />
    </>}>
    <div className="flex flex-row flex-wrap gap-x-3 gap-y-1 text-[11px] text-ink-muted">
      {legend.map((b) => <div key={b.label} className="flex min-w-0 flex-row items-center gap-1.5"><Dot color={b.color} /><span className="max-w-[160px] truncate">{b.label}</span></div>)}
    </div>
    {!rows.length ? <Empty>No work in these weeks.</Empty> : <Plot height={height} label="Chronogram" draw={(width, hover) => {
      const labelW = 78, stats = wide ? 4 : 1, colW = 40, right = stats * colW + 6;
      const l = labelW, w = width - labelW - right;
      const X = (min: number) => l + ((Math.max(lo, Math.min(hi, min)) - lo) / (hi - lo)) * w;
      const shapes: CanvasShape[] = [];
      const every = (hi - lo) / 60 > 16 && w < 700 ? 3 : (hi - lo) / 60 > 16 ? 2 : 1;
      for (let hr = Math.ceil(lo / 60); hr <= hi / 60; hr++) {
        const x = X(hr * 60);
        if (hr === DAY_START || hr === DAY_END) shapes.push(...dashed(x, head - 2, x, height, "ink-faint", 3));
        else shapes.push(line(x, head - 2, x, height, "line", 1, 0.7));
        if (hr % every === 0) shapes.push(text(x, 2, fmtClock(hr * 60), 9, "ink-faint", "center"));
      }
      const cols = ["WALL", "STOR", "SWIT", "MAX"].slice(0, stats);
      cols.forEach((c, i) => shapes.push(text(l + w + 6 + i * colW + colW - 4, 2, c, 9, "ink-faint", "end", 600)));
      for (const r of placed) {
        const { x } = r;
        if (x.dow >= 5) shapes.push({ kind: "rect", x: 0, y: r.y, width, height: r.h - 2, color: "hover" });
        if (chosen?.d === x.d) shapes.push({ kind: "rect", x: 0, y: r.y, width, height: r.h - 2, color: "copper", opacity: 0.14 });
        shapes.push(text(14, r.y + r.h / 2 - 7, fmtDay(x.d, true), 10, chosen?.d === x.d ? "ink" : "ink-muted"));
        if (x.t.gen > 0) shapes.push({ kind: "circle", x: 6, y: r.y + r.h / 2 - 1, radius: 3, color: TONE.gen });
        for (const s of r.segs) {
          const sx = X(s.startMin), ex = X(s.endMin), lane = Math.min(r.lane.get(s) ?? 0, r.count - 1);
          const { c, o } = tone(s);
          shapes.push({ kind: "rect", x: sx, y: r.y + 4 + lane * (r.laneH + 2), width: Math.max(2.2, ex - sx), height: r.laneH, radius: 2, color: c, opacity: o });
        }
        const vals = [
          { t: x.t.total / HOUR >= 10 ? (x.t.total / HOUR).toFixed(0) : (x.t.total / HOUR).toFixed(1), c: "ink-soft" },
          { t: String(x.stories.size), c: x.stories.size >= 6 ? "ink" : "ink-muted", wt: x.stories.size >= 6 ? 700 : undefined },
          { t: String(x.switches), c: x.switches >= 10 ? TONE.overlap : "ink-muted", wt: x.switches >= 10 ? 700 : undefined },
          { t: fmtDur(r.maxRun), c: r.maxRun >= 45 * MINUTE ? TONE.focus : "ink-muted" },
        ].slice(0, stats);
        vals.forEach((v, i) => shapes.push(text(l + w + 6 + i * colW + colW - 4, r.y + r.h / 2 - 7, v.t, 10, v.c, "end", v.wt)));
      }
      let tip;
      const row = hover && placed.find((r) => hover.y >= r.y && hover.y < r.y + r.h);
      if (hover && row) {
        const lane = Math.floor((hover.y - row.y - 4) / (row.laneH + 2));
        const seg = row.segs.find((s) => (row.lane.get(s) ?? 0) === lane && hover.x >= X(s.startMin) - 1 && hover.x <= Math.max(X(s.endMin), X(s.startMin) + 2.2) + 1);
        if (seg) {
          shapes.push(outline(X(seg.startMin), row.y + 4 + lane * (row.laneH + 2), Math.max(2.2, X(seg.endMin) - X(seg.startMin)), row.laneH, "ink", 1));
          tip = { ...hover, label: d.storyTitle.get(seg.story) ?? "", items: [
            { label: `${fmtTime(seg.a)} – ${fmtTime(seg.b)}`, color: tone(seg).c, value: fmtDur(seg.b - seg.a) },
            { label: `${seg.story === d.mainId ? "Main story" : KIND_LABEL[seg.kind]}${seg.overlaps ? " · parallel" : ""}`, color: seg.overlaps ? TONE.overlap : TONE.total },
            { label: fit(d.cardTitle.get(seg.card) ?? "", 150, 11), color: TONE.total },
          ] };
        } else tip = { ...hover, label: fmtDay(row.x.d, true), items: [
          { label: "Wall-clock", color: TONE.total, value: fmtH(row.x.t.total) },
          { label: "Stories / switches", color: TONE.total, value: `${row.x.stories.size} / ${row.x.switches}` },
          { label: "Longest solo stretch", color: TONE.focus, value: fmtDur(row.maxRun) },
        ] };
      }
      return { shapes, tip, pick: (p) => { const r = placed.find((q) => p.y >= q.y && p.y < q.y + q.h); if (r) setDay(r.x.d); } };
    }} />}
    {chosen && <Forensic day={chosen} {...{ model: m, d, onOpenSession, onHide: () => setDay(null) }} />}
  </Panel>;
}

function Forensic({ day, model: m, d, onOpenSession, onHide }: { day: Day; model: Props["model"]; d: Derived; onOpenSession: (id: string) => void; onHide: () => void }) {
  const maxRun = Math.max(0, ...day.stretches.map((s) => s.active));
  const week = m.weeks.find((w) => w.key === day.week)?.label ?? "";
  return <div className="flex flex-col gap-2 rounded-lg border border-line p-3">
    <div className="flex flex-row flex-wrap items-center gap-2">
      <span className="text-[13px] font-semibold">Forensic day inspector — {fmtDay(day.d, true)} ({week})</span>
      <span className="min-w-0 flex-1 text-[11px] text-ink-muted">
        {fmtH(day.t.total)} wall · {day.blocks} blocks · {day.stories.size} stories · {day.switches} switches · longest solo {fmtDur(maxRun)} · {fmtH(day.overlap)} parallel
      </span>
      <button type="button" onClick={onHide} className="rounded-md border border-chipline px-2 py-0.5 text-[11px] text-ink-muted hover:bg-hover">Hide</button>
    </div>
    <div className="flex flex-col">
      {day.segments.map((s, i) => {
        const sw = i > 0 && day.segments[i - 1].story !== s.story;
        return <button key={i} type="button" onClick={() => onOpenSession(s.card)} className="flex flex-row items-center gap-2 rounded py-1 pr-1 text-left text-[11.5px] hover:bg-hover">
          <div className="h-4 w-[3px] shrink-0 rounded-full" style={{ backgroundColor: s.story === d.mainId ? TONE.gen : TONE[s.kind] }} />
          <span className="w-[92px] shrink-0 text-ink-muted">{fmtTime(s.a)} – {fmtTime(s.b)}</span>
          <span className="w-[50px] shrink-0 text-ink-muted">{fmtDur(s.b - s.a)}</span>
          <span className="w-[14px] shrink-0 text-center" style={{ color: TONE.overlap }}>{sw ? "⇄" : ""}</span>
          <span className="w-[34%] min-w-0 shrink-0 truncate font-medium text-ink-soft">{s.story === d.mainId ? "★ " : ""}{d.storyTitle.get(s.story)}</span>
          <span className="min-w-0 flex-1 truncate text-ink-muted">{d.cardTitle.get(s.card)}</span>
          {s.overlaps && <Chip color={TONE.overlap}>parallel</Chip>}
        </button>;
      })}
    </div>
  </div>;
}

const EDGES = [0, 5, 15, 30, 60, 120].map((x) => x * MINUTE);
const BIN_LABELS = ["<5m", "5–15m", "15–30m", "30–60m", "60–120m", "120m+"];

function Durations({ blockMs, runs }: { blockMs: number[]; runs: number[] }) {
  const [mode, setMode] = useState<"count" | "hours">("count");
  const a = bin(blockMs, EDGES), b = bin(runs, EDGES);
  const val = (x: { count: number; sum: number }) => mode === "count" ? x.count : x.sum / HOUR;
  const max = Math.max(...a.map(val), ...b.map(val), 1);
  const show = (v: number) => mode === "count" ? String(v) : v.toFixed(1);
  return <Panel title="Block vs. uninterrupted stretch durations" note="Raw work blocks vs. solo single-story stretches (≤15m idle gap, no competing story)"
    actions={<Seg options={[{ value: "count", label: "Count" }, { value: "hours", label: "Total hours" }]} value={mode} onChange={setMode} />}>
    <div className="flex flex-row gap-3 text-[11px] text-ink-muted">
      <div className="flex flex-row items-center gap-1.5"><Dot color={TONE.untagged} />Raw blocks</div>
      <div className="flex flex-row items-center gap-1.5"><Dot color={TONE.gen} />Solo stretches</div>
    </div>
    <Plot height={210} label="Duration bins" draw={(width, hover) => {
      const l = 30, t = 14, bt = 18, w = width - l - 4, h = 210 - t - bt;
      const step = w / EDGES.length, bw = Math.min(28, step * 0.36);
      const Y = (v: number) => t + h - (v / max) * h;
      const shapes: CanvasShape[] = [];
      const tick = niceStep(max, 4);
      for (let v = 0; v <= max; v += tick) { shapes.push(line(l, Y(v), l + w, Y(v))); shapes.push(text(l - 4, Y(v) - 6, mode === "count" ? String(v) : `${v}h`, 9, "ink-faint", "end")); }
      EDGES.forEach((_, i) => {
        const cx = l + i * step + step / 2;
        for (const [k, set, c] of [[0, a, TONE.untagged], [1, b, TONE.gen]] as const) {
          const v = val(set[i]), x = cx - bw - 1 + k * (bw + 2);
          shapes.push({ kind: "rect", x, y: Y(v), width: bw, height: Y(0) - Y(v), radius: 2, color: c, opacity: 0.85 });
          if (v > 0) shapes.push(text(x + bw / 2, Y(v) - 12, show(v), 9, "ink-muted", "center"));
        }
        shapes.push(text(cx, t + h + 5, BIN_LABELS[i], 9, "ink-faint", "center"));
      });
      const i = hover ? Math.floor((hover.x - l) / step) : -1;
      const tip = hover && i >= 0 && i < EDGES.length ? { ...hover, label: BIN_LABELS[i], items: [
        { label: "Raw blocks", color: TONE.untagged, value: `${a[i].count} · ${fmtH(a[i].sum)}` },
        { label: "Solo stretches", color: TONE.gen, value: `${b[i].count} · ${fmtH(b[i].sum)}` },
      ] } : undefined;
      return { shapes, tip };
    }} />
  </Panel>;
}

function Trend({ model: m, day, setDay }: Props & Pick) {
  const days = m.activeDays;
  if (!days.length) return <Panel title="Daily switching & context-load trend"><Empty>No active day.</Empty></Panel>;
  const sw = days.map((x) => x.switches), avg = trailing(sw, 5);
  const chosen = day === undefined ? mostFragmented(days)?.d : day;
  const max = Math.max(...sw, ...days.map((x) => x.stories.size), 1);
  return <Panel title="Daily switching & context-load trend" note="Distinct stories per active day (bars), story switches (line) and their 5-day rolling average · click a day to inspect it">
    <div className="flex flex-row flex-wrap gap-3 text-[11px] text-ink-muted">
      <div className="flex flex-row items-center gap-1.5"><Dot color={TONE.untagged} />Stories</div>
      <div className="flex flex-row items-center gap-1.5"><Dot color={TONE.gen} />Switches</div>
      <div className="flex flex-row items-center gap-1.5"><Dot color="ink" />5-day average</div>
    </div>
    <Plot height={210} label="Switching trend" draw={(width, hover) => {
      const l = 26, t = 8, bt = 18, w = width - l - 4, h = 210 - t - bt;
      const n = days.length, step = w / n;
      const X = (i: number) => l + i * step + step / 2, Y = (v: number) => t + h - (v / max) * h;
      const shapes: CanvasShape[] = [];
      const tick = niceStep(max, 4);
      for (let v = 0; v <= max; v += tick) { shapes.push(line(l, Y(v), l + w, Y(v))); shapes.push(text(l - 4, Y(v) - 6, String(v), 9, "ink-faint", "end")); }
      days.forEach((x, i) => {
        if (x.d === chosen) shapes.push({ kind: "rect", x: l + i * step, y: t, width: step, height: h, color: "copper", opacity: 0.16 });
        const bw = Math.max(1, step * 0.6);
        shapes.push({ kind: "rect", x: X(i) - bw / 2, y: Y(x.stories.size), width: bw, height: Y(0) - Y(x.stories.size), radius: 1, color: TONE.untagged, opacity: 0.35 });
      });
      shapes.push({ kind: "path", color: TONE.gen, stroke: 1.5, points: sw.map((v, i) => [X(i), Y(v)]) });
      shapes.push({ kind: "path", color: "ink", stroke: 1.5, points: avg.map((v, i) => [X(i), Y(v)]) });
      if (step > 6) sw.forEach((v, i) => shapes.push({ kind: "circle", x: X(i), y: Y(v), radius: 2, color: TONE.gen }));
      const every = Math.ceil(n / 7);
      for (let i = 0; i < n; i += every) shapes.push(text(X(i), t + h + 5, fmtDay(days[i].d), 9, "ink-faint", "center"));
      const at = (p: { x: number }) => days[Math.floor((p.x - l) / step)];
      const x = hover && at(hover);
      const tip = hover && x ? { ...hover, label: fmtDay(x.d, true), items: [
        { label: "Switches", color: TONE.gen, value: String(x.switches) },
        { label: "Distinct stories", color: TONE.untagged, value: String(x.stories.size) },
        { label: "Wall-clock", color: TONE.total, value: fmtH(x.t.total) },
        { label: "Longest solo stretch", color: TONE.focus, value: fmtDur(Math.max(0, ...x.stretches.map((s) => s.active))) },
      ] } : undefined;
      return { shapes, tip, pick: (p) => { const y = at(p); if (y) setDay(y.d); } };
    }} />
    <Note>Switches count adjacent blocks of different stories in start order; parallel blocks interleave and inflate them.</Note>
  </Panel>;
}
