// Insights → Time → Overview: the Story explorer, Fragmentation and Work rhythm sub-tabs.
import { useRef, useState } from "react";
import { pointerPosition } from "../../charts/CanvasPlot";
import { pill } from "../../modals/modal-ui";
import { Bar, CanvasPlot, type CanvasShape, Cols, Dot, Empty, fmtDay, fmtDur, fmtH, fmtPct, LABEL, Note, Panel, PANEL, Question, Seg, Stack, TONE, WEEKDAYS } from "./kit";
import { addDays, type Day, dayStart, HOUR, localDay, type Totals } from "./model";
import { type Ctx, isMain, KeyRow, LinkButton, Metric, plural, StoryRows, storyDays, storyTone } from "./overview-kit";
import { dialHour, dialPoint, median, type Rect, runBins, sector, splitTreemap, wrapText } from "./overview-lib";

const WEEKDAY_LONG = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const PAGE = 10;
const hit = (rects: readonly (Rect | null)[], x: number, y: number) =>
  rects.findIndex((r) => r && x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height);

// Story explorer

export function Explorer({ ctx }: { ctx: Ctx }) {
  const { model } = ctx;
  const summed = model.stories.reduce((n, s) => n + s.total, 0);
  const top3 = model.stories.slice(0, 3).reduce((n, s) => n + s.total, 0);
  return <div className="flex flex-col gap-3">
    <Question title="Which stories and cards took the most time?">
      {`The top three stories accounted for ${fmtH(top3)} of ${fmtH(summed)} summed story hours. Overlap brings active time to ${fmtH(model.all.total)}.`}
    </Question>
    <Panel title="Story size" note={`${plural(model.stories.length, "story")} · ${plural(model.cards.length, "card")}`}>
      <Treemap ctx={ctx} />
      <Note>Each tile is a story's share of summed story hours. Select a tile or a row below for its cards.</Note>
    </Panel>
    {ctx.detail("map")}
    <AllStories ctx={ctx} />
    {ctx.detail("all")}
  </div>;
}

function Treemap({ ctx }: { ctx: Ctx }) {
  const { model, wide } = ctx;
  const tiles = useRef<(Rect | null)[]>([]);
  const height = wide ? 360 : 280;
  return <div onClick={(event) => {
    const p = pointerPosition(event);
    const i = hit(tiles.current, p.x, p.y);
    if (i >= 0) ctx.pick(model.stories[i].id, "map");
  }}>
    <CanvasPlot height={height} label="Stories by time" draw={(width, hover) => {
      const shapes: CanvasShape[] = [];
      const rects = splitTreemap(model.stories.map((s) => s.total), { x: 0, y: 0, width, height });
      tiles.current = rects;
      const over = hover ? hit(rects, hover.x, hover.y) : -1;
      rects.forEach((r, i) => {
        if (!r) return;
        const s = model.stories[i];
        const color = storyTone(model, s);
        const x = r.x + 1.5, y = r.y + 1.5, w = Math.max(1, r.width - 3), h = Math.max(1, r.height - 3);
        shapes.push({ kind: "rect", x, y, width: w, height: h, radius: Math.min(5, h * 0.13), color, opacity: i < 3 ? 0.3 : i < 10 ? 0.22 : 0.1 + 0.04 * (i % 3) });
        shapes.push({ kind: "path", points: [[x, y], [x + w, y], [x + w, y + h], [x, y + h], [x, y]], stroke: i === over ? 2 : 1, color, opacity: i === over ? 1 : i < 3 ? 0.85 : 0.4 });
        if (w <= 54 || h <= 44) return;
        const size = i < 3 && w > 140 ? 14 : w < 85 ? 10.5 : 12;
        const pad = w < 95 ? 6 : 10;
        const lines = wrapText(s.title, Math.max(4, Math.floor((w - 2 * pad) / (size * 0.56))), Math.max(1, Math.floor((h - 16 - size * 1.3) / (size * 1.28))));
        lines.forEach((line, k) => shapes.push({ kind: "text", x: x + pad, y: y + 6 + k * size * 1.28, text: line, size, color: "ink" }));
        shapes.push({ kind: "text", x: x + pad, y: y + 8 + lines.length * size * 1.28, text: fmtH(s.total), size: size - 1, weight: 600, color: "ink-soft" });
      });
      const s = model.stories[over];
      const tip = hover && s ? { ...hover, label: s.title, items: [
        { label: "Time", value: fmtH(s.total), color: storyTone(model, s) },
        { label: "Days", value: String(storyDays(s)), color: "ink-faint" },
        { label: "Cards", value: String(s.cards.length), color: "ink-faint" },
      ] } : undefined;
      return { shapes, tip };
    }} />
  </div>;
}

