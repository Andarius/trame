// Deep dive 05 · Lifecycles & leverage: lifespan Gantt with day beads, hours vs tokens, collision matrix.
import { useState } from "react";
import { niceStep } from "./deep-calc";
import { type Derived, fit, line, outline, Plot, text } from "./deep-ui";
import {
  Chip, Cols, Empty, fmtDay, fmtDur, fmtH, fmtPct, fmtTok, Kpi, KpiRow, KIND_LABEL, kindTone, Note, Panel, Question, Seg, shortLabel, TONE,
  type CanvasShape, type ViewProps,
} from "./kit";
import { HOUR, quantile, type StoryStat } from "./model";

type Props = ViewProps & { d: Derived };
const DAY_MS = 86_400_000;
const span = (s: StoryStat) => s.first ? Math.round((Date.parse(`${s.last}T12:00:00`) - Date.parse(`${s.first}T12:00:00`)) / DAY_MS) + 1 : 0;
const perDay = (s: StoryStat) => s.total / (s.byDay.size || 1);
const shared = (a: StoryStat, b: StoryStat) => [...a.byDay.keys()].filter((d) => b.byDay.has(d)).sort();

export function Lifecycles(props: Props) {
  const { model: m, wide, d } = props;
  const live = m.stories.filter((s) => s.first);
  const spans = live.map(span);
  const median = quantile(spans, 0.5) ?? 0;
  const avgDays = live.reduce((n, s) => n + s.byDay.size, 0) / (live.length || 1);
  const density = live.reduce((n, s) => n + s.byDay.size / (span(s) || 1), 0) / (live.length || 1);
  const chronic = live.filter((s) => s.byDay.size >= 4).length ? live.filter((s) => s.byDay.size >= 4) : live.filter((s) => s.byDay.size >= 2);
  const thin = chronic.reduce<StoryStat | null>((p, s) => !p || perDay(s) < perDay(p) ? s : p, null);
  const tokH = (s: StoryStat) => s.tok / Math.max(s.total / HOUR, 1e-9);
  const lever = m.stories.filter((s) => s.total >= HOUR).reduce<StoryStat | null>((p, s) => !p || tokH(s) > tokH(p) ? s : p, null);
  const pair = topPair(m.stories.slice(0, 25), m.switchPairs);
  return <div className="flex flex-col gap-3">
    <Question title="Which stories stretch thin across weeks, collide on the same days, and drive the heaviest AI token spend?" />
    <KpiRow wide={wide}>
      <Kpi label="Median story span" value={`${Math.round(median * 10) / 10}d`} note={`first to last touch · ${avgDays.toFixed(1)} active days on average · ${fmtPct(density, 0)} of span active`} />
      <Kpi label="Thinnest chronic story" value={thin ? `${fmtDur(perDay(thin))}/day` : "—"}
        note={thin ? `${shortLabel(thin.title, 34)} · ${fmtH(thin.total)} over ${thin.byDay.size} days` : "no story on 2+ days"} />
      <Kpi label="AI token footprint" value={fmtTok(m.tokens)}
        note={`${fmtTok(m.tokens / Math.max(d.storySum / HOUR, 1e-9))} per summed hour${lever ? ` · peak ${fmtTok(tokH(lever))}/h on ${shortLabel(lever.title, 24)}` : ""}`} />
      <Kpi label="Top collision pair" value={pair ? `${pair.days.length} days` : "—"}
        note={pair ? `${shortLabel(pair.a.title, 22)} ↔ ${shortLabel(pair.b.title, 22)} · ${pair.switches} direct switches` : "no two stories shared a day"} />
    </KpiRow>
    <Gantt {...props} />
    <Cols wide={wide}>
      <Leverage {...props} />
      <Collisions {...props} />
    </Cols>
  </div>;
}

function topPair(list: readonly StoryStat[], switches: (a: string, b: string) => number) {
  let best: { a: StoryStat; b: StoryStat; days: string[]; switches: number } | null = null;
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    const days = shared(list[i], list[j]), sw = switches(list[i].id, list[j].id);
    if (days.length && (!best || days.length > best.days.length || (days.length === best.days.length && sw > best.switches))) best = { a: list[i], b: list[j], days, switches: sw };
  }
  return best;
}

type Order = "hours" | "span" | "thin" | "chrono";
const TOP = 18, MAX_ROWS = 150;

