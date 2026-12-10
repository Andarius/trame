// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/udb/PropertyEditor.tsx (licenses/trame-MIT.txt).
import { useEffect, useState } from "react";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { createUdbProp, deleteUdbProp, getUdb, listUdbIcons, listUdbs, updateUdbProp, type PropConfig, type PropType, type UdbMeta, type UdbProp } from "../api";
import { caption, checked, Choices, control, DbIcon, errorMessage, field, Field, Modal, primary, Toggle, type Choice } from "./controls";
import { newId } from "./view-tabs";

export const PROPERTY_TYPES: Record<PropType, [label: string, glyph: string]> = {
  title: ["Title", "Aa"], text: ["Text", "≡"], number: ["Number", "#"], select: ["Select", "▾"],
  multi_select: ["Multi-select", "≔"], date: ["Date", "◷"], url: ["URL", "↗"], checkbox: ["Checkbox", "☑"],
  relation: ["Relation", "⇄"], formula: ["Formula", "ƒ"], rollup: ["Rollup", "∑"],
};

export const OPTION_COLORS = ["#7a9ee7", "#b590e7", "#c98a63", "#7bd88f", "#e3c567", "#e06c75", "#6b7280"];
export const propChoices = (props: UdbProp[]): Choice[] => props.map(({ id, name }) => ({ id, label: name }));
export const choices = (values: string[]): Choice[] => values.map((value) => ({ id: value, label: value.replaceAll("_", " ") }));

export function PropertyMark({ prop }: { prop: UdbProp }) {
  return prop.config.icon ? <DbIcon icon={prop.config.icon} size={13} />
    : <span className="shrink-0 font-mono text-[11px] text-ink-muted">{PROPERTY_TYPES[prop.type]?.[1] ?? "?"}</span>;
}

export function IconField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const [icons, setIcons] = useState<string[] | null>(null);
  return <Field label="Icon">
    <div className="flex flex-row items-center gap-1">
      {value && <DbIcon icon={value} />}
      <input className={`flex-1 ${field}`} aria-label="Icon" placeholder="Emoji or image address" value={value} onChange={(event) => onChange(event.target.value)} />
      <button className={control} onClick={() => {
        if (icons) setIcons(null);
        else void listUdbIcons().then((result) => setIcons(Array.isArray(result) ? result : [])).catch(() => setIcons([]));
      }}>{icons ? "Hide icons" : "Browse"}</button>
    </div>
    {icons && <div className="flex max-h-28 flex-row flex-wrap overflow-y-auto rounded-md bg-well p-1">
      {["📊", "📌", "🗂️", "🧪", "🧾", "🚀", "📅", "💡", ...icons.slice(0, 96)].map((icon) =>
        <button key={icon} className={control} aria-label={icon} onClick={() => { onChange(icon); setIcons(null); }}>
          <DbIcon icon={icon} />
        </button>)}
    </div>}
  </Field>;
}

