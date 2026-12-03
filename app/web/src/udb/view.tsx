// Multi-column sort + filter + group-by (with per-group aggregates) for the database table
// (Notion-style views). All client-side over the fetched rows (the stored sort_key order is
// untouched) and persisted per-database in localStorage — see load/saveView. AND-combined filters.
// The data half lives in view-core.ts (pure, unit-tested); it is re-exported here.
import { useEffect, useRef, useState } from "react";
import { ChartColumn, Plus, Sigma, Table2, X } from "lucide-react";
import type { UdbProp } from "../api";
import { Button, IconButton, MenuRow, Popover } from "../ui/ui";
import { sanitizeChart } from "./chart.ts";
import type { ViewConfig } from "./view-core.ts";
import { readStore, writeStore } from "../ui/storage";

export * from "./view-core.ts";

// persistence (per-device, per-db) — named view tabs, each with its own config

export type ViewTab = { id: string; name: string; config: ViewConfig };
export type ViewTabs = { tabs: ViewTab[]; active: string };

const emptyConfig = (): ViewConfig => ({ sorts: [], filters: [] });
const isEmptyConfig = (c: ViewConfig) =>
  !c.sorts.length && !c.filters.length && !c.groupBy && !c.chart &&
  !c.hidden?.length;
export const newTab = (
  name: string,
  config: ViewConfig = emptyConfig(),
): ViewTab => ({
  id: crypto.randomUUID(),
  name,
  config,
});
// A summary view: aggregate-only (one read-only row per group), like a DB view.
// Defaults the group-by to the first select/relation, else the first non-title prop.
export const newSummaryTab = (props: UdbProp[]): ViewTab => {
  const groupBy =
    props.find((p) => p.type === "select" || p.type === "relation")?.id ??
      props.find((p) => p.type !== "title")?.id ?? null;
  return newTab("Summary", {
    sorts: [],
    filters: [],
    summary: true,
    groupBy,
    aggs: {},
  });
};

// A chart view: bars of the row count per group. Counting needs no numeric
// column, so the chart draws something the moment it opens — an empty chart
// asking to be configured is the mistake a bare column config already makes.
export const newChartTab = (props: UdbProp[]): ViewTab =>
  newTab("Chart", {
    sorts: [],
    filters: [],
    chart: {
      kind: "bar",
      // no grouping column worth guessing → one bar per row
      x: props.find((p) => p.type === "select" || p.type === "relation")?.id ??
        null,
      series: [{ propId: null, agg: "count" }],
    },
  });

const key = (dbId: string) => `trame:udbtabs:${dbId}`;
// validate an untrusted tabs bundle (localStorage OR the server `views` column); null = not usable
export function parseTabs(raw: unknown): ViewTabs | null {
  const v = raw as { tabs?: unknown; active?: unknown } | null;
  if (v && Array.isArray(v.tabs)) {
    const tabs = (v.tabs as ViewTab[]).filter((t) =>
      t && typeof t.id === "string" && t.config
    ).map((t) =>
      // an unusable chart config drops out and the tab falls back to a grid
      t.config.chart
        ? {
          ...t,
          config: { ...t.config, chart: sanitizeChart(t.config.chart) },
        }
        : t
    );
    if (tabs.length) {
      return {
        tabs,
        active: tabs.some((t) => t.id === v.active)
          ? (v.active as string)
          : tabs[0].id,
      };
    }
  }
  return null;
}
// the untouched default (single "Table" tab, no sorts/filters); stored as [] server-side so it reads back as default
export const isDefaultTabs = (v: ViewTabs) =>
  v.tabs.length === 1 && v.tabs[0].name === "Table" &&
  isEmptyConfig(v.tabs[0].config);

export function loadTabs(dbId: string): ViewTabs {
  try {
    const parsed = parseTabs(
      JSON.parse(readStore(key(dbId)) ?? "null"),
    );
    if (parsed) return parsed;
  } catch { /* fall through */ }
  const tab = newTab("Table", emptyConfig());
  return { tabs: [tab], active: tab.id };
}
export const saveTabs = (dbId: string, v: ViewTabs) => {
  writeStore(key(dbId), isDefaultTabs(v) ? null : JSON.stringify(v));
};

// UI

