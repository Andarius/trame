// Deep dive 01 · Time portfolio: treemap, Pareto curve, kind split and the story & card ledger.
import { useMemo, useState } from "react";
import { pareto, squarify } from "./deep-calc";
import { type Derived, dashed, fit, Head, line, outline, Plot, text } from "./deep-ui";
import {
  Bar, Chip, Cols, Dot, Empty, fmtDur, fmtH, fmtPct, fmtTok, Kpi, KpiRow, KIND_LABEL, kindTone, Note, Panel, Question, Seg, TONE,
  type CanvasShape, type ViewProps,
} from "./kit";
import { HOUR, KINDS, type Kind, type StoryStat } from "./model";

type Props = ViewProps & { d: Derived };

export function Portfolio(props: Props) {
  const { model: m, wide, mainTitle, d } = props;
  const [selected, setSelected] = useState<string | null | undefined>(undefined);
  const chosen = selected === undefined ? d.mainId : selected;
  const main = m.main;
  const top3 = m.stories.slice(0, 3).reduce((n, s) => n + s.total, 0);
  const micro = m.stories.filter((s) => s.total < 2 * HOUR).length;
  const kindSum = m.all.focus + m.all.demand + m.all.untagged;
  return <div className="flex flex-col gap-3">
    <Question title="Where did my time actually go across stories, work kinds, and the long tail?" />
    <KpiRow wide={wide}>
      <Kpi label="Wall-clock total" value={fmtH(m.all.total)} note={`vs ${fmtH(d.storySum)} summed (${(d.storySum / (m.all.total || 1)).toFixed(2)}× parallel)`} />
      <Kpi label={mainTitle} tone={TONE.gen} value={main ? fmtH(main.total) : "—"}
        note={main ? `${fmtPct(main.total / (d.storySum || 1))} of summed · ${main.byDay.size} days (${fmtDur(main.total / (main.byDay.size || 1))}/day)` : undefined} />
      <Kpi label="Top-3 concentration" value={fmtPct(top3 / (d.storySum || 1))} note={`${m.stories.length} stories · ${micro} micro-stories (<2h)`} />
      <Kpi label="Untagged share" value={fmtPct(m.all.untagged / (kindSum || 1))}
        note={`Focus ${fmtH(m.all.focus)} · Demand ${fmtH(m.all.demand)} · Untagged ${fmtH(m.all.untagged)}`} />
    </KpiRow>
    <Cols wide={wide} ratios={[1.55, 1]}>
      <Treemap {...props} selected={chosen} onSelect={setSelected} />
      <div className="flex flex-col gap-3">
        <Pareto {...props} />
        <KindSplit {...props} />
      </div>
    </Cols>
    <Ledger {...props} selected={chosen} onSelect={setSelected} />
  </div>;
}

