// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/agents/agent-history.ts (licenses/trame-MIT.txt).
import type { HistoryItem } from "../api";

// as the web's agent-summary.ts writes a duration
const fmtDuration = (ms: number) => {
  const min = Math.round(ms / 60_000);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")}`;
};

export type Tool = Extract<HistoryItem, { kind: "tool" }>;
export type Result = Extract<HistoryItem, { kind: "result" }>;
export type Keyed = { key: number; item: HistoryItem };
// a prompt and everything the agent did for it; the first turn of a page may start mid-turn
export type Turn = { key: number; prompt: Keyed | null; body: Keyed[] };
export type DiffLine = { sign: "+" | "-"; text: string };
export type FileDiff = { file: string; lines: DiffLine[] };

type Kind = "read" | "search" | "run" | "edit" | "other";
const KINDS: Record<string, Kind> = {
  Read: "read",
  NotebookRead: "read",
  view_image: "read",
  Grep: "search",
  Glob: "search",
  LS: "search",
  WebSearch: "search",
  WebFetch: "search",
  web_search: "search",
  Bash: "run",
  BashOutput: "run",
  shell: "run",
  exec_command: "run",
  Edit: "edit",
  MultiEdit: "edit",
  Write: "edit",
  NotebookEdit: "edit",
  apply_patch: "edit",
};
export const toolKind = (name: string): Kind => KINDS[name] ?? "other";

// Compare the recorded input, never a shortened display label or an agent's prose.
function commandKey(tool: Tool) {
  const command = tool.input.command ?? tool.input.cmd;
  if (typeof command === "string" ? !command.trim() : !Array.isArray(command) || !command.length) return null;
  const args = Object.keys(tool.input).filter(k => k !== "description").sort().map(k => [k, tool.input[k]]);
  return JSON.stringify([tool.name, args]);
}

export function turnActivity(work: Keyed[], results: Map<string, Result>) {
  const tools: Tool[] = [], commands: Tool[] = [], edits: Tool[] = [];
  const errors = new Set<string>();
  const failedCommands = new Map<string, string[]>();
  const positions = new Map<string, number>();
  for (const { key, item } of work) if (item.kind === "result") positions.set(item.toolId, key);
  let missing = 0, recovered = 0;
  for (const { key, item } of work) {
    if (item.kind !== "tool") continue;
    tools.push(item);
    const result = results.get(item.id);
    if (!result) missing++;
    else if (result.error) errors.add(item.id);
    const kind = toolKind(item.name);
    if (kind === "edit" || (kind === "run" && toolDiffs(item))) edits.push(item);
    if (kind !== "run") continue;
    commands.push(item);
    if (!result) continue;
    const command = commandKey(item);
    if (!command) continue;
    const failed = failedCommands.get(command) ?? [];
    if (result.error) {
      failed.push(item.id);
      failedCommands.set(command, failed);
    } else if (failed.length) {
      // Parallel calls aren't retries. A failure must have arrived before the new call.
      const previous = failed.filter(id => (positions.get(id) ?? Infinity) < key);
      for (const id of previous) errors.delete(id);
      if (previous.length) recovered++;
      failedCommands.set(command, failed.filter(id => errors.has(id)));
    }
  }
  return { tools, commands, edits, failed: errors.size, missing, recovered };
}

const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const base = (p: string) => p.split("/").pop() ?? p;

// Only link literal inline code to unambiguous calls in the same turn.
export function turnReferences({ commands, edits }: ReturnType<typeof turnActivity>) {
  type Match = { kind: "commands" | "edits"; source: string; calls: Tool[] };
  const refs = new Map<string, Match | null>();
  const add = (label: string, kind: Match["kind"], source: string, call: Tool) => {
    if (!label) return;
    const ref = refs.get(label);
    if (ref === undefined) refs.set(label, { kind, source, calls: [call] });
    else if (!ref || ref.kind !== kind || ref.source !== source) refs.set(label, null);
    else if (ref.calls.at(-1) !== call) ref.calls.push(call);
  };
  for (const call of commands) {
    const cmd = str(call.input.command ?? call.input.cmd);
    const key = commandKey(call);
    if (cmd && key) add(cmd, "commands", key, call);
  }
  for (const call of edits) {
    for (const { file } of toolDiffs(call) ?? []) {
      add(file, "edits", file, call);
      if (base(file) !== file) add(base(file), "edits", file, call);
    }
  }
  return refs;
}

// the argument Claude Code prints after the tool name: `Bash(cargo test)`, `Edit(pty.rs)`
export const toolArg = ({ input }: Tool) => {
  const cmd = input.command;
  const path = str(input.file_path) ?? str(input.notebook_path) ?? str(input.path);
  const arg = str(cmd) ?? (Array.isArray(cmd) ? cmd.join(" ") : undefined) ?? str(input.cmd) ??
    (path && base(path)) ?? str(input.pattern) ?? str(input.description) ?? str(input.url) ?? str(input.query) ??
    str(input.skill);
  const line = arg?.split("\n")[0].trim();
  return line && line.length > 80 ? `${line.slice(0, 80)}…` : line ?? "";
};

