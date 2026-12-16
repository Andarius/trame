// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/term/shell-quote.ts (licenses/trame-MIT.txt).

// a POSIX shell word: as is when safe, else single-quoted
export const shellWord = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);
// what a `claude` command starts with to run on another account than the default (its config dir)
export const claudeEnv = (account?: string | null) => account ? `CLAUDE_CONFIG_DIR=${shellWord(account)} ` : "";
// a new Claude session carrying session `id`'s conversation, on its account, with an optional first prompt
export const claudeFork = (id: string, account?: string | null, prompt?: string) =>
  `${claudeEnv(account)}claude --resume ${shellWord(id)} --fork-session${prompt ? ` ${shellWord(prompt)}` : ""}`;
// agent CLI `command` starting on `prompt`: Gemini takes its first prompt as `-i`, the others as an argument
export const withPrompt = (command: string, prompt: string) =>
  `${command}${command.split(" ").pop() === "agy" ? " -i" : ""} ${shellWord(prompt)}`;