function Treemap({ model: m, wide, mainTitle, d, selected, onSelect }: Props & { selected: string | null; onSelect: (id: string) => void }) {
  const [metric, setMetric] = useState<"hours" | "tokens">("hours");
  const [colour, setColour] = useState<"kind" | "main">("kind");
  const value = (s: StoryStat) => metric === "hours" ? s.total : s.tok;
  const sum = m.stories.reduce((n, s) => n + value(s), 0);
  const legend = colour === "kind"
    ? [{ label: `${mainTitle} (main)`, color: TONE.gen }, ...KINDS.map((k) => ({ label: `${KIND_LABEL[k]}-dominant`, color: TONE[k] }))]
    : [{ label: mainTitle, color: TONE.gen }, { label: "Other stories, by hours", color: TONE.untagged }];
  return <Panel title="Story portfolio treemap" note="Area proportional to story share · click a tile to inspect its cards"
    actions={<>
      <Seg options={[{ value: "hours", label: "Hours" }, { value: "tokens", label: "AI tokens" }]} value={metric} onChange={setMetric} />
      <Seg options={[{ value: "kind", label: "Work kind" }, { value: "main", label: "Main focus" }]} value={colour} onChange={setColour} />
    </>}>
    <div className="flex flex-row flex-wrap gap-x-3 gap-y-1 text-[11px] text-ink-muted">
      {legend.map((l) => <div key={l.label} className="flex flex-row items-center gap-1.5"><Dot color={l.color} />{l.label}</div>)}
    </div>
    {sum <= 0 ? <Empty>No {metric === "tokens" ? "tokens" : "time"} recorded on stories.</Empty>
      : <Plot height={wide ? 430 : 320} label="Story treemap" draw={(width, hover) => {
        const height = wide ? 430 : 320;
        const tiles = squarify(m.stories.map((s) => ({ item: s, value: value(s) })), { x: 0, y: 0, w: width, h: height });
        const shapes: CanvasShape[] = [];
        for (const t of tiles) {
          const s = t.item, isMain = s.id === d.mainId;
          const fill = colour === "kind" ? kindTone(s.dom, isMain) : isMain ? TONE.gen : TONE.untagged;
          const opacity = colour === "kind" || isMain ? 0.85 : s.total >= 10 * HOUR ? 0.85 : s.total >= 4 * HOUR ? 0.6 : 0.38;
          shapes.push({ kind: "rect", x: t.x + 1, y: t.y + 1, width: Math.max(0, t.w - 2), height: Math.max(0, t.h - 2), radius: 3, color: fill, opacity });
          if (s.id === selected) shapes.push(outline(t.x + 1.5, t.y + 1.5, t.w - 3, t.h - 3, "ink", 2));
          if (t.w > 62 && t.h > 30) {
            shapes.push(text(t.x + 6, t.y + 5, fit(s.title, t.w - 12, 11), 11, "white", "start", 600));
            if (t.h > 46) shapes.push(text(t.x + 6, t.y + 21, fit(`${metric === "hours" ? fmtH(s.total) : fmtTok(s.tok)} · ${fmtPct(value(s) / sum)}`, t.w - 12), 10, "white"));
            if (isMain && t.h > 90) shapes.push(text(t.x + 6, t.y + t.h - 18, fit(`★ MAIN · ${s.byDay.size}d`, t.w - 12), 10, "white", "start", 600));
          }
        }
        const hit = (p: { x: number; y: number }) => tiles.find((t) => p.x >= t.x && p.x < t.x + t.w && p.y >= t.y && p.y < t.y + t.h);
        const h = hover && hit(hover);
        const tip = h ? {
          ...hover!, label: h.item.title, items: [
            { label: "Hours", color: TONE.total, value: `${fmtH(h.item.total)} · ${fmtPct(h.item.total / (d.storySum || 1))}` },
            { label: `${h.item.byDay.size} days`, color: TONE.total, value: `${fmtDur(h.item.total / (h.item.byDay.size || 1))}/day` },
            { label: "Tokens", color: TONE.total, value: `${fmtTok(h.item.tok)} · ${fmtTok(h.item.tok / Math.max(h.item.total / HOUR, 1e-9))}/h` },
            { label: `${KIND_LABEL[h.item.dom]} · ${h.item.cards.length} cards`, color: kindTone(h.item.dom, h.item.id === d.mainId) },
          ],
        } : undefined;
        return { shapes, tip, pick: (p) => { const t = hit(p); if (t) onSelect(t.item.id); } };
      }} />}
  </Panel>;
}

