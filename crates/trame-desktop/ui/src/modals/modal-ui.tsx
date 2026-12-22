import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal, type HostRef } from "../reconciler";
import type { Rect } from "../reconciler/services";
import { useScale } from "../settings/preferences";
import { POPOVER_FRAME } from "../ui/ui";

const overlays: symbol[] = [];
export const overlayOpen = () => overlays.length > 0;

function useOverlayKeys(action: (event: KeyboardEvent) => void) {
  const current = useRef(action);
  current.current = action;
  useEffect(() => {
    const id = Symbol();
    overlays.push(id);
    const key = (event: KeyboardEvent) => {
      if (overlays.at(-1) === id && !event.defaultPrevented) current.current(event);
    };
    window.addEventListener("keydown", key);
    return () => {
      overlays.splice(overlays.indexOf(id), 1);
      window.removeEventListener("keydown", key);
    };
  }, []);
}

export const label = "text-[10px] font-medium tracking-[0.8px] text-ink-muted";
export const pill = "appearance-none rounded-md border border-chipline bg-transparent px-2 py-1 text-[11.5px] text-ink-soft outline-none";
export const input = "w-full bg-transparent outline-none placeholder:text-ink-faint border-none p-0 text-ink";
export const primary = "rounded-md bg-copper px-3 py-1.5 text-xs font-medium text-copper-ink disabled:opacity-40";
export const secondary = "rounded-md border border-line px-2.5 py-1.5 text-xs text-ink-soft hover:bg-hover disabled:opacity-40";
export const STORY_PLACEHOLDER = "The brief — why this matters.\n\nDone when:\n·  …\n·  …";
export const segTrack = "flex flex-row self-start items-center gap-0.5 rounded-md bg-well p-0.5";
export const seg = (on: boolean) =>
  `whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium ${on ? "bg-tab-active text-ink" : "text-ink-muted hover:bg-hover"}`;

/** `header` and `footer` stay in view while the body scrolls; `onKey` handles other keys, true when it did. */
export function Modal({ width = 560, tall, onViewport, id, onClose, onSubmit, onKey, busy, header, footer, children }: {
  width?: number;
  /** near the top and up to the window's height, for media */
  tall?: boolean;
  /** the window area the modal is placed in, in pixels */
  onViewport?: (box: Rect) => void;
  id?: string;
  onClose: () => void;
  onSubmit?: () => void;
  onKey?: (event: KeyboardEvent) => boolean;
  busy?: boolean;
  header?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const scale = useScale();
  useOverlayKeys((event) => {
    if (event.key === "Escape") {
      if (!busy) onClose();
    } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      if (!busy) onSubmit?.();
    } else if (!onKey?.(event)) return;
    event.preventDefault();
  });
  return createPortal(
    <div className={`absolute inset-0 flex items-start justify-center ${tall ? "pt-[32px]" : "pt-[150px]"}`} onLayout={onViewport}>
      <div className="absolute inset-0 bg-black/45" onClick={busy ? undefined : onClose} />
      <div id={id} role="dialog" className={`relative flex ${tall ? "max-h-[94%]" : "max-h-[76%]"} max-w-[95%] flex-col rounded-xl border border-overlay-border bg-panel-modal shadow-lg`} style={{ width: width * scale }}>
        {header && <div className="flex shrink-0 flex-row items-center gap-2 border-b border-line px-5 py-3">{header}</div>}
        <div className="min-h-0 overflow-y-auto">
          <div className="flex flex-col gap-3 p-5">{children}</div>
        </div>
        {footer && <div className="flex shrink-0 flex-row items-center gap-3 border-t border-line px-5 py-3">{footer}</div>}
      </div>
    </div>,
  );
}

export function Footer({ id, hint, action, onClose, onSubmit, disabled, busy }: {
  id?: string;
  hint?: string;
  action: string;
  onClose: () => void;
  onSubmit: () => void;
  disabled?: boolean;
  busy?: boolean;
}) {
  return (
    <div className="flex flex-row items-center gap-2 border-t border-line pt-3">
      <span className="min-w-0 flex-1 text-[10.5px] text-ink-muted">{hint}</span>
      <button type="button" className="rounded-md px-2.5 py-1.5 text-xs text-ink-muted hover:bg-hover" onClick={onClose} disabled={busy}>
        Cancel
      </button>
      <button id={id} type="button" className={`${primary} flex flex-row items-center gap-1.5`} onClick={onSubmit} disabled={disabled || busy}>{action}<span className="text-[10.5px] opacity-70">⌘↵</span></button>
    </div>
  );
}

