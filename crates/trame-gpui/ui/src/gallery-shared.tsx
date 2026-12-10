import type { ReactNode } from "react";

export const border = "rounded-lg border border-chipline dark:border-slate-600";
export const ring = "focus-visible:border-blue-600 focus-visible:ring-2 focus-visible:ring-blue-500";
export const panel = "bg-white dark:bg-slate-800";
export const field = `${border} ${panel} ${ring} px-3 py-2 focus:border-blue-600`;
export const button = `flex flex-row items-center justify-center gap-2 ${border} ${ring} ${panel} px-3 py-2 hover:bg-well dark:hover:bg-slate-700 active:bg-tab-active`;

export function Button({ children, ...props }: { children: ReactNode; id?: string; onClick?: () => void }) {
  return (
    <button className={button} {...props}>
      {children}
    </button>
  );
}
export function Title({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-3xl font-semibold tracking-tight">{title}</span>
      <span className="text-sm text-ink-muted dark:text-slate-300">{children}</span>
    </div>
  );
}

export const rowNames = [
  "Design review",
  "Release checklist",
  "Window geometry",
  "Keyboard mapping",
  "Field notes",
  "Session index",
];
