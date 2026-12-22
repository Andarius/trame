// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { Inbox, ListTree, Search, X } from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AccountDot } from "../agents/claude-accounts";
import { ElapsedAge } from "../agents/presence";
import { keysOf, pressed, showCombo, useKeymap } from "../app/keymap";
import { type HostRef, useView } from "../reconciler";
import { addKeyListener } from "../reconciler/services";
import { type AgentChoice, agentResults, inInbox, shortModel } from "./agent-inbox";
import { AgentIcon, SECTION_LABEL } from "./controls";

const labels = {
  waiting: "Needs you", failed: "Failed", finished: "New reply", working: "Working", idle: "Idle", done: "Done", asleep: "Not resumed",
};
const tones = {
  waiting: "text-wait", failed: "text-blocked", finished: "text-copper", working: "text-live",
  idle: "text-ink-muted", done: "text-ink-muted", asleep: "text-ink-muted",
};
const mode = "flex min-w-0 flex-1 flex-row items-center justify-center gap-1.5 rounded border px-1 py-1 text-[11.5px] font-medium";
const chosen = "border-copper/40 bg-copper/[0.12] text-ink";
const normal = "border-transparent text-ink-muted hover:text-ink";
export const selectedAgentRow = "border-copper/50 bg-copper/[0.12] text-ink";
export const selectionBar = "absolute bottom-1 left-0 top-1 w-[3px] rounded-full bg-copper";

export function AgentHeading({ title, harness, icon, account, hint, tail }: {
  title: string; harness: string; icon?: string | null; account?: string; hint?: string; tail: ReactNode;
}) {
  return (
    <span className="flex w-full flex-row items-center gap-1.5" title={hint}>
      <AccountDot dir={account}><AgentIcon a={{ harness, icon: icon ?? null }} size={13} /></AccountDot>
      <span className="min-w-0 flex-1 truncate font-medium text-ink">{title}</span>
      {tail}
    </span>
  );
}

export function AgentList({ items, children }: { items: AgentChoice[]; children: ReactNode }) {
  const view = useView();
  const keys = useKeymap();
  const shortcut = keysOf("term.findAgent", keys).map((k) => showCombo(k)).join(", ");
  const [inbox, setInbox] = useState(false);
  const [query, setQuery] = useState<string | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const active = useRef<HostRef>(null);
  const searching = query !== null;
  const pending = items.filter(inInbox);
  const results = inbox || searching ? agentResults(inbox ? pending : items, query?.trim() ?? "") : [];
  const targets = results.filter((r) => r.open);
  const current = searching ? targets.find((r) => r.key === cursor) ?? targets[0] : undefined;
  const search = (value: string | null) => {
    setQuery(value);
    setCursor(null);
  };
  useEffect(() => addKeyListener(view, (e: KeyboardEvent) => {
    if (e.defaultPrevented || !pressed("term.findAgent", e)) return;
    e.preventDefault();
    search(searching ? null : "");
  }), [view, searching]);
  useLayoutEffect(() => { active.current?.scrollIntoView(); }, [current?.key]);
  const pick = (item: AgentChoice) => {
    if (searching) search(null);
    item.open?.();
  };

  return (
    <>
      <div className="flex shrink-0 flex-row items-center gap-1.5 px-1">
        <div className="flex min-w-0 flex-1 flex-row gap-0.5 rounded-md bg-well p-0.5">
          <button type="button" id="agents-all" aria-pressed={!inbox} onClick={() => { setInbox(false); search(null); }}
            className={`${mode} ${inbox ? normal : chosen}`}>
            <ListTree size={13} /> All <span className="tabular-nums text-ink-muted">{items.length}</span>
          </button>
          <button type="button" id="agents-inbox" aria-pressed={inbox} onClick={() => { setInbox(true); search(null); }}
            title="Pending requests, failed runs and unseen terminal replies"
            className={`${mode} ${inbox ? chosen : normal}`}>
            <Inbox size={13} /> Inbox
            <span className={`tabular-nums ${pending.length ? "text-wait" : "text-ink-muted"}`}>{pending.length}</span>
          </button>
        </div>
        <button type="button" id="agents-search" aria-label="Find an agent" aria-pressed={searching}
          title={`Find an agent${shortcut ? ` (${shortcut})` : ""}`} onClick={() => search(searching ? null : "")}
          className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md hover:bg-active-row ${searching ? "text-copper" : "text-ink-muted hover:text-ink"}`}>
          {searching ? <X size={14} /> : <Search size={14} />}
        </button>
      </div>
      {searching && (
        <input id="agents-query" autoFocus aria-label="Search agents" placeholder={inbox ? "Search inbox…" : "Agent, project, model, question…"}
          value={query} onChange={(e) => search(e.target.value)}
          className="mx-1 shrink-0 rounded-md border border-line bg-transparent px-2 py-1 text-[12px] text-ink focus:border-copper"
          onKeyDown={(e) => {
            if (e.key === "Escape") search(null);
            else if (e.key === "Enter") {
              if (current) pick(current);
            } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              const step = e.key === "ArrowDown" ? 1 : -1;
              if (current) setCursor(targets[(targets.indexOf(current) + step + targets.length) % targets.length].key);
            } else return;
            e.preventDefault();
            e.stopPropagation();
          }} />
      )}
      {/* Keep the grouped list mounted so its scroll position, folds and Recent query survive. */}
      <div className={inbox || searching ? "hidden" : "flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto"}>{children}</div>
      {(inbox || searching) && (
        <div id="agent-results" className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto">
          {!results.length && (
            <div className="flex flex-col items-center gap-2 px-3 py-6 text-center text-[12px] text-ink-muted">
              {query?.trim() ? "No matching agents" : inbox ? "You’re all caught up" : "No agents in this window"}
              <button type="button" className="text-copper hover:text-ink" onClick={() => { setInbox(false); search(null); }}>Show all</button>
            </div>
          )}
          {results.map((a, i) => {
            const focused = a === current;
            const detail = a.detail || labels[a.state];
            const meta = [a.location, shortModel(a.model)].filter(Boolean).join(" · ");
            return (
              <div key={a.key} className="flex shrink-0 flex-col">
                {inbox && results[i - 1]?.state !== a.state && (
                  <span className={`px-2 pb-1 ${i ? "pt-3" : "pt-1"} ${SECTION_LABEL}`}>
                    {a.state === "finished" ? "NEW REPLIES" : labels[a.state].toUpperCase()}
                  </span>
                )}
                <button type="button" id={`agent-result-${a.key}`} ref={focused ? active : undefined}
                  title={[a.title, detail, meta, !a.open && "No linked card on this device"].filter(Boolean).join("\n")}
                  disabled={!a.open} onClick={() => pick(a)}
                  aria-pressed={a.selected}
                  className={`relative flex flex-col gap-0.5 rounded-md border px-2 py-1.5 text-left text-[12px] ${a.selected ? selectedAgentRow : focused ? "border-chipline bg-active-row" : "border-transparent hover:bg-hover"}`}>
                  {a.selected && <span className={selectionBar} />}
                  <AgentHeading title={a.title} harness={a.harness} icon={a.icon} account={a.account}
                    tail={focused ? <span className="text-copper">↵</span> : !!a.since && <span className="shrink-0 text-[10px] tabular-nums text-ink-muted"><ElapsedAge since={a.since} /></span>} />
                  <span className={`w-full pl-5 text-[11.5px] ${a.state === "waiting" ? "line-clamp-2" : "truncate"} ${tones[a.state]}`}>{detail}</span>
                  {meta && <span className="w-full truncate pl-5 text-[10.5px] text-ink-muted">{meta}</span>}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
