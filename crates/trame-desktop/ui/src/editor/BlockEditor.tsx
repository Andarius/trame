// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/editor/BlockEditor.tsx, editor-row.tsx and editor-sections.tsx.
import { Fragment, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import { Redo2, Undo2 } from "lucide-react";
import type { Block } from "../api";
import { LiveTodos, worksOn } from "../agents/live";
import { isText, listVariants, sectionMeta, todoNumbers, toggleTodo } from "../page/page-blocks";
import { blockId, sameContent } from "../page/page-ids";
import { blocksToMarkdown } from "../page/page-serialize";
import type { ChangeBlock, useBlockDoc } from "../page/useBlockDoc";
import type { HostRef } from "../reconciler";
import type { EditorEvent, EditorKeyEvent } from "../reconciler/jsx-runtime";
import { BlockMenu, ChoiceList, EditorPopup, iconButton, SelectionActions } from "./EditorControls";
import { EditorSource } from "./EditorSource";
import { BlockWindow } from "./BlockWindow";
import { EditorRow, type RowEvents } from "./EditorRow";
import { PANE_SPAN } from "./span";
import { sourceShape, type TextEvents } from "./EditorTextBlock";
import { editorShortcut, historyShortcut } from "./editor-shortcuts";
import {
  autoBlockText, changeIndent, duplicateBlock, groupEnd, insertParagraph, linkify, mergeBlocks, moveBlock, PILLS, point, replaceBlock,
  SLASH, slashBlock, splitBlock, textEdit, toggleInline, type Cursor, type Edit, type InlineKind, type Range, type SlashKind,
} from "./editor-text";

export type BlockEditorProps = {
  blocks: Block[];
  typingDoc?: ReturnType<typeof useBlockDoc>["typing"];
  onChange: (blocks: Block[]) => void;
  changeBlock: ChangeBlock;
  onLink?: (href: string) => void;
  author?: string;
  onComment?: (block: Block, anchor?: string) => void;
  renderComments?: (block: Block) => ReactNode;
  annotated?: ReadonlySet<string>;
  onSlashInsert?: (kind: "subpage" | "database", index: number) => void;
  onOpenSubpage?: (id: string) => void;
  subpageTitle?: (id: string) => string | undefined;
  renderDatabase?: (id: string) => ReactNode;
};

type Snapshot = { blocks: Block[]; cursor?: Cursor };
type Typing = { index: number; end: number; length: number; time: number; direction: number };
type Position = Range & { index: number; x: number; y: number; top: number };
type Menu = { index: number; kind: "slash" | "pill"; query: string; start: number; end: number; selected: number; x: number; y: number };
type Drag = { index: number; tabGroup?: number };
type Drop = { index: number; boundary: number };
type Focus = Cursor & { line?: { x: number; edge: "first" | "last" }; mouse?: { x: number; y: number } };
type BlockRange = { anchor: number; head: number };
type RowMenu = { index: number; x: number; y: number; types?: boolean };
const blockBounds = ({ anchor, head }: BlockRange) => [Math.min(anchor, head), Math.max(anchor, head) + 1] as const;
const EMPTY: Block[] = [{ type: "text", text: "" }];
const rowKey = (b: Block, i: number) => blockId(b) ?? (b.type === "subpage" ? `subpage-${b.page_id}` : `legacy-${i}`);
const rowId = (b: Block, i: number) => blockId(b) ?? String(i);
const FIRST_SCREENS = 24;
const estimateHeight = (b: Block) => isText(b) ? (b.type === "heading" ? 40 : 6 + 22 * Math.max(1, Math.ceil(b.text.length / 90))) + 4 : 28;
const rangeOf = (event: EditorEvent): Range => ({ start: event.selectionStart, end: event.selectionEnd });

export function BlockEditor({ blocks, typingDoc, onChange, changeBlock, onLink, author = "me", onComment, renderComments, annotated,
  onSlashInsert, onOpenSubpage, subpageTitle, renderDatabase }: BlockEditorProps) {
  const liveTodos = useContext(LiveTodos);
  function currentBlocks() {
    const latest = typingDoc?.content() ?? blocks;
    return latest.length ? latest : EMPTY;
  }
  const display = currentBlocks();
  const textEvents = useRef<TextEvents>({
    register: (key, editor) => { if (editor) refs.current.set(key, editor); else refs.current.delete(key); },
    edit: (index, x, y) => openText(index, undefined, { mouse: { x, y } }),
    focus: focusText, blur: loseFocus, select: syncSelection, input, key: keyDown, text: editText,
    fold: key => setFolds(value => ({ ...value, [key]: !value[key] })),
  });
  Object.assign(textEvents.current, {
    edit: (index: number, x: number, y: number) => openText(index, undefined, { mouse: { x, y } }),
    focus: focusText, blur: loseFocus, select: syncSelection, input, key: keyDown, text: editText,
    comment: onComment && ((index: number, anchor: string) => onComment(currentBlocks()[index], anchor)),
  });
  const [active, setActive] = useState<string | null>(null);
  const [focus, setFocus] = useState<Focus>();
  const [tabs, setTabs] = useState<Record<string, string>>({});
  const [folds, setFolds] = useState<Record<string, boolean>>({});
  const [selection, setSelection] = useState<Position | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [drop, setDrop] = useState<Drop | null>(null);
  const [rowMenu, setRowMenu] = useState<RowMenu | null>(null);
  const [blockRange, setBlockRange] = useState<BlockRange | null>(null);
  const container = useRef<HostRef>(null);
  const menuAnchor = useRef<HostRef>(null);
  const dragType = `trame/block-${useId()}`;
  const refs = useRef(new Map<string, HostRef>());
  const before = useRef(blocks);
  const cursor = useRef<Cursor | undefined>(undefined);
  const undo = useRef<Snapshot[]>([]);
  const redo = useRef<Snapshot[]>([]);
  const typing = useRef<Typing | undefined>(undefined);
  const focusIntent = useRef<{ key: string; expires: number } | undefined>(undefined);
  const trackedTodo = useRef<{ key: string; text: string } | undefined>(undefined);
  const sections = useMemo(() => sectionMeta(display), [display]);
  const numbers = useMemo(() => todoNumbers(display), [display]);
  const variants = useMemo(() => listVariants(display), [display]);

  useEffect(() => {
    if (blocks === before.current || (typingDoc && blocks !== typingDoc.content())) return;
    if (!sameContent(blocks, before.current)) {
      undo.current = [];
      redo.current = [];
      typing.current = undefined;
      setSelection(null);
      setMenu(null);
      setBlockRange(null);
      setRowMenu(null);
    }
    before.current = blocks;
  }, [blocks, typingDoc]);

  useLayoutEffect(() => {
    if (!focus) return;
    const target = (before.current.length ? before.current : EMPTY)[focus.index];
    if (!target) return;
    const editor = refs.current.get(rowKey(target, focus.index));
    if (!editor) return;
    editor.focus();
    if (focus.mouse) editor.setCaretAtPoint(focus.mouse.x, focus.mouse.y);
    else if (focus.line) editor.setCaretOnLine(focus.line.x, focus.line.edge);
    else editor.setSelectionRange(focus.start, focus.end);
    editor.scrollIntoView();
  }, [focus]);

  useLayoutEffect(() => {
    if (!rowMenu || rowMenu.x || rowMenu.y) return;
    const rect = menuAnchor.current?.getBoundingClientRect();
    if (rect?.height) setRowMenu({ ...rowMenu, x: rect.left, y: rect.bottom + 2 });
  }, [rowMenu]);

  function closeOverlays() {
    setMenu(null);
    setSelection(null);
  }

  function activeTab(group: number) {
    const heads = sections.heads.get(group) ?? [];
    const chosen = tabs[rowKey(display[group], group)];
    const tab = heads.findIndex(head => rowKey(display[head.i], head.i) === chosen);
    return Math.max(0, tab);
  }

  function visible(index: number) {
    const section = sections.of.get(index);
    if (!section) return true;
    const key = rowKey(display[section.group], section.group);
    return section.kind === "fold" ? index === section.group || !!folds[key] : section.tab === activeTab(section.group);
  }

  function requestFocus(next: Block[], at: Focus) {
    const shown = next.length ? next : EMPTY;
    const block = shown[at.index];
    if (!block || !isText(block)) return;
    const key = rowKey(block, at.index);
    const meta = sectionMeta(shown);
    const section = meta.of.get(at.index);
    if (section) {
      const sectionKey = rowKey(shown[section.group], section.group);
      if (section.kind === "fold" && section.group !== at.index) {
        setFolds(value => ({ ...value, [sectionKey]: true }));
      } else if (section.kind === "tab") {
        const head = meta.heads.get(section.group)?.[section.tab];
        if (head) setTabs(value => ({ ...value, [sectionKey]: rowKey(shown[head.i], head.i) }));
      }
    }
    cursor.current = at;
    focusIntent.current = { key, expires: Date.now() + 450 };
    setActive(key);
    setFocus({ ...at });
  }

  function publish(next: Block[], local = false) {
    before.current = next;
    if (local && typingDoc) typingDoc.change(next);
    else onChange(next);
  }

  function record(edit: Edit, mode: "record" | "group" | "amend" = "record", local = false) {
    if (edit.blocks === before.current) return;
    if (mode !== "group") typing.current = undefined;
    if (mode === "record") {
      undo.current.push({ blocks: before.current, cursor: cursor.current });
      if (undo.current.length > 60) undo.current.shift();
    }
    if (mode !== "amend") redo.current = [];
    const next = edit.blocks.length ? edit.blocks : insertParagraph(edit.blocks, 0).blocks;
    publish(next, local);
    if (edit.cursor) requestFocus(next, edit.cursor);
  }

  function history(kind: "undo" | "redo") {
    setBlockRange(null);
    setRowMenu(null);
    const source = kind === "undo" ? undo : redo;
    const target = kind === "undo" ? redo : undo;
    const entry = source.current.pop();
    if (!entry) return;
    closeOverlays();
    typing.current = undefined;
    target.current.push({ blocks: before.current, cursor: cursor.current });
    const next = entry.blocks.length ? entry.blocks : insertParagraph(entry.blocks, 0).blocks;
    publish(next);
    if (entry.cursor) requestFocus(next, entry.cursor);
    else setActive(null);
  }

  function openText(index: number, offset?: number, position?: Pick<Focus, "line" | "mouse">) {
    const block = currentBlocks()[index];
    if (!isText(block)) return;
    const end = offset ?? block.text.length;
    closeOverlays();
    typing.current = undefined;
    if (active !== rowKey(block, index)) finishTodo();
    setBlockRange(null);
    requestFocus(before.current, { ...point(index, end), ...position });
  }

  function position(index: number, event: EditorEvent) {
    const { start, end } = rangeOf(event);
    cursor.current = { index, start, end };
    setSelection(start === end || event.isComposing ? null : { start, end, index, x: event.x, y: event.y, top: event.top });
  }

  function syncSelection(index: number, event: EditorEvent) {
    const block = (before.current.length ? before.current : EMPTY)[index];
    if (!block || !isText(block) || block.text !== event.value) return;
    const old = cursor.current;
    if (!old || old.index !== index || old.start !== event.selectionStart || old.end !== event.selectionEnd) typing.current = undefined;
    position(index, event);
    setMenu(current => current?.index === index && (event.selectionStart !== current.end || event.selectionEnd !== current.end) ? null : current);
  }

  function input(index: number, event: EditorEvent) {
    const current = before.current.length ? before.current : EMPTY;
    const block = current[index];
    if (!block || !isText(block)) return;
    const { value, selectionStart: start, selectionEnd: end } = event;
    const next = event.isComposing ? { ...block, text: value } : autoBlockText(block, value, { start, end });
    if (next.text === block.text && next.type === block.type) return;
    if (next.type === "todo" && block.type !== "todo") trackedTodo.current = { key: rowKey(next, index), text: "" };
    const now = Date.now();
    const previous = typing.current;
    const direction = Math.sign(value.length - block.text.length);
    const continued = previous?.index === index && now - previous.time < 900 && previous.length === block.text.length &&
      previous.direction === direction && cursor.current?.start === previous.end && cursor.current.end === previous.end && next.type === block.type;
    // Other rows depend on headings, todo structure and annotated text.
    const local = continued && active === rowKey(block, index) && block.type === "text" && !annotated?.has(block.id ?? "");
    record({ blocks: replaceBlock(current, index, next), cursor: next.text === value ? undefined : point(index, next.text.length) },
      continued ? "group" : "record", local);
    typing.current = { index, end, length: next.text.length, time: now, direction };
    if (next.text !== value || event.isComposing) {
      closeOverlays();
      return;
    }
    position(index, event);
    const slash = start === end && end === value.length ? /^\/([\w -]*)$/.exec(value) : null;
    const pill = start === end && value.slice(Math.max(0, end - 25), end).includes("{{") && !sourceShape(value).source ? /\{\{([a-z]*)$/i.exec(value.slice(0, end)) : null;
    setMenu(slash || pill ? { index, kind: slash ? "slash" : "pill", query: (slash ?? pill)![1].toLowerCase(),
      start: slash ? 0 : end - pill![0].length, end, selected: 0, x: event.x, y: event.y } : null);
  }

  function editText(index: number, value: string, at?: Range) {
    const current = before.current.length ? before.current : EMPTY;
    const block = current[index];
    if (!block || !isText(block) || block.text === value) return;
    record({ blocks: replaceBlock(current, index, { ...block, text: value }), cursor: at && { index, ...at } });
  }

  function format(index: number, range: Range, kind?: InlineKind) {
    const block = currentBlocks()[index];
    if (!isText(block)) return;
    const changed = kind ? toggleInline(block.text, range, kind) : linkify(block.text, range);
    closeOverlays();
    editText(index, changed.text, changed);
  }

  const choices = menu?.kind === "slash" ? SLASH.filter(({ key, label }) => (key.includes(menu.query) || label.toLowerCase().includes(menu.query)) &&
    (key !== "subpage" && key !== "database" || !!onSlashInsert)) : [];
  const pills = menu?.kind === "pill" ? PILLS.filter(key => key.startsWith(menu.query)).map(key => ({ key, label: key })) : [];
  const items = menu?.kind === "slash" ? choices : pills;

  function choose(key: SlashKind | typeof PILLS[number]) {
    if (!menu) return;
    const index = menu.index;
    const block = currentBlocks()[index];
    if (!isText(block)) return;
    closeOverlays();
    if (menu.kind === "pill") {
      const prefix = block.text.slice(0, menu.start) + `{{${key}:`;
      const caret = prefix.length;
      editText(index, prefix + "}}" + block.text.slice(menu.end), { start: caret, end: caret });
      return;
    }
    if (key === "subpage" || key === "database") {
      onSlashInsert?.(key, index);
      return;
    }
    if (PILLS.some(pill => pill === key)) return;
    const next = slashBlock(block, key as Exclude<SlashKind, "subpage" | "database">);
    const updated = replaceBlock(currentBlocks(), index, next);
    const at = key === "code" ? 4 : key === "decision" ? 12 : isText(next) ? next.text.length : 0;
    record({ blocks: updated, cursor: isText(next) && key !== "table" ? point(index, at) : undefined });
    if (!isText(next)) setActive(rowKey(next, index));
    else if (key === "table") setActive(null);
  }

  function keyDown(index: number, event: EditorKeyEvent) {
    const display = currentBlocks();
    const block = display[index];
    if (!isText(block) || event.isComposing) return;
    if (rangeKeys(event)) return;
    if (!(event.ctrlKey || event.metaKey || event.altKey) && !["Enter", "Tab", "Escape", "ArrowUp", "ArrowDown", "Backspace", "Delete"].includes(event.key)) return;
    const range = rangeOf(event);
    const { source, closedFence } = sourceShape(block.text);
    const collapsed = range.start === range.end;
    if (event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
      const direction = event.key === "ArrowUp" && event.firstLine ? -1 : event.key === "ArrowDown" && event.lastLine ? 1 : 0;
      const other = direction && neighbor(index, direction);
      if (direction && other !== undefined) {
        event.preventDefault();
        event.stopPropagation();
        selectBlocks(index, other);
        return;
      }
    }
    const action = editorShortcut(event, { menu: menu?.index === index && items.length > 0,
      firstLine: event.firstLine, lastLine: event.lastLine, collapsed, atStart: collapsed && !range.start,
      atEnd: collapsed && range.end === event.value.length, source, closedFence, canIndent: block.type !== "heading" });
    if (!action) return;
    const stop = () => { event.preventDefault(); event.stopPropagation(); };
    cursor.current = { index, ...range };
    switch (action.kind) {
      case "undo": case "redo": stop(); history(action.kind); return;
      case "format": stop(); format(index, range, action.format); return;
      case "link": stop(); format(index, range); return;
      case "menuMove": stop(); setMenu(current => current && { ...current, selected: (current.selected + action.direction + items.length) % items.length }); return;
      case "pick": stop(); if (menu) choose(items[menu.selected]?.key ?? items[0].key); return;
      case "closeMenu": stop(); setMenu(null); return;
      case "exit": stop(); closeOverlays(); closeActive(); event.currentTarget.blur(); return;
      case "indent": stop(); record({ blocks: changeIndent(display, index, action.direction) }); return;
      case "split": {
        stop();
        closeOverlays();
        finishTodo();
        const current = before.current.length ? before.current : EMPTY;
        record(splitBlock(current, index, range));
        return;
      }
      case "codeIndent": {
        stop();
        const prefix = block.text.slice(0, range.start) + "  ";
        editText(index, prefix + block.text.slice(range.end), { start: prefix.length, end: prefix.length });
        return;
      }
      case "mergeBefore": case "mergeAfter": {
        const other = action.kind === "mergeBefore" ? index - 1 : index + 1;
        const target = display[other];
        if (!target || !visible(other) || !isText(target) || sourceShape(target.text).source) return;
        stop();
        closeOverlays();
        record(mergeBlocks(display, Math.min(index, other)));
        return;
      }
      case "navigate": {
        const other = neighbor(index, action.direction, true);
        if (other === undefined) return;
        const target = display[other];
        if (!isText(target)) return;
        stop();
        openText(other, action.direction < 0 ? target.text.length : 0, { line: { x: event.x, edge: action.direction < 0 ? "last" : "first" } });
        return;
      }
      case "move": {
        const at = action.direction < 0 ? index - 1 : groupEnd(display, index);
        const boundary = action.direction < 0 ? at : groupEnd(display, at);
        const moved = moveBlock(display, index, boundary);
        if (!moved.cursor) return;
        stop();
        closeOverlays();
        record({ ...moved, cursor: { ...moved.cursor, ...range } });
      }
    }
  }

  function focusText(index: number, key: string) {
    const block = currentBlocks()[index];
    if (focusIntent.current?.key === key) focusIntent.current = undefined;
    setActive(key);
    if (block.type === "todo" && trackedTodo.current?.key !== key) trackedTodo.current = { key, text: block.text };
  }

  function finishTodo(key?: string) {
    const edit = trackedTodo.current;
    if (!edit || (key && edit.key !== key)) return;
    trackedTodo.current = undefined;
    const current = before.current;
    const at = current.findIndex((block, i) => rowKey(block, i) === edit.key);
    const block = current[at];
    if (!block || block.type !== "todo" || edit.text === block.text) return;
    const next = textEdit({ ...block, text: edit.text }, block.text);
    if (next.text !== block.text) record({ blocks: replaceBlock(current, at, next) }, "amend");
  }

  function closeActive() {
    finishTodo();
    focusIntent.current = undefined;
    setActive(null);
  }

  function loseFocus(index: number, key: string) {
    const intent = focusIntent.current;
    if (intent?.key === key && Date.now() < intent.expires) return;
    finishTodo(key);
    typing.current = undefined;
    setActive(current => current === key ? null : current);
    setSelection(current => current?.index === index ? null : current);
    setMenu(current => current?.index === index ? null : current);
  }

  function neighbor(index: number, direction: -1 | 1, textOnly = false) {
    for (let at = index + direction; at >= 0 && at < display.length; at += direction) {
      if (visible(at) && (!textOnly || isText(display[at]))) return at;
    }
  }

  function selectBlocks(anchor: number, head: number) {
    closeOverlays();
    closeActive();
    setRowMenu(null);
    setBlockRange({ anchor, head });
    container.current?.focus();
  }

  function replaceRange(range: BlockRange, value: string) {
    const [start, end] = blockBounds(range);
    const content = before.current;
    if (content.length < end) return;
    const remaining = [...content.slice(0, start), ...content.slice(end)];
    setBlockRange(null);
    if (value) {
      const inserted = insertParagraph(remaining, start);
      const block = inserted.blocks[start];
      if (!isText(block)) return;
      record({ blocks: replaceBlock(inserted.blocks, start, { ...block, text: value }), cursor: point(start, value.length) });
      return;
    }
    const at = Math.min(start, remaining.length - 1);
    record({ blocks: remaining, cursor: at >= 0 ? point(at, 0) : point(0, 0) });
  }

  function rangeKeys(event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "preventDefault" | "stopPropagation">) {
    if (!blockRange) return false;
    const stop = () => { event.preventDefault(); event.stopPropagation(); };
    const key = event.key;
    if (key === "Escape") {
      stop();
      setBlockRange(null);
      return true;
    }
    if (!event.altKey && (event.ctrlKey || event.metaKey)) {
      const command = key.toLowerCase();
      if (command === "c" || command === "x") {
        stop();
        const [start, end] = blockBounds(blockRange);
        void navigator.clipboard.writeText(blocksToMarkdown("", currentBlocks().slice(start, end))).catch(() => {});
        if (command === "x") replaceRange(blockRange, "");
        return true;
      }
      if (command === "v") {
        stop();
        const current = before.current;
        void navigator.clipboard.readText().then(value => { if (value && before.current === current) replaceRange(blockRange, value); }).catch(() => {});
        return true;
      }
      return false;
    }
    if (event.altKey) return false;
    if (key === "ArrowUp" || key === "ArrowDown") {
      stop();
      const next = neighbor(blockRange.head, key === "ArrowUp" ? -1 : 1);
      if (event.shiftKey && next !== undefined) setBlockRange({ ...blockRange, head: next });
      else if (!event.shiftKey) openText(blockRange.head);
      return true;
    }
    if (key === "Delete" || key === "Backspace" || key === "Enter" || Array.from(key).length === 1) {
      stop();
      const value = key === "Enter" ? "\n" : key === "Delete" || key === "Backspace" ? "" : key;
      replaceRange(blockRange, value);
      return true;
    }
    return false;
  }

  function dragStart(event: DragEvent, from: Drag, label: string) {
    event.dataTransfer.setData(dragType, label);
    setDrag(from);
    setRowMenu(null);
    setBlockRange(null);
    closeOverlays();
  }

  function dragEnd() {
    setDrag(null);
    setDrop(null);
  }

  function dropOn(event: DragEvent, boundary: number, group?: number) {
    if (!drag || drag.tabGroup !== group || !event.dataTransfer.types.includes(dragType)) return;
    const result = moveBlock(currentBlocks(), drag.index, boundary);
    record({ blocks: result.blocks });
    closeActive();
    container.current?.focus();
    dragEnd();
  }

  const withPopup = items.length && menu ? menu : selection;
  const popupBlock = withPopup && display[withPopup.index];
  const popupBounds = popupBlock && withPopup && refs.current.get(rowKey(popupBlock, withPopup.index))?.getBoundingClientRect();
  const menuOpen = Boolean(menu && items.length);
  const popupLeft = withPopup && popupBounds ? Math.max(popupBounds.left, Math.min(withPopup.x || popupBounds.left, popupBounds.right - (menuOpen ? 195 : 180))) : 0;
  const popupTop = withPopup && popupBounds ? menuOpen ? (menu?.y || popupBounds.bottom) + 3
    : Math.max(0, (selection?.top || popupBounds.top) - 36) : 0;

  const actions: RowEvents = {
    press(index, extend) {
      if (extend) selectBlocks(blockRange?.anchor ?? cursor.current?.index ?? index, index);
      else if (blockRange) setBlockRange(null);
      if (rowMenu && rowMenu.index !== index) setRowMenu(null);
    },
    menu(index, x, y) {
      closeOverlays();
      setRowMenu(current => current?.index === index ? null : { index, x, y });
    },
    dragStart: (event, index, label) => dragStart(event, { index }, label),
    dragEnd, dropOn,
    hover(index, boundary) {
      setDrop(current => current?.index === index && current.boundary === boundary ? current : { index, boundary });
    },
    leave: index => setDrop(current => current?.index === index ? null : current),
    toggle: index => record({ blocks: toggleTodo(currentBlocks(), index) }),
  };
  const rowEvents = useRef(actions);
  rowEvents.current = actions;

  function row(block: Block, index: number) {
    const key = rowKey(block, index);
    const id = rowId(block, index);
    const section = sections.of.get(index);
    const sectionKey = section && rowKey(display[section.group], section.group);
    const editing = active === key;
    const heads = section?.kind === "tab" ? sections.heads.get(section.group) ?? [] : [];
    const head = heads.some(h => h.i === index);
    const isFold = section?.kind === "fold" && section.group === index;
    const strip = head && section && sectionKey && index === section.group && <div className="flex flex-row flex-wrap gap-1 border-b border-line pt-2" role="tablist">
      {heads.map(({ i, title }, number) => {
        const tabKey = rowKey(display[i], i);
        const selected = activeTab(section.group) === number;
        const available = drag?.tabGroup === section.group;
        const edge = drag && i > drag.index ? groupEnd(display, i) : i;
        return <button key={tabKey} id={`tab-${sectionKey}-${number}`} type="button" role="tab" aria-selected={selected}
          title="drag to reorder · double-click to rename" draggable dragPreview={title || "Tab"}
          className={`-mb-px cursor-grab border-b-2 px-3 py-1.5 text-[12.5px] ${selected ? "border-copper font-medium text-copper" : "border-transparent text-ink-muted hover:text-ink-soft"}`}
          onDoubleClick={event => openText(i, undefined, { mouse: { x: event.clientX, y: event.clientY } })}
          onDragStart={event => dragStart(event, { index: i, tabGroup: section.group }, title || "Tab")} onDragEnd={dragEnd}
          onDragOver={available ? event => event.preventDefault() : undefined}
          onDrop={available ? event => dropOn(event, edge, section.group) : undefined}
          onClick={() => { setTabs(value => ({ ...value, [sectionKey]: tabKey })); closeActive(); closeOverlays(); }}>
          {title || "untitled"}
        </button>;
      })}
    </div>;
    // A tab's heading is its label in the strip; it shows as a row only while it is renamed.
    if (!visible(index) || head && !editing) return strip;
    const other = !isText(block) && <EditorSource block={block} id={id} index={index} changeBlock={changeBlock}
      editing={editing} onOpenSubpage={onOpenSubpage} subpageTitle={subpageTitle} renderDatabase={renderDatabase}
      onDone={closeActive} onChange={next => {
        if (JSON.stringify(block) !== JSON.stringify(next)) record({ blocks: replaceBlock(currentBlocks(), index, next) });
      }} />;
    return <>{strip}<EditorRow block={block} id={id} index={index} blockKey={key} editing={editing}
      author={author} variant={variants[index]} number={numbers[index]} only={display.length === 1}
      foldKey={isFold ? sectionKey : undefined} foldOpen={!!sectionKey && !!folds[sectionKey]}
      selected={!!blockRange && index >= Math.min(blockRange.anchor, blockRange.head) && index <= Math.max(blockRange.anchor, blockRange.head)}
      dragging={drag?.index === index} target={!!drag && drag.tabGroup === undefined}
      dropEdge={drop?.index === index ? drop.boundary === index ? "top" : "bottom" : undefined}
      menuAnchor={rowMenu?.index === index ? menuAnchor : undefined} actions={rowEvents} events={textEvents} typingDoc={editing ? typingDoc : undefined}
      onLink={onLink} comments={!!onComment} annotation={renderComments?.(block)} other={other}
      live={block.type === "todo" && liveTodos.cfg ? liveTodos.live.find((x) => worksOn(x.a, id)) : undefined} liveCfg={liveTodos.cfg}
      span={block.type === "database" ? PANE_SPAN : undefined} /></>;
  }

  function gestureKey(event: KeyboardEvent) {
    if (event.defaultPrevented || rangeKeys(event)) return;
    if (event.key === "Escape" && rowMenu) {
      event.preventDefault();
      setRowMenu(null);
      return;
    }
    const kind = historyShortcut(event);
    if (kind) {
      event.preventDefault();
      event.stopPropagation();
      history(kind);
    }
  }

  const commandBlock = rowMenu && display[rowMenu.index];
  const commandIndex = rowMenu?.index ?? 0;
  const commandId = commandBlock ? rowId(commandBlock, commandIndex) : "";
  const commandEditing = commandBlock && active === rowKey(commandBlock, commandIndex);
  const commandText = commandBlock && isText(commandBlock);
  const canSource = commandText || commandBlock?.type === "folder" || commandBlock?.type === "embed" || commandBlock?.type === "html";
  const closeRowMenu = () => { setRowMenu(null); container.current?.focus(); };

  const renderRow = (block: Block, i: number) => <Fragment key={rowKey(block, i)}>{row(block, i)}</Fragment>;
  function rows() {
    if (display.length < 80) return display.map(renderRow);
    const groups = [];
    for (let start = 0; start < display.length; start += 12) {
      const chunk = display.slice(start, start + 12);
      if (sections.of.size && !chunk.some((_, i) => visible(start + i) || sections.heads.has(start + i))) continue;
      const keepMounted = chunk.some((block, i) => {
        const key = rowKey(block, start + i);
        return active === key || annotated?.has(key) || sections.of.has(start + i) || !isText(block);
      });
      const sticky = chunk.some(block => isText(block) && block.text.includes("\n"));
      // groups past the first screens start unmounted at an estimated height; the window mounts them as they near the viewport
      const initial = start >= FIRST_SCREENS ? chunk.reduce((sum, block) => sum + estimateHeight(block), 0) : null;
      groups.push(<BlockWindow key={start} keepMounted={keepMounted} sticky={sticky} initial={initial}
        render={() => chunk.map((block, i) => renderRow(block, start + i))} />);
    }
    return groups;
  }

  return <div ref={container} tabIndex={-1} className="flex min-w-0 shrink-0 flex-col" onKeyDown={gestureKey}>
    {rows()}
    {/* Quiet until hovered, like the web editor's "+ write here" line; it sits in the gap below the page text. */}
    <div className="relative h-0">
    <div className="group/append absolute left-0 right-0 top-0 flex h-4 flex-row items-center gap-1">
      <button id="append-block" type="button" title="Add a block at the end"
        className="flex flex-1 flex-row items-center gap-2 text-[10px] text-transparent hover:text-ink-muted group-hover/append:text-ink-muted/70"
        onClick={() => {
          finishTodo();
          const current = before.current;
          if (current.length) record(insertParagraph(current, current.length));
          else openText(0);
        }}><span>+ add block</span><span className="h-px flex-1 group-hover/append:bg-ink-muted/40" /></button>
      <button id="undo-block" type="button" disabled={!undo.current.length} className={`${iconButton} opacity-0 group-hover/append:opacity-100 disabled:opacity-0`} aria-label="Undo" onClick={() => history("undo")}><Undo2 size={13} /></button>
      <button id="redo-block" type="button" disabled={!redo.current.length} className={`${iconButton} opacity-0 group-hover/append:opacity-100 disabled:opacity-0`} aria-label="Redo" onClick={() => history("redo")}><Redo2 size={13} /></button>
    </div>
    </div>
    {rowMenu && commandBlock && <EditorPopup left={rowMenu.x} top={rowMenu.y}>
      {rowMenu.types && commandText ? <BlockMenu close={closeRowMenu} actions={SLASH.filter(({ key }) => ["text", "heading", "todo", "ntodo", "tab", "fold"].includes(key)).map(({ key, label }) => ({
        id: `type-${key}`, label, run: () => {
          const current = before.current;
          const block = current[commandIndex];
          if (!block || !isText(block)) return;
          const next = slashBlock(block, key as Exclude<SlashKind, "subpage" | "database">);
          if (!isText(next)) return;
          const text = block.text.replace(/\{\{(?:tab|fold)\}\}[ \t]*/i, "");
          closeRowMenu();
          record({ blocks: replaceBlock(current, commandIndex, { ...next, text: next.text + text }) });
        },
      }))} /> : <BlockMenu close={closeRowMenu} actions={[
        ...(canSource ? [{ id: `edit-${commandId}`, label: commandEditing ? "Preview block" : "Edit source", run: () => {
          setRowMenu(null);
          if (commandEditing) closeActive();
          else if (commandText) openText(commandIndex);
          else setActive(rowKey(commandBlock, commandIndex));
        } }] : []),
        ...(commandText ? [{ id: `types-${commandId}`, label: "Turn into…", run: () => setRowMenu({ ...rowMenu, types: true }) }] : []),
        { id: `insert-before-${commandId}`, label: "Add above", run: () => { finishTodo(); setRowMenu(null); record(insertParagraph(before.current, commandIndex)); } },
        { id: `insert-after-${commandId}`, label: "Add below", run: () => { finishTodo(); setRowMenu(null); record(insertParagraph(before.current, commandIndex + 1)); } },
        ...(commandBlock.type !== "subpage" && commandBlock.type !== "database" ? [{ id: `duplicate-${commandId}`, label: "Duplicate", run: () => { finishTodo(); closeRowMenu(); record(duplicateBlock(before.current, commandIndex)); } }] : []),
        ...(commandIndex > 0 ? [{ id: `move-up-${commandId}`, label: "Move up", run: () => { finishTodo(); closeRowMenu(); record(moveBlock(before.current, commandIndex, commandIndex - 1)); } }] : []),
        ...(groupEnd(display, commandIndex) < display.length ? [{ id: `move-down-${commandId}`, label: "Move down", run: () => { finishTodo(); closeRowMenu(); record(moveBlock(before.current, commandIndex, groupEnd(display, groupEnd(display, commandIndex)))); } }] : []),
        ...(onComment ? [{ id: `comment-${commandId}`, label: "Add comment", run: () => { finishTodo(); closeRowMenu(); onComment(commandBlock); } }] : []),
        ...(blocks.length ? [{ id: `delete-${commandId}`, label: "Delete", danger: true, run: () => {
          closeRowMenu(); closeActive(); record({ blocks: before.current.filter((_, i) => i !== commandIndex) });
        } }] : []),
      ]} />}
    </EditorPopup>}
    {!!popupBounds && (menuOpen && menu || selection && popupBlock && isText(popupBlock) && !sourceShape(popupBlock.text).source) && <EditorPopup
      left={popupLeft} top={popupTop}>
      {menuOpen && menu ? <ChoiceList items={items} selected={menu.selected} pick={choose}
        highlight={selected => setMenu(current => current && current.selected !== selected ? { ...current, selected } : current)} /> : selection && popupBlock && isText(popupBlock) && <SelectionActions
        format={kind => format(selection.index, selection, kind)} link={() => format(selection.index, selection)}
        comment={onComment && (() => {
          const quote = popupBlock.text.slice(selection.start, selection.end).trim().slice(0, 300);
          if (quote) onComment(popupBlock, quote);
          closeOverlays();
        })} />}
    </EditorPopup>}
  </div>;
}
