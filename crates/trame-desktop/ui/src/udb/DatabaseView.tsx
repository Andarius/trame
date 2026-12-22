// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/udb/{DatabaseTable,ChartView}.tsx (licenses/trame-MIT.txt).
import { DatabaseSlots } from "../plugins/slots";
import { useScale } from "../settings/preferences";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChartColumn, ChartNoAxesColumn, ChevronDown, ChevronLeft, ChevronRight, Columns3, Group, MessageSquare, Plus, Sigma, Table2, X } from "lucide-react";
import { createUdbRow, deleteUdb, getUdb, listUdbs, openInBrowser, patchUdbRow, setUdbLink, updateUdb, updateUdbProp,
  type PageComment, type SelectOption, type Udb, type UdbProp, type UdbRow } from "../api";
import { BarChart, DonutChart, LineChart } from "../charts";
import { Select } from "../modals/modal-ui";
import { ROW_COMMENT_PREFIX } from "../page/comments-state";
import { canEdit, CellEditor, CellValue, fmtBare, fmtNumber, InlineCell, rowTitle, tint, valueColor, type CellTarget } from "./cells";
import { chartData, MAX_CATS, MAX_SLICES, type ChartConfig } from "./chart";
import { chartColor } from "../charts/CanvasPlot";
import { caption, checked, control, DbIcon, errorMessage, field, Field, imageIcon, Modal, primary } from "./controls";
import { DatabaseDisplay, type DisplaySection } from "./DatabaseDisplay";
import { Button, IconButton } from "../ui/ui";
import { DatabaseRows } from "./DatabaseRows";
import { IconField, PROPERTY_TYPES, PropertyEditor, PropertyMark } from "./PropertyEditor";
import { RowPanel, useRowComments } from "./RowPanel";
import { aggregate, applyView, boardGroups, groupRows, laneValue, numOf, type Group as RowGroup, type ViewConfig } from "./view-core";
import { makeTab, parseTabs, type ViewKind, type ViewTab, type ViewTabs } from "./view-tabs";
import { useTrackSubView } from "../app/view-usage";

export type DatabaseViewProps = {
  databaseId: string;
  standalone?: boolean;
  onActions?: (actions: DatabaseActions | null) => void;
  onDeleted?: () => void;
  pageId?: string | null;
  fallback?: { name: string; icon?: string | null; row_count?: number };
  comments?: PageComment[];
  onLink?: (href: string) => void;
  onChanged?: () => void;
};

export type DatabaseActions = { rename: () => void; remove: () => void; addRow: (() => void) | null };
type Column = { prop: UdbProp; width: number };
type Range = { min: number; max: number };
type OpenRow = (rowId: string, focusComments?: boolean) => void;
type EditCell = (row: UdbRow, prop: UdbProp) => void;
type EditRowProps = {
  onCommit: (rowId: string, propId: string, value: unknown) => Promise<void>;
  onDismiss: (target: CellTarget) => void;
  onError: (failure: unknown) => void;
};
type Props = UdbProp[];
// the web's row: an input-high cell (26px) with 2px above and below, and its border
const HEIGHT = 31;
const OPTIONS: { kind: ViewKind; Icon: typeof Table2 }[] = [
  { kind: "Table", Icon: Table2 }, { kind: "Board", Icon: Columns3 },
  { kind: "Summary", Icon: Group }, { kind: "Chart", Icon: ChartNoAxesColumn },
];
const WIDTHS: Record<UdbProp["type"], number> = {
  title: 260, text: 190, number: 110, select: 140, multi_select: 180, date: 130,
  url: 180, checkbox: 64, relation: 210, formula: 120, rollup: 120,
};
const SIZES = ["25", "50", "100", "200", "all"] as const;
type PageSize = typeof SIZES[number];
const PAGE_SIZE_KEY = "trame:udbpagesize";
const cell = "flex h-8 min-w-0 shrink-0 flex-row items-center gap-1 overflow-hidden border-r border-line-soft px-2 text-left text-xs text-ink-soft";
// the web's table cells: an input-like box inset in a bordered column
const gridCell = "group/cell relative flex h-full min-w-0 shrink-0 flex-row items-center overflow-hidden border-r border-line-soft/60 py-0.5";
const cellBox = "flex h-[26px] min-w-0 flex-1 flex-row items-center gap-1 overflow-hidden rounded-md px-1.5 text-left text-xs";
const hoverButton = "mr-1 shrink-0 rounded border border-chipline/60 bg-panel px-1 py-0.5 text-[9px] leading-none text-ink-muted opacity-0";
const rowFocus = "focus-visible:bg-active-row focus-visible:text-ink";
const noComments: PageComment[] = [];

function tabKey(databaseId: string) {
  return `trame:udbtabs:${databaseId}`;
}

function readTabs(databaseId: string, server?: unknown) {
  let local: ViewTabs | undefined;
  try {
    const value = localStorage.getItem(tabKey(databaseId));
    if (value) local = parseTabs(JSON.parse(value));
  } catch {
    // Stored view preferences are optional.
  }
  if (server === undefined) return local ?? parseTabs(null);
  const tabs = parseTabs(server);
  if (local && tabs.tabs.some(({ id }) => id === local.active)) tabs.active = local.active;
  return tabs;
}

function storeTabs(databaseId: string, tabs: ViewTabs) {
  try {
    localStorage.setItem(tabKey(databaseId), JSON.stringify(tabs));
  } catch {
    // The backend still stores the shared views.
  }
}

function readPageSize(): PageSize {
  try {
    const saved = localStorage.getItem(PAGE_SIZE_KEY);
    return SIZES.find((size) => size === saved) ?? "50";
  } catch {
    return "50";
  }
}

function formatAggregate(value: number | null, prop: UdbProp) {
  return value === null ? "—" : fmtNumber(value, { precision: Number.isInteger(value) ? 0 : 2, ...prop.config });
}

function summaries(group: RowGroup, properties: Props, view: ViewConfig) {
  return properties.flatMap((prop) => {
    const op = view.aggs?.[prop.id];
    return op ? [{ prop, op, value: formatAggregate(aggregate(group.rows, prop, op), prop) }] : [];
  });
}

