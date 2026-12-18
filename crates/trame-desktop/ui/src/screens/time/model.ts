// Pure model behind Insights → Time: estimated work blocks on cards, swept by local hour and day.

// a card's estimated stretch of work, epoch seconds (see crates/trame-local/src/stats.rs)
export type Sitting = { s: string; a: number; b: number };
export type Kind = "focus" | "demand" | "untagged";
export const KINDS: Kind[] = ["focus", "demand", "untagged"];

export type CardMeta = { title: string; story: string; storyTitle: string; kind: Kind };
export type Block = { card: string; story: string; kind: Kind; a: number; b: number }; // epoch ms
export type Segment = Block & { day: string; dow: number; startMin: number; endMin: number; overlaps: boolean };

// union time (ms): any work, per kind, the main story, main story + demand, main story alone, one story alone
export type Totals = { total: number; focus: number; demand: number; untagged: number; gen: number; both: number; genSolo: number; solo: number };
// summed time (ms), parallel blocks counted each: main story first, then by kind
export type Mix = { gen: number; focus: number; demand: number; untagged: number };
export type Run = { story: string; a: number; b: number; active: number };

export type Day = {
  d: string; dow: number; week: string;
  t: Totals; summed: number; mix: Mix;
  // Deep-dive skyline: main story and other focus above the line, interruptions, demand and untagged below
  sky: { gen: number; focus: number; interrupt: number; demand: number; untagged: number };
  interruptions: number;
  stories: Map<string, { ms: number; intervals: [number, number][]; demand: boolean }>;
  segments: Segment[]; blocks: number; switches: number;
  runs: Run[]; // exact single-story runs (Overview)
  stretches: Run[]; // single-story stretches, ≤15 min idle tolerated (Deep dive)
  overlap: number; multiStory: number; maxConcurrent: number; genExclusive: number;
  first: number | null; last: number | null; // minutes since local midnight
};
export type Week = { key: string; label: string; days: Day[]; partial: boolean; t: Totals; summed: number; mix: Mix };
export type CardStat = { id: string; title: string; kind: Kind; total: number; days: Set<string>; tok: number };
export type StoryStat = {
  id: string; title: string; total: number; summed: number; solo: number; demand: number;
  byDay: Map<string, number>; summedByDay: Map<string, number>; first: string; last: string; blocks: number;
  cards: CardStat[]; tok: number; kindMs: Record<Kind, number>; dom: Kind;
  off: { early: number; evening: number; weekend: number };
  interrupt: { events: number; overlap: number; inWindow: number; follow: number; ms: number; days: Set<string> };
};
export type Grid = number[][]; // [weekday Mon=0][local hour]

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const STRETCH_GAP = 15 * MINUTE;
export const FOLLOW_GAP = 30 * MINUTE;
export const DAY_START = 9; // off hours: before 09:00 or from 19:00 on weekdays, and weekends
export const DAY_END = 19;

// `focus` wins over `demand`; a `src-*` tag alone also marks a demand
export function kindOf(tags: readonly string[]): { kind: Kind; src: string | null } {
  const src = tags.find((t) => t.startsWith("src-"))?.slice(4) ?? null;
  if (tags.includes("focus")) return { kind: "focus", src: null };
  if (tags.includes("demand") || src) return { kind: "demand", src };
  return { kind: "untagged", src: null };
}

