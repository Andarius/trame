// Adapted from Trame app/web/src/udb/DatabaseDisplay.tsx at v0.37.0 (licenses/trame-MIT.txt).
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowDown, ArrowDownUp, ArrowUp, ChartColumn, ChevronDown, ChevronRight, ChevronUp, Columns3, Group, ListFilter, Plus,
  SlidersHorizontal, X, type LucideIcon } from "lucide-react";
import type { UdbProp } from "../api";
import { chartColor } from "../charts/CanvasPlot";
import type { HostRef } from "../reconciler";
import type { Rect } from "../reconciler/services";
import { CheckRow, Popover, Select } from "../modals/modal-ui";
import { Button, IconButton, MenuRow, SegToggle } from "../ui/ui";
import { CHART_AGGS, CHART_KINDS, KIND_LABEL, MAX_SERIES, seriesColor, type ChartConfig, type ChartSeries } from "./chart";
import { field } from "./controls";
import { PROPERTY_TYPES } from "./PropertyEditor";
import { AGGREGATABLE, NO_VALUE, OP_LABEL, opsFor, type Agg, type Filter, type FilterOp, type ViewConfig } from "./view-core";

export type DisplaySection = "Filter" | "Sort" | "Group" | "Chart" | "Columns";

const glyph = (p: UdbProp) => PROPERTY_TYPES[p.type]?.[1] ?? "?";
const propOpts = (props: UdbProp[]) => props.map((p) => ({ value: p.id, label: `${glyph(p)}  ${p.name}` }));
const LABEL = "w-14 shrink-0 text-[10px] text-ink-muted/60";
const HINT = "px-1 py-1.5 text-[11px] text-ink-muted/70";
const RULE = "mt-1.5 border-t border-line-soft pt-1.5";

type SettingsProps = { props: UdbProp[]; view: ViewConfig; onChange: (view: ViewConfig) => void };

function FilterValue({ prop, filter, onChange }: { prop: UdbProp; filter: Filter; onChange: (v: string) => void }) {
  if (NO_VALUE.has(filter.op)) return null;
  if (prop.type === "select" || prop.type === "multi_select") {
    return <Select value={filter.value ?? ""} onChange={onChange} className="w-full rounded-md border border-chipline px-2 py-1 text-[11px] text-ink"
      options={[{ value: "", label: "choose…" }, ...(prop.config.options ?? []).map((o) => ({ value: o.id, label: o.name }))]} />;
  }
  return <input aria-label="Filter value" className={`${field} py-1 text-[11px]`} placeholder={prop.type === "date" ? "YYYY-MM-DD" : "value…"}
    value={filter.value ?? ""} onChange={(e) => onChange(e.target.value)} />;
}

const SELECT = "w-full rounded-md border border-chipline px-2 py-1 text-[11px] text-ink";