const TableRow = memo(function TableRow({ row, columns, properties, width, height, notes, ranges, onEdit, onOpen, onLink,
  inlineProp, onCommit, onDismiss, onError }: {
  row: UdbRow; columns: Column[]; properties: Props; width: number; height: number; notes: number; ranges: Record<string, Range>;
  onEdit: EditCell; onOpen: OpenRow; onLink?: (href: string) => void; inlineProp?: string;
} & EditRowProps) {
  return <div id={`page-database-row-${row.id}`} className="group/row flex min-w-full shrink-0 flex-row items-center overflow-hidden border-b border-line-soft hover:bg-panel/40" style={{ width, height }}>
    {columns.map(({ prop, width }, index) => {
      const first = index === 0;
      const value = row.vals[prop.id];
      const derived = !canEdit(prop);
      const number = prop.config.color_apply === "cell" ? numOf(prop, row) : null;
      const range = ranges[prop.id];
      const wash = number === null ? undefined : tint(valueColor(number, prop.config, range), "1c");
      const numeric = (prop.type === "number" || derived) && numOf(prop, row) !== null && (prop.config.show_as ?? "number") === "number";
      const chips = prop.type === "select" || prop.type === "multi_select" || prop.type === "relation";
      const href = prop.type === "url" && typeof value === "string" && /^https?:\/\//i.test(value) ? value : "";
      const box = `${cellBox} ${derived ? "text-ink-soft" : "text-ink"} ${numeric ? "justify-end tabular-nums" : ""} ${chips || prop.type === "checkbox" ? "" : "hover:bg-panel/70"}`;
      const content = <CellValue table prop={prop} row={row} properties={properties} range={range} />;
      return <div key={prop.id} className={gridCell} style={{ width }}>
        {first && <button aria-label="Row icon" className={`ml-1 shrink-0 rounded p-0.5 text-[13px] leading-none hover:bg-panel ${row.icon ? "" : "opacity-0 group-hover/row:opacity-50"} ${rowFocus}`}
          onClick={() => onOpen(row.id)}>{row.icon ? <DbIcon icon={row.icon} size={13} /> : <span className="text-ink-muted">◌</span>}</button>}
        {inlineProp === prop.id ? <InlineCell prop={prop} row={row} onCommit={onCommit} onDismiss={onDismiss} onError={onError} />
          : derived ? <div className={box} style={{ backgroundColor: wash }}>{content}</div>
          : <button id={`udb-cell-${row.id}-${prop.id}`} aria-label={`Edit ${prop.name}`} className={`${box} ${rowFocus}`}
            style={{ backgroundColor: wash }} onClick={() => onEdit(row, prop)}>{content}</button>}
        {prop.type === "text" && typeof value === "string" && value && <button className={`${hoverButton} hover:text-copper group-hover/cell:opacity-100 ${rowFocus}`}
          aria-label="Open full text" onClick={() => onEdit(row, prop)}>⤢</button>}
        {href && <button className={`${hoverButton} hover:text-copper group-hover/cell:opacity-100 ${rowFocus}`} aria-label="Open link" onClick={() => {
          if (onLink) onLink(href);
          else void openInBrowser(href).catch(() => {});
        }}>↗</button>}
        {first && <button id={`udb-open-row-${row.id}`} className={`${hoverButton} hover:text-ink group-hover/row:opacity-100 ${rowFocus}`}
          aria-label="Open row" onClick={() => onOpen(row.id)}>⤢</button>}
      </div>;
    })}
    {/* the row's comment marker sits in the trailing column, past the last cell */}
    <div className="flex h-full min-w-0 flex-1 flex-row items-center justify-end py-0.5">
      <button id={`page-database-row-comments-${row.id}`} aria-label={notes ? `${notes} row comments` : "Comment on row"}
        className={`mr-1 flex shrink-0 flex-row items-center gap-0.5 rounded-md px-1 py-0.5 text-[11px] ${notes
          ? "text-copper hover:bg-copper/10" : "text-ink-muted opacity-0 hover:bg-panel hover:opacity-100 group-hover/row:opacity-60"} ${rowFocus}`}
        onClick={() => onOpen(row.id, true)}>💬{notes > 0 && <span className="text-[10px] font-medium">{notes}</span>}</button>
    </div>
  </div>;
});

