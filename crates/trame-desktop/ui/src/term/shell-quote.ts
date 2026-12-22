// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/term/shell-quote.ts (licenses/trame-MIT.txt).

import type { TermSession } from "./attention";
import { UUID } from "./trame-links.ts";

// a POSIX shell word: as is when safe, else single-quoted
export const shellWord = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);
// what a `claude` command starts with to run on another account than the default (its config dir)
export const claudeEnv = (account?: string | null) => account ? `CLAUDE_CONFIG_DIR=${shellWord(account)} ` : "";

export function forkCommand({ agent, id, account, term }: Pick<TermSession, "agent" | "id" | "account" | "term">, prompt?: string) {
  if (agent === "claude") {
    return `${claudeEnv(account)}claude --resume ${shellWord(id)} --fork-session${prompt ? ` ${shellWord(prompt)}` : ""}`;
  }
  // Until the rollout exists, Trame only knows a process or terminal id.
  if (agent === "codex" && id !== term && UUID.test(id)) {
    return `codex fork ${id}${prompt ? ` -- ${shellWord(prompt)}` : ""}`;
  }
  // pi forks a saved session into the folder it starts in
  if (agent === "pi" && UUID.test(id)) {
    return `pi --fork ${id}${prompt ? ` -- ${shellWord(prompt)}` : ""}`;
  }
}

// agent CLI `command` starting on `prompt`: Gemini takes its first prompt as `-i`, the others as an argument
export const withPrompt = (command: string, prompt: string) =>
  `${command}${command.split(" ").pop() === "agy" ? " -i" : ""} ${shellWord(prompt)}`;

// the agent taking a handoff over: Vibe trusts the folder for this run only and the document's folder outright
export const handoffCommand = (command: string, prompt: string, file?: string) => {
  if (command.split(" ").pop() !== "vibe") return withPrompt(command, prompt);
  const dir = file?.replace(/\/[^/]*$/, "");
  return `${command} --trust${dir ? ` --add-dir ${shellWord(dir)}` : ""} ${shellWord(prompt)}`;
};
