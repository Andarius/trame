// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/agents/AgentView.tsx (licenses/trame-MIT.txt).
import { LoaderCircle } from "lucide-react";
import { memo, type ReactNode, type Ref, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Markdown } from "../md/md";
import { Popover } from "../plugins/web-api-overlays";
import { pressed } from "../app/keymap";
import type { HostRef } from "../reconciler";
import type { EditorSelection } from "../reconciler/jsx-runtime";
import { useScale } from "../settings/preferences";
import { AgentIcon, SECTION_LABEL } from "../term/controls";
import { finalReply, type Keyed, type Tool, toolArg, toolDiffs, toTurns } from "./agent-history";
import {
  type CommandChoice,
  type Interaction,
  isAcp,
  modelOf,
  modeFor,
  modesFor,
  type Provider,
  PROVIDER_NAME,
  REQUEST_LABEL,
  type Reply,
  restartRun,
  startRun,
  listenOnRelay,
  runHook,
  runToTerminal,
  type RunState,
  type RunStatus,
  remoteRun,
  useAgentRun,
} from "./agent-run";
import { openAgentLink } from "./agent-links";
import { appendTask, conversationDetails, type RunSidebar } from "./agent-sidebar";
import { runSession } from "../term/agent-inbox";
import { Diffs, HistoryChanges, HistoryRail, jumpTo, type Pin, pinOnScroll, resultsOf, ToolInput, type TurnRefs, TurnView, WithTables } from "./AgentHistory";
import { QuestionCard } from "./QuestionCard";
import { AccountDot, AccountTag } from "./claude-accounts";
import { isAway, movable } from "./move";
import { MoveBanner, MoveDialog } from "./MoveRun";
import { type PromptDraft, refusal, type RunNow } from "./prompt-draft";
import { AddImages, ImageRows, ImageViewer } from "./PromptImages";
import { sentPrompts } from "./prompt-recall";
import { useDraft, useImageNames, useLasting, useNotice, usePromptDraft } from "./use-prompt-draft";

const STATUS: Record<RunStatus, { label: string; tone: string }> = {
  starting: { label: "starting", tone: "text-ink-faint" },
  ready: { label: "ready", tone: "text-live" },
  busy: { label: "working", tone: "text-live" },
  interrupting: { label: "stopping the turn", tone: "text-wait" },
  stopped: { label: "stopped", tone: "text-ink-faint" },
  failed: { label: "failed", tone: "text-blocked" },
};
const btn = "rounded-md border border-line px-2.5 py-1 text-[12px] text-ink-soft hover:text-ink disabled:opacity-50";
const BOTTOM = 1e9;

