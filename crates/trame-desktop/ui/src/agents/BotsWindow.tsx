// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { useState } from "react";
import { HostWindow } from "../reconciler";
import { useScale, useTheme } from "../settings/preferences";
import { BotIcon } from "../ui/icons";
import { BotsColumn } from "./Bots";
import { BotsPane, useRunBot } from "./BotsView";

export const BOTS_WINDOW = "bots";

// The Bots view in a window of its own (`trame://window/bots`); a run handed to a terminal shows in the main window.
export function BotsWindow({ onClose, onTerminal }: { onClose: () => void; onTerminal: (term: string) => void }) {
  const [sel, setSel] = useState<string | null>(null);
  const runId = sel?.startsWith("run:") ? sel.slice("run:".length) : null;
  const owner = useRunBot(runId);
  const theme = useTheme(), scale = useScale();
  return (
    <HostWindow name={BOTS_WINDOW} title="Bots" width={1100} height={720} onClose={onClose}>
      <div
        systemTheme={theme === "system"}
        uiScale={scale}
        className={`flex h-screen w-full flex-row bg-panel text-ink ${theme === "dark" ? "dark" : ""}`}
      >
        <div className="flex w-[240px] shrink-0 flex-col border-r border-line bg-sidebar">
          <div className="flex h-8 shrink-0 flex-row items-center gap-1.5 border-b border-line px-2.5 text-[11px] font-medium tracking-[0.8px] text-ink-muted">
            <BotIcon size={14} />
            <span>BOTS</span>
          </div>
          <div id="bots-window-sidebar" className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2 py-3">
            <BotsColumn selected={runId ? owner : sel} onSelect={setSel} />
          </div>
        </div>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <BotsPane sel={sel} onSelect={setSel} onTerminal={onTerminal} />
        </div>
      </div>
    </HostWindow>
  );
}
