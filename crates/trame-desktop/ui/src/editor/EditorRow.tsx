// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/editor/editor-row.tsx.
import { memo, useState, useSyncExternalStore, type DragEvent, type ReactNode, type RefObject } from "react";
import { GripVertical } from "lucide-react";
import type { AgentPresenceSettings, Block } from "../api";
import { LiveCheck, LiveLine, LiveRail, liveRowCls, LiveTrail } from "../agents/live";
import type { Live } from "../agents/presence";
import { indentLevel, isText } from "../page/page-blocks";
import { blockId } from "../page/page-ids";
import { useIsRinged } from "../page/ring-block";
import type { useBlockDoc } from "../page/useBlockDoc";
import type { HostRef } from "../reconciler";
import { EditorTextBlock, sourceShape, type TextEvents } from "./EditorTextBlock";
import { RowSpan, useSpan } from "./span";

export type RowEvents = {
  press(index: number, extend: boolean): void;
  menu(index: number, x: number, y: number): void;
  dragStart(event: DragEvent, index: number, label: string): void;
  dragEnd(): void;
  dropOn(event: DragEvent, boundary: number): void;
  hover(index: number, boundary: number): void;
  leave(index: number): void;
  toggle(index: number): void;
};

type Props = {
  block: Block; id: string; index: number; blockKey: string; editing: boolean;
  variant?: "done" | "open"; number: number | null; only: boolean; author: string;
  foldKey?: string; foldOpen: boolean; selected: boolean; dragging: boolean;
  target: boolean; dropEdge?: "top" | "bottom"; menuAnchor?: RefObject<HostRef | null>;
  actions: RefObject<RowEvents>; events: RefObject<TextEvents>; onLink?: (href: string) => void;
  typingDoc?: ReturnType<typeof useBlockDoc>["typing"];
  comments: boolean; annotation: ReactNode; other: ReactNode;
  // the live agent working on this todo, and how presence shows
  live?: Live; liveCfg?: AgentPresenceSettings | null;
  /** the widest this row may span past the text column, in px (a database) */
  span?: number;
};

const noSubscription = () => () => {};
const measureRow = () => {};
const grip = <GripVertical size={14} />;

export const EditorRow = memo(function EditorRow({ block: stored, id, index, blockKey, editing, variant, number, only, author,
  foldKey, foldOpen, selected, dragging, target, dropEdge, menuAnchor, actions, events, onLink, comments, annotation, other, typingDoc,
  live, liveCfg, span }: Props) {
  const block = useSyncExternalStore(typingDoc?.subscribe ?? noSubscription, () => {
    const current = typingDoc?.content()?.[index];
    return current && (blockId(current) ?? String(index)) === id ? current : stored;
  });
  const text = isText(block);
  const indent = text ? indentLevel(block.indent) : 0;
  const table = !editing && text && block.text.includes("|") && sourceShape(block.text).table;
  const label = text ? block.text.slice(0, 80) || "Text block" : block.type;
  function boundary(event: DragEvent) {
    const rect = event.currentTarget.getBoundingClientRect();
    return !rect.height || event.clientY < rect.top + rect.height / 2 ? index : index + 1;
  }
  const border = dropEdge === "top" ? "border-t border-copper" : dropEdge === "bottom" ? "border-b border-copper" : "";
  // The handle sits in the 24px gutter left of the text column and shows on hover, as on the web.
  const ringed = useIsRinged(id);
  const lv = block.type === "todo" && !block.done && liveCfg ? live : undefined;
  const [hover, setHover] = useState(false);
  const [tableSpan, setTableSpan] = useState<number | null>(null);
  // a spanning row is centred on the column by its own margin, in place of the gutter's -ml-6
  const spanned = useSpan(span ?? (table ? tableSpan : null));
  return <div id={`block-${id}`} ref={target || table ? measureRow : undefined}
    className={`group relative ${spanned ? "" : "-ml-6"} flex min-w-0 shrink-0 flex-row items-start gap-2 pl-6 ${ringed ? "rounded-md ring-2 ring-copper/70" : ""} ${border} ${dragging ? "opacity-40" : ""} ${selected ? "rounded-md bg-copper/15" : ""} ${lv && liveCfg ? liveRowCls(lv.state, liveCfg) : ""}`}
    onMouseEnter={lv ? () => setHover(true) : undefined} onMouseLeave={lv ? () => setHover(false) : undefined}
    style={indent || spanned ? { ...(indent ? { paddingLeft: 24 + indent * 20 } : {}), ...spanned } : undefined}
    onMouseDown={event => {
      if (event.shiftKey && table && event.clientX >= event.currentTarget.getBoundingClientRect().left + 28) return;
      actions.current.press(index, event.shiftKey);
    }}
    onDragOver={target ? event => { event.preventDefault(); actions.current.hover(index, boundary(event)); } : undefined}
    onDragEnter={target ? event => actions.current.hover(index, boundary(event)) : undefined}
    onDragLeave={target ? () => actions.current.leave(index) : undefined}
    onDrop={target ? event => actions.current.dropOn(event, boundary(event)) : undefined}>
    <button id={`drag-${id}`} ref={menuAnchor} type="button" draggable dragPreview={label}
      title="Block actions and drag handle" aria-label="Block actions" aria-haspopup="menu" aria-expanded={!!menuAnchor}
      className={`absolute left-0.5 top-[2px] z-20 flex h-6 w-[18px] cursor-grab items-center justify-center rounded text-ink-muted hover:text-ink focus-visible:text-copper ${menuAnchor || dragging ? "" : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100"}`}
      onClick={event => { if (!event.shiftKey) actions.current.menu(index, event.clientX || 0, event.clientY ? event.clientY + 16 : 0); }}
      onDragStart={event => actions.current.dragStart(event, index, label)} onDragEnd={() => actions.current.dragEnd()}>{grip}</button>
    {lv && liveCfg && <LiveRail state={lv.state} cfg={liveCfg} />}
    {number !== null && <span className="mt-[3px] min-w-[1.25rem] shrink-0 text-right text-[13px] tabular-nums text-ink-muted">{number}.</span>}
    {block.type === "todo" && <button id={`todo-${id}`} type="button" aria-label={block.done ? "Mark as open" : "Mark as done"}
      aria-pressed={!!block.done} className="mt-[7px] flex h-3.5 w-3.5 shrink-0 items-center justify-center" onClick={() => actions.current.toggle(index)}>
      {block.done ? <span className="text-[12px] leading-none text-active">✓</span>
        : lv && liveCfg ? <LiveCheck state={lv.state} cfg={liveCfg} />
        : <span className="h-3 w-3 rounded-full border-[1.5px] border-copper hover:bg-copper/20" />}
    </button>}
    <div className="contain-content min-w-0 flex-1">
      <RowSpan.Provider value={setTableSpan}>
      {text ? <EditorTextBlock block={block} id={id} index={index} blockKey={blockKey} editing={editing} variant={variant}
        author={author} placeholder={!block.text ? only ? "Write something, or type / for blocks…" : "Type / for blocks…" : undefined}
        events={events} onLink={onLink} comments={comments} foldKey={foldKey} foldOpen={foldOpen} /> : other}
      </RowSpan.Provider>
      {lv && liveCfg && <LiveLine a={lv.a} state={lv.state} cfg={liveCfg} hover={hover} />}
      {annotation}
    </div>
    {lv && liveCfg && <LiveTrail a={lv.a} state={lv.state} cfg={liveCfg} />}
  </div>;
});
