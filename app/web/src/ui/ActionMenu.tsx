import { type ReactNode, useEffect } from "react";
import { MenuRow } from "./ui";

export const MOD = typeof navigator !== "undefined" && navigator.platform.startsWith("Mac") ? "⌘" : "Ctrl+";

// a menu shortcut: the key, with Shift or Ctrl/⌘ when set
export type Combo = { key: string; shift?: boolean; mod?: boolean; label: string };
const hits = (c: Combo, e: KeyboardEvent) =>
  e.key.toLowerCase() === c.key && !!c.shift === e.shiftKey && !!c.mod === (e.ctrlKey || e.metaKey) && !e.altKey;

export type ActionItem = {
  id: string;
  label: string;
  icon: ReactNode;
  combo?: Combo;
  run?: () => void; // none: shown disabled
  tone?: "stop" | "resume" | "danger";
  pill?: { text: string; tone: "live" | "wait" }; // why it is disabled, in place of its key
  saves?: string; // what it frees, as a green badge
  group: number; // a divider between groups
  title?: string;
};
export type ActionHead = { dot?: string; label: string; meta?: string; metaGood?: boolean; metaTitle?: string };

// a toned row's background, and the colour of its icon and label
const TONE: Record<NonNullable<ActionItem["tone"]>, [string, string]> = {
  stop: ["bg-wait/10 hover:bg-wait/15", "text-wait"],
  resume: ["bg-copper/15 hover:bg-copper/20", "text-copper"],
  danger: ["hover:bg-blocked/10", "text-blocked"],
};
const PILL = { live: "border-live/40 text-live", wait: "border-wait/45 text-wait" };

// a context menu: a state header, then grouped actions with icons, one shortcut each while it is open
export function ActionMenu({ head, items, done, keys = true }: { head?: ActionHead; items: ActionItem[]; done: () => void; keys?: boolean }) {
  useEffect(() => {
    if (!keys) return;
    const onKey = (e: KeyboardEvent) => {
      const item = items.find((i) => i.combo && hits(i.combo, e));
      if (!item?.run) return;
      e.preventDefault();
      e.stopPropagation();
      done();
      item.run();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });
  return (
    <>
      {head && (
        <>
          <div className="flex items-center gap-2 px-2 pb-1.5 pt-1 text-[11px]">
            {head.dot && <span className={`h-[6px] w-[6px] shrink-0 rounded-full ${head.dot}`} />}
            <span className="flex-1 text-ink-soft">{head.label}</span>
            {head.meta && (
              <span className={`font-mono text-[10.5px] ${head.metaGood ? "text-live" : "text-ink-muted"}`} title={head.metaTitle}>{head.meta}</span>
            )}
          </div>
          <div className="mb-1 h-px bg-line" />
        </>
      )}
      {items.map((i, n) => (
        <div key={i.id}>
          {n > 0 && items[n - 1].group !== i.group && <div className="my-1 h-px bg-line" />}
          <MenuRow
            disabled={!i.run}
            title={i.title}
            className={`${i.tone ? TONE[i.tone][0] : ""} disabled:cursor-default disabled:text-ink-faint disabled:hover:bg-transparent`}
            onClick={() => {
              done();
              i.run?.();
            }}
          >
            <span className={i.tone ? TONE[i.tone][1] : "text-ink-faint"}>{i.icon}</span>
            <span className={`flex-1 ${i.tone ? TONE[i.tone][1] : ""}`}>{i.label}</span>
            {i.pill && <span className={`rounded border px-1 font-mono text-[10px] ${PILL[i.pill.tone]}`}>{i.pill.text}</span>}
            {i.saves && <span className="rounded border border-live/40 bg-live/10 px-1 font-mono text-[10px] text-live">{i.saves}</span>}
            {!i.pill && i.combo && <kbd className="min-w-4 text-right font-mono text-[10.5px] text-ink-faint">{i.combo.label}</kbd>}
          </MenuRow>
        </div>
      ))}
    </>
  );
}