function Table({ databaseId, rows, pageRows, properties, groups, columns, view, notes, onOpen, onEdit, onProperty, onSort, onLink,
  inlineCell, onCommit, onDismiss, onError, onAddRow, standalone, compact }: {
  databaseId: string; rows: UdbRow[]; properties: Props; groups: RowGroup[] | null; columns: Column[]; view: ViewConfig;
  notes: Map<string, PageComment[]>; onOpen: OpenRow; onEdit: EditCell; onSort: (prop: UdbProp) => void;
  onProperty: (prop: UdbProp | null) => void; onLink?: (href: string) => void; inlineCell?: CellTarget;
  pageRows: UdbRow[]; onAddRow: () => void; standalone: boolean; compact: boolean;
} & EditRowProps) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const scale = useScale();
  // the trailing column holds the add-column "+" and each row's comment marker
  const width = columns.reduce((total, column) => total + column.width, (compact ? 32 : 44) * scale);
  const ranges = useMemo(() => {
    const result: Record<string, Range> = {};
    for (const prop of properties) {
      if (prop.config.color_mode !== "scale") continue;
      let min = Infinity, max = -Infinity;
      for (const row of rows) {
        const value = numOf(prop, row);
        if (value !== null) { min = Math.min(min, value); max = Math.max(max, value); }
      }
      if (min !== Infinity) result[prop.id] = { min, max };
    }
    return result;
  }, [rows, properties]);
  const entries = useMemo(() => {
    if (!groups) return pageRows.map((row) => ({ row }));
    const visible = new Set(pageRows.map(({ id }) => id));
    return groups.flatMap((group) => {
      const page = group.rows.filter(({ id }) => visible.has(id));
      if (!page.length) return [];
      return [{ group }, ...(collapsed.has(group.key) ? [] : page.map((row) => ({ row })))];
    });
  }, [groups, pageRows, collapsed]);
  // a related row's image icon (15px) stretches the web's row by 3px; rows here share one height
  const tall = columns.some(({ prop }) => prop.type === "relation" &&
    pageRows.some((row) => row.relations[prop.id]?.some(({ icon }) => imageIcon(icon))));
  const rowHeight = (tall ? HEIGHT + 3 : HEIGHT) * scale;
  const height = Math.min((standalone ? 550 : 440) * scale, Math.max(1, entries.length) * rowHeight);
  const pinned = inlineCell ? entries.findIndex((entry) => "row" in entry && entry.row.id === inlineCell.rowId) : -1;
  return <div className="w-full min-w-0 shrink-0 overflow-x-auto">
    <div className="flex min-w-full shrink-0 flex-col" style={{ width }}>
      <div className="flex min-w-full shrink-0 flex-row items-stretch border-b border-line" style={{ width }}>
        {columns.map(({ prop, width }) => {
          const rank = view.sorts.findIndex(({ propId }) => propId === prop.id);
          const sort = view.sorts[rank];
          const arrow = sort && (sort.dir === 1 ? "▲" : "▼");
          return <div key={prop.id} className="group/head relative flex min-w-0 shrink-0 flex-row items-center border-r border-line-soft" style={{ width }}>
            <button className={`flex min-w-0 flex-1 flex-row items-center gap-1.5 px-2 py-1.5 text-left text-[11px] font-medium text-ink-muted ${compact ? "" : "hover:bg-panel/60 hover:text-ink-soft"}`}
              aria-label={`Edit property ${prop.name}`} disabled={compact} onClick={() => onProperty(prop)}>
              {prop.config.icon ? <DbIcon icon={prop.config.icon} size={12} />
                : <span className="shrink-0 text-[10px] opacity-60">{PROPERTY_TYPES[prop.type]?.[1] ?? "?"}</span>}
              <span className="min-w-0 truncate">{prop.name}</span>
              {prop.config.source && <span className="shrink-0 text-[10px] text-copper/80" title="filled by a SQL source">⇣</span>}
            </button>
            {/* the arrows show on hover, or in copper once the column sorts */}
            {compact ? arrow && <span className="shrink-0 px-1 text-[9px] text-copper">{arrow}</span>
              : <button className={`flex shrink-0 flex-row items-center gap-0.5 px-1 py-1.5 text-[9px] hover:text-ink ${sort ? "text-copper"
                : "text-transparent hover:text-ink-muted group-hover/head:text-ink-muted/60"}`}
                aria-label={`Sort by ${prop.name}`} title={sort ? "cycle sort (asc → desc → off)" : "sort by this column"} onClick={() => onSort(prop)}>
                {arrow || "↕"}
                {sort && view.sorts.length > 1 && <span className="text-[7px] leading-none">{rank + 1}</span>}
              </button>}
          </div>;
        })}
        {!compact && <button id="udb-add-property" className="min-w-0 flex-1 px-2 py-1.5 text-left text-[13px] text-ink-muted/60 hover:bg-panel/60 hover:text-ink-soft"
          aria-label="Add property" title="add column" onClick={() => onProperty(null)}>+</button>}
      </div>
      <DatabaseRows id={`page-database-table-${databaseId}`} count={entries.length} rowHeight={rowHeight} height={height} width={width} pinned={pinned}
        empty={<span className="h-8 shrink-0 px-2 py-1.5 text-xs text-ink-muted">No rows in this view</span>}
        renderRow={(index) => {
          const entry = entries[index];
          if ("row" in entry) {
            const { row } = entry;
            return <TableRow key={row.id} row={row} columns={columns} properties={properties} width={width} height={rowHeight}
              notes={notes.get(row.id)?.filter(({ resolved }) => !resolved).length ?? 0} ranges={ranges} onEdit={onEdit} onOpen={onOpen} onLink={onLink}
              inlineProp={inlineCell?.rowId === row.id ? inlineCell.propId : undefined}
              onCommit={onCommit} onDismiss={onDismiss} onError={onError} />;
          }
          const { group } = entry;
          const closed = collapsed.has(group.key);
          return <button key={`group-${group.key}`} aria-expanded={!closed} className={`flex min-w-full shrink-0 flex-row items-center gap-2 border-b border-line-soft bg-well px-2 text-left text-xs ${rowFocus}`}
            style={{ width, height: rowHeight }} onClick={() => setCollapsed((previous) => {
              const next = new Set(previous);
              if (!next.delete(group.key)) next.add(group.key);
              return next;
            })}>
            {closed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
            {group.color && <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: group.color }} />}
            <span className="font-semibold text-ink">{group.label}</span>
            <span className={caption}>{group.rows.length}</span>
            {summaries(group, properties, view).map(({ prop, op, value }) =>
              <span key={prop.id} className="rounded bg-chipline px-1.5 py-0.5 text-[10px] text-ink-soft">{prop.name} · {op} {value}</span>)}
          </button>;
        }} />
      {!compact && <Button id="udb-new-row-inline" variant="ghost" size="sm" className="self-start" onClick={onAddRow}><Plus size={12} /> New row</Button>}
    </div>
  </div>;
}

const DRAG_MIME = "application/x-trame-udb-row";
const CARD_HEIGHT = 70;

