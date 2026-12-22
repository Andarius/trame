import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Bot, Terminal } from "lucide-react";
import { agentName, elapsed } from "../agents/presence";
import { createPortal, type HostRef, useView } from "../reconciler";
import { agentMark } from "./agent-mark";
import { ConfirmDialog, IconButton, MenuRow, POPOVER_FRAME } from "../ui/ui";

export const SECTION_LABEL = "text-[10.5px] font-medium tracking-[0.8px] text-ink-muted/70";
export const timeAgo = (iso: string) => `${elapsed(Date.parse(iso), Date.now())} ago`;

export function AgentIcon({ a, size = 14 }: { a: { harness: string; icon: string | null }; size?: number }) {
  const mark = agentMark(a.harness);
  if (mark) return <img src={mark} width={size} height={size} className="shrink-0" alt={agentName(a.harness)} />;
  if (a.icon && !a.icon.startsWith("http")) return <EntityIcon icon={a.icon} size={13} />;
  const Icon = a.harness === "shell" ? Terminal : Bot;
  return <Icon size={13} className="shrink-0 text-ink-muted" aria-label={agentName(a.harness)} />;
}

export function EntityIcon({ icon, size }: { icon?: string | null; size: number }) {
  if (!icon) return null;
  if (icon.startsWith("data:image/")) return <img src={icon} width={size} height={size} className="shrink-0 object-contain" />;
  if (icon.includes("://")) return null;
  return <span className="shrink-0" style={{ fontSize: size }}>{icon}</span>;
}

// live-agent status dot: working = live, waiting = wait, off = faint; sm 6px, md 7px
export function PresenceDot({ state, size = "sm", className = "" }: { state: "waiting" | "working" | "off"; size?: "sm" | "md"; className?: string }) {
  const tone = state === "waiting" ? "bg-wait" : state === "working" ? "bg-live" : "bg-ink-faint";
  return <span className={`${size === "sm" ? "h-[6px] w-[6px]" : "h-[7px] w-[7px]"} shrink-0 rounded-full ${tone} ${className}`.trim()} />;
}

export function StatusDot({ status, size }: { status: string; size: number }) {
  const tone = { active: "bg-active", blocked: "bg-blocked", paused: "bg-wait", done: "bg-done" }[status] ?? "bg-ink-muted";
  return <span className={`shrink-0 rounded-full ${tone}`} style={{ width: size, height: size }} />;
}

function useEscape(onClose: () => void) {
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [onClose]);
}

export function Modal({ label, width, onClose, children }: {
  label: string; width: number; onClose: () => void; children: ReactNode;
}) {
  useEscape(onClose);
  return createPortal(
    <>
      <div className="absolute inset-0 bg-black/45" onMouseDown={onClose} />
      <div className="pointer-events-none absolute inset-0 flex items-start justify-center pt-[150px]">
        <div role="dialog" aria-label={label}
          className="pointer-events-auto relative flex max-h-[76%] max-w-[95%] flex-col overflow-y-auto rounded-xl border border-line bg-panel-modal p-4 shadow-lg"
          style={{ width }}>
          {children}
        </div>
      </div>
    </>,
  );
}

export function Popover({ point, onClose, className, children }: {
  point: { x: number; y: number }; onClose: () => void; className?: string; children: ReactNode;
}) {
  useEscape(onClose);
  const bounds = useRef<HostRef>(null);
  const menu = useRef<HostRef>(null);
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null); // hidden until measured
  // bumped once laid out: a second window's overlay measures empty on the first pass
  const [laidOut, setLaidOut] = useState(0);
  const relayout = () => setLaidOut((n) => n + 1);
  useLayoutEffect(() => {
    const viewport = bounds.current?.getBoundingClientRect();
    const panel = menu.current?.getBoundingClientRect();
    if (!viewport?.width || !panel?.width) return;
    const x = Math.max(0, Math.min(point.x, viewport.width - panel.width - 4));
    const y = Math.max(0, Math.min(point.y, viewport.height - panel.height - 4));
    setPosition((previous) => previous && previous.x === x && previous.y === y ? previous : { x, y });
  }, [point.x, point.y, laidOut]);
  return createPortal(
    <>
      <div ref={bounds} className="absolute inset-0" onMouseDown={onClose} onLayout={relayout} />
      <div ref={menu} onLayout={relayout} className={`absolute flex max-h-[360px] flex-col overflow-y-auto border-line p-1 ${POPOVER_FRAME} ${className ?? ""}`}
        style={position ? { left: position.x, top: position.y } : { left: point.x, top: point.y, opacity: 0, pointerEvents: "none" }}>
        {children}
      </div>
    </>,
  );
}

export { IconButton, MenuRow };

// `view`: the window that asked (null: the main one)
type Confirm = { message: string; label: string; view: string | null; details?: ReactNode; respond: (confirmed: boolean) => void };
const queue: Confirm[] = [];
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listen) => listen());
const subscribe = (listen: () => void) => {
  listeners.add(listen);
  return () => { listeners.delete(listen); };
};
export function appConfirm(message: string, label: string, view: string | null = null, details?: ReactNode) {
  return new Promise<boolean>((resolve) => {
    queue.push({ message, label, view, details, respond: resolve });
    notify();
  });
}

// the next confirmation asked in the window this renders in
export function TerminalConfirmation() {
  const view = useView();
  const request = useSyncExternalStore(subscribe, () => queue[0]);
  if (!request || request.view !== view) return null;
  const respond = (confirmed: boolean) => {
    if (queue[0] !== request) return;
    queue.shift();
    request.respond(confirmed);
    notify();
  };
  return <ConfirmDialog message={request.message} action={request.label} details={request.details} onDone={respond} />;
}
