// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { Check, Copy } from "lucide-react";
import { useEffect, useState } from "react";

/** Puts `text` on the clipboard and says so for a moment; `compact` keeps the icon alone. */
export function CopyButton({ text, id, compact = false, className = "" }: { text: string; id?: string; compact?: boolean; className?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "blocked">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const timer = setTimeout(() => setState("idle"), 1500);
    return () => clearTimeout(timer);
  }, [state]);
  const label = state === "copied" ? "Copied" : state === "blocked" ? "Clipboard unavailable" : "Copy";
  return (
    <button
      type="button" id={id} aria-label={label}
      className={`flex shrink-0 flex-row items-center gap-1 rounded px-1 py-0.5 text-[11px] text-ink-muted hover:bg-hover hover:text-ink ${className}`}
      onClick={(e) => {
        e.stopPropagation();
        void navigator.clipboard.writeText(text).then(() => setState("copied"), () => setState("blocked"));
      }}
    >
      {state === "copied" ? <Check size={12} className="shrink-0 text-active" /> : <Copy size={12} className="shrink-0" />}
      {(!compact || state === "blocked") && <span>{label}</span>}
    </button>
  );
}