// The conversation, pending requests and composer for a supervised run.
// Memoized: the app keeps visited runs mounted behind the dock, so its own renders must not reach them.
export const AgentView = memo(function AgentView(
  { runId, thisNode, active = true, onClosed, onTerminal, onSidebar, onOpenRun }: {
    runId: string;
    // this computer's id among the user's machines
    thisNode?: string;
    active?: boolean;
    onClosed: (id: string) => void;
    onTerminal: (term: string) => void;
    onSidebar?: (sidebar: RunSidebar | null) => void;
    // shows another run, `<machine>/<run id>` for one elsewhere; without it a run can't be moved from here
    onOpenRun?: (id: string) => void;
  },
) {
  const run = useAgentRun(runId);
  const remote = useMemo(() => remoteRun(runId), [runId]);
  const { state, writer, send: sendCommand } = run;
  // a remote run restarts over its own socket: its machine checks this one still drives it
  const restart = useCallback(async () => {
    if (!remote) return void await restartRun(runId);
    const r = await sendCommand("restart");
    if (!r.accepted) throw new Error(r.reason ?? "refused");
  }, [remote, runId, sendCommand]);
  const now: RunNow = {
    status: state?.status, writer, connected: run.connected, epoch: run.epoch, canResume: state?.capabilities?.resume !== false,
  };
  const { draft, submit } = usePromptDraft(runId, {
    run: now,
    send: useCallback((message) => sendCommand("prompt", message), [sendCommand]),
    restart,
  });
  const notice = useNotice(draft);
  const setNotice = draft.tell;
  const [moving, setMoving] = useState(false);
  // ⌘N: another run of this agent, on its account and in its folder
  const { cwd, sessionId, provider: harness, account, model, droppedItems } = state ?? {};
  useEffect(() => {
    if (!active || remote || !onOpenRun || !cwd) return;
    const same = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !pressed("term.newSame", e)) return;
      e.preventDefault();
      if (!e.repeat) startRun({ cwd, provider: harness, account: account ?? undefined }).then((r) => onOpenRun(r.id), (x: Error) => setNotice(x.message));
    };
    window.addEventListener("keydown", same);
    return () => window.removeEventListener("keydown", same);
  }, [active, remote, onOpenRun, cwd, harness, account]);
  const items = useMemo<Keyed[]>(
    () => (state?.items ?? []).map((item, i) => ({ key: (state?.droppedItems ?? 0) + i, item })),
    [state?.items, state?.droppedItems],
  );
  const turns = useMemo(() => {
    // The pending question already has an interactive row below the transcript.
    const pending = state?.interactions.filter((x) => x.kind === "question").map((x) => x.toolUseId);
    return toTurns(pending?.length ? items.filter(({ item }) => item.kind !== "tool" || !pending.includes(item.id)) : items);
  }, [items, state?.interactions]);
  const draftTask = useRef<(item: string) => void>(null);
  const localTools = !remote && !!onSidebar;
  const status = state?.status;
  const canDraft = writer && status === "ready" && !state?.interactions.length;
  useLayoutEffect(() => {
    if (active && !remote && onSidebar) return () => onSidebar(null);
  }, [active, remote, onSidebar]);
  // Only the visible conversation supplies the shared tools. Streaming text stays in the transcript.
  useLayoutEffect(() => {
    if (!active || remote || !onSidebar) return;
    if (!status || cwd === undefined || sessionId === undefined || run.gone) {
      onSidebar(null);
      return;
    }
    const agent = runSession({ id: runId, cwd, sessionId, provider: harness, status, account });
    const { links, ...tasks } = conversationDetails(turns, agent.busy);
    onSidebar({
      ...agent, ...tasks, model,
      conversation: {
        runId, cwd, links, draft: canDraft ? (item) => draftTask.current?.(item) : undefined,
        changes: <HistoryChanges items={items} more={!!droppedItems} />,
      },
    });
  }, [active, remote, onSidebar, runId, run.gone, status, cwd, sessionId, harness, account, model, turns, canDraft, items, droppedItems]);
  const results = useMemo(() => resultsOf(items), [items]);
  const scroller = useRef<HostRef>(null);
  const request = useRef<HostRef>(null);
  const turnRefs = useRef<TurnRefs>(new Map());
  const pin = useRef<Pin>({ pinned: true, height: 0 });
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && pin.current.pinned) el.scrollTo({ top: BOTTOM });
  }, [items, state?.partial, state?.interactions]);

  useEffect(() => {
    // a remote run says why it was refused instead of closing
    if (!run.gone || remote) return;
    draft.clear();
    onClosed(runId);
  }, [run.gone, onClosed, runId, remote, draft]);
  const sent = useMemo(() => sentPrompts(state?.items ?? []), [state?.items]);
  // the composer keeps stable callbacks, so streaming renders never reach it
  const latest = useRef({
    interrupt: () => {},
    cycleMode: () => {},
  });
  const interrupt = useCallback(() => latest.current.interrupt(), []);
  const cycleMode = useCallback(() => latest.current.cycleMode(), []);
  const send = async (kind: string, payload?: Record<string, unknown>) => {
    const r = await sendCommand(kind, payload);
    setNotice(r.accepted ? null : r.reason ?? "refused");
    return r;
  };

  if (run.gone) {
    return (
      <div className="flex flex-col items-start gap-2 px-8 py-7 text-[12.5px] text-ink-muted">
        {remote
          ? `${remote.node} can't show this run: ${run.goneReason ?? "it ended"}.`
          : "This agent run has ended and Trame no longer holds it."}
        <button type="button" className={btn} onClick={() => onClosed(runId)}>Close</button>
      </div>
    );
  }
  if (!state) return <span className="px-8 py-7 text-[12.5px] text-ink-faint">connecting to the agent…</span>;

  const asking = state.interactions.some((x) => x.kind === "question");
  const busy = state.status === "busy" || state.status === "interrupting";
  const ended = state.status === "stopped" || state.status === "failed";
  const pending = ended || state.status === "interrupting" ? undefined : state.interactions[0];
  const folder = state.cwd.split("/").pop() || state.cwd;
  const provider = state.provider ?? "claude";
  const who = PROVIDER_NAME[provider];
  const modes = modesFor(state);
  const { canResume } = now;
  const away = isAway(state.move);
  const canMove = run.control && !!onOpenRun && !state.move && !state.sandboxed && movable(provider);
  const canHandoff = !away && (state.capabilities?.resumeInTerminal ?? !isAcp(provider));
  const toTerminal = () => runToTerminal(runId).then((r) => onTerminal(r.term), (e: Error) => setNotice(e.message));
  const resume = () => void restart().then(() => setNotice(null), (e: Error) => setNotice(e.message));
  const copyHook = () =>
    runHook(runId).then(
      (h) =>
        navigator.clipboard.writeText(
          `curl -X POST ${h.url} -H '${h.header}: ${h.token}' -H 'content-type: application/json' -d '{"text":"…","from":"my-hook"}'`,
        ).then(() => setNotice("hook command copied")),
      (e: Error) => setNotice(e.message),
    );
  const resumable = ended && canResume && !away
    ? [{ key: "resume", label: "Resume", hint: "start the agent again on this conversation", run: resume }]
    : [];
  const move = canMove && state.sessionId
    ? [{
      key: "move",
      label: remote ? "Continue on this computer" : "Continue on another machine",
      hint: remote ? "bring the conversation and its folder's work here" : "take the conversation and this folder's work there",
      run: () => setMoving(true),
    }]
    : [];
  // the rest (a shell, its hook, the relay) belongs to the machine the run is on
  const remoteActions = ended || !remote ? [...resumable, ...move] : [
    ...move,
    { key: "stop", label: "Stop this agent", hint: `end it on ${remote.node}; Resume starts it again`, run: () => void send("stop") },
  ];
  const bar = (
    <RunBar
      state={state}
      folder={folder}
      writer={writer}
      connected={run.connected}
      onReview={pending ? () => request.current?.scrollIntoView() : undefined}
      send={send}
      actions={remote ? remoteActions : [
        ...resumable,
        ...(canHandoff && state.sessionId && !busy && state.interactions.length === 0
          ? [{ key: "terminal", label: "Continue in terminal", hint: "stop this run and resume it in a Trame shell", run: toTerminal }]
          : []),
        ...move,
        { key: "hook", label: "Copy hook command", hint: "a curl a cron, CI or script can wake this run with", run: copyHook },
        {
          key: "relay",
          label: state.relay ? "Stop listening on the agent relay" : "Listen on the agent relay",
          hint: state.relay
            ? "other machines' agents no longer reach this run"
            : "messages your relay peers send arrive here (one run listens at a time)",
          run: () => void listenOnRelay(runId, !state.relay).catch((e: Error) => setNotice(e.message)),
        },
      ]}
    />
  );
  // Shift+Tab steps through the modes, as in the CLI
  latest.current = {
    interrupt: () => void send("interrupt"),
    cycleMode: () => {
      if (!modes.length || !writer) return;
      const current = modeFor(state, modes);
      const i = modes.findIndex((choice) => choice === current);
      void send("setMode", { mode: modes[(i + 1) % modes.length].value });
    },
  };
  return (
    <div id="agent-view" className="flex h-full min-h-0 flex-col">
      {state.status === "failed" && (
        <div className="shrink-0 whitespace-pre-wrap border-b border-blocked/40 bg-blocked/10 px-6 py-2 font-mono text-[11.5px] text-blocked">
          {state.error ?? "the agent stopped unexpectedly"}
        </div>
      )}
      {moving && (
        <MoveDialog mover={{ run: runId }} provider={provider} working={!ended && state.status !== "ready"}
          talk={`${state.items.filter((i) => i.kind === "user" || i.kind === "assistant").length}${state.droppedItems ? "+" : ""} messages`}
          onClose={() => setMoving(false)} />
      )}
      {/* until this computer's id is known, a remote run's banner could name the wrong machine */}
      {state.move && (!remote || thisNode) && (
        <MoveBanner runId={runId} move={state.move} thisNode={thisNode} control={run.control} onOpen={onOpenRun}
          onResume={remote && !writer ? undefined : resume} onError={setNotice} />
      )}
      {remote && !away && run.connected && (writer || !run.control) && (
        <div id="agent-remote-banner" className="flex shrink-0 flex-row items-center gap-3 border-b border-line bg-wait/10 px-6 py-1.5 text-[12px] text-ink-soft">
          {writer
            ? `This agent runs on ${remote.node}. What you send and approve here happens there.`
            : `Watching this run on ${remote.node}. Prompts and approvals are made on that machine.`}
        </div>
      )}
      {run.control && !writer && run.connected && (
        <div className="flex shrink-0 flex-row items-center gap-3 border-b border-line bg-wait/10 px-6 py-1.5 text-[12px] text-ink-soft">
          {run.free
            ? "No window is driving this run."
            : `${run.writerOn ?? (remote ? `A window on ${remote.node}` : "Another window")} is driving this run; this one is watching.`}
          <button type="button" id="agent-take-over" className="text-copper hover:text-ink" onClick={run.takeOver}>Take over</button>
        </div>
      )}
      <div className="flex min-h-0 flex-1 flex-row">
        <div className="flex min-w-0 flex-1 flex-col">
          {/* a cached region: the composer's focus and text do not rebuild the transcript */}
          <div className="contain-strict flex min-h-0 flex-1 flex-col">
            <div
              ref={scroller}
              id="agent-view-scroller"
              className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-4 font-mono text-[12px] leading-[1.55] text-ink-soft"
              onScroll={pinOnScroll(pin.current)}
            >
              {state.droppedItems > 0 && <span className="text-ink-faint">… {state.droppedItems} earlier items are in the transcript</span>}
              {!items.length && <span className="text-ink-faint">Nothing said yet. Write below to start.</span>}
              {turns.map((t, i) => (
                <TurnView
                  key={t.key}
                  provider={provider}
                  turn={t}
                  results={results}
                  refs={turnRefs.current}
                  working={busy && !asking && i === turns.length - 1 && !finalReply(t)}
                />
              ))}
              {state.partial && (
                <div className="flex shrink-0 flex-row text-ink">
                  <span className="shrink-0 whitespace-pre text-ink">● </span>
                  <WithTables text={state.partial} prose={(prose, _, last) => (prose || last) && (
                    <span className="min-w-0 whitespace-pre-wrap">
                      {prose}
                      {last && <span className="animate-pulse text-copper">▍</span>}
                    </span>
                  )} />
                </div>
              )}
              {state.interactions.map((x) => (
                <div key={x.requestId} ref={x === pending ? request : undefined} className="flex shrink-0 flex-col">
                  <InteractionCard x={x} who={who} provider={provider} disabled={!writer} send={send} />
                </div>
              ))}
            </div>
          </div>
          {notice && <span className="px-6 pb-1 text-[11.5px] text-blocked">{notice}</span>}
          <Composer
            draftTask={draftTask}
            bar={bar}
            who={who}
            commands={state.commands}
            sent={sent}
            ready={!refusal(now)}
            stopped={ended}
            canResume={canResume}
            busy={busy}
            pending={pending?.kind}
            active={active}
            draft={draft}
            onSend={submit}
            onInterrupt={interrupt}
            onCycleMode={cycleMode}
            watching={away || (!!remote && !run.control)}
            asking={asking}
          />
        </div>
        {!localTools && (
          <HistoryRail
            items={items}
            turns={turns}
            more={state.droppedItems > 0}
            onJump={(key) => {
              pin.current.pinned = false;
              jumpTo(scroller.current, turnRefs.current, key);
            }}
          />
        )}
      </div>
    </div>
  );
});

