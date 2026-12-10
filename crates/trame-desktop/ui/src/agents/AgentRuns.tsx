// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/agents/AgentRuns.tsx (licenses/trame-MIT.txt).
import { AgentIcon, SECTION_LABEL } from "../term/controls";
import { deleteRun, PROVIDER_NAME, type RunStatus, useAgentDest, useAgentRuns } from "./agent-run";
import { AccountTag } from "./claude-accounts";

const MARK: Record<RunStatus, { mark: string; tone: string }> = {
  starting: { mark: "◌", tone: "text-ink-faint" },
  ready: { mark: "●", tone: "text-live" },
  busy: { mark: "●", tone: "text-wait" },
  interrupting: { mark: "●", tone: "text-wait" },
  stopped: { mark: "○", tone: "text-ink-faint" },
  failed: { mark: "!", tone: "text-blocked" },
};

// The runs Trame owns in the agent view, above Recent.
export function AgentRuns({ selected, onSelect }: { selected: string | null; onSelect: (run: string) => void }) {
  const [claude] = useAgentDest("claude");
  const [codex] = useAgentDest("codex");
  const [agy] = useAgentDest("agy");
  const [vibe] = useAgentDest("vibe");
  const runs = useAgentRuns([claude, codex, agy, vibe].includes("agent") || selected !== null);
  if (!runs.length) return null;
  return (
    <div id="agent-runs" className="flex shrink-0 flex-col gap-0.5">
      <div className={`px-2 pb-1 ${SECTION_LABEL}`}>AGENT VIEW</div>
      {runs.map((r) => (
        <div key={r.id} className="group/run relative flex flex-col">
          <button
            type="button"
            id={`agent-run-${r.id}`}
            title={`${r.cwd}\n${r.sessionId}`}
            className={`flex w-full flex-row items-start gap-1.5 rounded-md px-2 py-1 text-left text-[12.5px] ${selected === r.id ? "bg-active-row text-ink" : "text-ink-muted hover:text-ink-soft"}`}
            onClick={() => onSelect(r.id)}
          >
            {/* the agent's logo, its run state as a dot in the corner */}
            <span className="relative mt-0.5 flex shrink-0" title={r.status}>
              <AgentIcon a={{ harness: r.provider ?? "claude", icon: null }} />
              <span className={`absolute -bottom-1 -right-1 font-mono text-[9px] leading-none ${MARK[r.status].tone}`}>
                {MARK[r.status].mark}
              </span>
            </span>
            <span className="flex min-w-0 flex-col">
              <span className="truncate">{r.cwd.split("/").pop()}</span>
              <span className="flex min-w-0 flex-row items-center gap-1.5 text-[11px] text-ink-faint">
                <span className="truncate">{PROVIDER_NAME[r.provider ?? "claude"]} · {r.status}</span>
                <AccountTag dir={r.account} />
              </span>
            </span>
          </button>
          {/* stops and removes the run */}
          <button
            type="button"
            id={`agent-run-close-${r.id}`}
            title="close this run"
            aria-label="close this run"
            className="absolute right-1.5 top-1.5 hidden rounded px-1 text-[11px] text-ink-faint hover:bg-hover hover:text-ink group-hover/run:flex"
            onClick={() => void deleteRun(r.id).catch(() => {})}
          >
            ✕
          </button>
        </div>
      ))}
    </div>
  );
}
