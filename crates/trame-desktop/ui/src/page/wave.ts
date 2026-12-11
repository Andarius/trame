// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/page/wave.ts (licenses/trame-MIT.txt).
// A wave: a multi-PR initiative read live from a database attached to a page.
// The rows hold the items, their state and their dependencies; the page's
// headings named like the Stage column's options hold each stage's prose.
// Pure — WavePanel.tsx renders it.

import type { Block, PrCheck, PrInfo, Udb } from "../api";

export type WaveStage = {
  n: number;
  title: string;
  points: string[];
  note?: string;
  flag?: string; // a pill on the stage's heading: {{yellow:API OK · OCR not yet}}
  headingId?: string; // the page heading that holds the stage's prose
};

const stageProp = (udb: Udb) => udb.properties.find((p) => /^stage$/i.test(p.name));
const NUMBERED = /^\s*(\d+)\s*[·.:)\-–]?\s*/;
const PILL = /\{\{(?:[a-z]+:)?\s*([^{}\n]+?)\}\}/;
const norm = (t: string) => t.replace(/\{\{[^{}\n]*\}\}/g, "").replace(NUMBERED, "").trim().toLowerCase();

// A database is a wave when it has a Stage column and a relation to itself named like "Depends on".
export function isWaveDb(udb: Udb): boolean {
  return Boolean(stageProp(udb)) &&
    udb.properties.some((p) => p.type === "relation" && /depends|blocked by/i.test(p.name) && p.config.target_db === udb.db.id);
}

