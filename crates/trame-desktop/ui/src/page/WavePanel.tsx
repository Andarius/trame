// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/page/WavePanel.tsx (licenses/trame-MIT.txt).
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";
import { ArrowLeftFromLine, ArrowRightFromLine, Maximize, Minimize, Route } from "lucide-react";
import { type Block, getUdb, openInBrowser, type PrInfo, prInfo, type Udb } from "../api";
import { columnsOf, edgeGeometry, type EdgeGeo, type GEdge, type GNode } from "../md/graph";
import { Inline } from "../md/md-inline";
import { scrollElementIntoView, type HostRef } from "../reconciler";
import { resolvedTheme, subscribeResolvedTheme } from "../reconciler/services";
import {
  computeWave,
  isWaveDb,
  itemsFromUdb,
  repoCounts,
  repoRows,
  type Status,
  stagesFromPage,
  statusLabel,
  type Wave,
  type WaveItem,
  type WaveStage,
  withLive,
} from "./wave";
import { ChecksView, FilterChips, type RepoFilter, RepoList, RepoTable } from "./RepoView";
import type { RepoRow } from "./wave";
import { useEased, useEnter } from "./wave-motion";

// The wave of a page: a side panel beside the spec, narrow by default, wider with
// the dependency graph, or full screen. wave.ts computes, this file only draws.

export type WaveMode = { open: boolean; width: number; full: boolean; tab?: "repos" | "stages" };
const NARROW = 372, WIDE = 640, WIDE_AT = 560;
const DEFAULT: WaveMode = { open: true, width: NARROW, full: false };
const modeKey = (pageId: string) => `trame.wave.${pageId}`;
function loadMode(pageId: string): WaveMode {
  try {
    return { ...DEFAULT, ...JSON.parse(globalThis.localStorage?.getItem(modeKey(pageId)) ?? "{}") };
  } catch {
    return DEFAULT;
  }
}