// 12px mono at the page's 1.5 line height, plus the box's py-1
const LINE = 18;
const PAD = 8;

// Follows the draft by itself, so streaming renders never touch what is being typed.
const Composer = memo(function Composer(
  { draftTask, bar, who, commands, sent, ready, active, stopped, canResume, busy, pending, draft, onSend, onInterrupt, onCycleMode, watching, asking }: {
    draftTask: Ref<(item: string) => void>;
    asking: boolean;
    bar: ReactNode;
    // a run whose machine lets this one only watch: its status line, nothing to type or stop
    watching?: boolean;
    commands?: CommandChoice[];
    // the prompts typed in this conversation, for Up and Down
    sent: readonly string[];
    stopped: boolean;
    canResume: boolean;
    onCycleMode: () => void;
    who: string;
    ready: boolean;
    active: boolean;
    busy: boolean;
    pending?: Interaction["kind"];
    draft: PromptDraft;
    onSend: () => void;
    onInterrupt: () => void;
  },
) {
  const { text, images, reading, sending } = useDraft(draft);
  const slowRead = useLasting(reading > 0);
  const [focused, setFocused] = useState(false);
  const [width, setWidth] = useState(0);
  const scale = useScale();
  const [viewed, setViewed] = useState<number | null>(null);
  const viewedAt = images.findIndex((image) => image.key === viewed);
  const viewing = viewedAt >= 0;
  const box = useRef<HostRef>(null);
  const names = useImageNames(draft, box);
  useEffect(() => {
    if (viewing) return () => box.current?.focus();
  }, [viewing]);
  const noImages = !!sending || (stopped && !canResume);
  const addImages = (files: File[] | Promise<File[]>) =>
    void (noImages ? Promise.resolve(files).catch(() => {}) : draft.add(files));
  useImperativeHandle(draftTask, () => (item) => {
    if (!ready || !active || asking || watching || sending) return;
    const next = appendTask(text, item);
    draft.setText(next);
    box.current?.focus();
    box.current?.setSelectionRange(next.length, next.length);
  });
  const commandDraft = ready && text.startsWith("/") && !/\s/.test(text);
  const matches = commandDraft ? commands?.filter(({ name }) => name.startsWith(text.slice(1))) : undefined;
  useEffect(() => {
    if (ready && active && !asking && !viewing) box.current?.focus();
  }, [ready, active, asking, viewing]);
  const empty = !text.trim() && !images.length && !reading;
  const rows = Math.min(8, Math.max(1, text.split("\n").length));
  if (watching || asking) {
    return (
      <div className="flex shrink-0 flex-row items-center gap-0.5 px-5 pb-3 pt-2">
        {bar}
        {!watching && busy && (
          <button type="button" id="agent-stop" className="ml-auto text-[12px] text-ink-muted hover:text-blocked" onClick={onInterrupt}>
            Stop turn
          </button>
        )}
      </div>
    );
  }
  return (
    <div className="flex shrink-0 flex-col px-4 pb-3 pt-2">
      {!!matches?.length && (
        <div aria-label="Available commands" className="mb-1 flex max-h-40 flex-col overflow-y-auto rounded-lg border border-line bg-panel p-1">
          {matches.map(({ name, description, input }) => (
            <button
              key={name}
              type="button"
              className="flex w-full shrink-0 flex-row items-baseline gap-2 rounded px-2 py-1 text-left text-[12px] text-ink-soft hover:bg-hover focus-visible:bg-hover"
              onClick={() => {
                draft.setText(`/${name} `);
                box.current?.focus();
              }}
            >
              <span className="shrink-0 font-mono text-ink">/{name}</span>
              {input?.hint && <span className="font-mono text-ink-faint">{input.hint}</span>}
              <span>{description}</span>
            </button>
          ))}
        </div>
      )}
      {/* the images are drawn above the text but follow it, as Shift+Tab in the text steps through the modes */}
      <div onLayout={(rect) => setWidth(rect.width / scale)}
        className={`flex flex-col-reverse rounded-xl border bg-panel font-mono text-[12px] ${focused ? "border-copper/60" : "border-chipline"}`}>
        <div className="flex flex-row items-center gap-0.5 py-1.5 pl-3 pr-1.5">
          <textarea
            ref={box}
            id="agent-composer"
            className={`min-w-0 flex-1 resize-none bg-transparent py-1 outline-none placeholder:text-ink-faint ${sending ? "text-ink-muted" : "text-ink"}`}
            style={{ height: (rows * LINE + PAD) * scale }}
            placeholder={stopped
              ? canResume ? `Stopped · write to resume ${who}` : `${who} has stopped`
              : pending
              ? REQUEST_LABEL[pending]
              : ready
              ? `Message ${who}…`
              : busy
              ? `${who} is working · Esc to stop`
              : "waiting for the agent"}
            value={text}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            // locked, not disabled, while it sends: a disabled box can't keep the focus
            onChange={(e) => draft.setText(e.target.value)}
            onPaste={(e) => addImages(e.files)}
            onSelect={(e) => names.select(e as unknown as EditorSelection)}
            onKeyDown={(e) => {
              const { isComposing: composing, firstLine, lastLine } = e as unknown as EditorSelection;
              if (e.key === "Enter" && !e.shiftKey && !composing) {
                e.preventDefault();
                onSend();
              } else if (e.key === "Escape" && draft.stop()) {
                e.preventDefault();
              } else if (e.key === "Escape" && busy) {
                e.preventDefault();
                onInterrupt();
              } else if (e.key === "Tab" && e.shiftKey) {
                e.preventDefault();
                onCycleMode();
              } else if (
                (e.key === "ArrowUp" ? firstLine : e.key === "ArrowDown" && lastLine) && !composing
                && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && draft.recall(sent, e.key === "ArrowUp")
              ) {
                e.preventDefault();
                const end = draft.state.text.length;
                box.current?.setSelectionRange(end, end);
              }
            }}
          />
          <AddImages disabled={noImages} onFiles={addImages} />
          {/* send while ready, stop while it works, as other agent apps do */}
          {busy
            ? (
              <button
                type="button"
                id="agent-stop"
                title="stop this turn (Esc)"
                className="group flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-ink-soft hover:bg-hover hover:text-blocked"
                onClick={onInterrupt}
              >
                {/* bg-current takes the button's text colour */}
                <span className="h-2.5 w-2.5 rounded-[2px] bg-ink-soft group-hover:bg-blocked" />
              </button>
            )
            : (
              <button
                type="button"
                id="agent-send"
                title={sending ? "sending…" : "send (Enter · Shift+Enter for a new line)"}
                disabled={!ready || !!sending || empty}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[14px] text-ink-soft hover:bg-hover hover:text-ink disabled:opacity-30"
                onClick={() => {
                  onSend();
                  // Esc is heard by the box
                  box.current?.focus();
                }}
              >
                {sending ? <LoaderCircle size={14} className="animate-spin" /> : "↵"}
              </button>
            )}
        </div>
        <ImageRows images={images} reading={slowRead} sending={sending} width={width}
          onName={names.insert}
          onView={setViewed}
          onRemove={(key, next) => {
            names.remove(key);
            (next ?? box.current)?.focus();
          }}
        />
      </div>
      {viewing && (
        <ImageViewer
          images={images}
          at={viewedAt}
          onView={setViewed}
          onRemove={sending ? undefined : () => {
            setViewed((images[viewedAt + 1] ?? images[viewedAt - 1])?.key ?? null);
            names.remove(images[viewedAt].key);
          }}
          onClose={() => setViewed(null)}
        />
      )}
      <div className="flex flex-row items-center gap-0.5 pl-1 pt-1">{bar}</div>
    </div>
  );
});

