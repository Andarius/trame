// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/udb/cells.tsx (licenses/trame-MIT.txt).
import { createElement, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, Check, Plus } from "lucide-react";
import { getUdb, openInBrowser, type PropConfig, type SelectOption, type Udb, type UdbProp, type UdbRow } from "../api";
import { caption, control, DbIcon, errorMessage, field, Field, imageIcon, Modal, primary } from "./controls";
import { OPTION_COLORS } from "./PropertyEditor";
import { newId } from "./view-tabs";

type Range = { min: number; max: number };
const RAMP = ["#7bd88f", "#e3c567", "#e06c75"];
const text = (value: unknown) => typeof value === "string" || typeof value === "number" ? String(value) : "";
function dateValue(value: unknown) {
  if (value && typeof value === "object" && "start" in value) {
    return { start: text(value.start), end: "end" in value ? text(value.end) : "" };
  }
  return { start: text(value), end: "" };
}
const selection = (value: unknown) => Array.isArray(value)
  ? value.filter((id): id is string => typeof id === "string") : typeof value === "string" && value ? [value] : [];

/** The number alone, at the column's precision: a chart's axis labels. */
export function fmtBare(value: unknown, config: PropConfig): string {
  if (value == null || value === "" || Number.isNaN(Number(value))) return "";
  const number = Number(value);
  return config.precision == null ? String(number) : number.toFixed(Math.min(20, Math.max(0, config.precision)));
}

export function fmtNumber(value: unknown, config: PropConfig): string {
  if (value == null || value === "") return "";
  const number = Number(value);
  if (!Number.isFinite(number)) return text(value);
  const precision = config.precision;
  const label = precision == null ? String(number) : number.toFixed(Math.min(20, Math.max(0, precision)));
  if (config.unit) return `${label} ${config.unit}`;
  if (config.format === "euro") return `${label} €`;
  if (config.format === "dollar") return `$${label}`;
  if (config.format === "percent") return `${label} %`;
  return label;
}

function numberConfig(prop: UdbProp, row: UdbRow, properties: UdbProp[]) {
  const config = prop.config;
  const sibling = config.unit_prop && properties.find(({ id }) => id === config.unit_prop);
  if (!sibling) return config;
  const raw = row.vals[sibling.id];
  const unit = sibling.type === "select" ? sibling.config.options?.find(({ id }) => id === raw)?.name : text(raw);
  return unit ? { ...config, unit } : config;
}

function blend(a: string, b: string, t: number) {
  const channels = [1, 3, 5].map((index) => {
    const left = parseInt(a.slice(index, index + 2), 16);
    const right = parseInt(b.slice(index, index + 2), 16);
    return Math.round(left * (1 - t) + right * t).toString(16).padStart(2, "0");
  });
  return `#${channels.join("")}`;
}

export function valueColor(value: number, config: PropConfig, range?: Range) {
  if (config.color_mode === "rules") return [...(config.rules ?? [])]
    .sort((a, b) => (a.lt ?? Infinity) - (b.lt ?? Infinity))
    .find(({ lt }) => lt == null || value < lt)?.color;
  if (config.color_mode !== "scale") return config.color || undefined;
  const min = config.scale_min ?? range?.min ?? 0;
  const max = config.scale_max ?? range?.max ?? config.max ?? 100;
  const progress = max <= min ? 0.5 : Math.max(0, Math.min(1, (value - min) / (max - min)));
  const t = config.good === "high" ? 1 - progress : progress;
  return t < 0.5 ? blend(RAMP[0], RAMP[1], t * 2) : blend(RAMP[1], RAMP[2], (t - 0.5) * 2);
}

// a hex colour with an alpha suffix, as the web tints chips and washes
export const tint = (color: string | null | undefined, alpha: string) => color && /^#[\da-f]{6}$/i.test(color) ? `${color}${alpha}` : undefined;