function Gantt({ model: m, wide, d }: Props) {
  const [order, setOrder] = useState<Order>("hours");
  const [all, setAll] = useState(false);
  const live = m.stories.filter((s) => s.first);
  const sorted = [...live].sort((a, b) => {
    if (order === "span") return span(b) - span(a) || b.total - a.total;
    if (order === "thin") return Number(b.byDay.size >= 3) - Number(a.byDay.size >= 3) || perDay(a) - perDay(b);
    if (order === "chrono") return a.first < b.first ? -1 : a.first > b.first ? 1 : b.total - a.total;
    return b.total - a.total;
  });
  const rows = sorted.slice(0, all ? MAX_ROWS : TOP);
  const index = new Map(m.days.map((x, i) => [x.d, i]));
  const maxDay = Math.max(...rows.flatMap((s) => [...s.byDay.values()]), 1);
  const head = 22, rowH = 26;
  return <Panel title="Story lifespan Gantt & active-day beads" note="A thin bar spans first to last touch · each bead is an active day, sized by the hours that day"
    actions={<>
      <Seg options={[{ value: "hours", label: "Most hours" }, { value: "span", label: "Longest span" }, { value: "thin", label: "Thinnest" }, { value: "chrono", label: "Chronological" }]} value={order} onChange={setOrder} />
      {live.length > TOP && <button type="button" onClick={() => setAll((x) => !x)} className="rounded-md border border-chipline px-2 py-1 text-[11.5px] text-ink-muted hover:bg-hover">
        {all ? `Show top ${TOP}` : `Show all ${Math.min(live.length, MAX_ROWS)} stories`}
      </button>}
    </>}>
    {!rows.length ? <Empty>No story.</Empty> : <Plot height={head + rows.length * rowH + 4} label="Story lifespans" draw={(width, hover) => {
      const labelW = wide ? 210 : 120, right = 78, l = labelW, w = width - labelW - right;
      const n = m.days.length, step = w / n;
      const X = (day: string) => l + ((index.get(day) ?? 0) + 0.5) * step;
      const k = Math.max(0.3, Math.min(1, step / 14));
      const radius = (v: number) => Math.max(1.2, (2.8 + Math.sqrt(v / maxDay) * 6.5) * k);
      const shapes: CanvasShape[] = [];
      const bottom = head + rows.length * rowH;
      if (step >= 2) m.days.forEach((x, i) => { if (x.dow >= 5) shapes.push({ kind: "rect", x: l + i * step, y: head, width: step, height: bottom - head, color: "hover" }); });
      let lastLabel = -1e9;
      m.days.forEach((x, i) => {
        if (x.dow !== 0) return;
        const xx = l + i * step;
        shapes.push(line(xx, head - 4, xx, bottom, "line"));
        if (xx - lastLabel > 84) { shapes.push(text(xx + 3, 2, `${m.weeks.find((wk) => wk.key === x.week)?.label ?? ""} · ${fmtDay(x.d)}`, 9, "ink-faint")); lastLabel = xx; }
      });
      rows.forEach((s, r) => {
        const y = head + r * rowH, cy = y + rowH / 2, isMain = s.id === d.mainId, c = kindTone(s.dom, isMain);
        if (isMain) shapes.push({ kind: "rect", x: 0, y, width, height: rowH, color: TONE.gen, opacity: 0.07 });
        shapes.push(text(0, cy - 7, fit(`${isMain ? "★ " : ""}${s.title}`, labelW - 8, 11), 11, isMain ? "ink" : "ink-soft", "start", isMain ? 600 : undefined));
        shapes.push({ kind: "rect", x: X(s.first), y: cy - 1.1, width: Math.max(1, X(s.last) - X(s.first)), height: 2.2, color: c, opacity: 0.38 });
        for (const [day, v] of s.byDay) shapes.push({ kind: "circle", x: X(day), y: cy, radius: radius(v), color: c, opacity: 0.8 });
        shapes.push(text(width - 4, cy - 7, `${fmtH(s.total)}  (${s.byDay.size}d)`, 10, "ink-muted", "end"));
      });
      let tip;
      const r = hover ? Math.floor((hover.y - head) / rowH) : -1;
      const s = rows[r];
      if (hover && s) {
        const cy = head + r * rowH + rowH / 2;
        const bead = [...s.byDay].find(([day, v]) => Math.hypot(hover.x - X(day), hover.y - cy) <= radius(v) + 2);
        if (bead) {
          shapes.push(outline(X(bead[0]) - radius(bead[1]) - 1, cy - radius(bead[1]) - 1, radius(bead[1]) * 2 + 2, radius(bead[1]) * 2 + 2, "ink", 1));
          tip = { ...hover, label: `${fmtDay(bead[0], true)} · ${shortLabel(s.title, 24)}`, items: [
            { label: "That day", color: kindTone(s.dom, s.id === d.mainId), value: fmtH(bead[1]) },
            { label: "Story total", color: TONE.total, value: fmtH(s.total) },
          ] };
        } else tip = { ...hover, label: s.title, items: [
          { label: "Effort · tokens", color: kindTone(s.dom, s.id === d.mainId), value: `${fmtH(s.total)} · ${fmtTok(s.tok)}` },
          { label: "Active days / span", color: TONE.total, value: `${s.byDay.size} / ${span(s)}d` },
          { label: `${fmtDay(s.first)} → ${fmtDay(s.last)}`, color: TONE.total },
          { label: "Average per active day", color: TONE.total, value: fmtDur(perDay(s)) },
        ] };
      }
      return { shapes, tip };
    }} />}
    {all && live.length > MAX_ROWS && <Note>Showing the first {MAX_ROWS} of {live.length} stories.</Note>}
  </Panel>;
}