function Pareto({ model: m }: Props) {
  const p = useMemo(() => pareto(m.stories.map((s) => s.total)), [m]);
  const n = p.sorted.length;
  if (!n) return <Panel title="Pareto concentration curve"><Empty>No story time.</Empty></Panel>;
  return <Panel title="Pareto concentration curve" note="Cumulative share of summed effort from largest story to tail">
    <Plot height={190} label="Pareto curve" draw={(width, hover) => {
      const l = 34, r = 10, t = 8, b = 20, w = width - l - r, h = 190 - t - b;
      const X = (i: number) => l + (n > 1 ? (i / (n - 1)) * w : w / 2), Y = (c: number) => t + (1 - c) * h;
      const shapes: CanvasShape[] = [];
      for (const q of [0, 0.25, 0.5, 0.75, 1]) { shapes.push(line(l, Y(q), l + w, Y(q))); shapes.push(text(l - 4, Y(q) - 6, `${q * 100}%`, 9, "ink-faint", "end")); }
      shapes.push(...dashed(l, Y(0.8), l + w, Y(0.8), "ink-faint"));
      const pts = p.cum.map((c, i) => [X(i), Y(c)] as [number, number]);
      shapes.push({ kind: "path", color: TONE.gen, opacity: 0.12, points: [[X(0), Y(0)], ...pts, [X(n - 1), Y(0)]] });
      shapes.push({ kind: "path", color: TONE.gen, stroke: 2, points: pts });
      pts.slice(0, 5).forEach(([x, y]) => shapes.push({ kind: "circle", x, y, radius: 2.5, color: TONE.gen }));
      for (const [rank, q] of [[p.half, 0.5], [p.most, 0.8]] as const) {
        const x = X(rank - 1), y = Y(p.cum[rank - 1]);
        shapes.push(...dashed(x, y, x, Y(0), "ink-faint"));
        shapes.push({ kind: "circle", x, y, radius: 3.5, color: "ink" });
        shapes.push(text(x + 5, y + 2, `${q * 100}% in ${rank}`, 10, "ink-soft", "start", 600));
      }
      const every = Math.max(1, Math.ceil(n / 6));
      for (let i = 0; i < n; i += every) shapes.push(text(X(i), t + h + 6, `#${i + 1}`, 9, "ink-faint", "center"));
      let tip;
      if (hover && hover.x >= l - 4) {
        const i = Math.max(0, Math.min(n - 1, Math.round(((hover.x - l) / w) * (n - 1))));
        const s = m.stories.filter((x) => x.total > 0)[i];
        shapes.push({ kind: "circle", x: X(i), y: Y(p.cum[i]), radius: 3.5, color: TONE.gen });
        tip = { ...hover, label: `#${i + 1} ${s?.title ?? ""}`, items: [
          { label: "Hours", color: TONE.gen, value: fmtH(p.sorted[i]) },
          { label: "Share", color: TONE.total, value: fmtPct(p.sorted[i] / (p.sorted.reduce((a, v) => a + v, 0) || 1)) },
          { label: "Cumulative", color: TONE.total, value: fmtPct(p.cum[i]) },
        ] };
      }
      return { shapes, tip };
    }} />
    <div className="flex flex-row flex-wrap gap-1.5">
      <Chip>50% of effort: {p.half} stories</Chip>
      <Chip>80% of effort: {p.most} of {n}</Chip>
      <Chip>Tail (last 20%): {n - p.most} stories</Chip>
    </div>
  </Panel>;
}

function KindSplit({ model: m, d }: Props) {
  const kinds = KINDS.map((k) => ({ k, v: m.all[k] }));
  const sum = kinds.reduce((n, x) => n + x.v, 0) || 1;
  const extra = Math.max(0, d.storySum - m.all.total);
  const scale = Math.max(d.storySum, m.all.total) || 1;
  return <Panel title="Work-kind split & concurrency gap" note="Classification balance and parallel overlap (summed vs wall-clock)">
    <span className="text-[11.5px] text-ink-soft">Kind classification ({fmtH(sum)} across kinds; kinds overlap)</span>
    <div className="flex h-5 flex-row overflow-hidden rounded-md">
      {kinds.map(({ k, v }) => v > 0 && <div key={k} className="flex h-full flex-row items-center justify-center" style={{ width: `${(v / sum) * 100}%`, backgroundColor: TONE[k] }} title={`${KIND_LABEL[k]} ${fmtH(v)}`}>
        {v / sum > 0.12 && <span className="text-[10px] font-semibold text-white">{fmtPct(v / sum, 0)}</span>}
      </div>)}
    </div>
    <div className="flex flex-row flex-wrap gap-x-3 text-[11px] text-ink-muted">
      {kinds.map(({ k, v }) => <div key={k} className="flex flex-row items-center gap-1.5"><Dot color={TONE[k]} />{KIND_LABEL[k]}: <span className="font-medium text-ink-soft">{fmtH(v)}</span></div>)}
    </div>
    <span className="pt-1 text-[11.5px] text-ink-soft">Parallelism bridge · +{fmtH(extra)} overlapping effort</span>
    <div className="flex flex-col gap-1">
      <div className="flex h-5 flex-row items-center rounded-md bg-ink px-2" style={{ width: `${(m.all.total / scale) * 100}%` }}>
        <span className="truncate text-[10px] font-semibold text-panel">Wall-clock {fmtH(m.all.total)}</span>
      </div>
      <div className="flex h-5 flex-row overflow-hidden rounded-md">
        <div className="flex h-full flex-row items-center bg-hover px-2" style={{ width: `${(Math.min(m.all.total, d.storySum) / scale) * 100}%` }}>
          <span className="truncate text-[10px] font-semibold text-ink-soft">Summed {fmtH(d.storySum)}</span>
        </div>
        {extra > 0 && <div className="flex h-full flex-row items-center justify-center" style={{ width: `${(extra / scale) * 100}%`, backgroundColor: TONE.overlap }}>
          {extra / scale > 0.1 && <span className="text-[10px] font-semibold text-white">+{fmtH(extra)}</span>}
        </div>}
      </div>
    </div>
  </Panel>;
}

