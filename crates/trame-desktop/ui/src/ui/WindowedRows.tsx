// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { Fragment, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { HostRef } from "../reconciler";
import { observeLayout } from "../reconciler/layout";

/** One list row: `height` estimates it until its chunk has been laid out. */
export type WindowRow = { key: string; height: number; render: () => ReactNode };

const CHUNK = 16;
// rows the first frame mounts before the scroller has been measured
const FIRST_SCREEN = 1600;

/**
 * A long list in a scroller: only the chunks of rows near the viewport are mounted, the others
 * are spacers of their last laid-out (or estimated) height. GPUI lays out every element each
 * frame, so a list of hundreds of rows would cost every frame of the window.
 */
export function WindowedRows({ rows, scroller, gap = "" }: { rows: WindowRow[]; scroller: RefObject<HostRef | null>; gap?: string }) {
  const chunks: { key: string; rows: WindowRow[]; estimate: number }[] = [];
  for (let start = 0; start < rows.length; start += CHUNK) {
    const part = rows.slice(start, start + CHUNK);
    chunks.push({
      key: part.map((row) => row.key).join("\n"),
      rows: part,
      estimate: part.reduce((sum, row) => sum + row.height, 0),
    });
  }
  // laid-out heights by chunk content
  const measured = useRef(new Map<string, number>()).current;
  const boxes = useRef<(HostRef | null)[]>([]).current;
  const [shown, setShown] = useState(() => {
    const first = new Set<number>();
    let top = 0;
    chunks.forEach((chunk, index) => {
      if (top < FIRST_SCREEN) first.add(index);
      top += chunk.estimate;
    });
    return first;
  });

  useLayoutEffect(() => {
    const update = () => {
      const clip = scroller.current?.getBoundingClientRect();
      if (!clip?.height) return;
      const next = new Set<number>();
      chunks.forEach((chunk, index) => {
        const box = boxes[index]?.getBoundingClientRect();
        // not laid out in that frame: keep it as it is
        if (!box || (!box.width && !box.height)) {
          if (shown.has(index)) next.add(index);
          return;
        }
        if (shown.has(index) && box.height) measured.set(chunk.key, box.height);
        // mount within a screen of the viewport, unmount past two
        const margin = shown.has(index) ? 2 * clip.height : clip.height;
        if (box.bottom >= clip.top - margin && box.top <= clip.bottom + margin) next.add(index);
      });
      if (next.size !== shown.size || [...next].some((index) => !shown.has(index))) setShown(next);
    };
    update();
    return observeLayout(update);
  });

  return chunks.map((chunk, index) => {
    const mounted = shown.has(index);
    return (
      <div
        key={index}
        ref={(box) => {
          boxes[index] = box;
        }}
        className={`flex shrink-0 flex-col ${gap}`}
        style={mounted ? undefined : { height: measured.get(chunk.key) ?? chunk.estimate }}
      >
        {mounted && chunk.rows.map((row) => <Fragment key={row.key}>{row.render()}</Fragment>)}
      </div>
    );
  });
}
