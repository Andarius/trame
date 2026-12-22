// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/agents/resume-modes.ts (licenses/trame-MIT.txt).
import type { AgentKind, ResumeInfo, ResumeMode } from "../api";
import { enumCodec, useLocalStorage } from "../term/preferences";

export const agentLabel = (a?: string) => (a === "codex" ? "Codex" : a === "agy" ? "Gemini" : "Claude");

// How a Resume button places the session: a Trame terminal unless another mode was picked (remembered).
const ALL_RESUME_MODES: { mode: ResumeMode; label: string; hint: string }[] = [
  { mode: "embedded", label: "Trame terminal", hint: "opens in Trame's Terminals view" },
  { mode: "window", label: "New window", hint: "opens a fresh terminal window" },
  { mode: "tab", label: "New tab", hint: "adds a tab to your open terminal" },
  { mode: "existing", label: "Existing session", hint: "types into your focused konsole" },
  { mode: "desktop", label: "Desktop app", hint: "opens Claude Desktop or Codex Desktop" },
];
// typing into an open session drives konsole over D-Bus: Linux only
const mac = /Mac/.test(globalThis.navigator?.userAgent ?? "");
export const RESUME_MODES = mac ? ALL_RESUME_MODES.filter((m) => m.mode !== "existing") : ALL_RESUME_MODES;
export const RESUME_DONE: Record<ResumeMode, string> = {
  window: "terminal opened",
  tab: "tab opened",
  existing: "sent to terminal",
  desktop: "desktop app opened",
  embedded: "opened in Terminals",
};
const RESUME_MODE_CODEC = enumCodec<ResumeMode>(["embedded", "window", "tab", "existing", "desktop"]);

// the last picked mode, shared by the card drawer and the AI Sessions view; the host persists `trame:term*` keys
export function useResumeMode() {
  const [stored, setMode] = useLocalStorage<ResumeMode>("trame:termResumeTo", "embedded", RESUME_MODE_CODEC);
  // a mode remembered from another platform falls back to a Trame terminal
  const mode = RESUME_MODES.some((m) => m.mode === stored) ? stored : "embedded";
  return [mode, setMode] as const;
}

// a resume the backend didn't launch: copy the command (or desktop link) as an escape hatch, and say why
export async function notLaunched(r: ResumeInfo): Promise<string> {
  try {
    await navigator.clipboard?.writeText(r.reason === "no-desktop-app" && r.url ? r.url : r.cmd);
  } catch { /* clipboard blocked — still show why below */ }
  return r.reason === "no-desktop-app"
    ? `${agentLabel(r.agent)} desktop app not installed — link copied`
    : r.reason === "api-disabled"
    ? "enable konsole D-Bus — copied"
    : r.local === false
    ? (r.homeNode ? `on ${r.homeNode} — copied` : "no transcript here — copied")
    : "command copied";
}
