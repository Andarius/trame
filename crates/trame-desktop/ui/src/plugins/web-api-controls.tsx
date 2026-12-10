import type { ReactNode } from "react";
import { Bookmark, FileText, Ticket } from "lucide-react";
import { clientColor } from "../components/client-color";
import type { JSX } from "../reconciler/jsx-runtime";
import { statusColor } from "./web-api-state";

export const SECTION_LABEL = "text-[10.5px] font-medium tracking-[0.8px] text-ink-muted/70";
export { Button, IconButton, MenuRow, MENU_LABEL } from "../ui/ui";
export const FIELD_LABEL = "text-[10px] font-medium tracking-[0.8px] text-ink-muted/70";

function inputStyle(mono?: boolean) {
  return `w-full rounded-md border border-chipline bg-transparent px-2.5 py-1.5 text-ink placeholder:text-ink-faint hover:border-ink-faint/60 focus:border-copper/60 disabled:opacity-40 ${mono ? "font-mono text-xs" : "text-[12.5px]"}`;
}

export function TextInput({ mono, className = "", ...props }: JSX.IntrinsicElements["input"] & { mono?: boolean }) {
  return <input {...props} className={`${inputStyle(mono)} ${className}`} />;
}

export function TextArea({ mono, className = "", ...props }: JSX.IntrinsicElements["textarea"] & { mono?: boolean }) {
  return <textarea {...props} className={`${inputStyle(mono)} ${className}`} />;
}

export function Field({ label, hint, group, children, className = "" }: {
  label: string; hint?: ReactNode; group?: boolean; children: ReactNode; className?: string;
}) {
  return (
    <div role={group ? "group" : undefined} aria-label={label} className={`flex flex-col gap-1 ${className}`}>
      <div className="flex flex-row items-baseline justify-between">
        <span className={FIELD_LABEL}>{label}</span>
        {hint && <span className="text-[10.5px] text-ink-faint">{hint}</span>}
      </div>
      {children}
    </div>
  );
}

export function FieldRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-row items-center gap-3 py-1.5">
      <span className="w-[96px] shrink-0 text-[11.5px] text-ink-muted">{label}</span>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

export function ErrorNote({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <div className={`rounded-md bg-blocked/10 px-2.5 py-1.5 text-[11.5px] text-blocked ${className}`}>{children}</div>;
}

export function EmptyState({ children, className = "py-1", page, block }: {
  children: ReactNode; className?: string; page?: boolean; block?: boolean;
}) {
  if (page) return <div className="p-6 text-ink-muted">{children}</div>;
  if (block) return <div className={`text-ink-muted/60 ${className}`}>{children}</div>;
  return <span className={`text-[11px] text-ink-muted/60 ${className}`}>{children}</span>;
}

export function EntityIcon({ icon, fallback, className = "", size = 15 }: {
  icon?: string | null; fallback?: string; className?: string; size?: number;
}) {
  const glyph = icon || fallback;
  const iconClass = `shrink-0 ${className}`;
  if (glyph === "ticket") return <Ticket size={size} className={`text-copper ${iconClass}`} />;
  if (glyph === "◇") return <Bookmark size={size} className={`text-active ${iconClass}`} />;
  if (glyph === "□") return <FileText size={size} className={iconClass} />;
  if (icon && /^(https?:|data:)/.test(icon)) {
    return <img src={icon} alt="" width={size} height={size} className={`rounded-[3px] object-contain ${iconClass}`} />;
  }
  return glyph ? <span className={iconClass}>{glyph}</span> : null;
}

export function StatusDot({ status, size = 8 }: { status: string; size?: number }) {
  return <span className="shrink-0 rounded-full" style={{ width: size, height: size, backgroundColor: statusColor(status) }} />;
}

export function SelectChip({ name, color }: { name: string; color?: string | null }) {
  const hue = clientColor(name, color);
  return <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px]" style={{ backgroundColor: `${hue}24` }}>{name}</span>;
}

export function timeAgo(iso: string): string {
  const seconds = (Date.now() - Date.parse(iso)) / 1000;
  if (seconds < 90) return "now";
  const minutes = seconds / 60;
  const hours = minutes / 60;
  const days = hours / 24;
  if (minutes < 60) return `${minutes | 0}m ago`;
  if (hours < 24) return `${hours | 0}h ago`;
  if (days < 2) return "yesterday";
  if (days < 7) return `${days | 0}d ago`;
  return `${(days / 7) | 0}w ago`;
}
