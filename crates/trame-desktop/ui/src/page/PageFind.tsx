// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { useEffect, useRef } from "react";
import type { HostRef } from "../reconciler";
import { ChevronIcon, CloseIcon } from "../ui/icons";

export type FindState = { query: string; current: number; opened: number };

// Ctrl/⌘+F on a page: the text sought, its match count, previous / next; the renderer highlights the matches
export function PageFind({ find, count, onChange, onClose }: {
  find: FindState;
  count: number;
  onChange: (find: FindState) => void;
  onClose: () => void;
}) {
  const input = useRef<HostRef>(null);
  // each Ctrl+F, even while open, puts the caret back in the box
  useEffect(() => { input.current?.focus(); }, [find.opened]);
  const step = (by: number) => {
    if (count) onChange({ ...find, current: (find.current + by + count) % count });
  };
  const found = !find.query.trim() ? "" : count ? `${Math.min(find.current, count - 1) + 1}/${count}` : "No results";
  const button = "flex h-6 w-6 items-center justify-center rounded-md text-ink-muted hover:bg-hover hover:text-ink disabled:opacity-40";
  return (
    <div id="page-find" className="absolute right-4 top-2 z-20 flex flex-row items-center gap-1 rounded-lg border border-chipline bg-panel-modal py-1 pl-2.5 pr-1 shadow-lg shadow-black/40">
      <input id="page-find-input" ref={input} autoFocus value={find.query} placeholder="Find in page" aria-label="Find in page"
        className="w-[200px] bg-transparent text-[12.5px] text-ink outline-none placeholder:text-ink-faint"
        onChange={(event) => onChange({ ...find, query: event.target.value, current: 0 })}
        onKeyDown={(event) => {
          if (event.key === "Enter") { event.preventDefault(); step(event.shiftKey ? -1 : 1); }
          else if (event.key === "Escape") { event.preventDefault(); onClose(); }
        }} />
      <span id="page-find-count" className={`min-w-[52px] text-right text-[11.5px] tabular-nums ${count || !find.query.trim() ? "text-ink-muted" : "text-blocked"}`}>{found}</span>
      <button id="page-find-previous" type="button" title="Previous (Shift+Enter)" className={button} disabled={!count} onClick={() => step(-1)}>
        <ChevronIcon size={14} up />
      </button>
      <button id="page-find-next" type="button" title="Next (Enter)" className={button} disabled={!count} onClick={() => step(1)}>
        <ChevronIcon size={14} />
      </button>
      <button id="page-find-close" type="button" title="Close (Esc)" className={button} onClick={onClose}>
        <CloseIcon />
      </button>
    </div>
  );
}
