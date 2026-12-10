// Adapted from Trame app/web/src/ui/ui.tsx at v0.37.0 (licenses/trame-MIT.txt).
import { Children, useEffect, type ReactNode } from "react";
import { createPortal } from "../reconciler";
import type { JSX } from "../reconciler/jsx-runtime";

type ButtonProps = JSX.IntrinsicElements["button"];

// 412 MB, 1.2 GB
export const fmtMem = (bytes: number) => bytes < 1e9 ? `${Math.round(bytes / 1e6)} MB` : `${(bytes / 1e9).toFixed(1)} GB`;

export const MENU_LABEL = "text-[9.5px] font-medium tracking-[0.8px] text-ink-muted/70";

// a floating panel's frame (popover menus, hover cards); the border colour is the caller's
export const POPOVER_FRAME = "rounded-lg border bg-panel-modal shadow-2xl shadow-black/60";

// keyboard focus ring shared by every control
export const FOCUS_RING = "focus-visible:ring-2 focus-visible:ring-copper";

export function IconButton({ tone, className = "", ...props }: { tone?: "close" | "danger" } & ButtonProps) {
  const color = tone === "danger"
    ? "rounded text-ink-muted hover:bg-blocked/15 hover:text-blocked"
    : tone === "close"
    ? "rounded text-ink-muted hover:bg-hover hover:text-ink"
    : "";
  return <button type="button" {...props} className={`${color} ${FOCUS_RING} disabled:opacity-40 ${className}`.trim()} />;
}

// primary: the one action of a form; outline: a secondary one; chip: a compact pill; ghost: toolbar text;
// danger: a destructive action; link: inline text
const BUTTON = {
  primary: "rounded-md bg-copper font-medium text-copper-ink hover:brightness-110",
  outline: "rounded-md border border-chipline text-ink-soft hover:bg-hover hover:text-ink",
  chip: "rounded-full border border-chipline bg-panel text-ink-soft hover:border-copper hover:text-copper",
  ghost: "rounded-md text-ink-muted hover:bg-hover hover:text-ink",
  danger: "rounded-md border border-blocked/35 bg-blocked/10 text-blocked hover:bg-blocked/20",
  link: "font-medium text-copper hover:underline",
};
// sm 24px, md 28px, lg 32px; icons go first or last among the children
const BUTTON_SIZE = { sm: "h-6 px-2 text-[11px]", md: "h-7 px-3 text-[12px]", lg: "h-8 px-3.5 text-[12.5px]" };
export function Button(
  { variant = "outline", size = "md", className = "", ...props }:
    & { variant?: keyof typeof BUTTON; size?: keyof typeof BUTTON_SIZE }
    & ButtonProps,
) {
  const box = variant === "link" ? "text-[11.5px]" : `${BUTTON_SIZE[size]} shrink-0 justify-center`;
  return (
    <button
      type="button"
      {...props}
      className={`flex flex-row items-center gap-1.5 whitespace-nowrap ${BUTTON[variant]} ${box} ${FOCUS_RING} disabled:pointer-events-none disabled:opacity-40 ${className}`
        .trim()}
    />
  );
}