type Sort = "hours" | "days" | "alpha";

function AllStories({ ctx }: { ctx: Ctx }) {
  const { model } = ctx;
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<Sort>("hours");
  const [page, setPage] = useState(0);
  const q = query.trim().toLowerCase();
  const matches = model.stories.filter((s) => !q || s.title.toLowerCase().includes(q) || s.cards.some((c) => c.title.toLowerCase().includes(q)));
  if (sort === "days") matches.sort((a, b) => storyDays(b) - storyDays(a));
  if (sort === "alpha") matches.sort((a, b) => a.title.localeCompare(b.title));
  const pages = Math.max(1, Math.ceil(matches.length / PAGE));
  const at = Math.min(page, pages - 1);
  const from = at * PAGE;
  return <Panel title="All stories" actions={<>
    <input value={query} onChange={(e) => { setQuery(e.target.value); setPage(0); }} placeholder="Find a story or card" aria-label="Find a story or card" className={`${pill} w-[190px]`} />
    <Seg options={[{ value: "hours", label: "Most time" }, { value: "days", label: "Most days" }, { value: "alpha", label: "Name A–Z" }]} value={sort} onChange={(v) => { setSort(v); setPage(0); }} />
  </>}>
    {matches.length ? <StoryRows ctx={ctx} list={matches.slice(from, from + PAGE)} offset={from} at="all" /> : <Empty>No matching story or card.</Empty>}
    <div className="flex flex-row items-center justify-between gap-2 text-[11.5px] text-ink-muted">
      <span>{matches.length ? `${from + 1}–${Math.min(from + PAGE, matches.length)} of ${plural(matches.length, "story")}` : ""}</span>
      <div className="flex flex-row gap-1">
        <button type="button" disabled={at === 0} onClick={() => setPage(at - 1)} className={`${pill} disabled:opacity-40`}>‹ Previous</button>
        <button type="button" disabled={at >= pages - 1} onClick={() => setPage(at + 1)} className={`${pill} disabled:opacity-40`}>Next ›</button>
      </div>
    </div>
    <Note>Share is measured against {fmtH(model.all.total)} of active time. One minute can belong to several stories.</Note>
  </Panel>;
}

// Fragmentation

type Load = "stories" | "blocks" | "solo";
const LOAD_NOTE: Record<Load, string> = { stories: "Distinct stories per day", blocks: "Blocks touching each day", solo: "Hours with one story active" };
const loadOf = (d: Day, key: Load) => key === "stories" ? d.stories.size : key === "blocks" ? d.blocks : d.t.solo / HOUR;
const longestRun = (d: Day) => Math.max(0, ...d.runs.map((r) => r.b - r.a));

