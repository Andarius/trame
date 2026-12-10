// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/page/PageHeaderMenu.tsx and ui/TagEditor.tsx (licenses/trame-MIT.txt).
import { useEffect, useRef, useState } from "react";
import { ensureTag, listTags, subscribeApiChange, TAGS_CHANGED, type PageDetail, type Tag } from "../api";
import type { HostRef } from "../reconciler";
import { createPortal, overlayRoot } from "../reconciler/portal";
import { IconButton, label, Modal } from "../modals/modal-ui";

export function timeAgo(iso: string, now = Date.now()): string {
  const seconds = (now - Date.parse(iso)) / 1000;
  if (!Number.isFinite(seconds) || seconds < 90) return "now";
  const minutes = seconds / 60, hours = minutes / 60, days = hours / 24;
  if (minutes < 60) return `${Math.floor(minutes)}m ago`;
  if (hours < 24) return `${Math.floor(hours)}h ago`;
  if (days < 2) return "yesterday";
  if (days < 7) return `${Math.floor(days)}d ago`;
  return `${Math.floor(days / 7)}w ago`;
}

function useTags() {
  const [tags, setTags] = useState<Tag[]>([]);
  useEffect(() => {
    let active = true;
    const load = () => void listTags().then(value => { if (active) setTags(value); }).catch(() => {});
    load();
    const unsubscribe = subscribeApiChange(TAGS_CHANGED, load);
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);
  return tags;
}

function PageTags({ tags, onChange }: { tags: string[]; onChange: (tags: string[]) => void }) {
  const known = useTags();
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState("");
  const byKey = new Map(known.map(tag => [tag.key, tag]));
  async function add() {
    const value = label.trim();
    setAdding(false);
    setLabel("");
    if (!value) return;
    const { key } = await ensureTag(value);
    if (key && !tags.includes(key)) onChange([...tags, key]);
  }
  return <div className="flex flex-row flex-wrap items-center gap-1.5">
    {tags.map(key => {
      const tag = byKey.get(key);
      const color = tag?.color ?? "#8b93a3";
      return <button key={key} type="button" title="Remove tag" onClick={() => onChange(tags.filter(item => item !== key))}
        className="rounded-full px-[9px] py-px text-[11px] font-medium" style={{ backgroundColor: `${color}2e`, color }}>
        {tag?.label ?? key}
      </button>;
    })}
    {adding ? <input id="page-tag-input" autoFocus aria-label="Add tag" placeholder="tag" value={label}
      className="w-24 rounded-full border border-chipline px-2 text-[11px] text-ink placeholder:text-ink-faint"
      onChange={event => setLabel(event.target.value)} onBlur={() => void add()}
      onKeyDown={event => {
        if (event.key === "Enter") { event.preventDefault(); void add(); }
        if (event.key === "Escape") { event.preventDefault(); setLabel(""); setAdding(false); }
      }} /> :
      <button id="page-tag-add" type="button" title="Add a tag" onClick={() => setAdding(true)}
        className="rounded-full border border-dashed border-chipline px-[7px] text-[11px] text-ink-muted hover:border-solid hover:text-ink-soft">+</button>}
  </div>;
}

// `keepOpen`: the action shows its own feedback in the menu (Copy page id's "Copied ✓")
type Action = { id: string; label: string; run: () => void; keepOpen?: boolean };

/** The metadata line under the title: dates, tags and the rarely used page actions. */
export function PageMeta({ page, saving, actions, onTags }: {
  page: PageDetail; saving: boolean; actions: Action[]; onTags: (tags: string[]) => void;
}) {
  const [menu, setMenu] = useState<{ left: number; top: number } | null>(null);
  const button = useRef<HostRef>(null);
  const created = page.id[14] === "7" ? new Date(parseInt(page.id.slice(0, 13).replace("-", ""), 16)) : null;
  return <div className="-mt-2.5 flex shrink-0 flex-row flex-wrap items-center gap-x-2 gap-y-1 px-1 text-[11px] text-ink-muted/70">
    {created && <span>Created {created.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}</span>}
    {created && <span>·</span>}
    <span>{saving ? "Saving…" : `Updated ${timeAgo(page.updated_at)}`}</span>
    <span className="mx-1 h-3 w-px bg-line" />
    <PageTags tags={page.tags} onChange={onTags} />
    <span className="flex-1" />
    <button id="page-more" ref={button} type="button" title="More page actions" aria-label="More page actions" aria-haspopup="menu"
      aria-expanded={!!menu} className="rounded-md px-1.5 py-0.5 text-[15px] leading-none text-ink-muted hover:bg-panel hover:text-ink-soft"
      onClick={() => {
        const rect = button.current?.getBoundingClientRect();
        setMenu(menu || !rect ? null : { left: rect.right - 230, top: rect.bottom + 4 });
      }}>⋯</button>
    {menu && createPortal(<>
      <div className="absolute inset-0" onClick={() => setMenu(null)} />
      <div role="menu" aria-label="Page actions" className="absolute z-50 flex w-[230px] flex-col rounded-lg border border-line bg-panel-modal p-1 shadow-lg"
        style={menu} onKeyDown={event => { if (event.key === "Escape") setMenu(null); }}>
        {actions.map(({ id, label, run, keepOpen }) => <button key={id} id={id} type="button" role="menuitem"
          className="rounded px-2 py-1.5 text-left text-[12.5px] text-ink-soft hover:bg-hover hover:text-ink"
          onClick={() => { if (!keepOpen) setMenu(null); run(); }}>{label}</button>)}
      </div>
    </>, overlayRoot)}
  </div>;
}

/** The page as Markdown, to read or copy (the ⋯ menu's Show as Markdown). */
export function MarkdownPanel({ markdown, onClose }: { markdown: string; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return <Modal id="page-markdown" width={760} onClose={onClose}>
    <div className="flex flex-row items-center gap-2">
      <span className={label}>MARKDOWN</span>
      <span className="flex-1" />
      <button id="page-markdown-copy" type="button"
        className={`rounded-md border border-line-soft px-2 py-0.5 text-[11px] ${copied ? "border-copper/50 text-copper" : "text-ink-muted hover:bg-panel hover:text-ink-soft"}`}
        onClick={() => void navigator.clipboard.writeText(markdown).then(() => setCopied(true), () => {})}>
        {copied ? "copied ✓" : "copy"}
      </button>
      <IconButton id="page-markdown-close" title="close" className="text-[13px]" onClick={onClose}>✕</IconButton>
    </div>
    <span className="whitespace-pre-wrap rounded-md border border-line-soft bg-panel px-3 py-2 font-mono text-[12px] leading-relaxed text-ink">
      {markdown}
    </span>
  </Modal>;
}
