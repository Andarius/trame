// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/term/ChildCard.tsx (licenses/trame-MIT.txt).

import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { createPortal, type HostRef } from "../reconciler";
import { fmtMem, Pill, POPOVER_FRAME } from "../ui/ui";
import { AgentIcon, PresenceDot } from "./controls";
import type { Worker } from "./attention";
import { claudeEnv } from "./shell-quote";
import { type Advice, type Advisor, type Fork, type Subagent, type SubagentDetail, termSubagent } from "./term-api";

// A hover card beside the sidebar for an agent's child rows (subagent, /advices run, worker, fork):
// the models, options and progress the row has no room for.

const OPEN_MS = 300;
const CLOSE_MS = 160;
const ALT = typeof navigator !== "undefined" && navigator.platform?.startsWith("Mac") ? "⌥" : "Alt";
// a field's small caps label
export const FIELD_LABEL = "text-[10px] font-medium tracking-[0.06em] text-ink-faint";
// a ref only asks the host to measure the row
const measured = () => {};

type Shown = { key: string; el: HostRef };

// hover intent for the child rows: opens after a pause, moves at once between rows, survives the trip into the card;
// Alt pins it until Esc or a click elsewhere
export function useChildHover() {
  const [shown, setShown] = useState<Shown | null>(null);
  const [pinned, setPinned] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const live = useRef({ shown, pinned });
  live.current = { shown, pinned };
  const clear = () => clearTimeout(timer.current);
  const close = () => {
    clear();
    setShown(null);
    setPinned(false);
  };
  const show = (key: string, el: HostRef | undefined, now = false) => {
    clear();
    if (live.current.pinned || !el) return;
    if (now || live.current.shown) setShown({ key, el });
    else timer.current = setTimeout(() => setShown({ key, el }), OPEN_MS);
  };
  const hide = () => {
    clear();
    if (!live.current.pinned) timer.current = setTimeout(() => setShown(null), CLOSE_MS);
  };
  useEffect(() => clear, []);
  useEffect(() => {
    if (!shown) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === "Alt") setPinned(true);
      if (e.key === "Escape") close();
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [shown]);
  const row = (key: string) => ({
    id: `term-child-${key}`,
    ref: measured,
    onMouseEnter: (e: React.MouseEvent) => show(key, e.currentTarget as unknown as HostRef),
    onMouseLeave: hide,
    onFocus: (e: React.FocusEvent) => show(key, e.currentTarget as unknown as HostRef, true),
    onBlur: hide,
    "aria-expanded": shown?.key === key,
  });
  return { shown: shown?.key ?? null, anchor: shown?.el ?? null, pinned, row, card: { onMouseEnter: clear, onMouseLeave: hide }, close };
}

type Box = { width: number; height: number };

// the card's frame: in the overlay, beside the sidebar at the row's height, kept inside the window
export function ChildCard({ anchor, side, pinned, onEnter, onLeave, onClose, width = 360, children }: {
  anchor: HostRef;
  side: RefObject<HostRef | null>;
  pinned: boolean;
  onEnter: () => void;
  onLeave: () => void;
  onClose: () => void;
  width?: number;
  children: ReactNode;
}) {
  const [view, setView] = useState<Box | null>(null);
  const [card, setCard] = useState<Box | null>(null);
  useTick();
  const row = anchor.getBoundingClientRect();
  const bar = side.current?.getBoundingClientRect() ?? row;
  const h = card?.height ?? 0;
  const top = Math.max(8, Math.min(row.top - 6, (view?.height ?? Infinity) - h - 8));
  // a row that left the list (it finished, its agent closed) takes its card along
  useEffect(() => {
    if (anchor.id === undefined || (!row.width && !row.height)) onClose();
  });
  return createPortal(
    <>
      <div className="pointer-events-none absolute inset-0" onLayout={setView} />
      {pinned && <div className="absolute inset-0" onMouseDown={onClose} />}
      <div
        role="dialog"
        aria-label="details"
        onLayout={setCard}
        onMouseEnter={onEnter}
        onMouseLeave={onLeave}
        style={{ left: bar.left + bar.width + 8, top, width }}
        className={`absolute flex flex-col gap-2 p-3 text-[12px] text-ink-soft ${POPOVER_FRAME} ${pinned ? "border-copper/60" : "border-chipline"}`}
      >
        {children}
      </div>
    </>,
  );
}

