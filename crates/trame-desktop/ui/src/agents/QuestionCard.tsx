// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { useMemo, useState } from "react";
import { Diffs } from "./AgentHistory";
import { diffLines } from "./agent-history";
import type { Interaction, Reply } from "./agent-run-state";
import { answersFor, type Draft, emptyDraft, pick, type Question, type QuestionDisplay, questionsFrom } from "./agent-question";

function Context({ display }: { display: QuestionDisplay }) {
  if (display.type === "diff") {
    const lines = [...diffLines(display.before, "-"), ...diffLines(display.after, "+")];
    return <div className="font-mono"><Diffs diffs={[{ file: "", lines }]} /></div>;
  }
  const annotated = display.type === "annotated";
  const rows = annotated ? display.rows : [display.columns, ...display.rows];
  return (
    <div className="flex max-h-56 shrink-0 flex-col overflow-y-auto rounded-lg border border-line bg-panel text-[12px]">
      {annotated && <span className="shrink-0 bg-hover px-3 py-1.5 font-semibold">{display.target}</span>}
      {rows.map((row, i) => (
        <div key={i} className={`flex shrink-0 flex-row items-start px-3 py-1.5 ${i || annotated ? "border-t border-line" : "bg-hover font-semibold"}`}>
          {annotated && <span className="w-6 shrink-0 font-mono text-copper">{i + 1}</span>}
          {row.map((cell, j) => (
            <span key={j} className={`min-w-0 flex-1 break-all pr-2 ${annotated && j ? "text-ink-muted" : ""}`}>{cell}</span>
          ))}
        </div>
      ))}
    </div>
  );
}

const chip = (on: boolean) => `flex max-w-full flex-row items-center gap-1.5 rounded-md border px-2.5 py-1 text-[12px] ${
  on ? "border-copper bg-copper/10 text-copper" : "border-line text-ink-soft hover:bg-hover hover:text-ink"}`;

