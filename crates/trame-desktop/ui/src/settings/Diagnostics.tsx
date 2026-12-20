// Adapted from Trame app/web/src/app/Diagnostics.tsx (licenses/trame-MIT.txt).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type BoardView,
  type DiagProcess,
  type Diagnostics as Snapshot,
  type PluginManifest,
  type ViewUsageStore,
  getDiagnostics,
  getPlugins,
  getSettings,
  getViewUsage,
  resetViewUsage,
} from "../api";
import { flushViewUsage } from "../app/view-usage";
import { buildUsageRows, formatDwell, type UsageRow } from "../app/view-usage-model";
import { registry } from "../plugins";
import { CanvasPlot } from "../charts/CanvasPlot";
import { label as SECTION_LABEL } from "../modals/modal-ui";
import type { CanvasShape, Point } from "../reconciler/canvas";
import { SegToggle, timeAgo } from "../screens/controls";
import { appConfirm } from "../term/controls";
import { useScale } from "./preferences";


const PERIOD_MS = 2000;
const HISTORY = 90; // 3 minutes of samples

type Sample = { at: number; rss: number; cpu: number; httpBytes: number };

export const formatBytes = (n: number | null | undefined): string => {
  if (n == null) return "—";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
};

export const formatDuration = (s: number): string => {
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${Math.floor(s % 60)}s`;
};

const formatCount = (n: number | null | undefined): string => (n == null ? "—" : n.toLocaleString());

// CPU share of one core between two samples (ms timestamps, cumulative CPU seconds)
export const cpuRate = (prevAt: number, prevCpu: number, at: number, cpu: number): number | null => {
  if (at <= prevAt) return null;
  return Math.max(0, (cpu - prevCpu) / ((at - prevAt) / 1000));
};

// Trame's own processes; what runs in its terminals is counted apart
const totals = (s: Snapshot) => {
  const own = s.processes.filter((p) => !p.terminal);
  return {
    rss: own.reduce((a, p) => a + p.rss, 0),
    cpu: own.reduce((a, p) => a + p.cpuSeconds, 0),
    swap: own.reduce((a, p) => a + (p.swap ?? 0), 0),
    terminalRss: s.processes.reduce((a, p) => a + (p.terminal ? p.rss : 0), 0),
  };
};

function Sparkline({ values, max, color, label, format }: {
  values: number[];
  max?: number;
  color: string;
  label: string;
  format: (value: number) => string;
}) {
  const height = 36;
  const scale = useScale();
  const limit = (max ?? Math.max(1e-9, ...values)) * 1.15;
  return (
    <CanvasPlot height={height} label={label} draw={(width, hover) => {
      const graphHeight = height * scale;
      const points = values.map((value, index): Point => [
        values.length > 1 ? index * (width - 4) / (values.length - 1) + 2 : width - 2,
        graphHeight - 2 - Math.min(value, limit) / limit * (graphHeight - 4),
      ]);
      if (points.length < 2) return { shapes: [] };
      const area: Point[] = [...points, [width - 2, graphHeight], [2, graphHeight]];
      const shapes: CanvasShape[] = [
        { kind: "path", points: area, color, opacity: 0.12 },
        { kind: "path", points, color, stroke: 1.4 * scale },
      ];
      if (!hover) return { shapes };
      const index = Math.min(points.length - 1, Math.max(0, Math.round(hover.x * (points.length - 1) / width)));
      const [x, y] = points[index];
      shapes.push({ kind: "circle", x, y, radius: 2.5 * scale, color });
      return { shapes, tip: { x, y, label, items: [{ label: format(values[index]), color }] } };
    }} />
  );
}

function Tile({ label, value, hint, children }: { label: string; value: string; hint?: string; children?: React.ReactNode }) {
  return (
    <div className="flex min-w-[200px] flex-1 flex-col gap-1 rounded-lg border border-line bg-panel px-4 py-3">
      <span className={SECTION_LABEL}>{label.toUpperCase()}</span>
      <div className="flex flex-row items-end justify-between gap-3">
        <div className="flex min-w-0 flex-col">
          <span className="text-[20px] font-semibold leading-tight text-ink">{value}</span>
          {hint && <span className="text-[11px] text-ink-faint">{hint}</span>}
        </div>
        <div className="w-[160px] shrink-0">{children}</div>
      </div>
    </div>
  );
}

const Row = ({ label, value }: { label: string; value: string }) => (
  <div className="flex flex-row items-baseline justify-between gap-4 text-[12.5px]">
    <span className="text-ink-muted">{label}</span>
    <span className="tabular-nums text-ink">{value}</span>
  </div>
);

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-[240px] flex-1 flex-col gap-1.5 rounded-lg border border-line bg-panel px-4 py-3">
      <div className={`${SECTION_LABEL} pb-1`}>{title.toUpperCase()}</div>
      {children}
    </div>
  );
}

const ROLE_HINT: Record<string, string> = {
  backend: "the app itself: HTTP API, sync, terminals",
  renderer: "Embedded renderer",
  "webkit network": "WebKit's HTTP process for the UI",
  "webkit gpu": "WebKit's GPU process",
  "plugin host": "out-of-tree plugins",
  "postgres supervisor": "keeps PostgreSQL tied to the app's lifetime",
  "postgres server": "the bundled PostgreSQL",
  "postgres worker": "a PostgreSQL connection or helper",
  "terminal shell": "a shell opened from Terminals",
};

type UsageFilter = "all" | "used" | "unused";
type UsageSort = "visits" | "dwell" | "last";
type UsageScope = "all" | "top";

const USAGE_FILTERS = [
  { value: "all", label: "All" },
  { value: "used", label: "Used" },
  { value: "unused", label: "Never used" },
];
const USAGE_SCOPES = [
  { value: "all", label: "With sub-views" },
  { value: "top", label: "Top-level only" },
];
const USAGE_SORTS = [
  { value: "visits", label: "Visits" },
  { value: "dwell", label: "Time" },
  { value: "last", label: "Last used" },
];

function formatSince(iso: string | null): string {
  if (!iso) return "not started yet";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  return `since ${d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}`;
}

function sortUsage(rows: UsageRow[], sort: UsageSort): UsageRow[] {
  return [...rows].sort((a, b) => {
    if (sort === "dwell") {
      return (b.dwellMs - a.dwellMs) || (b.visits - a.visits) || a.label.localeCompare(b.label);
    }
    if (sort === "last") {
      const al = a.lastSeen ?? "";
      const bl = b.lastSeen ?? "";
      if (al !== bl) return bl.localeCompare(al);
      return (b.visits - a.visits) || a.label.localeCompare(b.label);
    }
    return (b.visits - a.visits) || (b.dwellMs - a.dwellMs) || a.label.localeCompare(b.label);
  });
}

function ViewUsageSection() {
  const [store, setStore] = useState<ViewUsageStore | null>(null);
  const [plugins, setPlugins] = useState<PluginManifest[]>([]);
  const [boardViews, setBoardViews] = useState<BoardView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<UsageFilter>("all");
  const [scope, setScope] = useState<UsageScope>("all");
  const [sort, setSort] = useState<UsageSort>("visits");

  const load = useCallback(async () => {
    try {
      await flushViewUsage();
      const [usage, pluginList, settings] = await Promise.all([
        getViewUsage(),
        getPlugins().catch(() => [] as PluginManifest[]),
        getSettings().catch(() => null),
      ]);
      setStore(usage);
      setPlugins(pluginList);
      setBoardViews(settings?.boardViews ?? []);
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const allRows = useMemo(
    () => buildUsageRows(
      store?.views ?? {},
      plugins.filter((p) => p.enabled && (registry.find(p.id)?.Panel || registry.failures.has(p.id))),
      boardViews,
    ),
    [store, plugins, boardViews],
  );
  const scopedRows = useMemo(
    () => (scope === "top" ? allRows.filter((r) => !r.sub) : allRows),
    [allRows, scope],
  );
  const usedCount = useMemo(() => scopedRows.filter((r) => r.visits > 0).length, [scopedRows]);
  const unusedCount = scopedRows.length - usedCount;
  const visibleRows = useMemo(() => {
    const filtered = filter === "used"
      ? scopedRows.filter((r) => r.visits > 0)
      : filter === "unused"
      ? scopedRows.filter((r) => r.visits === 0)
      : scopedRows;
    return sortUsage(filtered, sort);
  }, [scopedRows, filter, sort]);

  const onReset = async () => {
    const ok = await appConfirm("Reset local view usage history on this machine?", "Reset");
    if (!ok) return;
    try {
      const fresh = await resetViewUsage();
      setStore(fresh);
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  };

  return (
    <div id="diagnostics-view-usage" className="overflow-x-auto rounded-lg border border-line bg-panel">
      <div className="flex flex-row flex-wrap items-center gap-2 border-b border-line-soft px-4 py-2.5">
        <span className={SECTION_LABEL}>VIEW USAGE</span>
        <span className="text-[11.5px] text-ink-faint">
          {`${formatSince(store?.since ?? null)} · ${usedCount} used · ${unusedCount} never used`}
        </span>
        {error && <span className="text-[11.5px] text-blocked">{`· ${error}`}</span>}
        <span className="flex-1" />
        <SegToggle options={USAGE_FILTERS} value={filter} onChange={(v) => setFilter(v as UsageFilter)} />
        <SegToggle options={USAGE_SCOPES} value={scope} onChange={(v) => setScope(v as UsageScope)} />
        <SegToggle options={USAGE_SORTS} value={sort} onChange={(v) => setSort(v as UsageSort)} />
        <button
          id="view-usage-refresh"
          type="button"
          className="rounded-md border border-chipline px-2 py-1 text-[11px] text-ink-muted hover:text-ink-soft"
          onClick={() => void load()}
        >
          Refresh
        </button>
        <button
          id="view-usage-reset"
          type="button"
          className="rounded-md border border-chipline px-2 py-1 text-[11px] text-ink-muted hover:text-blocked"
          onClick={() => void onReset()}
        >
          Reset
        </button>
      </div>
      <div className="flex min-w-[680px] flex-col text-[12px]">
        <div className={`flex flex-row items-center gap-2 px-4 py-2 ${SECTION_LABEL}`}>
          <span className="min-w-[240px] flex-1">VIEW</span>
          <span className="w-28 shrink-0">GROUP</span>
          <span className="w-16 shrink-0 text-right">VISITS</span>
          <span className="w-20 shrink-0 text-right">TIME</span>
          <span className="w-14 shrink-0 text-right">DAYS</span>
          <span className="w-24 shrink-0 text-right">LAST USED</span>
        </div>
        {visibleRows.length === 0 ? (
          <span className="border-t border-line-soft px-4 py-3 text-[12px] text-ink-faint">
            {filter === "unused" ? "Every tracked view has been visited at least once." : "No matching views."}
          </span>
        ) : visibleRows.map((row) => {
          const unused = row.visits === 0;
          return (
            <div
              key={row.id}
              className={`flex flex-row items-center gap-2 border-t border-line-soft px-4 py-1.5 ${unused ? "opacity-55" : ""}`}
            >
              <div className="flex min-w-[240px] flex-1 flex-row items-baseline gap-2 overflow-hidden">
                <span className={`shrink-0 ${row.sub ? "pl-3 text-ink-soft" : "text-ink"}`}>{row.label}</span>
                <span className="min-w-0 truncate text-[10.5px] text-ink-faint">{row.id}</span>
              </div>
              <span className="w-28 shrink-0 truncate text-[11px] text-ink-muted">{row.group}</span>
              <span className="w-16 shrink-0 text-right tabular-nums text-ink-soft">{formatCount(row.visits)}</span>
              <span className="w-20 shrink-0 text-right tabular-nums text-ink-soft">{formatDwell(row.dwellMs)}</span>
              <span className="w-14 shrink-0 text-right tabular-nums text-ink-soft">{row.days > 0 ? formatCount(row.days) : "—"}</span>
              <span className="w-24 shrink-0 text-right text-[11.5px] text-ink-muted">
                {row.lastSeen ? timeAgo(row.lastSeen) : "never"}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function Diagnostics() {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<Sample[]>([]);
  const prevProcs = useRef<Map<number, { at: number; cpu: number }>>(new Map());
  const [rates, setRates] = useState<Map<number, number>>(new Map());
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (!live) return;
      try {
        const s = await getDiagnostics();
        if (!live) return;
        const at = Date.parse(s.sampledAt);
        const t = totals(s);
        setSnap(s);
        setError(null);
        setHistory((h) => [...h, { at, rss: t.rss, cpu: t.cpu, httpBytes: s.traffic.httpBytesIn + s.traffic.httpBytesOut }].slice(-HISTORY));
        const next = new Map<number, number>();
        for (const p of s.processes) {
          const prev = prevProcs.current.get(p.pid);
          const r = prev ? cpuRate(prev.at, prev.cpu, at, p.cpuSeconds) : null;
          if (r != null) next.set(p.pid, r);
        }
        prevProcs.current = new Map(s.processes.map((p) => [p.pid, { at, cpu: p.cpuSeconds }]));
        setRates(next);
      } catch (e) {
        if (live) setError(String(e));
      }
      if (live && !paused) timer = setTimeout(tick, PERIOD_MS);
    };
    if (!paused) void tick();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [paused]);

  const series = useMemo(() => {
    const rss = history.map((s) => s.rss);
    const cpu = history.slice(1).map((s, i) => cpuRate(history[i].at, history[i].cpu, s.at, s.cpu) ?? 0);
    const net = history.slice(1).map((s, i) => cpuRate(history[i].at, history[i].httpBytes, s.at, s.httpBytes) ?? 0);
    return { rss, cpu, net };
  }, [history]);

  if (!snap) {
    return <span className="p-6 text-ink-muted">{error ? `Diagnostics unavailable: ${error}` : "Sampling…"}</span>;
  }
  const t = totals(snap);
  const cpuNow = series.cpu.at(-1) ?? 0;
  const netNow = series.net.at(-1) ?? 0;
  const sys = snap.system;
  const memUsed = sys.memTotal != null && sys.memAvailable != null ? sys.memTotal - sys.memAvailable : null;
  // postgres names its helpers in their process title (checkpointer, walwriter, a client connection)
  const byRole = (p: DiagProcess) => (p.role === "postgres worker" && p.args.length ? p.args.join(" ") : ROLE_HINT[p.role] ?? p.name);

  return (
    <div id="diagnostics-loaded" className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
      <div className="flex flex-col gap-4">
        <div className="flex flex-row flex-wrap items-center gap-3 text-[12px] text-ink-muted">
          <span>
            Trame v{snap.version} · pid {snap.pid} · up {formatDuration(snap.uptimeSeconds)}
          </span>
          <span className="text-ink-faint">{paused ? "Paused" : `sampled every ${PERIOD_MS / 1000}s`}{error ? ` · last fetch failed: ${error}` : ""}</span>
          <span className="flex-1" />
          <button
            id={paused ? "diagnostics-resume" : "diagnostics-pause"}
            type="button"
            className="rounded-md border border-chipline px-2.5 py-1 text-[11.5px] text-ink-muted hover:text-ink-soft"
            onClick={() => setPaused((p) => !p)}
          >
            {paused ? "Resume" : "Pause"}
          </button>
        </div>

        <div className="flex flex-row flex-wrap gap-3">
          <Tile
            label="Memory"
            value={formatBytes(t.rss)}
            hint={[
              t.swap > 0 ? `+ ${formatBytes(t.swap)} swapped out` : "resident",
              t.terminalRss > 0 && `${formatBytes(t.terminalRss)} more in terminals`,
            ].filter(Boolean).join(" · ")}
          >
            <Sparkline values={series.rss} color="chart-1" label="Memory" format={formatBytes} />
          </Tile>
          <Tile
            label="CPU"
            value={`${Math.round(cpuNow * 100)}%`}
            hint={`of one core${sys.cpus ? ` · ${sys.cpus} cores` : ""} · ${formatDuration(t.cpu)} total`}
          >
            <Sparkline values={series.cpu} max={Math.max(1, ...series.cpu)} color="chart-3" label="CPU" format={(value) => `${Math.round(value * 100)}%`} />
          </Tile>
          <Tile label="Local HTTP" value={`${formatBytes(netNow)}/s`} hint={`${formatCount(snap.traffic.httpRequests)} requests since start`}>
            <Sparkline values={series.net} color="chart-4" label="Local HTTP" format={(value) => `${formatBytes(value)}/s`} />
          </Tile>
        </div>

        <div className="overflow-x-auto rounded-lg border border-line bg-panel">
          <div className="flex min-w-[740px] flex-col text-[12px]">
            <div className={`flex flex-row items-center gap-2 px-4 py-2 ${SECTION_LABEL}`}>
              <span className="min-w-[210px] flex-1">PROCESS</span>
              {["PID", "MEMORY", "SWAP", "CPU", "THREADS", "FDS", "SOCKETS"].map((heading) => (
                <span key={heading} className="w-16 shrink-0 text-right">{heading}</span>
              ))}
            </div>
            {snap.processes.map((p) => {
              const rate = rates.get(p.pid);
              const depth = p.pid === snap.pid ? 0 : p.ppid === snap.pid ? 1 : 2;
              const cells = [p.pid, formatBytes(p.rss), p.swap ? formatBytes(p.swap) : "—",
                rate == null ? "…" : `${Math.round(rate * 100)}%`,
                formatCount(p.threads), formatCount(p.fds), formatCount(p.sockets)];
              return (
                <div key={p.pid} className={`flex flex-row items-center gap-2 border-t border-line-soft px-4 py-1.5 ${p.terminal ? "opacity-60" : ""}`}>
                  <div className="flex min-w-[210px] flex-1 flex-row items-baseline gap-2 overflow-hidden" style={{ paddingLeft: depth * 14 }}>
                    <span className="shrink-0 text-ink">{p.terminal && p.role === "process" ? "in terminal" : p.role}</span>
                    <span className="min-w-0 truncate text-[11px] text-ink-faint" title={[p.name, ...p.args].join(" ")}>{byRole(p)}</span>
                  </div>
                  {cells.map((cell, i) => <span key={i} className="w-16 shrink-0 text-right text-ink-soft">{cell}</span>)}
                </div>
              );
            })}
          </div>
        </div>

        <div className="flex flex-row flex-wrap gap-3">
          <Card title="Hub sync">
            <Row label="Last sync" value={snap.lastSync ? `${timeAgo(snap.lastSync.at)} · ${snap.lastSync.pulled}↓ ${snap.lastSync.pushed}↑` : "never"} />
            <Row label="Requests" value={formatCount(snap.traffic.hubRequests)} />
            <Row label="Sent" value={formatBytes(snap.traffic.hubBytesOut)} />
            <Row label="Received" value={formatBytes(snap.traffic.hubBytesIn)} />
            <Row label="Realtime messages" value={`${formatCount(snap.traffic.wsMessages)} · ${formatBytes(snap.traffic.wsBytesIn)}`} />
          </Card>
          <Card title="Local HTTP">
            <Row label="Requests" value={formatCount(snap.traffic.httpRequests)} />
            <Row label="Received" value={formatBytes(snap.traffic.httpBytesIn)} />
            <Row label="Sent" value={formatBytes(snap.traffic.httpBytesOut)} />
            <Row label="Sockets open" value={formatCount(snap.processes.reduce((a, p) => a + (p.sockets ?? 0), 0))} />
          </Card>
          <Card title="Database">
            <Row label="Size on disk" value={formatBytes(snap.db?.size)} />
            <Row label="Connections" value={formatCount(snap.db?.connections)} />
          </Card>
          <Card title="This window">
            <Row label="Samples kept" value={`${history.length} / ${HISTORY}`} />
          </Card>
          <Card title="System">
            <Row label="Memory used" value={memUsed != null ? `${formatBytes(memUsed)} / ${formatBytes(sys.memTotal)}` : formatBytes(sys.memTotal)} />
            <Row label="Load (1 · 5 · 15 min)" value={sys.load ? sys.load.map((l) => l.toFixed(2)).join(" · ") : "—"} />
          </Card>
        </div>

        <ViewUsageSection />
      </div>
    </div>
  );
}