// re-renders every second, for the running times
function useTick() {
  const [, set] = useState(0);
  useEffect(() => {
    const t = setInterval(() => set((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);
}

// the parts every card is made of

function Head({ state, title, chips }: { state: ReactNode; title: string; chips?: ReactNode }) {
  return (
    <div className="flex flex-row items-start gap-2">
      <span className="mt-[2px] shrink-0">{state}</span>
      <span className="min-w-0 flex-1 text-[12.5px] font-medium leading-[1.35] text-ink">{title}</span>
      {chips && <span className="flex shrink-0 flex-row items-center gap-1">{chips}</span>}
    </div>
  );
}

function Sub({ children }: { children: ReactNode }) {
  return <div className="-mt-1.5 truncate pl-5 text-[11px] text-ink-faint">{children}</div>;
}

// the facts checked first: model, effort, state, time
function Facts({ model, effort, state, side }: { model: ReactNode; effort?: string | null; state: ReactNode; side?: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 rounded-md border border-line bg-canvas/60 px-2.5 py-2">
      <div className="flex flex-row items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink">{model}</span>
        {effort && <Pill tone="copper" title="reasoning effort">{`effort ${effort}`}</Pill>}
      </div>
      <div className="flex flex-row items-center gap-2 text-[11px]">
        <span className="flex min-w-0 flex-1 flex-row items-center overflow-hidden whitespace-nowrap">{state}</span>
        {side && <span className="shrink-0 text-ink-faint">{side}</span>}
      </div>
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-row items-start gap-2 text-[11.5px]">
      <span className="w-14 shrink-0 text-ink-faint">{label}</span>
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{children}</span>
    </div>
  );
}

// a text of any length as a pill, on up to three lines; an option (`-o out.md`) stays beside its value
function Chip({ text }: { text: string }) {
  const [, option, value] = /^(-\S+) ([^]+)$/.exec(text) ?? [null, null, text];
  return (
    <Pill className="flex max-w-full flex-row gap-1.5">
      {option && <span className="shrink-0">{option}</span>}
      <span className="min-w-0 whitespace-normal line-clamp-3 [overflow-wrap:anywhere]">{value}</span>
    </Pill>
  );
}

// a long text: two lines, the rest on a click
function Folded({ label, text, mono = false }: { label: string; text: string; mono?: boolean }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 140 || text.includes("\n");
  return (
    <div className="rounded-md border border-line bg-canvas/60 px-2.5 py-2">
      <div className={`mb-1 flex flex-row items-center uppercase ${FIELD_LABEL}`}>
        <span className="flex-1">{label}</span>
        {long && (
          <button type="button" className="normal-case tracking-normal hover:text-ink-soft" onClick={() => setOpen(!open)}>
            {open ? "fold ▴" : "expand ▸"}
          </button>
        )}
      </div>
      <div
        className={`${mono ? "font-mono text-[11px]" : "text-[11.5px]"} max-h-64 overflow-y-auto whitespace-pre-wrap leading-[1.5] text-ink-muted [overflow-wrap:anywhere] ${
          open ? "" : "line-clamp-2"
        }`}
      >
        {text}
      </div>
    </div>
  );
}

function Foot({ click, pinned }: { click?: string; pinned: boolean }) {
  return (
    <div className="flex flex-row items-center gap-2 border-t border-line pt-2 text-[11px] text-ink-faint">
      <span className="min-w-0 flex-1 truncate">{click}</span>
      {pinned ? <span className="text-copper">pinned · Esc</span> : <span className="flex flex-row items-center gap-1"><Pill>{ALT}</Pill> pin</span>}
    </div>
  );
}

// 1m 40s, 2h 05m
export const dur = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${String(s % 60).padStart(2, "0")}s` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
};
// 14:05
export const clock = (ms: number) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const kb = (b: number) => (b < 1000 ? `${b} B` : `${(b / 1000).toFixed(1)} kB`);
const tok = (n: number) => (n < 1000 ? `${n}` : `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`);
// a path, or an option with one: `-o /home/me/out.md`
const home = (path: string) => path.replace(/(^| )\/(home|Users)\/[^/]+/, "$1~");
const Live = ({ children }: { children: ReactNode }) => (
  <span className="flex flex-row items-center gap-1.5 text-live"><PresenceDot state="working" />{children}</span>
);

// the cards, one per kind

export function SubagentCard({ a, parent, state, pinned, inline }: { a: Subagent; parent: string; state: ReactNode; pinned: boolean; inline?: boolean }) {
  const [d, setD] = useState<SubagentDetail | null>(null);
  useEffect(() => {
    let gone = false;
    const load = () => termSubagent(a.session, a.id).then((r) => !gone && setD(r)).catch(() => {});
    load();
    if (a.done) return () => void (gone = true);
    const t = setInterval(load, 3000);
    return () => {
      gone = true;
      clearInterval(t);
    };
  }, [a.session, a.id, a.done]);
  const ran = a.started_at ? (a.done ? (a.updated_at ?? Date.now()) : Date.now()) - a.started_at : null;
  const model = d?.model ?? a.model ?? d?.resolved;
  return (
    <>
      {!inline && <Head state={state} title={a.description ?? a.kind ?? "subagent"} chips={a.kind && <Pill>{a.kind}</Pill>} />}
      {!inline && <Sub>from {parent}{a.started_at ? ` · started ${clock(a.started_at)}` : ""}</Sub>}
      <Facts
        model={<>{model ?? "default model"}{d?.resolved && d.resolved !== model && <span className="text-ink-faint">{` → ${d.resolved}`}</span>}</>}
        effort={d?.effort}
        state={a.done
          ? <span className="text-live">✓ finished{ran !== null ? ` · ${dur(ran)}` : ""}{a.updated_at ? <span className="text-ink-faint">{` · ended ${dur(Date.now() - a.updated_at)} ago`}</span> : null}</span>
          : <><Live>running{ran !== null ? ` · ${dur(ran)}` : ""}</Live>{a.updated_at && <span className="text-ink-faint">{` · last ${dur(Date.now() - a.updated_at)} ago`}</span>}</>}
        side={d && `${d.background ? "background" : "foreground"}${d.depth ? ` · depth ${d.depth}` : ""}`}
      />
      {d?.now && !a.done && (
        <div className="rounded-md border-l-2 border-live bg-canvas/60 px-2.5 py-1.5">
          <div className={`uppercase ${FIELD_LABEL}`}>Now</div>
          <div className="truncate font-mono text-[11px] text-ink" title={d.now}>{d.now}</div>
        </div>
      )}
      {d && (d.tools.length > 0 || d.output > 0) && (
        <div className="flex flex-row items-center gap-1.5">
          <span className="w-10 shrink-0 text-[11px] text-ink-faint">Tools</span>
          <span className="flex min-w-0 flex-1 flex-row flex-wrap gap-1">
            {d.tools.slice(0, 5).map(([n, c]) => <Chip key={n} text={`${n.replace(/^mcp__.+?__/, "")} ${c}`} />)}
          </span>
          <span className="shrink-0 font-mono text-[10.5px] text-ink-faint" title="tokens in its latest request · tokens it wrote">
            {d.context ? `${tok(d.context)} ctx · ` : ""}{tok(d.output)} out
          </span>
        </div>
      )}
      {d?.prompt && <Folded label="Prompt" text={d.prompt} />}
      {!inline && <Foot pinned={pinned} />}
    </>
  );
}

const advisorState = (v: Advisor, askedAt: number | null) => {
  if (v.status === "failed") return <span className="text-blocked">✗ exit {v.exit_code ?? "?"}{v.seconds !== null ? ` · ${v.seconds}s` : ""}</span>;
  if (v.status === "ok") return <span>✓ {v.seconds !== null ? dur(v.seconds * 1000) : "done"}</span>;
  return <Live>{askedAt ? dur(Date.now() - askedAt) : v.status}</Live>;
};

export function AdviceCard({ a, parent, state, pinned, harness, inline }: {
  a: Advice;
  parent: string;
  state: ReactNode;
  pinned: boolean;
  harness: (name: string) => string;
  inline?: boolean;
}) {
  const answered = a.advisors.filter((v) => v.status === "ok").length;
  const failed = a.advisors.filter((v) => v.status === "failed").length;
  const sizes = [a.context_bytes !== null && `context ${kb(a.context_bytes)}`, a.prompt_bytes !== null && `prompt ${kb(a.prompt_bytes)}`].filter(Boolean);
  return (
    <>
      {!inline && <Head
        state={state}
        title={`/advices · ${a.advisors.length} advisor${a.advisors.length === 1 ? "" : "s"}`}
        chips={<>
          <Pill tone="live">{`${answered}/${a.advisors.length} done`}</Pill>
          {failed > 0 && <Pill tone="bad">{`${failed} failed`}</Pill>}
        </>}
      />}
      {!inline && <Sub>from {parent}{a.asked_at ? ` · asked ${clock(a.asked_at)}` : ""}{!a.done && a.asked_at ? ` · running ${dur(Date.now() - a.asked_at)}` : ""}</Sub>}
      <Folded label="Question" text={a.question} />
      {sizes.length > 0 && <div className="-mt-1 px-0.5 font-mono text-[10.5px] text-ink-faint">{sizes.join(" · ")}</div>}
      {/* the web's table, column by column so each column keeps one width */}
      <div className="flex w-full flex-row text-[11.5px]">
        {([
          ["min-w-0 flex-1", (v) => (
            <span className="flex flex-row items-center gap-1.5 text-ink">
              <AgentIcon a={{ harness: harness(v.name), icon: null }} />
              {v.name}
            </span>
          )],
          ["max-w-[120px] min-w-0", (v) => (
            <span className="truncate font-mono text-[10.5px] text-ink-muted" title={v.model ?? undefined}>{v.model ?? "—"}</span>
          )],
          ["", (v) => <span className="font-mono text-[10.5px] text-copper">{v.effort ?? ""}</span>],
          ["", (v) => <span className="whitespace-nowrap font-mono text-[10.5px]">{advisorState(v, a.asked_at)}</span>],
        ] as [string, (v: (typeof a.advisors)[number]) => ReactNode][]).map(([column, cell], i, all) => (
          <div key={i} className={`flex flex-col ${column}`}>
            {a.advisors.map((v) => (
              <div key={v.name} className={`flex h-[25px] flex-row items-center border-t border-line ${i < all.length - 1 ? "pr-2" : "justify-end"}`}>
                {cell(v)}
              </div>
            ))}
          </div>
        ))}
      </div>
      {!inline && <Foot click={a.done ? "click: read the answers" : "click: follow the advisors"} pinned={pinned} />}
    </>
  );
}

export function WorkerCard({ w, parent, state, pinned, inline }: { w: Worker; parent: string; state: ReactNode; pinned: boolean; inline?: boolean }) {
  const sandbox = w.sandbox;
  // model, effort and sandbox have their own place; `-` is the prompt read from stdin
  const others = w.flags.filter((f) =>
    !/^((-m|--model|-s|--sandbox) |(-c|--config) model_reasoning_effort=|--full-auto$|--yolo$|--dangerously-bypass-approvals-and-sandbox$|-$)/.test(f)
  );
  const command = [`${w.agent} exec`, ...w.flags, ...(w.prompt ? [quote(w.prompt)] : [])].join(" ");
  return (
    <>
      {!inline && <Head state={state} title={`${w.agent} exec`} chips={<><Pill>worker</Pill><Pill>{`pid ${w.pid}`}</Pill></>} />}
      {!inline && <Sub>from {parent}{w.started_at ? ` · started ${clock(w.started_at)}` : ""}</Sub>}
      <Facts
        model={w.model ?? "default model"}
        effort={w.effort}
        state={<Live>running{w.started_at ? ` · ${dur(Date.now() - w.started_at)}` : ""}</Live>}
        side={w.rss > 0 ? fmtMem(w.rss) : undefined}
      />
      {(sandbox || others.length > 0) && (
        <Row label="Flags">
          <span className="flex flex-row flex-wrap gap-1">
            {sandbox && <Pill tone={sandbox === "none" ? "bad" : "copper"} title="sandbox">{`sandbox ${sandbox}`}</Pill>}
            {others.map((f, i) => <Chip key={i} text={home(f)} />)}
          </span>
        </Row>
      )}
      {w.cwd && <Row label="Folder"><span className="font-mono text-[11px]">{home(w.cwd)}</span></Row>}
      <Folded label="Command and prompt" text={command} mono />
      {!inline && <Foot pinned={pinned} />}
    </>
  );
}
const quote = (s: string) => `"${s.replace(/(["\\$`])/g, "\\$1")}"`;

export function ForkCard({ f, parent, state, label, pinned, inline }: { f: Fork; parent: string; state: ReactNode; label: string; pinned: boolean; inline?: boolean }) {
  const shown = f.state === "blocked" ? "waiting on you" : f.state ?? "running";
  return (
    <>
      {!inline && <Head
        state={state}
        title={f.name ?? label}
        chips={<><Pill>fork</Pill><Pill tone={f.state === "blocked" ? "wait" : f.state === "done" ? "plain" : "live"}>{shown}</Pill></>}
      />}
      {!inline && <Sub>forked from {parent}{f.updated_at ? ` · updated ${dur(Date.now() - Date.parse(f.updated_at))} ago` : ""}</Sub>}
      {f.cwd && <Row label="Folder"><span className="font-mono text-[11px]">{home(f.cwd)}</span></Row>}
      {f.intent && <Folded label="Its task" text={f.intent} />}
      {!inline && <Foot click={`click: attach (${claudeEnv(f.account)}claude attach ${f.job})`} pinned={pinned} />}
    </>
  );
}