export function Fragmentation({ ctx }: { ctx: Ctx }) {
  const { model, wide } = ctx;
  const typical = median(model.activeDays.map((d) => d.stories.size));
  const runs = model.runs.map((r) => r.b - r.a);
  const busiest = model.activeDays.reduce<Day | null>((a, b) => !a || b.t.total > a.t.total ? b : a, null) ?? model.days[0];
  const [picked, setPicked] = useState<string | null>(null);
  const day = model.days.find((d) => d.d === picked) ?? busiest;
  const bins = runBins(runs);
  return <div className="flex flex-col gap-3">
    <Question title="How fragmented were my days?">
      {`A typical active day touched ${plural(Math.round(typical * 10) / 10, "story")}. The median stretch with just one story active was ${fmtDur(median(runs))}.`}
    </Question>
    <Cols wide={wide}>
      <DailyLoad ctx={ctx} day={day} onPick={setPicked} />
      <SelectedDay ctx={ctx} day={day} onPick={setPicked} />
    </Cols>
    {ctx.detail("day")}
    <Panel title="Single-story stretches" note="A stretch ends at a gap, a change of story, an overlap with another story or local midnight. Each block runs 10 minutes past its last event.">
      <div className={`grid gap-3 ${wide ? "grid-cols-4" : "grid-cols-2"}`}>
        {bins.map((b, i) => <div key={b.label} className="flex flex-col gap-1 rounded-lg border border-line-soft p-3">
          <div className="flex flex-row items-center gap-1.5"><Dot color={["line", "ink-faint", "ink-muted", "ink"][i]} /><span className="text-[11px] text-ink-muted">{b.label}</span></div>
          <Metric value={b.count} note={fmtPct(b.count / (runs.length || 1))} label={b.count === 1 ? "stretch" : "stretches"} />
        </div>)}
      </div>
    </Panel>
  </div>;
}

function DailyLoad({ ctx, day, onPick }: { ctx: Ctx; day: Day; onPick: (d: string) => void }) {
  const { model } = ctx;
  const [key, setKey] = useState<Load>("stories");
  const max = Math.max(0, ...model.days.map((d) => loadOf(d, key)));
  const tone = key === "solo" ? TONE.gen : TONE.total;
  const level = (v: number) => v ? 0.12 + 0.6 * Math.sqrt(v / (max || 1)) : 0;
  const text = (d: Day) => key === "solo" ? (d.t.solo / HOUR).toFixed(1) : String(loadOf(d, key));
  const burstDay = model.burst ? localDay(model.burst.at) : null;
  return <Panel title="Daily load" className="h-full"
    actions={<Seg options={[{ value: "stories", label: "Stories" }, { value: "blocks", label: "Blocks" }, { value: "solo", label: "Solo time" }]} value={key} onChange={setKey} />}>
    {model.weeks.length <= 10
      ? <div className="grid grid-cols-7 gap-1">
        {WEEKDAYS.map((w) => <span key={w} className="text-center text-[10.5px] text-ink-faint">{w}</span>)}
        {model.weeks.flatMap((w) => Array.from({ length: 7 }, (_, dow) => {
          const d = w.days.find((x) => x.dow === dow);
          if (!d) return <div key={`${w.key}-${dow}`} />;
          const v = loadOf(d, key);
          const first = d.d.endsWith("-01") || d === model.days[0];
          return <button key={d.d} type="button" onClick={() => onPick(d.d)} title={`${fmtDay(d.d, true)} · ${text(d)} ${key === "solo" ? "h on one story" : key}`}
            className={`relative flex h-[44px] flex-col justify-between overflow-hidden rounded-md border px-1.5 py-1 text-left ${d.d === day.d ? "border-ink" : "border-transparent"} ${v ? "" : "bg-hover"}`}>
            {v > 0 && <div className="absolute inset-0" style={{ backgroundColor: tone, opacity: level(v) }} />}
            <span className="text-[10px] text-ink-muted">{d.d === burstDay ? "! " : ""}{first ? fmtDay(d.d) : Number(d.d.slice(8))}</span>
            <span className="text-[12.5px] font-semibold">{v ? text(d) : ""}</span>
          </button>;
        }))}
      </div>
      : <LongCalendar ctx={ctx} day={day} onPick={onPick} value={(d) => loadOf(d, key)} tone={tone} level={level} text={text} />}
    <div className="flex flex-row flex-wrap items-center justify-between gap-2">
      <Note>{LOAD_NOTE[key]}</Note>
      <div className="flex flex-row items-center gap-1 text-[10.5px] text-ink-faint">
        <span>Less</span>
        {[0, 0.25, 0.5, 0.75, 1].map((f) => <div key={f} className="relative size-2.5 overflow-hidden rounded-sm bg-hover">
          {f > 0 && <div className="absolute inset-0" style={{ backgroundColor: tone, opacity: level(f * (max || 1)) }} />}
        </div>)}
        <span>More</span>
      </div>
    </div>
    {model.burst && burstDay && <div className="flex flex-row flex-wrap items-center gap-1 rounded-md border border-line-soft px-2 py-1.5 text-[11.5px] text-ink-soft">
      <span className="text-wait">⚠</span>
      <LinkButton onClick={() => onPick(burstDay)}>{fmtDay(burstDay, true)}</LinkButton>
      <span>{`had ${model.burst.size} blocks starting at ${new Date(model.burst.at).toTimeString().slice(0, 5)}. Simultaneous starts can inflate story counts; they don't show task switches.`}</span>
    </div>}
  </Panel>;
}