type Scale = "sqrt" | "linear" | "log";
const ISO = [50_000, 150_000, 300_000];
const logTicks = (lo: number, hi: number) => {
  const out: number[] = [];
  for (let e = Math.floor(Math.log10(lo)); e <= Math.ceil(Math.log10(hi)); e++) for (const k of [1, 2, 5]) { const v = k * 10 ** e; if (v >= lo && v <= hi) out.push(v); }
  return out;
};

function Leverage({ model: m, d }: Props) {
  const [scale, setScale] = useState<Scale>("sqrt");
  const pts = m.stories.filter((s) => s.total > 0 && s.tok > 0);
  if (!pts.length) return <Panel title="Human hours vs. AI token leverage"><Empty>No tokens recorded on these stories.</Empty></Panel>;
  const maxH = Math.max(...pts.map((s) => s.total / HOUR)) * 1.08, maxT = Math.max(...pts.map((s) => s.tok)) * 1.08;
  const minH = 0.08, minT = 500;
  const maxDays = Math.max(...pts.map((s) => s.byDay.size), 1);
  const f = (v: number, lo: number, hi: number) => scale === "linear" ? v / hi : scale === "sqrt" ? Math.sqrt(Math.max(0, v)) / Math.sqrt(hi)
    : (Math.log(Math.max(v, lo)) - Math.log(lo)) / (Math.log(hi) - Math.log(lo));
  const labelled = new Set([d.mainId, ...pts.slice(0, 5).map((s) => s.id), ...[...pts].sort((a, b) => b.tok - a.tok).slice(0, 3).map((s) => s.id)]);
  return <Panel title="Human hours vs. AI token leverage" note="Bubble size = days touched · dashed lines show constant tokens per hour"
    actions={<Seg options={[{ value: "sqrt", label: "Sqrt" }, { value: "linear", label: "Linear" }, { value: "log", label: "Log" }]} value={scale} onChange={setScale} />}>
    <Plot height={320} label="Hours vs tokens" draw={(width, hover) => {
      const l = 44, r = 12, t = 10, b = 30, w = width - l - r, h = 320 - t - b;
      const X = (hh: number) => l + f(hh, minH, maxH) * w, Y = (tk: number) => t + h - f(tk, minT, maxT) * h;
      const k = Math.min(1, w / 420);
      const shapes: CanvasShape[] = [];
      const xt = scale === "log" ? logTicks(minH * 2, maxH) : Array.from({ length: Math.floor(maxH / niceStep(maxH, 4)) + 1 }, (_, i) => i * niceStep(maxH, 4));
      const yt = scale === "log" ? logTicks(minT * 10, maxT) : Array.from({ length: Math.floor(maxT / niceStep(maxT, 4)) + 1 }, (_, i) => i * niceStep(maxT, 4));
      for (const v of xt) { shapes.push(line(X(v), t, X(v), t + h, "line", 1, 0.7)); shapes.push(text(X(v), t + h + 4, `${v}h`, 9, "ink-faint", "center")); }
      for (const v of yt) { shapes.push(line(l, Y(v), l + w, Y(v), "line", 1, 0.7)); shapes.push(text(l - 4, Y(v) - 6, fmtTok(v), 9, "ink-faint", "end")); }
      shapes.push(text(l + w, t + h + 17, `Story hours (${scale} scale)`, 9, "ink-faint", "end"));
      shapes.push(text(l + 2, t, "AI tokens", 9, "ink-faint"));
      for (const iso of ISO) {
        const seg: [number, number][] = [];
        for (let i = 0; i <= 80; i++) {
          const hh = scale === "log" ? minH * (maxH / minH) ** (i / 80) : (maxH * i) / 80;
          if (iso * hh <= maxT && iso * hh >= (scale === "log" ? minT : 0)) seg.push([X(hh), Y(iso * hh)]);
        }
        for (let i = 0; i + 1 < seg.length; i += 2) shapes.push({ kind: "path", color: "ink-faint", stroke: 1, opacity: 0.6, points: [seg[i], seg[i + 1]] });
        const end = seg.at(-1);
        if (end) shapes.push(text(end[0] - 2, end[1] + 2, `${fmtTok(iso)}/h`, 9, "ink-faint", "end"));
      }
      const rad = (s: StoryStat) => (4.5 + Math.sqrt(s.byDay.size / maxDays) * 12) * Math.max(0.6, k);
      const ordered = [...pts].sort((a, b) => rad(b) - rad(a));
      for (const s of ordered) {
        const isMain = s.id === d.mainId;
        shapes.push({ kind: "circle", x: X(s.total / HOUR), y: Y(s.tok), radius: rad(s), color: kindTone(s.dom, isMain), opacity: isMain ? 0.92 : 0.55 });
        if (isMain) shapes.push({ kind: "circle", x: X(s.total / HOUR), y: Y(s.tok), radius: 1.5, color: "ink" });
      }
      const boxes: { x: number; y: number; w: number }[] = [];
      for (const s of pts.filter((p) => labelled.has(p.id))) {
        const label = fit(s.title, 130, 10), lw = label.length * 5.6;
        let x = X(s.total / HOUR) + rad(s) + 3, y = Y(s.tok) - 6;
        if (x + lw > l + w) x = X(s.total / HOUR) - rad(s) - 3 - lw;
        for (let tries = 0; tries < 4 && boxes.some((bx) => Math.abs(bx.y - y) < 12 && x < bx.x + bx.w && bx.x < x + lw); tries++) y += 12;
        boxes.push({ x, y, w: lw });
        shapes.push(text(x, y, label, 10, s.id === d.mainId ? "ink" : "ink-soft", "start", s.id === d.mainId ? 600 : undefined));
      }
      let tip;
      if (hover) {
        const near = [...ordered].reverse().find((s) => Math.hypot(hover.x - X(s.total / HOUR), hover.y - Y(s.tok)) <= rad(s) + 2);
        if (near) tip = { ...hover, label: near.title, items: [
          { label: "Hours · days", color: kindTone(near.dom, near.id === d.mainId), value: `${fmtH(near.total)} · ${near.byDay.size}d` },
          { label: "Tokens", color: TONE.total, value: fmtTok(near.tok) },
          { label: "Tokens per hour", color: TONE.total, value: fmtTok(near.tok / (near.total / HOUR)) },
          { label: KIND_LABEL[near.dom], color: TONE[near.dom] },
        ] };
      }
      return { shapes, tip };
    }} />
  </Panel>;
}

