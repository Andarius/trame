// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/md/md-inline.tsx and chips.tsx (licenses/trame-MIT.txt).

export type InlineToken =
  | { kind: "text" | "code" | "issue"; text: string }
  | { kind: "strong" | "emphasis" | "strike"; children: InlineToken[] }
  | { kind: "link"; href: string; label?: string }
  | { kind: "image"; src: string; alt: string }
  | { kind: "pill"; value: string }
  | { kind: "mark"; name: string; value: string };

export const PR_HREF = /^https?:\/\/[^\s<>)]+\/(?:pull|-\/merge_requests)\/\d+(?:[/?#][^\s<>)]*)?$/i;
export const SENTRY_ISSUE = /^https?:\/\/(?:([\w-]+)\.)?sentry\.io\/(?:organizations\/([\w-]+)\/)?issues\/(\d+)\/?(?:[?#][^\s<>)]*)?$/i;

export function linkHref(url: string): string | undefined {
  const href = url.trim();
  if (/[\s\\\u0000-\u001f\u007f]/.test(href)) return;
  return /^(?:https?:\/\/|mailto:|file:\/\/|trame:\/\/|\/(?!\/)|#)/i.test(href) ? href : undefined;
}

const media = /^(\!?)\[([^\]]*)\]\(([^)\s]+)\)/;
const bare = /^(?:https?|file|trame):\/\/[^\s<>)]+/i;
const mark = /^\{\{trame:([a-z_][a-z0-9_]*)=([^{}\n]*)\}\}/;
const pill = /^\{\{([^{}\n]+?)\}\}/;
const issue = /^#\d+\b/;
const escaped = /^\\([\\`*~\[\]#!{}()])/;
const nextToken = /[\\`*~[#!{]|(?:https?|file|trame):\/\//i;
const decorations = [
  ["strong", /^\*\*(\S[\s\S]*?\S|\S)\*\*(?!\*)/],
  ["emphasis", /^\*(\S[\s\S]*?\S|\S)\*/],
  ["strike", /^~~(\S[\s\S]*?\S|\S)~~/],
] as const;

function matchToken(rest: string): [InlineToken, number] | undefined {
  const escape = rest.match(escaped);
  if (escape) return [{ kind: "text", text: escape[1] }, escape[0].length];
  const backticks = rest.match(/^`+/)?.[0].length;
  if (backticks) {
    for (const close of rest.slice(backticks).matchAll(/`+/g)) {
      if (close[0].length !== backticks) continue;
      const end = backticks + close.index;
      const raw = rest.slice(backticks, end);
      const text = raw.trim() ? raw.replace(/^ (.*) $/, "$1") : raw;
      return [{ kind: "code", text }, end + backticks];
    }
    return [{ kind: "text", text: rest.slice(0, backticks) }, backticks];
  }
  const both = rest.match(/^\*\*\*(\S[\s\S]*?\S|\S)\*\*\*(?!\*)/);
  if (both) return [{ kind: "strong", children: [{ kind: "emphasis", children: parseInline(both[1]) }] }, both[0].length];
  for (const [kind, pattern] of decorations) {
    const match = rest.match(pattern);
    if (match) return [{ kind, children: parseInline(match[1]) }, match[0].length];
  }
  const match = rest.match(media);
  if (match) {
    const href = linkHref(match[3]);
    if (href && match[1] && /^https?:\/\/|^\//i.test(href)) {
      return [{ kind: "image", src: href, alt: match[2] }, match[0].length];
    }
    if (href && !match[1] && match[2]) return [{ kind: "link", href, label: match[2] }, match[0].length];
    return [{ kind: "text", text: match[0] }, match[0].length];
  }
  const url = rest.match(bare)?.[0].replace(/[.,:;!?]+$/, "");
  const href = url && linkHref(url);
  if (href) return [{ kind: "link", href }, href.length];
  const metadata = rest.match(mark);
  if (metadata) return [{ kind: "mark", name: metadata[1], value: metadata[2] }, metadata[0].length];
  const badge = rest.match(pill);
  if (badge) return [{ kind: "pill", value: badge[1] }, badge[0].length];
  const ref = rest.match(issue);
  if (ref) return [{ kind: "issue", text: ref[0] }, ref[0].length];
}

export function parseInline(text: string): InlineToken[] {
  const out: InlineToken[] = [];
  while (text) {
    const match = matchToken(text);
    const next = match ? -1 : text.slice(1).search(nextToken);
    const take = next < 0 ? text.length : next + 1;
    const [token, length] = match ?? [{ kind: "text", text: text.slice(0, take) }, take];
    const previous = out.at(-1);
    if (token.kind === "text" && previous?.kind === "text") previous.text += token.text;
    else out.push(token);
    text = text.slice(length);
  }
  return out;
}
