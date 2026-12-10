// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import type { InlineKind } from "./editor-text.ts";

type Keystroke = {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
};

type Navigation = {
  menu?: boolean;
  firstLine?: boolean;
  lastLine?: boolean;
  collapsed?: boolean;
  atStart?: boolean;
  atEnd?: boolean;
  source?: boolean;
  closedFence?: boolean;
  canIndent?: boolean;
};

type Shortcut =
  | { kind: "format"; format: InlineKind }
  | { kind: "move" | "navigate" | "menuMove" | "indent"; direction: -1 | 1 }
  | { kind: "link" | "undo" | "redo" | "split" | "mergeBefore" | "mergeAfter" | "exit" | "pick" | "closeMenu" | "codeIndent" };

export function historyShortcut(event: Keystroke): "undo" | "redo" | undefined {
  if (event.isComposing || event.altKey || !(event.ctrlKey || event.metaKey)) return;
  const key = event.key.toLowerCase();
  if (key === "z") return event.shiftKey ? "redo" : "undo";
  if (key === "y" && !event.shiftKey) return "redo";
}

export function editorShortcut(event: Keystroke, state: Navigation): Shortcut | undefined {
  if (event.isComposing) return;
  const history = historyShortcut(event);
  if (history) return { kind: history };
  const { key, altKey, shiftKey } = event;
  const arrow = key === "ArrowUp" ? -1 : key === "ArrowDown" ? 1 : undefined;
  if (event.ctrlKey || event.metaKey) {
    if (altKey || state.source) return;
    const lower = key.toLowerCase();
    if (lower === "s" && shiftKey) return { kind: "format", format: "strike" };
    if (shiftKey) return;
    if (lower === "b") return { kind: "format", format: "bold" };
    if (lower === "i") return { kind: "format", format: "italic" };
    if (lower === "e") return { kind: "format", format: "code" };
    if (lower === "k") return { kind: "link" };
    return;
  }
  if (altKey) {
    if (arrow && !shiftKey) return { kind: "move", direction: arrow };
    return;
  }
  if (state.menu && !shiftKey) {
    if (arrow) return { kind: "menuMove", direction: arrow };
    if (key === "Enter") return { kind: "pick" };
    if (key === "Escape") return { kind: "closeMenu" };
  }
  if (key === "Escape") return { kind: "exit" };
  if (key === "Enter" && !shiftKey && (!state.source || (state.closedFence && state.atEnd))) return { kind: "split" };
  if (key === "Tab" && state.source && !shiftKey) return { kind: "codeIndent" };
  if (key === "Tab" && state.canIndent) return { kind: "indent", direction: shiftKey ? -1 : 1 };
  if (shiftKey || !state.collapsed) return;
  if (!state.source && key === "Backspace" && state.atStart) return { kind: "mergeBefore" };
  if (!state.source && key === "Delete" && state.atEnd) return { kind: "mergeAfter" };
  if ((arrow === -1 && state.firstLine) || (arrow === 1 && state.lastLine)) return { kind: "navigate", direction: arrow };
}
