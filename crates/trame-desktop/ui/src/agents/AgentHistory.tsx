// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/agents/AgentHistory.tsx (licenses/trame-MIT.txt).
import { FileDiff as FileDiffIcon, Image as ImageIcon, ListTree, Terminal, X } from "lucide-react";
import { Fragment, memo, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type HistoryPage, transcriptHistory } from "../api";
import { Markdown } from "../md/md";
import { splitTables } from "../md/md-blocks";
import { InlineCode } from "../md/md-inline";
import type { HostRef } from "../reconciler";
import { AgentIcon, SECTION_LABEL } from "../term/controls";
import { openAgentLink } from "./agent-links";
import { questionsFrom } from "./agent-question";
import { CopyButton } from "../ui/CopyButton";
import { TurnMarkIcon } from "../ui/icons";
import { BOOL_CODEC, useLocalStorage } from "../term/preferences";
import {
  type FileDiff,
  fileChanges,
  finalReply,
  type Keyed,
  type Result,
  runSentence,
  type Tool,
  toolArg,
  toolDiffs,
  toolKind,
  toTurns,
  type Turn,
  turnSpan,
  turnActivity,
  turnReferences,
} from "./agent-history";
import { isProvider, PROVIDER_LABEL } from "./agent-run-state";
import { imageCount } from "./prompt-images";
import { SentImages } from "./PromptImages";

const FOLLOW_MS = 2500;
// 2ch of the 12px mono column
const INDENT = "pl-[14.4px]";
const hhmm = (ts?: string) => (ts ? new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "");

