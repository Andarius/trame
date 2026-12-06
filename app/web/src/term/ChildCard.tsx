import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AgentIcon } from "../agents/agents";
import type { Worker } from "./attention";
import { claudeEnv } from "./shell-quote";
import { type Advice, type Advisor, type Fork, type Subagent, type SubagentDetail, termSubagent } from "./term-api";

// A hover card beside the sidebar for an agent's child rows (subagent, /advices run, worker, fork):
// the models, options and progress the row has no room for.

const OPEN_MS = 300;
const CLOSE_MS = 160;
const ALT = navigator.platform.startsWith("Mac") ? "⌥" : "Alt";

type Shown = { key: string; el: HTMLElement };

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
  const show = (key: string, el: HTMLElement, now = false) => {
    clear();
    if (live.current.pinned) return;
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
    onMouseEnter: (e: React.MouseEvent<HTMLElement>) => show(key, e.currentTarget),
    onMouseLeave: hide,
    onFocus: (e: React.FocusEvent<HTMLElement>) => show(key, e.currentTarget, true),
    onBlur: hide,
    "aria-expanded": shown?.key === key,
  });
  return { shown: shown?.key ?? null, anchor: shown?.el ?? null, pinned, row, card: { onMouseEnter: clear, onMouseLeave: hide }, close };
}

// the card's frame: on body, beside the sidebar at the row's height, kept inside the window
export function ChildCard({ anchor, pinned, onEnter, onLeave, onClose, width = 360, children }: {
  anchor: HTMLElement;
  pinned: boolean;
  onEnter: () => void;
  onLeave: () => void;
  onClose: () => void;
  width?: number;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const place = () => {
      const side = (anchor.closest("nav") ?? anchor).getBoundingClientRect();
      const row = anchor.getBoundingClientRect();
      const h = ref.current?.offsetHeight ?? 0;
      setAt({ left: side.right + 8, top: Math.max(8, Math.min(row.top - 6, innerHeight - h - 8)) });
    };
    place();
    const o = new ResizeObserver(place);
    if (ref.current) o.observe(ref.current);
    addEventListener("scroll", place, true);
    return () => {
      o.disconnect();
      removeEventListener("scroll", place, true);
    };
  }, [anchor]);
  useEffect(() => {
    if (!pinned) return;
    const down = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && onClose();
    document.addEventListener("mousedown", down);
    return () => document.removeEventListener("mousedown", down);
  }, [pinned, onClose]);
  useTick();
  // a row that left the list (it finished, its agent closed) takes its card along
  useEffect(() => {
    if (!anchor.isConnected) onClose();
  });
  return createPortal(
    <div
      ref={ref}
      role="dialog"
      aria-label="details"
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
      style={{ left: at?.left ?? -9999, top: at?.top ?? 0, width }}
      className={`fixed z-50 flex flex-col gap-2 rounded-[10px] border bg-panel-modal p-3 text-[12px] text-ink-soft shadow-2xl shadow-black/60 ${
        pinned ? "border-copper/60" : "border-chipline"
      }`}
    >
      {children}
    </div>,
    document.body,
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
    <div className="flex items-start gap-2">
      <span className="mt-[2px] shrink-0">{state}</span>
      <span className="min-w-0 flex-1 text-[12.5px] font-medium leading-[1.35] text-ink">{title}</span>
      {chips && <span className="flex shrink-0 items-center gap-1">{chips}</span>}
    </div>
  );
}

const TONE = {
  plain: "border-line text-ink-muted",
  copper: "border-copper/50 text-copper",
  live: "border-live/45 text-live",
  wait: "border-wait/50 text-wait",
  bad: "border-blocked/50 text-blocked",
};
function Chip({ tone = "plain", children, title }: { tone?: keyof typeof TONE; children: ReactNode; title?: string }) {
  return <span title={title} className={`whitespace-nowrap rounded border px-[5px] font-mono text-[10.5px] leading-[16px] ${TONE[tone]}`}>{children}</span>;
}

function Sub({ children }: { children: ReactNode }) {
  return <div className="-mt-1.5 truncate pl-5 text-[11px] text-ink-faint">{children}</div>;
}

// the facts checked first: model, effort, state, time
function Facts({ model, effort, state, side }: { model: ReactNode; effort?: string | null; state: ReactNode; side?: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 rounded-md border border-line bg-canvas/60 px-2.5 py-2">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink">{model}</span>
        {effort && <Chip tone="copper" title="reasoning effort">effort {effort}</Chip>}
      </div>
      <div className="flex items-center gap-2 text-[11px]">
        <span className="min-w-0 flex-1 truncate">{state}</span>
        {side && <span className="shrink-0 text-ink-faint">{side}</span>}
      </div>
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline gap-2 text-[11.5px]">
      <span className="w-14 shrink-0 text-ink-faint">{label}</span>
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{children}</span>
    </div>
  );
}