const WORDS: Record<Kind, [string, string]> = {
  read: ["read", "file"],
  search: ["searched", "time"],
  run: ["ran", "command"],
  edit: ["edited", "file"],
  other: ["used", "tool"],
};
// what a run of calls did, in order of first use: "read 2 files, ran 1 command"
export function runSentence(tools: Tool[]): string {
  const counts = new Map<Kind, number>();
  for (const t of tools) counts.set(toolKind(t.name), (counts.get(toolKind(t.name)) ?? 0) + 1);
  return [...counts].map(([k, n]) => `${WORDS[k][0]} ${n} ${WORDS[k][1]}${n > 1 ? "s" : ""}`).join(", ");
}

export function toTurns(items: Keyed[]): Turn[] {
  const out: Turn[] = [];
  for (const k of items) {
    const previous = out.at(-1);
    if (k.item.kind === "user") out.push({ key: k.key, prompt: k, body: [] });
    else if (previous && k.item.kind !== "compaction" && previous.body[0]?.item.kind !== "compaction") previous.body.push(k);
    else out.push({ key: k.key, prompt: null, body: [k] });
  }
  return out;
}

// the reply that closes a turn: its last text, once no call follows it
export function finalReply(turn: Turn): Keyed | null {
  for (let i = turn.body.length - 1; i >= 0; i--) {
    const { kind } = turn.body[i].item;
    if (kind === "assistant") return turn.body[i];
    if (kind === "tool" || kind === "result") return null;
  }
  return null;
}

export const diffLines = (s: string, sign: DiffLine["sign"]) => (s ? s.replace(/\n$/, "").split("\n").map((text) => ({ sign, text })) : []);

// Codex patches: `*** Update File: path` sections of `+`/`-` lines
function patchDiffs(patch: string): FileDiff[] {
  const out: FileDiff[] = [];
  for (const line of patch.split("\n")) {
    const head = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(line);
    if (head) out.push({ file: head[1].trim(), lines: [] });
    else if (out.length && (line.startsWith("+") || line.startsWith("-"))) {
      out[out.length - 1].lines.push({ sign: line[0] as DiffLine["sign"], text: line.slice(1) });
    }
  }
  return out;
}

// what an edit call changed, per file; null for calls that change nothing
export function toolDiffs(tool: Tool): FileDiff[] | null {
  const { name, input } = tool;
  const file = str(input.file_path) ?? str(input.notebook_path) ?? "";
  if (name === "Edit" || name === "NotebookEdit") {
    const o = str(input.old_string) ?? "", n = str(input.new_string) ?? str(input.new_source) ?? "";
    return [{ file, lines: [...diffLines(o, "-"), ...diffLines(n, "+")] }];
  }
  if (name === "MultiEdit" && Array.isArray(input.edits)) {
    const edits = input.edits as Record<string, unknown>[];
    return [{ file, lines: edits.flatMap((e) => [...diffLines(str(e.old_string) ?? "", "-"), ...diffLines(str(e.new_string) ?? "", "+")]) }];
  }
  if (name === "Write") return [{ file, lines: diffLines(str(input.content) ?? "", "+") }];
  const cmd = input.command;
  const patch = name === "apply_patch"
    ? str(input.input) ?? str(input.patch)
    : Array.isArray(cmd) && cmd[0] === "apply_patch" ? str(cmd[1]) : undefined;
  return patch ? patchDiffs(patch) : null;
}

// lines added and removed per file across the loaded history, in first-touched order
export function fileChanges(items: Keyed[]): { file: string; add: number; del: number }[] {
  const by = new Map<string, { file: string; add: number; del: number }>();
  for (const { item } of items) {
    if (item.kind !== "tool") continue;
    for (const d of toolDiffs(item) ?? []) {
      if (!d.file) continue;
      const row = by.get(d.file) ?? { file: d.file, add: 0, del: 0 };
      for (const l of d.lines) l.sign === "+" ? row.add++ : row.del++;
      by.set(d.file, row);
    }
  }
  return [...by.values()];
}

// how long a turn ran: from its prompt to its last line, or to now while it still runs
export function turnSpan(turn: Turn, now?: number): string | null {
  const first = Date.parse(turn.prompt?.item.ts ?? turn.body[0]?.item.ts ?? "");
  const last = now ?? Date.parse([...turn.body].reverse().find((k) => k.item.ts)?.item.ts ?? "");
  if (Number.isNaN(first) || Number.isNaN(last)) return null;
  const s = Math.max(0, Math.round((last - first) / 1000));
  return s < 60 ? `${s}s` : fmtDuration(s * 1000);
}
