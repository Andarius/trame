// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { useContext, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Link, MessageSquare } from "lucide-react";
import { createPortal, overlayRoot } from "../reconciler/portal";
import { INLINE, type InlineKind } from "./editor-text";
import { EditorViewport } from "./BlockWindow";
import type { HostRef } from "../reconciler";

export const iconButton = "flex h-6 w-6 shrink-0 items-center justify-center rounded text-ink-muted hover:bg-hover hover:text-ink focus-visible:text-copper";
export const textButton = "rounded-md border border-line px-2.5 py-1 text-xs text-ink-soft hover:bg-hover hover:text-ink focus-visible:text-copper";

const keepEditorFocus = (event: MouseEvent) => event.preventDefault();

export function EditorPopup({ left, top, children }: { left: number; top: number; children: ReactNode }) {
  const viewport = useContext(EditorViewport);
  const popup = useRef<HostRef>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const box = popup.current?.getBoundingClientRect();
    if (box && (box.width !== size.width || box.height !== size.height)) setSize({ width: box.width, height: box.height });
  });
  const clip = viewport?.current?.getBoundingClientRect();
  const x = clip?.width ? Math.max(clip.left, Math.min(left, clip.right - size.width)) : left;
  const y = clip?.height ? Math.max(clip.top, Math.min(top, clip.bottom - size.height)) : top;
  return createPortal(
    <div ref={popup} className="absolute z-50 flex flex-col rounded-lg border border-chipline bg-panel p-1 shadow-md"
      style={size.width ? { left: x, top: y } : { left, top, opacity: 0, pointerEvents: "none" }}>
      {children}
    </div>,
    overlayRoot,
  );
}

export function SelectionActions({ format, link, comment }: {
  format: (kind: InlineKind) => void;
  link: () => void;
  comment?: () => void;
}) {
  return <div className="flex flex-row items-center gap-0.5" role="toolbar" aria-label="Format selection">
    {(Object.keys(INLINE) as InlineKind[]).map(kind => (
      <button key={kind} id={`format-${kind}`} type="button" tabIndex={-1} onMouseDownCapture={keepEditorFocus} aria-label={INLINE[kind].name} title={INLINE[kind].name}
        className={`${iconButton} ${kind === "bold" ? "font-bold" : kind === "italic" ? "italic" : kind === "strike" ? "line-through" : "font-mono"}`}
        onClick={() => format(kind)}>{INLINE[kind].label}</button>
    ))}
    <button id="format-link" type="button" tabIndex={-1} onMouseDownCapture={keepEditorFocus} aria-label="Add link" className={iconButton} onClick={link}><Link size={13} /></button>
    {comment && <button id="format-comment" type="button" tabIndex={-1} onMouseDownCapture={keepEditorFocus} aria-label="Comment on selection" className={iconButton}
      onClick={comment}><MessageSquare size={13} /></button>}
  </div>;
}

export function ChoiceList<T extends string>({ items, selected, pick, highlight }: {
  items: readonly { key: T; label: string; hint?: string }[];
  selected: number;
  pick: (key: T) => void;
  highlight: (index: number) => void;
}) {
  const option = useRef<HostRef>(null);
  const list = useRef<HostRef>(null);
  useLayoutEffect(() => {
    const row = option.current?.getBoundingClientRect();
    const clip = list.current?.getBoundingClientRect();
    if (row && clip && (row.top < clip.top || row.bottom > clip.bottom)) option.current?.scrollIntoView();
  }, [selected]);
  return <div ref={list} className="flex max-h-64 w-64 flex-col overflow-y-auto" role="listbox" aria-label="Insert block">
    {items.map(({ key, label, hint }, i) => <button key={key} id={`slash-${key}`} ref={i === selected ? option : undefined}
      type="button" tabIndex={-1} onMouseDownCapture={keepEditorFocus} role="option"
      aria-selected={i === selected} className={`flex shrink-0 flex-row items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs ${i === selected ? "bg-hover text-ink" : "text-ink-soft hover:bg-hover"}`}
      onMouseEnter={() => highlight(i)} onClick={() => pick(key)}>
      <span className="shrink-0 font-medium">{label}</span>
      {hint && <span className="text-[10.5px] text-ink-muted">{hint}</span>}
    </button>)}
  </div>;
}

type BlockAction = { id: string; label: string; run: () => void; danger?: boolean };
export function BlockMenu({ actions, close }: { actions: BlockAction[]; close: () => void }) {
  return <div className="flex w-40 flex-col" role="menu" aria-label="Block actions" onKeyDown={event => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  }}>
    {actions.map(({ id, label, run, danger }, i) => <button key={id} id={id} type="button" role="menuitem" autoFocus={i === 0}
      className={`rounded-md px-2 py-1.5 text-left text-xs hover:bg-hover ${danger ? "text-blocked" : "text-ink-soft"}`}
      onClick={run}>{label}</button>)}
  </div>;
}
