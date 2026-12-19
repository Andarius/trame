// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/term/UsageBar.tsx (licenses/trame-MIT.txt).

import { useEffect, useRef, useState } from "react";
import { ChartNoAxesColumn, Monitor } from "lucide-react";
import type { HostRef } from "../reconciler";
import { UsageRing } from "../ui/icons";
import { AgentIcon, Popover } from "./controls";
import { termUsage, type UsageBar as Usage } from "./term-api";

const USAGE_POLL_MS = 60_000;

// a window's reset, as the day and hour it lands on
const resets = (at: number | null) =>
  at ? new Date(at * 1000).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" }) : "";
// time left before a reset: "4 d 19 h", "5 h 12 min", "8 min"
const resetsIn = (at: number | null) => {
  if (!at) return "";
  const min = Math.max(0, Math.round((at * 1000 - Date.now()) / 60_000));
  const d = Math.floor(min / 1440), h = Math.floor((min % 1440) / 60);
  return `resets in ${d ? `${d} d ${h} h` : h ? `${h} h ${min % 60} min` : `${min} min`}`;
};
// "glm" is an acronym; the others read as names
const toolName = (tool: string) => (tool === "glm" ? "GLM" : tool.charAt(0).toUpperCase() + tool.slice(1));
const tone = (used: number) => (used >= 95 ? "text-blocked" : used >= 80 ? "text-wait" : "text-ink-muted");

// the Terminals column's footer: each tool's most-used plan window, this host and the others syncing with it
export function UsageBar() {
  const [bar, setBar] = useState<Usage | null>(null);
  const [open, setOpen] = useState<{ x: number; y: number } | null>(null);
  const anchor = useRef<HostRef>(null);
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
        <button
          ref={anchor}
          type="button"
          id="usage-open"
          title="usage limits"
          className="-mx-1 flex flex-row flex-wrap items-center gap-x-3 gap-y-1 rounded-md px-1 py-0.5 text-left hover:bg-hover"
          onClick={() => {
            const b = anchor.current?.getBoundingClientRect();
            setOpen(b ? { x: b.left, y: b.top } : { x: 0, y: 0 });
          }}
        >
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
                <UsageRing pct={top.used} size={11} className={tone(top.used)} />
                <span className={`tabular-nums ${tone(top.used)}`}>{Math.round(top.used)}%</span>
              </span>
            );
          })}
        </button>
      )}
      {open && (
        <Popover point={open} onClose={() => setOpen(null)} className="w-[340px] p-1.5">
          <div className="flex flex-row items-center gap-2 px-1.5 pb-1 pt-0.5 text-[12px] text-ink">
            <ChartNoAxesColumn size={13} aria-hidden="true" />
            Usage limits
          </div>
          {bar.usage.map((u, i) => (
            <div key={`${u.tool}:${u.name ?? i}`} id={`usage-row-${i}`} className="flex min-w-0 flex-row items-center gap-2 rounded-md px-1.5 py-1 text-[12px] text-ink-soft">
              <UsageRing pct={u.used} size={13} className={tone(u.used)} />
              <AgentIcon a={{ harness: u.tool, icon: null }} />
              <span className="min-w-0 truncate" title={u.resets_at ? `resets ${resets(u.resets_at)}` : undefined}>
                {[`${toolName(u.tool)}${u.name ? ` ${u.name}` : ""}`, `${Math.round(u.used)}%`, resetsIn(u.resets_at)].filter(Boolean).join(" · ")}
              </span>
            </div>
          ))}
        </Popover>
      )}
      <div className="flex min-w-0 flex-row items-center gap-1.5" title={bar.hosts.length ? `also syncing: ${bar.hosts.join(", ")}` : "this machine"}>
        <Monitor size={12} className="shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate">{bar.host}</span>
        {bar.hosts.length > 0 && <span className="shrink-0 text-ink-faint">· {bar.hosts.length + 1} hosts</span>}
      </div>
    </div>
  );
}