// a weeks × weekdays grid for long periods, one column per week
function LongCalendar({ ctx, day, onPick, value, tone, level, text }: {
  ctx: Ctx; day: Day; onPick: (d: string) => void; value: (d: Day) => number; tone: string; level: (v: number) => number; text: (d: Day) => string;
}) {
  const { model } = ctx;
  const cells = useRef<{ rect: Rect; d: Day }[]>([]);
  const left = 28, top = 16;
  return <div onClick={(event) => {
    const p = pointerPosition(event);
    const c = cells.current.find(({ rect: r }) => p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height);
    if (c) onPick(c.d.d);
  }}>
    <CanvasPlot height={top + 7 * 15} label="Daily load calendar" draw={(width, hover) => {
      const shapes: CanvasShape[] = [];
      const step = (width - left) / model.weeks.length;
      const size = Math.max(2, Math.min(12, step - 2));
      cells.current = [];
      WEEKDAYS.forEach((w, i) => { if (i % 2 === 0) shapes.push({ kind: "text", x: 0, y: top + i * 15, text: w, size: 9.5, color: "ink-faint" }); });
      let lastMonth = "", lastX = -100;
      model.weeks.forEach((w, j) => {
        const x = left + j * step;
        const month = w.days[0].d.slice(0, 7);
        if (month !== lastMonth && x - lastX > 30) {
          shapes.push({ kind: "text", x, y: 0, text: new Date(`${w.days[0].d}T00:00:00`).toLocaleDateString(undefined, { month: "short" }), size: 9.5, color: "ink-faint" });
          lastX = x;
        }
        lastMonth = month;
        for (const d of w.days) {
          const rect = { x, y: top + d.dow * 15, width: size, height: size };
          cells.current.push({ rect, d });
          if (d.d === day.d) shapes.push({ kind: "rect", x: x - 1.5, y: rect.y - 1.5, width: size + 3, height: size + 3, radius: 3, color: "ink" });
          shapes.push({ kind: "rect", ...rect, radius: 2, color: "hover" });
          const v = value(d);
          if (v) shapes.push({ kind: "rect", ...rect, radius: 2, color: tone, opacity: level(v) });
        }
      });
      const c = hover && cells.current.find(({ rect: r }) => hover.x >= r.x && hover.x < r.x + r.width + 2 && hover.y >= r.y && hover.y < r.y + 15);
      return { shapes, tip: hover && c ? { ...hover, label: fmtDay(c.d.d, true), items: [{ label: "Value", value: text(c.d), color: tone }] } : undefined };
    }} />
  </div>;
}

