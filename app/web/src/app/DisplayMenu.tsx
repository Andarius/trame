import { useState } from "react";
import { SlidersHorizontal } from "lucide-react";
import type { StatusDef } from "../api";
import { SessionSort, type Sort } from "../sessions/SessionSort";
import { Button, MENU_LABEL, Popover, SegToggle } from "../ui/ui";
import { StatusManager } from "./StatusManager";
import type { View } from "./view";

type Group = "none" | "story" | "project";

export const DEFAULT_SORT: Sort[] = [{ key: "touched", dir: -1 }];

function Toggle({ on, label, hint, onChange }: { on: boolean; label: string; hint: string; onChange: () => void }) {
  return (
    <button type="button" role="switch" aria-checked={on} onClick={onChange} className="flex w-full items-center gap-2 py-1 text-left">
      <span className="flex-1">
        <span className="block text-[12.5px] text-ink-soft">{label}</span>
        <span className="block text-[11px] text-ink-muted">{hint}</span>
      </span>
      <span className={`relative h-4 w-7 shrink-0 rounded-full transition-colors ${on ? "bg-copper" : "bg-chipline"}`}>
        <span className={`absolute top-0.5 h-3 w-3 rounded-full transition-[left] ${on ? "left-3.5 bg-copper-ink" : "left-0.5 bg-ink-muted"}`} />
      </span>
    </button>
  );
}

// the board's display settings in one popover: grouping, density, columns and sort; a dot when any differs from default
export function DisplayMenu(
  { view, group, onGroup, dense, onDense, hideEmpty, onHideEmpty, sort, onSort, statuses, onStatusesChanged }: {
    view: View;
    group: Group;
    onGroup: (g: Group) => void;
    dense: boolean;
    onDense: (f: (v: boolean) => boolean) => void;
    hideEmpty: boolean;
    onHideEmpty: (f: (v: boolean) => boolean) => void;
    sort: Sort[];
    onSort: (sort: Sort[]) => void;
    statuses: StatusDef[];
    onStatusesChanged: () => void;
  },
) {
  const [open, setOpen] = useState(false);
  const board = view === "board";
  const sorted = JSON.stringify(sort) !== JSON.stringify(DEFAULT_SORT);
  const changed = sorted || (board && (group !== "none" || dense || hideEmpty));
  return (
    <div className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        title="Group, density, columns and sort"
        className={`flex h-7 items-center gap-1.5 rounded-md border border-chipline px-2.5 text-[12px] ${
          open ? "bg-panel text-ink" : "text-ink-soft hover:bg-hover hover:text-ink"
        }`}
      >
        <SlidersHorizontal size={14} strokeWidth={1.75} />
        Display
        {changed && <span className="h-1.5 w-1.5 rounded-full bg-copper" aria-label="changed" />}
      </button>
      {open && (
        <Popover onClose={() => setOpen(false)} className="flex w-[300px] flex-col gap-3 p-3" style={{ left: "auto", right: 0 }}>
          {board && (
            <>
              <div className="flex flex-col gap-1.5">
                <div className={MENU_LABEL}>GROUP BY</div>
                <SegToggle
                  fill
                  size="md"
                  options={[{ value: "none", label: "None" }, { value: "story", label: "User story" }, { value: "project", label: "Project" }]}
                  value={group}
                  onChange={onGroup}
                />
              </div>
              <div className="flex flex-col">
                <Toggle on={dense} label="Compact" hint="One line per card" onChange={() => onDense((v) => !v)} />
                <Toggle on={hideEmpty} label="Hide empty statuses" hint="Columns with no card" onChange={() => onHideEmpty((v) => !v)} />
              </div>
            </>
          )}
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center">
              <span className={`flex-1 ${MENU_LABEL}`}>SORT</span>
              {sorted && (
                <Button variant="link" onClick={() => onSort(DEFAULT_SORT)}>
                  Reset
                </Button>
              )}
            </div>
            <SessionSort sort={sort} onChange={onSort} />
          </div>
          {board && (
            <StatusManager statuses={statuses} onChanged={onStatusesChanged} />
          )}
        </Popover>
      )}
    </div>
  );
}
