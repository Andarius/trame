// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { type ReactNode, useMemo, useRef, useState } from "react";
import { useAgentRuns } from "./agent-run";
import { type Bot, type BotEvent, botIncoming, type Decision, type EventSource, usePoll } from "./bot-api.ts";
import { Glyph, type Glyph as GlyphName } from "./bot-faces.tsx";
import { DECISIONS, type EventFilter, EVENT_SOURCES, eventState, eventTime, facetCounts, keepEvent } from "./bot-incoming.ts";
import { Button, ErrorNote, SECTION_LABEL } from "./bot-ui.tsx";
import { ProviderIcon } from "./BotTriggers.tsx";

const EVENT_SOURCE: Record<EventSource, { glyph: GlyphName; label: string }> = {
  slack: { glyph: "slack", label: "Slack" },
  webhook: { glyph: "hook", label: "Webhook" },
  hook: { glyph: "hook", label: "Hook URL" },
  schedule: { glyph: "clock", label: "Schedule" },
  app: { glyph: "hand", label: "Trame" },
};
const DECISION: Record<Decision, { glyph: GlyphName; tone: string; says: string }> = {
  started: { glyph: "play", tone: "border-live/35 bg-live/10 text-live", says: "A run started" },
  ignored: { glyph: "ignored", tone: "border-line bg-card text-ink-muted", says: "No run started (ignored)" },
  rejected: { glyph: "rejected", tone: "border-blocked/40 bg-blocked/10 text-blocked", says: "No run started (rejected)" },
  duplicate: { glyph: "duplicate", tone: "border-line bg-card text-ink-muted", says: "No run started (duplicate)" },
  skipped: { glyph: "skipped", tone: "border-wait/40 bg-wait/10 text-wait", says: "No run started (skipped)" },
};
const CARD = "rounded-xl border border-line bg-panel";
const TILE = "flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-md bg-active-row text-ink-soft";
// under this the filters sit above the stream, and an event's trace opens under its row
const WIDE = 1000;

function SourceIcon({ event }: { event: Pick<BotEvent, "source" | "provider"> }) {
  if (event.source === "webhook" && event.provider && event.provider !== "generic") {
    return <ProviderIcon provider={event.provider} size={14} />;
  }
  return <Glyph name={EVENT_SOURCE[event.source].glyph} className="h-3.5 w-3.5" />;
}

function Pill({ decision }: { decision: Decision }) {
  return (
    <span className={`flex shrink-0 flex-row items-center gap-1 rounded-full border px-2 py-px text-[10.5px] ${DECISION[decision].tone}`}>
      <Glyph name={DECISION[decision].glyph} className="h-2.5 w-2.5" />
      {decision}
    </span>
  );
}

function RailRow({ id, on, icon, label, count, onPick }: {
  id: string;
  on: boolean;
  icon?: ReactNode;
  label: string;
  count: number;
  onPick: () => void;
}) {
  return (
    <button
      id={id}
      type="button"
      aria-pressed={on}
      className={`flex w-full flex-row items-center gap-2 rounded-md px-2 py-[5px] text-left text-[12px] ${
        on ? "bg-active-row text-ink" : "text-ink-soft hover:bg-hover"
      }`}
      onClick={onPick}
    >
      <span className="flex w-3.5 shrink-0 justify-center">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <span className={`shrink-0 font-mono text-[10.5px] ${count ? "text-ink-muted" : "text-ink-faint"}`}>{count}</span>
    </button>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <span className={SECTION_LABEL}>{label}</span>
      {children}
    </div>
  );
}