function Board({ databaseId, rows, properties, visible, groupProp, notes, onOpen, onAdd, onMove, onGroup }: {
  databaseId: string; rows: UdbRow[]; properties: Props; visible: Props; groupProp?: UdbProp; notes: Map<string, PageComment[]>;
  onOpen: OpenRow; onAdd: (prop: UdbProp, key: string) => void; onMove: (rowId: string, prop: UdbProp, key: string) => void; onGroup: () => void;
}) {
  const scale = useScale();
  const [over, setOver] = useState<string>();
  const groups = useMemo(() => groupProp ? boardGroups(rows, groupProp) : [], [rows, groupProp]);
  if (!groupProp) return <div id="udb-board" className="flex shrink-0 flex-row items-center gap-2 p-3">
    <span className="text-xs text-ink-muted">Choose a select or checkbox property to group cards.</span>
    <button className={control} onClick={onGroup}>Group by</button>
  </div>;
  const details = visible.filter(({ id, type }) => id !== groupProp.id && type !== "title").slice(0, 2);
  const draggable = canEdit(groupProp);
  const rowHeight = CARD_HEIGHT * scale;
  const height = Math.min(350 * scale, Math.max(1, ...groups.map(({ rows }) => rows.length)) * rowHeight);
  return <div id="udb-board" className="flex w-full min-w-0 shrink-0 flex-row items-start gap-2 overflow-x-auto p-2">
    {groups.map((group) => <div key={group.key} className={`flex w-[220px] shrink-0 flex-col rounded-lg border bg-well/45 ${over === group.key ? "border-copper" : "border-line-soft"}`}
      onDragOver={draggable ? (event) => { event.preventDefault(); setOver(group.key); } : undefined}
      onDragLeave={() => setOver((current) => current === group.key ? undefined : current)}
      onDrop={draggable ? (event) => {
        event.preventDefault();
        setOver(undefined);
        const [db, rowId] = event.dataTransfer.getData(DRAG_MIME).split("/");
        if (db === databaseId && rowId && !group.rows.some(({ id }) => id === rowId)) onMove(rowId, groupProp, group.key);
      } : undefined}>
      <div className="flex h-9 shrink-0 flex-row items-center gap-2 border-b border-line-soft px-2">
        {group.color && <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: group.color }} />}
        <span className="min-w-0 flex-1 truncate text-xs font-semibold text-ink">{group.label}</span>
        <span className={caption}>{group.rows.length}</span>
        <button className={control} disabled={!draggable} aria-label={`Add row in ${group.label}`} onClick={() => onAdd(groupProp, group.key)}><Plus size={13} /></button>
      </div>
      <DatabaseRows count={group.rows.length} rowHeight={rowHeight} height={height} renderRow={(index) => {
          const row = group.rows[index];
          const title = rowTitle(row, properties);
          const count = notes.get(row.id)?.length ?? 0;
          return <div key={row.id} className="shrink-0 p-1" style={{ height: rowHeight }}>
            <button id={`udb-open-row-${row.id}`} draggable={draggable} dragPreview={title} className="flex h-full min-w-0 w-full flex-col gap-1 overflow-hidden rounded-md border border-line-soft bg-panel px-2 py-1 text-left hover:border-copper/60 focus-visible:border-copper"
              onDragStart={draggable ? (event) => event.dataTransfer.setData(DRAG_MIME, `${databaseId}/${row.id}`) : undefined}
              onDragEnd={() => setOver(undefined)} onClick={() => onOpen(row.id)}>
              <div className="flex w-full min-w-0 shrink-0 flex-row items-center gap-1 text-xs text-ink">
                {row.icon && <DbIcon icon={row.icon} size={12} />}<span className="min-w-0 flex-1 truncate font-medium">{title}</span>
                {count > 0 && <MessageSquare size={11} className="text-copper" />}
              </div>
              {details.map((prop) => <div key={prop.id} className="flex h-4 min-w-0 shrink-0 flex-row items-center gap-1 overflow-hidden text-[10px] text-ink-muted">
                <PropertyMark prop={prop} /><CellValue row={row} prop={prop} properties={properties} />
              </div>)}
            </button>
          </div>;
        }} />
    </div>)}
  </div>;
}

function Summary({ groups, properties, view, onGroup }: { groups: RowGroup[] | null; properties: Props; view: ViewConfig; onGroup: () => void }) {
  if (!groups) return <div className="flex flex-row items-center gap-2 p-3"><span className={caption}>Choose a property to summarize.</span>
    <button className={control} onClick={onGroup}>Group by</button>
  </div>;
  const columns = properties.filter(({ id }) => view.aggs?.[id]);
  return <div id="udb-summary" className="max-h-[440px] w-full min-w-0 shrink-0 overflow-auto">
    <div className="flex min-w-full shrink-0 flex-col" style={{ width: 240 + 132 * columns.length }}>
      <div className="flex h-8 shrink-0 flex-row items-center border-b border-line-soft bg-well font-semibold">
        <span className={`${cell} w-[168px]`}>Group</span><span className={`${cell} w-[72px]`}>Rows</span>
        {columns.map(({ id, name }) => <span key={id} className={`${cell} w-[132px] truncate`}>{name} · {view.aggs?.[id]}</span>)}
      </div>
      {groups.map((group) => <div key={group.key} className="flex h-8 shrink-0 flex-row items-center border-b border-line-soft">
        <span className={`${cell} w-[168px]`}>
          {group.color && <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: group.color }} />}{group.label}
        </span>
        <span className={`${cell} w-[72px]`}>{group.rows.length}</span>
        {summaries(group, columns, view).map(({ prop, value }) => <span key={prop.id} className={`${cell} w-[132px]`}>{value}</span>)}
      </div>)}
      {!groups.length && <span className="p-2 text-xs text-ink-muted">No groups in this view</span>}
    </div>
  </div>;
}

