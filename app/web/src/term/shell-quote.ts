// a POSIX shell word: as is when safe, else single-quoted
export const shellWord = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);
// what a `claude` command starts with to run on another account than the default (its config dir)
export const claudeEnv = (account?: string | null) => account ? `CLAUDE_CONFIG_DIR=${shellWord(account)} ` : "";
// a new Claude session carrying session `id`'s conversation, on its account, with an optional first prompt
export const claudeFork = (id: string, account?: string | null, prompt?: string) =>
  `${claudeEnv(account)}claude --resume ${shellWord(id)} --fork-session${prompt ? ` ${shellWord(prompt)}` : ""}`;

// files dropped on the window, forwarded by the desktop shell (crates/trame-desktop-old) in CSS pixels
export const FILE_DROP = "trame:file-drop";
export type FileDrop = { paths: string[]; x: number; y: number };
