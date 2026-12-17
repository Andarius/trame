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
}

// files dropped on the window, forwarded by the desktop shell in CSS pixels
export const FILE_DROP = "trame:file-drop";
export type FileDrop = { paths: string[]; x: number; y: number };