function SelectedDay({ ctx, day, onPick }: { ctx: Ctx; day: Day; onPick: (d: string) => void }) {
  const { model, wide } = ctx;
  const [all, setAll] = useState(false);
  const i = model.days.indexOf(day);
  const items = [...day.stories].sort((a, b) => b[1].ms - a[1].ms);
  const shown = all ? items : items.slice(0, 5);
  const byId = new Map(model.stories.map((s) => [s.id, s]));
  const start = dayStart(day.d), length = dayStart(addDays(day.d, 1)) - start;
  return <div className={`${PANEL} h-full`}>
    <div className="flex flex-row items-center justify-between gap-2">
      <span className="text-sm font-semibold">{fmtDay(day.d, true)}</span>
      <div className="flex flex-row gap-1">
        <button type="button" aria-label="Previous day" disabled={i <= 0} onClick={() => onPick(model.days[i - 1].d)} className={`${pill} disabled:opacity-40`}>‹</button>
        <button type="button" aria-label="Next day" disabled={i >= model.days.length - 1} onClick={() => onPick(model.days[i + 1].d)} className={`${pill} disabled:opacity-40`}>›</button>
      </div>
    </div>
    <div className={`grid gap-3 ${wide ? "grid-cols-4" : "grid-cols-2"}`}>
      <Metric value={fmtH(day.t.total)} label="Active time" />
      <Metric value={day.stories.size} label="Stories" />
      <Metric value={day.blocks} label="Blocks" />
      <Metric value={fmtDur(longestRun(day))} label="Longest solo" />
    </div>
    {!day.t.total ? <Empty>No activity recorded on {fmtDay(day.d)}.</Empty> : <>
      <div className="flex flex-col">
        <KeyRow color={TONE.gen} label="One story at a time" value={fmtDur(day.t.solo)} />
        <KeyRow color={TONE.total} label="Multiple stories" value={fmtDur(day.t.total - day.t.solo)} />
      </div>
      <Stack parts={[{ value: day.t.solo, color: TONE.gen }, { value: day.t.total - day.t.solo, color: TONE.total }]} scale={day.t.total} />
      <div className="flex flex-row items-center justify-between pt-1">
        <span className="text-[12px] font-medium text-ink-soft">Story timeline</span>
        {items.length > 5 && <LinkButton onClick={() => setAll(!all)}>{all ? "Top 5" : `All ${items.length} →`}</LinkButton>}
      </div>
      <div className="flex flex-col gap-1">
        <div className="flex flex-row gap-2 text-[10px] text-ink-faint">
          <span className="w-[38%] shrink-0" /><span className="w-[46px] shrink-0" />
          <div className="flex flex-1 flex-row justify-between">{["00", "06", "12", "18", "24"].map((h) => <span key={h}>{h}:00</span>)}</div>
        </div>
        {shown.map(([id, entry]) => {
          const s = byId.get(id);
          const color = s && isMain(model, s) ? TONE.gen : entry.demand ? TONE.demand : TONE.total;
          const span = entry.intervals.map(([a, b]) => `${fmtClockAt(a, start)}–${fmtClockAt(b, start)}`).join(", ");
          return <button key={id} type="button" onClick={() => ctx.pick(id, "day")} title={span}
            className="flex flex-row items-center gap-2 rounded py-1 text-left text-[12px] hover:bg-hover">
            <span className="w-[38%] shrink-0 truncate">{s?.title ?? id}</span>
            <span className="w-[46px] shrink-0 text-right text-ink-muted">{fmtDur(entry.ms)}</span>
            <div className="relative h-2.5 flex-1 overflow-hidden rounded-sm bg-hover">
              {entry.intervals.map(([a, b]) => <div key={a} className="absolute top-0 h-full rounded-sm"
                style={{ left: `${((a - start) / length) * 100}%`, width: `${((b - a) / length) * 100}%`, minWidth: 2, backgroundColor: color }} />)}
            </div>
          </button>;
        })}
      </div>
      <Note>{items.length > 5 && !all ? "Five longest stories. " : ""}Select a story for its totals over the period.</Note>
    </>}
  </div>;
}