// What happened to one event: where it came from, what it said, and its run or why there is none.
function Trace({ event, onOpenRun }: { event: BotEvent; onOpenRun: (run: string) => void }) {
  const open = useAgentRuns(true);
  const can = !!event.runId && (event.live || open.some((r) => r.id === event.runId));
  const source = EVENT_SOURCE[event.source];
  const started = event.decision === "started";
  const box = event.decision === "rejected" ? "border-blocked/40 bg-blocked/10" : "border-line bg-well";
  return (
    <div id="bot-incoming-trace" className={`${CARD} flex flex-col`}>
      <div className="flex flex-row items-center justify-between gap-2 border-b border-line px-3.5 py-[11px]">
        <span className="text-[12px] font-semibold text-ink">Event trace</span>
        <Pill decision={event.decision} />
      </div>
      <div className="flex flex-col gap-3.5 px-3.5 py-3.5">
        <Fact label="SOURCE">
          <div className="flex flex-row items-center gap-2">
            <span className={TILE}><SourceIcon event={event} /></span>
            <span className="flex min-w-0 flex-col">
              <span className="truncate text-[12.5px] text-ink">{source.label}</span>
              {event.origin && <span className="truncate text-[11px] text-ink-muted">{event.origin}</span>}
            </span>
          </div>
        </Fact>
        <div className="flex flex-row gap-3">
          <Fact label="FROM">
            <span className="truncate text-[12px] text-ink-soft">{event.sender || "unknown"}</span>
          </Fact>
          <Fact label="RECEIVED">
            <span className="font-mono text-[12px] text-ink-soft" title={event.receivedAt}>{eventTime(event.receivedAt)}</span>
          </Fact>
        </div>
        <Fact label="WHAT CAME IN">
          {event.said
            ? <div className="rounded-lg border border-line bg-well px-2.5 py-2 text-[12px] text-ink-soft">{event.said}</div>
            : <span className="text-[12px] italic text-ink-faint">Not kept.</span>}
        </Fact>
        <Fact label="OUTCOME">
          <div className={`flex flex-col gap-2 rounded-lg border px-2.5 py-2.5 ${box}`}>
            <div className="flex flex-row items-center gap-2">
              <span className={event.decision === "rejected" ? "text-blocked" : started ? "text-live" : "text-ink-muted"}>
                <Glyph name={DECISION[event.decision].glyph} />
              </span>
              <span className="min-w-0 flex-1 text-[12.5px] text-ink">
                {started ? `Run ${eventState(event)}` : DECISION[event.decision].says}
              </span>
            </div>
            {!started && event.reason && <span className="text-[12px] text-ink-soft">{event.reason}</span>}
            {event.runId && (
              <Button
                id="bot-incoming-open-run"
                variant="primary"
                className="self-start"
                disabled={!can}
                title={can ? "open this run" : "this run was closed; only its record stays"}
                onClick={() => onOpenRun(event.runId!)}
              >
                Open run →
              </Button>
            )}
          </div>
        </Fact>
        {event.warning && (
          <div id="bot-incoming-warning" className="flex flex-row gap-2 rounded-lg border border-wait/40 bg-wait/10 px-2.5 py-2">
            <span className="pt-0.5 text-wait"><Glyph name="warn" /></span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-[11px] font-semibold text-wait">Warning attached to run</span>
              <span className="text-[12px] text-ink-soft">{event.warning}</span>
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

// A bot's incoming log: every event that reached it, narrowed by decision and source, one traced at a time.
export function BotIncoming({ bot, onOpenRun, width }: { bot: Bot; onOpenRun: (run: string) => void; width: number }) {
  const log = usePoll(() => botIncoming(bot.id, 200), 5000, bot.id);
  const [filter, setFilter] = useState<EventFilter>({ decision: null, source: null });
  const [picked, setPicked] = useState<string | null>(null);
  // what was already there when the tab opened; later arrivals are marked new
  const before = useRef<Set<string> | null>(null);
  const events = log.data;
  if (events && !before.current) before.current = new Set(events.map((e) => e.id));
  const counts = useMemo(() => facetCounts(events ?? [], filter), [events, filter]);
  const shown = useMemo(() => (events ?? []).filter(keepEvent(filter)), [events, filter]);
  const wide = width >= WIDE;
  // beside the stream the newest is traced until another is picked; under a row, only a picked one
  const event = shown.find((e) => e.id === picked) ?? (wide ? shown[0] : null) ?? null;
  const rail = (
    <div className={`flex gap-3 ${wide ? "w-[200px] shrink-0 flex-col" : "flex-row"}`}>
      <div className={`${CARD} flex min-w-0 flex-col gap-0.5 p-2 ${wide ? "" : "flex-1"}`}>
        <span className={`${SECTION_LABEL} px-2 pb-1 pt-1`}>DECISION</span>
        <RailRow
          id="bot-incoming-decision-all"
          on={!filter.decision}
          label="All decisions"
          count={counts.allDecisions}
          onPick={() => setFilter({ ...filter, decision: null })}
        />
        {DECISIONS.map((d) => (
          <RailRow
            key={d}
            id={`bot-incoming-decision-${d}`}
            on={filter.decision === d}
            icon={<Glyph name={DECISION[d].glyph} />}
            label={d}
            count={counts.decisions[d]}
            onPick={() => setFilter({ ...filter, decision: filter.decision === d ? null : d })}
          />
        ))}
      </div>
      <div className={`${CARD} flex min-w-0 flex-col gap-0.5 p-2 ${wide ? "" : "flex-1"}`}>
        <span className={`${SECTION_LABEL} px-2 pb-1 pt-1`}>SOURCE</span>
        <RailRow
          id="bot-incoming-source-all"
          on={!filter.source}
          label="All sources"
          count={counts.allSources}
          onPick={() => setFilter({ ...filter, source: null })}
        />
        {EVENT_SOURCES.map((s) => (
          <RailRow
            key={s}
            id={`bot-incoming-source-${s}`}
            on={filter.source === s}
            icon={<Glyph name={EVENT_SOURCE[s].glyph} />}
            label={EVENT_SOURCE[s].label}
            count={counts.sources[s]}
            onPick={() => setFilter({ ...filter, source: filter.source === s ? null : s })}
          />
        ))}
      </div>
    </div>
  );
  const stream = (
    <div id="bot-incoming-stream" className={`${CARD} flex min-w-0 flex-1 flex-col self-start ${wide ? "" : "w-full"}`}>
      <div className="flex flex-row items-center justify-between gap-2 border-b border-line px-3.5 py-[11px]">
        <span className="flex flex-row items-center gap-2 text-[12px] font-semibold text-ink">
          <span className="h-[7px] w-[7px] shrink-0 rounded-full bg-live" />
          Live stream
        </span>
        <span className="text-[11px] text-ink-faint">newest first</span>
      </div>
      {log.error && !events && <div className="px-3.5 py-3"><ErrorNote>{log.error}</ErrorNote></div>}
      {events && !shown.length && (
        <span className="block px-3.5 py-6 text-center text-[12px] text-ink-faint">
          {events.length
            ? "Nothing matches this filter."
            : "Nothing has reached this bot yet. A Slack mention, a webhook delivery, a schedule, its hook URL and Run now all show here."}
        </span>
      )}
      {shown.map((e, i) => {
        const on = e.id === event?.id;
        const fresh = before.current ? !before.current.has(e.id) : false;
        return (
          <div key={e.id} className="flex flex-col">
            <button
              id={`bot-event-${e.id}`}
              type="button"
              aria-pressed={on}
              className={`flex w-full flex-row items-center gap-2.5 px-3.5 py-[9px] text-left ${i ? "border-t border-line-soft" : ""} ${
                on ? "bg-active-row" : "hover:bg-hover"
              }`}
              onClick={() => setPicked(on && !wide ? null : e.id)}
            >
              <span className={TILE} title={EVENT_SOURCE[e.source].label}><SourceIcon event={e} /></span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex flex-row items-center gap-2">
                  <span className={`min-w-0 flex-1 truncate text-[12.5px] ${e.said ? "text-ink" : "italic text-ink-faint"}`}>
                    {e.said || "not kept"}
                  </span>
                  {fresh && <span className="shrink-0 rounded border border-copper/55 bg-copper/10 px-1 text-[9.5px] font-semibold text-copper">NEW</span>}
                  {e.warning && (
                    <span className="flex shrink-0 flex-row items-center gap-1 rounded-full border border-wait/40 bg-wait/10 px-1.5 py-px text-[10px] text-wait" title={e.warning}>
                      <Glyph name="warn" className="h-2.5 w-2.5" />
                      warning
                    </span>
                  )}
                  <Pill decision={e.decision} />
                </span>
                <span className="flex flex-row items-center gap-2 text-[11px] text-ink-faint">
                  <span className="min-w-0 flex-1 truncate">
                    {[eventTime(e.receivedAt), e.sender, e.origin].filter(Boolean).join(" · ")}
                  </span>
                  <span className="max-w-[55%] shrink-0 truncate text-ink-muted">{eventState(e)}</span>
                </span>
              </span>
            </button>
            {on && !wide && <div className="border-t border-line-soft bg-canvas p-3"><Trace event={e} onOpenRun={onOpenRun} /></div>}
          </div>
        );
      })}
    </div>
  );
  const trace = wide && event && (
    <div className="w-[330px] shrink-0">
      <Trace event={event} onOpenRun={onOpenRun} />
    </div>
  );
  return (
    <div id="bot-incoming" className={`flex gap-4 px-7 py-5 ${wide ? "flex-row items-start" : "flex-col"}`}>
      {rail}
      {stream}
      {trace}
    </div>
  );
}
