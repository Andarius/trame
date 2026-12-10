// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/app/app-hooks.ts, UpdateBanner.tsx and ui/ui.tsx (licenses/trame-MIT.txt).
import { useEffect, useState } from "react";
import { deleteSession } from "../api";
import type { HostRef } from "../reconciler";
import { useConfirmation } from "../screens/controls";

/** Ids between the last-clicked anchor and `id`, or null when there is no usable anchor. */
export function shiftRange(ordered: string[], anchorId: string | null, id: string): string[] | null {
  const ai = anchorId ? ordered.indexOf(anchorId) : -1;
  const i = ordered.indexOf(id);
  if (ai < 0 || i < 0) return null;
  const [lo, hi] = ai < i ? [ai, i] : [i, ai];
  return ordered.slice(lo, hi + 1);
}

export type Selection = {
  selected: ReadonlySet<string>;
  toggle: (id: string) => void;
  selectMany: (ids: string[], on: boolean) => void;
};

/** Multi-select over sessions: cleared on Escape and after delete; the overlay is the confirm dialog. */
export function useSelection(refresh: () => void) {
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const { confirm, overlay } = useConfirmation();
  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const selectMany = (ids: string[], on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      for (const id of ids) on ? next.add(id) : next.delete(id);
      return next;
    });
  useEffect(() => {
    if (!selected.size) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSelected(new Set());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selected.size]);
  const deleteSelected = async () => {
    const ids = [...selected];
    if (!ids.length || !(await confirm(`Delete ${ids.length} session${ids.length > 1 ? "s" : ""}?`, "Delete"))) return;
    const results = await Promise.allSettled(ids.map(async (id) => {
      const response = await deleteSession(id);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    }));
    setSelected(new Set(ids.filter((_, i) => results[i].status === "rejected")));
    refresh();
  };
  const clear = () => setSelected(new Set());
  return { selection: { selected, toggle, selectMany } satisfies Selection, deleteSelected, clear, overlay };
}

export function SelectionBar({ count, onDelete, onClear }: { count: number; onDelete: () => void; onClear: () => void }) {
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-5 z-40 flex flex-row justify-center">
      <div className="pointer-events-auto flex flex-row items-center gap-3 rounded-lg border border-line bg-panel px-3.5 py-2 shadow-xl shadow-black/40">
        <span className="text-[12px] text-ink-soft">{count} selected</span>
        <button id="selection-delete" className="rounded-md border border-blocked/50 px-2.5 py-1 text-[11.5px] text-blocked hover:bg-blocked/10" onClick={onDelete}>
          Delete
        </button>
        <button title="Clear selection (Esc)" aria-label="Clear selection" className="text-[13px] text-ink-muted hover:text-ink-soft" onClick={onClear}>
          ✕
        </button>
      </div>
    </div>
  );
}

export function Checkbox({ id, on, label, className = "", hostRef, onToggle }: {
  id?: string;
  on: boolean;
  label: string;
  className?: string;
  hostRef?: (node: HostRef | null) => void;
  onToggle: (shift: boolean) => void;
}) {
  return (
    <button
      id={id}
      ref={hostRef}
      role="checkbox"
      aria-checked={on}
      aria-label={label}
      title={label}
      className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[3px] border text-[9px] leading-none ${on ? "border-copper bg-copper text-copper-ink" : "border-chipline bg-card"} ${className}`}
      onClick={(event) => onToggle(event.shiftKey)}
    >
      {on ? "✓" : ""}
    </button>
  );
}
