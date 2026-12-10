// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/agents/BotsView.tsx at v0.38.0 (licenses/trame-MIT.txt).
import { useAgentRuns } from "./agent-run";
import { AgentView } from "./AgentView";
import { AllBots } from "./AllBots";
import { useBots } from "./bot-api.ts";
import { BotPage } from "./BotPage";

// the bot that started run `runId`, while that run is open
export function useRunBot(runId: string | null) {
  const runs = useAgentRuns(runId !== null);
  return runId ? runs.find((r) => r.id === runId)?.bot ?? null : null;
}

// The Bots view's main pane. `sel`: null for All bots, "new" for a draft, "run:<id>" for a run, else a bot id.
export function BotsPane({ sel, onSelect, onTerminal }: {
  sel: string | null;
  onSelect: (sel: string | null) => void;
  onTerminal: (term: string) => void; // the run continues in a terminal
}) {
  const runId = sel?.startsWith("run:") ? sel.slice("run:".length) : null;
  const owner = useRunBot(runId);
  const { bots } = useBots(true);
  const openRun = (run: string) => onSelect(`run:${run}`);
  if (runId) {
    const name = bots.find((b) => b.id === owner)?.name;
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex h-9 shrink-0 flex-row items-center border-b border-line px-3">
          <button
            id="bots-back"
            type="button"
            className="rounded px-1.5 py-0.5 text-[12px] text-ink-muted hover:bg-hover hover:text-ink"
            onClick={() => onSelect(owner)}
          >
            ← {name ?? "All bots"}
          </button>
        </div>
        <div className="relative flex min-h-0 flex-1 flex-col bg-panel">
          <AgentView key={runId} runId={runId} onClosed={() => onSelect(owner)} onTerminal={onTerminal} />
        </div>
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      {sel === null
        ? <AllBots onOpenBot={onSelect} onOpenRun={openRun} onNew={() => onSelect("new")} />
        : (
          <BotPage
            key={sel}
            botId={sel === "new" ? null : sel}
            onOpenRun={openRun}
            onCreated={onSelect}
            onDeleted={() => onSelect(null)}
          />
        )}
    </div>
  );
}
