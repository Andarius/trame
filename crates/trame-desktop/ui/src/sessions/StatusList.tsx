// Adapted from Trame app/web/src/app/StatusManager.tsx at v0.37.0 (licenses/trame-MIT.txt).
import { useState } from "react";
import { Flag, Plus, X } from "lucide-react";
import { createStatus, deleteStatus, moveStatus, updateStatus, type StatusDef } from "../api";
import { appConfirm } from "../term/controls";
import { IconButton, MENU_LABEL } from "../ui/ui";

const PALETTE = ["#7bd88f", "#5fb8e8", "#7a9ee7", "#b590e7", "#e08bc4", "#e06c75", "#e3925e", "#e3c567", "#9aa4b2", "#6b7280"];

function Name({ status, run }: { status: StatusDef; run: (p: Promise<unknown>) => void }) {
  const [text, setText] = useState(status.label);
  const commit = () => {
    const v = text.trim();
    if (v && v !== status.label) run(updateStatus(status.id, { label: v }));
    else setText(status.label);
  };
  return (
    <input
      aria-label={`Rename ${status.label}`}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === "Enter" && commit()}
      className="min-w-0 flex-1 rounded border border-transparent bg-transparent px-1 py-0.5 text-xs text-ink-soft hover:bg-panel/60 focus:border-chipline focus:bg-panel"
    />
  );
}

// the board's columns, inline in the Display menu: reorder, rename, recolor, flag done-like, delete, add
export function StatusList({ statuses, onChanged }: { statuses: readonly StatusDef[]; onChanged: () => void }) {
  const [paletteFor, setPaletteFor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = (p: Promise<unknown>) => {
    setBusy(true);
    p.then(onChanged).finally(() => setBusy(false));
  };
  return (
    <div id="status-manager" className="flex flex-col border-t border-line-soft pt-1.5">
      <span className={`px-2 pb-1 ${MENU_LABEL}`}>STATUSES</span>
      {statuses.map((s, i) => (
        <div key={s.id} className="flex flex-col">
          <div className="flex flex-row items-center gap-1 px-1.5 py-0.5">
            <div className="flex flex-col leading-none">
              <button disabled={i === 0 || busy} onClick={() => run(moveStatus(s.id, -1))} title="move up"
                className="text-[7px] text-ink-muted hover:text-ink disabled:opacity-25">▲</button>
              <button disabled={i === statuses.length - 1 || busy} onClick={() => run(moveStatus(s.id, 1))} title="move down"
                className="text-[7px] text-ink-muted hover:text-ink disabled:opacity-25">▼</button>
            </div>
            <button
              onClick={() => setPaletteFor((c) => (c === s.id ? null : s.id))}
              className="h-3 w-3 shrink-0 rounded-full"
              style={{ backgroundColor: s.color }}
              title="change color"
              aria-label={`Change the color of ${s.label}`}
            />
            <Name key={s.label} status={s} run={run} />
            <IconButton
              disabled={busy}
              onClick={() => run(updateStatus(s.id, { terminal: !s.terminal }))}
              className={`shrink-0 rounded px-1 ${s.terminal ? "text-copper" : "text-ink-muted/50 hover:text-ink-muted"}`}
              title={s.terminal ? "done-like column (click to unset)" : "mark as a done-like column"}
            >
              <Flag size={11} strokeWidth={2} fill={s.terminal ? "currentColor" : "none"} />
            </IconButton>
            <IconButton
              tone="danger"
              disabled={statuses.length <= 1 || busy}
              onClick={() =>
                appConfirm(`Delete the "${s.label}" status? Sessions in it move to another column.`, "Delete")
                  .then((ok) => { if (ok) run(deleteStatus(s.id)); })}
              className="shrink-0 px-1"
              title="delete status"
              aria-label={`Delete the ${s.label} status`}
            >
              <X size={13} strokeWidth={2} />
            </IconButton>
          </div>
          {paletteFor === s.id && (
            <div className="flex flex-row flex-wrap gap-1 px-2 pb-1.5 pt-0.5">
              {PALETTE.map((c) => (
                <button
                  key={c}
                  aria-label={c}
                  onClick={() => {
                    setPaletteFor(null);
                    if (c !== s.color) run(updateStatus(s.id, { color: c }));
                  }}
                  className={`h-4 w-4 rounded-full border ${c === s.color ? "border-ink" : "border-transparent"}`}
                  style={{ backgroundColor: c }}
                />
              ))}
            </div>
          )}
        </div>
      ))}
      <button
        disabled={busy}
        onClick={() => run(createStatus({ label: "New status", color: PALETTE[2] }))}
        className="mt-0.5 flex w-full flex-row items-center gap-1.5 rounded-md px-2 py-1 text-left text-[11.5px] text-ink-muted/70 hover:text-copper disabled:opacity-50"
      >
        <Plus size={11} strokeWidth={2} /> Add status
      </button>
    </div>
  );
}