const fmtClockAt = (t: number, start: number) => {
  const d = new Date(t);
  return t - start >= 24 * HOUR && d.getHours() === 0 && d.getMinutes() === 0 ? "24:00" : d.toTimeString().slice(0, 5);
};

// Work rhythm

type Series = "total" | "gen" | "demand" | "solo";
const hourTitle = (h: number) => `${String(h).padStart(2, "0")}:00–${String((h + 1) % 24 === 0 ? 24 : h + 1).padStart(2, "0")}:00`;

export function Rhythm({ ctx }: { ctx: Ctx }) {
  const { model, wide, mainTitle } = ctx;
  const [key, setKey] = useState<Series>("total");
  const [hour, setHour] = useState<number | null>(null);
  const options = [{ value: "total" as const, label: "All work" }, ...(model.main ? [{ value: "gen" as const, label: mainTitle }] : []),
    { value: "demand" as const, label: "Demand" }, { value: "solo" as const, label: "One story" }];
  const series = options.some((o) => o.value === key) ? key : "total";
  const name = options.find((o) => o.value === series)!.label;
  const tone = series === "demand" ? TONE.demand : series === "total" ? TONE.total : TONE.gen;
  const at = (t: Totals) => t[series];
  const hourValues = model.hours.map(at);
  const best = hourValues.indexOf(Math.max(...hourValues));
  const dayValues = model.weekdays.map(at);
  const bestDay = dayValues.indexOf(Math.max(...dayValues));
  const selected = hour ?? best;
  const total = model.all[series];
  const activity = { total: "activity", gen: `${mainTitle} time`, demand: "demand-tagged work", solo: "single-story time" }[series];
  const weekends = dayValues[5] + dayValues[6];
  const late = hourValues.slice(18).reduce((n, v) => n + v, 0);
  return <div className="flex flex-col gap-3">
    <Question title="When was I most active?">
      {total ? `${WEEKDAY_LONG[bestDay]}s had the most ${activity} (${fmtH(dayValues[bestDay])}). The busiest hour across all days was ${hourTitle(best)}.` : `No ${activity} in this period.`}
    </Question>
    <Cols wide={wide}>
      <Panel title="Clock" note="Local time, summed over every day of the period" className="h-full"
        actions={<Seg options={options} value={series} onChange={(v) => { setKey(v); setHour(null); }} />}>
        <Clock values={hourValues} tone={tone} selected={selected} total={total} name={name} onSelect={setHour} />
        <div className="flex flex-row items-center justify-between gap-2 border-t border-line-soft pt-2 text-[12.5px]">
          <div className="flex flex-row items-center gap-2"><Dot color={tone} /><span className="font-semibold">{hourTitle(selected)}</span></div>
          <span>{fmtDur(hourValues[selected])}</span>
        </div>
        <Note>Select an hour for its total across all dates. Longer spokes mean more time.</Note>
      </Panel>
      <Panel title="By weekday" note={`Hours across ${plural(model.weeks.length, "week")}`} className="h-full">
        <div className="flex flex-col gap-2">
          {dayValues.map((v, i) => <div key={i} className="flex flex-row items-center gap-2 text-[12px]">
            <span className="w-[34px] shrink-0 text-ink-muted">{WEEKDAYS[i]}</span>
            <Bar ratio={v / (dayValues[bestDay] || 1)} color={tone} />
            <span className="w-[50px] shrink-0 text-right font-medium">{fmtH(v)}</span>
          </div>)}
        </div>
        <div className="grid grid-cols-3 gap-3 border-t border-line pt-3">
          <Metric value={fmtH(weekends)} label="Weekends" />
          <Metric value={fmtH(late)} label="After 18:00" />
          <Metric value={fmtPct(weekends / (total || 1))} label="Weekend share" />
        </div>
        <Note>{series === "solo" ? "One story counts only moments with a single active story." : "Weekend and evening hours can overlap. Each bar sums every such weekday in the period."}</Note>
      </Panel>
    </Cols>
    <Panel title="Time of day" note="Local time">
      <div className={`grid gap-3 ${wide ? "grid-cols-4" : "grid-cols-2"}`}>
        {[0, 1, 2, 3].map((i) => {
          const v = hourValues.slice(i * 6, i * 6 + 6).reduce((n, x) => n + x, 0);
          return <div key={i} className="flex flex-col gap-1 rounded-lg border border-line-soft p-3">
            <span className={LABEL}>{`${String(i * 6).padStart(2, "0")}:00–${String(i * 6 + 6).padStart(2, "0")}:00`}</span>
            <Metric value={fmtH(v)} note={fmtPct(v / (total || 1))} label={name} />
          </div>;
        })}
      </div>
    </Panel>
  </div>;
}

