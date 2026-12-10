// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type { HostRef } from "../reconciler";
import { observeLayout } from "../reconciler/layout";

export const EditorViewport = createContext<RefObject<HostRef | null> | null>(null);

// A sticky group collapses only before its first mount. Keep the measured height when a group of inactive paragraphs scrolls out of view; `initial` starts it unmounted at that estimated height.
export function BlockWindow({ keepMounted, sticky = false, render, initial = null }: { keepMounted: boolean; sticky?: boolean; render: () => ReactNode; initial?: number | null }) {
  const viewport = useContext(EditorViewport);
  const group = useRef<HostRef>(null);
  const [spacer, setSpacer] = useState<number | null>(initial);
  const collapsed = !keepMounted && spacer !== null;
  const style = useMemo(() => collapsed ? { height: spacer } : undefined, [collapsed, spacer]);
  useLayoutEffect(() => {
    if (!viewport || keepMounted) return;
    const update = () => {
      const box = group.current?.getBoundingClientRect();
      const clip = viewport.current?.getBoundingClientRect();
      if (!box?.height || !clip?.height) return;
      const outside = box.bottom < clip.top - 64 || box.top > clip.bottom + 64;
      const next = outside && !(sticky && spacer === null) ? box.height : null;
      if (next !== spacer) setSpacer(next);
    };
    update();
    return observeLayout(update);
  }, [viewport, keepMounted, sticky, spacer]);
  return <div ref={group} className="flex min-w-0 shrink-0 flex-col gap-1" style={style}>
    {collapsed ? null : render()}
  </div>;
}