export function IconButton({ children, tone, className = "", ...props }: {
  children: ReactNode;
  tone?: "danger";
  className?: string;
  title?: string;
  id?: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button type="button" className={`shrink-0 rounded px-1.5 py-0.5 text-xs text-ink-muted hover:bg-hover disabled:opacity-30 ${tone === "danger" ? "hover:text-blocked" : "hover:text-ink"} ${className}`} {...props}>
      {children}
    </button>
  );
}

export function Check({ on, onClick, disabled }: { on: boolean; onClick: () => void; disabled?: boolean }) {
  return (
    <button type="button" role="checkbox" aria-checked={on} onClick={onClick} disabled={disabled}
      className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border text-[10px] disabled:opacity-30 ${on ? "border-copper text-copper" : "border-chipline text-transparent"}`}>
      ✓
    </button>
  );
}

export function CheckRow({ on, label, onChange }: { on: boolean; label: string; onChange: (value: boolean) => void }) {
  return (
    <button type="button" role="checkbox" aria-checked={on} className="flex flex-row items-center gap-2 rounded px-1 py-0.5 text-xs text-ink-soft hover:bg-hover" onClick={() => onChange(!on)}>
      <span className={`flex h-4 w-4 items-center justify-center rounded border text-[10px] ${on ? "border-copper text-copper" : "border-chipline text-transparent"}`}>✓</span>
      <span>{label}</span>
    </button>
  );
}

export function Popover({ anchor, onClose, children, width = 220, maxHeight = 225, focusOnOpen }: {
  anchor: Rect;
  onClose: () => void;
  children: ReactNode;
  width?: number;
  maxHeight?: number;
  focusOnOpen?: boolean; // focus its first input or enabled button once shown
}) {
  const [viewport, setViewport] = useState<Rect | null>(null);
  const panel = useRef<HostRef>(null);
  const scale = useScale();
  useOverlayKeys((event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    }
  });
  const menuWidth = Math.min(width * scale, (viewport?.width ?? 0) - 8);
  const menuHeight = maxHeight * scale;
  const left = Math.max(4, Math.min(anchor.left, (viewport?.width ?? 0) - menuWidth - 4));
  const top = anchor.bottom + 4 + menuHeight <= (viewport?.height ?? 0)
    ? anchor.bottom + 4
    : Math.max(4, anchor.top - 4 - menuHeight);
  const visible = !!viewport && menuWidth > 0;
  useEffect(() => {
    if (visible && focusOnOpen) panel.current?.querySelector("input, button:not(:disabled)")?.focus();
  }, [visible, focusOnOpen]);
  return createPortal(
    <div className="absolute inset-0" onLayout={setViewport}>
      <div className="absolute inset-0" onClick={onClose} />
      {visible && (
        // role="dialog": the panel takes its clicks, as the web's backdrop never sees them
        <div ref={panel} role="dialog" className={`absolute overflow-y-auto border-line ${POPOVER_FRAME}`}
          style={{ top, left, width: menuWidth, maxHeight }}>
          <div className="flex flex-col gap-0.5 p-1">{children}</div>
        </div>
      )}
    </div>,
  );
}

type Option = { value: string; label: string; icon?: string; chip?: string };
export function Select({ id, value, options, onChange, className = pill, disabled }: {
  id?: string;
  value: string;
  options: readonly Option[];
  onChange: (value: string) => void;
  className?: string;
  disabled?: boolean;
}) {
  const ref = useRef<HostRef>(null);
  const [anchor, setAnchor] = useState<Rect | null>(null);
  const scale = useScale();
  const chosen = options.find((option) => option.value === value);
  return (
    <>
      <button id={id} ref={ref} type="button" aria-expanded={!!anchor} disabled={disabled || !options.length}
        className={`flex flex-row items-center gap-2 text-left ${className}`}
        onClick={() => setAnchor((previous) => previous ? null : ref.current?.getBoundingClientRect() ?? null)}>
        <span className="min-w-0 flex-1 truncate">{chosen?.label ?? "Select…"}</span>
        <span className="text-[9px] text-ink-muted">▾</span>
      </button>
      {anchor && (
        <Popover anchor={anchor} onClose={() => setAnchor(null)} width={Math.max(anchor.width / scale, 165)}>
          {options.map((option) => (
            <button key={option.value} id={id ? `${id}-option-${option.value}` : undefined} type="button" className={`flex flex-row items-center rounded px-2 py-1.5 text-left text-xs hover:bg-hover ${option.value === value ? "text-copper" : "text-ink"}`}
              onClick={() => { onChange(option.value); setAnchor(null); ref.current?.focus(); }}>
              {option.icon ? option.icon + " " : ""}{option.label}
              {option.chip && <span className="ml-2 rounded-full border border-chipline px-1.5 text-[10px] text-ink-muted">{option.chip}</span>}
            </button>
          ))}
        </Popover>
      )}
    </>
  );
}
