// Shared bits of the Insights → Time views: colours, formats, panels, tiles and tab bars.
import type { ReactNode } from "react";
import { SegToggle } from "../../ui/ui";
import { HOUR, MINUTE, type Kind } from "./model";

export { CanvasPlot, ChartTooltip, Legend, chartColor, shortLabel } from "../../charts/CanvasPlot";
export type { CanvasShape } from "../../reconciler/canvas";

// one palette for both views: the main story, the three kinds, parallel work
export const TONE = { gen: "chart-1", focus: "chart-3", demand: "chart-4", untagged: "ink-faint", overlap: "chart-7", total: "ink-muted" } as const;
export const KIND_LABEL: Record<Kind, string> = { focus: "Focus", demand: "Demand", untagged: "Untagged" };
export const kindTone = (kind: Kind, main = false) => main ? TONE.gen : TONE[kind];
export const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 2 });
// "24.6h"
export const fmtH = (ms: number) => `${(ms / HOUR).toFixed(ms / HOUR >= 100 ? 0 : 1)}h`;
// "1h 14m", "42m"
export const fmtDur = (ms: number) => {
  const m = Math.round(ms / MINUTE);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60 ? ` ${String(m % 60).padStart(2, "0")}m` : ""}`;
};
export const fmtTok = (n: number) => n < 1000 ? String(Math.round(n)) : compact.format(n);
export const fmtPct = (x: number | null, digits = 1) => x === null || !Number.isFinite(x) ? "—" : `${(x * 100).toFixed(digits)}%`;
export const fmtClock = (min: number) => `${String(Math.floor(min / 60) % 24).padStart(2, "0")}:${String(Math.floor(min % 60)).padStart(2, "0")}`;
export const fmtTime = (t: number) => fmtClock(new Date(t).getHours() * 60 + new Date(t).getMinutes());
// "3 Nov", "Mon 3 Nov"
export const fmtDay = (day: string, weekday = false) =>
  new Date(`${day}T00:00:00`).toLocaleDateString(undefined, { day: "numeric", month: "short", ...(weekday ? { weekday: "short" } : {}) });

export const PANEL = "flex min-w-0 flex-col gap-3 rounded-xl border border-line bg-panel p-4";
export const LABEL = "text-[10.5px] font-medium tracking-[0.8px] text-ink-muted/70";

export function Panel({ title, note, actions, children, className = "" }: { title: string; note?: string; actions?: ReactNode; children: ReactNode; className?: string }) {
  return <div className={`${PANEL} ${className}`}>
    <div className="flex flex-row flex-wrap items-start justify-between gap-2">
      <div className="flex min-w-0 flex-col gap-0.5"><span className="text-sm font-semibold">{title}</span>{note && <span className="text-[11px] text-ink-muted">{note}</span>}</div>
      {actions && <div className="flex flex-row flex-wrap items-center gap-2">{actions}</div>}
    </div>
    {children}
  </div>;
}

export function Note({ children }: { children: ReactNode }) {
  return <span className="text-[11px] text-ink-faint">{children}</span>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <span className="py-1 text-sm text-ink-muted/60">{children}</span>;
}

// a big number with a label and a line of context
export function Kpi({ label, value, note, tone, hint }: { label: string; value: ReactNode; note?: ReactNode; tone?: string; hint?: string }) {
  return <div className={`${PANEL} gap-1.5`} title={hint}>
    <span className={LABEL}>{label.toUpperCase()}</span>
    <span className="text-[24px] font-semibold leading-[30px]" style={tone ? { color: tone } : undefined}>{value}</span>
    {note && <span className="text-[11px] leading-[15px] text-ink-faint">{note}</span>}
  </div>;
}

// a sub-view's question and its one-line answer
export function Question({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="flex flex-col gap-1">
    <span className="text-[19px] font-semibold">{title}</span>
    {children && <span className="text-[12.5px] text-ink-soft">{children}</span>}
  </div>;
}

export function Seg<T extends string>({ options, value, onChange }: { options: { value: T; label: string; id?: string }[]; value: T; onChange: (v: T) => void }) {
  return <SegToggle options={options} value={value} onChange={onChange} />;
}

// underlined tab bar for the five sub-views of each Time view
export function TabBar<T extends string>({ tabs, value, onChange }: { tabs: { value: T; label: string }[]; value: T; onChange: (v: T) => void }) {
  return <div role="tablist" className="flex flex-row flex-wrap gap-1 border-b border-line">
    {tabs.map((t) => <button key={t.value} id={`time-tab-${t.value}`} type="button" role="tab" aria-selected={t.value === value} onClick={() => onChange(t.value)}
      className={`-mb-px border-b-2 px-3 py-2 text-[12.5px] ${t.value === value ? "border-ink font-medium text-ink" : "border-transparent text-ink-muted hover:text-ink-soft"}`}>{t.label}</button>)}
  </div>;
}

// a horizontal bar, 0..1 of the track
export function Bar({ ratio, color = TONE.total, height = "h-2" }: { ratio: number; color?: string; height?: string }) {
  return <div className={`flex ${height} min-w-[14px] flex-1 flex-row overflow-hidden rounded-full bg-hover`}>
    <div className="h-full rounded-full" style={{ width: `${Math.max(0, Math.min(1, ratio)) * 100}%`, backgroundColor: color }} />
  </div>;
}

// a horizontal bar of parts, each a share of `scale`
export function Stack({ parts, scale, height = "h-2.5" }: { parts: { value: number; color: string }[]; scale: number; height?: string }) {
  return <div className={`flex ${height} min-w-[14px] flex-1 flex-row overflow-hidden rounded-full bg-hover`}>
    {parts.map((p, i) => p.value > 0 && <div key={i} className="h-full" style={{ width: `${(p.value / (scale || 1)) * 100}%`, backgroundColor: p.color }} />)}
  </div>;
}

export function Dot({ color }: { color: string }) {
  return <div className="size-2 shrink-0 rounded-full" style={{ backgroundColor: color }} />;
}

export function Chip({ children, color }: { children: ReactNode; color?: string }) {
  return <span className="shrink-0 rounded-full border border-chipline px-1.5 py-px text-[10.5px] text-ink-muted" style={color ? { color, borderColor: color } : undefined}>{children}</span>;
}

// n columns on wide screens, one column otherwise
export function Cols({ wide, ratios, children }: { wide: boolean; ratios?: number[]; children: ReactNode[] }) {
  return <div className={`flex ${wide ? "flex-row" : "flex-col"} gap-3`}>
    {children.map((child, i) => <div key={i} className="flex min-w-0 flex-col" style={wide ? { flexGrow: ratios?.[i] ?? 1, flexBasis: 0 } : undefined}>{child}</div>)}
  </div>;
}

export function KpiRow({ wide, children }: { wide: boolean; children: ReactNode }) {
  return <div className={`grid gap-3 ${wide ? "grid-cols-4" : "grid-cols-2"}`}>{children}</div>;
}

// the props every Time view gets
export type ViewProps = {
  model: import("./model").TimeModel;
  wide: boolean; // ≥ 850 px: panels side by side
  onOpenSession: (id: string) => void; // open a card
  mainTitle: string; // short name of the main story, for labels
};