function Options({ q, index, draft, change, disabled, annotations }: {
  q: Question; index: number; draft: Draft; change: (draft: Draft) => void; disabled: boolean;
  annotations?: Extract<QuestionDisplay, { type: "annotated" }>;
}) {
  const interaction = q.layout?.interaction;
  if (interaction?.type === "text" || !q.options.length) return null;
  if (interaction?.type === "zones") {
    return (
      <div className="flex shrink-0 flex-col rounded-lg border border-line bg-panel">
        {annotations && <span className="bg-hover px-3 py-1.5 text-[12px] font-semibold">{annotations.target}</span>}
        {q.options.map((o, i) => (
          <div key={i} className={`flex flex-row flex-wrap items-center gap-1.5 px-3 py-2 ${i || annotations ? "border-t border-line" : ""}`}>
            <div className="flex min-w-32 flex-1 flex-row items-start gap-2">
              {annotations && <span className="w-4 shrink-0 font-mono text-copper">{i + 1}</span>}
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="break-all font-medium" title={o.description}>{o.label}</span>
                {annotations && <span className="break-all text-[12px] text-ink-muted">{annotations.rows[i][1]}</span>}
              </div>
            </div>
            {interaction.zones.map((zone, j) => {
              const on = draft.placements[i] === zone;
              return (
                <button key={j} id={`agent-zone-${index}-${i}-${j}`} type="button" className={chip(on)} disabled={disabled}
                  aria-label={`${o.label} · ${zone}`} aria-pressed={on}
                  onClick={() => change({ ...draft, placements: { ...draft.placements, [i]: on ? undefined : zone } })}>
                  <span className="w-3 shrink-0">{on ? "✓" : ""}</span>
                  <span className="min-w-0 break-all">{zone}</span>
                </button>
              );
            })}
          </div>
        ))}
      </div>
    );
  }
  const rank = interaction?.type === "rank";
  return (
    <div className="flex flex-col gap-1.5">
      {rank && (
        <span className="text-[12px] text-ink-muted">
          {draft.picked.length === q.options.length
            ? draft.picked.map((i) => q.options[i].label).join(" → ")
            : `Select in priority order · ${draft.picked.length}/${q.options.length}`} · Click again to remove
        </span>
      )}
      <div className="flex flex-row flex-wrap gap-1.5">
        {q.options.map((o, i) => {
          const position = draft.picked.indexOf(i);
          const on = position >= 0;
          return (
            <button key={i} id={`agent-option-${index}-${i}`} type="button" title={o.description}
              className={chip(on)} disabled={disabled} aria-pressed={on} onClick={() => change(pick(q, draft, i))}>
              <span className="w-3 shrink-0 font-semibold">{on ? rank ? position + 1 : "✓" : ""}</span>
              <span className="min-w-0 break-all">{o.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function QuestionCard({ request, disabled, onReply }: {
  request: Interaction; disabled: boolean;
  onReply: (decision: "answer" | "deny", answers?: Record<string, string>) => Promise<Reply>;
}) {
  const questions = useMemo(() => questionsFrom(request.input), [request.input]);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [sending, setSending] = useState(false);
  const locked = sending || disabled;
  const answers = answersFor(questions, drafts);
  const submit = async (skip: boolean) => {
    if (locked || (!skip && !answers)) return;
    setSending(true);
    try {
      await onReply(skip ? "deny" : "answer", skip ? undefined : answers);
    } finally {
      setSending(false);
    }
  };
  const duplicate = new Set(questions.map((q) => q.question)).size !== questions.length;
  return (
    <div id={`agent-interaction-${request.requestId}`} className="my-2 flex shrink-0 flex-col gap-3 font-sans text-[13px] text-ink">
      {(!questions.length || duplicate) && (
        <span className="text-wait">Each question needs distinct text. Skip this request and ask the agent to retry.</span>
      )}
      {questions.map((q, i) => {
        const draft = drafts[i] ?? emptyDraft;
        const display = q.layout?.display;
        const annotations = display?.type === "annotated" && q.layout?.interaction?.type === "zones" &&
          display.rows.length === q.options.length && q.options.every((o, j) => display.rows[j][0] === o.label)
          ? display : undefined;
        const change = (next: Draft) => setDrafts((prev) => {
          const copy = prev.slice();
          copy[i] = next;
          return copy;
        });
        const selected = draft.picked.length > 0 || Object.values(draft.placements).some(Boolean);
        const text = q.layout?.interaction?.type === "text" || !q.options.length;
        return (
          <div key={i} className="flex shrink-0 flex-col gap-2">
            {q.header && <span className="text-[12px] font-medium text-ink-muted">{q.header}</span>}
            <span className="whitespace-pre-wrap text-[14px] font-semibold">{q.question}</span>
            {display && !annotations && <Context display={display} />}
            <Options q={q} index={i} draft={draft} change={change} disabled={locked} annotations={annotations} />
            <textarea id={`agent-reply-${i}`} aria-label={q.question} disabled={locked}
              className="min-w-0 resize-none rounded-lg border border-chipline bg-well px-3 py-1.5 text-[13px] outline-none placeholder:text-ink-muted focus:border-copper/60"
              style={{ height: Math.min(5, draft.note.split("\n").length) * 20 + 14 }}
              placeholder={text ? "Write your answer…" : selected ? "Add a note (optional)…" : "Or write your own answer…"}
              value={draft.note} onChange={(e) => change({ ...draft, note: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !(e as unknown as { isComposing?: boolean }).isComposing) {
                  e.preventDefault();
                  void submit(false);
                }
              }}
            />
          </div>
        );
      })}
      <div className="flex flex-row items-center gap-3">
        <button type="button" id="agent-answer" disabled={locked || !answers} onClick={() => void submit(false)}
          className="rounded-lg bg-copper px-3 py-1.5 text-[12px] font-semibold text-copper-ink disabled:opacity-40">
          Answer ↵
        </button>
        <button type="button" id="agent-skip" disabled={locked} onClick={() => void submit(true)}
          className="rounded px-2 py-1 text-[12px] text-ink-muted hover:text-ink">Skip</button>
      </div>
    </div>
  );
}