// a 24-hour dial: one sector per hour, longer and darker with more time
function Clock({ values, tone, selected, total, name, onSelect }: {
  values: number[]; tone: string; selected: number; total: number; name: string; onSelect: (h: number) => void;
}) {
  const geo = useRef({ cx: 0, cy: 0, r0: 0, r1: 0 });
  const max = Math.max(...values);
  const height = 320;
  return <div onClick={(event) => {
    const p = pointerPosition(event);
    const { cx, cy, r0, r1 } = geo.current;
    const h = dialHour(cx, cy, p.x, p.y, r0 * 0.8, r1 + 20);
    if (h !== null) onSelect(h);
  }}>
    <CanvasPlot height={height} label="Time by hour of day" draw={(width, hover) => {
      const shapes: CanvasShape[] = [];
      const cx = width / 2, cy = height / 2;
      const r1 = Math.max(40, Math.min(width / 2 - 26, height / 2 - 22)), r0 = r1 * 0.47;
      geo.current = { cx, cy, r0, r1 };
      values.forEach((_, i) => shapes.push({ kind: "path", points: sector(cx, cy, i, r0, r1), color: "hover" }));
      for (let k = 0; k < 4; k++) {
        const r = r0 + ((r1 - r0) * k) / 3;
        shapes.push({ kind: "path", points: Array.from({ length: 97 }, (_, j) => dialPoint(cx, cy, j / 4, r)), stroke: 1, color: "line", opacity: 0.6 });
      }
      values.forEach((v, i) => {
        if (v > 0) shapes.push({ kind: "path", points: sector(cx, cy, i, r0, r0 + ((r1 - r0) * v) / (max || 1)), color: tone, opacity: 0.57 + (0.43 * v) / (max || 1) });
        const [x, y] = dialPoint(cx, cy, i, r1 + 13);
        shapes.push({ kind: "text", x, y: y - 6, text: String(i).padStart(2, "0"), size: i % 3 ? 9.5 : 11, weight: i % 3 ? 400 : 600, align: "center", color: i % 3 ? "ink-faint" : "ink-soft" });
      });
      const outline = sector(cx, cy, selected, r0, r1);
      shapes.push({ kind: "path", points: [...outline, outline[0]], stroke: 1.5, color: "ink" });
      shapes.push({ kind: "text", x: cx, y: cy - 16, text: fmtH(total), size: 18, weight: 600, align: "center", color: "ink" });
      shapes.push({ kind: "text", x: cx, y: cy + 8, text: name.length > 18 ? `${name.slice(0, 17)}…` : name, size: 10.5, align: "center", color: "ink-muted" });
      const h = hover ? dialHour(cx, cy, hover.x, hover.y, r0 * 0.8, r1 + 20) : null;
      return { shapes, tip: hover && h !== null ? { ...hover, label: hourTitle(h), items: [{ label: name, value: fmtDur(values[h]), color: tone }] } : undefined };
    }} />
  </div>;
}

