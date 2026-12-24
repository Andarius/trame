// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { HostWindow } from "../reconciler";
import { useScale, useTheme } from "../settings/preferences";
import { PoppedLink } from "../term/TermCards";
import { BotIcon, DockIcon } from "../ui/icons";
import { Button, IconButton } from "../ui/ui";
import { useBots } from "./bot-api.ts";
import { BotsColumn } from "./Bots";
import { BotsPane, useRunBot } from "./BotsView";

export const BOTS_WINDOW = "bots";

// the bot icon, white on dark
const BADGE = {
  id: "bots",
  name: "Bots",
  color: null,
  image: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="-5 -5 26 26"><path fill="#1b1d24" d="M-5-5h26v26H-5z"/><g fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="5" width="11" height="8.5" rx="2.5"/><path d="M8 2.5V5M6 9v.5M10 9v.5"/></g></svg>')}`,
};

// The Bots view in a window of its own (`trame://window/bots`), on the selection it had in the main one; a run handed
// to a terminal shows in the main window. `onBack` closes it and shows the view in the main window again.
export function BotsWindow({ sel, onSelect, onClose, onBack, onTerminal }: {
  sel: string | null;
  onSelect: (sel: string | null) => void;
  onClose: () => void;
  onBack: () => void;
  onTerminal: (term: string) => void;
}) {
  const runId = sel?.startsWith("run:") ? sel.slice("run:".length) : null;
  const owner = useRunBot(runId);
  const theme = useTheme(), scale = useScale();
  return (
    <HostWindow name={BOTS_WINDOW} title="Bots" badge={BADGE} width={1100} height={720} onClose={onClose}>
      <div
        systemTheme={theme === "system"}
        uiScale={scale}
        className={`flex h-screen w-full flex-row bg-panel text-ink ${theme === "dark" ? "dark" : ""}`}
      >
        <div className="flex w-[240px] shrink-0 flex-col border-r border-line bg-sidebar">
          <div className="flex h-8 shrink-0 flex-row items-center gap-1.5 border-b border-line pl-2.5 pr-1 text-[11px] font-medium tracking-[0.8px] text-ink-muted">
            <BotIcon size={14} />
            <span className="min-w-0 flex-1 truncate">BOTS</span>
            <IconButton
              id="bots-window-back"
              tone="close"
              className="flex h-6 w-6 items-center justify-center rounded-md hover:bg-hover"
              title="back to the main window"
              aria-label="Back to the main window"
              onClick={onBack}
            >
              <DockIcon size={12} />
            </IconButton>
          </div>
          <div id="bots-window-sidebar" className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2 py-3">
            <BotsColumn selected={runId ? owner : sel} onSelect={onSelect} />
          </div>
        </div>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <BotsPane sel={sel} onSelect={onSelect} onTerminal={onTerminal} />
        </div>
      </div>
    </HostWindow>
  );
}

// the main window's Bots column and pane while the view is in its own window
export function BotsPoppedLink({ onShow }: { onShow: () => void }) {
  const { bots } = useBots();
  return bots.length > 0 && <PoppedLink n={bots.length} onShow={onShow} title="show the window holding the bots" />;
}
export function BotsPopped({ onShow, onBack }: { onShow: () => void; onBack: () => void }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3">
      <span className="text-[13px] text-ink-muted">The bots are in their own window.</span>
      <div className="flex flex-row gap-2">
        <Button id="bots-popped-show" variant="primary" onClick={onShow}>Show window</Button>
        <Button id="bots-popped-back" onClick={onBack}>Bring back here</Button>
      </div>
    </div>
  );
}