function Chart({ config, rows, properties }: { config: ChartConfig; rows: UdbRow[]; properties: Props }) {
  const data = useMemo(() => chartData(rows, properties, config), [rows, properties, config]);
  const { series } = data;
  const first = series[0];
  if (!first) return <span className="px-1 py-8 text-[13px] text-ink-muted">Pick what to measure in <span className="text-ink-soft">Display › Chart</span>.</span>;
  if (!data.rows.length) return <span className="px-1 py-8 text-[13px] text-ink-muted">No rows match the current filter.</span>;
  const byCategory = config.kind === "pie" || series.length === 1;
  const reach = series.map(({ key }) => Math.max(0, ...data.rows.map((row) => Math.abs(Number(row[key] ?? 0)))));
  const tallest = Math.max(...reach);
  const dwarfed = config.kind === "pie" ? [] : series.filter((_, i) => reach[i] > 0 && reach[i] / tallest < 0.02);
  const swatch = (color: string | null | undefined, i: number) => <span className="h-2 w-2 shrink-0 rounded-[2px]" style={{ backgroundColor: color ?? chartColor(i) }} />;
  const marks = data.rows.map((row) => ({
    label: row.x,
    values: series.map(({ key }) => typeof row[key] === "number" ? row[key] as number : null),
    color: config.kind === "bar" && !first.explicit ? row.c : undefined,
  }));
  const line = { data: marks, series: series.map(({ label, color }) => ({ label, color: color ?? undefined })),
    formatValue: (value: number, index: number) => fmtNumber(value, series[index]?.cfg ?? {}),
    // the web's chart box is 320px with its legend inside; v0.37 draws no value labels, whatever Display says
    formatTick: (value: number) => fmtBare(value, first.cfg), height: series.length > 1 ? 294 : 320 };
  const note = (text: string) => <span className="mt-2 text-[11px] text-ink-muted/70">{text}</span>;
  return <div id="udb-chart" className="flex w-full min-w-0 max-w-[900px] shrink-0 flex-col rounded-lg border border-line-soft bg-panel p-3">
    {config.kind === "pie" ? <DonutChart donut={!!config.donut} height={294}
      data={data.rows.map((row) => ({ label: row.x, value: Number(row[first.key]), color: row.k === "\0other" ? "ink-muted" : row.c }))}
      formatValue={(value) => fmtNumber(value, first.cfg)} />
      : config.kind === "line" ? <LineChart {...line} /> : <BarChart {...line} stacked={config.stacked} />}
    <div className="mt-3 flex flex-col border-t border-line-soft pt-2 text-[11px]">
      <div className="flex flex-row py-1 text-ink-muted">
        <span className="min-w-0 flex-1 font-medium">{data.xLabel}</span>
        {series.map((s, i) => <span key={s.key} className="flex w-[140px] shrink-0 flex-row items-center justify-end gap-1.5 truncate font-medium">
          {!byCategory && swatch(s.color, i)}{s.label}</span>)}
      </div>
      {data.rows.map((row, ri) => <div key={row.k} className="flex flex-row border-t border-line-soft py-1">
        <span className="flex min-w-0 flex-1 flex-row items-center gap-1.5 truncate text-ink-soft">
          {byCategory && swatch(row.c ?? (series.length === 1 ? first.color : null), ri)}{row.x}</span>
        {series.map((s) => <span key={s.key} className="w-[140px] shrink-0 text-right text-ink">
          {row[s.key] == null ? "—" : fmtNumber(row[s.key], s.cfg)}</span>)}
      </div>)}
    </div>
    {dwarfed.length > 0 && note(`${dwarfed.map((s) => s.label).join(", ")} ${dwarfed.length > 1 ? "are" : "is"} too small to read beside ${series[reach.indexOf(tallest)]?.label} — a second scale would distort it, so chart it on its own instead.`)}
    {data.hidden > 0 && note(`Showing the first ${MAX_CATS} of ${MAX_CATS + data.hidden} groups — add a filter to narrow it.`)}
    {config.kind === "pie" && data.rows.some((row) => row.k === "\0other") && note(`A pie reads at a glance up to ${MAX_SLICES} slices; the rest are folded into Other.`)}
  </div>;
}

// as the web's tabs: Σ for a summary, bars for a chart, nothing for a table or board
function ViewIcon({ tab }: { tab: ViewTab }) {
  const Icon = tab.config.chart ? ChartColumn : tab.config.summary ? Sigma : null;
  return Icon && <Icon size={12} className="shrink-0" />;
}

