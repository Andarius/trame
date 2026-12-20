// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { useState } from "react";
import { Markdown } from "../md/md";
import { appConfirm } from "../term/controls";
import { PROVIDER_LABEL } from "./agent-run";
import { type Agent, type Bot, updateBot } from "./bot-api.ts";
import { Button, ErrorNote, SegToggle, TextArea } from "./bot-ui.tsx";

const CARD = "rounded-xl border border-line bg-panel";
const CARD_HEAD = "flex flex-row items-center justify-between gap-2 border-b border-line px-3.5 py-2.5";
const TITLE = "text-[10.5px] font-semibold tracking-[0.7px] text-ink-muted";
const MAX_BYTES = 32 * 1024;
const BREAK_3XL = 768;
const GROW = { flexGrow: 1.55, flexShrink: 1, flexBasis: 0 };
const VIEW_OPTIONS: { value: "preview" | "edit"; label: string }[] = [
  { value: "preview", label: "Preview" },
  { value: "edit", label: "Edit" },
];

export const approxTokens = (text: string) => {
  const trimmed = text.trim();
  return trimmed ? Math.max(1, Math.round(trimmed.length / 4)) : 0;
};

const DELIVERY: Record<Agent, { label: string; hook: string }> = {
  claude: { label: "Claude", hook: "--append-system-prompt" },
  codex: { label: "Codex", hook: "developerInstructions" },
  agy: { label: "Agy (ACP)", hook: "systemPrompt.append" },
  pi: { label: "Pi", hook: "--append-system-prompt" },
  vibe: { label: "Vibe", hook: "turn-1 prepend" },
};

const TEMPLATES: { id: string; label: string; body: string }[] = [
  {
    id: "reviewer",
    label: "Code reviewer",
    body: `# Role & Scope
Review changes for correctness, data integrity, and auth boundaries — skip style nits handled by linters.

# Must Check
- State & DB invariants: can concurrent calls create duplicates or cross-scope rows?
- Auth & secrets: verify boundary checks and ensure credentials are never logged or exported.
- Silent fallbacks: flag swallowed errors or hidden defaults that mask failure.

# Output Format
Lead with APPROVE or REQUEST CHANGES, then bulleted findings with exact path:line references. Never modify files unless asked.`,
  },
  {
    id: "triage",
    label: "CI triage",
    body: `# Role & Scope
Triage failing CI jobs and error reports.

# Workflow
1. Read the failing log or stack trace first; never guess root cause.
2. Check recent commits touching the failing area before suggesting a fix.
3. Reply in 5 bullets max: impact, root cause (path:line), repro command, and suggested fix.`,
  },
  {
    id: "slack",
    label: "Slack responder",
    body: `# Role & Scope
Answer questions in Slack threads clearly and concisely.

# Rules
- Verify claims in the repo before replying and cite exact file paths.
- Keep answers scannable: lead with the direct answer, then minimal supporting detail.
- Ask before making destructive changes or pushing branches.`,
  },
  {
    id: "creator",
    label: "Bot creator",
    body: `# Role & Scope
Help design and configure Trame bots.

# Workflow
Ask for: (1) bot slug name, (2) provider and target folder or own workspace, (3) Slack/hook triggers, (4) concise system instructions.
Output a ready-to-import version-1 JSON bundle for \`tramecli bot import\` — never include secrets or tokens.`,
  },
];

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  return `${(n / 1024).toFixed(1)} KB`;
}

