// a POSIX shell word: as is when safe, else single-quoted
export const shellWord = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);
// what a `claude` command starts with to run on another account than the default (its config dir)
export const claudeEnv = (account?: string | null) => account ? `CLAUDE_CONFIG_DIR=${shellWord(account)} ` : "";

// files dropped on the window, forwarded by the desktop shell (crates/trame-desktop) in CSS pixels
export const FILE_DROP = "trame:file-drop";
export type FileDrop = { paths: string[]; x: number; y: number };