// a long text: two lines, the rest on a click
function Folded({ label, text, mono = false }: { label: string; text: string; mono?: boolean }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 140 || text.includes("\n");
  return (
    <div className="rounded-md border border-line bg-canvas/60 px-2.5 py-2">
      <div className="mb-1 flex items-center text-[10px] uppercase tracking-[0.06em] text-ink-faint">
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
    <div className="flex items-center gap-2 border-t border-line pt-2 text-[11px] text-ink-faint">
      <span className="min-w-0 flex-1 truncate">{click}</span>
      {pinned ? <span className="text-copper">pinned · Esc</span> : <span><Kbd>{ALT}</Kbd> pin</span>}
    </div>
  );
}
const Kbd = ({ children }: { children: ReactNode }) => (
  <span className="rounded border border-line px-1 font-mono text-[10px] text-ink-muted">{children}</span>
);

// 1m 40s, 2h 05m
export const dur = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${String(s % 60).padStart(2, "0")}s` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
};
const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const kb = (b: number) => (b < 1000 ? `${b} B` : `${(b / 1000).toFixed(1)} kB`);
const tok = (n: number) => (n < 1000 ? `${n}` : `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`);
const mem = (b: number) => (b < 1e9 ? `${Math.round(b / 1e6)} MB` : `${(b / 1e9).toFixed(1)} GB`);
const Live = ({ children }: { children: ReactNode }) => <span className="text-live">● {children}</span>;

// the cards, one per kind

export function SubagentCard({ a, parent, state, pinned }: { a: Subagent; parent: string; state: ReactNode; pinned: boolean }) {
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
  const model = d?.model ?? a.model;
  return (
    <>
      <Head state={state} title={a.description ?? a.kind ?? "subagent"} chips={a.kind && <Chip>{a.kind}</Chip>} />
      <Sub>from {parent}{a.started_at ? ` · started ${clock(a.started_at)}` : ""}</Sub>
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
          <div className="text-[10px] uppercase tracking-[0.06em] text-live">Now</div>
          <div className="truncate font-mono text-[11px] text-ink" title={d.now}>{d.now}</div>
        </div>
      )}
      {d && (d.tools.length > 0 || d.output > 0) && (
        <div className="flex items-center gap-1.5">
          <span className="w-10 shrink-0 text-[11px] text-ink-faint">Tools</span>
          <span className="flex min-w-0 flex-1 flex-wrap gap-1">
            {d.tools.slice(0, 5).map(([n, c]) => <Chip key={n}>{n} <span className="text-ink">{c}</span></Chip>)}
          </span>
          <span className="shrink-0 font-mono text-[10.5px] text-ink-faint" title="tokens in its latest request · tokens it wrote">
            {d.context ? `${tok(d.context)} ctx · ` : ""}{tok(d.output)} out
          </span>
        </div>
      )}
      {d?.prompt && <Folded label="Prompt" text={d.prompt} />}
      <Foot pinned={pinned} />
    </>
  );
}

const ADVISOR_STATE = (v: Advisor, askedAt: number | null) => {
  if (v.status === "failed") return <span className="text-blocked">✗ exit {v.exit_code ?? "?"}{v.seconds !== null ? ` · ${v.seconds}s` : ""}</span>;
  if (v.status === "ok") return <span>✓ {v.seconds !== null ? dur(v.seconds * 1000) : "done"}</span>;
  return <Live>{askedAt ? dur(Date.now() - askedAt) : v.status}</Live>;
};

export function AdviceCard({ a, parent, state, pinned, harness }: {
  a: Advice;
  parent: string;
  state: ReactNode;
  pinned: boolean;
  harness: (name: string) => string;
}) {
  const answered = a.advisors.filter((v) => v.status === "ok").length;
  const failed = a.advisors.filter((v) => v.status === "failed").length;
  const sizes = [a.context_bytes !== null && `context ${kb(a.context_bytes)}`, a.prompt_bytes !== null && `prompt ${kb(a.prompt_bytes)}`].filter(Boolean);
  return (
    <>
      <Head
        state={state}
        title={`/advices · ${a.advisors.length} advisor${a.advisors.length === 1 ? "" : "s"}`}
        chips={<>
          <Chip tone="live">{answered}/{a.advisors.length} done</Chip>
          {failed > 0 && <Chip tone="bad">{failed} failed</Chip>}
        </>}
      />
      <Sub>from {parent}{a.asked_at ? ` · asked ${clock(a.asked_at)}` : ""}{!a.done && a.asked_at ? ` · running ${dur(Date.now() - a.asked_at)}` : ""}</Sub>
      <Folded label="Question" text={a.question} />
      {sizes.length > 0 && <div className="-mt-1 px-0.5 font-mono text-[10.5px] text-ink-faint">{sizes.join(" · ")}</div>}
      <table className="w-full border-collapse text-[11.5px]">
        <tbody>
          {a.advisors.map((v) => (
            <tr key={v.name} className="border-t border-line">
              <td className="py-1 pr-2">
                <span className="flex items-center gap-1.5 text-ink">
                  <AgentIcon a={{ harness: harness(v.name), icon: null }} />
                  {v.name}
                </span>
              </td>
              <td className="max-w-[120px] truncate py-1 pr-2 font-mono text-[10.5px] text-ink-muted" title={v.model ?? undefined}>{v.model ?? "—"}</td>
              <td className="py-1 pr-2 font-mono text-[10.5px] text-copper">{v.effort ?? ""}</td>
              <td className="whitespace-nowrap py-1 text-right font-mono text-[10.5px]">{ADVISOR_STATE(v, a.asked_at)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <Foot click={a.done ? "click: read the answers" : "click: follow the advisors"} pinned={pinned} />
    </>
  );
}

export function WorkerCard({ w, parent, state, pinned }: { w: Worker; parent: string; state: ReactNode; pinned: boolean }) {
  const sandbox = w.sandbox;
  // model, effort and sandbox have their own place
  const others = w.flags.filter((f) =>
    !/^((-m|--model|-s|--sandbox) |(-c|--config) model_reasoning_effort=|--full-auto$|--yolo$|--dangerously-bypass-approvals-and-sandbox$)/.test(f)
  );
  const command = [`${w.agent} exec`, ...w.flags, ...(w.prompt ? [quote(w.prompt)] : [])].join(" ");
  return (
    <>
      <Head state={state} title={`${w.agent} exec`} chips={<><Chip>worker</Chip><Chip>pid {w.pid}</Chip></>} />
      <Sub>from {parent}{w.started_at ? ` · started ${clock(w.started_at)}` : ""}</Sub>
      <Facts
        model={w.model ?? "default model"}
        effort={w.effort}
        state={<Live>running{w.started_at ? ` · ${dur(Date.now() - w.started_at)}` : ""}</Live>}
        side={w.rss > 0 ? mem(w.rss) : undefined}
      />
      {(sandbox || others.length > 0) && (
        <Row label="Flags">
          <span className="flex flex-wrap gap-1">
            {sandbox && <Chip tone={sandbox === "none" ? "bad" : "copper"} title="sandbox">sandbox {sandbox}</Chip>}
            {others.map((f, i) => <Chip key={i}>{f}</Chip>)}
          </span>
        </Row>
      )}
      {w.cwd && <Row label="Folder"><span className="font-mono text-[11px]">{w.cwd.replace(/^\/home\/[^/]+|^\/Users\/[^/]+/, "~")}</span></Row>}
      <Folded label="Command and prompt" text={command} mono />
      <Foot pinned={pinned} />
    </>
  );
}
const quote = (s: string) => `"${s.replace(/(["\\$`])/g, "\\$1")}"`;

export function ForkCard({ f, parent, state, label, pinned }: { f: Fork; parent: string; state: ReactNode; label: string; pinned: boolean }) {
  const shown = f.state === "blocked" ? "waiting on you" : f.state ?? "running";
  return (
    <>
      <Head
        state={state}
        title={f.name ?? label}
        chips={<><Chip>fork</Chip><Chip tone={f.state === "blocked" ? "wait" : f.state === "done" ? "plain" : "live"}>{shown}</Chip></>}
      />
      <Sub>forked from {parent}{f.updated_at ? ` · updated ${dur(Date.now() - Date.parse(f.updated_at))} ago` : ""}</Sub>
      {f.cwd && <Row label="Folder"><span className="font-mono text-[11px]">{f.cwd.replace(/^\/home\/[^/]+|^\/Users\/[^/]+/, "~")}</span></Row>}
      {f.intent && <Folded label="Its task" text={f.intent} />}
      <Foot click={`click: attach (${claudeEnv(f.account)}claude attach ${f.job})`} pinned={pinned} />
    </>
  );
}