const pad = (n: number) => String(n).padStart(2, "0");
// local YYYY-MM-DD of an epoch-ms instant
export const localDay = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
export const dayStart = (day: string) => new Date(`${day}T00:00:00`).getTime();
export const addDays = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00`);
  return localDay(new Date(d.getFullYear(), d.getMonth(), d.getDate() + n).getTime());
};
export const weekday = (day: string) => (new Date(`${day}T00:00:00`).getDay() + 6) % 7;
export const mondayOf = (day: string) => addDays(day, -weekday(day));
export function isoWeek(day: string) {
  const d = new Date(`${day}T12:00:00`);
  d.setDate(d.getDate() + 3 - ((d.getDay() + 6) % 7));
  const jan4 = new Date(d.getFullYear(), 0, 4);
  return 1 + Math.round(((d.getTime() - jan4.getTime()) / 86_400_000 - 3 + ((jan4.getDay() + 6) % 7)) / 7);
}
const nextHour = (t: number) => {
  const d = new Date(t);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours() + 1).getTime();
};
const nextMidnight = (t: number) => {
  const d = new Date(t);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
};
const minuteOfDay = (t: number) => {
  const d = new Date(t);
  return d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60;
};

export const emptyTotals = (): Totals => ({ total: 0, focus: 0, demand: 0, untagged: 0, gen: 0, both: 0, genSolo: 0, solo: 0 });
export const emptyMix = (): Mix => ({ gen: 0, focus: 0, demand: 0, untagged: 0 });
const grid = (): Grid => Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
const addTotals = (into: Totals, from: Totals) => { for (const k of Object.keys(into) as (keyof Totals)[]) into[k] += from[k]; };
const addMix = (into: Mix, from: Mix) => { for (const k of Object.keys(into) as (keyof Mix)[]) into[k] += from[k]; };
const bump = <K>(m: Map<K, number>, k: K, v: number) => m.set(k, (m.get(k) ?? 0) + v);

// linear-interpolated quantile of unsorted values, null when empty
export function quantile(values: readonly number[], q: number): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const i = (s.length - 1) * q;
  const lo = Math.floor(i);
  return s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (i - lo);
}

export type TimeModel = ReturnType<typeof timeModel>;

// Everything both Time views read, for the local days [from, through]. `cards` holds the cards to count
// (others are left out); `tokens` the period's tokens per card; `main` the story to compare, else the
// largest focus story (or the largest story).
export function timeModel({ sittings, cards, tokens, from, through, main }: {
  sittings: readonly Sitting[]; cards: ReadonlyMap<string, CardMeta>; tokens: ReadonlyMap<string, number>;
  from: string; through: string; main?: string | null;
}) {
  const start = dayStart(from), stop = dayStart(addDays(through, 1));
  const blocks: Block[] = [];
  for (const { s, a, b } of sittings) {
    const meta = cards.get(s);
    const x = Math.max(a * 1000, start), y = Math.min(b * 1000, stop);
    if (meta && y > x) blocks.push({ card: s, story: meta.story, kind: meta.kind, a: x, b: y });
  }
  blocks.sort((p, q) => p.a - q.a || q.b - p.b);

  // stories and cards
  const stories = new Map<string, StoryStat>();
  const cardStats = new Map<string, CardStat>();
  for (const k of blocks) {
    const meta = cards.get(k.card)!;
    let story = stories.get(k.story);
    if (!story) {
      story = {
        id: k.story, title: meta.storyTitle, total: 0, summed: 0, solo: 0, demand: 0, byDay: new Map(), summedByDay: new Map(),
        first: "", last: "", blocks: 0, cards: [], tok: 0, kindMs: { focus: 0, demand: 0, untagged: 0 }, dom: "untagged",
        off: { early: 0, evening: 0, weekend: 0 }, interrupt: { events: 0, overlap: 0, inWindow: 0, follow: 0, ms: 0, days: new Set() },
      };
      stories.set(k.story, story);
    }
    story.blocks++;
    if (!cardStats.has(k.card)) {
      const card = { id: k.card, title: meta.title, kind: meta.kind, total: 0, days: new Set<string>(), tok: tokens.get(k.card) ?? 0 };
      cardStats.set(k.card, card);
      story.cards.push(card);
      story.tok += card.tok;
    }
  }

  // every local day of the period, Monday-first weeks
  const days: Day[] = [];
  const byDay = new Map<string, Day>();
  for (let d = from; d <= through; d = addDays(d, 1)) {
    const day: Day = {
      d, dow: weekday(d), week: mondayOf(d), t: emptyTotals(), summed: 0, mix: emptyMix(),
      sky: { gen: 0, focus: 0, interrupt: 0, demand: 0, untagged: 0 }, interruptions: 0, stories: new Map(), segments: [], blocks: 0,
      switches: 0, runs: [], stretches: [], overlap: 0, multiStory: 0, maxConcurrent: 0, genExclusive: 0, first: null, last: null,
    };
    days.push(day);
    byDay.set(d, day);
  }

  // main story: given, else the largest focus story, else the largest one (union time, decided after the sweep)
  let mainId = main && stories.has(main) ? main : null;
  const all = emptyTotals();
  const hours = Array.from({ length: 24 }, emptyTotals);
  const weekdays = Array.from({ length: 7 }, emptyTotals);
  const hourly = Array.from({ length: 24 }, emptyMix);
  const heat = { all: grid(), gen: grid(), demand: grid(), overlap: grid(), switches: grid(), top: Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => new Map<string, number>())) };
  const off = { wall: 0, early: 0, evening: 0, weekend: 0 };
  let summed = 0, overlap = 0, multiStory = 0, maxConcurrent = 0;

  // story union time first, so the default main story is known before the main-story keys are credited
  const sweep = (credit: (t: number, len: number, active: Block[]) => void) => {
    const edges: [number, number, Block][] = [];
    for (const k of blocks) edges.push([k.a, 1, k], [k.b, -1, k]);
    edges.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
    const active = new Set<Block>();
    let i = 0;
    let t = edges.length ? edges[0][0] : stop;
    while (i < edges.length) {
      while (i < edges.length && edges[i][0] === t) {
        const [, step, k] = edges[i++];
        if (step > 0) active.add(k); else active.delete(k);
      }
      if (i >= edges.length) break;
      const next = active.size ? Math.min(edges[i][0], nextHour(t)) : edges[i][0];
      if (active.size && next > t) credit(t, next - t, [...active]);
      t = next;
    }
  };
  if (!mainId) {
    const union = new Map<string, number>();
    sweep((_, len, active) => { for (const s of new Set(active.map((k) => k.story))) bump(union, s, len); });
    const focusMs = new Map<string, number>();
    for (const k of blocks) if (k.kind === "focus") bump(focusMs, k.story, k.b - k.a);
    const ranked = [...union].sort((p, q) => q[1] - p[1]);
    mainId = ranked.find(([s]) => focusMs.has(s))?.[0] ?? ranked[0]?.[0] ?? null;
  }

  let stretch: (Run & { d: string }) | null = null;
  const closeStretch = () => { if (stretch) byDay.get(stretch.d)!.stretches.push(stretch); stretch = null; };
  sweep((t, len, active) => {
    const d = localDay(t);
    const day = byDay.get(d)!;
    const dow = day.dow;
    const hour = new Date(t).getHours();
    const set = new Set(active.map((k) => k.story));
    const kinds = new Set(active.map((k) => k.kind));
    const gen = mainId !== null && set.has(mainId);
    const slice = emptyTotals();
    slice.total = len;
    for (const k of kinds) slice[k] = len;
    if (gen) slice.gen = len;
    if (gen && kinds.has("demand")) slice.both = len;
    if (gen && set.size === 1) slice.genSolo = len;
    if (set.size === 1) slice.solo = len;
    addTotals(all, slice); addTotals(day.t, slice); addTotals(hours[hour], slice); addTotals(weekdays[dow], slice);

    for (const s of set) {
      const story = stories.get(s)!;
      story.total += len;
      bump(story.byDay, d, len);
      if (set.size === 1) story.solo += len;
      const own = active.filter((k) => k.story === s);
      const demand = own.some((k) => k.kind === "demand");
      if (demand) story.demand += len;
      const entry = day.stories.get(s) ?? { ms: 0, intervals: [], demand: false };
      entry.ms += len;
      entry.demand ||= demand;
      const lastInterval = entry.intervals.at(-1);
      if (lastInterval && lastInterval[1] === t) lastInterval[1] = t + len; else entry.intervals.push([t, t + len]);
      day.stories.set(s, entry);
    }
    for (const c of new Set(active.map((k) => k.card))) {
      const card = cardStats.get(c)!;
      card.total += len;
      card.days.add(d);
    }
    const weekend = dow >= 5;
    for (const k of active) {
      const story = stories.get(k.story)!;
      story.summed += len;
      bump(story.summedByDay, d, len);
      const bucket = k.story === mainId ? "gen" : k.kind;
      day.mix[bucket] += len;
      hourly[hour][bucket] += len;
      heat.all[dow][hour] += len;
      if (k.story === mainId) heat.gen[dow][hour] += len;
      if (k.kind === "demand") heat.demand[dow][hour] += len;
      bump(heat.top[dow][hour], k.story, len);
      if (weekend) story.off.weekend += len;
      else if (hour < DAY_START) story.off.early += len;
      else if (hour >= DAY_END) story.off.evening += len;
    }
    day.summed += len * active.length;
    summed += len * active.length;
    if (active.length >= 2) { overlap += len; day.overlap += len; heat.overlap[dow][hour] += len; }
    if (set.size >= 2) { multiStory += len; day.multiStory += len; }
    day.maxConcurrent = Math.max(day.maxConcurrent, active.length);
    maxConcurrent = Math.max(maxConcurrent, active.length);
    if (gen && set.size === 1) day.genExclusive += len;
    if (weekend) { off.weekend += len; off.wall += len; } else if (hour < DAY_START) { off.early += len; off.wall += len; } else if (hour >= DAY_END) { off.evening += len; off.wall += len; }

    if (set.size === 1) {
      const [s] = set;
      const run = day.runs.at(-1);
      if (run && run.b === t && run.story === s) { run.b += len; run.active += len; } else day.runs.push({ story: s, a: t, b: t + len, active: len });
      const cur = stretch as (Run & { d: string }) | null;
      if (cur && cur.d === d && cur.story === s && t - cur.b <= STRETCH_GAP) { cur.b = t + len; cur.active += len; } else { closeStretch(); stretch = { d, story: s, a: t, b: t + len, active: len }; }
    } else closeStretch();
  });
  closeStretch();

  // segments: blocks cut at local midnight
  const segments: Segment[] = [];
  for (const k of blocks) {
    for (let a = k.a; a < k.b;) {
      const b = Math.min(k.b, nextMidnight(a));
      const day = localDay(a);
      segments.push({ ...k, a, b, day, dow: weekday(day), startMin: minuteOfDay(a), endMin: b === nextMidnight(a) ? 1440 : minuteOfDay(b), overlaps: false });
      a = b;
    }
  }
  for (const s of segments) byDay.get(s.day)!.segments.push(s);
  const switchPairs = new Map<string, number>();
  for (const day of days) {
    const segs = day.segments.sort((p, q) => p.a - q.a || q.b - p.b);
    day.blocks = segs.length;
    if (segs.length) { day.first = Math.min(...segs.map((s) => s.startMin)); day.last = Math.max(...segs.map((s) => s.endMin)); }
    let reach = -Infinity;
    segs.forEach((s, i) => {
      if (s.a < reach) s.overlaps = true;
      for (let j = i + 1; j < segs.length && segs[j].a < s.b; j++) { s.overlaps = true; segs[j].overlaps = true; }
      reach = Math.max(reach, s.b);
      if (i && segs[i - 1].story !== s.story) {
        day.switches++;
        heat.switches[day.dow][new Date(s.a).getHours()]++;
        bump(switchPairs, [segs[i - 1].story, s.story].sort().join("\n"), 1);
      }
    });
    // interruptions of the main story: overlapping it, inside its window that day, or right after it
    const mains = segs.filter((s) => s.story === mainId);
    segs.forEach((s, i) => {
      const len = s.b - s.a;
      if (s.story === mainId) { day.sky.gen += len; return; }
      if (!mains.length) { day.sky[s.kind] += len; return; }
      const first = mains[0].a, last = Math.max(...mains.map((m) => m.b));
      const prev = segs[i - 1];
      const how = mains.some((m) => m.a < s.b && s.a < m.b) ? "overlap"
        : s.b > first && s.a < last ? "inWindow"
        : prev && prev.story === mainId && s.a - prev.b <= FOLLOW_GAP ? "follow" : null;
      if (how) {
        const story = stories.get(s.story)!;
        story.interrupt.events++;
        story.interrupt[how]++;
        story.interrupt.ms += len;
        story.interrupt.days.add(day.d);
      }
      if (how === "overlap" || how === "inWindow") { day.sky.interrupt += len; day.interruptions++; } else day.sky[s.kind] += len;
    });
  }

  // weeks
  const weeks: Week[] = [];
  for (const day of days) {
    let week = weeks.at(-1);
    if (!week || week.key !== day.week) {
      week = { key: day.week, label: `W${isoWeek(day.d)}`, days: [], partial: false, t: emptyTotals(), summed: 0, mix: emptyMix() };
      weeks.push(week);
    }
    week.days.push(day);
    addTotals(week.t, day.t);
    addMix(week.mix, day.mix);
    week.summed += day.summed;
  }
  for (const w of weeks) w.partial = w.days.length < 7;

  for (const story of stories.values()) {
    const dates = [...story.byDay.keys()].sort();
    story.first = dates[0] ?? "";
    story.last = dates.at(-1) ?? "";
    story.cards.sort((p, q) => q.total - p.total);
    for (const c of story.cards) story.kindMs[c.kind] += c.total;
    story.dom = KINDS.reduce((best, k) => story.kindMs[k] > story.kindMs[best] ? k : best, "focus" as Kind);
    if (!story.kindMs[story.dom]) story.dom = "untagged";
  }
  const ranked = [...stories.values()].filter((s) => s.total > 0).sort((p, q) => q.total - p.total);

  // the minute when the most blocks started at once: a bulk update, not real switching
  const starts = new Map<number, number>();
  for (const k of blocks) bump(starts, Math.floor(k.a / MINUTE) * MINUTE, 1);
  const [burstAt, burstSize] = [...starts].sort((p, q) => q[1] - p[1])[0] ?? [0, 0];

  return {
    from, through, days, weeks, blocks, segments, stories: ranked, cards: [...cardStats.values()].sort((p, q) => q.total - p.total),
    main: mainId ? stories.get(mainId) ?? null : null,
    all, summed, hours, weekdays, hourly, heat, off, overlap, multiStory, maxConcurrent,
    activeDays: days.filter((d) => d.t.total > 0),
    runs: days.flatMap((d) => d.runs),
    stretches: days.flatMap((d) => d.stretches),
    tokens: ranked.reduce((n, s) => n + s.tok, 0),
    switchPairs: (a: string, b: string) => switchPairs.get([a, b].sort().join("\n")) ?? 0,
    burst: burstSize >= 4 ? { at: burstAt, size: burstSize } : null,
  };
}