type Send = (kind: string, payload?: Record<string, unknown>) => Promise<Reply>;
const card = "my-2 flex shrink-0 flex-col gap-2 rounded-lg border border-copper/50 bg-copper/5 px-4 py-3 font-sans text-[12.5px] text-ink";
const field = "rounded-md border border-line bg-transparent px-2 py-1 text-[12px] outline-none focus:border-copper/60";

// A request the agent is blocked on: a tool to allow, questions to answer or a plan to review.
function InteractionCard(
  { x, who, provider, disabled, send }: { x: Interaction; who: string; provider: Provider; disabled: boolean; send: Send },
) {
  const [message, setMessage] = useState("");
  const answer = (decision: string, extra: Record<string, unknown> = {}) =>
    void send("answer", { requestId: x.requestId, decision, message, ...extra });
  if (x.kind === "question") {
    return (
      <QuestionCard request={x} disabled={disabled}
        onReply={(decision, answers) => send("answer", { requestId: x.requestId, decision, answers })} />
    );
  }
  if (x.kind === "plan") {
    return (
      <div id={`agent-interaction-${x.requestId}`} className={card}>
        <div className={SECTION_LABEL}>PLAN TO APPROVE</div>
        <Markdown className="text-[12.5px] text-ink-soft" text={String(x.input.plan ?? "")} onLink={openAgentLink} />
        <textarea
          className={`${field} h-[48px]`}
          placeholder="What should change? (for Revise)"
          value={message}
          onChange={(e) => setMessage(e.target.value)}
        />
        <div className="flex flex-row gap-2">
          <button type="button" id="agent-plan-accept" className={`${btn} border-copper/60 bg-copper/10 text-ink`} disabled={disabled} onClick={() => answer("accept")}>
            Accept plan
          </button>
          <button type="button" className={btn} disabled={disabled || !message.trim()} onClick={() => answer("revise")}>
            Revise
          </button>
        </div>
      </div>
    );
  }
  const tool: Tool = { kind: "tool", id: x.toolUseId ?? x.requestId, name: x.tool, input: x.input };
  const diffs = toolDiffs(tool);
  return (
    <div id={`agent-interaction-${x.requestId}`} className={card}>
      <div className="flex flex-row flex-wrap items-center gap-1.5">
        <AgentIcon a={{ harness: provider, icon: null }} />
        <span>{who} wants to use</span>
        <span className="font-mono font-bold">{x.tool}</span>
        {toolArg(tool) && <span className="font-mono">({toolArg(tool)})</span>}
      </div>
      <div className="flex flex-col font-mono text-[11.5px]">{diffs ? <Diffs diffs={diffs} /> : <ToolInput tool={tool} />}</div>
      {provider === "claude" && (
        <input
          className={field}
          placeholder="Tell Claude why (optional, sent with Deny)"
          value={message}
          onChange={(e) => setMessage(e.target.value)}
        />
      )}
      <div className="flex flex-row flex-wrap gap-2">
        {(!x.decisions || x.decisions.includes("allow")) && (
          <button type="button" id="agent-allow" className={`${btn} border-copper/60 bg-copper/10 text-ink`} disabled={disabled} onClick={() => answer("allow")}>
            {x.decisionLabels?.allow || "Allow"}
          </button>
        )}
        {x.decisions?.includes("allowSession") && (
          <button type="button" className={btn} disabled={disabled} onClick={() => answer("allowSession")}>
            {x.decisionLabels?.allowSession || "Allow for session"}
          </button>
        )}
        <button type="button" id="agent-deny" className={btn} disabled={disabled} onClick={() => answer("deny")}>
          {x.decisionLabels?.deny || "Deny"}
        </button>
      </div>
    </div>
  );
}