// A page section: the heading named like a stage or a repo, its pill, its points and its `>` note.
export type Section = { points: string[]; note?: string; flag?: string; flagColor?: string; headingId?: string };
const PILL_COLOR = /\{\{([a-z]+):/;
export function sectionOf(blocks: Block[], title: string): Section {
  const out: Section = { points: [] };
  const at = blocks.findIndex((b) => b.type === "heading" && norm(b.text) === title.trim().toLowerCase());
  if (at < 0) return out;
  const h = blocks[at] as { text: string; id?: string };
  if (h.id) out.headingId = h.id;
  const pill = h.text.match(PILL);
  if (pill) out.flag = pill[1].trim();
  const color = h.text.match(PILL_COLOR)?.[1];
  if (pill && color) out.flagColor = color;
  for (const b of blocks.slice(at + 1)) {
    if (b.type === "heading") break;
    if (b.type !== "text") continue;
    for (const raw of b.text.split("\n")) {
      const line = raw.trim();
      if (!line || line.startsWith("```")) continue;
      if (line.startsWith(">")) {
        const note = line.slice(1).trim();
        out.note = out.note ? `${out.note} ${note}` : note;
      } else out.points.push(line.replace(/^[-*]\s+/, ""));
    }
  }
  return out;
}

// Stages from the Stage column's options, in order; prose from the page section whose heading matches.
export function stagesFromPage(udb: Udb, blocks: Block[]): WaveStage[] {
  const opts = stageProp(udb)?.config.options ?? [];
  return opts.map((o, i) => {
    const num = o.name.match(NUMBERED);
    const title = o.name.replace(NUMBERED, "").trim();
    return { n: num ? Number(num[1]) : i + 1, title, ...sectionOf(blocks, title) };
  });
}

export type ItemState = "merged" | "pr" | "todo";
export type WaveItem = {
  id: string;
  key: string; // short handle: #212, D1
  title: string;
  stage: number | null;
  state: ItemState;
  deps: string[]; // ids of the items this one waits for
  pr?: string;
  repo?: string; // the Repo cell, else the PR link's repo name
};

// a PR or MR link's repo name: `web` for github.com/acme/web/pull/12 or gitlab.host/group/web/-/merge_requests/3
export function repoOfPr(url: string): string | undefined {
  const gh = url.match(/^https:\/\/github\.com\/[^/]+\/([^/]+)\/pull\/\d+/);
  if (gh) return gh[1];
  return url.match(/^https:\/\/[^/]+\/(?:[^/]+\/)*([^/]+)\/-\/merge_requests\/\d+/)?.[1];
}

// a row's state from its State cell: merged/done, PR/review/open, else to do
const stateOf = (v: string): ItemState =>
  /merg|done|shipped/i.test(v) ? "merged" : /\bpr\b|review|open/i.test(v) ? "pr" : "todo";

// Reads items from a database, finding columns by type and name: the title, Key,
// Stage, State, PR (url) and the "Depends on" relation.
export function itemsFromUdb(udb: Udb, stages: WaveStage[]): WaveItem[] {
  const props = udb.properties;
  const by = (re: RegExp, ...types: string[]) =>
    props.find((p) => re.test(p.name) && (!types.length || types.includes(p.type)));
  const title = props.find((p) => p.type === "title");
  const key = by(/^(key|ref|id)$/i);
  const stage = by(/^stage$/i);
  const state = by(/^(state|status)$/i);
  const pr = by(/^pr$/i, "url", "text");
  const repo = by(/^repo(sitory)?$/i);
  const deps = by(/depends|blocked by|after/i, "relation");
  const text = (p: typeof key, v: unknown): string => {
    if (v == null || v === "") return "";
    if (p?.type === "select") {
      return p.config.options?.find((o) => o.id === v)?.name ?? String(v);
    }
    return String(v);
  };
  const stageNo = (v: string): number | null => {
    const n = v.match(/^\s*(\d+)/);
    if (n) return Number(n[1]);
    return stages.find((s) => s.title.toLowerCase() === v.trim().toLowerCase())?.n ?? null;
  };
  return udb.rows.map((r) => {
    const t = text(title, title && r.vals[title.id]) || "Untitled";
    const k = text(key, key && r.vals[key.id]);
    const p = text(pr, pr && r.vals[pr.id]);
    const rp = text(repo, repo && r.vals[repo.id]).trim() || (p ? repoOfPr(p) : undefined);
    return {
      id: r.id,
      key: k || t,
      title: t,
      stage: stage ? stageNo(text(stage, r.vals[stage.id])) : null,
      state: state ? stateOf(text(state, r.vals[state.id])) : "todo",
      deps: deps ? (r.relations[deps.id] ?? []).map((c) => c.id) : [],
      ...(p ? { pr: p } : {}),
      ...(rp ? { repo: rp } : {}),
    };
  });
}

// what an item is waiting on, as the band and the nodes say it
export type Status =
  | { kind: "merged" }
  | { kind: "open" }
  | { kind: "stacked"; on: string } // a PR on top of an unmerged one
  | { kind: "ready" } // to do, every dependency merged
  | { kind: "stackable" } // to do, dependencies at least in review
  | { kind: "blocked" };

export type Wave = {
  items: WaveItem[];
  byId: Map<string, WaveItem>;
  status: Map<string, Status>;
  downstream: Map<string, number>; // unmerged items that transitively wait on this one
  dependents: Map<string, string[]>; // direct
  critical: string[]; // longest chain of unmerged items, in order
  bottleneck: string | null;
  next: { id: string; verb: "Review and merge" | "Start" } | null;
};

export function computeWave(items: WaveItem[]): Wave {
  const byId = new Map(items.map((i) => [i.id, i]));
  const depsOf = (i: WaveItem) => i.deps.filter((d) => byId.has(d));
  const dependents = new Map<string, string[]>(items.map((i) => [i.id, []]));
  for (const i of items) for (const d of depsOf(i)) dependents.get(d)!.push(i.id);
  const merged = (id: string) => byId.get(id)?.state === "merged";
  const status = new Map<string, Status>();
  for (const i of items) {
    const deps = depsOf(i);
    const openBase = deps.find((d) => byId.get(d)!.state === "pr");
    status.set(
      i.id,
      i.state === "merged"
        ? { kind: "merged" }
        : i.state === "pr"
        ? openBase ? { kind: "stacked", on: byId.get(openBase)!.key } : { kind: "open" }
        : deps.every(merged)
        ? { kind: "ready" }
        : deps.every((d) => byId.get(d)!.state !== "todo")
        ? { kind: "stackable" }
        : { kind: "blocked" },
    );
  }
  const downstream = new Map<string, number>();
  for (const i of items) {
    const seen = new Set<string>(), q = [i.id];
    while (q.length) {
      for (const c of dependents.get(q.pop()!) ?? []) {
        if (seen.has(c)) continue;
        seen.add(c);
        q.push(c);
      }
    }
    downstream.set(i.id, [...seen].filter((c) => !merged(c)).length);
  }
  // longest unmerged chain ending at each item; a merged item passes its best on
  const memo = new Map<string, string[]>(), visiting = new Set<string>();
  const chain = (id: string): string[] => {
    const hit = memo.get(id);
    if (hit) return hit;
    if (visiting.has(id)) return []; // a dependency cycle: cut it here
    visiting.add(id);
    let best: string[] = [];
    for (const d of depsOf(byId.get(id)!)) {
      const p = chain(d);
      if (p.length > best.length) best = p;
    }
    visiting.delete(id);
    const out = merged(id) ? best : [...best, id];
    memo.set(id, out);
    return out;
  };
  let critical: string[] = [];
  for (const i of items) {
    const p = chain(i.id);
    if (p.length > critical.length) critical = p;
  }
  const most = (ids: string[]) =>
    ids.reduce<string | null>(
      (a, b) => a === null || downstream.get(b)! > downstream.get(a)! ? b : a,
      null,
    );
  const open = items.filter((i) => status.get(i.id)!.kind === "open").map((i) => i.id);
  const ready = items.filter((i) => status.get(i.id)!.kind === "ready").map((i) => i.id);
  const review = most(open), start = most(ready);
  return {
    items,
    byId,
    status,
    downstream,
    dependents,
    critical,
    bottleneck: most(items.filter((i) => !merged(i.id)).map((i) => i.id)),
    // merging what unblocks the most comes first; else start the best ready item
    next: review && (!start || downstream.get(review)! >= downstream.get(start)!)
      ? { id: review, verb: "Review and merge" }
      : start
      ? { id: start, verb: "Start" }
      : null,
  };
}

export const statusLabel = (s: Status): string =>
  s.kind === "open"
    ? "PR open"
    : s.kind === "stacked"
    ? `stacked on ${s.on}`
    : s.kind;

// A PR's live state wins over the State cell: merged on GitHub is merged here.
export function withLive(items: WaveItem[], live: ReadonlyMap<string, PrInfo>): WaveItem[] {
  return items.map((i) => {
    const s = i.pr ? live.get(i.pr)?.state : undefined;
    const state: ItemState | undefined = s === "merged" ? "merged" : s === "open" || s === "draft" ? "pr" : undefined;
    return state && state !== i.state ? { ...i, state } : i;
  });
}

export type CiSummary = { pass: number; fail: number; run: number; skip: number };
export function ciSummary(checks: PrCheck[] | undefined): CiSummary | null {
  if (!checks) return null;
  const n = (s: PrCheck["state"]) => checks.filter((c) => c.state === s).length;
  return { pass: n("done"), fail: n("failed"), run: n("running"), skip: n("skipped") };
}
// one wording everywhere, worst state first; skipped checks are not counted
export function ciLabel(c: CiSummary | null): string {
  if (!c) return "checks unknown";
  if (c.fail) return `${c.fail} fail · ${c.pass} pass`;
  if (c.run) return `${c.run} running · ${c.pass} pass`;
  return c.pass ? `${c.pass}/${c.pass} pass` : "no checks";
}
export const ciTone = (c: CiSummary | null) =>
  !c ? "none" : c.fail ? "fail" : c.run ? "run" : c.pass ? "pass" : "none";

export type RepoPr = { item: WaveItem; info?: PrInfo; ci: CiSummary | null; stackedOn?: string }; // stackedOn: a PR of the same repo
export type RepoRow = {
  repo: string;
  section: Section;
  stage: number | null; // first stage with work left, for the release order
  prs: RepoPr[]; // open PRs, in database order
  next: { text: string; lead?: boolean } | null; // lead: the wave's next action; else what is next here
  mergedToday: number;
  failing: boolean;
  running: boolean;
  blocker: boolean; // its status pill says it blocks
};

const sameDay = (iso: string | null | undefined, now: Date) => {
  if (!iso) return false;
  const d = new Date(iso);
  return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
};

// One row per repo of the wave, in release order (first unfinished stage, then database order).
export function repoRows(wave: Wave, blocks: Block[], live: ReadonlyMap<string, PrInfo>, now = new Date()): RepoRow[] {
  const names: string[] = [];
  for (const i of wave.items) if (i.repo && !names.includes(i.repo)) names.push(i.repo);
  const merged = (id: string) => wave.byId.get(id)?.state === "merged";
  const rows = names.map((repo): RepoRow => {
    const items = wave.items.filter((i) => i.repo === repo);
    const left = items.filter((i) => i.state !== "merged");
    const stages = left.map((i) => i.stage).filter((n): n is number => n !== null);
    const prs = items.filter((i) => i.state === "pr").map((item): RepoPr => {
      const info = item.pr ? live.get(item.pr) : undefined;
      const s = wave.status.get(item.id);
      const own = s?.kind === "stacked" && items.some((i) => i.key === s.on);
      return { item, info, ci: ciSummary(info?.checks), ...(own ? { stackedOn: s.on } : {}) };
    });
    const section = sectionOf(blocks, repo);
    return {
      repo,
      section,
      stage: stages.length ? Math.min(...stages) : null,
      prs,
      next: nextOf(wave, items, section, live),
      mergedToday: items.filter((i) => i.pr && sameDay(live.get(i.pr)?.merged_at, now)).length,
      failing: prs.some((p) => p.ci?.fail),
      running: prs.some((p) => !p.ci?.fail && p.ci?.run),
      blocker: /block/i.test(section.flag ?? ""),
    };
  });
  const order = (r: RepoRow) => r.stage ?? Number.MAX_SAFE_INTEGER;
  return rows.map((r, i) => [r, i] as const).sort((a, b) => order(a[0]) - order(b[0]) || a[1] - b[1]).map(([r]) => r);
}

// The repo's next step: the wave's next action when it is here, else what its first open item waits on,
// else the page's first point for a draft or unstarted repo.
function nextOf(wave: Wave, items: WaveItem[], section: Section, live: ReadonlyMap<string, PrInfo>): RepoRow["next"] {
  const here = wave.next && items.find((i) => i.id === wave.next!.id);
  if (here) return { text: `${wave.next!.verb} ${here.key} · ${wave.downstream.get(here.id)} items wait on it`, lead: true };
  const point = section.points[0] ? { text: plain(section.points[0]) } : null;
  const open = items.find((i) => i.state !== "merged");
  if (!open) return point;
  const waits = open.deps.filter((d) => wave.byId.has(d) && wave.byId.get(d)!.state !== "merged").map((d) => wave.byId.get(d)!.key);
  if (waits.length) return { text: `Waits on ${waits.join(", ")}` };
  const draft = open.pr && live.get(open.pr)?.state === "draft";
  if (draft || open.state !== "pr") return point ?? { text: draft ? `Finish ${open.key}` : `Start ${open.key}` };
  return { text: `Review and merge ${open.key}` };
}

// one line of markdown as plain text, for truncated single-line spots
export const plain = (md: string) => md.replace(/\*\*|__|`/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");

// filter chips count repos; a repo can count in several
export function repoCounts(rows: RepoRow[]) {
  return {
    all: rows.length,
    failing: rows.filter((r) => r.failing).length,
    running: rows.filter((r) => r.running).length,
    blocker: rows.filter((r) => r.blocker).length,
  };
}