function ring(progress: number, color?: string) {
  const angle = progress * Math.PI * 2;
  const endX = (12 + 9 * Math.sin(angle)).toFixed(3);
  const endY = (12 - 9 * Math.cos(angle)).toFixed(3);
  const paths = progress >= 1 ? [["circle", { cx: 12, cy: 12, r: 9 }]]
    : [["path", { d: `M 12 3 A 9 9 0 ${progress > 0.5 ? 1 : 0} 1 ${endX} ${endY}` }]];
  return <div className="relative size-[18px] shrink-0 rounded-full border-2 border-line">
    {progress > 0 && createElement("svg", {
      className: "absolute -inset-0.5 text-copper",
      width: 18, height: 18,
      icon: { paths, size: 18, strokeWidth: 3.3, color: color ?? "currentColor", absoluteStrokeWidth: false },
    })}
  </div>;
}

// upstream's NumberViz: plain, pill, dot or tinted text; or a bar or ring filled to value / max
function NumberViz({ value, config, range }: { value: unknown; config: PropConfig; range?: Range }) {
  const label = fmtNumber(value, config);
  const number = Number(value);
  if (value == null || value === "" || Number.isNaN(number)) return label ? <span className="min-w-0 truncate">{label}</span> : null;
  const color = valueColor(number, config, range);
  const bare = fmtBare(value, config);
  if ((config.show_as ?? "number") === "number") {
    const apply = config.color_apply ?? "none";
    const unit = config.unit && <span className="ml-1 shrink-0 text-[10.5px] text-ink-muted">{config.unit}</span>;
    if (apply === "pill" && color) return <span className="min-w-0 truncate rounded-full px-2 text-[11px] leading-[1.6]"
      style={{ color, backgroundColor: tint(color, "1f") }}>{label}</span>;
    if (apply === "dot" && color) return <>
      <span className="mr-1.5 size-[7px] shrink-0 rounded-full" style={{ backgroundColor: color }} /><span className="min-w-0 truncate">{bare}</span>{unit}
    </>;
    if (apply === "text" && color) return <>
      <span className="min-w-0 truncate" style={{ color }}>{bare}</span>
      {config.unit && <span className="ml-1 shrink-0 text-[10.5px]" style={{ color: tint(color, "99") ?? color }}>{config.unit}</span>}
    </>;
    return unit ? <><span className="min-w-0 truncate">{bare}</span>{unit}</> : <span className="min-w-0 truncate">{label}</span>;
  }
  const max = config.max && config.max > 0 ? config.max : 100;
  const progress = Math.max(0, Math.min(1, number / max));
  const shown = config.show_value !== false && <span className="shrink-0 text-[11px] tabular-nums text-ink-soft">{label}</span>;
  return <div className="flex min-w-0 flex-1 flex-row items-center gap-1.5">
    {config.show_as === "bar" ? <div className="relative h-1.5 min-w-6 flex-1 overflow-hidden rounded-full bg-line">
      <div className="absolute inset-y-0 left-0 rounded-full bg-copper" style={{ width: `${progress * 100}%`, backgroundColor: color ?? undefined }} />
    </div> : ring(progress, color ?? undefined)}
    {shown}
  </div>;
}

function OptionChip({ label, color }: { label: string; color?: string }) {
  return <span className="min-w-0 shrink-0 truncate rounded px-1.5 py-0.5 text-[10.5px] font-medium leading-none text-ink-soft"
    style={{ color, backgroundColor: tint(color, "24") }}>{label}</span>;
}

export function rowTitle(row: UdbRow, props: UdbProp[]) {
  return text(row.vals[props.find(({ type }) => type === "title")?.id ?? ""]).trim() || "Untitled";
}

