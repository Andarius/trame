// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/term/UsageBar.tsx (licenses/trame-MIT.txt).

import { useEffect, useState } from "react";
import { Monitor } from "lucide-react";
import { AgentIcon } from "./controls";
import { termUsage, type UsageBar as Usage } from "./term-api";

const USAGE_POLL_MS = 60_000;

// a window's reset, as the day and hour it lands on
const resets = (at: number | null) =>
  at ? new Date(at * 1000).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" }) : "";
const tone = (used: number) => (used >= 95 ? "text-blocked" : used >= 80 ? "text-wait" : "text-ink-muted");

// the Terminals column's footer: each tool's most-used plan window, this host and the others syncing with it
export function UsageBar() {
  const [bar, setBar] = useState<Usage | null>(null);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let last: string | undefined;
    const load = async () => {
      try {
        const next = await termUsage();
        if (!active) return;
        const key = JSON.stringify(next);
        if (key !== last) {
          last = key;
          setBar(next);
        }
      } catch {
        // Keep the last successful reading.
      } finally {
        if (active) timer = setTimeout(load, USAGE_POLL_MS);
      }
    };
    void load();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, []);
  if (!bar) return null;
  const tools = [...new Set(bar.usage.map((u) => u.tool))];
  return (
    <div id="terminal-usage" className="flex shrink-0 flex-col gap-1 border-t border-line px-5 py-2 text-[11.5px] text-ink-muted">
      {tools.length > 0 && (
        <div className="flex flex-row flex-wrap items-center gap-x-3 gap-y-1">
          {tools.map((tool) => {
            const rows = bar.usage.filter((u) => u.tool === tool);
            const top = rows.reduce((a, b) => (b.used > a.used ? b : a));
            return (
              <span
                key={tool}
                className="flex flex-row items-center gap-1.5"
                title={[tool, ...rows.map((u) => `${u.name ?? "usage"} ${Math.round(u.used)}%${u.resets_at ? `, resets ${resets(u.resets_at)}` : ""}`)].join("\n")}
              >
                <AgentIcon a={{ harness: tool, icon: null }} />
                <span className={`tabular-nums ${tone(top.used)}`}>{Math.round(top.used)}%</span>
              </span>
            );
          })}
        </div>
      )}
      <div className="flex min-w-0 flex-row items-center gap-1.5" title={bar.hosts.length ? `also syncing: ${bar.hosts.join(", ")}` : "this machine"}>
        <Monitor size={12} className="shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate">{bar.host}</span>
        {bar.hosts.length > 0 && <span className="shrink-0 text-ink-faint">· {bar.hosts.length + 1} hosts</span>}
      </div>
    </div>
  );
}