function DatabaseSettings({ database, remove, onClose, onSave }: {
  database: Udb["db"]; remove: boolean; onClose: () => void; onSave: (name: string, icon: string | null) => Promise<void>;
}) {
  const [name, setName] = useState(database.name);
  const [icon, setIcon] = useState(database.icon ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save() {
    if (!name.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      await onSave(name.trim(), icon.trim() || null);
      onClose();
    } catch (failure) { setError(errorMessage(failure)); setBusy(false); }
  }
  return <Modal id="udb-database-settings" title={remove ? "Delete database" : "Rename database"}
    onClose={() => { if (!busy) onClose(); }}>
    {remove ? <span className="text-xs text-ink-soft">Delete {database.name} and its rows, properties, and comments?</span> : <>
      <Field label="Name"><input autoFocus id="udb-database-name" className={field} value={name}
        onChange={(event) => setName(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") void save(); }} /></Field>
      <IconField value={icon} onChange={setIcon} />
    </>}
    {error && <span className="text-xs text-blocked">{error}</span>}
    <div className="flex shrink-0 flex-row justify-end gap-2">
      <button className={control} disabled={busy} onClick={onClose}>Cancel</button>
      <button id={remove ? "udb-database-delete-confirm" : "udb-database-save"} disabled={busy || !name.trim()}
        className={remove ? `${control} border border-blocked/50 text-blocked` : primary} onClick={() => void save()}>
        {busy ? "Saving…" : remove ? "Delete database" : "Save"}
      </button>
    </div>
  </Modal>;
}

export function DatabaseView(props: DatabaseViewProps) {
  return <DatabaseContent key={props.databaseId} {...props} />;
}

function DatabaseContent({ databaseId, pageId, fallback, comments, onLink, onChanged,
  standalone = false, onActions, onDeleted }: DatabaseViewProps) {
  const [data, setData] = useState<Udb>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [tabs, setTabs] = useState(() => readTabs(databaseId));
  const [attachedPage, setAttachedPage] = useState<string | null>(null);
  const [display, setDisplay] = useState<{ n: number; section?: DisplaySection }>({ n: 0 });
  const [renaming, setRenaming] = useState<{ id: string; draft: string }>();
  const openDisplay = (section: DisplaySection) => setDisplay((previous) => ({ n: previous.n + 1, section }));
  const [addView, setAddView] = useState(false);
  const [editingPage, setEditingPage] = useState(false);
  const [propEditor, setPropEditor] = useState<{ prop: UdbProp | null }>();
  const [openRow, setOpenRow] = useState<{ id: string; focusComments: boolean }>();
  const [editing, setEditing] = useState<CellTarget>();
  const [inlineCell, setInlineCell] = useState<CellTarget>();
  const [creating, setCreating] = useState(false);
  const [databaseAction, setDatabaseAction] = useState<"rename" | "remove">();
  const [pageSize, setPageSize] = useState(readPageSize);
  const [page, setPage] = useState(0);
  const mounted = useRef(false);
  const tail = useRef<Promise<unknown>>(Promise.resolve());
  const changed = useRef(onChanged);
  changed.current = onChanged;
  const currentTabs = useRef(tabs);

  const load = useCallback(async () => {
    const next = await getUdb(databaseId);
    if (!next?.db || !Array.isArray(next.rows) || !Array.isArray(next.properties)) throw new Error("Database unavailable");
    return next;
  }, [databaseId]);

  useEffect(() => {
    mounted.current = true;
    let active = true;
    void load().then((next) => {
      if (!active) return;
      setData(next);
      const loaded = readTabs(databaseId, next.db.views);
      currentTabs.current = loaded;
      setTabs(loaded);
    }).catch((failure) => { if (active) setError(errorMessage(failure)); });
    return () => { mounted.current = false; active = false; };
  }, [databaseId, load, retry]);

  useEffect(() => {
    if (pageId !== undefined) return;
    let active = true;
    void listUdbs().then((databases) => {
      if (active && Array.isArray(databases)) setAttachedPage(databases.find(({ id }) => id === databaseId)?.page_id ?? null);
    }).catch(() => {});
    return () => { active = false; };
  }, [databaseId, pageId]);

  const effectivePage = pageId === undefined ? attachedPage : pageId;
  const notes = useRowComments(effectivePage, comments);
  const notesByRow = useMemo(() => {
    const result = new Map<string, PageComment[]>();
    for (const comment of notes.comments) {
      if (!comment.block_id.startsWith(ROW_COMMENT_PREFIX)) continue;
      const id = comment.block_id.slice(ROW_COMMENT_PREFIX.length);
      const list = result.get(id);
      if (list) list.push(comment);
      else result.set(id, [comment]);
    }
    return result;
  }, [notes.comments]);

  const enqueue = useCallback(<T,>(action: () => Promise<T>): Promise<T> => {
    const next = tail.current.then(action);
    tail.current = next.catch(() => undefined);
    return next;
  }, []);

  const run = useCallback(<T,>(action: () => Promise<T>): Promise<T> => enqueue(async () => {
    const result = await action();
    if (mounted.current) {
      try {
        const next = await load();
        if (mounted.current) { setData(next); setError(""); }
      } catch (failure) {
        if (mounted.current) setError(errorMessage(failure));
      }
      changed.current?.();
    }
    return result;
  }), [enqueue, load]);

  const saveTabs = useCallback((change: (current: ViewTabs) => ViewTabs) => enqueue(async () => {
    const from = currentTabs.current;
    let next = change(from);
    await checked(await updateUdb(databaseId, { views: next }));
    const active = currentTabs.current.active;
    if (active !== from.active && next.tabs.some(({ id }) => id === active)) next = { ...next, active };
    currentTabs.current = next;
    if (mounted.current) setTabs(next);
    storeTabs(databaseId, next);
  }), [databaseId, enqueue]);

  const updateTab = async (next: ViewTab) => {
    await saveTabs((previous) => ({
      ...previous, tabs: previous.tabs.map((tab) => tab.id === next.id ? next : tab),
    }));
    setPage(0);
  };
  const removeTab = (id: string) => saveTabs((previous) => {
    const tabs = previous.tabs.filter((tab) => tab.id !== id);
    return { tabs, active: previous.active === id ? tabs[0].id : previous.active };
  });

  const patch = useCallback((rowId: string, propId: string, value: unknown, options?: SelectOption[]) => run(async () => {
    if (options) await updateUdbProp(propId, { config: { options } });
    await checked(await patchUdbRow(rowId, { [propId]: value }));
  }), [run]);
  const report = useCallback((failure: unknown) => { if (mounted.current) setError(errorMessage(failure)); }, []);
  const selectRow = useCallback<OpenRow>((id, focusComments = false) => setOpenRow({ id, focusComments }), []);
  const editCell = useCallback<EditCell>((row, prop) => {
    if (!canEdit(prop)) return;
    if (prop.type === "checkbox") void patch(row.id, prop.id, row.vals[prop.id] !== true).catch(report);
    else setEditing({ rowId: row.id, propId: prop.id });
  }, [patch, report]);
  const editTableCell = useCallback<EditCell>((row, prop) => {
    if (canEdit(prop) && ["title", "number", "url"].includes(prop.type)) setInlineCell({ rowId: row.id, propId: prop.id });
    else editCell(row, prop);
  }, [editCell]);
  const dismissInline = useCallback((target: CellTarget) => setInlineCell((current) =>
    current?.rowId === target.rowId && current.propId === target.propId ? undefined : current), []);

  const active = tabs.tabs.find(({ id }) => id === tabs.active) ?? tabs.tabs[0];
  const config = active.config;
  const dbKind = config.chart ? "chart" : config.summary ? "summary" : config.board ? "board" : "table";
  useTrackSubView(`db:${dbKind}`, Boolean(standalone || dbKind !== "table"));
  const visible = useMemo(() => data?.properties.filter(({ id, type }) => type === "title" || !config.hidden?.includes(id)) ?? [], [data, config.hidden]);
  const scale = useScale();
  const columns = useMemo(() => visible.map((prop) => ({
    prop, width: scale * Math.min(640, Math.max(80, prop.width || (prop.type === "date" && prop.config.end ? 240 : WIDTHS[prop.type]) || 150)),
  })), [visible, scale]);
  const rows = useMemo(() => data ? applyView(data.rows, data.properties, config) : [], [data, config]);
  const groupProp = data?.properties.find(({ id }) => id === config.groupBy);
  const groups = useMemo(() => groupProp && !config.board && !config.chart ? groupRows(rows, groupProp) : null, [groupProp, rows, config.board, config.chart]);
  const paginatable = standalone && !config.chart && !config.summary && !config.board;
  const orderedRows = useMemo(() => groups?.flatMap((group) => group.rows) ?? rows, [groups, rows]);
  const limit = paginatable && pageSize !== "all" ? Number(pageSize) : Infinity;
  const pageCount = Math.max(1, Math.ceil(orderedRows.length / limit));
  const currentPage = Math.min(page, pageCount - 1);
  const first = Number.isFinite(limit) ? currentPage * limit : 0;
  const pageRows = useMemo(() => Number.isFinite(limit) ? orderedRows.slice(first, first + limit) : orderedRows,
    [orderedRows, first, limit]);
  const row = openRow && data?.rows.find(({ id }) => id === openRow.id);
  const editRow = editing && data?.rows.find(({ id }) => id === editing.rowId);
  const editProp = editing && data?.properties.find(({ id }) => id === editing.propId);
  const meta = data?.db ?? fallback;

  const addRow = useCallback((prop?: UdbProp, key?: string) => {
    if (creating) return;
    setCreating(true);
    void run(async () => {
      const vals = prop && key !== undefined ? { [prop.id]: laneValue(prop, key) } : undefined;
      const result = await createUdbRow(databaseId, vals);
      if (!result.id) throw new Error("Could not create row.");
      return result.id;
    }).then((id) => selectRow(id)).catch(report).finally(() => setCreating(false));
  }, [creating, databaseId, report, run, selectRow]);

  const compact = !standalone && !editingPage; // a page database reads as tabs and rows until Edit
  const mutatable = !!data && !config.chart && !config.summary;
  useEffect(() => {
    if (!standalone || !onActions || !data) return;
    onActions({
      rename: () => setDatabaseAction("rename"),
      remove: () => setDatabaseAction("remove"),
      addRow: mutatable && !creating ? () => addRow() : null,
    });
    return () => onActions(null);
  }, [standalone, onActions, !!data, mutatable, creating, addRow]);

  function changePageSize(value: string) {
    const size = SIZES.find((item) => item === value);
    if (!size) return;
    setPageSize(size);
    setPage(0);
    try { localStorage.setItem(PAGE_SIZE_KEY, size); } catch {}
  }

  function chooseTab(tab: ViewTab) {
    const next = { ...currentTabs.current, active: tab.id };
    currentTabs.current = next;
    setTabs(next);
    if (tab.id !== tabs.active) { setInlineCell(undefined); setPage(0); }
    storeTabs(databaseId, next);
  }

  function cycleSort(prop: UdbProp) {
    void saveTabs((previous) => ({
      ...previous, tabs: previous.tabs.map((tab) => {
        if (tab.id !== active.id) return tab;
        const sorts = tab.config.sorts;
        const sort = sorts.find(({ propId }) => propId === prop.id);
        const next = !sort ? [...sorts, { propId: prop.id, dir: 1 as const }] : sort.dir === 1
          ? sorts.map((item) => item === sort ? { ...sort, dir: -1 as const } : item)
          : sorts.filter((item) => item !== sort);
        return { ...tab, config: { ...tab.config, sorts: next } };
      }),
    })).then(() => setPage(0)).catch(report);
  }

  const toolbar = `${control} border border-line-soft`;
  // on a page: unframed, a title line over the tabs (the web's PageDatabase)
  return <div id={`page-database-${databaseId}`} className={`group/db flex w-full min-w-0 flex-col ${standalone
    ? "min-h-0 flex-1 overflow-hidden" : "shrink-0 gap-1"}`}>
    {!standalone && <div className="flex min-w-0 shrink-0 flex-row items-center gap-1.5 text-[12.5px] font-semibold text-ink">
      <DbIcon icon={meta?.icon} size={13} /><span className="min-w-0 truncate">{meta?.name || "Database"}</span>
      <Button id="udb-edit-toggle" variant="ghost" size="sm" aria-pressed={editingPage}
        title={editingPage ? "Back to view (Esc)" : "Edit: filters, sorts, columns, new rows"} onClick={() => setEditingPage(!editingPage)}
        className={`ml-1 font-normal ${editingPage ? "bg-copper/15 text-copper hover:text-copper" : "opacity-0 focus-visible:opacity-100 group-hover/db:opacity-100"}`}>
        {editingPage ? "Done" : "Edit"}
      </Button>
    </div>}
    {standalone && !onActions && <div className="flex min-w-0 shrink-0 flex-row items-center gap-2 bg-well/55 px-2.5 py-2">
      <DbIcon icon={meta?.icon} size={16} /><span className="min-w-0 truncate text-[13px] font-semibold text-ink">{meta?.name || "Database"}</span>
      <span className="min-w-0 flex-1" />
      {(data || fallback?.row_count !== undefined) && <span className={caption}>
        {data ? (rows.length !== data.rows.length ? `${rows.length} of ${data.rows.length}` : data.rows.length) : fallback?.row_count} rows
      </span>}
      {data && <>
        <button className={control} onClick={() => setDatabaseAction("rename")}>Rename</button>
        <button className={`${control} text-blocked`} onClick={() => setDatabaseAction("remove")}>Delete</button>
      </>}
      {!compact && mutatable && <Button id="udb-add-row" variant="primary" size="sm" disabled={creating} onClick={() => addRow()}>
        <Plus size={12} /> New row</Button>}
    </div>}
    {error && <div className="flex shrink-0 flex-row items-center gap-2 border-t border-line-soft px-2 py-1">
      <span className="min-w-0 text-xs text-blocked">{error}</span>
      <button className={control} onClick={() => { setError(""); setRetry(retry + 1); }}>Reload</button>
    </div>}
    {!data && !error && <span className="p-2 text-xs text-ink-muted">Loading database…</span>}
    {data && <>
      <DatabaseSlots dbId={databaseId} onDone={() => setRetry((n) => n + 1)} />
      {!data.rows.length && <DatabaseSlots dbId={databaseId} empty onDone={() => setRetry((n) => n + 1)} />}
      <div className={`flex min-w-0 shrink-0 flex-row items-center gap-2 px-6 ${compact ? "pt-2" : "border-b border-line-soft py-2"}`}>
        <div className="flex min-w-0 flex-1 flex-row items-center gap-1">
          <div className="flex min-w-0 flex-row items-center gap-0.5 overflow-x-auto rounded-[7px] bg-panel p-[3px]">
            {tabs.tabs.map((tab) => renaming?.id === tab.id
              ? <input key={tab.id} autoFocus aria-label="View name" className="h-6 w-[104px] shrink-0 rounded-md border border-copper/50 bg-panel px-2 text-[11.5px] text-ink"
                value={renaming.draft} onChange={(event) => setRenaming({ id: tab.id, draft: event.target.value })}
                onBlur={() => { const name = renaming.draft.trim(); setRenaming(undefined); if (name && name !== tab.name) void updateTab({ ...tab, name }).catch(report); }}
                onKeyDown={(event) => { if (event.key === "Enter" || event.key === "Escape") { if (event.key === "Escape") setRenaming({ id: tab.id, draft: tab.name }); event.currentTarget.blur(); } }} />
              : <div key={tab.id} className={`group/tab flex shrink-0 flex-row items-center rounded-[5px] ${tab.id === active.id ? "bg-tab-active" : ""}`}>
                <Button id={`udb-view-${tab.id}`} variant="ghost" size="sm" aria-pressed={tab.id === active.id} title={compact ? undefined : "double-click to rename"}
                  className={tab.id === active.id ? "font-medium text-ink" : ""}
                  onClick={() => chooseTab(tab)} onDoubleClick={() => { if (!compact) setRenaming({ id: tab.id, draft: tab.name }); }}>
                  <ViewIcon tab={tab} />{tab.name}
                </Button>
                {tabs.tabs.length > 1 && !compact && <IconButton tone="danger" className="mr-1 p-0.5 opacity-0 focus-visible:opacity-100 group-hover/tab:opacity-100"
                  title="delete view tab" aria-label="✕" onClick={() => void removeTab(tab.id).catch(report)}><X size={12} aria-hidden="true" /></IconButton>}
              </div>)}
          </div>
          {!compact && <IconButton id="udb-add-view" tone="close" className="flex h-6 w-6 shrink-0 items-center justify-center" aria-label="Add view"
            onClick={() => setAddView(true)}><Plus size={14} /></IconButton>}
        </div>
        {!compact && <div className="ml-auto flex shrink-0 flex-row items-center gap-2">
          {(config.filters.length > 0 || config.sorts.length > 0) &&
            <span className={`whitespace-nowrap ${caption}`}>{rows.length} of {data.rows.length}</span>}
          {config.board && <Button id="udb-add-property" variant="ghost" size="sm" onClick={() => setPropEditor({ prop: null })}>
            <Plus size={12} /> Property
          </Button>}
          <DatabaseDisplay view={config} props={data.properties} request={display}
            onChange={(next) => void updateTab({ ...active, config: next }).catch(report)} />
        </div>}
      </div>
      <div className={`flex w-full min-w-0 flex-col px-6 ${standalone ? "min-h-0 flex-1 overflow-y-auto py-4" : compact ? "shrink-0 pb-1 pt-1.5" : "shrink-0 py-4"}`}>
      {config.chart ? <Chart config={config.chart} rows={rows} properties={data.properties} />
        : config.summary ? <Summary groups={groups} properties={data.properties} view={config} onGroup={() => openDisplay("Group")} />
        : config.board ? <Board databaseId={databaseId} key={active.id} rows={rows} properties={data.properties} visible={visible}
          groupProp={groupProp && ["select", "checkbox"].includes(groupProp.type) ? groupProp : undefined}
          notes={notesByRow} onOpen={selectRow} onAdd={addRow} onGroup={() => openDisplay("Group")}
          onMove={(rowId, prop, key) => void patch(rowId, prop.id, laneValue(prop, key)).catch(report)} />
        : <Table databaseId={databaseId} key={`${active.id}-${currentPage}`} rows={rows} pageRows={pageRows}
          properties={data.properties} columns={columns} groups={groups} view={config}
          notes={notesByRow} onOpen={selectRow} onEdit={editTableCell} onProperty={(prop) => setPropEditor({ prop })}
          onSort={cycleSort} onLink={onLink} inlineCell={inlineCell} onCommit={patch} onDismiss={dismissInline} onError={report}
          standalone={standalone} compact={compact} onAddRow={() => addRow()} />}
      </div>
      {paginatable && rows.length > 0 && <div className="flex min-w-0 shrink-0 flex-row items-center gap-2 border-t border-line-soft px-6 py-1.5">
        <span className={caption}>Rows / page</span>
        <div className="w-[70px] shrink-0"><Select id="udb-page-size" value={pageSize} onChange={changePageSize}
          options={SIZES.map((value) => ({ value, label: value === "all" ? "All" : value }))} /></div>
        <span className="flex-1" />
        <span className={caption}>{first + 1}–{first + pageRows.length} / {rows.length}</span>
        {pageSize !== "all" && <>
          <button id="udb-previous-page" className={toolbar} aria-label="Previous page" disabled={currentPage <= 0}
            onClick={() => setPage(currentPage - 1)}><ChevronLeft size={12} /></button>
          <span className={caption}>{currentPage + 1}/{pageCount}</span>
          <button id="udb-next-page" className={toolbar} aria-label="Next page" disabled={currentPage >= pageCount - 1}
            onClick={() => setPage(currentPage + 1)}><ChevronRight size={12} /></button>
        </>}
      </div>}
      {databaseAction && <DatabaseSettings key={databaseAction} database={data.db} remove={databaseAction === "remove"}
        onClose={() => setDatabaseAction(undefined)} onSave={async (name, icon) => {
          if (databaseAction === "rename") {
            await run(async () => checked(await updateUdb(databaseId, { name, icon })));
          } else {
            await enqueue(async () => checked(await deleteUdb(databaseId)));
            if (mounted.current) setData(undefined);
            changed.current?.();
            onDeleted?.();
          }
        }} />}
      {addView && <Modal id="udb-new-view" title="Add view" onClose={() => setAddView(false)}>
        {OPTIONS.map(({ kind, Icon }) => <button key={kind} id={`udb-new-view-${kind.toLowerCase()}`} className={`${control} w-full`}
          onClick={() => {
            setAddView(false);
            const tab = makeTab(kind, data.properties);
            void saveTabs((previous) => ({ tabs: [...previous.tabs, tab], active: tab.id })).catch(report);
          }}><Icon size={15} /> {kind}</button>)}
      </Modal>}
      {propEditor && <PropertyEditor databaseId={databaseId} prop={propEditor.prop} properties={data.properties}
        onClose={() => setPropEditor(undefined)} onSaved={() => setPropEditor(undefined)} run={run} />}
      {row && openRow && <RowPanel key={row.id} row={row} dbName={data.db.name} props={data.properties}
        pageId={effectivePage} comments={notesByRow.get(row.id) ?? noComments} focusComments={openRow.focusComments}
        onClose={() => setOpenRow(undefined)} onEdit={editCell} run={run} refresh={notes.refresh} cellOpen={!!editing} onLink={onLink} />}
      {editRow && editProp && <CellEditor key={`${editRow.id}-${editProp.id}`} prop={editProp} row={editRow} onLink={onLink}
        onSave={(value, options) => patch(editRow.id, editProp.id, value, options)}
        onRelation={(id, remove) => run(async () => checked(await setUdbLink(editProp.id, editRow.id, id, remove)))}
        onClose={() => setEditing(undefined)} />}
    </>}
  </div>;
}