export function PropertyEditor({ databaseId, prop, properties, onClose, onSaved, run }: {
  databaseId: string; prop: UdbProp | null; properties: UdbProp[];
  onClose: () => void; onSaved: () => void;
  run: <T>(change: () => Promise<T>) => Promise<T>;
}) {
  const [name, setName] = useState(prop?.name ?? "");
  const [type, setType] = useState<PropType>(prop?.type ?? "text");
  const [width, setWidth] = useState(prop?.width?.toString() ?? "");
  const [config, setConfig] = useState<PropConfig>(prop?.config ?? {});
  const [databases, setDatabases] = useState<UdbMeta[]>([]);
  const [targetProps, setTargetProps] = useState<UdbProp[]>([]);
  const [busy, setBusy] = useState(false);
  const [remove, setRemove] = useState(false);
  const [error, setError] = useState("");
  const relations = properties.filter(({ type }) => type === "relation");
  const targetDb = relations.find(({ id }) => id === config.relation_prop)?.config.target_db;
  const selectedProp = targetProps.find(({ id }) => id === config.target_prop);
  const numeric = type === "number" || type === "formula" || type === "rollup";
  const widthValue = width.trim() ? Number(width) : null;

  useEffect(() => {
    if (type === "relation") void listUdbs().then((result) => {
      if (Array.isArray(result)) setDatabases(result);
    }).catch((failure) => setError(errorMessage(failure)));
  }, [type]);

  useEffect(() => {
    let active = true;
    setTargetProps([]);
    if (type === "rollup" && targetDb) void getUdb(targetDb).then((result) => {
      if (active && Array.isArray(result.properties)) setTargetProps(result.properties);
    }).catch((failure) => { if (active) setError(errorMessage(failure)); });
    return () => { active = false; };
  }, [type, targetDb]);

  function patch(value: Partial<PropConfig>) {
    setConfig((current) => ({ ...current, ...value }));
  }
  function numberField(label: string, key: "precision" | "max" | "scale_min" | "scale_max") {
    return <Field label={label}><input className={field} aria-label={label} defaultValue={config[key]?.toString() ?? ""}
      onChange={(event) => {
        const text = event.target.value;
        patch({ [key]: text.trim() ? Number(text) : undefined });
      }} /></Field>;
  }
  async function save() {
    if (busy || !name.trim()) return;
    if (widthValue !== null && (!Number.isInteger(widthValue) || widthValue < 80 || widthValue > 640)) {
      setError("Width must be between 80 and 640 pixels.");
      return;
    }
    if (config.precision != null && (!Number.isInteger(config.precision) || config.precision < 0 || config.precision > 20)) {
      setError("Precision must be a whole number from 0 to 20.");
      return;
    }
    if ([config.max, config.scale_min, config.scale_max].some((value) => value != null && !Number.isFinite(value))) {
      setError("Scale bounds and maximum must be numbers.");
      return;
    }
    if ((type === "select" || type === "multi_select") && config.options?.some((option) => !option.name.trim())) {
      setError("Enter a name for each option.");
      return;
    }
    if (type === "relation" && !config.target_db) {
      setError("Choose a related database.");
      return;
    }
    if (type === "rollup" && (!config.relation_prop || (config.agg && config.agg !== "count" && !config.target_prop))) {
      setError("Choose a relation and any property required by the calculation.");
      return;
    }
    if (config.rules?.some(({ lt }) => lt != null && !Number.isFinite(lt))) {
      setError("Color thresholds must be numbers.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const draft = type === "rollup" ? { ...config, agg: config.agg ?? "count" } : config;
      const payload = Object.fromEntries(Object.entries(draft).map(([key, value]) => [key, value ?? null]));
      await run(async () => {
        if (remove && prop) await checked(await deleteUdbProp(prop.id));
        else if (prop) await updateUdbProp(prop.id, { name: name.trim(), config: payload, width: widthValue });
        else await createUdbProp(databaseId, { name: name.trim(), type, config: payload });
      });
      onSaved();
    } catch (failure) {
      setError(errorMessage(failure));
      setBusy(false);
    }
  }

  const options = config.options ?? [];
  return <Modal id="udb-property-editor" title={prop ? `Edit property · ${prop.name}` : "New property"} onClose={() => { if (!busy) onClose(); }}>
    {remove ? <span className="text-xs text-ink-soft">
      Delete {prop?.name} and its cell values?{prop?.type === "relation" ? " This also removes the paired relation." : ""}
    </span> : <>
      <Field label="Name"><input autoFocus id="udb-property-name" className={field} value={name}
        onChange={(event) => setName(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") void save(); }} /></Field>
      {prop ? <span className={caption}>{PROPERTY_TYPES[type]?.[0] ?? type}</span> : <Choices label="Property type" value={type}
        items={Object.entries(PROPERTY_TYPES).filter(([id]) => id !== "title").map(([id, [label]]) => ({ id, label }))}
        onChange={(id) => { setType(id as PropType); setConfig({}); }} />}
      <IconField value={config.icon ?? ""} onChange={(icon) => patch({ icon: icon || null })} />
      {prop && <Field label="Column width (px)"><input className={field} placeholder="Automatic" value={width}
        onChange={(event) => setWidth(event.target.value)} /></Field>}
      {prop?.config.source && <div className="flex flex-row items-center justify-between gap-2 rounded bg-well p-2">
        <span className={caption}>Source · {prop.config.source_name ?? prop.config.source}</span>
        <Toggle label="Keep source attached" value={!!config.source}
          onChange={(value) => patch({ source: value ? prop.config.source : null })} />
      </div>}
      {(type === "select" || type === "multi_select") && <Field label="Options">
        {options.map((option, index) => <div key={option.id} className="flex flex-row items-center gap-1">
          <input className={`flex-1 ${field}`} aria-label="Option name" value={option.name} onChange={(event) =>
            patch({ options: options.map((item) => item.id === option.id ? { ...item, name: event.target.value } : item) })} />
          <span className="h-3 w-3 shrink-0 rounded-full" style={{ backgroundColor: option.color }} />
          <button className={control} aria-label="Change color" onClick={() => {
            const next = OPTION_COLORS[(OPTION_COLORS.indexOf(option.color) + 1) % OPTION_COLORS.length];
            patch({ options: options.map((item) => item.id === option.id ? { ...item, color: next } : item) });
          }}>Color</button>
          {[-1, 1].map((step) => <button key={step} className={control} disabled={!options[index + step]} aria-label={step < 0 ? "Move option up" : "Move option down"} onClick={() => {
            const next = [...options];
            [next[index], next[index + step]] = [next[index + step], next[index]];
            patch({ options: next });
          }}>{step < 0 ? <ArrowUp size={12} /> : <ArrowDown size={12} />}</button>)}
          <button className={control} aria-label="Remove option" onClick={() =>
            patch({ options: options.filter(({ id }) => id !== option.id) })}><Trash2 size={12} /></button>
        </div>)}
        <button className={`${control} self-start`} onClick={() => patch({ options: [...options, {
          id: newId(), name: "", color: OPTION_COLORS[options.length % OPTION_COLORS.length],
        }] })}><Plus size={12} /> Option</button>
      </Field>}
      {type === "date" && <Toggle label="Include end date" value={config.end === true} onChange={(end) => patch({ end })} />}
      {type === "relation" && <>
        {prop ? <span className={caption}>Related database · {databases.find(({ id }) => id === config.target_db)?.name ?? "Unavailable"}</span>
          : <Field label="Related database"><Choices label="Choose a database" value={config.target_db ?? ""}
            items={databases.map(({ id, name }) => ({ id, label: name }))} onChange={(target_db) => patch({ target_db })} /></Field>}
        {!prop && <Field label="Reverse property name"><input className={field} value={config.reverse_name ?? ""}
          onChange={(event) => patch({ reverse_name: event.target.value || undefined })} /></Field>}
      </>}
      {type === "formula" && <Field label="SQL expression">
        <textarea className={`min-h-20 font-mono ${field}`} placeholder='e.g. coalesce([Amount], 0) * 2'
          value={config.expr ?? ""} onChange={(event) => patch({ expr: event.target.value })} />
      </Field>}
      {type === "rollup" && <>
        <Field label="Relation"><Choices label="Choose relation" value={config.relation_prop ?? ""} items={propChoices(relations)}
          onChange={(relation_prop) => patch({ relation_prop, target_prop: undefined, date_prop: undefined })} /></Field>
        <Field label="Calculation"><Choices label="Calculation" value={config.agg ?? "count"}
          items={choices(["count", "sum", "avg", "min", "max", "latest"])} onChange={(agg) => patch({ agg: agg as PropConfig["agg"] })} /></Field>
        {(config.agg ?? "count") !== "count" && <Field label="Property"><Choices label="Choose property" value={config.target_prop ?? ""}
          items={propChoices(targetProps)} onChange={(target_prop) => patch({ target_prop })} /></Field>}
        {config.agg === "latest" && <Field label="Order by"><Choices label="Choose date" value={config.date_prop ?? ""}
          items={propChoices(targetProps.filter(({ type, id }) => type === "date" && id !== selectedProp?.id))}
          onChange={(date_prop) => patch({ date_prop })} /></Field>}
      </>}
      {numeric && <>
        <Field label="Format"><Choices label="Number format" value={config.format ?? "plain"}
          items={choices(["plain", "euro", "dollar", "percent"])} onChange={(format) => patch({ format: format as PropConfig["format"] })} /></Field>
        <Field label="Unit"><input className={field} value={config.unit ?? ""} onChange={(event) => patch({ unit: event.target.value })} /></Field>
        <Field label="Unit property"><Choices label="Unit from property" value={config.unit_prop ?? ""}
          items={[{ id: "", label: "None" }, ...propChoices(properties.filter(({ id, type }) => id !== prop?.id && ["text", "select"].includes(type)))]}
          onChange={(unit_prop) => patch({ unit_prop })} /></Field>
        {numberField("Decimal places", "precision")}
        <Field label="Show as"><Choices label="Number display" value={config.show_as ?? "number"}
          items={choices(["number", "bar", "ring"])} onChange={(show_as) => patch({ show_as: show_as as PropConfig["show_as"] })} /></Field>
        {config.show_as && config.show_as !== "number" && <>
          {numberField("Maximum", "max")}
          <Toggle label="Show value" value={config.show_value !== false} onChange={(show_value) => patch({ show_value })} />
        </>}
        <Field label="Color mode"><Choices label="Color mode" value={config.color_mode ?? "fixed"}
          items={choices(["fixed", "scale", "rules"])} onChange={(color_mode) => patch({ color_mode: color_mode as PropConfig["color_mode"] })} /></Field>
        {(config.color_mode ?? "fixed") === "fixed" && <Field label="Color"><input className={field} placeholder="#c98a63" value={config.color ?? ""}
          onChange={(event) => patch({ color: event.target.value })} /></Field>}
        {config.color_mode === "scale" && <>
          <Field label="Good values"><Choices label="Good values" value={config.good ?? "low"}
            items={choices(["low", "high"])} onChange={(good) => patch({ good: good as PropConfig["good"] })} /></Field>
          {numberField("Scale minimum", "scale_min")}
          {numberField("Scale maximum", "scale_max")}
        </>}
        {config.color_mode === "rules" && <Field label="Color rules">
          {(config.rules ?? []).map((rule, index, rules) => <div key={`${rules.length}-${index}`} className="flex flex-row gap-1">
            <input className={`flex-1 ${field}`} aria-label="Color threshold" placeholder="Otherwise" defaultValue={rule.lt?.toString() ?? ""}
              onChange={(event) => patch({ rules: (config.rules ?? []).map((item, i) => i === index ? {
                ...item, lt: event.target.value.trim() ? Number(event.target.value) : undefined,
              } : item) })} />
            <input className={`flex-1 ${field}`} aria-label="Rule color" placeholder="#c98a63" value={rule.color}
              onChange={(event) => patch({ rules: (config.rules ?? []).map((item, i) => i === index ? { ...item, color: event.target.value } : item) })} />
            <button className={control} aria-label="Remove rule" onClick={() =>
              patch({ rules: (config.rules ?? []).filter((_, i) => i !== index) })}><Trash2 size={12} /></button>
          </div>)}
          <button className={`${control} self-start`} onClick={() => patch({ rules: [...(config.rules ?? []), { color: OPTION_COLORS[0] }] })}>
            <Plus size={12} /> Rule
          </button>
        </Field>}
        <Field label="Apply color to"><Choices label="Color placement" value={config.color_apply ?? "none"}
          items={choices(["none", "text", "pill", "dot", "cell"])} onChange={(color_apply) => patch({ color_apply: color_apply as PropConfig["color_apply"] })} /></Field>
      </>}
    </>}
    {error && <span className="text-xs text-blocked">{error}</span>}
    <div className="flex shrink-0 flex-row items-center justify-end gap-2">
      {prop && prop.type !== "title" && !remove && <button className={`${control} mr-auto text-blocked`} onClick={() => setRemove(true)}><Trash2 size={14} /> Delete</button>}
      <button className={control} disabled={busy} onClick={remove ? () => setRemove(false) : onClose}>Cancel</button>
      <button id="udb-property-save" className={primary} disabled={busy || !name.trim()} onClick={() => void save()}>
        {busy ? "Saving…" : remove ? "Delete property" : "Save property"}
      </button>
    </div>
  </Modal>;
}
