// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/page/wave.ts (licenses/trame-MIT.txt).
// A wave: a multi-PR initiative read live from a database attached to a page.
// The rows hold the items, their state and their dependencies; the page's
// headings named like the Stage column's options hold each stage's prose.
// Pure — WavePanel.tsx renders it.

import type { Block, Udb } from "../api";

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

// Stages from the Stage column's options, in order; prose from the page section whose heading matches.
export function stagesFromPage(udb: Udb, blocks: Block[]): WaveStage[] {
  const opts = stageProp(udb)?.config.options ?? [];
  return opts.map((o, i) => {
    const num = o.name.match(NUMBERED);
    const stage: WaveStage = { n: num ? Number(num[1]) : i + 1, title: o.name.replace(NUMBERED, "").trim(), points: [] };
    const at = blocks.findIndex((b) => b.type === "heading" && norm(b.text) === stage.title.toLowerCase());
    if (at < 0) return stage;
    const h = blocks[at] as { text: string; id?: string };
    if (h.id) stage.headingId = h.id;
    const pill = h.text.match(PILL);
    if (pill) stage.flag = pill[1].trim();
    for (const b of blocks.slice(at + 1)) {
      if (b.type === "heading") break;
      if (b.type !== "text") continue;
      for (const raw of b.text.split("\n")) {
        const line = raw.trim();
        if (!line || line.startsWith("```")) continue;
        if (line.startsWith(">")) {
          const note = line.slice(1).trim();
          stage.note = stage.note ? `${stage.note} ${note}` : note;
        } else stage.points.push(line.replace(/^[-*]\s+/, ""));
      }
    }
    return stage;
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
};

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
    return {
      id: r.id,
      key: k || t,
      title: t,
      stage: stage ? stageNo(text(stage, r.vals[stage.id])) : null,
      state: state ? stateOf(text(state, r.vals[state.id])) : "todo",
      deps: deps ? (r.relations[deps.id] ?? []).map((c) => c.id) : [],
      ...(p ? { pr: p } : {}),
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
