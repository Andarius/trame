import { type ReactNode, useRef, useState } from "react";
import {
  ArrowDown, ArrowDownUp, ArrowUp, ChartColumn, ChevronDown, ChevronRight, ChevronUp,
  Columns3, Group, ListFilter, Plus, SlidersHorizontal, X, type LucideIcon,
} from "lucide-react";
import type { UdbProp } from "../api";
import { Button, EntityIcon, IconButton, MenuRow, Popover, SegToggle, Select } from "../ui/ui";
import { TYPE_GLYPH } from "./PropertyEditor";
import {
  CHART_AGGS,
  CHART_COLORS,
  CHART_KINDS,
  type ChartConfig,
  type ChartSeries,
  KIND_LABEL,
  MAX_SERIES,
  seriesColor,
} from "./chart.ts";
import {
  type Agg,
  AGGREGATABLE,
  type Filter,
  type FilterOp,
  NO_VALUE,
  OP_LABEL,
  opsFor,
  type ViewConfig,
} from "./view-core.ts";

const propOpts = (props: UdbProp[]) =>
  props.map((p) => ({
    value: p.id,
    label: `${TYPE_GLYPH[p.type] ?? "?"}  ${p.name}`,
  }));

// value editor for one filter rule (option dropdown / date / text), or nothing
function FilterValue(
  { prop, filter, onChange }: {
    prop: UdbProp;
    filter: Filter;
    onChange: (v: string) => void;
  },
) {
  if (NO_VALUE.has(filter.op)) return null;
  const cls =
    "w-full rounded-md border border-chipline bg-transparent px-2 py-1 text-[11px] text-ink outline-none focus:border-copper/60";
  if (prop.type === "select" || prop.type === "multi_select") {
    const opts = prop.config.options ?? [];
    return (
      <Select portal
        value={filter.value ?? ""}
        placeholder="choose…"
        options={opts.map((o) => ({
          value: o.id,
          label: o.name,
          dot: o.color,
        }))}
        onChange={onChange}
      />
    );
  }
  if (prop.type === "date") {
    return (
      <input
        type="date"
        className={cls}
        value={filter.value ?? ""}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }
  return (
    <input
      className={cls}
      placeholder="value…"
      value={filter.value ?? ""}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

type SettingsProps = { props: UdbProp[]; view: ViewConfig; onChange: (view: ViewConfig) => void };

function DisplaySection({ label, icon: Icon, children }: {
  label: string;
  icon: LucideIcon;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div>
      <MenuRow aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <Icon size={14} aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
      </MenuRow>
      {expanded && <div className="px-2 pb-2 pt-1">{children}</div>}
    </div>
  );
}

function FilterSettings({ props, view, onChange }: SettingsProps) {
  const byId = new Map(props.map((p) => [p.id, p]));
  const addFilter = () => {
    const p = props[0];
    if (p) {
      onChange({
        ...view,
        filters: [...view.filters, {
          propId: p.id,
          op: opsFor(p)[0],
          value: "",
        }],
      });
    }
  };
  return (
    <>
      {view.filters.length === 0 && (
        <p className="px-1 py-1.5 text-[11px] text-ink-muted/70">
          No filters — rows matching every rule are shown.
        </p>
      )}
      <div className="flex flex-col gap-1.5">
        {view.filters.map((f, i) => {
          const p = byId.get(f.propId) ?? props[0];
          const set = (patch: Partial<Filter>) =>
            onChange({
              ...view,
              filters: view.filters.map((rule, j) => j === i ? { ...rule, ...patch } : rule),
            });
          return (
            <div key={i} className="flex flex-wrap items-center gap-1">
              <span className="w-9 shrink-0 text-[10px] text-ink-muted/60">
                {i === 0 ? "Where" : "and"}
              </span>
              <div className="min-w-[92px] flex-[1.4]">
                <Select portal
                  value={f.propId}
                  options={propOpts(props)}
                  onChange={(v) => {
                    const np = byId.get(v)!;
                    set({ propId: v, op: opsFor(np)[0], value: "" });
                  }}
                />
              </div>
              <div className="min-w-[84px] flex-1">
                <Select portal
                  value={f.op}
                  options={opsFor(p).map((o) => ({
                    value: o,
                    label: OP_LABEL[o],
                  }))}
                  onChange={(v) => set({ op: v as FilterOp })}
                />
              </div>
              {!NO_VALUE.has(f.op) && (
                <div className="min-w-[80px] flex-1">
                  <FilterValue
                    prop={p}
                    filter={f}
                    onChange={(v) => set({ value: v })}
                  />
                </div>
              )}
              <IconButton tone="danger" className="shrink-0 px-1"
                title="remove" aria-label="✕"
                onClick={() =>
                  onChange({
                    ...view,
                    filters: view.filters.filter((_, j) => j !== i),
                  })}
              >
                <X size={12} aria-hidden="true" />
              </IconButton>
            </div>
          );
        })}
      </div>
      <div className="mt-1.5 flex items-center gap-3 border-t border-line-soft pt-1.5">
        <Button variant="ghost" size="sm" aria-label="＋ Add filter" onClick={addFilter}>
          <Plus size={12} aria-hidden="true" /> Add filter
        </Button>
        {view.filters.length > 0 && (
          <Button variant="ghost" size="sm"
            onClick={() => onChange({ ...view, filters: [] })}
          >
            Clear all
          </Button>
        )}
      </div>
    </>
  );
}

function SortSettings({ props, view, onChange }: SettingsProps) {
  const addSort = () => {
    const used = new Set(view.sorts.map((s) => s.propId));
    const p = props.find((x) => !used.has(x.id)) ?? props[0];
    if (p) {
      onChange({ ...view, sorts: [...view.sorts, { propId: p.id, dir: 1 }] });
    }
  };
  return (
    <>
      {view.sorts.length === 0 && (
        <p className="px-1 py-1.5 text-[11px] text-ink-muted/70">
          No sorts — rows keep their manual order.
        </p>
      )}
      <div className="flex flex-col gap-1.5">
        {view.sorts.map((s, i) => {
          const move = (dir: -1 | 1) => {
            const j = i + dir;
            if (j < 0 || j >= view.sorts.length) return;
            const next = [...view.sorts];
            [next[i], next[j]] = [next[j], next[i]];
            onChange({ ...view, sorts: next });
          };
          return (
            <div key={i} className="flex items-center gap-1">
              <div className="flex flex-col">
                <IconButton title="Move sort up" aria-label="▲" disabled={i === 0} onClick={() => move(-1)}>
                  <ChevronUp size={12} aria-hidden="true" />
                </IconButton>
                <IconButton title="Move sort down" aria-label="▼" disabled={i === view.sorts.length - 1} onClick={() => move(1)}>
                  <ChevronDown size={12} aria-hidden="true" />
                </IconButton>
              </div>
              <div className="min-w-0 flex-1">
                <Select portal
                  value={s.propId}
                  options={propOpts(props)}
                  onChange={(v) =>
                    onChange({
                      ...view,
                      sorts: view.sorts.map((rule, j) => j === i ? { ...rule, propId: v } : rule),
                    })}
                />
              </div>
              <SegToggle
                value={s.dir === 1 ? "asc" : "desc"}
                options={[
                  { value: "asc", label: <span className="inline-flex items-center gap-1"><ArrowUp size={12} /><span className="sr-only">↑ </span>Asc</span> },
                  { value: "desc", label: <span className="inline-flex items-center gap-1"><ArrowDown size={12} /><span className="sr-only">↓ </span>Desc</span> },
                ]}
                onChange={(v) => onChange({
                  ...view,
                  sorts: view.sorts.map((rule, j) => j === i ? { ...rule, dir: v === "asc" ? 1 : -1 } : rule),
                })}
              />
              <IconButton tone="danger" className="shrink-0 px-1"
                title="remove" aria-label="✕"
                onClick={() =>
                  onChange({
                    ...view,
                    sorts: view.sorts.filter((_, j) => j !== i),
                  })}
              >
                <X size={12} aria-hidden="true" />
              </IconButton>
            </div>
          );
        })}
      </div>
      <div className="mt-1.5 flex items-center gap-3 border-t border-line-soft pt-1.5">
        <Button variant="ghost" size="sm" aria-label="＋ Add sort" onClick={addSort}>
          <Plus size={12} aria-hidden="true" /> Add sort
        </Button>
        {view.sorts.length > 0 && (
          <Button variant="ghost" size="sm"
            onClick={() => onChange({ ...view, sorts: [] })}
          >
            Clear all
          </Button>
        )}
      </div>
    </>
  );
}

function GroupSettings({ props, view, onChange }: SettingsProps) {
  const groupProp = props.find((p) => p.id === view.groupBy);
  const aggProps = props.filter((p) => AGGREGATABLE.has(p.type));
  return (
    <>
      <div className="flex items-center gap-1">
        <span className="w-14 shrink-0 text-[10px] text-ink-muted/60">
          Group by
        </span>
        <div className="min-w-0 flex-1">
          <Select portal
            value={view.groupBy ?? ""}
            placeholder="none"
            options={[
              { value: "", label: "— none —" },
              ...propOpts(props),
            ]}
            onChange={(v) => onChange({ ...view, groupBy: v || null })}
          />
        </div>
      </div>
      {groupProp && (
        <label className="mt-1.5 flex cursor-pointer items-center gap-2 px-1 text-[11px] text-ink-soft">
          <input
            type="checkbox"
            checked={!!view.summary}
            onChange={(e) =>
              onChange({ ...view, summary: e.target.checked })}
          />
          Summary table — one read-only row per group (like a DB view)
        </label>
      )}
      {groupProp && aggProps.length > 0 && (
        <div className="mt-1.5 border-t border-line-soft pt-1.5">
          <p className="px-1 pb-1 text-[10px] text-ink-muted/60">
            Aggregates shown on each group (count is always shown)
          </p>
          <div className="flex flex-col gap-1">
            {aggProps.map((p) => (
              <div key={p.id} className="flex items-center gap-1">
                <span className="min-w-0 flex-1 truncate px-1 text-[11px] text-ink-soft">
                  {TYPE_GLYPH[p.type] ?? "?"} {p.name}
                </span>
                <div className="w-[112px] shrink-0">
                  <Select portal
                    value={view.aggs?.[p.id] ?? ""}
                    placeholder="none"
                    options={[
                      { value: "", label: "— none —" },
                      ...(["sum", "avg", "min", "max"] as const).map((
                        a,
                      ) => ({ value: a, label: a })),
                    ]}
                    onChange={(v) =>
                      onChange({
                        ...view,
                        aggs: {
                          ...view.aggs,
                          [p.id]: (v || null) as Agg | null,
                        },
                      })}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  );
}

function ChartSettings({ props, view, onChange }: SettingsProps) {
  const aggProps = props.filter((p) => AGGREGATABLE.has(p.type));
  const cfg = view.chart;
  if (!cfg) return null;
  const setChart = (patch: Partial<ChartConfig>) =>
    onChange({ ...view, chart: { ...cfg, ...patch } });
  const setSeries = (i: number, patch: Partial<ChartSeries>) =>
    setChart({
      series: cfg.series.map((s, j) => (j === i ? { ...s, ...patch } : s)),
    });
  // a pie is one measure; the extras are kept but ignored until the kind changes
  const onePie = cfg.kind === "pie";
  return (
    <>
      <div className="flex items-center gap-1">
        <span className="w-14 shrink-0 text-[10px] text-ink-muted/60">
          Chart
        </span>
        <div className="min-w-0 flex-1">
          <Select portal
            value={cfg.kind}
            options={CHART_KINDS.map((k) => ({
              value: k,
              label: KIND_LABEL[k],
            }))}
            onChange={(v) =>
              setChart({ kind: v as ChartConfig["kind"] })}
          />
        </div>
      </div>
      <div className="mt-1.5 flex items-center gap-1">
        <span className="w-14 shrink-0 text-[10px] text-ink-muted/60">
          {cfg.kind === "pie" ? "Slices" : "X axis"}
        </span>
        <div className="min-w-0 flex-1">
          <Select portal
            value={cfg.x ?? ""}
            placeholder="pick a property"
            options={propOpts(props)}
            onChange={(v) => setChart({ x: v || null })}
          />
        </div>
      </div>
      <div className="mt-1.5 border-t border-line-soft pt-1.5">
        <p className="px-1 pb-1 text-[10px] text-ink-muted/60">
          {onePie ? "Measure (a pie draws one)" : "Measures"}
        </p>
        <div className="flex flex-col gap-1">
          {cfg.series.map((s, i) => (
            <div key={i} className="flex items-center gap-1">
              <span
                className="h-2.5 w-2.5 shrink-0 rounded-[2px]"
                style={{
                  background: seriesColor(
                    s,
                    props.find((p) => p.id === s.propId),
                  ) ?? CHART_COLORS[i],
                }}
              />
              <div className="min-w-0 flex-[1.3]">
                <Select portal
                  value={s.propId ?? ""}
                  options={[
                    { value: "", label: "# Count of rows" },
                    ...propOpts(aggProps),
                  ]}
                  onChange={(v) =>
                    setSeries(i, {
                      propId: v || null,
                      agg: v && s.agg === "count" ? "sum" : s.agg,
                    })}
                />
              </div>
              {s.propId && (
                <div className="w-[84px] shrink-0">
                  <Select portal
                    value={s.agg === "count" ? "sum" : s.agg}
                    options={CHART_AGGS.map((a) => ({
                      value: a,
                      label: a,
                    }))}
                    onChange={(v) =>
                      setSeries(i, { agg: v as ChartSeries["agg"] })}
                  />
                </div>
              )}
              {cfg.series.length > 1 && (
                <IconButton tone="danger" className="w-5 shrink-0 text-[13px]"
                  title="remove this measure" aria-label="✕"
                  onClick={() =>
                    setChart({
                      series: cfg.series.filter((_, j) => j !== i),
                    })}
                >
                  <X size={12} aria-hidden="true" />
                </IconButton>
              )}
            </div>
          ))}
        </div>
        {!onePie && cfg.series.length < MAX_SERIES && (
          <Button variant="ghost" size="sm" aria-label="＋ Add measure"
            onClick={() =>
              setChart({
                series: [...cfg.series, {
                  propId: aggProps[0]?.id ?? null,
                  agg: aggProps[0] ? "sum" : "count",
                }],
              })}
          >
            <Plus size={12} aria-hidden="true" /> Add measure
          </Button>
        )}
      </div>
      <div className="mt-1.5 flex flex-col gap-1 border-t border-line-soft pt-1.5">
        {cfg.kind === "bar" && cfg.series.length > 1 && (
          <label className="flex cursor-pointer items-center gap-2 px-1 text-[11px] text-ink-soft">
            <input
              type="checkbox"
              checked={!!cfg.stacked}
              onChange={(e) => setChart({ stacked: e.target.checked })}
            />
            Stack the series
          </label>
        )}
        {cfg.kind === "pie" && (
          <label className="flex cursor-pointer items-center gap-2 px-1 text-[11px] text-ink-soft">
            <input
              type="checkbox"
              checked={!!cfg.donut}
              onChange={(e) => setChart({ donut: e.target.checked })}
            />
            Donut
          </label>
        )}
        <label className="flex cursor-pointer items-center gap-2 px-1 text-[11px] text-ink-soft">
          <input
            type="checkbox"
            checked={!!cfg.labels}
            onChange={(e) => setChart({ labels: e.target.checked })}
          />
          Value labels on the marks
        </label>
      </div>
    </>
  );
}

function ColumnSettings({ props, view, onChange }: SettingsProps) {
  const hidden = new Set(view.hidden ?? []);
  const hideable = props.filter((p) => p.type !== "title"); // title stays visible
  const toggleHidden = (id: string) => {
    const next = new Set(hidden);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange({ ...view, hidden: next.size ? [...next] : undefined });
  };
  return (
    <>
      <div className="flex flex-col gap-0.5">
        {hideable.map((p) => (
          <label
            key={p.id}
            className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-[11px] text-ink-soft hover:bg-panel/70"
          >
            <input
              type="checkbox"
              checked={!hidden.has(p.id)}
              onChange={() => toggleHidden(p.id)}
            />
            <span className="inline-flex w-4 shrink-0 justify-center text-[10px] opacity-60">
              {p.config.icon
                ? (
                  <EntityIcon
                    icon={p.config.icon}
                    className="text-[11px]"
                  />
                )
                : TYPE_GLYPH[p.type] ?? "?"}
            </span>
            <span className="min-w-0 flex-1 truncate">{p.name}</span>
          </label>
        ))}
        {hideable.length === 0 && (
          <p className="px-1 py-1.5 text-[11px] text-ink-muted/70">
            Only the title column — nothing to hide.
          </p>
        )}
      </div>
      {hidden.size > 0 && (
        <div className="mt-1.5 border-t border-line-soft pt-1.5">
          <Button variant="ghost" size="sm"
            onClick={() => onChange({ ...view, hidden: undefined })}
          >
            Show all
          </Button>
        </div>
      )}
    </>
  );
}

export function DatabaseDisplay(settings: SettingsProps) {
  const { props, view } = settings;
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const group = props.find((p) => p.id === view.groupBy);
  const hidden = view.hidden?.length ?? 0;
  const changed = view.filters.length > 0 || view.sorts.length > 0 || !!group || hidden > 0 || !!view.chart || !!view.summary;

  return (
    <div className="relative shrink-0">
      <Button
        ref={trigger}
        aria-expanded={open}
        title={view.chart ? "Filter, sort, group, chart and visible columns" : "Filter, sort, group and visible columns"}
        className={open ? "bg-panel text-ink" : ""}
        onMouseDown={open ? (e) => e.stopPropagation() : undefined}
        onClick={() => setOpen(!open)}
      >
        <SlidersHorizontal size={14} strokeWidth={1.75} aria-hidden="true" />
        Display
        {changed && <span className="h-1.5 w-1.5 rounded-full bg-copper" aria-hidden="true" />}
      </Button>
      {open && (
        <Popover
          onClose={() => {
            setOpen(false);
            trigger.current?.focus({ preventScroll: true });
          }}
          style={{ left: "auto", right: 0 }}
          className="max-h-[65vh] w-[400px] max-w-[90vw] divide-y divide-line-soft overflow-auto p-1.5"
        >
          <DisplaySection icon={ListFilter} label={view.filters.length ? `Filter · ${view.filters.length}` : "Filter"}>
            <FilterSettings {...settings} />
          </DisplaySection>
          <DisplaySection icon={ArrowDownUp} label={view.sorts.length ? `Sort · ${view.sorts.length}` : "Sort"}>
            <SortSettings {...settings} />
          </DisplaySection>
          <DisplaySection icon={Group} label={group ? `Group · ${group.name}` : "Group"}>
            <GroupSettings {...settings} />
          </DisplaySection>
          {view.chart && (
            <DisplaySection icon={ChartColumn} label={`Chart · ${KIND_LABEL[view.chart.kind]}`}>
              <ChartSettings {...settings} />
            </DisplaySection>
          )}
          <DisplaySection icon={Columns3} label={hidden ? `Columns · ${hidden} hidden` : "Columns"}>
            <ColumnSettings {...settings} />
          </DisplaySection>
        </Popover>
      )}
    </div>
  );
}
