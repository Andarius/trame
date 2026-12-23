// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { type ReactNode, useMemo, useRef, useState } from "react";
import { useEased, useEnter } from "../page/wave-motion";
import { useAgentRuns } from "./agent-run";
import { type Bot, type BotEvent, botIncoming, type Decision, type EventSource, usePoll } from "./bot-api.ts";
import { Glyph, type Glyph as GlyphName } from "./bot-faces.tsx";
import { usePresenceSettings } from "./live.tsx";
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

// A block fading in as it settles into place, after `delay`; keyed, it replays.
function Enter({ from, delay = 0, ms, className = "", children }: {
  from: "below" | "side";
  delay?: number;
  ms?: number;
  className?: string;
  children: ReactNode;
}) {
  const p = useEnter(ms, delay);
  const shift = from === "below" ? { top: 10 * (1 - p) } : { left: 14 * (1 - p) };
  return <div className={`relative ${className}`} style={{ opacity: p, ...shift }}>{children}</div>;
}

// A count that runs to its new value.
function Count({ value, className }: { value: number; className: string }) {
  return <span className={className}>{Math.round(useEased(value, true, 260))}</span>;
}

// the tallest a stream row gets, for the one opening up
const ROW_HEIGHT = 60;
// A row that arrived while the tab was open: it opens up under a copper wash that fades.
function Arrival({ children }: { children: ReactNode }) {
  const open = useEnter(340);
  const wash = useEnter(2400, 340);
  return (
    <div className="relative flex flex-col overflow-hidden" style={open < 1 ? { maxHeight: ROW_HEIGHT * open, opacity: open } : undefined}>
      {children}
      {wash < 1 && <span className="pointer-events-none absolute inset-0 bg-copper/20" style={{ opacity: 1 - wash }} />}
    </div>
  );
}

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
      <Count value={count} className={`shrink-0 font-mono text-[10.5px] ${count ? "text-ink-muted" : "text-ink-faint"}`} />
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

// One event of the stream; under `WIDE` its trace opens under it.
function Row({ event: e, on, first, fresh, arrived, wide, motion, onPick, onOpenRun }: {
  event: BotEvent;
  on: boolean;
  first: boolean;
  fresh: boolean;
  arrived: Set<string>; // the arrivals already shown opening up
  wide: boolean;
  motion: boolean; // a working run's dot pulses, as the presence settings say
  onPick: (id: string | null) => void;
  onOpenRun: (run: string) => void;
}) {
  // once: a row a filter brings back does not open up again
  const [arriving] = useState(() => fresh && !arrived.has(e.id) && !!arrived.add(e.id));
  const state = eventState(e);
  const body = (
    <>
      <button
        id={`bot-event-${e.id}`}
        type="button"
        aria-pressed={on}
        className={`flex w-full flex-row items-center gap-2.5 px-3.5 py-[9px] text-left ${first ? "" : "border-t border-line-soft"} ${
          on ? "bg-active-row" : "hover:bg-hover"
        }`}
        onClick={() => onPick(on && !wide ? null : e.id)}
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
            {state === "working" && <span className={`h-1.5 w-1.5 shrink-0 rounded-full bg-live ${motion ? "animate-pulse" : ""}`} />}
            <span className="max-w-[55%] shrink-0 truncate text-ink-muted">{state}</span>
          </span>
        </span>
      </button>
      {on && !wide && (
        <Enter from="below" className="border-t border-line-soft bg-canvas p-3">
          <Trace event={e} onOpenRun={onOpenRun} />
        </Enter>
      )}
    </>
  );
  return arriving ? <Arrival>{body}</Arrival> : <div className="flex flex-col">{body}</div>;
}

// A bot's incoming log: every event that reached it, narrowed by decision and source, one traced at a time.
export function BotIncoming({ bot, onOpenRun, width }: { bot: Bot; onOpenRun: (run: string) => void; width: number }) {
  const log = usePoll(() => botIncoming(bot.id, 200), 5000, bot.id);
  const [filter, setFilter] = useState<EventFilter>({ decision: null, source: null });
  const [picked, setPicked] = useState<string | null>(null);
  // what was already there when the tab opened; later arrivals are marked new
  const before = useRef<Set<string> | null>(null);
  const arrived = useRef(new Set<string>());
  const motion = usePresenceSettings()?.motion ?? false;
  // the first trace waits for the columns before it
  const entered = useRef(false);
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
    <div id="bot-incoming-stream" className={`${CARD} flex w-full min-w-0 flex-col`}>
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
      <Enter key={`${events ? "loaded" : "loading"}:${filter.decision}:${filter.source}`} from="below" ms={220} className="flex flex-col">
        {shown.map((e, i) => (
          <Row
            key={e.id}
            event={e}
            on={e.id === event?.id}
            first={!i}
            fresh={before.current ? !before.current.has(e.id) : false}
            arrived={arrived.current}
            wide={wide}
            motion={motion}
            onPick={setPicked}
            onOpenRun={onOpenRun}
          />
        ))}
      </Enter>
    </div>
  );
  // keyed by its event, so picking another slides its trace in
  const trace = wide && event && (
    <Enter key={event.id} from="side" delay={entered.current ? 0 : 140} className="w-[330px] shrink-0">
      <Trace event={event} onOpenRun={onOpenRun} />
    </Enter>
  );
  if (event) entered.current = true;
  return (
    <div id="bot-incoming" className={`flex gap-4 px-7 py-5 ${wide ? "flex-row items-start" : "flex-col"}`}>
      <Enter from="below" className={wide ? "shrink-0" : "flex w-full flex-col"}>{rail}</Enter>
      <Enter from="below" delay={70} className={`flex flex-col ${wide ? "min-w-0 flex-1" : "w-full"}`}>{stream}</Enter>
      {trace}
    </div>
  );
}