// one segmented control: a neutral track, the current option raised; `fill` stretches the options across the width
export function SegToggle<T extends string>({ options, value, onChange, size = "sm", fill, className = "" }: {
  options: { value: T; label: ReactNode; id?: string }[];
  value: T;
  onChange: (v: T) => void;
  size?: "sm" | "md";
  fill?: boolean;
  className?: string;
}) {
  const text = size === "md" ? "px-2.5 py-[3px] text-[12px]" : "px-2 py-[2px] text-[11px]";
  return (
    <div role="group" className={`flex shrink-0 flex-row ${fill ? "" : "self-start"} gap-0.5 rounded-[7px] bg-panel p-[3px] ${fill ? "w-full" : ""} ${className}`.trim()}>
      {options.map((o) => (
        <button
          key={o.value}
          id={o.id}
          type="button"
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
          className={`${fill ? "flex-1" : ""} flex flex-row items-center justify-center whitespace-nowrap rounded-[5px] ${text} ${FOCUS_RING} ${
            value === o.value ? "bg-tab-active font-medium text-ink" : "text-ink-muted hover:text-ink-soft"
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

// full-width row of a popover menu; active reads as selected (ink text)
export function MenuRow({ dense, active, className = "", ...props }: ButtonProps & { dense?: boolean; active?: boolean }) {
  return (
    <button
      type="button"
      {...props}
      className={`flex w-full flex-row items-center gap-2 rounded-md px-2 ${dense ? "py-1" : "py-1.5"} text-left text-xs hover:bg-panel ${FOCUS_RING} ${active ? "text-ink" : "text-ink-soft"} ${className}`}
    />
  );
}

// a small bordered mono label (a state, a flag, a count, a key); fill tints its background
const PILL_TONE = {
  plain: ["border-line text-ink-muted", "bg-hover"],
  copper: ["border-copper/50 text-copper", "bg-copper/10"],
  live: ["border-live/40 text-live", "bg-live/10"],
  wait: ["border-wait/45 text-wait", "bg-wait/10"],
  bad: ["border-blocked/50 text-blocked", "bg-blocked/10"],
};
export function Pill({ tone = "plain", fill, className = "", ...props }: {
  tone?: keyof typeof PILL_TONE;
  fill?: boolean;
} & JSX.IntrinsicElements["span"]) {
  const [line, bg] = PILL_TONE[tone];
  return <span {...props} className={`whitespace-nowrap rounded border px-1 font-mono text-[10px] leading-4 ${line} ${fill ? bg : ""} ${className}`.trim()} />;
}

// a count on the corner of an icon button; md for the rail's 36px buttons, sm for 28px ones; tone sets its colours
const COUNT_SIZE = { md: "min-w-[15px] px-1 text-[9px] leading-[15px]", sm: "min-w-[12px] px-[3px] text-[8.5px] leading-[12px]" };
export function CountBadge({ n, tone = "bg-chipline text-ink-soft", size = "md" }: { n: number; tone?: string; size?: keyof typeof COUNT_SIZE }) {
  return (
    <span className={`absolute -right-0.5 -top-0.5 rounded-full text-center font-semibold ring-2 ring-sidebar ${COUNT_SIZE[size]} ${tone}`}>
      {n}
    </span>
  );
}

// the app's confirm dialog: top-anchored over a dimmed app, Enter confirms, Escape or a click outside cancels;
// `details` shows under the message, e.g. what the action takes
export function ConfirmDialog({ message, action, details, onDone }: {
  message: string;
  action: string;
  details?: ReactNode;
  onDone: (ok: boolean) => void;
}) {
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" && event.key !== "Enter") return;
      event.preventDefault();
      onDone(event.key === "Enter");
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onDone]);
  return createPortal(
    <div className="absolute inset-0 flex items-start justify-center pt-[216px]">
      <div className="absolute inset-0 bg-black/45" onMouseDown={() => onDone(false)} />
      <div role="dialog" className="relative flex w-[420px] max-w-[95%] flex-col gap-4 rounded-xl border border-overlay-border bg-panel-modal p-5 shadow-2xl shadow-black/50">
        <span className="whitespace-pre-wrap text-[13px] leading-relaxed text-ink">{message}</span>
        {details}
        <div className="flex flex-row items-center justify-end gap-2">
          <button type="button" id="confirm-cancel" className="rounded-md px-2.5 py-1.5 text-xs text-ink-muted hover:bg-hover hover:text-ink-soft" onClick={() => onDone(false)}>Cancel</button>
          <button type="button" id="confirm-accept" className="rounded-md bg-blocked px-3 py-1.5 text-[12.5px] font-medium text-[#1a0d0e] hover:brightness-110" onClick={() => onDone(true)}>{action}</button>
        </div>
      </div>
    </div>,
  );
}

// prose that wraps word by word: `code` spans become mono chips, elements (links) stay whole; the renderer has no inline text flow
export function Prose({ children, className = "" }: { children: ReactNode; className?: string }) {
  // a word touching a chip ("(", ")," …) stays glued to it, as inline text would
  const words: { node: ReactNode; glue: boolean }[] = [];
  Children.toArray(children).forEach((child, c) => {
    if (typeof child !== "string" && typeof child !== "number") return void words.push({ node: child, glue: false });
    String(child).split(/(`[^`]*`)/).forEach((part, i) => {
      if (i % 2) {
        words.push({ node: <span key={`${c}-${i}`} className="rounded bg-well px-1 font-mono text-[0.92em] text-ink-soft">{part.slice(1, -1)}</span>, glue: !!words.length && !/\s$/.test(String(child).split(/(`[^`]*`)/)[i - 1] ?? " ") });
        return;
      }
      const after = i > 0 && !/^\s/.test(part);
      part.split(/\s+/).filter(Boolean).forEach((word, j) => words.push({ node: <span key={`${c}-${i}-${j}`}>{word}</span>, glue: after && j === 0 }));
    });
  });
  const groups: ReactNode[][] = [];
  for (const { node, glue } of words) {
    if (glue && groups.length) groups[groups.length - 1].push(node);
    else groups.push([node]);
  }
  return <div className={`flex min-w-0 flex-row flex-wrap items-center gap-x-1 ${className}`.trim()}>
    {groups.map((group, i) => group.length === 1 ? group[0] : <span key={`g${i}`} className="flex flex-row items-center">{group}</span>)}
  </div>;
}
