import { useMemo, useState } from "react";
import { CARD_COLORS, parseCards } from "./cards";
import { cleanAnswer, parseDecision } from "./decision";
import { GraphBlock } from "./GraphFence";
import type { DecisionSelection } from "./md-blocks";
import { CodeBlock } from "./md-highlight";
import { Inline, type LinkHandler } from "./md-inline";
import { RichBlock } from "./RichBlock";

type FenceProps = {
  kind: string;
  source: string;
  onChoose?: (answer: DecisionSelection) => void;
  onLink?: LinkHandler;
  /** The surrounding text size in px, for the web reader's em units. */
  size?: number;
};

const em = (size: number, ratio: number) => `text-[${Math.round(size * ratio * 100) / 100}px]`;

export function Fence({ kind, source, onChoose, onLink, size = 13 }: FenceProps) {
  const language = kind.toLowerCase();
  switch (language) {
    case "cards":
      return <CardsBlock source={source} onLink={onLink} />;
    case "decision":
      return <DecisionBlock key={source} source={source} onChoose={onChoose} onLink={onLink} size={size} />;
    case "graph":
      return <GraphBlock source={source} onLink={onLink} />;
    case "mermaid":
    case "excalidraw":
    case "html":
      return <RichBlock kind={language} source={source} />;
    default:
      return <CodeBlock language={kind} source={source} size={size} />;
  }
}

function CardsBlock({ source, onLink }: Pick<FenceProps, "source" | "onLink">) {
  const cards = useMemo(() => parseCards(source), [source]);
  if (!cards.length) return <CodeBlock language="cards" source={source} />;
  return (
    <div className="flex flex-row flex-wrap gap-2">
      {cards.map(({ value, label, color }, i) => (
        <div key={i} className={`flex min-w-[140px] flex-1 flex-col rounded-lg border px-3.5 py-2.5 ${CARD_COLORS[color ?? "gray"]}`}>
          <Inline text={value} className="text-[19px] font-semibold leading-tight" size={19} onLink={onLink} />
          {label && <Inline text={label} className="mt-1 text-[11.5px] leading-snug text-ink-muted" size={11.5} onLink={onLink} />}
        </div>
      ))}
    </div>
  );
}

// The web reader's decision card: a status pill by the question, compact option rows.
function DecisionBlock({ source, onChoose, onLink, size = 13 }: Omit<FenceProps, "kind">) {
  const decision = useMemo(() => parseDecision(source), [source]);
  const [picked, setPicked] = useState<number[]>([]);
  const [custom, setCustom] = useState("");
  if (!decision.question) return <CodeBlock language="decision" source={source} size={size} />;
  const { question, options, marks, answers, multi } = decision;
  const answered = answers.length > 0;
  const choose = answered ? undefined : onChoose;
  const labels = options.map(({ label }) => cleanAnswer(label));
  const extra = answers.filter((answer) => !labels.includes(answer));
  const other = cleanAnswer(custom);
  const canSubmit = !!other || multi && picked.length > 0;
  function submit() {
    if (canSubmit) choose?.(multi ? (other ? [...picked, other] : picked) : other);
  }
  const head = size * 0.95;
  const pill = `rounded-full px-1.5 py-px font-mono ${em(head, 0.72)} font-normal`;
  const row = (chosen: boolean) => `flex flex-row items-start gap-2 rounded-md border px-2 py-1 text-left ${em(size, 0.92)} leading-snug ${chosen
    ? "border-active/50 bg-active/10" : answered ? "border-line-soft text-ink-muted" : "border-line-soft bg-panel hover:border-copper/60"}`;
  const dot = (chosen: boolean, recommended: boolean) => `mt-[3px] h-3 w-3 shrink-0 border-2 ${multi ? "rounded-sm" : "rounded-full"} ${chosen
    ? "border-active bg-active" : recommended && !answered ? "border-copper bg-copper" : "border-line"}`;
  return (
    <div className={`flex flex-col rounded-lg border-l-4 px-3.5 py-2.5 ${answered
      ? "border-active/60 bg-active/[0.06]" : "border-copper bg-copper/[0.08]"}`}>
      <Inline text={question} className={`w-full ${em(size, 0.95)} font-semibold leading-snug`} size={head} onLink={onLink} after={<>
        {answered
          ? <span className={`${pill} ml-2 bg-active/15 text-active`}>
            {marks.answered_by ? `${marks.answered_by} · ` : ""}{marks.completed_at ?? "answered"}
          </span>
          : <span className={`${pill} ml-2 bg-copper/15 text-copper`}>
            {marks.ask ? `waiting on ${marks.ask}` : "waiting"}{multi ? " · pick any" : ""}
          </span>}
        {marks.due && !answered && <span className={`${pill} ml-2 bg-wait/15 text-wait`}>⚑ {marks.due}</span>}
      </>} />
      <div className="mt-1.5 flex flex-col gap-1">
        {options.map(({ label, recommended }, index) => {
          const selected = answered ? answers.includes(labels[index]) : picked.includes(index);
          const content = <>
            <span className={dot(selected, recommended)} />
            <Inline text={label} className="min-w-0 flex-1" size={size * 0.92} linkLabels after={recommended && !answered
              ? <span className={`ml-1.5 font-mono ${em(size * 0.92, 0.72)} text-copper`}>recommended</span> : undefined} />
          </>;
          return choose && labels[index]
            ? (
              <button
                key={index}
                id={`decision-${index}`}
                type="button"
                aria-pressed={multi ? selected : undefined}
                className={row(selected)}
                onClick={(event) => {
                  event.stopPropagation();
                  if (multi) setPicked(current => current.includes(index) ? current.filter(value => value !== index) : [...current, index]);
                  else choose(index);
                }}
              >
                {content}
              </button>
            )
            : <div key={index} className={row(selected)}>{content}</div>;
        })}
        {extra.map((answer, index) => (
          <div key={index} className={row(true)}>
            <span className={dot(true, false)} />
            <Inline text={answer} className="min-w-0 flex-1" size={size * 0.92} linkLabels />
          </div>
        ))}
        {choose && (
          <div className="flex flex-row items-center gap-2">
            <input id="decision-answer-text" aria-label="Other answer" placeholder="Other…"
              value={custom} onChange={(event) => setCustom(event.target.value)}
              onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key === "Enter") submit();
              }}
              className={`min-w-0 flex-1 rounded-md border border-line-soft bg-panel px-2 py-1 ${em(size, 0.92)} text-ink placeholder:text-ink-muted/60 focus:border-copper/60`} />
            <button id="decision-answer-submit" type="button" disabled={!canSubmit}
              className={`rounded-md border border-copper/60 bg-copper/10 px-2.5 py-1 font-mono ${em(size, 0.78)} text-copper disabled:opacity-40`}
              onClick={submit}>Answer</button>
          </div>
        )}
      </div>
    </div>
  );
}
