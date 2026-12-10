import { useState, type ReactNode } from "react";

/** Wraps `children` and shows `text` in a small bubble below them while hovered (there are no native titles). */
export function Tip({ text, className = "", children }: { text: string; className?: string; children: ReactNode }) {
  const [hover, setHover] = useState(false);
  return (
    <span className={`relative flex shrink-0 ${className}`} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
      {children}
      {hover && (
        <span role="tooltip"
          className="pointer-events-none absolute left-0 top-full z-50 mt-1.5 whitespace-nowrap rounded-md border border-line bg-panel px-2 py-1 text-[11.5px] font-medium text-ink shadow-lg">
          {text}
        </span>
      )}
    </span>
  );
}