// markdown emphasis reads as noise in the terminal look; `code` keeps its own tone. `lead` opens the first
// line and later lines start under it, as the web's pre-wrapped text does.
function Plain({ text, lead, tail }: { text: string; lead?: ReactNode; tail?: ReactNode }) {
  const lines = text.replace(/\*\*(.+?)\*\*/g, "$1").split("\n");
  return (
    <div className="flex min-w-0 flex-col">
      {lines.map((line, i) => {
        const parts = line.split(/`([^`\n]+)`/);
        const last = i === lines.length - 1 && tail;
        if (parts.length === 1) {
          return (
            <div key={i} className="flex min-w-0 flex-row">
              {i === 0 && lead}
              <span className="min-w-0 flex-1 whitespace-pre-wrap">{line || " "}</span>
              {last}
            </div>
          );
        }
        // a line with code: words wrap as pieces so the code keeps its colour
        return (
          <div key={i} className="flex min-w-0 flex-row flex-wrap">
            {i === 0 && lead}
            {parts.flatMap((part, j) =>
              (j % 2 ? [part] : part.match(/\s*\S+\s*|\s+/g) ?? []).map((piece, k) => (
                <span key={`${j}:${k}`} className={`whitespace-pre ${j % 2 ? "text-copper" : ""}`}>{piece}</span>
              ))
            )}
            {last}
          </div>
        );
      })}
    </div>
  );
}

const TableText = memo(({ text }: { text: string }) => <Markdown text={text} size={12.5} className="font-sans text-[12.5px]" onLink={openAgentLink} />);

// an agent's text with its tables drawn as tables; `prose` draws the text around them
export function WithTables({ text, prose }: { text: string; prose: (text: string, first: boolean, last: boolean) => ReactNode }) {
  const parts = useMemo(() => text.includes("|") ? splitTables(text) : [{ table: false, text }], [text]);
  const last = parts.length - 1;
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      {parts.map((part, i) => (
        <Fragment key={i}>
          {/* what opens or closes the text gets a line of its own beside a table */}
          {part.table && i === 0 && prose("", true, false)}
          {part.table ? <TableText text={part.text} /> : prose(part.text, i === 0, i === last)}
          {part.table && i === last && prose("", false, true)}
        </Fragment>
      ))}
    </div>
  );
}

// the web's <details>: a summary that opens its body
function Fold({ summary, children, className = "", open: initial = false }: {
  summary: ReactNode;
  children: ReactNode;
  className?: string;
  open?: boolean;
}) {
  const [open, setOpen] = useState(initial);
  return (
    <div className={`flex flex-col ${className}`}>
      <button type="button" className="flex flex-col text-left" onClick={() => setOpen(!open)}>{summary}</button>
      {open && children}
    </div>
  );
}

// the scroller's turns, so the prompt index can jump to one
export type TurnRefs = Map<number, HostRef>;
export function jumpTo(scroller: HostRef | null, turns: TurnRefs, key: number) {
  const target = turns.get(key);
  if (!scroller || !target) return;
  const top = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
  scroller.scrollTo({ top });
}
// the scroller keeps the end in view while it was already there
export type Pin = { pinned: boolean; height: number };
export const pinOnScroll = (pin: Pin) =>
  (e: { scrollTop: number; scrollHeight: number; clientHeight: number }) => {
    pin.pinned = e.scrollHeight - e.scrollTop - e.clientHeight < 40;
    pin.height = e.scrollHeight;
  };
const BOTTOM = 1e9;

// Archived transcripts and live runs share the same turn renderer.
export function AgentHistory(
  { source, id, live, side, className }: { source: string; id: string; live: boolean; side?: ReactNode; className?: string },
) {
  // each item keeps one key as pages land above and below it
  const [items, setItems] = useState<Keyed[]>([]);
  const keys = useRef({ low: 0, high: 0 });
  const [range, setRange] = useState<{ start: number; end: number; more: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const scroller = useRef<HostRef>(null);
  const content = useRef<HostRef>(null);
  const turnRefs = useRef<TurnRefs>(new Map());
  const pin = useRef<Pin>({ pinned: true, height: 0 });
  const keepFrom = useRef<number | null>(null);
  const generation = useRef({ value: 0 });

  const replace = useCallback((p: HistoryPage) => {
    generation.current.value++;
    keys.current = { low: 0, high: p.items.length };
    pin.current.pinned = true;
    keepFrom.current = null;
    setItems(p.items.map((item, key) => ({ key, item })));
    setRange({ start: p.start, end: p.end, more: p.more });
    setLoading(false);
    setError(null);
  }, []);

  useEffect(() => {
    let alive = true;
    const epoch = generation.current;
    epoch.value++;
    setItems([]);
    setRange(null);
    setError(null);
    pin.current.pinned = true;
    transcriptHistory(source, id).then(
      (p) => alive && replace(p),
      (e: Error) => alive && setError(e.message),
    );
    return () => {
      alive = false;
      epoch.value++;
    };
  }, [source, id, replace]);

  // follow appended lines; a failed poll just waits for the next one
  const end = useRef<number | null>(null);
  end.current = range?.end ?? null;
  const following = range !== null;
  useEffect(() => {
    if (!following) return;
    let alive = true;
    let busy = false;
    const timer = setInterval(() => {
      if (busy || end.current === null) return;
      busy = true;
      transcriptHistory(source, id, { after: end.current }).then((p: HistoryPage) => {
        if (!alive) return;
        if (p.reset) {
          replace(p);
          return;
        }
        if (p.items.length) {
          const from = keys.current.high;
          keys.current.high += p.items.length;
          setItems((prev) => [...prev, ...p.items.map((item, i) => ({ key: from + i, item }))]);
        }
        setRange((r) => r && { ...r, end: p.end });
      }).catch(() => {}).finally(() => {
        busy = false;
      });
    }, FOLLOW_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [source, id, following, replace]);

  const earlier = async () => {
    if (!range?.more || loading) return;
    const requested = generation.current.value;
    setLoading(true);
    try {
      const p = await transcriptHistory(source, id, { before: range.start });
      if (requested !== generation.current.value) return;
      const el = scroller.current, inner = content.current;
      keepFrom.current = el && inner ? inner.getBoundingClientRect().height - el.scrollTop : null;
      const from = keys.current.low - p.items.length;
      keys.current.low = from;
      setItems((prev) => [...p.items.map((item, i) => ({ key: from + i, item })), ...prev]);
      setRange((r) => r && { ...r, start: p.start, more: p.more });
    } catch (e) {
      if (requested === generation.current.value) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (requested === generation.current.value) setLoading(false);
    }
  };

  // stay at the bottom while following; keep the reading position when earlier items land above
  const onLayout = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    if (keepFrom.current !== null) {
      const height = content.current?.getBoundingClientRect().height ?? 0;
      el.scrollTo({ top: Math.max(0, height - keepFrom.current) });
      keepFrom.current = null;
    } else if (pin.current.pinned) el.scrollTo({ top: BOTTOM });
  }, []);
  useLayoutEffect(onLayout, [items, onLayout]);

  const results = useMemo(() => resultsOf(items), [items]);
  const turns = useMemo(() => toTurns(items), [items]);
  const jump = (key: number) => {
    pin.current.pinned = false;
    jumpTo(scroller.current, turnRefs.current, key);
  };

  const rail = <HistoryRail side={side} items={items} turns={turns} more={!!range?.more} onJump={jump} />;

  let body: ReactNode;
  if (error) body = <span className="font-sans text-[12.5px] text-ink-muted">{error}</span>;
  else if (!range) body = <span className="font-sans text-[12.5px] text-ink-faint">reading the transcript…</span>;
  else {
    body = (
      <>
        {range.more && (
          <button
            type="button"
            className="mb-2 self-center text-ink-faint hover:text-ink"
            disabled={loading}
            onClick={() => void earlier()}
          >
            {loading ? "loading…" : "↑ earlier messages"}
          </button>
        )}
        {!items.length && <span className="text-ink-faint">Nothing said yet.</span>}
        {turns.map((t, i) => (
          <TurnView provider={source} key={t.key} turn={t} results={results} refs={turnRefs.current}
            working={live && i === turns.length - 1 && !finalReply(t)} />
        ))}
      </>
    );
  }
  return (
    <div className={`flex min-h-0 flex-row ${className ?? ""}`}>
      <div
        ref={scroller}
        className="flex min-w-0 flex-1 flex-col overflow-y-auto px-6 py-4 font-mono text-[12px] leading-[1.55] text-ink-soft"
        onScroll={pinOnScroll(pin.current)}
      >
        <div ref={content} className="flex shrink-0 flex-col">{body}</div>
      </div>
      {rail}
    </div>
  );
}

type TurnProps = { turn: Turn; results: Map<string, Result>; working: boolean; provider: string; refs?: TurnRefs };

const sameTurn = (a: TurnProps, b: TurnProps) =>
  a.working === b.working && a.provider === b.provider && a.turn.key === b.turn.key && a.turn.prompt?.item === b.turn.prompt?.item &&
  a.turn.body.length === b.turn.body.length && a.turn.body.every((k, i) => k.item === b.turn.body[i].item) &&
  a.turn.body.every(({ item }) => item.kind !== "tool" || a.results.get(item.id) === b.results.get(item.id));

export const TurnView = memo(function TurnView({ turn, results, working, provider, refs }: TurnProps) {
  const reply = finalReply(turn);
  const work = useMemo(() => turn.body.filter(k => k !== reply), [turn, reply]);
  const prompt = turn.prompt?.item;
  const span = turnSpan(turn, working ? Date.now() : undefined);
  const ref = useCallback((el: HostRef | null) => {
    if (el) refs?.set(turn.key, el);
    else refs?.delete(turn.key);
  }, [refs, turn.key]);
  const answer = reply?.item.kind === "assistant" ? reply.item : null;
  const providerName = isProvider(provider) ? PROVIDER_LABEL[provider] : provider;
  const quiet = !work.some(k => k.item.kind === "tool" || k.item.kind === "thinking");
  const [detail, setDetail] = useState<Detail | null>(null);
  const activity = useMemo(() => quiet ? null : turnActivity(work, results), [quiet, work, results]);
  const links = useMemo(() => activity && answer?.text.includes("`") ? turnReferences(activity) : null, [activity, answer]);
  const renderCode = (text: string) => {
    const ref = links?.get(text);
    if (!ref) return null;
    return (
      <button
        type="button" id={`agent-ref-${turn.key}-${ref.kind}-${ref.calls[0].id}`}
        title={ref.kind === "commands" ? "Show recorded command results" : "Show recorded edits"}
        className="max-w-full shrink-0 rounded bg-copper/10 px-1 font-mono text-[12.5px] text-copper underline hover:bg-copper/15"
        onClick={() => setDetail({ kind: ref.kind, label: text })}
      >{text}</button>
    );
  };
  return (
    <div ref={ref} className="flex shrink-0 flex-col gap-3 pb-5">
      {prompt?.kind === "user" && (
        <div className="flex flex-col gap-1 rounded-lg bg-card px-3 py-2 font-sans">
          <div className="flex flex-row items-center gap-2 text-[11px] text-ink-muted">
            <span className="font-medium text-copper">{prompt.from ? `↘ ${prompt.from}` : "You"}</span>
            {prompt.ts && <span>{hhmm(prompt.ts)}</span>}
            <span className="flex-1" />
            {prompt.text && <CopyButton id={`agent-copy-prompt-${turn.key}`} text={prompt.text} />}
          </div>
          {(prompt.text || !prompt.images) && (
            <span className="whitespace-pre-wrap text-[13px] text-ink">{prompt.text + (prompt.truncated ? " …" : "")}</span>
          )}
          {prompt.pictures?.length
            ? <SentImages pictures={prompt.pictures} ruled={!!prompt.text} />
            : !!prompt.images && <ImageCount n={prompt.images} />}
        </div>
      )}
      {quiet && work.length > 0 && <Body items={work} results={results} />}
      {answer && (
        <div className="flex min-w-0 flex-col gap-1.5 font-sans">
          <div className="flex flex-row items-center gap-2 text-[12px]">
            <AgentIcon a={{ harness: provider, icon: null }} size={15} />
            <span className="font-semibold text-ink">{providerName}</span>
            {span && <span className="text-[11px] text-ink-muted">{span}</span>}
            <span className="flex-1" />
            <CopyButton id={`agent-copy-reply-${turn.key}`} text={answer.text} />
          </div>
          <InlineCode.Provider value={links ? renderCode : null}>
            <Markdown text={answer.text} size={13.5} className="text-[13.5px] text-ink" onLink={openAgentLink} />
          </InlineCode.Provider>
          {answer.truncated && <span className="text-[11.5px] text-ink-muted">… Reply truncated</span>}
        </div>
      )}
      {activity && (
        <Activity turnKey={turn.key} work={work} results={results} working={working} activity={activity}
          detail={detail} setDetail={setDetail} matches={detail?.label ? links?.get(detail.label)?.calls : undefined} />
      )}
    </div>
  );
}, sameTurn);

const ImageCount = ({ n }: { n: number }) => (
  <span className="flex flex-row items-center gap-1.5 text-[11.5px] text-ink-muted" title="images sent with this message">
    <ImageIcon size={13} />
    <span>{imageCount(n)}</span>
  </span>
);

type Detail = { kind: "commands" | "edits" | "steps"; label?: string };

function Activity({ turnKey, work, results, working, activity, detail, setDetail, matches }: {
  turnKey: number; work: Keyed[]; results: Map<string, Result>; working: boolean;
  activity: ReturnType<typeof turnActivity>; detail: Detail | null; setDetail: (value: Detail | null) => void; matches?: Tool[];
}) {
  const panel = useRef<HostRef>(null);
  useLayoutEffect(() => {
    if (detail) panel.current?.scrollIntoView();
  }, [detail]);
  const { tools, commands, edits, failed, missing, recovered } = activity;
  const detailTitle = { commands: "Command results", edits: "Recorded edits", steps: "Activity in order" };
  const button = (kind: Detail["kind"], label: string, icon: ReactNode, tone = "text-ink-muted") => (
    <button
      type="button" id={`agent-${kind}-${turnKey}`} aria-pressed={detail?.kind === kind} title={detailTitle[kind]}
      className={`flex shrink-0 flex-row items-center gap-1.5 rounded-md border px-2 py-1 font-sans text-[11.5px] ${
        detail?.kind === kind ? "border-copper/50 bg-copper/10 text-copper" : `border-chipline ${tone} hover:bg-hover hover:text-ink`
      }`}
      onClick={() => setDetail(detail?.kind === kind && !matches ? null : { kind })}
    >
      {icon}
      <span>{label}</span>
    </button>
  );
  const latest = tools.at(-1);
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {working && (
        <div className="flex flex-row items-center gap-2 font-sans text-[12px] text-ink-muted">
          <span className="text-live"><TurnMarkIcon className="animate-spin" /></span>
          <span className="min-w-0 flex-1 truncate">
            {latest && !results.has(latest.id) ? `${latest.name} · ${toolArg(latest)}` : "Working…"}
          </span>
        </div>
      )}
      <div className="flex flex-row flex-wrap items-center gap-2">
        {commands.length > 0 && button("commands",
          [`${commands.length} command${commands.length === 1 ? "" : "s"}`, recovered && `${recovered} succeeded on retry`].filter(Boolean).join(" · "),
          <Terminal size={13} />, recovered ? "text-live" : "text-ink-soft")}
        {edits.length > 0 && button("edits", `${edits.length} edit${edits.length === 1 ? "" : "s"}`, <FileDiffIcon size={13} />)}
        {button("steps", tools.length ? `${tools.length} step${tools.length === 1 ? "" : "s"}` : "Activity", <ListTree size={13} />)}
        {failed > 0 && <span className="font-sans text-[11.5px] text-blocked">{`${failed} failed`}</span>}
        {missing > 0 && !working && <span className="font-sans text-[11.5px] text-wait">{`${missing} without a result`}</span>}
      </div>
      {detail && (
        <div ref={panel} id={`agent-detail-${turnKey}`} className="flex min-w-0 flex-col gap-2 rounded-lg border border-line bg-well px-3 py-2">
          <div className="flex flex-row items-center gap-2 font-sans text-[12px]">
            <span className="min-w-0 flex-1 truncate font-medium text-ink">
              {matches ? `${detailTitle[detail.kind]} · ${detail.label}` : detailTitle[detail.kind]}
            </span>
            <button type="button" id={`agent-collapse-${turnKey}`} aria-label="Close activity" className="rounded p-1 text-ink-muted hover:text-ink" onClick={() => setDetail(null)}>
              <X size={14} />
            </button>
          </div>
          <div key={detail.label ?? detail.kind} className="flex max-h-72 flex-col gap-2 overflow-y-auto">
            {detail.kind === "steps" ? <Body items={work} results={results} /> : (
              (matches ?? (detail.kind === "commands" ? commands : edits)).map(tool => (
                <RecordedCall key={tool.id} tool={tool} result={results.get(tool.id)} />
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function RecordedCall({ tool, result }: { tool: Tool; result?: Result }) {
  const diffs = toolDiffs(tool);
  const label = !result ? "No result" : result.error ? "Failed" : "Completed";
  const color = !result ? "text-wait" : result.error ? "text-blocked" : "text-live";
  const command = tool.input.command ?? tool.input.cmd;
  const paths = diffs?.map(d => d.file).filter(Boolean);
  const title = paths ? paths.map(path => path.length > 64 ? `…/${path.split("/").slice(-3).join("/")}` : path).join(", ")
    : Array.isArray(command) ? command.join(" ") : typeof command === "string" ? command : toolArg(tool);
  return (
    <div className="flex min-w-0 shrink-0 flex-col gap-1 border-t border-line pt-2">
      <div className="flex flex-row items-start gap-2">
        <span className={`shrink-0 font-sans text-[11.5px] ${color}`}>{label}</span>
        <span title={paths?.join("\n")} className="min-w-0 flex-1 whitespace-pre-wrap break-all text-ink">{title || tool.name}</span>
        {tool.ts && <span className="shrink-0 font-sans text-[11px] text-ink-muted">{hhmm(tool.ts)}</span>}
      </div>
      {diffs && <Diffs diffs={diffs} />}
      {result && (!diffs || result.error) && (
        <span className={`whitespace-pre-wrap text-[11.5px] ${result.error ? "text-blocked" : "text-ink-muted"}`}>
          {(result.text || "(no output)") + (result.truncated ? "\n… output cut" : "")}
        </span>
      )}
    </div>
  );
}

// a turn's work in order; reads and searches in a row fold into one line
function Body({ items, results }: { items: Keyed[]; results: Map<string, Result> }) {
  const out: ReactNode[] = [];
  let look: Tool[] = [];
  const flush = () => {
    if (look.length === 1) out.push(<ToolLine key={look[0].id} tool={look[0]} result={results.get(look[0].id)} />);
    else if (look.length) {
      const run = look;
      const failed = run.some((t) => results.get(t.id)?.error);
      const missing = run.some((t) => !results.has(t.id));
      out.push(
        <Fold
          key={run[0].id}
          summary={
            <span className="flex flex-row">
              <span className={failed ? "text-blocked" : missing ? "text-wait" : "text-active"}>●</span>
              <span className="whitespace-pre text-ink-muted">{` ${runSentence(run).replace(/^./, (c) => c.toUpperCase())}`}</span>
            </span>
          }
        >
          <div className={`${INDENT} flex flex-col gap-0.5`}>
            {run.map((t) => <ToolLine key={t.id} tool={t} result={results.get(t.id)} />)}
          </div>
        </Fold>,
      );
    }
    look = [];
  };
  for (const { key, item } of items) {
    if (item.kind === "tool" && ["read", "search"].includes(toolKind(item.name))) {
      look.push(item);
      continue;
    }
    if (item.kind === "result") continue; // shown under its call
    flush();
    if (item.kind === "tool") out.push(<ToolLine key={key} tool={item} result={results.get(item.id)} diffOpen />);
    else if (item.kind === "assistant") out.push(<Reply key={key} text={item.text} truncated={item.truncated} />);
    else if (item.kind === "compaction") out.push(<div key={key} className="text-ink-faint">· context compacted</div>);
    else if (item.kind === "thinking") {
      out.push(
        <Fold key={key} className="text-ink-faint" summary={<span className="italic text-ink-faint">✻ Thinking…</span>}>
          <span className={`${INDENT} whitespace-pre-wrap text-ink-faint`}>{item.text}</span>
        </Fold>,
      );
    } else if (item.kind === "note") out.push(<div key={key} className="text-ink-faint">· {item.text}</div>);
  }
  flush();
  return <>{out}</>;
}

function Reply({ text, truncated }: { text: string; truncated: boolean }) {
  return (
    <div className="flex shrink-0 flex-col">
      <WithTables text={text} prose={(prose, first, last) => (prose || first || truncated) && (
        <Plain
          text={prose}
          lead={first && <span className="shrink-0 whitespace-pre text-ink">● </span>}
          tail={last && truncated && <span className="shrink-0 whitespace-pre text-ink-faint"> …</span>}
        />
      )} />
    </div>
  );
}

// `● Edit(total.ts)` with a one-line gist under it; the whole call opens on click
export function ToolLine({ tool, result, diffOpen }: { tool: Tool; result?: Result; diffOpen?: boolean }) {
  if (tool.name === "AskUserQuestion" || tool.name === "request_user_input") {
    const questions = questionsFrom(tool.input);
    if (questions.length) {
      return (
        <Fold summary={
          <span className="flex flex-row items-center gap-2 font-sans">
            <span className="shrink-0 text-ink-muted">{!result ? "Question" : result.error ? "Skipped" : "Answered"}</span>
            <span className="min-w-0 truncate text-ink-soft">{questions.map((q) => q.question).join(" · ")}</span>
          </span>
        }>
          <div className={`flex flex-col gap-1 ${INDENT}`}>
            {questions.map((q, i) => (
              <span key={i} className="whitespace-pre-wrap">{q.question} {q.options.map((o) => o.label).join(" · ")}</span>
            ))}
            {result && <span className="max-h-64 overflow-auto whitespace-pre-wrap text-[11px] text-ink-muted">{result.text}</span>}
          </div>
        </Fold>
      );
    }
  }
  const diffs = toolDiffs(tool);
  const arg = toolArg(tool);
  const tone = !result ? "text-wait" : result.error ? "text-blocked" : "text-active";
  const head = (
    <span className="flex flex-row">
      <span className={`shrink-0 whitespace-pre ${tone}`} title={!result ? "no result yet" : result.error ? "failed" : "done"}>● </span>
      <span className="shrink-0 font-bold text-ink">{tool.name}</span>
      {arg && <span className="min-w-0 break-all">({arg})</span>}
    </span>
  );
  if (diffOpen && diffs) {
    return (
      <div className="flex flex-col">
        {head}
        <div className={INDENT}><Diffs diffs={diffs} /></div>
      </div>
    );
  }
  const add = diffs?.reduce((n, d) => n + d.lines.filter((l) => l.sign === "+").length, 0) ?? 0;
  const del = diffs?.reduce((n, d) => n + d.lines.filter((l) => l.sign === "-").length, 0) ?? 0;
  const last = result?.text.trimEnd().split("\n").pop();
  const gist = diffs ? `+${add} −${del}` : !result ? "…" : last || "(no output)";
  return (
    <Fold
      summary={
        <>
          {head}
          <span className={`truncate ${INDENT} ${result?.error ? "text-blocked" : "text-ink-faint"}`}>⎿ {gist}</span>
        </>
      }
    >
      <div className={`flex flex-col gap-1 ${INDENT}`}>
        {diffs ? <Diffs diffs={diffs} /> : <ToolInput tool={tool} />}
        {result && !diffs && (
          <span className={`max-h-64 overflow-auto whitespace-pre-wrap text-[11px] ${result.error ? "text-blocked" : "text-ink-muted"}`}>
            {(result.text || "(no output)") + (result.truncated ? "\n… output cut" : "")}
          </span>
        )}
      </div>
    </Fold>
  );
}

export function Diffs({ diffs }: { diffs: FileDiff[] }) {
  return (
    <div className="flex max-h-72 flex-col overflow-auto text-[11px]">
      {diffs.map((d, i) => (
        <div key={i} className="flex shrink-0 flex-col">
          {diffs.length > 1 && <div className="text-ink-faint">{d.file}</div>}
          {d.lines.map((l, j) => (
            <div key={j} className={`shrink-0 whitespace-pre px-1.5 ${l.sign === "+" ? "bg-active/10 text-active" : "bg-blocked/10 text-blocked"}`}>
              {l.sign} {l.text}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

export function ToolInput({ tool }: { tool: Tool }) {
  const { input } = tool;
  const s = (v: unknown) => (typeof v === "string" ? v : undefined);
  const body = s(input.command) ?? s(input.content) ?? s(input.input) ?? JSON.stringify(input, null, 2);
  return <span className="max-h-64 overflow-auto whitespace-pre-wrap text-[11px] text-ink-muted">{body}</span>;
}

export function resultsOf(items: Keyed[]) {
  const out = new Map<string, Result>();
  for (const { item } of items) if (item.kind === "result") out.set(item.toolId, item);
  return out;
}

export function HistoryChanges({ items, more }: { items: Keyed[]; more: boolean }) {
  const changes = useMemo(() => fileChanges(items), [items]);
  if (!changes.length) return null;
  return (
    <div className="flex shrink-0 flex-col gap-1.5">
      <div className={SECTION_LABEL}>RECORDED EDITS{more ? " · LOADED" : ""}</div>
      {changes.map((c) => (
        <div key={c.file} className="flex flex-row gap-2 font-mono text-[11px]" title={c.file}>
          <span className="min-w-0 flex-1 truncate text-ink-soft">{c.file.split("/").pop()}</span>
          <span className="text-active">+{c.add}</span>
          {c.del > 0 && <span className="text-blocked">−{c.del}</span>}
        </div>
      ))}
    </div>
  );
}

// the right rail: the caller's own section, files changed and a prompt index to jump between turns
export function HistoryRail(
  { side, items, turns, more, onJump }: { side?: ReactNode; items: Keyed[]; turns: Turn[]; more: boolean; onJump: (key: number) => void },
) {
  const prompts = turns.filter((t) => t.prompt);
  // hidden to a thin strip, for more room; remembered across views
  const [shown, setShown] = useLocalStorage("trame:termHistoryRail", true, BOOL_CODEC);
  const toggle = (
    <button
      type="button"
      id="history-rail-toggle"
      title={shown ? "hide the side panel" : "show the side panel"}
      className="flex h-6 w-6 items-center justify-center rounded-md text-ink-faint hover:bg-hover hover:text-ink"
      onClick={() => setShown(!shown)}
    >
      {shown ? "»" : "«"}
    </button>
  );
  if (!shown) return <div className="flex w-9 shrink-0 flex-col items-center border-l border-line py-3">{toggle}</div>;
  return (
    <div id="history-rail" className="relative flex w-60 shrink-0 flex-col gap-5 overflow-y-auto border-l border-line px-4 py-4 text-[12px]">
      <div className="absolute right-2 top-2.5">{toggle}</div>
      {side}
      <HistoryChanges items={items} more={more} />
      <div className="flex shrink-0 flex-col gap-0.5">
        <div className={`${SECTION_LABEL} mb-1`}>PROMPTS</div>
        {more && <span className="px-1.5 text-ink-faint">earlier ones above ↑</span>}
        {prompts.map((t) => (
          <button
            key={t.key}
            type="button"
            className="flex flex-col rounded-md px-1.5 py-1 text-left text-ink-soft hover:bg-hover hover:text-ink"
            onClick={() => onJump(t.key)}
          >
            <span className="font-mono text-[10.5px] text-ink-faint">{hhmm(t.prompt!.item.ts)}</span>
            {t.prompt!.item.kind === "user" && (t.prompt!.item.text || !t.prompt!.item.images
              ? <span className="line-clamp-2">{t.prompt!.item.text}</span>
              : <ImageCount n={t.prompt!.item.images} />)}
          </button>
        ))}
      </div>
    </div>
  );
}
