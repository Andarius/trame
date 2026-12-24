import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal, type HostRef } from "../reconciler";
import { appConfirm as confirm } from "../term/controls";
import { POPOVER_FRAME } from "../ui/ui";
import { EntityIcon, MenuRow, SelectChip, TextInput } from "./web-api-controls";

const layers: symbol[] = [];

function useDismiss(onClose: () => void, onSubmit?: () => void) {
  const layer = useRef(Symbol("plugin-overlay")).current;
  const close = () => { if (layers.at(-1) === layer) onClose(); };
  useEffect(() => {
    layers.push(layer);
    return () => {
      const index = layers.indexOf(layer);
      if (index >= 0) layers.splice(index, 1);
    };
  }, [layer]);
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || layers.at(-1) !== layer) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && onSubmit) {
        event.preventDefault();
        onSubmit();
      }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [layer, onClose, onSubmit]);
  return close;
}

export function appConfirm(message: string, action = "Delete") {
  return confirm(message, action);
}

export function Modal({ width = 560, full = false, label, onClose, onSubmit, children }: {
  width?: number; full?: boolean; label?: string; onClose: () => void; onSubmit?: () => void; children: ReactNode;
}) {
  const close = useDismiss(onClose, onSubmit);
  if (full) return createPortal(
    <div role="dialog" aria-label={label} className="absolute inset-0 flex flex-col items-center overflow-y-auto bg-canvas">
      <div className="flex w-full max-w-[860px] flex-col gap-3 px-6 py-8">{children}</div>
    </div>,
  );
  return createPortal(
    <>
      <div className="absolute inset-0 bg-black/45" onMouseDown={close} />
      <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
        <div role="dialog" aria-label={label} style={{ width }}
          className="pointer-events-auto flex max-h-[80%] max-w-[95%] flex-col gap-3 overflow-y-auto rounded-xl border border-chipline bg-panel-modal p-5 shadow-lg">
          {children}
        </div>
      </div>
    </>,
  );
}

export function Popover({ onClose, children, className, style, portal = false, point, alignRight, aroundParent }: {
  onClose: () => void; children: ReactNode; className?: string; style?: CSSProperties;
  portal?: boolean; point?: { x: number; y: number }; alignRight?: boolean; // right edge on the anchor's
  aroundParent?: boolean; // its parent holds only the trigger: opening upward, it leaves the trigger in view
}) {
  const close = useDismiss(onClose);
  const anchor = useRef<HostRef>(null);
  const menu = useRef<HostRef>(null);
  const bounds = useRef<HostRef>(null);
  const [position, setPosition] = useState<{ left: number; top: number }>(); // hidden until measured
  const up = useRef<boolean>(undefined); // kept once chosen: a list filtered as you type stays on its side
  // bumped once laid out: a second window's overlay measures empty on the first pass
  const [laidOut, setLaidOut] = useState(0);
  const relayout = () => setLaidOut((n) => n + 1);
  const x = portal ? point?.x : undefined;
  const y = portal ? point?.y : undefined;
  useLayoutEffect(() => {
    const viewport = bounds.current?.getBoundingClientRect();
    const panel = menu.current?.getBoundingClientRect();
    const target = anchor.current?.getBoundingClientRect();
    if (!viewport?.width || !panel?.width) return;
    const left = x ?? (alignRight && target ? target.right - panel.width : target?.left) ?? 0;
    const below = y ?? target?.bottom ?? 0;
    const above = y ?? target?.top ?? 0;
    up.current ??= below + panel.height + 4 > viewport.height;
    const top = up.current ? above - panel.height - 4 : below + 4;
    const next = {
      left: Math.max(4, Math.min(left, viewport.width - panel.width - 4)),
      top: Math.max(4, Math.min(top, viewport.height - panel.height - 4)),
    };
    setPosition((previous) => previous?.left === next.left && previous.top === next.top ? previous : next);
  }, [x, y, laidOut]);
  return (
    <>
      {x === undefined && <div ref={anchor} onLayout={relayout} className={aroundParent ? "pointer-events-none absolute inset-0" : "h-0 w-full shrink-0"} />}
      {createPortal(
        <>
          <div ref={bounds} className="absolute inset-0" onMouseDown={close} onLayout={relayout} />
          <div ref={menu} onLayout={relayout} style={{ ...style, ...(position ?? { left: 0, top: 0, opacity: 0, pointerEvents: "none" as const }) }}
            className={`absolute flex max-h-[80%] min-w-[210px] max-w-[95%] flex-col border-chipline p-1.5 ${POPOVER_FRAME} ${className ?? ""}`}>
            {children}
          </div>
        </>,
      )}
    </>
  );
}