/** A cell's value; `table` draws it as the web's grid does: no icon or placeholder title, dates split. */
export function CellValue({ prop, row, properties, range, table = false }: {
  prop: UdbProp; row: UdbRow; properties: UdbProp[]; range?: Range; table?: boolean;
}) {
  const raw = row.vals[prop.id];
  if (prop.type === "checkbox") return <span className={`flex size-4 shrink-0 items-center justify-center rounded border text-[10px] ${raw === true
    ? "border-copper bg-copper text-copper-ink" : "border-chipline text-transparent"}`}>✓</span>;
  if (prop.type === "select" || prop.type === "multi_select") return selection(raw).map((id) => {
    const item = prop.config.options?.find((option) => option.id === id);
    return item ? <OptionChip key={id} color={item.color} label={item.name} /> : null;
  });
  if (prop.type === "relation") return (row.relations[prop.id] ?? []).map(({ id, title, icon }) =>
    <span key={id} className="flex min-w-0 shrink-0 flex-row items-center gap-1 rounded border border-chipline/60 px-1.5 py-0.5 text-[10.5px] leading-none text-ink-soft">
      {icon && <DbIcon icon={icon} size={imageIcon(icon) ? 15 : 11} />}<span className="min-w-0 truncate">{title || "untitled"}</span>
    </span>);
  if (prop.type === "number" || prop.type === "formula" || prop.type === "rollup") {
    const value = prop.type === "number" ? raw : row.derived[prop.id];
    if (value && typeof value === "object" && "error" in value) {
      return <span className="truncate text-[11px] text-blocked" title={text(value.error)}>! <span className="text-blocked/60">error</span></span>;
    }
    return <NumberViz value={value} config={numberConfig(prop, row, properties)} range={range} />;
  }
  if (prop.type === "date" && table) {
    const { start, end } = dateValue(raw);
    const part = (value: string) => <span className={`min-w-0 flex-1 truncate tabular-nums ${value ? "" : "text-ink-muted/50"}`}>{value || "—"}</span>;
    return prop.config.end ? <>{part(start)}<span className="px-0.5 text-[10px] text-ink-muted/50">→</span>{part(end)}</> : part(start);
  }
  const date = prop.type === "date" ? dateValue(raw) : null;
  const label = date ? [date.start, prop.config.end ? date.end : ""].filter(Boolean).join(" → ") : text(raw);
  if (table) return <span className="min-w-0 truncate">{label}</span>;
  return <>
    {prop.type === "title" && row.icon && <DbIcon icon={row.icon} />}
    <span className={`min-w-0 truncate ${prop.type === "title" ? "font-medium text-ink" : prop.type === "url" ? "text-copper" : ""}`}>
      {label || (prop.type === "title" ? "Untitled" : "")}
    </span>
  </>;
}

export const canEdit = (prop: UdbProp) => !prop.config.source && prop.type !== "formula" && prop.type !== "rollup";

export type CellTarget = { rowId: string; propId: string };

function inputValue(prop: UdbProp, draft: string): string | number | null {
  if (prop.type !== "number") return draft || null;
  if (!draft.trim()) return null;
  const number = Number(draft.trim().replace(",", "."));
  if (!Number.isFinite(number)) throw new Error("Enter a number.");
  return number;
}

export function InlineCell({ prop, row, onCommit, onDismiss, onError }: {
  prop: UdbProp; row: UdbRow;
  onCommit: (rowId: string, propId: string, value: unknown) => Promise<void>;
  onDismiss: (target: CellTarget) => void; onError: (failure: unknown) => void;
}) {
  const original = text(row.vals[prop.id]);
  const [draft, setDraft] = useState(original);
  const [invalid, setInvalid] = useState(false);
  const pending = useRef(false);
  const target = { rowId: row.id, propId: prop.id };
  async function save() {
    if (pending.current) return;
    if (draft === original) { onDismiss(target); return; }
    pending.current = true;
    try {
      await onCommit(row.id, prop.id, inputValue(prop, draft));
      onDismiss(target);
    } catch (failure) {
      setInvalid(true);
      onError(failure);
    } finally { pending.current = false; }
  }
  return <div id="udb-cell-editor" className="flex h-7 min-w-0 flex-1 flex-row items-center gap-0.5">
    <input id="udb-cell-input" autoFocus aria-label={prop.name} className={`h-6 min-w-0 flex-1 rounded border bg-panel px-1 text-xs text-ink ${invalid ? "border-blocked" : "border-copper"}`}
      value={draft} onChange={(event) => { setDraft(event.target.value); setInvalid(false); }} onBlur={() => void save()}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          pending.current = true;
          onDismiss(target);
        } else if (event.key === "Enter") {
          event.preventDefault();
          void save();
        }
      }} />
    <button id="udb-cell-save" aria-label="Save cell" className={`${control} px-0.5`} onClick={() => void save()}><Check size={13} /></button>
  </div>;
}