type Choice = { key: string; label: string; hint?: string | null; badge?: string; on: boolean };

// Mode, model and effort under the composer, each a menu like Claude Code's own: number keys pick
type Action = { key: string; label: string; hint: string; run: () => void };
type MenuName = "mode" | "model" | "effort" | "more";

function RunBar(
  { state, folder, writer, connected, onReview, send, actions }: {
    state: RunState;
    folder: string;
    writer: boolean;
    connected: boolean;
    onReview?: () => void;
    send: Send;
    actions: Action[];
  },
) {
  const [open, setOpen] = useState<MenuName | null>(null);
  const ended = state.status === "stopped" || state.status === "failed" || state.status === "starting";
  const model = modelOf(state);
  const models = state.models ?? [];
  const efforts = model?.efforts ?? [...new Set(models.flatMap((m) => m.efforts ?? []))];
  const restarts = !!state.capabilities?.effortRestarts;
  const modes = modesFor(state);
  const mode = modeFor(state, modes);
  const menus: Record<MenuName, { kind: string; field: string; title: string; items: Choice[]; footer?: string }> = {
    mode: {
      kind: "setMode",
      field: "mode",
      title: "Mode",
      items: modes.map((m) => ({ key: m.value, label: m.label, hint: m.description, on: m === mode })),
      footer: !state.provider || state.provider === "claude" ? "Bypassing permissions stays in the terminal" : undefined,
    },
    model: {
      kind: "setModel",
      field: "model",
      title: "Model",
      items: models.map((m) => ({ key: m.value, label: m.label, hint: m.description, on: m === model })),
    },
    effort: {
      kind: "setEffort",
      field: "effort",
      title: "Effort",
      items: efforts.map((e) => ({ key: e, label: e[0].toUpperCase() + e.slice(1), on: e === state.effort })),
      footer: restarts ? "Claude takes a new effort by resuming the conversation" : "Applies from the next turn",
    },
    more: {
      kind: "",
      field: "",
      title: "Run",
      items: actions.map((a) => ({ key: a.key, label: a.label, hint: a.hint, on: false })),
    },
  };
  const pick = (which: MenuName, key: string) => {
    setOpen(null);
    if (which === "more") return actions.find((a) => a.key === key)?.run();
    void send(menus[which].kind, { [menus[which].field]: key });
  };
  useEffect(() => {
    if (!open) return;
    const keys = (e: KeyboardEvent) => {
      const n = Number(e.key);
      const item = Number.isInteger(n) ? menus[open].items[n - 1] : undefined;
      if (!item) return;
      e.preventDefault();
      pick(open, item.key);
    };
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  });
  // the menu's anchor sits before the chip, so it opens above the bar
  const chip = (which: MenuName, label: ReactNode, disabled: boolean) => (
    <span className="relative flex flex-col">
      {open === which && <Menu {...menus[which]} which={which} onPick={(k) => pick(which, k)} onClose={() => setOpen(null)} />}
      <button
        type="button"
        id={`agent-${which}`}
        disabled={disabled}
        className={`rounded-md px-1.5 py-0.5 text-[12px] hover:bg-hover hover:text-ink disabled:opacity-50 ${
          which === "effort" ? "text-ink-faint" : "text-ink-soft"
        }`}
        onClick={() => setOpen(open === which ? null : which)}
      >
        {label}
      </button>
    </span>
  );
  const status = state.interactions.some((x) => x.kind === "question")
    ? { label: "awaiting reply", tone: "text-wait" }
    : STATUS[state.status];
  return (
    <>
      <span className="flex min-w-0 flex-row items-center gap-1.5 text-[12px]" title={state.cwd}>
        <AccountDot dir={state.account}><AgentIcon a={{ harness: state.provider ?? "claude", icon: null }} /></AccountDot>
        <AccountTag dir={state.account} />
        <span className="truncate text-ink-soft">{folder}</span>
        {onReview ? (
          <button type="button" id="agent-review" title="Jump to the pending request" onClick={onReview}
            className="shrink-0 rounded bg-wait/[0.12] px-1.5 py-0.5 text-wait hover:bg-wait/20">↓ Needs you</button>
        ) : state.status !== "ready" && <span className={`shrink-0 ${status.tone}`}>· {status.label}</span>}
        {(state.queued ?? 0) > 0 && <span className="shrink-0 text-wait" title="messages waiting for an idle moment">· {state.queued} queued</span>}
        {state.relay && (
          <span className={`shrink-0 ${state.relayError ? "text-blocked" : "text-ink-faint"}`} title={state.relayError ?? "listening on the agent relay"}>
            · relay{state.relayError ? " ✕" : ""}
          </span>
        )}
        {!connected && <span className="shrink-0 text-wait">· reconnecting…</span>}
      </span>
      <span className="ml-auto" />
      {models.length > 0 && chip("model", model?.label ?? state.model ?? "Model", !writer || ended)}
      {efforts.length > 0 &&
        chip("effort", state.effort ? state.effort[0].toUpperCase() + state.effort.slice(1) : "Default effort", !writer || state.status !== "ready")}
      {modes.length > 0 && chip("mode", mode?.label ?? state.mode ?? "Mode", !writer || ended)}
      {actions.length > 0 && chip("more", "⋯", !writer)}
    </>
  );
}