type Option = {
  value: string;
  label: string;
  dot?: string;
  icon?: string | null;
  chip?: { name: string; color?: string | null };
};

export function Select({ value, options, onChange, placeholder, className, triggerStyle }: {
  value: string; options: Option[]; onChange: (value: string) => void; placeholder?: string;
  className?: string; triggerStyle?: CSSProperties; portal?: boolean; // the list is already a portal
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const current = options.find((option) => option.value === value);
  const needle = query.trim().toLowerCase();
  const shown = options.filter((option) => `${option.label} ${option.chip?.name ?? ""}`.toLowerCase().includes(needle));
  const searchable = options.length > 8;
  const selectedRow = useRef<HostRef>(null);
  useLayoutEffect(() => { selectedRow.current?.scrollIntoView(); }, [cursor, query]);

  const pick = (next: string) => {
    setOpen(false);
    onChange(next);
  };
  const markerWidth = options.some((option) => option.icon) ? 15 : options.some((option) => option.dot) ? 7 : 0;
  const marker = (option?: Option) => markerWidth > 0 && (
    <div className="flex shrink-0 flex-row items-center justify-center" style={{ width: markerWidth }}>
      {option?.icon
        ? <EntityIcon icon={option.icon} size={markerWidth} />
        : option?.dot && <span className="h-[7px] w-[7px] rounded-full" style={{ backgroundColor: option.dot }} />}
    </div>
  );
  return (
    <div className="flex min-w-0 flex-col">
      <button type="button" aria-expanded={open} style={triggerStyle}
        className={`flex w-full flex-row items-center gap-2 text-left ${className ?? "rounded-md border border-chipline px-2 py-1.5 text-xs text-ink focus:border-copper/60"}`}
        onClick={() => { setQuery(""); setCursor(0); setOpen(!open); }}>
        {marker(current)}
        <span className={`min-w-0 flex-1 truncate ${current ? "" : "text-ink-muted"}`}>{current?.label ?? placeholder ?? "—"}</span>
        <span className="text-[7px] text-ink-muted">▾</span>
      </button>
      {open && (
        <Popover onClose={() => setOpen(false)} style={{ minWidth: searchable ? 320 : undefined }}>
          {searchable && (
            <TextInput autoFocus value={query} placeholder="Search…" className="mb-1"
              onChange={(event) => { setQuery(event.target.value); setCursor(0); }}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  const direction = event.key === "ArrowDown" ? 1 : -1;
                  setCursor((index) => Math.max(0, Math.min(shown.length - 1, index + direction)));
                } else if (event.key === "Enter" && shown[cursor]) {
                  event.preventDefault();
                  pick(shown[cursor].value);
                }
              }} />
          )}
          <div className="flex max-h-56 flex-col overflow-y-auto">
            {shown.map((option, index) => {
              const highlight = searchable && cursor === index;
              return (
                <MenuRow key={option.value} dense active={highlight} ref={highlight ? selectedRow : undefined}
                  className={highlight ? "bg-copper/10" : ""} onClick={() => pick(option.value)}>
                  {marker(option)}
                  <span className="min-w-0 flex-1 truncate">{option.label}</span>
                  {option.chip && <SelectChip {...option.chip} />}
                  {option.value === value && <span className="text-[10px] text-copper">✓</span>}
                </MenuRow>
              );
            })}
            {!shown.length && <span className="px-2 py-1 text-xs text-ink-muted">No match</span>}
          </div>
        </Popover>
      )}
    </div>
  );
}
