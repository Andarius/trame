import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type Block, getUdb, openInBrowser, type Udb } from "../api";
import { columnsOf, edgeGeometry, type EdgeGeo, type GEdge, type GNode } from "../md/graph";
import { renderInline } from "../md/md-inline";
import {
  computeWave,
  isWaveDb,
  itemsFromUdb,
  type Status,
  stagesFromPage,
  statusLabel,
  type Wave,
  type WaveItem,
  type WaveStage,
} from "./wave";

// The wave of a page: a side panel beside the spec, narrow by default, wider with
// the dependency graph, or full screen. wave.ts computes, this file only draws.

export type WaveMode = { open: boolean; width: number; full: boolean };
const NARROW = 372, WIDE = 640, WIDE_AT = 560;
const DEFAULT: WaveMode = { open: true, width: NARROW, full: false };
const modeKey = (pageId: string) => `trame.wave.${pageId}`;
function loadMode(pageId: string): WaveMode {
  try {
    return { ...DEFAULT, ...JSON.parse(localStorage.getItem(modeKey(pageId)) ?? "{}") };
  } catch {
    return DEFAULT;
  }
}

// The first database attached to the page that is a wave, polled while the page is open.
export function useWave(pageId: string, dbIds: string[]) {
  const [udb, setUdb] = useState<Udb | null>(null);
  const [mode, setModeState] = useState<WaveMode>(() => loadMode(pageId));
  useEffect(() => setModeState(loadMode(pageId)), [pageId]);
  const setMode = useCallback((m: WaveMode) => {
    setModeState(m);
    try {
      localStorage.setItem(modeKey(pageId), JSON.stringify(m));
    } catch { /* private mode: the width just isn't remembered */ }
  }, [pageId]);
  const ids = dbIds.join(",");
  useEffect(() => {
    let live = true, dbId: string | null = null;
    setUdb(null);
    const load = async () => {
      for (const id of dbId ? [dbId] : ids.split(",").filter(Boolean)) {
        const d = await getUdb(id).catch(() => null);
        if (!live) return;
        if (Array.isArray(d?.rows) && (dbId || isWaveDb(d))) {
          dbId = id;
          setUdb(d);
          return;
        }
      }
    };
    load();
    // rows change under agents and merges: follow them like the board does
    const t = setInterval(() => dbId && document.visibilityState === "visible" && load(), 5000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [ids]);
  return { udb, mode, setMode };
}

export function WaveToggle({ udb, mode, setMode }: { udb: Udb; mode: WaveMode; setMode: (m: WaveMode) => void }) {
  const merged = useMemo(() => {
    const w = computeWave(itemsFromUdb(udb, []));
    return `${w.items.filter((i) => i.state === "merged").length}/${w.items.length}`;
  }, [udb]);
  return (
    <button
      type="button"
      onClick={() => setMode({ ...mode, open: !mode.open, full: false })}
      title={mode.open ? "Hide the wave" : "Show the wave beside the page"}
      className={`flex shrink-0 items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11.5px] transition-colors ${
        mode.open ? "border-copper/60 text-copper" : "border-chipline text-ink-muted hover:text-ink-soft"
      }`}
    >
      <RouteIcon />
      Wave <span className="font-mono">{merged}</span>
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
const BTN = "flex shrink-0 items-center gap-1.5 rounded-md border border-chipline px-2 py-0.5 text-[11.5px] text-ink-soft hover:text-ink";

function Dot({ s }: { s: Status }) {
  return <span aria-hidden="true" className={`inline-block size-2 shrink-0 rounded-full ${DOT[s.kind]}`} />;
}
const svg = (d: ReactNode) => (
  <svg viewBox="0 0 24 24" className="size-3 shrink-0" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {d}
  </svg>
);
const RouteIcon = () =>
  svg(<><circle cx="6" cy="19" r="3" /><path d="M9 19h8.5a3.5 3.5 0 0 0 0-7h-11a3.5 3.5 0 0 1 0-7H15" /><circle cx="18" cy="5" r="3" /></>);
const MaxIcon = () =>
  svg(<path d="M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3" />);
const MinIcon = () =>
  svg(<path d="M8 3v3a2 2 0 0 1-2 2H3M21 8h-3a2 2 0 0 1-2-2V3M3 16h3a2 2 0 0 1 2 2v3M16 21v-3a2 2 0 0 1 2-2h3" />);
const WiderIcon = () => svg(<path d="m9 18-6-6 6-6M3 12h12M21 4v16" />);
const NarrowerIcon = () => svg(<path d="m15 18 6-6-6-6M21 12H9M3 4v16" />);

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

export function WavePanel({ udb, blocks, mode, setMode }: {
  udb: Udb;
  blocks: Block[];
  mode: WaveMode;
  setMode: (m: WaveMode) => void;
}) {
  const stages = useMemo(() => stagesFromPage(udb, blocks), [udb, blocks]);
  const wave = useMemo(() => computeWave(itemsFromUdb(udb, stages)), [udb, stages]);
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
    if (id && !mode.full) {
      document.querySelector(`[data-block-id="${CSS.escape(id)}"]`)?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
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

  const startDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    setDragging(true);
    const from = { x: e.clientX, w: mode.width };
    const move = (ev: MouseEvent) => {
      const w = Math.round(Math.min(Math.max(from.w - (ev.clientX - from.x), 320), innerWidth - 560));
      setMode({ ...mode, width: w });
    };
    const up = () => {
      setDragging(false);
      removeEventListener("mousemove", move);
      removeEventListener("mouseup", up);
    };
    addEventListener("mousemove", move);
    addEventListener("mouseup", up);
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
    <div className="flex items-end gap-2.5">
      <Counter wave={wave} />
      <span className="flex-1" />
      {mode.full
        ? (
          <button type="button" className={BTN} onClick={() => setMode({ ...mode, full: false })}>
            <MinIcon />Exit full screen
          </button>
        )
        : (
          <>
            <button
              type="button"
              className={BTN}
              onClick={() => setMode({ ...mode, width: wide ? NARROW : WIDE })}
              title={wide ? "Back to the summary" : "Add the graph"}
            >
              {wide ? <NarrowerIcon /> : <WiderIcon />}
              {wide ? "Narrower" : "Wider"}
            </button>
            <button type="button" className={BTN} onClick={() => setMode({ ...mode, full: true })} title="Full screen">
              <MaxIcon />
              {wide && "Full screen"}
            </button>
          </>
        )}
    </div>
  );

  return (
    <aside
      className={mode.full
        ? "min-h-0 flex-1 overflow-y-auto bg-canvas"
        : `relative min-h-0 shrink-0 overflow-y-auto overflow-x-hidden border-l border-line bg-panel ${dragging ? "" : "wave-panel"}`}
      style={mode.full ? undefined : { width: mode.width }}
    >
      {!mode.full && (
        <div
          onMouseDown={startDrag}
          title="Drag to resize"
          className="absolute inset-y-0 left-0 z-10 w-1.5 cursor-col-resize hover:bg-copper/30"
        />
      )}
      <div
        // keyed by layout: a switch replays the fade; the target width keeps the content
        // from reflowing while the panel eases open or closed around it
        key={layout}
        className={`wave-in flex flex-col gap-3 ${mode.full ? "mx-auto max-w-[1400px] px-6 py-5" : "p-4"}`}
        style={mode.full ? undefined : { width: mode.width }}
      >
        {head}
        <SegBar wave={wave} />
        {mode.full
          ? (
            <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_300px]">
              <div className="flex flex-col gap-2.5">
                <Chips wave={wave} onPick={setSel} />
                <CritLine wave={wave} />
              </div>
              <NextBox wave={wave} onPick={setSel} />
            </div>
          )
          : wide
          ? (
            <div className="grid grid-cols-2 items-start gap-3">
              <NextBox wave={wave} onPick={setSel} />
              <div className="flex flex-col gap-1.5 text-[12px]">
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
        {wide
          ? (
            <>
              <StageChips stages={stages} stats={stats} si={item ? null : si} onPick={(i) => pickStage(i === si ? null : i)} />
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
      </div>
    </aside>
  );
}

function Counter({ wave }: { wave: Wave }) {
  const merged = wave.items.filter((i) => i.state === "merged").length, total = wave.items.length;
  return (
    <div className="flex items-end gap-2.5">
      <div className="leading-none">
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
    <div className="flex gap-[3px]" aria-hidden="true">
      {segs.map((i) => (
        <span
          key={i.id}
          title={`${i.key} · ${statusLabel(wave.status.get(i.id)!)}`}
          className={`h-1.5 flex-1 rounded-full ${BAR[wave.status.get(i.id)!.kind]}`}
        />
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
  const chip = "inline-flex items-center gap-1.5 rounded-md border border-chipline px-2 py-0.5 text-ink-soft";
  return (
    <div className="flex flex-wrap gap-1.5 text-[11.5px]">
      {open.length > 0 && (
        <span className={chip}>
          <Dot s={{ kind: "open" }} />
          {open.length} PR{open.length > 1 ? "s" : ""} open
          {open.map((i) => keyBtn(i, onPick))}
        </span>
      )}
      {todo > 0 && (
        <span className={chip}>
          <Dot s={{ kind: "ready" }} />
          {todo} to code · {count("ready")} ready · {count("stackable")} stackable
        </span>
      )}
    </div>
  );
}

function NextBox({ wave, onPick }: { wave: Wave; onPick: (id: string) => void }) {
  const next = wave.next && wave.byId.get(wave.next.id)!;
  const merged = wave.items.every((i) => i.state === "merged");
  return (
    <div className="rounded-lg border border-line border-l-[3px] border-l-copper bg-block px-3 py-2">
      <div className={`${LABEL} text-ink-muted`}>Next action</div>
      {next
        ? (
          <>
            <button
              type="button"
              onClick={() => onPick(next.id)}
              className="mt-0.5 block text-left text-[13px] font-semibold text-ink hover:text-copper"
            >
              {wave.next!.verb} {next.key}
            </button>
            <div className="text-[11.5px] text-ink-muted">
              {next.title !== next.key && `${next.title} · `}unblocks {wave.downstream.get(next.id)} items
            </div>
            {next.pr && <PrLink url={next.pr} />}
          </>
        )
        : <div className="mt-0.5 text-[13px] text-ink-muted">{merged ? "Wave merged" : "Nothing ready"}</div>}
    </div>
  );
}

function CritLine({ wave }: { wave: Wave }) {
  if (!wave.critical.length) return null;
  return (
    <div className="text-[12px] leading-relaxed">
      <span className="text-ink-muted">Critical path</span>{" "}
      {wave.critical.map((id, i) => (
        <span key={id}>
          {i > 0 && <span className="text-ink-faint"> → </span>}
          <span className="font-mono text-copper">{wave.byId.get(id)!.key}</span>
        </span>
      ))}
      <span className="text-ink-faint"> · {wave.critical.length} steps</span>
      {wave.bottleneck && (
        <span className="text-ink-muted">
          {" "}· bottleneck <b className="font-mono font-medium text-ink">{wave.byId.get(wave.bottleneck)!.key}</b>{" "}
          ({wave.downstream.get(wave.bottleneck)} downstream)
        </span>
      )}
    </div>
  );
}

function PrLink({ url }: { url: string }) {
  return (
    <button type="button" onClick={() => void openInBrowser(url)} className="mt-1 text-[11.5px] text-copper hover:underline">
      Open PR ↗
    </button>
  );
}

function StageNo({ s, st }: { s: WaveStage; st: StageStat }) {
  return (
    <b className={`w-3.5 shrink-0 text-center font-mono text-[0.85em] font-bold ${st.done ? "text-live" : "text-copper"}`}>
      {st.done ? "✓" : s.n}
    </b>
  );
}

function StageChips({ stages, stats, si, onPick }: {
  stages: WaveStage[];
  stats: StageStat[];
  si: number | null;
  onPick: (i: number) => void;
}) {
  return (
    <ol className="flex list-none flex-wrap gap-1.5 p-0">
      {stages.map((s, i) => (
        <li key={s.n}>
          <button
            type="button"
            aria-current={i === si ? "step" : undefined}
            onClick={() => onPick(i)}
            className={`flex items-center gap-1.5 rounded-lg border px-2 py-0.5 text-[12px] transition-colors ${
              i === si ? "border-copper bg-copper/10 text-ink" : "border-chipline text-ink-soft hover:text-ink"
            }`}
          >
            <StageNo s={s} st={stats[i]} />
            {s.title}
            {stats[i].items.length > 0 && (
              <span className="font-mono text-[0.85em] text-ink-faint">{stats[i].merged}/{stats[i].items.length}</span>
            )}
            {s.flag && <span className="text-[0.85em] text-wait">{s.flag}</span>}
          </button>
        </li>
      ))}
    </ol>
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
        <div key={s.n}>
          <button
            type="button"
            onClick={() => onStage(i)}
            className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] ${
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
            <div className="pb-1.5 pl-8 pr-1 pt-1">
              <ItemList wave={wave} ids={stats[i].items.map((x) => x.id)} onPick={onPick} />
              {s.note && <p className="mt-2 text-[11.5px] leading-relaxed text-ink-muted">{renderInline(s.note)}</p>}
            </div>
          )}
        </div>
      ))}
    </div>
  );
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
  const box = useRef<HTMLDivElement | null>(null);
  const nodeEls = useRef(new Map<string, HTMLElement>());
  const [geo, setGeo] = useState<{ w: number; h: number; edges: EdgeGeo[] }>({ w: 0, h: 0, edges: [] });
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const draw = () => {
      const r = el.getBoundingClientRect();
      if (!r.width) return;
      setGeo({
        w: r.width,
        h: r.height,
        edges: edgeGeometry(r, (id) => nodeEls.current.get(id)?.getBoundingClientRect() ?? null, edges),
      });
    };
    const ro = new ResizeObserver(draw);
    ro.observe(el);
    nodeEls.current.forEach((n) => ro.observe(n));
    document.fonts?.ready.then(draw).catch(() => {});
    return () => ro.disconnect();
  }, [edges, vertical]);
  const critNodes = new Set(wave.critical);
  const node = (id: string) => {
    const i = wave.byId.get(id)!, s = wave.status.get(id)!, done = s.kind === "merged";
    return (
      <button
        key={id}
        type="button"
        ref={(el) => {
          if (el) nodeEls.current.set(id, el);
          else nodeEls.current.delete(id);
        }}
        onClick={() => onPick(id)}
        title={i.title}
        className={`rounded-lg border px-2 py-1 text-left transition-opacity ${vertical ? "w-[132px]" : "w-full"} ${
          done ? "bg-block" : "bg-panel"
        } ${critNodes.has(id) ? "border-copper/70" : "border-chipline"} ${sel === id ? "ring-2 ring-copper/50" : ""} ${
          lit && !lit.has(id) ? "opacity-35" : ""
        }`}
      >
        <span className={`block truncate text-[11.5px] font-medium ${done ? "text-ink-muted" : "text-ink"}`}>
          {vertical && i.key !== i.title && <b className="mr-1 font-mono font-semibold">{i.key}</b>}
          {i.title}
        </span>
        <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[10.5px] text-ink-muted">
          <Dot s={s} />
          {!vertical && i.key !== i.title && <span className="font-mono text-ink-soft">{i.key}</span>}
          <span className="truncate">{statusLabel(s)}</span>
        </span>
      </button>
    );
  };
  return (
    <div className="overflow-x-auto rounded-lg border border-line bg-block px-3 py-3">
      <div
        ref={box}
        className={vertical
          ? "relative isolate mx-auto flex w-max flex-col items-center gap-y-6"
          : "relative isolate grid w-full items-stretch gap-x-10"}
        style={vertical ? undefined : {
          gridTemplateColumns: `repeat(${ranks.length}, minmax(136px, 1fr))`,
          minWidth: ranks.length * 136 + (ranks.length - 1) * 40,
        }}
      >
        {ranks.map((rank, ri) => (
          <div
            key={ri}
            className={vertical ? "z-10 flex justify-center gap-2" : "z-10 flex min-w-0 flex-col justify-center gap-2.5"}
          >
            {rank.map((n) => node(n.id))}
          </div>
        ))}
        <svg
          className="pointer-events-none absolute inset-0 z-0 h-full w-full overflow-visible"
          viewBox={`0 0 ${geo.w} ${geo.h}`}
          aria-hidden="true"
        >
          <defs>
            {["base", "crit"].map((k) => (
              <g key={k} className={k === "crit" ? "text-copper" : "text-ink-faint"}>
                <marker id={`wave-${k}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
                  <path d="M0 0L10 5 0 10z" fill="currentColor" />
                </marker>
              </g>
            ))}
          </defs>
          {geo.edges.map((e) => {
            const on = crit.has(e.id);
            const [from, to] = e.id.split(">");
            const faded = lit && !(lit.has(from) && lit.has(to));
            return (
              <path
                key={e.key}
                d={e.d}
                fill="none"
                stroke="currentColor"
                strokeWidth={on ? 1.9 : 1.3}
                className={`${on ? "text-copper" : "text-ink-faint"} ${faded ? "opacity-20" : on ? "" : "opacity-70"}`}
                markerEnd={`url(#wave-${on ? "crit" : "base"})`}
              />
            );
          })}
        </svg>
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
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-1 text-[11px] text-ink-muted">
      {row.map(([s, t]) => (
        <span key={t} className="inline-flex items-center gap-1.5">
          <Dot s={s} />
          {t}
        </span>
      ))}
      <span className="inline-flex items-center gap-1.5">
        <span aria-hidden="true" className="inline-block h-0.5 w-4 rounded bg-copper" />
        critical path
      </span>
    </div>
  );
}

function ItemList({ wave, ids, onPick }: { wave: Wave; ids: string[]; onPick: (id: string) => void }) {
  if (!ids.length) return <div className="text-[12px] text-ink-faint">none</div>;
  return (
    <ul className="space-y-1">
      {ids.map((id) => {
        const i = wave.byId.get(id)!, s = wave.status.get(id)!;
        return (
          <li key={id}>
            <button
              type="button"
              onClick={() => onPick(id)}
              className="flex w-full min-w-0 items-center gap-2 text-left text-[12px] hover:text-copper"
            >
              <Dot s={s} />
              <span className="shrink-0 font-mono text-ink-soft">{i.key}</span>
              <span className="truncate text-ink-muted">
                {i.title !== i.key ? `${i.title} · ` : ""}
                {statusLabel(s)}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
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
    <div className={`grid gap-4 rounded-xl border border-line bg-block p-3.5 ${roomy ? "sm:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]" : "grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]"}`}>
      <div className="min-w-0">
        <div className={`${LABEL} text-copper`}>Stage {stage.n} · {stat.word}</div>
        <h3 className="mt-0.5 text-[14px] font-semibold leading-snug text-ink">{stage.title}</h3>
        {stage.points.length > 0 && (
          <ul className="mt-1.5 list-disc space-y-0.5 pl-4 text-[12px] leading-relaxed text-ink-soft">
            {stage.points.map((p, j) => <li key={j}>{renderInline(p)}</li>)}
          </ul>
        )}
        <div className="mt-2.5 flex items-center gap-2 text-[11.5px]">
          {([["← Previous", -1], ["Next →", 1]] as const).map(([t, d]) => (
            <button
              key={t}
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
      <div className="min-w-0 border-l-2 border-copper pl-3.5">
        <div className={`${LABEL} mb-1 text-ink-muted`}>In this stage</div>
        <ItemList wave={wave} ids={stat.items.map((i) => i.id)} onPick={onPick} />
        {stage.note && <p className="mt-2 text-[11.5px] leading-relaxed text-ink-muted">{renderInline(stage.note)}</p>}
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
    <div className={`grid gap-3.5 rounded-xl border border-line bg-block p-3.5 ${stacked ? "" : "grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1fr)]"}`}>
      <div className="min-w-0">
        <div className={`${LABEL} flex items-center gap-1.5 text-ink-muted`}>
          <Dot s={s} />
          {item.key !== item.title && <span className="font-mono normal-case">{item.key}</span>}
          {statusLabel(s)}
          {wave.critical.includes(item.id) && <span className="text-copper">· critical path</span>}
        </div>
        <h3 className="mt-0.5 text-[14px] font-semibold leading-snug text-ink">{item.title}</h3>
        <div className="mt-0.5 text-[12px] text-ink-muted">{wave.downstream.get(item.id)} unmerged items wait on it</div>
        <div className="flex items-center gap-3">
          {item.pr && <PrLink url={item.pr} />}
          <button type="button" onClick={() => onPick(null)} className="mt-1 text-[11.5px] text-ink-muted hover:text-ink">
            Back to the stage
          </button>
        </div>
      </div>
      <div className={`min-w-0 ${stacked ? "" : "border-l-2 border-line pl-3.5"}`}>
        <div className={`${LABEL} mb-1 text-ink-muted`}>Unblocked by</div>
        <ItemList wave={wave} ids={item.deps.filter((d) => wave.byId.has(d))} onPick={onPick} />
      </div>
      <div className={`min-w-0 ${stacked ? "" : "border-l-2 border-copper pl-3.5"}`}>
        <div className={`${LABEL} mb-1 text-ink-muted`}>Unblocks</div>
        <ItemList wave={wave} ids={wave.dependents.get(item.id) ?? []} onPick={onPick} />
      </div>
    </div>
  );
}