type SortKey = "story" | "kind" | "hours" | "share" | "days" | "perDay" | "tok" | "tokH" | "cards";
const PAGE = 40;

function Ledger({ model: m, wide, d, onOpenSession, selected, onSelect }: Props & { selected: string | null; onSelect: (id: string | null) => void }) {
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<"all" | Kind>("all");
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "hours", desc: true });
  const [all, setAll] = useState(false);
  const max = m.stories[0]?.total || 1;
  const cols: { key: SortKey; label: string; w: string; v: (s: StoryStat) => number | string; show: boolean }[] = [
    { key: "story", label: "STORY", w: "min-w-0 flex-1", v: (s) => s.title.toLowerCase(), show: true },
    { key: "kind", label: "KIND", w: "w-[74px]", v: (s) => s.dom, show: true },
    { key: "hours", label: "HOURS", w: "w-[92px]", v: (s) => s.total, show: true },
    { key: "share", label: "SHARE", w: "w-[52px]", v: (s) => s.total, show: wide },
    { key: "days", label: "DAYS", w: "w-[40px]", v: (s) => s.byDay.size, show: true },
    { key: "perDay", label: "H / DAY", w: "w-[58px]", v: (s) => s.total / (s.byDay.size || 1), show: wide },
    { key: "tok", label: "TOKENS", w: "w-[58px]", v: (s) => s.tok, show: true },
    { key: "tokH", label: "TOK / H", w: "w-[54px]", v: (s) => s.tok / Math.max(s.total / HOUR, 1e-9), show: wide },
    { key: "cards", label: "CARDS", w: "w-[44px]", v: (s) => s.cards.length, show: wide },
  ];
  const shown = cols.filter((c) => c.show);
  const rows = (() => {
    const q = query.trim().toLowerCase();
    const col = cols.find((c) => c.key === sort.key)!;
    return m.stories
      .filter((s) => kind === "all" || s.dom === kind)
      .filter((s) => !q || s.title.toLowerCase().includes(q) || s.cards.some((c) => c.title.toLowerCase().includes(q)))
      .sort((a, b) => { const x = col.v(a), y = col.v(b); const c = x < y ? -1 : x > y ? 1 : 0; return sort.desc ? -c : c; });
  })();
  const story = selected ? m.stories.find((s) => s.id === selected) : undefined;
  const cell = (s: StoryStat, key: SortKey) => {
    switch (key) {
      case "story": return <span className="truncate font-medium text-ink">{s.id === d.mainId ? "★ " : ""}{s.title}</span>;
      case "kind": return <Chip color={kindTone(s.dom, s.id === d.mainId)}>{s.id === d.mainId ? "★ main" : s.dom}</Chip>;
      case "hours": return <div className="flex flex-col gap-0.5"><span className="text-right">{fmtH(s.total)}</span><Bar ratio={s.total / max} height="h-1" color={kindTone(s.dom, s.id === d.mainId)} /></div>;
      case "share": return fmtPct(s.total / (d.storySum || 1));
      case "days": return s.byDay.size;
      case "perDay": return fmtDur(s.total / (s.byDay.size || 1));
      case "tok": return fmtTok(s.tok);
      case "tokH": return fmtTok(s.tok / Math.max(s.total / HOUR, 1e-9));
      case "cards": return s.cards.length;
    }
  };
  return <Panel title="Story & card ledger" note="Click a story row to inspect every card inside it"
    actions={<>
      <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter stories or cards…"
        className="w-[200px] min-w-0 rounded-md border border-chipline bg-transparent px-2.5 py-1 text-xs text-ink outline-none placeholder:text-ink-faint focus:border-copper/60" />
      <Seg options={[{ value: "all", label: "All" }, ...KINDS.map((k) => ({ value: k, label: KIND_LABEL[k] }))]} value={kind} onChange={setKind} />
    </>}>
    {story && <div className="flex flex-col gap-2 rounded-lg border border-line bg-hover/40 p-3">
      <div className="flex flex-row flex-wrap items-center gap-2">
        <Dot color={kindTone(story.dom, story.id === d.mainId)} />
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold">{story.id === d.mainId ? "★ " : ""}{story.title}</span>
        <span className="text-[11px] text-ink-muted">{fmtH(story.total)} · {story.byDay.size}d · {fmtTok(story.tok)} tokens · {story.cards.length} cards</span>
        <button type="button" onClick={() => onSelect(null)} className="rounded-md border border-chipline px-2 py-0.5 text-[11px] text-ink-muted hover:bg-hover">Close inspector</button>
      </div>
      {story.cards.map((c) => <button key={c.id} type="button" onClick={() => onOpenSession(c.id)} className="flex flex-col gap-1 rounded px-1 py-0.5 text-left hover:bg-hover">
        <div className="flex flex-row items-center gap-2 text-[12px]">
          <Chip color={TONE[c.kind]}>{c.kind}</Chip>
          <span className="min-w-0 flex-1 truncate text-ink-soft">{c.title}</span>
          <span className="shrink-0 text-[11px] text-ink-muted">{fmtH(c.total)} · {c.days.size}d · {fmtTok(c.tok)} tok</span>
        </div>
        <Bar ratio={c.total / (story.cards[0]?.total || 1)} height="h-1.5" color={kindTone(c.kind, story.id === d.mainId)} />
      </button>)}
    </div>}
    <div className="flex flex-col">
      <div className="flex flex-row items-center gap-2 border-b border-line px-1 pb-1.5">
        {shown.map((c) => <button key={c.key} type="button" className={`${c.w} shrink-0 text-left`}
          onClick={() => setSort((s) => s.key === c.key ? { key: c.key, desc: !s.desc } : { key: c.key, desc: c.key !== "story" && c.key !== "kind" })}>
          <Head className={sort.key === c.key ? "text-ink-soft" : ""}>{c.label}{sort.key === c.key ? (sort.desc ? " ↓" : " ↑") : ""}</Head>
        </button>)}
      </div>
      {rows.slice(0, all ? rows.length : PAGE).map((s) => <button key={s.id} type="button" onClick={() => onSelect(s.id)}
        className={`flex flex-row items-center gap-2 border-b border-line-soft px-1 py-1.5 text-left text-[12px] text-ink-soft hover:bg-hover ${s.id === selected ? "bg-hover" : ""}`}>
        {shown.map((c) => <div key={c.key} className={`${c.w} flex shrink-0 flex-row ${c.key === "story" ? "min-w-0" : ""}`}>{cell(s, c.key)}</div>)}
      </button>)}
      {!rows.length && <Empty>No matching story or card.</Empty>}
    </div>
    {rows.length > PAGE && <button type="button" onClick={() => setAll((x) => !x)} className="self-start text-[11.5px] text-ink-muted hover:text-ink-soft">
      {all ? `Show top ${PAGE}` : `Show all ${rows.length} stories`}
    </button>}
    <Note>Hours are union time per story: overlapping blocks of one story count once. Share is of {fmtH(d.storySum)} summed story time.</Note>
  </Panel>;
}