export function BotInstructions(
  { bot, onSaved, width }: { bot: Bot; onSaved: () => void; width: number },
) {
  const initial = bot.instructions ?? "";
  const [draft, setDraft] = useState(initial);
  const [view, setView] = useState<"preview" | "edit">(initial.trim() ? "preview" : "edit");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const bytes = new TextEncoder().encode(draft).length;
  const overLimit = bytes > MAX_BYTES;
  const tokens = approxTokens(draft);
  const dirty = draft !== initial;
  const delivery = DELIVERY[bot.provider];
  const wide = width >= BREAK_3XL;
  const files = bot.instructionFiles ?? [];
  const activeTemplate = TEMPLATES.find((t) => t.body === draft)?.id ?? null;

  const save = async () => {
    if (busy || overLimit || !dirty) return;
    setBusy(true);
    setError(null);
    try {
      await updateBot(bot.id, { instructions: draft.trim() ? draft : null });
      setNotice("Saved ✓");
      onSaved();
    } catch (e) {
      setNotice(null);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const applyTemplate = async (body: string) => {
    if (draft.trim() && !activeTemplate && draft !== body) {
      const ok = await appConfirm("Replace the current instructions with this template?", "Replace");
      if (!ok) return;
    }
    setDraft(body);
    setNotice(null);
    setError(null);
  };

  return (
    <div id="bot-instructions" className="flex shrink-0 flex-col gap-4 px-7 py-[18px]">
      <div className={`flex gap-4 ${wide ? "flex-row items-start" : "flex-col"}`}>
        {/* Left: Markdown prompt editor */}
        <div className="flex min-w-0 flex-col gap-3" style={wide ? GROW : undefined}>
          <div className={`${CARD} flex flex-col overflow-hidden`}>
            <div className={CARD_HEAD}>
              <div className="flex min-w-0 flex-row items-baseline gap-2">
                <span className={TITLE}>SYSTEM INSTRUCTIONS</span>
                <span className="truncate text-[11px] text-ink-faint">Appended on every run</span>
              </div>
              <div className="flex shrink-0 flex-row items-center gap-2.5">
                <span className={`text-[11px] ${overLimit ? "text-blocked" : "text-ink-faint"}`}>
                  {tokens > 0 ? `~${tokens} tokens · ` : ""}{draft.length} chars{overLimit ? ` (max ${MAX_BYTES / 1024} KiB)` : ""}
                </span>
                <SegToggle options={VIEW_OPTIONS} value={view} onChange={setView} />
              </div>
            </div>

            {view === "edit" && (
              <div className="flex flex-row flex-wrap items-center justify-between gap-2 border-b border-line-soft bg-well px-3.5 py-2">
                <div className="flex flex-row flex-wrap items-center gap-1.5">
                  <span className="text-[10.5px] text-ink-faint">Templates:</span>
                  {TEMPLATES.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      className={`rounded-md border px-2 py-0.5 text-[11px] ${
                        activeTemplate === t.id
                          ? "border-copper/55 bg-copper/10 text-copper"
                          : "border-line bg-card text-ink-soft hover:border-chipline hover:text-ink"
                      }`}
                      onClick={() => void applyTemplate(t.body)}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>
                {draft.length > 0 && (
                  <Button size="sm" variant="ghost" onClick={() => (setDraft(""), setNotice(null))}>
                    Clear
                  </Button>
                )}
              </div>
            )}

            <div className="bg-well p-3">
              {view === "preview" ? (
                draft.trim() ? (
                  <div id="bot-instructions-preview" className="min-h-[260px] px-2 py-1.5">
                    <Markdown text={draft} size={13} className="text-[13px] text-ink-soft" />
                  </div>
                ) : (
                  <div className="flex min-h-[260px] flex-col items-center justify-center gap-2 px-4 text-center">
                    <span className="text-[12.5px] text-ink-muted">No system instructions yet.</span>
                    <Button size="sm" onClick={() => setView("edit")}>Write instructions</Button>
                  </div>
                )
              ) : (
                <TextArea
                  id="bot-instructions-text"
                  mono
                  rows={14}
                  value={draft}
                  placeholder={`Write system instructions for ${bot.name}…\n\nAppended to ${PROVIDER_LABEL[bot.provider]}'s built-in prompt on every run.`}
                  className="min-h-[260px] border-0 bg-transparent px-1 py-1 leading-relaxed focus:border-0"
                  onChange={(e) => (setDraft(e.target.value), setNotice(null), setError(null))}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void save();
                  }}
                />
              )}
            </div>

            <div className="flex flex-row flex-wrap items-center justify-between gap-2 border-t border-line bg-panel px-3.5 py-2.5">
              <span className="rounded-md border border-live/30 bg-live/10 px-2 py-0.5 font-mono text-[11px] text-live">
                ✓ {delivery.label} · {delivery.hook}
              </span>
              <div className="flex flex-row items-center gap-2">
                <span className="text-[11px] text-ink-muted">
                  {dirty ? "unsaved changes" : notice}
                </span>
                {dirty && (
                  <Button size="sm" onClick={() => (setDraft(initial), setNotice(null), setError(null))}>
                    Revert
                  </Button>
                )}
                <Button
                  id="bot-instructions-save"
                  size="sm"
                  variant="primary"
                  disabled={busy || overLimit || !dirty}
                  onClick={() => void save()}
                >
                  {busy ? "Saving…" : "Save instructions"}
                </Button>
              </div>
            </div>
          </div>

          {error && <ErrorNote>{error}</ErrorNote>}

          <div className="rounded-xl border border-copper/30 bg-copper/10 px-3.5 py-2.5 text-[11.5px] text-ink-soft">
            <span className="font-semibold text-ink">Portable across repos &amp; machines: </span>
            exported in <span className="font-mono text-ink">{bot.name}.bot.json</span>
            {bot.cwd
              ? <> even though this bot points at <span className="font-mono text-ink">{bot.cwd}</span>. Repo rules stay untouched.</>
              : <> alongside this bot&apos;s own workspace files.</>}
          </div>
        </div>

        {/* Right: Effective prompt stack & provider delivery */}
        <div className={`flex min-w-0 flex-col gap-3 ${wide ? "flex-1" : ""}`}>
          <div className={CARD}>
            <div className={CARD_HEAD}>
              <span className={TITLE}>EFFECTIVE PROMPT STACK</span>
              <span className="text-[11px] text-ink-faint">In order of precedence</span>
            </div>
            <div className="flex flex-col gap-2 p-3">
              <div className="flex flex-col gap-1 rounded-lg border border-line bg-well px-3 py-2.5">
                <div className="flex flex-row items-center justify-between gap-2">
                  <span className="text-[12px] font-semibold text-ink">Built-in agent prompt</span>
                  <span className="rounded bg-card px-1.5 py-px font-mono text-[10px] font-semibold text-ink-faint">1 · LOCKED</span>
                </div>
                <span className="text-[11px] text-ink-muted">
                  {PROVIDER_LABEL[bot.provider]}&apos;s tool definitions, safety &amp; coding harness. Never replaced.
                </span>
              </div>

              <div
                className={`flex flex-col gap-1 rounded-lg border px-3 py-2.5 ${
                  draft.trim() ? "border-copper/55 bg-copper/10" : "border-line bg-well opacity-70"
                }`}
              >
                <div className="flex flex-row items-center justify-between gap-2">
                  <span className="text-[12px] font-semibold text-ink">Bot instructions (this tab)</span>
                  <span
                    className={`rounded px-1.5 py-px font-mono text-[10px] font-semibold ${
                      draft.trim() ? "bg-copper text-copper-ink" : "bg-card text-ink-faint"
                    }`}
                  >
                    {draft.trim() ? "2 · APPENDED" : "2 · EMPTY"}
                  </span>
                </div>
                <span className="text-[11px] text-ink-muted">
                  {draft.trim()
                    ? "Injected natively for every provider — overrides repo defaults when they conflict."
                    : "None set yet. Runs use the built-in prompt and folder files only."}
                </span>
                <span className="font-mono text-[10.5px] text-ink-soft">hook: {delivery.hook}</span>
              </div>

              <div className="flex flex-col gap-1.5 rounded-lg border border-line bg-well px-3 py-2.5">
                <div className="flex flex-row items-center justify-between gap-2">
                  <span className="text-[12px] font-semibold text-ink">Folder instructions</span>
                  <span className="rounded bg-card px-1.5 py-px font-mono text-[10px] font-semibold text-ink-faint">3 · DISK</span>
                </div>
                <span className="truncate text-[11px] text-ink-muted" title={bot.cwd ?? bot.workspace}>
                  Auto-discovered in <span className="font-mono">{bot.cwd ?? "own workspace"}</span>.
                </span>
                {files.length > 0 ? (
                  <div className="flex flex-col gap-1 pt-0.5">
                    {files.map((f) => (
                      <div key={f.name} className="flex flex-row items-center justify-between rounded-md border border-line-soft bg-panel px-2.5 py-1">
                        <span className="font-mono text-[11px] text-ink">{f.name}</span>
                        <span className="text-[10.5px] text-ink-faint">detected · {fmtBytes(f.bytes)}</span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <span className="text-[10.5px] text-ink-faint">No CLAUDE.md, AGENTS.md, or GEMINI.md in this folder.</span>
                )}
              </div>
            </div>
          </div>

          <div className={CARD}>
            <div className={CARD_HEAD}>
              <span className={TITLE}>PROVIDER DELIVERY</span>
              <span className="text-[11px] text-ink-faint">Per-run overrides follow too</span>
            </div>
            <div className="flex flex-col gap-1.5 p-3">
              <div className="flex flex-row gap-1.5">
                <div className="flex-1 rounded-lg border border-line-soft bg-well px-2.5 py-1.5">
                  <div className="text-[11px] font-semibold text-ink">Claude / Pi</div>
                  <div className="font-mono text-[10px] text-ink-muted">--append-system-prompt</div>
                </div>
                <div className="flex-1 rounded-lg border border-line-soft bg-well px-2.5 py-1.5">
                  <div className="text-[11px] font-semibold text-ink">Codex</div>
                  <div className="font-mono text-[10px] text-ink-muted">developerInstructions</div>
                </div>
              </div>
              <div className="flex flex-row gap-1.5">
                <div className="flex-1 rounded-lg border border-line-soft bg-well px-2.5 py-1.5">
                  <div className="text-[11px] font-semibold text-ink">Agy (ACP)</div>
                  <div className="font-mono text-[10px] text-ink-muted">systemPrompt.append</div>
                </div>
                <div className="flex-1 rounded-lg border border-line-soft bg-well px-2.5 py-1.5">
                  <div className="text-[11px] font-semibold text-ink">Vibe (fallback)</div>
                  <div className="font-mono text-[10px] text-ink-muted">turn-1 prepend</div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
