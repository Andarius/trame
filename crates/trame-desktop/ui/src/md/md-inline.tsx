// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/md/md-inline.tsx (licenses/trame-MIT.txt).
import { createContext, useContext, useMemo, type ReactNode } from "react";
import { isMetadataMark } from "../plugins";
import { openInBrowser, openPath } from "../api";
import { openAppLink } from "../term/trame-links";
import { PrChip, SentryChip } from "./chips";
import { PR_HREF, SENTRY_ISSUE, parseInline, type InlineToken } from "./inline-tokens";

export type LinkHandler = (href: string) => void;
type CodeRenderer = (text: string) => ReactNode;
export const InlineCode = createContext<CodeRenderer | null>(null);
type Align = "left" | "center" | "right";
// size is the surrounding text size in px: pills, marks and code scale with it as the web's em units do.
// after flows right behind the last word, wrapping with the text.
type Props = { text: string; className?: string; onLink?: LinkHandler; align?: Align; done?: boolean; linkLabels?: boolean; size?: number; after?: ReactNode };
type Widget = Extract<InlineToken, { kind: "link" | "image" | "pill" | "mark" }>;
type Fragment = { text: string; style: string };
type InlinePiece = { word: Fragment[] } | { widget: Widget; style: string } | { code: ReactNode };
const atomic = "max-w-full shrink-0 whitespace-pre";

const markLabels: Record<string, string> = { created_at: "added", completed_at: "done", updated_at: "edited" };
export const pillColors: Record<string, string> = {
  green: "bg-active/15 text-active",
  yellow: "bg-paused/15 text-paused",
  red: "bg-blocked/15 text-blocked",
  copper: "bg-copper/15 text-copper",
  gray: "border border-chipline bg-panel text-ink-soft",
};
const justify: Record<Align, string> = { left: "justify-start", center: "justify-center", right: "justify-end" };
const em = (size: number, ratio: number) => `text-[${Math.round(size * ratio * 100) / 100}px]`;