function DisplaySectionRow({ label, icon: Icon, open, children }: { label: string; icon: LucideIcon; open: boolean; children: ReactNode }) {
  const [expanded, setExpanded] = useState(open);
  return <div className="flex flex-col">
    <MenuRow id={`udb-display-${label.split(" ")[0].toLowerCase()}`} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      <Icon size={14} aria-hidden="true" /><span className="min-w-0 flex-1 truncate">{label}</span>
      {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
    </MenuRow>
    {expanded && <div className="flex flex-col px-2 pb-2 pt-1">{children}</div>}
  </div>;
}

function FilterSettings({ props, view, onChange }: SettingsProps) {
  const byId = new Map(props.map((p) => [p.id, p]));
  const addFilter = () => {
    const p = props[0];
    if (p) onChange({ ...view, filters: [...view.filters, { propId: p.id, op: opsFor(p)[0], value: "" }] });
  };
  return <>
    {view.filters.length === 0 && <span className={HINT}>No filters — rows matching every rule are shown.</span>}
    <div className="flex flex-col gap-1.5">
      {view.filters.map((f, i) => {
        const p = byId.get(f.propId) ?? props[0];
        const set = (patch: Partial<Filter>) => onChange({ ...view, filters: view.filters.map((rule, j) => j === i ? { ...rule, ...patch } : rule) });
        return <div key={i} className="flex flex-col gap-1">
          <div className="flex flex-row items-center gap-1">
            <span className="w-9 shrink-0 text-[10px] text-ink-muted/60">{i === 0 ? "Where" : "and"}</span>
            <div className="min-w-0 flex-[1.4]"><Select value={f.propId} options={propOpts(props)} className={SELECT}
              onChange={(v) => { const np = byId.get(v)!; set({ propId: v, op: opsFor(np)[0], value: "" }); }} /></div>
            <div className="min-w-0 flex-1"><Select value={f.op} className={SELECT}
              options={opsFor(p).map((o) => ({ value: o, label: OP_LABEL[o] }))} onChange={(v) => set({ op: v as FilterOp })} /></div>
            <IconButton tone="danger" className="shrink-0 px-1" title="remove" aria-label="✕"
              onClick={() => onChange({ ...view, filters: view.filters.filter((_, j) => j !== i) })}><X size={12} aria-hidden="true" /></IconButton>
          </div>
          {!NO_VALUE.has(f.op) && <div className="pl-10"><FilterValue prop={p} filter={f} onChange={(v) => set({ value: v })} /></div>}
        </div>;
      })}
    </div>
    <div className={`${RULE} flex flex-row items-center gap-3`}>
      <Button variant="ghost" size="sm" aria-label="＋ Add filter" onClick={addFilter}><Plus size={12} aria-hidden="true" /> Add filter</Button>
      {view.filters.length > 0 && <Button variant="ghost" size="sm" onClick={() => onChange({ ...view, filters: [] })}>Clear all</Button>}
    </div>
  </>;
}

function SortSettings({ props, view, onChange }: SettingsProps) {
  const addSort = () => {
    const used = new Set(view.sorts.map((s) => s.propId));
    const p = props.find((x) => !used.has(x.id)) ?? props[0];
    if (p) onChange({ ...view, sorts: [...view.sorts, { propId: p.id, dir: 1 }] });
  };
  return <>
    {view.sorts.length === 0 && <span className={HINT}>No sorts — rows keep their manual order.</span>}
    <div className="flex flex-col gap-1.5">
      {view.sorts.map((s, i) => {
        const move = (dir: -1 | 1) => {
          const j = i + dir;
          if (j < 0 || j >= view.sorts.length) return;
          const next = [...view.sorts];
          [next[i], next[j]] = [next[j], next[i]];
          onChange({ ...view, sorts: next });
        };
        const set = (patch: Partial<typeof s>) => onChange({ ...view, sorts: view.sorts.map((rule, j) => j === i ? { ...rule, ...patch } : rule) });
        return <div key={i} className="flex flex-row items-center gap-1">
          <div className="flex flex-col">
            <IconButton title="Move sort up" aria-label="▲" disabled={i === 0} onClick={() => move(-1)}><ChevronUp size={12} aria-hidden="true" /></IconButton>
            <IconButton title="Move sort down" aria-label="▼" disabled={i === view.sorts.length - 1} onClick={() => move(1)}><ChevronDown size={12} aria-hidden="true" /></IconButton>
          </div>
          <div className="min-w-0 flex-1"><Select value={s.propId} options={propOpts(props)} className={SELECT} onChange={(v) => set({ propId: v })} /></div>
          <SegToggle value={s.dir === 1 ? "asc" : "desc"} onChange={(v) => set({ dir: v === "asc" ? 1 : -1 })}
            options={[
              { value: "asc", label: <span className="inline-flex flex-row items-center gap-1"><ArrowUp size={12} />Asc</span> },
              { value: "desc", label: <span className="inline-flex flex-row items-center gap-1"><ArrowDown size={12} />Desc</span> },
            ]} />
          <IconButton tone="danger" className="shrink-0 px-1" title="remove" aria-label="✕"
            onClick={() => onChange({ ...view, sorts: view.sorts.filter((_, j) => j !== i) })}><X size={12} aria-hidden="true" /></IconButton>
        </div>;
      })}
    </div>
    <div className={`${RULE} flex flex-row items-center gap-3`}>
      <Button variant="ghost" size="sm" aria-label="＋ Add sort" onClick={addSort}><Plus size={12} aria-hidden="true" /> Add sort</Button>
      {view.sorts.length > 0 && <Button variant="ghost" size="sm" onClick={() => onChange({ ...view, sorts: [] })}>Clear all</Button>}
    </div>
  </>;
}

function GroupSettings({ props, view, onChange }: SettingsProps) {
  const groupable = view.board ? props.filter(({ type, config }) => !config.source && (type === "select" || type === "checkbox")) : props;
  const groupProp = props.find((p) => p.id === view.groupBy);
  const aggProps = props.filter((p) => AGGREGATABLE.has(p.type));
  return <>
    <div className="flex flex-row items-center gap-1">
      <span className={LABEL}>Group by</span>
      <div className="min-w-0 flex-1"><Select value={view.groupBy ?? ""} className={SELECT}
        options={[{ value: "", label: "— none —" }, ...propOpts(groupable)]} onChange={(v) => onChange({ ...view, groupBy: v || null })} /></div>
    </div>
    {view.board && !groupable.length && <span className={HINT}>Add a select or checkbox property to create board lanes.</span>}
    {!view.board && groupProp && <div className="mt-1.5">
      <CheckRow on={!!view.summary} label="Summary table — one read-only row per group" onChange={(summary) => onChange({ ...view, summary })} />
    </div>}
    {!view.board && groupProp && aggProps.length > 0 && <div className={RULE}>
      <span className="px-1 pb-1 text-[10px] text-ink-muted/60">Aggregates shown on each group (count is always shown)</span>
      <div className="flex flex-col gap-1">
        {aggProps.map((p) => <div key={p.id} className="flex flex-row items-center gap-1">
          <span className="min-w-0 flex-1 truncate px-1 text-[11px] text-ink-soft">{glyph(p)} {p.name}</span>
          <div className="w-[112px] shrink-0"><Select value={view.aggs?.[p.id] ?? ""} className={SELECT}
            options={[{ value: "", label: "— none —" }, ...(["sum", "avg", "min", "max"] as const).map((a) => ({ value: a, label: a }))]}
            onChange={(v) => onChange({ ...view, aggs: { ...view.aggs, [p.id]: (v || null) as Agg | null } })} /></div>
        </div>)}
      </div>
    </div>}
  </>;
}

function ChartSettings({ props, view, onChange }: SettingsProps) {
  const aggProps = props.filter((p) => AGGREGATABLE.has(p.type));
  const cfg = view.chart;
  if (!cfg) return null;
  const setChart = (patch: Partial<ChartConfig>) => onChange({ ...view, chart: { ...cfg, ...patch } });
  const setSeries = (i: number, patch: Partial<ChartSeries>) => setChart({ series: cfg.series.map((s, j) => j === i ? { ...s, ...patch } : s) });
  const onePie = cfg.kind === "pie";
  return <>
    <div className="flex flex-row items-center gap-1">
      <span className={LABEL}>Chart</span>
      <div className="min-w-0 flex-1"><Select value={cfg.kind} className={SELECT} options={CHART_KINDS.map((k) => ({ value: k, label: KIND_LABEL[k] }))}
        onChange={(v) => setChart({ kind: v as ChartConfig["kind"] })} /></div>
    </div>
    <div className="mt-1.5 flex flex-row items-center gap-1">
      <span className={LABEL}>{onePie ? "Slices" : "X axis"}</span>
      <div className="min-w-0 flex-1"><Select value={cfg.x ?? ""} className={SELECT} options={[{ value: "", label: "pick a property" }, ...propOpts(props)]}
        onChange={(v) => setChart({ x: v || null })} /></div>
    </div>
    <div className={RULE}>
      <span className="px-1 pb-1 text-[10px] text-ink-muted/60">{onePie ? "Measure (a pie draws one)" : "Measures"}</span>
      <div className="flex flex-col gap-1">
        {cfg.series.map((s, i) => <div key={i} className="flex flex-row items-center gap-1">
          <span className="h-2.5 w-2.5 shrink-0 rounded-[2px]"
            style={{ backgroundColor: seriesColor(s, props.find((p) => p.id === s.propId)) ?? chartColor(i) }} />
          <div className="min-w-0 flex-[1.3]"><Select value={s.propId ?? ""} className={SELECT}
            options={[{ value: "", label: "# Count of rows" }, ...propOpts(aggProps)]}
            onChange={(v) => setSeries(i, { propId: v || null, agg: v && s.agg === "count" ? "sum" : s.agg })} /></div>
          {s.propId && <div className="w-[84px] shrink-0"><Select value={s.agg === "count" ? "sum" : s.agg} className={SELECT}
            options={CHART_AGGS.map((a) => ({ value: a, label: a }))} onChange={(v) => setSeries(i, { agg: v as ChartSeries["agg"] })} /></div>}
          {cfg.series.length > 1 && <IconButton tone="danger" className="w-5 shrink-0 text-[13px]" title="remove this measure" aria-label="✕"
            onClick={() => setChart({ series: cfg.series.filter((_, j) => j !== i) })}><X size={12} aria-hidden="true" /></IconButton>}
        </div>)}
      </div>
      {!onePie && cfg.series.length < MAX_SERIES && <Button variant="ghost" size="sm" aria-label="＋ Add measure"
        onClick={() => setChart({ series: [...cfg.series, { propId: aggProps[0]?.id ?? null, agg: aggProps[0] ? "sum" : "count" }] })}>
        <Plus size={12} aria-hidden="true" /> Add measure</Button>}
    </div>
    <div className={`${RULE} flex flex-col gap-1`}>
      {cfg.kind === "bar" && cfg.series.length > 1 && <CheckRow on={!!cfg.stacked} label="Stack the series" onChange={(stacked) => setChart({ stacked })} />}
      {onePie && <CheckRow on={!!cfg.donut} label="Donut" onChange={(donut) => setChart({ donut })} />}
      <CheckRow on={!!cfg.labels} label="Value labels on the marks" onChange={(labels) => setChart({ labels })} />
    </div>
  </>;
}

function ColumnSettings({ props, view, onChange }: SettingsProps) {
  const hidden = new Set(view.hidden ?? []);
  const hideable = props.filter((p) => p.type !== "title");
  const toggle = (id: string) => {
    const next = new Set(hidden);
    if (!next.delete(id)) next.add(id);
    onChange({ ...view, hidden: next.size ? [...next] : undefined });
  };
  return <>
    <div className="flex flex-col gap-0.5">
      {hideable.map((p) => <CheckRow key={p.id} on={!hidden.has(p.id)} label={`${glyph(p)}  ${p.name}`} onChange={() => toggle(p.id)} />)}
      {hideable.length === 0 && <span className={HINT}>Only the title column — nothing to hide.</span>}
    </div>
    {hidden.size > 0 && <div className={RULE}><Button variant="ghost" size="sm" onClick={() => onChange({ ...view, hidden: undefined })}>Show all</Button></div>}
  </>;
}

// `request` opens the popover on a section from outside (an empty-state hint); each bump re-opens it
export function DatabaseDisplay({ view, props, onChange, request }: SettingsProps & { request?: { n: number; section?: DisplaySection } }) {
  const trigger = useRef<HostRef>(null);
  const [anchor, setAnchor] = useState<Rect | null>(null);
  const [initial, setInitial] = useState<DisplaySection>();
  const group = props.find((p) => p.id === view.groupBy);
  const hidden = view.hidden?.length ?? 0;
  const changed = view.filters.length > 0 || view.sorts.length > 0 || !!group || hidden > 0 || !!view.chart || !!view.summary;
  useEffect(() => {
    if (!request?.n) return;
    setInitial(request.section);
    setAnchor(trigger.current?.getBoundingClientRect() ?? null);
  }, [request?.n]);
  const settings = { props, view, onChange };
  const open = (section: DisplaySection) => initial === section;
  return <div className="relative shrink-0">
    <Button id="udb-display" ref={trigger} aria-expanded={!!anchor} className={anchor ? "bg-panel text-ink" : ""}
      title={view.chart ? "Filter, sort, group, chart and visible columns" : "Filter, sort, group and visible columns"}
      onClick={() => { setInitial(undefined); setAnchor((previous) => previous ? null : trigger.current?.getBoundingClientRect() ?? null); }}>
      <SlidersHorizontal size={14} strokeWidth={1.75} aria-hidden="true" />Display
      {changed && <span className="h-1.5 w-1.5 rounded-full bg-copper" aria-hidden="true" />}
    </Button>
    {anchor && <Popover anchor={{ ...anchor, left: anchor.right - 400 }} width={400} maxHeight={520} onClose={() => setAnchor(null)}>
      <DisplaySectionRow icon={ListFilter} open={open("Filter")} label={view.filters.length ? `Filter · ${view.filters.length}` : "Filter"}>
        <FilterSettings {...settings} /></DisplaySectionRow>
      <DisplaySectionRow icon={ArrowDownUp} open={open("Sort")} label={view.sorts.length ? `Sort · ${view.sorts.length}` : "Sort"}>
        <SortSettings {...settings} /></DisplaySectionRow>
      <DisplaySectionRow icon={Group} open={open("Group")} label={group ? `Group · ${group.name}` : "Group"}>
        <GroupSettings {...settings} /></DisplaySectionRow>
      {view.chart && <DisplaySectionRow icon={ChartColumn} open={open("Chart")} label={`Chart · ${KIND_LABEL[view.chart.kind]}`}>
        <ChartSettings {...settings} /></DisplaySectionRow>}
      <DisplaySectionRow icon={Columns3} open={open("Columns")} label={hidden ? `Columns · ${hidden} hidden` : "Columns"}>
        <ColumnSettings {...settings} /></DisplaySectionRow>
    </Popover>}
  </div>;
}
