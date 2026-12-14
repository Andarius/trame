// DESCRIPTION: compare UI perf recordings (JSONL from the in-app recorder) side by side as one HTML page:
// navigations by destination and by hop, API calls (client vs server time), input latency.
// USAGE: node scripts/perf-report.ts [label=path[#engine] ...] [--out file.html]
// EXAMPLES: node scripts/perf-report.ts live=.scratch/perf/live seeded=app/web/test-results/perf-log
//           node scripts/perf-report.ts react=runs/react solid=runs/solid   (two sources add a Δ column)
//           node scripts/perf-report.ts desktop=~/.local/share/trame/perf seeded=app/web/test-results/perf-log#webkit
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

type Api = { path: string; ms: number; server: number | null };
type Nav = { kind: "nav"; to: string; from: string | null; trigger: string; settled: number; response: number | null; jank: number; dom: number; timedOut: boolean; api: Api[]; at: string; engine: string; ui: string };
type Input = { kind: "input"; route: string; type: string; ms: number[]; at: string; engine: string; ui: string };
type Rec = Nav | Input;
type Source = { label: string; path: string; recs: Rec[] };

const DEFAULTS: [string, string][] = [
  ["live", ".scratch/perf/live"],
  ["desktop", join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local/share"), "trame/perf")],
  ["seeded", "app/web/test-results/perf-log"],
];

/** `path#engine` keeps the records of one engine (webkit, chrome, firefox). */
function load(label: string, spec: string): Source {
  const [path, engine] = spec.split("#", 2);
  const files = statSync(path).isDirectory()
    ? readdirSync(path).filter((f) => f.endsWith(".jsonl")).sort().map((f) => join(path, f))
    : [path];
  const recs = files.flatMap((f) =>
    readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
      .filter((r) => r.v === 1 && (!engine || r.engine.startsWith(`${engine}/`)))
  );
  return { label, path: spec, recs };
}

const pct = (xs: number[], p: number) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
};
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&${{ "&": "amp", "<": "lt", ">": "gt", '"': "quot" }[c]};`);
const ms = (v: number | null) => (v === null ? "—" : `${Math.round(v)}`);

/** One table: a row per key, a column group per source, and Δ p50 when comparing two. */
function table(title: string, note: string, sources: Source[], rowsOf: (s: Source) => Map<string, number[][]>, cols: [string, (v: number[][]) => number | null][], sortBy = 1) {
  const per = sources.map(rowsOf);
  const keys = [...new Set(per.flatMap((m) => [...m.keys()]))];
  const val = (i: number, k: string, c: number) => {
    const v = per[i].get(k);
    return v ? cols[c][1](v) : null;
  };
  keys.sort((a, b) => (val(0, b, sortBy) ?? -1) - (val(0, a, sortBy) ?? -1));
  const delta = sources.length === 2;
  const head = sources.map((s) => `<th colspan="${cols.length}">${esc(s.label)}</th>`).join("") + (delta ? "<th>Δ p50</th>" : "");
  const sub = sources.map(() => cols.map(([c]) => `<th>${c}</th>`).join("")).join("") + (delta ? "<th></th>" : "");
  const body = keys.map((k) => {
    const cells = sources.map((_, i) => cols.map((_, c) => `<td>${ms(val(i, k, c))}</td>`).join("")).join("");
    let d = "";
    if (delta) {
      const [a, b] = [val(0, k, 1), val(1, k, 1)];
      d = a && b ? `<td class="${b > a * 1.1 ? "worse" : b < a * 0.9 ? "better" : ""}">${b > a ? "+" : ""}${Math.round(((b - a) / a) * 100)}%</td>` : "<td>—</td>";
    }
    return `<tr><th class="k">${esc(k)}</th>${cells}${d}</tr>`;
  }).join("");
  return `<h2>${title}</h2><p class="note">${note}</p><table><thead><tr><th></th>${head}</tr><tr><th></th>${sub}</tr></thead><tbody>${body}</tbody></table>`;
}

const group = <T>(xs: T[], key: (x: T) => string | null, vals: (x: T) => number[]) => {
  const m = new Map<string, number[][]>();
  for (const x of xs) {
    const k = key(x);
    if (k === null) continue;
    const v = vals(x);
    const rows = m.get(k) ?? v.map(() => []);
    v.forEach((n, i) => rows[i].push(n));
    m.set(k, rows);
  }
  return m;
};
const navs = (s: Source) => s.recs.filter((r): r is Nav => r.kind === "nav");
const NAV_COLS: [string, (v: number[][]) => number | null][] = [
  ["n", (v) => v[0].length],
  ["p50", (v) => pct(v[0], 0.5)],
  ["p95", (v) => pct(v[0], 0.95)],
  ["paint p50", (v) => pct(v[1].filter((x) => x >= 0), 0.5)],
  ["jank p95", (v) => pct(v[2], 0.95)],
  ["dom", (v) => pct(v[3], 0.5)],
];
const navVals = (r: Nav) => [r.settled, r.response ?? -1, r.jank, r.dom];

const args = process.argv.slice(2);
const outAt = args.indexOf("--out");
const out = resolve(outAt >= 0 ? args.splice(outAt, 2)[1] : ".scratch/perf/report.html");
const specs = args.length ? args.map((a) => a.split("=", 2) as [string, string]) : DEFAULTS.filter(([, p]) => existsSync(p));
if (!specs.length) throw new Error("no recordings found; pass label=path (a .jsonl file or a folder of them)");
const sources = specs.map(([l, p]) => load(l, resolve(p.replace(/^~(?=\/)/, homedir()))));

const summary = sources.map((s) => {
  const at = s.recs.map((r) => r.at).sort();
  const tags = [...new Set(s.recs.map((r) => `${r.ui} · ${r.engine}`))].join(", ");
  return `<li><b>${esc(s.label)}</b>: ${s.recs.length} records, ${at[0]?.slice(0, 16) ?? "—"} → ${at.at(-1)?.slice(0, 16) ?? "—"} · ${esc(tags)} · <code>${esc(s.path)}</code></li>`;
}).join("");

const html = `<!doctype html><meta charset="utf-8"><title>Trame perf report</title>
<style>
:root{color-scheme:light dark;font:13px/1.45 system-ui,sans-serif}
body{margin:24px auto;max-width:1400px;padding:0 16px}
table{border-collapse:collapse;margin-bottom:28px;font-variant-numeric:tabular-nums}
th,td{padding:3px 9px;text-align:right;border-bottom:1px solid #8883}
th.k{text-align:left;font-weight:500;font-family:ui-monospace,monospace;font-size:12px}
thead th{font-weight:600}.note{color:#888;margin-top:-6px}
.worse{color:#d33;font-weight:600}.better{color:#2a2;font-weight:600}
</style>
<h1>Trame perf report</h1><ul>${summary}</ul>
<p class="note">All times in ms. Settled = input (or URL change) → page painted with no DOM change and no API call in flight for 300 ms. Paint = input → first frame showing a change. Jank = frame time over 50 ms while settling.</p>
${table("Navigations by destination", "Where it is slow to land, whatever the previous view.", sources, (s) => group(navs(s).filter((r) => r.trigger !== "load"), (r) => r.to, navVals), NAV_COLS)}
${table("Navigations by hop", "The exact from → to pairs; the tour (app/web/e2e-perf/tour.perf.ts) replays the slow ones.", sources, (s) => group(navs(s).filter((r) => r.trigger !== "load"), (r) => `${r.from} → ${r.to}`, navVals), NAV_COLS)}
${table("App start", "Load → first settle.", sources, (s) => group(navs(s).filter((r) => r.trigger === "load"), (r) => r.to, navVals), NAV_COLS)}
${table("API calls during navigations", "Server = the backend's Server-Timing; the gap to p95 is queueing (browser or a busy backend).", sources, (s) =>
  group(navs(s).flatMap((r) => r.api), (a) => a.path, (a) => [a.ms, a.server ?? -1]), [
    ["n", (v) => v[0].length],
    ["p50", (v) => pct(v[0], 0.5)],
    ["p95", (v) => pct(v[0], 0.95)],
    ["server p95", (v) => pct(v[1].filter((x) => x >= 0), 0.95)],
  ], 2)}
${table("Input latency", "Key or pointer → next frame, per view.", sources, (s) => {
  const m = new Map<string, number[][]>();
  for (const r of s.recs) if (r.kind === "input") m.set(`${r.route} · ${r.type}`, [[...m.get(`${r.route} · ${r.type}`)?.[0] ?? [], ...r.ms]]);
  return m;
}, [
  ["n", (v) => v[0].length],
  ["p50", (v) => pct(v[0], 0.5)],
  ["p95", (v) => pct(v[0], 0.95)],
  ["max", (v) => Math.max(...v[0])],
], 2)}`;

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, html);
console.log(`file://${out}`);
