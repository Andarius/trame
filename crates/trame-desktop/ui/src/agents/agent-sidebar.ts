// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import type { ReactNode } from "react";
import type { BranchPr, PageDetail, PrInfo } from "../api";
import { parseInline, PR_HREF, type InlineToken } from "../md/inline-tokens.ts";
import { parseMarkdown, type MarkdownBlock } from "../md/md-blocks.ts";
import { stripMarks } from "../page/todo-marks.ts";
import type { TermSession } from "../term/attention";
import { finalReply, type Turn } from "./agent-history.ts";
import type { RunSummary } from "./agent-run-state";

export type RunSidebar = TermSession & {
  conversation: { runId: string; cwd: string; links: string[]; draft?: (item: string) => void; changes: ReactNode };
};

export const RUN = "run:";
export const runSession = (r: Omit<RunSummary, "epoch">): TermSession => ({
  term: `${RUN}${r.id}`,
  agent: r.provider ?? "claude",
  id: r.sessionId || r.id,
  name: r.cwd.split("/").pop() || r.cwd,
  named: false,
  busy: r.status === "busy" || r.status === "interrupting" || r.status === "starting",
  waiting: r.status === "failed" ? "failed" : null,
  started_at: null,
  updated_at: null,
  done: false,
  account: r.account ?? undefined,
});

export function cardTasks(content: PageDetail["content"]) {
  const tasks = { open: new Set<string>(), done: new Set<string>() };
  for (const block of content) {
    if (block.type !== "todo") continue;
    const item = stripMarks(block.text).trim();
    if (item) (block.done ? tasks.done : tasks.open).add(item);
  }
  return { follow_ups: [...tasks.open], follow_ups_done: [...tasks.done].filter((item) => !tasks.open.has(item)) };
}

function followUps(blocks: MarkdownBlock[]): string[] | undefined {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    const title = b.kind === "heading" ? b.text : b.kind === "paragraph" ? b.text.at(-1) : null;
    const match = title?.trim().match(/^(?:\*{1,2})?(?:follow[ -]?ups?|à suivre|prochaines étapes)(?:\s*\(on the card\))?\**(?:\s*[:–—-]\**\s*(.*))?$/i);
    if (!match) continue;
    const inline = match[1]?.trim();
    if (inline) return /^(none|aucun[e]?|rien)\b/i.test(inline) ? [] : [inline];
    const list = blocks[i + 1];
    if (list?.kind !== "list") return [];
    return [...new Set(list.items.filter((x) => !x.indent && !x.done).map((x) => x.text.trim())
      .filter((x) => x && !/^(?:none|aucun[e]?)\.?$/i.test(x)))];
  }
}

export function conversationDetails(turns: Turn[], busy: boolean) {
  const links = new Set<string>();
  const visit = (tokens: InlineToken[]) => {
    for (const token of tokens) {
      if (token.kind === "link" && PR_HREF.test(token.href)) links.add(token.href);
      else if ("children" in token && token.kind !== "strike") visit(token.children);
    }
  };
  const last = turns.length - (busy ? 2 : 1);
  const current = turns[last] && finalReply(turns[last]);
  const previous = turns[last - 1] && finalReply(turns[last - 1]);
  let tasks: string[] | undefined;
  let before: string[] | undefined;
  for (const turn of turns) {
    for (const entry of [turn.prompt, ...turn.body]) {
      const item = entry?.item;
      if (!item || (item.kind !== "assistant" && item.kind !== "user")) continue;
      const linked = /\/(?:pull|-\/merge_requests)\//i.test(item.text);
      if (!linked && entry !== current && entry !== previous) continue;
      const blocks = parseMarkdown(item.text);
      if (entry === current) tasks = followUps(blocks);
      if (entry === previous) before = followUps(blocks);
      if (!linked) continue;
      for (const block of blocks) {
        if (block.kind === "paragraph") visit(parseInline(block.text.join("\n")));
        if (block.kind === "heading") visit(parseInline(block.text));
        if (block.kind === "list") for (const row of block.items) visit(parseInline(row.text));
        if (block.kind === "table") for (const row of block.table.rows) for (const cell of row) visit(parseInline(cell));
      }
    }
  }
  // Same comparison as the terminal's same_item in pty.rs.
  const norm = (s: string) => s.replaceAll("`", "").trim().replace(/\s+/g, " ").replace(/\.+$/, "").toLowerCase();
  const open = new Set(tasks?.map(norm));
  const done = tasks && before ? before.filter((item) => !open.has(norm(item))) : [];
  return { links: [...links], follow_ups: tasks, follow_ups_done: done };
}

// Keep unresolved card and transcript links usable when forge metadata is unavailable.
export function extraPrLinks(known: { url: string }[], card: string | null | undefined, links: string[]) {
  const seen = new Set(known.map(({ url }) => url));
  const result: string[] = [];
  for (const url of [...(card?.split(/\s+/) ?? []), ...links]) {
    if (!PR_HREF.test(url)) continue;
    const base = url.match(/^https?:\/\/[^/?#@\s]+\/[^?#]+?\/(?:pull|-\/merge_requests)\/\d+(?=[/?#]|$)/i)?.[0];
    if (!base || seen.has(base)) continue;
    seen.add(base);
    result.push(base);
  }
  return result;
}

export type ToolPr = Omit<BranchPr, "additions" | "deletions"> & { additions?: number; deletions?: number };

export function linkedPr(url: string, info?: PrInfo): ToolPr {
  const parts = url.split("/");
  const repo = parts.at(-2) === "pull" ? parts.at(-3) : parts.at(-4);
  return {
    url, number: Number(parts.at(-1)), title: info?.title || repo || url,
    state: info?.state === "draft" ? "OPEN" : info?.state.toUpperCase() ?? "UNKNOWN",
    draft: info?.state === "draft", head: info?.head ?? "", base: info?.base ?? "", checks: info?.checks ?? [],
  };
}

export function appendTask(text: string, item: string) {
  return text.split("\n").includes(item) ? text : text ? `${text}\n${item}` : item;
}
