// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { memo, useMemo, type RefObject } from "react";
import { Markdown } from "../md/md";
import { Inline, type LinkHandler } from "../md/md-inline";
import { chooseMarkdownDecision, parseMarkdown, toggleMarkdownTodo, type DecisionSelection } from "../md/md-blocks";
import type { TextBlock } from "../page/page-blocks";
import { stripMarks } from "../page/todo-marks";
import type { EditorEvent, EditorKeyEvent } from "../reconciler/jsx-runtime";
import type { HostRef } from "../reconciler";
import { markdownSpans } from "./editor-spans";
import { applyTableChange } from "./editor-table";
import { SECTION } from "./editor-text";

export function sourceShape(text: string) {
  const blocks = parseMarkdown(text);
  const fence = blocks.find(block => block.kind === "fence");
  const table = blocks.some(block => block.kind === "table");
  const image = /^\s*!\[[^\]]*\]\([^)\s]+\)\s*$/.test(text);
  return { table, source: Boolean(fence) || table || image, closedFence: fence?.closed, rich: Boolean(fence) || table || image || blocks.some(block => block.kind === "list") };
}

export type TextEvents = {
  register: (key: string, ref: HostRef | null) => void;
  edit: (index: number, x: number, y: number) => void;
  focus: (index: number, key: string) => void;
  blur: (index: number, key: string) => void;
  select: (index: number, event: EditorEvent) => void;
  input: (index: number, event: EditorEvent) => void;
  key: (index: number, event: EditorKeyEvent) => void;
  text: (index: number, text: string) => void;
  comment?: (index: number, row: string) => void;
  fold: (key: string) => void;
};

export const EditorTextBlock = memo(function EditorTextBlock({ block, id, index, blockKey, editing, author, variant, placeholder, onLink, events, foldKey, foldOpen, comments }: {
  block: TextBlock;
  id: string;
  index: number;
  blockKey: string;
  editing: boolean;
  author: string;
  variant?: "done" | "open";
  placeholder?: string;
  onLink?: LinkHandler;
  events: RefObject<TextEvents>;
  foldKey?: string;
  foldOpen?: boolean;
  comments: boolean;
}) {
  const { text } = block;
  const shape = useMemo(() => sourceShape(text), [text]);
  const field = editing || !text;
  const spans = useMemo(() => field ? markdownSpans(text) : undefined, [field, text]);
  const level = block.type === "heading" ? 2 : /^(#{1,6})[ \t]/.exec(text)?.[1].length;
  // The web editor's textClsOf, as its reader paragraph draws it: relaxed ink-soft lines, 16px headings.
  const className = level ? `${level === 1 ? "text-xl" : level === 2 ? "text-[16px]" : "text-[15px]"} font-semibold leading-relaxed text-ink-soft`
    : `text-[13px] leading-relaxed ${block.type === "todo" && block.done ? "text-ink-muted line-through" : "text-ink-soft"}`;
  const editText = (value: string) => events.current.text(index, value);
  if (field) return <richtext id={`editor-${id}`} value={text} className={`w-full py-1 ${className} ${shape.source ? "rounded-md bg-panel px-2 font-mono" : ""}`}
    placeholder={placeholder} aria-label={block.type === "todo" ? "To-do" : block.type === "heading" ? "Heading" : "Block text"}
    spellCheck={!shape.source} spans={spans} ref={ref => events.current.register(blockKey, ref)}
    onFocus={() => events.current.focus(index, blockKey)} onBlur={() => events.current.blur(index, blockKey)}
    onSelect={event => events.current.select(index, event)} onChange={event => events.current.input(index, event)}
    onKeyDown={event => events.current.key(index, event)} />;
  if (foldKey) return <div className="my-1 flex w-full flex-col overflow-hidden rounded-lg border border-line-soft">
    <button type="button" id={`fold-${id}`} aria-expanded={foldOpen} title="double-click to rename"
      className="flex w-full flex-row items-center gap-2 bg-panel px-3 py-2 text-left text-[13px] font-medium text-ink hover:text-copper"
      onClick={() => events.current.fold(foldKey)} onDoubleClick={event => events.current.edit(index, event.clientX, event.clientY)}>
      <span className="text-[10px] text-ink-muted">{foldOpen ? "▾" : "▸"}</span>
      <Inline text={stripMarks(text).replace(SECTION, "").trim() || "untitled"} linkLabels />
    </button>
  </div>;
  if (block.type === "heading") return <div className={`w-full cursor-text py-1 ${className}`} onClick={event => { if (!event.shiftKey) events.current.edit(index, event.clientX, event.clientY); }}>
    <Inline text={text} className={className} size={16} onLink={onLink} />
  </div>;
  return <div className={`w-full py-1 ${shape.rich ? "" : "cursor-text"}`} onClick={shape.rich ? undefined : event => { if (!event.shiftKey) events.current.edit(index, event.clientX, event.clientY); }}>
    <Markdown text={text} className={className} done={block.type === "todo" && block.done} listVariant={variant} onLink={onLink}
      onTodo={line => editText(toggleMarkdownTodo(text, line))}
      onDecision={(line: number, answer: DecisionSelection) => editText(chooseMarkdownDecision(text, line, answer, author))}
      onCommentRow={comments ? anchor => events.current.comment?.(index, anchor) : undefined}
      onChangeTable={(line, change) => editText(applyTableChange(text, line, change))} />
  </div>;
});