function Menu(
  { which, title, items, footer, onPick, onClose }: {
    which: MenuName;
    title: string;
    items: Choice[];
    footer?: string;
    onPick: (key: string) => void;
    onClose: () => void;
  },
) {
  return (
    <Popover portal onClose={onClose} className="w-72">
      <div id={`agent-${which}-menu`} className="px-2 pb-1 pt-0.5 text-[11px] text-ink-faint">{title}</div>
      {items.map((it, i) => (
        <button
          key={it.key}
          id={`agent-${which}-option-${it.key}`}
          type="button"
          className="flex w-full shrink-0 flex-row items-start gap-3 rounded-md px-2 py-1.5 text-left hover:bg-active-row"
          onClick={() => onPick(it.key)}
        >
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="text-[12.5px] text-ink">{it.label}</span>
            {it.hint && <span className="text-[11.5px] leading-snug text-ink-muted">{it.hint}</span>}
          </span>
          <span className="w-4 pt-0.5 text-center text-copper">{it.on ? "✓" : ""}</span>
          {i < 9 && <span className="w-3 pt-0.5 text-right text-[11px] text-ink-faint">{i + 1}</span>}
        </button>
      ))}
      {footer && <div className="mt-1 border-t border-line px-2 pt-1.5 text-[11px] text-ink-faint">{footer}</div>}
    </Popover>
  );
}
