// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/editor/useBlockDrag.tsx (spanStyle) (licenses/trame-MIT.txt).
import { createContext, useCallback, useContext, useState } from "react";
import type { Rect } from "../reconciler/services";

/** The `@container`'s width (the web's 100cqw) and the text column's, in px. */
export type SpanBox = { container: number; column: number };

export const SpanContext = createContext<SpanBox | null>(null);

/** A table wider than the text column reports the row width it wants (the web's onTableSpan). */
export const RowSpan = createContext<((span: number | null) => void) | null>(null);

/** The widest row the web allows: `min(1400px, 100cqw - 4rem)`. */
export const PANE_SPAN = 1400;

/** A block row wider than the text column, centred on it (the web's spanStyle); never narrower. */
export function spanStyle(box: SpanBox | null, span: number | null | undefined) {
  if (!box || !span) return undefined;
  const width = Math.max(box.column, Math.min(span, box.container - 64));
  return { width, marginLeft: (box.column - width) / 2 };
}

export function useSpan(span: number | null | undefined) {
  return spanStyle(useContext(SpanContext), span);
}

/** Measures a container and its text column; `gutters` is the column's own horizontal padding. */
export function useSpanBox(gutters = 0) {
  const [container, setContainer] = useState(0);
  const [column, setColumn] = useState(0);
  const onContainer = useCallback((rect: Rect) => setContainer(rect.width), []);
  const onColumn = useCallback((rect: Rect) => setColumn(Math.max(0, rect.width - gutters)), [gutters]);
  const box: SpanBox | null = container && column ? { container, column } : null;
  return { box, onContainer, onColumn };
}