// Each PR link's live state and checks: all once, then every minute those not merged or closed
// (the backend caches a minute too). A few at a time, so a big wave doesn't start dozens of `gh`.
function useLivePrs(urls: string[]): ReadonlyMap<string, PrInfo> {
  const [live, setLive] = useState<ReadonlyMap<string, PrInfo>>(new Map());
  const key = urls.join("\n");
  useEffect(() => {
    let on = true;
    const known = new Map<string, PrInfo>();
    const read = async (list: string[]) => {
      const queue = [...list];
      const worker = async () => {
        for (let url = queue.shift(); url && on; url = queue.shift()) {
          const info = await prInfo(url);
          if (info.state !== "unknown" || !known.has(url)) known.set(url, info);
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
      if (on) setLive(new Map(known));
    };
    const all = key ? key.split("\n") : [];
    void read(all);
    const t = setInterval(() => void read(all.filter((u) => !["merged", "closed"].includes(known.get(u)?.state ?? ""))), 60_000);
    return () => {
      on = false;
      clearInterval(t);
    };
  }, [key]);
  return live;
}

// The first database attached to the page that is a wave, polled while the page is open.
export function useWave(pageId: string, dbIds: string[]) {
  const [udb, setUdb] = useState<Udb | null>(null);
  const [mode, setModeState] = useState<WaveMode>(() => loadMode(pageId));
  useEffect(() => setModeState(loadMode(pageId)), [pageId]);
  const setMode = useCallback((m: WaveMode) => {
    setModeState(m);
    try {
      globalThis.localStorage?.setItem(modeKey(pageId), JSON.stringify(m));
    } catch { /* the width just isn't remembered */ }
  }, [pageId]);
  const ids = dbIds.join(",");
  useEffect(() => {
    let live = true, dbId: string | null = null;
    setUdb(null);
    const load = async () => {
      for (const id of dbId ? [dbId] : ids.split(",").filter(Boolean)) {
        const d = await getUdb(id).catch(() => null);
        if (!live) return;
        if (d && Array.isArray(d.rows) && (dbId || isWaveDb(d))) {
          dbId = id;
          // an unchanged poll keeps the state, so nothing re-renders or re-measures
          setUdb((prev) => JSON.stringify(prev) === JSON.stringify(d) ? prev : d);
          return;
        }
      }
    };
    void load();
    // rows change under agents and merges: follow them like the board does
    const t = setInterval(() => dbId && void load(), 5000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [ids]);
  const urls = useMemo(() => (udb ? [...new Set(itemsFromUdb(udb, []).flatMap((i) => (i.pr ? [i.pr] : [])))] : []), [udb]);
  const live = useLivePrs(urls);
  return { udb, live, mode, setMode };
}

export function WaveToggle({ udb, live, mode, setMode }: {
  udb: Udb;
  live: ReadonlyMap<string, PrInfo>;
  mode: WaveMode;
  setMode: (m: WaveMode) => void;
}) {
  const merged = useMemo(() => {
    const w = computeWave(withLive(itemsFromUdb(udb, []), live));
    return `${w.items.filter((i) => i.state === "merged").length}/${w.items.length}`;
  }, [udb, live]);
  return (
    <button
      id="wave-toggle"
      type="button"
      onClick={() => setMode({ ...mode, open: !mode.open, full: false })}
      title={mode.open ? "Hide the wave" : "Show the wave beside the page"}
      className={`flex shrink-0 flex-row items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11.5px] ${
        mode.open ? "border-copper/60 text-copper" : "border-chipline text-ink-muted hover:text-ink-soft"
      }`}
    >
      <Route size={12} />
      <span>Wave</span>
      <span className="font-mono">{merged}</span>
    </button>
  );
}

const DOT: Record<Status["kind"], string> = {
  merged: "bg-live",
  open: "bg-chart-1",
  stacked: "bg-chart-1",
  ready: "border-[1.5px] border-ink-soft",
  stackable: "border-[1.5px] border-dashed border-ink-muted",
  blocked: "border-[1.5px] border-ink-faint",
};
const BAR: Record<Status["kind"], string> = {
  merged: "bg-live",
  open: "bg-chart-1",
  stacked: "bg-chart-1/60",
  ready: "bg-ink-muted/70",
  stackable: "bg-ink-faint/50",
  blocked: "bg-chipline",
};
const ORDER: Status["kind"][] = ["merged", "open", "stacked", "ready", "stackable", "blocked"];
const LABEL = "text-[10.5px] font-semibold uppercase tracking-wider";
const BTN = "flex shrink-0 flex-row items-center gap-1.5 rounded-md border border-chipline px-2 py-0.5 text-[11.5px] text-ink-soft hover:text-ink";

function Dot({ s }: { s: Status }) {
  return <div aria-hidden="true" className={`size-2 shrink-0 rounded-full ${DOT[s.kind]}`} />;
}

type StageStat = { items: WaveItem[]; merged: number; word: string; done: boolean };
function stageStat(w: Wave, s: WaveStage): StageStat {
  const items = w.items.filter((i) => i.stage === s.n);
  const merged = items.filter((i) => i.state === "merged").length;
  const done = items.length > 0 && merged === items.length && !s.flag;
  const word = s.flag ?? (done
    ? "done"
    : items.some((i) => i.state !== "todo") || merged
    ? "in the wave"
    : items.length
    ? "not started"
    : "no items");
  return { items, merged, word, done };
}

// The panel's box: it eases to a new width (the content keeps the target width, so it never reflows meanwhile).
function Frame({ full, width, animate, children }: { full: boolean; width: number; animate: boolean; children: ReactNode }) {
  const shown = useEased(width, animate);
  return full
    ? <div id="wave-panel" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto bg-canvas">{children}</div>
    : (
      <div
        id="wave-panel"
        className="relative flex min-h-0 shrink-0 flex-col overflow-x-hidden overflow-y-auto border-l border-line bg-panel"
        style={{ width: shown }}
      >
        {children}
      </div>
    );
}

// The layout's content, fading and sliding in from the side; keyed by layout, a switch replays it.
function Enter({ className, style, children }: { className: string; style?: React.CSSProperties; children: ReactNode }) {
  const p = useEnter();
  return <div className={`relative ${className}`} style={{ ...style, opacity: p, left: 16 * (1 - p) }}>{children}</div>;
}

export function WavePanel({ udb, live, blocks, mode, setMode }: {
  udb: Udb;
  live: ReadonlyMap<string, PrInfo>;
  blocks: Block[];
  mode: WaveMode;
  setMode: (m: WaveMode) => void;
}) {
  const stages = useMemo(() => stagesFromPage(udb, blocks), [udb, blocks]);
  const wave = useMemo(() => computeWave(withLive(itemsFromUdb(udb, stages), live)), [udb, stages, live]);
  const rows = useMemo(() => repoRows(wave, blocks, live), [wave, blocks, live]);
  // Repos leads once the wave spans repos; a one-repo wave reads better as stages
  const tab = rows.length ? mode.tab ?? (rows.length > 1 ? "repos" : "stages") : "stages";
  const [filter, setFilter] = useState<RepoFilter>("all");
  const [ciFor, setCiFor] = useState<string | null>(null);
  const ciRow = ciFor ? rows.find((r) => r.prs.some((p) => p.item.id === ciFor)) : undefined;
  const ciPr = ciRow?.prs.find((p) => p.item.id === ciFor);
  // a repo's section is on the page: leave full screen to show it
  const showSection = (id: string) => {
    if (mode.full) setMode({ ...mode, full: false });
    setTimeout(() => scrollElementIntoView(`block-${id}`), mode.full ? 250 : 0);
  };
  const blocked = new Map(
    rows.filter((r) => r.blocker && r.stage !== null).map((r) => [r.stage!, `blocked by ${r.repo}${r.prs[0] ? ` ${r.prs[0].item.key}` : ""}`]),
  );
  const stats = stages.map((s) => stageStat(wave, s));
  const [picked, setPicked] = useState<number | null | undefined>(undefined);
  const [sel, setSel] = useState<string | null>(null);
  // opens on the first stage with work left
  const auto = stats.findIndex((s) => s.items.some((i) => i.state !== "merged"));
  const si = picked === undefined ? (auto >= 0 ? auto : null) : picked;
  const item = sel ? wave.byId.get(sel) ?? null : null;
  const pickStage = (i: number | null) => {
    setSel(null);
    setPicked(i);
    const id = i === null ? undefined : stages[i].headingId;
    // the stage's prose is a section of the page: bring it into view
    if (id && !mode.full) scrollElementIntoView(`block-${id}`);
  };
  const lit = item
    ? new Set([item.id, ...item.deps, ...(wave.dependents.get(item.id) ?? [])])
    : si !== null
    ? new Set(stats[si].items.map((i) => i.id))
    : null;
  const wide = mode.full || mode.width >= WIDE_AT;
  const layout = mode.full ? "full" : wide ? "wide" : "narrow";
  // a drag follows the pointer; only the buttons animate
  const [dragging, setDragging] = useState(false);
  const from = useRef({ x: 0, w: 0 });
  const overlay = useRef<HostRef>(null);

  const drag = (e: { clientX: number }) => {
    const room = overlay.current?.getBoundingClientRect().width ?? 0;
    const w = Math.round(Math.min(Math.max(from.current.w - (e.clientX - from.current.x), 320), Math.max(320, room - 560)));
    if (w !== mode.width) setMode({ ...mode, width: w });
  };

  const card = item
    ? <ItemCard wave={wave} item={item} onPick={setSel} stacked={!wide} />
    : si !== null && wide
    ? (
      <StageCard
        stage={stages[si]}
        stat={stats[si]}
        wave={wave}
        index={si}
        count={stages.length}
        onStep={(d) => pickStage((si + d + stages.length) % stages.length)}
        onPick={setSel}
        roomy={mode.full}
      />
    )
    : null;

  const head = (
    <div className="flex flex-row items-end gap-2.5">
      <Counter wave={wave} />
      <div className="flex-1" />
      {mode.full
        ? (
          <button id="wave-exit-full" type="button" className={BTN} onClick={() => setMode({ ...mode, full: false })}>
            <Minimize size={12} />
            <span>Exit full screen</span>
          </button>
        )
        : (
          <>
            <button
              id="wave-width"
              type="button"
              className={BTN}
              onClick={() => setMode({ ...mode, width: wide ? NARROW : WIDE })}
              title={wide ? "Back to the summary" : "Add the graph"}
            >
              {wide ? <ArrowRightFromLine size={12} /> : <ArrowLeftFromLine size={12} />}
              <span>{wide ? "Narrower" : "Wider"}</span>
            </button>
            <button id="wave-full" type="button" className={BTN} onClick={() => setMode({ ...mode, full: true })} title="Full screen">
              <Maximize size={12} />
              {wide && <span>Full screen</span>}
            </button>
          </>
        )}
    </div>
  );

  return (
    <>
      {/* over the whole page while dragging, so the drag never loses the mouse */}
      {dragging && (
        <div id="wave-drag" ref={overlay} className="absolute inset-0 z-40 cursor-col-resize" onMouseMove={drag} onMouseUp={(e) => { drag(e); setDragging(false); }} />
      )}
      <Frame full={mode.full} width={mode.width} animate={!dragging}>
        {!mode.full && (
          <div
            id="wave-resize"
            onMouseDown={(e) => {
              from.current = { x: e.clientX, w: mode.width };
              setDragging(true);
            }}
            title="Drag to resize"
            className="absolute inset-y-0 left-0 z-10 w-1.5 cursor-col-resize hover:bg-copper/30"
          />
        )}
        <Enter
          key={layout}
          className={`flex flex-col gap-3 ${mode.full ? "mx-auto w-full max-w-[1400px] px-6 py-5" : "shrink-0 p-4"}`}
          style={mode.full ? undefined : { width: mode.width }}
        >
          {head}
          <SegBar wave={wave} />
          {mode.full
            ? (
              <div className="flex flex-row gap-4">
                <div className="flex min-w-0 flex-1 flex-col gap-2.5">
                  <Chips wave={wave} onPick={setSel} />
                  <CritLine wave={wave} />
                </div>
                <div className="w-[300px] shrink-0"><NextBox wave={wave} onPick={setSel} /></div>
              </div>
            )
            : wide
            ? (
              <div className="flex flex-row items-start gap-3">
                <div className="min-w-0 flex-1 basis-0"><NextBox wave={wave} onPick={setSel} /></div>
                <div className="flex min-w-0 flex-1 basis-0 flex-col gap-1.5 text-[12px]">
                  <CritLine wave={wave} />
                  <Chips wave={wave} onPick={setSel} />
                </div>
              </div>
            )
            : (
              <>
                <NextBox wave={wave} onPick={setSel} />
                <CritLine wave={wave} />
              </>
            )}
          {rows.length > 0 && (
            <div className="flex flex-row flex-wrap items-center gap-2.5 border-t border-line pt-3">
              <div className="flex flex-row gap-0.5 rounded-lg border border-line bg-panel p-0.5">
                {([["repos", "Repos", rows.length], ["stages", wide ? "Stages & graph" : "Stages", stages.length]] as const).map(([k, label, n]) => (
                  <button
                    key={k}
                    id={`wave-tab-${k}`}
                    type="button"
                    onClick={() => setMode({ ...mode, tab: k })}
                    className={`flex flex-row items-center gap-1.5 rounded-md px-2.5 text-[12px] leading-[21px] ${
                      tab === k ? "bg-tab-active font-medium text-ink" : "text-ink-muted hover:text-ink-soft"
                    }`}
                  >
                    <span>{label}</span>
                    <span className="text-[10.5px] text-ink-faint">{n}</span>
                  </button>
                ))}
              </div>
              {tab === "repos" && <MergedToday rows={rows} />}
              <div className="flex-1" />
              {tab === "repos" && <FilterChips counts={repoCounts(rows)} filter={filter} onFilter={setFilter} compact={!mode.full} />}
            </div>
          )}
          {tab === "repos"
            ? mode.full
              ? (
                <>
                  <StageChips
                    stages={stages}
                    stats={stats}
                    si={null}
                    blocked={blocked}
                    onPick={(i) => {
                      setMode({ ...mode, tab: "stages" });
                      pickStage(i);
                    }}
                  />
                  <RepoTable rows={rows} filter={filter} wave={wave} live={live} ciFor={ciFor} onCi={setCiFor} onSection={showSection} />
                </>
              )
              : ciRow && ciPr
              ? <ChecksView wave={wave} rows={rows} row={ciRow} pr={ciPr} onClose={() => setCiFor(null)} back />
              : <RepoList rows={rows} filter={filter} ciFor={ciFor} onCi={setCiFor} onSection={showSection} />
            : wide
            ? (
              <>
                <StageChips stages={stages} stats={stats} si={item ? null : si} blocked={blocked} onPick={(i) => pickStage(i === si ? null : i)} />
                <WaveGraph wave={wave} lit={lit} sel={sel} vertical={!mode.full} onPick={(id) => setSel(id === sel ? null : id)} />
                <Legend />
                {card}
              </>
            )
            : (
              <>
                {card}
                <StageRail
                  stages={stages}
                  stats={stats}
                  si={item ? null : si}
                  wave={wave}
                  onStage={(i) => pickStage(i === si ? null : i)}
                  onPick={setSel}
                />
              </>
            )}
        </Enter>
      </Frame>
      {/* full screen: a PR's checks slide over the table's right side; its repo and CI columns stay in view */}
      {mode.full && tab === "repos" && ciRow && ciPr && (
        <div
          id="wave-checks-drawer"
          className="absolute inset-y-0 right-0 flex w-[440px] flex-col overflow-y-auto border-l border-line bg-panel p-4 shadow-2xl"
        >
          <ChecksView wave={wave} rows={rows} row={ciRow} pr={ciPr} onClose={() => setCiFor(null)} />
        </div>
      )}
    </>
  );
}

// "15 merged today in 4 repos": a fact of the day, not a filter
function MergedToday({ rows }: { rows: RepoRow[] }) {
  const n = rows.reduce((a, r) => a + r.mergedToday, 0), repos = rows.filter((r) => r.mergedToday).length;
  if (!n) return null;
  return <span className="text-[12px] text-ink-muted">{n} merged today in {repos} repo{repos > 1 ? "s" : ""}</span>;
}

function Counter({ wave }: { wave: Wave }) {
  const merged = wave.items.filter((i) => i.state === "merged").length, total = wave.items.length;
  return (
    <div id="wave-counter" className="flex flex-row items-end gap-2.5">
      <div className="flex flex-row items-baseline leading-none">
        <span className="text-[26px] font-semibold tracking-tight text-ink">{merged}</span>
        <span className="text-[17px] text-ink-faint">/{total}</span>
      </div>
      <span className={`${LABEL} pb-0.5 text-ink-muted`}>merged · {total ? Math.round((merged / total) * 100) : 0}%</span>
    </div>
  );
}

function SegBar({ wave }: { wave: Wave }) {
  const segs = [...wave.items].sort((a, b) =>
    ORDER.indexOf(wave.status.get(a.id)!.kind) - ORDER.indexOf(wave.status.get(b.id)!.kind)
  );
  return (
    <div className="flex flex-row gap-[3px]" aria-hidden="true">
      {segs.map((i) => (
        <div key={i.id} className={`h-1.5 flex-1 rounded-full ${BAR[wave.status.get(i.id)!.kind]}`} />
      ))}
    </div>
  );
}

const keyBtn = (i: WaveItem, onPick: (id: string) => void) => (
  <button key={i.id} type="button" onClick={() => onPick(i.id)} className="font-mono text-ink hover:text-copper">
    {i.key}
  </button>
);

function Chips({ wave, onPick }: { wave: Wave; onPick: (id: string) => void }) {
  const kinds = wave.items.map((i) => wave.status.get(i.id)!.kind);
  const count = (...k: Status["kind"][]) => kinds.filter((x) => k.includes(x)).length;
  const open = wave.items.filter((i) => i.state === "pr");
  const todo = count("ready", "stackable", "blocked");
  const chip = "flex flex-row items-center gap-1.5 rounded-md border border-chipline px-2 py-0.5 text-ink-soft";
  return (
    <div className="flex flex-row flex-wrap gap-1.5 text-[11.5px]">
      {open.length > 0 && (
        <div className={chip}>
          <Dot s={{ kind: "open" }} />
          <span>{open.length} PR{open.length > 1 ? "s" : ""} open</span>
          {open.map((i) => keyBtn(i, onPick))}
        </div>
      )}
      {todo > 0 && (
        <div className={chip}>
          <Dot s={{ kind: "ready" }} />
          <span>{todo} to code · {count("ready")} ready · {count("stackable")} stackable</span>
        </div>
      )}
    </div>
  );
}

function NextBox({ wave, onPick }: { wave: Wave; onPick: (id: string) => void }) {
  const next = wave.next && wave.byId.get(wave.next.id)!;
  const merged = wave.items.every((i) => i.state === "merged");
  return (
    <div id="wave-next" className="flex flex-row overflow-hidden rounded-lg border border-line bg-block">
      <div className="w-[3px] shrink-0 bg-copper" />
      <div className="flex min-w-0 flex-1 flex-col px-3 py-2">
      <span className={`${LABEL} text-ink-muted`}>Next action</span>
      {next
        ? (
          <>
            <button
              id="wave-next-action"
              type="button"
              onClick={() => onPick(next.id)}
              className="mt-0.5 text-left text-[13px] font-semibold text-ink hover:text-copper"
            >
              {wave.next!.verb} {next.key}
            </button>
            <span className="text-[11.5px] text-ink-muted">
              {next.title !== next.key && `${next.title} · `}unblocks {wave.downstream.get(next.id)} items
            </span>
            {next.pr && <PrLink url={next.pr} />}
          </>
        )
        : <span className="mt-0.5 text-[13px] text-ink-muted">{merged ? "Wave merged" : "Nothing ready"}</span>}
      </div>
    </div>
  );
}

function CritLine({ wave }: { wave: Wave }) {
  if (!wave.critical.length) return null;
  return (
    <div id="wave-critical" className="flex flex-row flex-wrap items-baseline gap-x-1 text-[12px] leading-relaxed">
      <span className="text-ink-muted">Critical path</span>
      {wave.critical.map((id, i) => (
        <div key={id} className="flex flex-row items-baseline gap-x-1">
          {i > 0 && <span className="text-ink-faint">→</span>}
          <span className="font-mono text-copper">{wave.byId.get(id)!.key}</span>
        </div>
      ))}
      <span className="text-ink-faint">· {wave.critical.length} steps</span>
      {wave.bottleneck && (
        <>
          <span className="text-ink-muted">· bottleneck</span>
          <span className="font-mono font-medium text-ink">{wave.byId.get(wave.bottleneck)!.key}</span>
          <span className="text-ink-muted">({wave.downstream.get(wave.bottleneck)} downstream)</span>
        </>
      )}
    </div>
  );
}

function PrLink({ url }: { url: string }) {
  return (
    <button type="button" onClick={() => void openInBrowser(url)} className="mt-1 self-start text-[11.5px] text-copper hover:underline">
      Open PR ↗
    </button>
  );
}

function StageNo({ s, st }: { s: WaveStage; st: StageStat }) {
  return (
    <span className={`w-3.5 shrink-0 text-center font-mono text-[10.5px] font-bold ${st.done ? "text-live" : "text-copper"}`}>
      {st.done ? "✓" : s.n}
    </span>
  );
}

function StageChips({ stages, stats, si, blocked, onPick }: {
  stages: WaveStage[];
  stats: StageStat[];
  si: number | null;
  blocked?: ReadonlyMap<number, string>; // stage → "blocked by analytics #33"
  onPick: (i: number) => void;
}) {
  return (
    <div className="flex flex-row flex-wrap gap-1.5">
      {stages.map((s, i) => (
        <button
          key={s.n}
          id={`wave-stage-chip-${s.n}`}
          type="button"
          aria-current={i === si ? "step" : undefined}
          onClick={() => onPick(i)}
          className={`flex flex-row items-center gap-1.5 rounded-lg border px-2 py-0.5 text-[12px] ${
            i === si ? "border-copper bg-copper/10 text-ink" : blocked?.has(s.n) ? "border-blocked/50 text-ink-soft hover:text-ink" : "border-chipline text-ink-soft hover:text-ink"
          }`}
        >
          <StageNo s={s} st={stats[i]} />
          <span>{s.title}</span>
          {stats[i].items.length > 0 && (
            <span className="font-mono text-[10.5px] text-ink-faint">{stats[i].merged}/{stats[i].items.length}</span>
          )}
          {s.flag && <span className="text-[10.5px] text-wait">{s.flag}</span>}
          {blocked?.has(s.n) && <span className="text-[10.5px] text-blocked">{blocked.get(s.n)}</span>}
        </button>
      ))}
    </div>
  );
}

function StageRail({ stages, stats, si, wave, onStage, onPick }: {
  stages: WaveStage[];
  stats: StageStat[];
  si: number | null;
  wave: Wave;
  onStage: (i: number) => void;
  onPick: (id: string) => void;
}) {
  return (
    <div className="flex flex-col gap-0.5">
      {stages.map((s, i) => (
        <div key={s.n} className="flex flex-col">
          <button
            id={`wave-stage-${s.n}`}
            type="button"
            onClick={() => onStage(i)}
            className={`flex w-full flex-row items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] ${
              i === si ? "bg-block text-ink ring-1 ring-copper" : "text-ink-soft hover:bg-hover"
            }`}
          >
            <StageNo s={s} st={stats[i]} />
            <span className="min-w-0 flex-1 truncate">{s.title}</span>
            <span className="shrink-0 font-mono text-[11px] text-ink-muted">
              {s.flag ?? (stats[i].items.length ? `${stats[i].merged}/${stats[i].items.length}` : "")}
            </span>
          </button>
          {i === si && (
            <div className="flex flex-col pb-1.5 pl-8 pr-1 pt-1">
              <ItemList wave={wave} ids={stats[i].items.map((x) => x.id)} onPick={onPick} />
              {s.note && <Inline text={s.note} size={11.5} className="mt-2 text-[11.5px] leading-relaxed text-ink-muted" />}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

const edgeColors = { light: { base: "#8a91a0", crit: "#c98a63" }, dark: { base: "#6b7385", crit: "#c98a63" } };

// The edges as one measured SVG image over the node boxes, as the graph fence draws them.
function edgeImage(w: number, h: number, edges: EdgeGeo[], crit: Set<string>, lit: Set<string> | null, theme: "light" | "dark") {
  const colors = edgeColors[theme];
  const paths = edges.map((e) => {
    const on = crit.has(e.id);
    const [from, to] = e.id.split(">");
    const faded = lit && !(lit.has(from) && lit.has(to));
    const opacity = faded ? 0.2 : on ? 1 : 0.7;
    return `<path d="${e.d}" fill="none" stroke="${on ? colors.crit : colors.base}" stroke-width="${on ? 1.9 : 1.3}" opacity="${opacity}" marker-end="url(#${on ? "c" : "b"})"/>`;
  });
  const marker = (id: string, color: string) =>
    `<marker id="${id}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0L10 5 0 10z" fill="${color}"/></marker>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w * 2}" height="${h * 2}" viewBox="0 0 ${w} ${h}"><defs>${marker("b", colors.base)}${marker("c", colors.crit)}</defs>${paths.join("")}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function WaveGraph({ wave, lit, sel, vertical, onPick }: {
  wave: Wave;
  lit: Set<string> | null;
  sel: string | null;
  vertical: boolean;
  onPick: (id: string) => void;
}) {
  const { ranks, edges } = useMemo(() => {
    const edges: GEdge[] = wave.items.flatMap((i) =>
      i.deps.filter((d) => wave.byId.has(d)).map((d) => ({ from: d, to: i.id }))
    );
    const nodes = new Map<string, GNode>(wave.items.map((i) => [i.id, { id: i.id, title: i.title }]));
    return { ranks: columnsOf(nodes, edges), edges };
  }, [wave]);
  const crit = useMemo(() => {
    const c = wave.critical;
    return new Set(c.slice(1).map((id, i) => `${c[i]}>${id}`));
  }, [wave]);
  const theme = useSyncExternalStore(subscribeResolvedTheme, resolvedTheme);
  const box = useRef<HostRef>(null);
  const nodeEls = useRef(new Map<string, HostRef>());
  const [geo, setGeo] = useState<{ w: number; h: number; edges: EdgeGeo[] }>({ w: 0, h: 0, edges: [] });
  const [layout, relayout] = useReducer((n: number) => n + 1, 0);
  // the nodes move with the box: measure again whenever it is laid out
  useLayoutEffect(() => {
    const bounds = box.current?.getBoundingClientRect();
    if (!bounds?.width || !bounds.height) return;
    const next = {
      w: Math.ceil(bounds.width),
      h: Math.ceil(bounds.height),
      edges: edgeGeometry(bounds, (id) => {
        const r = nodeEls.current.get(id)?.getBoundingClientRect();
        return r?.width ? r : null;
      }, edges),
    };
    setGeo((prev) => JSON.stringify(prev) === JSON.stringify(next) ? prev : next);
  }, [edges, vertical, layout]);
  const image = useMemo(
    () => geo.edges.length ? edgeImage(geo.w, geo.h, geo.edges, crit, lit, theme) : undefined,
    [geo, crit, lit, theme],
  );
  const critNodes = new Set(wave.critical);
  const node = (id: string) => {
    const i = wave.byId.get(id)!, s = wave.status.get(id)!, done = s.kind === "merged";
    return (
      <button
        key={id}
        id={`wave-node-${id}`}
        type="button"
        ref={(el) => {
          if (el) nodeEls.current.set(id, el);
          else nodeEls.current.delete(id);
        }}
        onClick={() => onPick(id)}
        title={i.title}
        className={`flex flex-col rounded-lg border px-2 py-1 text-left ${vertical ? "w-[132px] shrink-0" : "w-full min-w-0"} ${
          done ? "bg-block" : "bg-panel"
        } ${critNodes.has(id) ? "border-copper/70" : "border-chipline"} ${sel === id ? "ring-2 ring-copper/50" : ""} ${
          lit && !lit.has(id) ? "opacity-35" : ""
        }`}
      >
        <div className={`flex min-w-0 flex-row items-baseline gap-1 text-[11.5px] font-medium ${done ? "text-ink-muted" : "text-ink"}`}>
          {vertical && i.key !== i.title && <span className="shrink-0 font-mono font-semibold">{i.key}</span>}
          <span className="min-w-0 truncate">{i.title}</span>
        </div>
        <div className="mt-0.5 flex min-w-0 flex-row items-center gap-1.5 text-[10.5px] text-ink-muted">
          <Dot s={s} />
          {!vertical && i.key !== i.title && <span className="shrink-0 font-mono text-ink-soft">{i.key}</span>}
          <span className="min-w-0 truncate">{statusLabel(s)}</span>
        </div>
      </button>
    );
  };
  return (
    <div id="wave-graph" className="flex flex-row overflow-x-auto rounded-lg border border-line bg-block px-3 py-3">
      <div
        ref={box}
        onLayout={relayout}
        className={vertical
          ? "relative mx-auto flex shrink-0 flex-col items-center gap-y-6"
          : "relative flex w-full flex-row items-stretch gap-x-10"}
        style={vertical ? undefined : { minWidth: ranks.length * 136 + (ranks.length - 1) * 40 }}
      >
        {ranks.map((rank, ri) => (
          <div
            key={ri}
            className={vertical
              ? "z-10 flex flex-row justify-center gap-2"
              : "z-10 flex min-w-[136px] flex-1 flex-col justify-center gap-2.5"}
          >
            {rank.map((n) => node(n.id))}
          </div>
        ))}
        {image && (
          <img
            id="wave-edges"
            alt=""
            className="pointer-events-none absolute left-0 top-0 z-20"
            width={geo.w}
            height={geo.h}
            src={image}
          />
        )}
      </div>
    </div>
  );
}

function Legend() {
  const row: [Status, string][] = [
    [{ kind: "merged" }, "merged"],
    [{ kind: "open" }, "PR open"],
    [{ kind: "ready" }, "ready"],
    [{ kind: "stackable" }, "stackable"],
    [{ kind: "blocked" }, "blocked"],
  ];
  return (
    <div className="flex flex-row flex-wrap items-center gap-x-4 gap-y-1 px-1 text-[11px] text-ink-muted">
      {row.map(([s, t]) => (
        <div key={t} className="flex flex-row items-center gap-1.5">
          <Dot s={s} />
          <span>{t}</span>
        </div>
      ))}
      <div className="flex flex-row items-center gap-1.5">
        <div aria-hidden="true" className="h-0.5 w-4 shrink-0 rounded bg-copper" />
        <span>critical path</span>
      </div>
    </div>
  );
}

function ItemList({ wave, ids, onPick }: { wave: Wave; ids: string[]; onPick: (id: string) => void }) {
  if (!ids.length) return <span className="text-[12px] text-ink-faint">none</span>;
  return (
    <div className="flex flex-col gap-1">
      {ids.map((id) => {
        const i = wave.byId.get(id)!, s = wave.status.get(id)!;
        return (
          <button
            key={id}
            id={`wave-item-${id}`}
            type="button"
            onClick={() => onPick(id)}
            className="flex w-full min-w-0 flex-row items-center gap-2 text-left text-[12px] hover:text-copper"
          >
            <Dot s={s} />
            <span className="shrink-0 font-mono text-ink-soft">{i.key}</span>
            <span className="min-w-0 truncate text-ink-muted">
              {i.title !== i.key ? `${i.title} · ` : ""}
              {statusLabel(s)}
            </span>
          </button>
        );
      })}
    </div>
  );
}

function StageCard({ stage, stat, wave, index, count, onStep, onPick, roomy }: {
  stage: WaveStage;
  stat: StageStat;
  wave: Wave;
  index: number;
  count: number;
  onStep: (d: number) => void;
  onPick: (id: string) => void;
  roomy: boolean;
}) {
  return (
    <div id="wave-stage-card" className="flex flex-row gap-4 rounded-xl border border-line bg-block p-3.5">
      <div className={`flex min-w-0 basis-0 flex-col ${roomy ? "grow-[1.3]" : "grow-[1.1]"}`}>
        <span className={`${LABEL} text-copper`}>Stage {stage.n} · {stat.word}</span>
        <span className="mt-0.5 text-[14px] font-semibold leading-snug text-ink">{stage.title}</span>
        {stage.points.length > 0 && (
          <div className="mt-1.5 flex flex-col gap-0.5">
            {stage.points.map((p, j) => (
              <div key={j} className="flex flex-row gap-1.5 text-[12px] leading-relaxed text-ink-soft">
                <span className="shrink-0">•</span>
                <Inline text={p} size={12} className="text-[12px] text-ink-soft" />
              </div>
            ))}
          </div>
        )}
        <div className="mt-2.5 flex flex-row items-center gap-2 text-[11.5px]">
          {([["← Previous", -1], ["Next →", 1]] as const).map(([t, d]) => (
            <button
              key={t}
              id={d < 0 ? "wave-stage-prev" : "wave-stage-next"}
              type="button"
              onClick={() => onStep(d)}
              className="rounded-md border border-chipline px-2 py-0.5 text-ink-soft hover:text-ink"
            >
              {t}
            </button>
          ))}
          <span className="text-ink-muted">Stage {index + 1} of {count}</span>
        </div>
      </div>
      <div className="flex min-w-0 grow basis-0 flex-col border-l-2 border-copper pl-3.5">
        <span className={`${LABEL} mb-1 text-ink-muted`}>In this stage</span>
        <ItemList wave={wave} ids={stat.items.map((i) => i.id)} onPick={onPick} />
        {stage.note && <Inline text={stage.note} size={11.5} className="mt-2 text-[11.5px] leading-relaxed text-ink-muted" />}
      </div>
    </div>
  );
}

function ItemCard({ wave, item, onPick, stacked }: {
  wave: Wave;
  item: WaveItem;
  onPick: (id: string | null) => void;
  stacked: boolean;
}) {
  const s = wave.status.get(item.id)!;
  return (
    <div id="wave-item-card" className={`flex rounded-xl border border-line bg-block p-3.5 ${stacked ? "flex-col gap-3.5" : "flex-row gap-3.5"}`}>
      <div className="flex min-w-0 grow-[1.2] basis-0 flex-col">
        <div className={`${LABEL} flex flex-row items-center gap-1.5 text-ink-muted`}>
          <Dot s={s} />
          {item.key !== item.title && <span className="font-mono normal-case">{item.key}</span>}
          <span>{statusLabel(s)}</span>
          {wave.critical.includes(item.id) && <span className="text-copper">· critical path</span>}
        </div>
        <span className="mt-0.5 text-[14px] font-semibold leading-snug text-ink">{item.title}</span>
        <span className="mt-0.5 text-[12px] text-ink-muted">{wave.downstream.get(item.id)} unmerged items wait on it</span>
        <div className="flex flex-row items-center gap-3">
          {item.pr && <PrLink url={item.pr} />}
          <button id="wave-item-back" type="button" onClick={() => onPick(null)} className="mt-1 text-[11.5px] text-ink-muted hover:text-ink">
            Back to the stage
          </button>
        </div>
      </div>
      <div className={`flex min-w-0 grow basis-0 flex-col ${stacked ? "" : "border-l-2 border-line pl-3.5"}`}>
        <span className={`${LABEL} mb-1 text-ink-muted`}>Unblocked by</span>
        <ItemList wave={wave} ids={item.deps.filter((d) => wave.byId.has(d))} onPick={onPick} />
      </div>
      <div className={`flex min-w-0 grow basis-0 flex-col ${stacked ? "" : "border-l-2 border-copper pl-3.5"}`}>
        <span className={`${LABEL} mb-1 text-ink-muted`}>Unblocks</span>
        <ItemList wave={wave} ids={wave.dependents.get(item.id) ?? []} onPick={onPick} />
      </div>
    </div>
  );
}
