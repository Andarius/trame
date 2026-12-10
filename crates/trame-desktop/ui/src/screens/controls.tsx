import { useEffect, useRef, useState, type ReactNode, type Dispatch, type SetStateAction } from "react";
import { Bookmark, FileText, Ticket } from "lucide-react";
import { createPortal } from "../reconciler";

export const SECTION_LABEL = "text-[10px] font-medium tracking-[0.7px] text-ink-muted";
export function timeAgo(iso: string): string {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 90) return "now";
  const m = s / 60, h = m / 60, d = h / 24;
  if (m < 60) return `${Math.floor(m)}m ago`;
  if (h < 24) return `${Math.floor(h)}h ago`;
  if (d < 2) return "yesterday";
  if (d < 7) return `${Math.floor(d)}d ago`;
  return `${Math.floor(d / 7)}w ago`;
}

export function usePreference<T>(
  key: string,
  initial: T,
  decode: (saved: string) => T,
  encode: (value: T) => string = String,
): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState(() => {
    try {
      const saved = localStorage.getItem(key);
      return saved === null ? initial : decode(saved);
    } catch {
      return initial;
    }
  });
  useEffect(() => {
    localStorage.setItem(key, encode(value));
  }, [key, value, encode]);
  return [value, setValue];
}

import { ConfirmDialog } from "../ui/ui";
export { SegToggle } from "../ui/ui";

export function EmptyState({ children, className = "py-1", page, block }: { children: ReactNode; className?: string; page?: boolean; block?: boolean }) {
  if (page) return <span className="p-6 text-ink-muted">{children}</span>;
  if (block) return <span className={`${className} text-ink-faint`}>{children}</span>;
  return <span className={`${className} text-[11px] text-ink-faint`}>{children}</span>;
}

// the page kinds' default glyphs, drawn as icons like the web app does
const KIND_ICONS = { ticket: [Ticket, "text-copper"], "◇": [Bookmark, "text-active"], "□": [FileText, ""] } as const;

// ◎ project; a page whose marks give it a role (a mirrored ticket, a linked story) shows that role
export const pageGlyph = (kind: string, role?: string | null) =>
  kind === "project" ? "◎" : role === "ticket" ? "ticket" : kind === "story" || role === "linked-story" ? "◇" : "□";

export function EntityIcon({
  icon,
  fallback = "◎",
  size = 14,
  className,
}: {
  icon?: string | null;
  fallback?: string;
  size?: number;
  className?: string;
}) {
  const glyph = icon || fallback;
  if ((!icon || icon in KIND_ICONS) && glyph in KIND_ICONS) {
    const [Kind, tint] = KIND_ICONS[glyph as keyof typeof KIND_ICONS];
    return <Kind size={size} className={`shrink-0 ${tint} ${className ?? ""}`.trim()} />;
  }
  if (icon?.startsWith("data:image/") || icon?.startsWith("https://"))
    return <img src={icon} style={{ width: size, height: size }} />;
  return (
    <span className={`shrink-0 ${className ?? ""}`.trim()} style={{ fontSize: size }}>
      {glyph}
    </span>
  );
}

// a section heading that folds its rows; the caret shows on hover, or always while folded
export function FoldLabel({ folded, onToggle, children }: { folded: boolean; onToggle: () => void; children: ReactNode }) {
  return (
    <button type="button" aria-expanded={!folded} onClick={onToggle}
      className="group/fold flex flex-row items-center gap-1 text-left hover:text-ink-soft">
      <span>{children}</span>
      <span aria-hidden="true" className={`text-[10px] leading-none ${folded ? "" : "opacity-0 group-hover/fold:opacity-100"}`}>{folded ? "▸" : "▾"}</span>
    </button>
  );
}

export const SET_CODEC = {
  decode: (saved: string) => new Set<string>(JSON.parse(saved) as string[]),
  encode: (value: Set<string>) => JSON.stringify([...value]),
};
export const useFold = (id: string) => usePreference(`trame:fold:${id}`, false, (saved) => saved === "true");

export function useConfirmation() {
  const [dialog, setDialog] = useState<{ message: string; action: string } | null>(null);
  const resolve = useRef<(ok: boolean) => void>(undefined);
  const finish = (ok: boolean) => {
    resolve.current?.(ok);
    resolve.current = undefined;
    setDialog(null);
  };
  useEffect(() => () => resolve.current?.(false), []);
  const confirm = (message: string, action: string) =>
    new Promise<boolean>((done) => {
      resolve.current?.(false);
      resolve.current = done;
      setDialog({ message, action });
    });
  const overlay = dialog && <ConfirmDialog message={dialog.message} action={dialog.action} onDone={finish} />;
  return { confirm, overlay };
}
