// Adapted from Trame app/web/src/app/settings-ui.tsx at v0.38.0 (licenses/trame-MIT.txt).
// Settings' building blocks: a page, its cards, and one row per setting (label and help left, control right),
// each change saved as it is made
import { type ReactNode, useEffect, useRef, useState } from "react";
import { patchSettings } from "../api";
import { Prose } from "../ui/ui";

export function Heading({ children }: { children: string }) {
  return <span className="text-[14px] font-semibold text-ink">{children}</span>;
}

// backtick spans render as inline code
export function Description({ children }: { children: string }) {
  return <Prose className="text-[12.5px] leading-relaxed text-ink-muted">{children}</Prose>;
}

export type SettingsPatch = Parameters<typeof patchSettings>[0];

// where a setting is kept: settings.json, or this app's local storage
export type Scope = "machine" | "browser";
const SCOPE: Record<Scope, [string, string]> = {
  machine: ["this machine", "Kept in settings.json: every Trame window on this machine uses it. Not synced."],
  browser: ["this browser", "Kept in this app's web storage: Trame's own windows share it."],
};

export function ScopeChip({ scope }: { scope: Scope }) {
  return (
    <span
      title={SCOPE[scope][1]}
      className="flex w-[86px] shrink-0 flex-row justify-center whitespace-nowrap rounded-full border border-line px-2 text-center text-[10.5px] leading-[18px] text-ink-faint"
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
// a search hit to show: its setting's row, or the keymap filtered to its action
export const SETTINGS_FIND = "trame:settings-find";
export type Find = { id?: string; keymap?: string };

// saves one setting's patch to settings.json and marks its row
export function useSave(onSaved: () => void) {
  const saved = useSaved();
  const save = (id: string, patch: SettingsPatch) =>
    patchSettings(patch)
      .then((r) => {
        const error = (r as { error?: string }).error;
        if (error) throw new Error(error);
        saved.mark(id, { state: "saved" });
        window.dispatchEvent(new Event(SETTINGS_SAVED));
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
    <div id={`settings-view-${title.toLowerCase().replace(/[^a-z]+/g, "-")}`} className="flex w-[760px] max-w-full flex-col gap-4 self-center px-6 py-8">
      <div className="flex flex-col">
        <span className="text-[18px] font-semibold text-ink">{title}</span>
        {typeof lede === "string"
          ? <Prose className="mt-0.5 text-[12.5px] leading-relaxed text-ink-muted">{lede}</Prose>
          : lede && <span className="mt-0.5 text-[12.5px] leading-relaxed text-ink-muted">{lede}</span>}
      </div>
      {children}
    </div>
  );
}

export function Card({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <div aria-label={title} className="flex w-full flex-col rounded-[10px] border border-line bg-panel">
      {title && <span className="px-4 pb-0.5 pt-3 text-[10.5px] font-medium tracking-[0.08em] text-ink-faint">{title}</span>}
      <div className="flex w-full flex-col divide-y divide-line-soft">{children}</div>
    </div>
  );
}

// one setting: `wide` puts the control under its label (lists, tables); a search hit flashes it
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
  const [flash, setFlash] = useState(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const on = (e: Event) => {
      if ((e as CustomEvent<Find>).detail?.id !== id) return;
      setFlash(true);
      clearTimeout(timer);
      timer = setTimeout(() => setFlash(false), 1600);
    };
    window.addEventListener(SETTINGS_FIND, on);
    return () => {
      window.removeEventListener(SETTINGS_FIND, on);
      clearTimeout(timer);
    };
  }, [id]);
  const marks = (
    <>
      {scope && <ScopeChip scope={scope} />}
      {scope && (
        <span aria-live="polite" className="w-12 shrink-0 whitespace-nowrap text-[11px] text-active">
          {status?.state === "saved" ? "✓ saved" : ""}
        </span>
      )}
    </>
  );
  const text = (
    <div className="flex min-w-0 flex-col">
      <span className="min-w-0 text-[13px] text-ink">{label}</span>
      {help && <span className="min-w-0 text-[12px] leading-relaxed text-ink-muted">{help}</span>}
      {status?.state === "error" && <span role="alert" className="text-[12px] text-blocked">{status.message}</span>}
    </div>
  );
  return (
    <div id={`setting-${id}`} className={`w-full px-4 py-2.5 ${flash ? "bg-copper/15" : ""}`}>
      {wide
        ? (
          <div className="flex w-full flex-col gap-2">
            <div className="flex w-full flex-row items-start gap-2.5">
              <div className="flex min-w-0 flex-1 flex-col">{text}</div>
              {marks}
            </div>
            {children}
          </div>
        )
        : (
          <div className="flex w-full flex-row items-center gap-x-6">
            <div className="flex min-w-0 flex-1 flex-col">{text}</div>
            <div className="flex shrink-0 flex-row items-center justify-end gap-2.5">
              {children}
              {marks}
            </div>
          </div>
        )}
    </div>
  );
}

// segmented controls inside a card: the shared track is the card's own colour
export const track = "flex w-fit flex-row gap-0.5 rounded-[7px] border border-line bg-well p-[2px]";

// an on/off switch
export function Toggle({ id, on, onChange }: { id?: string; on: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={on}
      onClick={() => onChange(!on)}
      className={`relative h-[18px] w-8 shrink-0 rounded-full ${on ? "bg-copper" : "bg-chipline"}`}
    >
      <span className={`absolute top-0.5 h-3.5 w-3.5 rounded-full ${on ? "left-4 bg-copper-ink" : "left-0.5 bg-ink-soft"}`} />
    </button>
  );
}

// a number with − and +; typed values commit on blur or Enter, clamped to [min, max]
export function Stepper(
  { id, value, min, max, label, onCommit }: { id?: string; value: number; min: number; max: number; label: string; onCommit: (n: number) => void },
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
    <div id={id} className="flex flex-row items-center overflow-hidden rounded-md border border-chipline">
      <button type="button" aria-label={`Lower ${label}`} className={step} disabled={value <= min} onClick={() => commit(value - 1)}>
        −
      </button>
      <input
        aria-label={label}
        className="w-11 border-x border-line bg-transparent py-[3px] text-center text-[12.5px] font-medium tabular-nums text-ink outline-none"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => commit(Number(draft))}
        onKeyDown={(e) => e.key === "Enter" && commit(Number(draft))}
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
        on ? "border-ink text-ink" : "border-line text-ink-faint hover:text-ink-muted"
      }`}
    >
      {label}
    </button>
  );
}