export function CellEditor({ prop, row, onSave, onRelation, onClose, onLink }: {
  prop: UdbProp; row: UdbRow;
  onSave: (value: unknown, options?: SelectOption[]) => Promise<void>;
  onRelation: (id: string, remove: boolean) => Promise<void>;
  onClose: () => void; onLink?: (href: string) => void;
}) {
  const raw = row.vals[prop.id];
  const [draft, setDraft] = useState(text(raw));
  const [date, setDate] = useState(() => dateValue(raw));
  const [selected, setSelected] = useState(() => selection(raw));
  const [options, setOptions] = useState(() => prop.config.options ?? []);
  const [target, setTarget] = useState<Udb>();
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const select = prop.type === "select" || prop.type === "multi_select";
  const relation = prop.type === "relation";
  const matches = (label: string) => label.toLowerCase().includes(search.trim().toLowerCase());

  useEffect(() => {
    if (!relation || !prop.config.target_db) return;
    let active = true;
    void getUdb(prop.config.target_db).then((result) => {
      if (!Array.isArray(result?.properties) || !Array.isArray(result.rows)) throw new Error("Related database unavailable");
      if (active) setTarget(result);
    }).catch((failure) => { if (active) setError(errorMessage(failure)); });
    return () => { active = false; };
  }, [relation, prop.config.target_db]);

  function accept(id: string) {
    if (prop.type === "select") setSelected(selected.includes(id) ? [] : [id]);
    else setSelected(selected.includes(id) ? selected.filter((current) => current !== id) : [...selected, id]);
  }

  function addOption() {
    const name = search.trim();
    if (!name || options.some((item) => item.name.toLowerCase() === name.toLowerCase())) return;
    const id = newId();
    setOptions([...options, { id, name, color: OPTION_COLORS[options.length % OPTION_COLORS.length] }]);
    accept(id);
    setSearch("");
  }

  async function submit(clear = false) {
    if (busy) return;
    let value: unknown = null;
    try { if (!clear) value = inputValue(prop, draft); }
    catch (failure) { setError(errorMessage(failure)); return; }
    if (prop.type === "date") {
      if (!clear && [date.start, date.end].some((part) => part.trim() && !/^\d{4}-\d{2}-\d{2}(?:T[\d:.+\-Z]+)?$/.test(part.trim()))) {
        setError("Enter an ISO date such as 2026-11-27.");
        return;
      }
      const start = date.start.trim(), end = date.end.trim();
      value = start || end ? { start, ...(end ? { end } : {}) } : null;
    }
    if (select) value = selected.length ? prop.type === "select" ? selected[0] : selected : null;
    setBusy(true);
    setError("");
    try {
      await onSave(clear ? null : value, options !== prop.config.options && options.length ? options : undefined);
      onClose();
    } catch (failure) {
      setError(errorMessage(failure));
      setBusy(false);
    }
  }

  async function link(id: string, remove: boolean) {
    if (busy) return;
    setBusy(true);
    setError("");
    try { await onRelation(id, remove); } catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(false); }
  }

  const linked = row.relations[prop.id] ?? [];
  const candidates = target?.rows.map((candidate) => ({
    id: candidate.id, title: rowTitle(candidate, target.properties), icon: candidate.icon,
  })).filter(({ title }) => matches(title)) ?? [];
  const submitOnEnter = (event: { key: string; preventDefault: () => void }) => {
    if (event.key === "Enter") { event.preventDefault(); void submit(); }
  };

  let editor: ReactNode;
  if (select || relation) {
    const displayed = select ? options.filter(({ name }) => matches(name)).map(({ id, name, color }) => ({
      id, title: name, selected: selected.includes(id), color, icon: null,
    })) : candidates.map((candidate) => ({ ...candidate, selected: linked.some(({ id }) => candidate.id === id), color: undefined }));
    editor = <>
      <input autoFocus id="udb-cell-input" className={field} aria-label={relation ? "Search related rows" : "Filter options"}
        placeholder={relation ? "Search related rows…" : "Filter or create an option…"} value={search}
        onChange={(event) => setSearch(event.target.value)} onKeyDown={(event) => {
          if (event.key === "Enter" && select && !displayed.length) { event.preventDefault(); addOption(); }
        }} />
      {relation && linked.length > 0 && <div className="flex flex-row flex-wrap gap-1">
        {linked.map(({ id, title }) => <button key={id} className={`${control} bg-chipline`} aria-label={`Unlink ${title}`}
          disabled={busy} onClick={() => void link(id, true)}>{title || "Untitled"} ×</button>)}
      </div>}
      <div className="flex max-h-60 shrink-0 flex-col overflow-y-auto">
        {displayed.map(({ id, title, selected: active, color, icon }) => <button key={id} className={`${control} w-full justify-between text-left`}
          disabled={busy} aria-pressed={active} onClick={() => select ? accept(id) : void link(id, active)}>
          <span className="flex min-w-0 flex-row items-center gap-1">
            {icon && <DbIcon icon={icon} />}{select ? <OptionChip label={title} color={color} /> : <span className="truncate text-ink">{title}</span>}
          </span>
          {active && <Check size={14} className="text-copper" />}
        </button>)}
        {!displayed.length && <span className={caption}>{relation && !target ? "Loading related rows…" : "No matches"}</span>}
      </div>
      {select && search.trim() && !options.some((item) => item.name.toLowerCase() === search.trim().toLowerCase()) &&
        <button className={`${control} self-start`} onClick={addOption}><Plus size={13} /> Create “{search.trim()}”</button>}
    </>;
  } else if (prop.type === "date") {
    editor = <>
      <Field label="Start date"><input autoFocus id="udb-cell-input" className={field} placeholder="YYYY-MM-DD" value={date.start}
        onChange={(event) => setDate({ ...date, start: event.target.value })} onKeyDown={submitOnEnter} /></Field>
      {prop.config.end && <Field label="End date"><input className={field} placeholder="YYYY-MM-DD" value={date.end}
        onChange={(event) => setDate({ ...date, end: event.target.value })} onKeyDown={submitOnEnter} /></Field>}
    </>;
  } else if (prop.type === "text") {
    editor = <textarea autoFocus id="udb-cell-input" className={`min-h-28 ${field}`} value={draft} aria-label={prop.name}
      onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => {
        if (event.ctrlKey || event.metaKey) submitOnEnter(event);
      }} />;
  } else {
    editor = <input autoFocus id="udb-cell-input" className={field} value={draft} aria-label={prop.name}
      onChange={(event) => setDraft(event.target.value)} onKeyDown={submitOnEnter} />;
  }

  return <Modal id="udb-cell-editor" title={`Edit ${prop.name}`} onClose={() => { if (!busy) onClose(); }}>
    {editor}
    {error && <span className="text-xs text-blocked">{error}</span>}
    <div className="flex shrink-0 flex-row items-center justify-end gap-2">
      {prop.type === "url" && /^https?:\/\//i.test(draft) && <button className={control} aria-label="Open link"
        onClick={() => onLink ? onLink(draft) : void openInBrowser(draft).catch((failure) => setError(errorMessage(failure)))}><ArrowUpRight size={14} /> Open</button>}
      {!relation && <button className={`${control} mr-auto`} disabled={busy} onClick={() => void submit(true)}>Clear</button>}
      <button className={control} disabled={busy} onClick={onClose}>{relation ? "Done" : "Cancel"}</button>
      {!relation && <button id="udb-cell-save" className={primary} disabled={busy} onClick={() => void submit()}>{busy ? "Saving…" : "Save"}</button>}
    </div>
  </Modal>;
}