function Collisions({ model: m, d }: Props) {
  const [mode, setMode] = useState<"days" | "switches">("days");
  const [pick, setPick] = useState<[number, number] | null>(null);
  const top = [m.main, ...m.stories.filter((s) => s.id !== d.mainId)].filter((s): s is StoryStat => !!s).slice(0, 10);
  const n = top.length;
  const val = (i: number, j: number) => i === j ? top[i].byDay.size : mode === "days" ? shared(top[i], top[j]).length : m.switchPairs(top[i].id, top[j].id);
  let maxOff = 1;
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) if (i !== j) maxOff = Math.max(maxOff, val(i, j));
  const sel = pick && top[pick[0]] && top[pick[1]] ? { a: top[pick[0]], b: top[pick[1]] } : null;
  return <Panel title={`Story collision matrix (top ${n})`} note="How often major stories share a workday or directly switch between one another · click a cell"
    actions={<Seg options={[{ value: "days", label: "Shared days" }, { value: "switches", label: "Direct switches" }]} value={mode} onChange={setMode} />}>
    {n < 2 ? <Empty>Fewer than two stories.</Empty> : <Plot height={20 + n * 28} label="Story collision matrix" draw={(width, hover) => {
      const labelW = Math.min(170, width * 0.4), cs = Math.min(40, (width - labelW - 4) / n), top0 = 18, ch = 26;
      const shapes: CanvasShape[] = [];
      top.forEach((s, i) => {
        shapes.push(text(labelW + i * cs + cs / 2, 2, String(i + 1), 9, "ink-faint", "center", 600));
        shapes.push(text(0, top0 + i * (ch + 2) + ch / 2 - 6, fit(`${i + 1} ${s.id === d.mainId ? "★ " : ""}${s.title}`, labelW - 6, 10), 10, s.id === d.mainId ? "ink" : "ink-soft"));
        for (let j = 0; j < n; j++) {
          const x = labelW + j * cs + 1, y = top0 + i * (ch + 2), v = val(i, j), cw = cs - 2;
          if (i === j) { shapes.push({ kind: "rect", x, y, width: cw, height: ch, radius: 3, color: "card" }); shapes.push(text(x + cw / 2, y + ch / 2 - 6, String(v), 10, "ink-muted", "center")); continue; }
          const ratio = v / maxOff, involvesMain = top[i].id === d.mainId || top[j].id === d.mainId;
          shapes.push({ kind: "rect", x, y, width: cw, height: ch, radius: 3, color: "line", opacity: 0.6 });
          if (v > 0) shapes.push({ kind: "rect", x, y, width: cw, height: ch, radius: 3, color: involvesMain ? TONE.gen : TONE.overlap, opacity: 0.14 + 0.78 * ratio });
          if (v > 0 && cw > 16) shapes.push(text(x + cw / 2, y + ch / 2 - 6, String(v), 10, ratio > 0.52 ? "white" : "ink-soft", "center"));
          if (pick && ((pick[0] === i && pick[1] === j) || (pick[0] === j && pick[1] === i))) shapes.push(outline(x, y, cw, ch, "ink", 1.5));
        }
      });
      const at = (p: { x: number; y: number }) => {
        const i = Math.floor((p.y - top0) / (ch + 2)), j = Math.floor((p.x - labelW) / cs);
        return i >= 0 && i < n && j >= 0 && j < n ? [i, j] as [number, number] : null;
      };
      const c = hover && at(hover);
      const tip = hover && c ? (c[0] === c[1]
        ? { ...hover, label: top[c[0]].title, items: [{ label: "Active days", color: TONE.total, value: String(top[c[0]].byDay.size) }, { label: "Blocks", color: TONE.total, value: String(top[c[0]].blocks) }] }
        : { ...hover, label: `${shortLabel(top[c[0]].title, 18)} ↔ ${shortLabel(top[c[1]].title, 18)}`, items: [
          { label: "Shared days", color: TONE.overlap, value: String(shared(top[c[0]], top[c[1]]).length) },
          { label: "Direct switches", color: TONE.overlap, value: String(m.switchPairs(top[c[0]].id, top[c[1]].id)) },
        ] }) : undefined;
      return { shapes, tip, pick: (p) => { const q = at(p); if (q && q[0] !== q[1]) setPick(q); } };
    }} />}
    {sel ? <div className="flex flex-row flex-wrap items-center gap-1.5 text-[11.5px] text-ink-soft">
      <span className="font-medium">{shortLabel(sel.a.title, 30)} ↔ {shortLabel(sel.b.title, 30)}</span>
      <Chip>{shared(sel.a, sel.b).length} shared days</Chip>
      <Chip>{m.switchPairs(sel.a.id, sel.b.id)} direct switches</Chip>
      {shared(sel.a, sel.b).slice(-40).map((day) => <Chip key={day} color={TONE.overlap}>{fmtDay(day)}</Chip>)}
    </div> : <Note>Click a coloured cell to see the dates two stories collided.</Note>}
  </Panel>;
}
