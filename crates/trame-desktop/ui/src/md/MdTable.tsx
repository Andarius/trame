// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/md/MdTable.tsx (licenses/trame-MIT.txt).
import { ArrowDown, ArrowUp, Check, MessageSquare, Minus, Plus, Trash2 } from "lucide-react";
import { Fragment, useContext, useEffect, useRef, useState } from "react";
import { PANE_SPAN, RowSpan } from "../editor/span";
import { offsetTableRows, type TableChange } from "../editor/editor-table";
import { Inline, type LinkHandler } from "./md-inline";
import type { Table } from "./md-blocks";

type Props = {
  table: Table;
  onLink?: LinkHandler;
  onCommentRow?: (anchor: string) => void;
  onChange?: (change: TableChange) => void;
  /** The surrounding text size in px; cells use the web reader's 0.92em. */
  size?: number;
};

const compactAction = "flex h-5 w-3 shrink-0 items-center justify-center rounded text-ink-muted hover:bg-panel hover:text-copper";
const toolbar = "flex flex-row items-center rounded px-2 py-1 text-ink-muted hover:bg-panel hover:text-copper disabled:opacity-40";
type Cell = { row: number; column: number };
type Selection = { rows: Set<number>; anchor?: number };

export function MdTable({ table, onLink, onCommentRow, onChange, size = 13 }: Props) {
  const { header, columns, rows } = table;
  const [editing, setEditing] = useState<(Cell & { draft: string })>();
  const [selection, setSelection] = useState<Selection>(() => ({ rows: new Set() }));
  const [sizing, setSizing] = useState(false);
  const [hovered, setHovered] = useState<number | null>(null);
  const sized = columns.some(column => column.width !== null);
  const autoWidth = sized ? 120 : 88;
  const widths = columns.map(column => column.width ?? autoWidth);
  const trailingWidth = onCommentRow || onChange ? 28 : 0;
  const minWidth = widths.reduce((width, column) => width + column, (onChange ? 24 : 0) + trailingWidth);
  const cellSize = Math.round(size * 92) / 100;
  const selected = new Set([...selection.rows].filter(row => row < rows.length));
  const all = rows.length > 0 && selected.size === rows.length;
  const quiet = selected.size || sizing ? "" : "opacity-0";
  // each auto column's max-content width (one line per cell), measured below
  const measured = useRef<number[]>([]);
  const [naturals, setNaturals] = useState<number[]>([]);
  const natural = naturals.reduce((total, width) => total + width, 0);
  // an editable auto table as wide as its content wants spans past a 756px text column
  const wide = !!onChange && (sized ? minWidth : natural + 76) > 756;
  const onSpan = useContext(RowSpan);
  const span = !wide ? null : sized ? minWidth + 26 + 28 : PANE_SPAN;
  useEffect(() => onSpan?.(span), [onSpan, span]);
  useEffect(() => () => onSpan?.(null), [onSpan]);

  function begin(cell: Cell) {
    const { row, column } = cell;
    setEditing({ ...cell, draft: (row === -1 ? header[column] : rows[row]?.[column]) ?? "" });
  }

  function finish(save: boolean, step = 0) {
    if (!editing) return;
    const { row, column, draft } = editing;
    setEditing(undefined);
    if (save) onChange?.({ kind: "cell", row, column, value: draft });
    if (!step) return;
    const next = (row + 1) * header.length + column + step;
    if (next >= 0 && next < (rows.length + 1) * header.length) {
      begin({ row: Math.floor(next / header.length) - 1, column: next % header.length });
    }
  }

  function toggle(row: number, range: boolean) {
    setSelection(current => {
      const start = range && current.anchor !== undefined && current.anchor < rows.length ? current.anchor : row;
      const next = new Set([...current.rows].filter(index => index < rows.length));
      const add = !next.has(row);
      for (let index = Math.min(start, row); index <= Math.max(start, row); index++) {
        if (add) next.add(index);
        else next.delete(index);
      }
      return { rows: next, anchor: row };
    });
  }

  function move(direction: -1 | 1) {
    const order = offsetTableRows(rows.length, selected, direction);
    if (order.every((row, index) => row === index)) return;
    const anchor = selection.anchor === undefined ? -1 : order.indexOf(selection.anchor);
    setSelection({ rows: new Set(order.flatMap((row, index) => selected.has(row) ? [index] : [])), anchor: anchor < 0 ? undefined : anchor });
    onChange?.({ kind: "reorder-rows", order });
  }

  function remove(removed: number[]) {
    setSelection({ rows: new Set() });
    onChange?.({ kind: "delete-rows", rows: removed });
  }

  function add() {
    setSelection({ rows: new Set() });
    onChange?.({ kind: "add-row" });
    begin({ row: rows.length, column: 0 });
  }

  function resize(column: number, delta: number) {
    onChange?.({ kind: "widths", widths: [{ column, pixels: widths[column] + delta }] });
  }

  function scale(ratio: number | null) {
    onChange?.({ kind: "widths", widths: widths.map((width, column) => ({ column, pixels: ratio === null ? null : width * ratio })) });
  }

  // One grid holds every cell, so a column takes the width its widest cell needs; as an auto table's,
  // its share of the spare width follows its max-content width.
  const template = [
    ...(onChange ? ["24px"] : []),
    ...columns.map(({ width }, column) => width !== null ? `${width}px` : sized ? "minmax(120px, 1fr)"
      : naturals[column] ? `minmax(auto, ${naturals[column]}fr)` : "auto"),
    ...(trailingWidth ? [`${trailingWidth}px`] : []),
  ].join(" ");
  const rowLine = (row: number) => row < 0 ? "border-b border-line"
    : `${row < rows.length - 1 ? "border-b border-line-soft/50" : ""} ${selected.has(row) ? "bg-copper/[0.06]" : ""}`;
  // the grid has no row element to hover: the row under the pointer shows its controls
  const shown = (row: number) => selected.size || hovered === row ? "" : "opacity-0";
  const cells = (values: string[], row: number) => values.map((value, column) => {
    const { align, width } = columns[column];
    const heading = row < 0;
    const active = editing?.row === row && editing.column === column;
    return (
      <div
        key={column}
        id={onChange && !active ? `table-cell-${row}-${column}` : undefined}
        title={onChange && !active ? "Double-click to edit" : undefined}
        className={`flex flex-col gap-1 px-2.5 ${rowLine(row)} ${heading
          // a th centres its text in the row, a td keeps it at the top (align-top)
          ? `justify-center py-2 text-[${Math.round(cellSize * 80) / 100}px] font-medium uppercase tracking-wider text-ink-muted` : "py-1.5 text-ink-soft"}`}
        onMouseEnter={() => setHovered(row)}
        onDoubleClick={onChange && !active ? () => { setSelection({ rows: new Set() }); begin({ row, column }); } : undefined}
      >
        {active ? (
          <input id="table-cell-input" value={editing.draft} autoFocus aria-label="Table cell value"
            className="min-w-0 rounded border border-copper/50 bg-well px-1"
            style={width === null ? { width: 0, minWidth: "100%" } : undefined}
            onChange={event => setEditing({ row, column, draft: event.target.value })}
            onBlur={() => finish(true)}
            onKeyDown={event => {
              event.stopPropagation();
              if ("isComposing" in event && event.isComposing) return;
              if (event.key !== "Enter" && event.key !== "Escape" && event.key !== "Tab") return;
              event.preventDefault();
              finish(event.key !== "Escape", event.key === "Tab" ? (event.shiftKey ? -1 : 1) : 0);
            }} />
        ) : <Inline text={value} onLink={onLink} align={align} size={heading ? cellSize * 0.8 : cellSize} />}
        {heading && sizing && <div className="flex flex-row gap-0.5 text-xs">
          <button id={`table-column-narrow-${column}`} className={compactAction} type="button" aria-label={`Narrow column ${column + 1}`}
            onClick={() => resize(column, -16)}><Minus size={12} /></button>
          <button id={`table-column-widen-${column}`} className={compactAction} type="button" aria-label={`Widen column ${column + 1}`}
            onClick={() => resize(column, 16)}><Plus size={12} /></button>
        </div>}
      </div>
    );
  });
  const box = (checked: boolean) => `flex h-3.5 w-3.5 items-center justify-center rounded-sm border ${checked
    ? "border-copper bg-copper text-copper-ink" : "border-chipline bg-panel"}`;
  return (
    <div className={`group/table relative flex min-w-0 max-w-full flex-col rounded-lg border border-line bg-block py-1 text-[${cellSize}px]`}
      // narrower sized columns set the card's width (the web's CARD_CHROME: px-3 and the border)
      style={onChange && sized && !wide ? { width: minWidth + 26 } : undefined}
      onKeyDown={onChange && (event => {
        if (!selected.size) return;
        switch (event.key) {
          case "ArrowUp": move(-1); break;
          case "ArrowDown": move(1); break;
          case "Backspace":
          case "Delete": remove([...selected]); break;
          case "Escape": setSelection({ rows: new Set() }); break;
          default: return;
        }
        event.stopPropagation();
        event.preventDefault();
      })}>
      {!sized && <div aria-hidden className="pointer-events-none absolute left-0 top-0 h-0 w-[100000px] overflow-hidden opacity-0">
        {/* the same header and cells at max-content: each header cell's width is its column's */}
        <div className="absolute left-0 top-0 grid" style={{ gridTemplateColumns: `repeat(${header.length}, max-content)` }}>
          {[header, ...rows].flatMap((values, row) => values.map((value, column) => <div key={`${row}-${column}`}
            className={`px-2.5 ${row ? "" : `text-[${Math.round(cellSize * 80) / 100}px] font-medium uppercase tracking-wider`}`}
            onLayout={row ? undefined : rect => {
              measured.current[column] = rect.width;
              measured.current.length = header.length;
              setNaturals(Array.from(measured.current, width => width ?? 0));
            }}>
            <Inline text={value} onLink={onLink} size={row ? cellSize : cellSize * 0.8} />
          </div>))}
        </div>
      </div>}
      {/* the grid scrolls itself: its cells, not a wrapper, are what overflows */}
      <div className="grid min-w-0 overflow-x-auto px-3" style={{ gridTemplateColumns: template }} onMouseLeave={() => setHovered(null)}>
        {onChange && <div className={`flex items-center justify-center px-1 py-2 ${rowLine(-1)}`} onMouseEnter={() => setHovered(-1)}>
          {/* the web's checkbox sits in a line box of the table's text: a zero-width strut keeps its height */}
          {"\u200b"}
          <button id="table-select-all" type="button" className={`${box(all)} ${selected.size ? "" : "opacity-0 hover:opacity-100"}`} aria-pressed={all}
            disabled={!rows.length} aria-label="Select all rows" onClick={() => setSelection({ rows: new Set(all ? [] : rows.map((_, index) => index)) })}>
            {all && <Check size={10} />}
          </button>
        </div>}
        {cells(header, -1)}
        {trailingWidth > 0 && <div className={rowLine(-1)} onMouseEnter={() => setHovered(-1)} />}
        {rows.map((row, index) => <Fragment key={index}>
          {onChange && <div className={`flex flex-col items-center px-1 py-1.5 ${rowLine(index)}`} onMouseEnter={() => setHovered(index)}>
            <button id={`table-select-${index}`} type="button" className={`${box(selected.has(index))} ${shown(index)}`}
              aria-pressed={selected.has(index)} title="Select row — shift-click ranges, ↑↓ move, Del remove"
              aria-label={`Select row ${index + 1}`} onClick={event => {
                toggle(index, event.shiftKey);
                event.currentTarget.focus();
              }}>
              {selected.has(index) && <Check size={10} />}
            </button>
          </div>}
          {cells(row, index)}
          {trailingWidth > 0 && <div className={`flex flex-col items-start px-1 py-1 ${rowLine(index)}`} onMouseEnter={() => setHovered(index)}>
            {onCommentRow && <button id={`table-comment-${index}`} type="button" title="Comment on this row"
              className={`flex h-[18px] items-center rounded px-1 text-ink-muted hover:bg-panel hover:text-copper ${hovered === index ? "" : "opacity-0"}`}
              aria-label={`Comment on row ${index + 1}`} onClick={() => onCommentRow(table.rowAnchors[index])}><MessageSquare size={11} /></button>}
            {onChange && <button id={`table-delete-${index}`} type="button" title="Delete this row"
              className={`rounded px-1 text-[13px] text-ink-muted hover:bg-panel hover:text-blocked ${hovered === index ? "" : "opacity-0"}`}
              aria-label={`Delete row ${index + 1}`} onClick={() => remove([index])}>×</button>}
          </div>}
        </Fragment>)}
      </div>
      {onChange && <div className={`mx-3 my-1 flex flex-row flex-wrap items-center gap-1 text-[${Math.round(cellSize * 80) / 100}px] ${quiet} group-hover/table:opacity-100`}>
        <button id="table-add-row" type="button" title="Add a row at the end" className={`${toolbar} flex-1`} onClick={add}>+ Row</button>
        <button id="table-move-up" type="button" className={toolbar} disabled={!selected.size} aria-label="Move selected rows up"
          onClick={() => move(-1)}><ArrowUp size={12} /></button>
        <button id="table-move-down" type="button" className={toolbar} disabled={!selected.size} aria-label="Move selected rows down"
          onClick={() => move(1)}><ArrowDown size={12} /></button>
        <button id="table-delete-rows" type="button" className={toolbar} disabled={!selected.size} aria-label="Delete selected rows"
          onClick={() => remove([...selected])}><Trash2 size={12} /></button>
        <button id="table-widths" type="button" className={toolbar} aria-expanded={sizing} onClick={() => setSizing(!sizing)}>Widths</button>
        {sizing && <>
          <button id="table-narrow" type="button" className={toolbar} onClick={() => scale(0.8)}>Narrow table</button>
          <button id="table-widen" type="button" className={toolbar} onClick={() => scale(1.2)}>Widen table</button>
          <button type="button" className={toolbar} disabled={!sized} onClick={() => scale(null)}>Auto widths</button>
        </>}
      </div>}
    </div>
  );
}
