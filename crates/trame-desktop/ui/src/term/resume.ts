import { resumeCommand, type AgentKind, type ClaudeSession, type Session } from "../api";
import { openTerminal } from "./term-api";

export const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
// a POSIX shell word: as is when safe, else single-quoted
const shellWord = (value: string) => (/^[\w@%+=:,./-]+$/.test(value) ? value : shellQuote(value));

// what a `claude` command starts with to run on another account than the default (its config dir)
export const claudeEnv = (account?: string | null) => account ? `CLAUDE_CONFIG_DIR=${shellWord(account)} ` : "";

export function agentCmd(session: ClaudeSession) {
  if (session.source === "codex") return `codex resume ${shellWord(session.claudeId)}`;
  if (session.source === "agy") return `agy --resume ${shellWord(session.claudeId)}`;
  if (session.live?.kind === "bg" && session.live.job) return `${claudeEnv(session.account)}claude attach ${shellWord(session.live.job)}`;
  return `${claudeEnv(session.account)}claude --resume ${shellWord(session.claudeId)}`;
}
export const resumeCmd = (s: ClaudeSession) => s.repoPath ? `cd ${shellQuote(s.repoPath)} && ${agentCmd(s)}` : agentCmd(s);

export async function openCardTerminal(card: Session, agent?: AgentKind) {
  const result = await resumeCommand(card.id, agent);
  if (!result.ok || !result.command) throw new Error(result.reason ?? "Could not prepare the agent command");
  return openTerminal({ cwd: result.repo ?? card.repo_path, command: result.command, title: card.title, card: card.id });
}
