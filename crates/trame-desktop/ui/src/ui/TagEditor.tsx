// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/ui/TagEditor.tsx and TagChips in ui.tsx (licenses/trame-MIT.txt).
import { useEffect, useState } from "react";
import { ensureTag, listTags, subscribeApiChange, TAGS_CHANGED, type Tag, updateTag } from "../api";
import { MenuRow } from "./ui";
import { Popover } from "../plugins/web-api-overlays";
import { splitTagLabel, TAG_COLORS, tagKey, tagTint } from "./tags";

function useTags(extra?: unknown) {
  const [known, setKnown] = useState<Tag[]>([]);
  useEffect(() => {
    const load = () => void listTags().then((tags) => Array.isArray(tags) && setKnown(tags)).catch(() => {});
    load();
    return subscribeApiChange(TAGS_CHANGED, load);
  }, [extra]);
  return [known, setKnown] as const;
}

export function TagChips({ keys }: { keys?: string[] }) {
  const [known] = useTags();
  if (!keys?.length) return null;
  const byKey = new Map(known.map((t) => [t.key, t]));
  return (
    <div className="flex flex-row flex-wrap items-center gap-1">
      {keys.map((key) => {
        const t = byKey.get(key);
        const { ns, value } = splitTagLabel(t?.label ?? key);
        const nsRow = ns ? byKey.get(tagKey(ns)) : undefined;
        return (
          <span key={key} className="flex flex-row gap-1 rounded-full px-1.5 py-px text-[9.5px] font-medium leading-[14px]"
            style={tagTint(t?.color ?? nsRow?.color ?? TAG_COLORS[0])}>
            {ns && <span className="opacity-60">{ns}</span>}
            <span>{value}</span>
          </span>
        );
      })}
    </div>
  );
}

export function TagEditor({ tags, onChange }: { tags: string[]; onChange: (next: string[]) => void }) {
  const [open, setOpen] = useState(false);
  const [known, setKnown] = useTags(open);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState<{ key: string; ns: boolean } | null>(null);

  const byKey = new Map(known.map((t) => [t.key, t]));
  const trimmed = query.trim();
  // a row that only colours a namespace is not a tag to put on a card
  const namespaces = new Set(known.map((t) => splitTagLabel(t.label).ns).filter((n): n is string => !!n).map(tagKey));
  const matches = known.filter((t) => !tags.includes(t.key) && !namespaces.has(t.key) && t.label.toLowerCase().includes(trimmed.toLowerCase()));
  const canCreate = trimmed.length > 1 && !known.some((t) => t.label.toLowerCase() === trimmed.toLowerCase());
  const options = [...matches.map((t) => t.label), ...(canCreate ? [trimmed] : [])];
  const at = Math.min(cursor, options.length - 1);

  const add = async (label: string) => {
    setBusy(true);
    try {
      const { key } = await ensureTag(label);
      if (!tags.includes(key)) onChange([...tags, key]);
      setQuery("");
      setOpen(false);
    } finally {
      setBusy(false);
    }
  };
  const recolor = async (row: Tag | undefined, label: string, color: string) => {
    if (row) await updateTag(row.id, { color });
    else await ensureTag(label, color);
    setPicking(null);
    setKnown(await listTags());
  };

  return (
    <div className="flex flex-row flex-wrap items-center gap-1.5">
      {tags.map((key) => {
        const t = byKey.get(key);
        const { ns, value } = splitTagLabel(t?.label ?? key);
        const nsRow = ns ? byKey.get(tagKey(ns)) : undefined;
        const picked = picking?.key === key;
        return (
          <div key={key} className="relative flex flex-col">
            <span className="flex flex-row items-stretch rounded-full text-[11px] leading-[1.45]" style={tagTint(t?.color ?? TAG_COLORS[0])}>
              {ns && (
                <button type="button" title={`Colour every ${ns}: tag`} className="py-px pl-[9px] opacity-60 hover:opacity-100"
                  style={nsRow ? { color: nsRow.color } : undefined}
                  onClick={() => setPicking(picked && picking.ns ? null : { key, ns: true })}>
                  {ns}
                </button>
              )}
              <button type="button" id={`tag-chip-${key}`} title={t ? "Colour or remove this tag" : `Unknown tag: ${key}`}
                className={`py-px pr-[9px] font-medium ${ns ? "pl-[5px]" : "pl-[9px]"}`}
                onClick={() => setPicking(picked && !picking.ns ? null : { key, ns: false })}>
                {value}
              </button>
            </span>
            {picked && (
              <Popover aroundParent onClose={() => setPicking(null)} style={{ minWidth: 0 }}>
                <div className="flex flex-row gap-1">
                  {TAG_COLORS.map((c) => {
                    const row = picking.ns ? nsRow : t;
                    return (
                      <button type="button" key={c} title={c}
                        className={`h-[19px] w-[19px] rounded-md ${row?.color === c ? "ring-2 ring-ink" : ""}`}
                        style={{ backgroundColor: c }}
                        onClick={() => void recolor(row, picking.ns ? ns! : (t?.label ?? key), c)} />
                    );
                  })}
                </div>
                {!picking.ns && (
                  <MenuRow id="tag-remove" dense className="mt-1 gap-1.5 text-[11.5px] text-ink-muted hover:text-blocked"
                    onClick={() => { setPicking(null); onChange(tags.filter((k) => k !== key)); }}>
                    ✕ Remove tag
                  </MenuRow>
                )}
              </Popover>
            )}
          </div>
        );
      })}
      <div className="relative flex flex-col">
        <button type="button" id="tag-add" title="add a tag"
          className="rounded-full border border-dashed border-chipline px-[7px] text-[11px] leading-[1.45] text-ink-muted hover:border-solid hover:text-ink-soft"
          onClick={() => setOpen((o) => !o)}>
          +
        </button>
        {open && (
          <Popover aroundParent onClose={() => setOpen(false)} className="w-56">
            <input autoFocus value={query} placeholder="Find or create a tag…"
              className="mb-1 w-full rounded-md border border-line bg-panel px-2 py-1 text-[11.5px] text-ink focus:border-chipline"
              onChange={(e) => { setQuery(e.target.value); setCursor(0); }}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  if (options.length) setCursor((at + (e.key === "ArrowDown" ? 1 : -1) + options.length) % options.length);
                } else if (e.key === "Enter" && at >= 0 && !busy) {
                  e.preventDefault();
                  void add(options[at]);
                }
              }} />
            <div className="flex max-h-48 flex-col overflow-y-auto">
              {matches.map((t, i) => (
                <MenuRow dense key={t.id} disabled={busy} active={i === at} onMouseEnter={() => setCursor(i)}
                  onClick={() => void add(t.label)} className={`gap-1.5 text-[11.5px] disabled:opacity-50 ${i === at ? "bg-panel" : ""}`}>
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: t.color }} />
                  <span className="truncate">{t.label}</span>
                </MenuRow>
              ))}
              {canCreate && (
                <MenuRow dense disabled={busy} active={at === matches.length} onMouseEnter={() => setCursor(matches.length)}
                  onClick={() => void add(trimmed)} className={`gap-1.5 text-[11.5px] text-ink-muted disabled:opacity-50 ${at === matches.length ? "bg-panel" : ""}`}>
                  ＋ Create “{trimmed}”
                </MenuRow>
              )}
              {!canCreate && matches.length === 0 && <div className="px-1.5 py-1 text-[11.5px] text-ink-muted">No tags</div>}
            </div>
          </Popover>
        )}
      </div>
    </div>
  );
}
