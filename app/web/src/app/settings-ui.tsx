// Settings' building blocks: a page, its cards, and one row per setting (label and help left, control right),
// each change saved as it is made
import { type ReactNode, useEffect, useRef, useState } from "react";
import { patchSettings } from "../api";

export type SettingsPatch = Parameters<typeof patchSettings>[0];

// where a setting is kept: settings.json, or this webview's storage
export type Scope = "machine" | "browser";
const SCOPE: Record<Scope, [string, string]> = {
  machine: ["this machine", "Kept in settings.json: every Trame window on this machine uses it. Not synced."],
  browser: [
    "this browser",
    "Kept in this app's web storage: Trame's own windows share it, a browser tab on Trame's address keeps its own.",
  ],
};

export function ScopeChip({ scope }: { scope: Scope }) {
  return (
    <span
      title={SCOPE[scope][1]}
      className="w-[86px] shrink-0 whitespace-nowrap rounded-full border border-line px-2 text-center text-[10.5px] leading-[18px] text-ink-faint"
    >
      {SCOPE[scope][0]}
    </span>
  );
}

export type Status = { state: "saved" } | { state: "error"; message: string } | null;

// "✓ saved" for a moment after a change, or the error under the row's label
export function useSaved() {
  const [status, setStatus] = useState<Record<string, Status>>({});
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  const mark = (id: string, s: Status) => {
    clearTimeout(timers.current.get(id));
    setStatus((m) => ({ ...m, [id]: s }));
    if (s?.state === "saved") timers.current.set(id, setTimeout(() => setStatus((m) => ({ ...m, [id]: null })), 1600));
  };
  return { mark, status: (id: string) => status[id] ?? null };
}

// the nav's counts refetch on this after a save
export const SETTINGS_SAVED = "trame:settings-saved";

// saves one setting's patch to settings.json and marks its row
export function useSave(onSaved: () => void) {
  const saved = useSaved();
  const save = (id: string, patch: SettingsPatch) =>
    patchSettings(patch)
      .then((r) => {
        const error = (r as { error?: string }).error;
        if (error) throw new Error(error);
        saved.mark(id, { state: "saved" });
        dispatchEvent(new Event(SETTINGS_SAVED));
        onSaved();
        return true;
      })
      .catch((e: unknown) => {
        saved.mark(id, { state: "error", message: e instanceof Error ? e.message : String(e) });
        return false;
      });
  return { ...saved, save };
}

export function SettingsPage({ title, lede, children }: { title: string; lede?: ReactNode; children: ReactNode }) {
  return (
    <div className="mx-auto flex w-full max-w-[760px] flex-col gap-4 px-6 py-8">
      <div>
        <h1 className="m-0 text-[18px] font-semibold text-ink">{title}</h1>
        {lede && <p className="m-0 mt-0.5 text-[12.5px] leading-relaxed text-ink-muted">{lede}</p>}
      </div>
      {children}
    </div>
  );
}

export function Card({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <section className="rounded-[10px] border border-line bg-panel" aria-label={title}>
      {title && <div className="px-4 pb-0.5 pt-3 text-[10.5px] font-medium tracking-[0.08em] text-ink-faint">{title}</div>}
      <div className="flex flex-col divide-y divide-line-soft">{children}</div>
    </section>
  );
}

// one setting: `wide` puts the control under its label (lists, tables)
export function Row(
  { id, label, help, scope, status, wide, children }: {
    id: string;
    label: ReactNode;
    help?: ReactNode;
    scope?: Scope;
    status?: Status;
    wide?: boolean;
    children?: ReactNode;
  },
) {
  const marks = (
    <>
      {scope && <ScopeChip scope={scope} />}
      {scope && (
        <span aria-live="polite" className="w-12 shrink-0 whitespace-nowrap text-[11px] text-[--color-active]">
          {status?.state === "saved" ? "✓ saved" : ""}
        </span>
      )}
    </>
  );
  const text = (
    <div className="min-w-0">
      <div className="text-[13px] text-ink">{label}</div>
      {help && <div className="text-[12px] leading-relaxed text-ink-muted">{help}</div>}
      {status?.state === "error" && <div role="alert" className="text-[12px] text-blocked">{status.message}</div>}
    </div>
  );
  return (
    <div data-setting={id} className="scroll-mt-6 px-4 py-2.5">
      {wide
        ? (
          <div className="flex flex-col gap-2">
            <div className="flex items-start gap-2.5">
              <div className="min-w-0 flex-1">{text}</div>
              {marks}
            </div>
            {children}
          </div>
        )
        : (
          <div className="flex items-center gap-x-6">
            <div className="min-w-[180px] flex-1">{text}</div>
            <div className="flex shrink-0 items-center justify-end gap-2.5">
              {children}
              {marks}
            </div>
          </div>
        )}
    </div>
  );
}

// segmented controls inside a card: the shared track is the card's own colour
export const track = "flex w-fit gap-0.5 rounded-[7px] border border-line bg-well p-[2px]";

// a number with − and +; typed values commit on blur or Enter, clamped to [min, max]
export function Stepper(
  { value, min, max, label, onCommit }: { value: number; min: number; max: number; label: string; onCommit: (n: number) => void },
) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const commit = (n: number) => {
    const c = Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(min, Math.round(n))) : value;
    setDraft(String(c));
    if (c !== value) onCommit(c);
  };
  const step = "px-2 py-[3px] text-[12.5px] text-ink-muted hover:text-ink disabled:opacity-30";
  return (
    <div className="flex items-center overflow-hidden rounded-md border border-chipline">
      <button type="button" aria-label={`Lower ${label}`} className={step} disabled={value <= min} onClick={() => commit(value - 1)}>
        −
      </button>
      <input
        aria-label={label}
        inputMode="numeric"
        className="w-11 border-x border-line bg-transparent py-[3px] text-center text-[12.5px] font-medium tabular-nums text-ink outline-none"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => commit(Number(draft))}
        onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
      />
      <button type="button" aria-label={`Raise ${label}`} className={step} disabled={value >= max} onClick={() => commit(value + 1)}>
        +
      </button>
    </div>
  );
}

// an on/off pill among several (the presence fields)
export function ChipToggle({ on, label, onChange }: { on: boolean; label: string; onChange: (v: boolean) => void }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={() => onChange(!on)}
      className={`rounded-full border px-2.5 py-[2px] text-[11.5px] ${
        on ? "border-[--color-chip-active-border] bg-[--color-chip-active-bg] text-ink" : "border-line text-ink-faint hover:text-ink-muted"
      }`}
    >
      {label}
    </button>
  );
}