// Named view tabs: click to switch, double-click to rename, ✕ to delete, ＋ to add.
// readOnly keeps only the switching.
export function ViewTabsBar(
  { state, props, onChange, readOnly }: {
    state: ViewTabs;
    props: UdbProp[];
    onChange: (v: ViewTabs) => void;
    readOnly?: boolean;
  },
) {
  const [renaming, setRenaming] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [adding, setAdding] = useState(false);
  const addButton = useRef<HTMLButtonElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const track = strip.current;
    const active = track?.querySelector('[aria-pressed="true"]')?.parentElement;
    if (!track || !active) return;
    const bounds = track.getBoundingClientRect();
    const tab = active.getBoundingClientRect();
    if (tab.left < bounds.left) track.scrollLeft += tab.left - bounds.left;
    else if (tab.right > bounds.right) track.scrollLeft += tab.right - bounds.right;
  }, [state.active]);

  const rename = (id: string) => {
    const name = draft.trim();
    if (name) {
      onChange({
        ...state,
        tabs: state.tabs.map((t) => (t.id === id ? { ...t, name } : t)),
      });
    }
    setRenaming(null);
  };
  const add = () => {
    const t = newTab(`View ${state.tabs.length + 1}`);
    onChange({ tabs: [...state.tabs, t], active: t.id });
    setAdding(false);
    setRenaming(t.id);
    setDraft(t.name);
  };
  const addSummary = () => {
    const t = newSummaryTab(props);
    onChange({ tabs: [...state.tabs, t], active: t.id });
    setAdding(false);
  };
  const addChart = () => {
    const t = newChartTab(props);
    onChange({ tabs: [...state.tabs, t], active: t.id });
    setAdding(false);
  };
  const remove = (id: string) => {
    const tabs = state.tabs.filter((t) => t.id !== id);
    onChange({ tabs, active: state.active === id ? tabs[0].id : state.active });
  };

  return (
    <div className="flex min-w-0 items-center gap-1">
      <div ref={strip} className="flex min-w-0 items-center gap-0.5 overflow-x-auto rounded-[7px] bg-panel p-[3px]">
        {state.tabs.map((t) =>
          renaming === t.id
            ? (
              <input
                key={t.id}
                autoFocus
                className="h-6 w-[104px] shrink-0 rounded-md border border-copper/50 bg-panel px-2 text-[11.5px] text-ink outline-none"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onFocus={(e) => e.target.select()}
                onBlur={() => rename(t.id)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") rename(t.id);
                  if (e.key === "Escape") setRenaming(null);
                }}
              />
            )
            : (
              <div
                key={t.id}
                className={`group/tab flex shrink-0 items-center rounded-[5px] ${t.id === state.active ? "bg-tab-active" : ""}`}
              >
                <Button
                  variant="ghost"
                  size="sm"
                  className={t.id === state.active ? "font-medium text-ink" : ""}
                  aria-pressed={t.id === state.active}
                  aria-label={`${t.config.summary ? "Σ " : ""}${t.config.chart ? "▂▅ " : ""}${t.name}`}
                  title={readOnly ? undefined : "double-click to rename"}
                  onClick={() =>
                    t.id !== state.active && onChange({ ...state, active: t.id })}
                  onDoubleClick={() => {
                    if (readOnly) return;
                    setRenaming(t.id);
                    setDraft(t.name);
                  }}
                >
                  {t.config.summary && <Sigma size={12} aria-hidden="true" />}
                  {t.config.chart && <ChartColumn size={12} aria-hidden="true" />}
                  {t.name}
                </Button>
                {state.tabs.length > 1 && !readOnly && (
                  <IconButton tone="danger" className="mr-1 p-0.5 opacity-0 group-hover/tab:opacity-100 focus-visible:opacity-100"
                    title="delete view tab" aria-label="✕"
                    onClick={() => remove(t.id)}
                  >
                    <X size={12} aria-hidden="true" />
                  </IconButton>
                )}
              </div>
            )
        )}
      </div>
      {!readOnly && <div className="relative shrink-0">
        <Button
          variant="ghost"
          size="sm"
          ref={addButton}
          title="new view"
          aria-label="＋"
          aria-expanded={adding}
          onMouseDown={adding ? (e) => e.stopPropagation() : undefined}
          onClick={() => setAdding((a) => !a)}
        >
          <Plus size={14} aria-hidden="true" />
        </Button>
        {adding && (
          <Popover portal focusOnOpen className="w-[168px] p-1" onClose={() => {
            setAdding(false);
            addButton.current?.focus({ preventScroll: true });
          }}>
            <MenuRow aria-label="▦ Table view" onClick={add}>
              <Table2 size={14} aria-hidden="true" /> Table view
            </MenuRow>
            <MenuRow aria-label="Σ Summary view" onClick={addSummary}>
              <Sigma size={14} aria-hidden="true" /> Summary view
            </MenuRow>
            <MenuRow aria-label="▂▅ Chart view" onClick={addChart}>
              <ChartColumn size={14} aria-hidden="true" /> Chart view
            </MenuRow>
            <p className="px-2 pt-1 text-[10px] text-ink-muted/60">
              Summary = one row per group, aggregates only. Chart = the same
              aggregates drawn.
            </p>
          </Popover>
        )}
      </div>}
    </div>
  );
}