export function openMarkdownLink(href: string) {
  if (/^file:\/\//i.test(href)) {
    try {
      const url = new URL(href);
      if (!url.hostname || url.hostname === "localhost") void openPath(decodeURIComponent(url.pathname)).catch(() => {});
    } catch {
      // Malformed file URLs have no local target.
    }
  } else if (/^https?:\/\//i.test(href)) {
    void openInBrowser(href).catch(() => {});
  } else if (/^trame:\/\//i.test(href)) openAppLink(href);
}

function imageSource(src: string): string | undefined {
  try {
    const base = (globalThis as typeof globalThis & { __trameBaseURL?: string }).__trameBaseURL;
    const url = new URL(src, base);
    if (/^https?:$/.test(url.protocol) && /^(localhost|127(?:\.\d+){3}|\[::1\])$/.test(url.hostname)) return url.href;
  } catch {
    // Relative image paths require the backend's origin.
  }
}

function dueBadge(value: string, done: boolean) {
  const normal = pillColors.gray;
  const date = new Date(`${value}T00:00:00`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(date.getTime())) return { tone: normal, label: value };
  const now = new Date();
  const stamp = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  const days = (stamp(date) - stamp(now)) / 86_400_000;
  if (!done && days < 0) return { tone: pillColors.red, label: `${-days} day${days === -1 ? "" : "s"} late` };
  const tone = !done && days < 4 ? "bg-wait/15 text-wait" : normal;
  const short = date.toLocaleDateString("en", { weekday: "short", day: "numeric", month: done ? "short" : undefined });
  if (done || days >= 7) return { tone, label: short };
  return { tone, label: days === 0 ? "today" : days === 1 ? "tomorrow" : `in ${days} days` };
}

function InlineWidget({ token, style, onLink, done, linkLabels, size }: {
  token: Widget;
  style: string;
  onLink: LinkHandler;
  done: boolean;
  linkLabels: boolean;
  size: number;
}) {
  if (token.kind === "link") {
    const { href, label } = token;
    if (linkLabels || /^mailto:/i.test(href)) {
      return label ? <InlineText text={label} className={style} linkLabels={true} /> : <span className={style}>{href}</span>;
    }
    const open = () => onLink(href);
    if (PR_HREF.test(href)) return <PrChip key={href} url={href} label={label} onClick={open} />;
    if (SENTRY_ISSUE.test(href)) return <SentryChip url={href} label={label} onClick={open} />;
    return (
      <button type="button" title={href} onClick={open} className={`max-w-full shrink-0 text-left text-copper underline decoration-copper/40 hover:decoration-copper ${style}`}>
        {label ? <InlineText text={label} onLink={onLink} linkLabels={true} size={size} /> : href}
      </button>
    );
  }
  if (token.kind === "image") {
    const src = linkLabels ? undefined : imageSource(token.src);
    return src ? (
      <img src={src} alt={token.alt} className="my-1 max-h-96 max-w-full rounded-md border border-line" />
    ) : <span className={`${atomic} text-ink-muted ${style}`}>{token.alt || token.src}</span>;
  }
  if (token.kind === "mark" && token.name === "due") {
    const value = token.value.trim();
    if (!value) return null;
    const { tone, label } = dueBadge(value, done);
    return <span title={value} className={`${atomic} rounded-full px-1.5 py-px ${em(size, 0.82)} ${tone} ${style}`}>⚑ {label}</span>;
  }
  if (token.kind === "mark") {
    if (isMetadataMark(token.name)) return null;
    const values = token.value.split(",").map(value => value.trim()).filter(Boolean);
    const editing = token.name === "updated_at" && values.length > 1;
    const tone = token.name === "completed_at" ? pillColors.green : "text-ink-muted";
    return (
      <span title={`${token.name} ${token.value}`} className={`${atomic} ml-1 rounded-md px-1.5 py-px font-mono ${em(size, 0.78)} ${tone} ${style}`}>
        {markLabels[token.name] ?? token.name} {values.at(-1) ?? token.value}{editing ? ` ×${values.length}` : ""}
      </span>
    );
  }
  const color = token.value.match(/^([a-z]+):\s*(\S.*)$/);
  const tone = color && pillColors[color[1]];
  return (
    <span className={`${atomic} rounded-md px-1.5 py-px font-mono ${em(size, 0.82)} ${tone || pillColors.gray} ${style}`}>
      {(tone ? color[2] : token.value).trim()}
    </span>
  );
}

function wordGroups(tokens: InlineToken[], size: number, renderCode: CodeRenderer | null): InlinePiece[] {
  const pieces: InlinePiece[] = [];
  let word: Fragment[] = [];
  const flush = () => {
    if (word.length) pieces.push({ word });
    word = [];
  };
  const addText = (text: string, style: string) => {
    const previous = word.at(-1);
    if (previous?.style === style) previous.text += text;
    else word.push({ text, style });
  };
  const append = (entries: InlineToken[], style: string) => {
    for (const token of entries) {
      switch (token.kind) {
        case "strong":
          append(token.children, `${style} font-semibold text-ink`);
          break;
        case "emphasis":
          append(token.children, `${style} italic`);
          break;
        case "strike":
          append(token.children, `${style} line-through opacity-70`);
          break;
        case "issue":
          addText(token.text, `${style} font-mono ${em(size, 0.92)} text-copper`);
          break;
        case "code": {
          const code = renderCode?.(token.text);
          if (code) {
            flush();
            pieces.push({ code });
          } else addText(token.text, `${style} rounded bg-panel px-1 font-mono ${em(size, 0.92)} text-ink`);
          break;
        }
        case "text":
          for (const chunk of token.text.match(/\S+|\s+/g) ?? []) {
            if (!chunk.trim()) {
              addText(" ", style);
              flush();
            } else addText(chunk, style);
          }
          break;
        default:
          flush();
          pieces.push({ widget: token, style });
      }
    }
  };
  append(tokens, "");
  flush();
  return pieces;
}

function InlineText({ text, className = "", onLink = openMarkdownLink, align = "left", done = false, linkLabels = false, size = 13, after }: Props) {
  const tokens = useMemo(() => parseInline(text), [text]);
  const first = tokens[0];
  const plain = !after && tokens.length === 1 && first.kind === "text" ? first.text : undefined;
  const renderCode = useContext(InlineCode);
  const pieces = useMemo(() => plain === undefined ? wordGroups(tokens, size, linkLabels ? null : renderCode) : [], [plain, tokens, size, linkLabels, renderCode]);
  if (!tokens.length && !after) return null;
  if (plain !== undefined) return <span className={`min-w-0 ${className}`} style={{ textAlign: align }}>{plain}</span>;
  return (
    <div className={`flex min-w-0 flex-row flex-wrap items-baseline ${justify[align]} ${className}`}>
      {pieces.map((piece, index) => "code" in piece ? (
        <span key={index} className="flex max-w-full shrink-0 flex-row items-baseline">{piece.code}</span>
      ) : "widget" in piece ? (
        <InlineWidget key={index} token={piece.widget} style={piece.style} onLink={onLink} done={done} linkLabels={linkLabels} size={size} />
      ) : piece.word.length === 1 ? (
        <span key={index} className={`${atomic} ${piece.word[0].style}`}>{piece.word[0].text}</span>
      ) : (
        <span key={index} className="flex max-w-full shrink-0 flex-row items-baseline">
          {piece.word.map((part, sub) => <span key={sub} className={`${atomic} ${part.style}`}>{part.text}</span>)}
        </span>
      ))}
      {after}
    </div>
  );
}

export function Inline(props: Props) {
  return <InlineText {...props} />;
}
