// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { useState, type ReactNode } from "react";
import { Check, ChevronDown, Database, X } from "lucide-react";
import { Modal as AppModal } from "../modals/modal-ui";

export const control = "flex shrink-0 flex-row items-center gap-1.5 rounded px-2 py-1 text-xs text-ink-muted hover:bg-active-row hover:text-ink disabled:opacity-40";
export const field = "w-full min-w-0 rounded-md border border-chipline bg-panel px-2 py-1.5 text-xs text-ink focus:border-copper";
export const primary = "shrink-0 rounded-md bg-copper px-3 py-1.5 text-xs text-copper-ink disabled:opacity-40";
export const caption = "text-[11px] font-medium text-ink-muted";

export const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

export async function checked(response: Response) {
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(body?.error ?? `HTTP ${response.status}`);
  }
}

export const imageIcon = (icon?: string | null): icon is string => !!icon && /^(?:data:image\/|https?:\/\/|\/api\/assets\/)/i.test(icon);

export function DbIcon({ icon, size = 14 }: { icon?: string | null; size?: number }) {
  if (imageIcon(icon)) {
    return <img src={icon} className="shrink-0 rounded object-contain" style={{ width: size, height: size }} />;
  }
  return icon ? <span className="shrink-0" style={{ fontSize: size }}>{icon}</span>
    : <Database size={size} className="shrink-0 text-ink-muted" />;
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return <div className="flex min-w-0 shrink-0 flex-col gap-1"><span className={caption}>{label}</span>{children}</div>;
}

export type Choice = { id: string; label: string; color?: string };

export function Choices({ label, value, items, onChange }: {
  label: string; value: string; items: Choice[]; onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const current = items.find(({ id }) => id === value);
  return (
    <div className="flex min-w-0 shrink-0 flex-col">
      <button className={`flex flex-row items-center justify-between gap-2 text-left ${field}`}
        aria-label={label} aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="min-w-0 truncate">{current?.label ?? label}</span>
        <ChevronDown size={12} className="shrink-0 text-ink-muted" />
      </button>
      {open && <div className="flex max-h-40 flex-col overflow-y-auto rounded-b-md border border-chipline bg-well p-1">
        {items.map(({ id, label, color }) => (
          <button key={id} className={`${control} w-full justify-between text-left`} onClick={() => { onChange(id); setOpen(false); }}>
            <span className="flex min-w-0 flex-1 flex-row items-center gap-1.5">
              {color && <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: color }} />}
              <span className="min-w-0 truncate text-ink">{label}</span>
            </span>
            {id === value && <Check size={12} className="text-copper" />}
          </button>
        ))}
        {!items.length && <span className="p-1 text-xs text-ink-muted">No options</span>}
      </div>}
    </div>
  );
}

export function Toggle({ label, value, onChange }: { label: string; value: boolean; onChange: (value: boolean) => void }) {
  return (
    <button className={`${control} self-start`} aria-pressed={value} onClick={() => onChange(!value)}>
      <span className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${value ? "border-copper bg-copper text-copper-ink" : "border-chipline"}`}>
        {value && <Check size={12} />}
      </span>
      {label}
    </button>
  );
}

export function Modal({ title, id, onClose, children }: {
  title: string; id?: string; onClose: () => void; children: ReactNode;
}) {
  return <AppModal width={440} id={id} onClose={onClose}>
      <div className="flex shrink-0 flex-row items-center justify-between gap-2 border-b border-line-soft pb-2">
        <span className="min-w-0 truncate text-sm font-semibold text-ink">{title}</span>
        <button className={control} aria-label="Close" onClick={onClose}><X size={15} /></button>
      </div>
      {children}
    </AppModal>;
}
