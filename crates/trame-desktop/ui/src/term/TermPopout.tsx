// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/term/TermPopout.tsx (licenses/trame-MIT.txt).

import { useEffect, useState } from "react";
import type { BoardData } from "../api";
import { HostWindow } from "../reconciler";
import { useScale, useTheme } from "../settings/preferences";
import { DockIcon } from "../ui/icons";
import { IconButton } from "../ui/ui";
import { AgentIcon } from "./controls";
import { TerminalView, useTermLook } from "./TerminalView";
import { closeWindow, sessionName, TERM_POPOUT, termNow, type TermNow, useHandoffTarget, useTermDock, useTermSessions } from "./term-api";
import { firstProject, projectBadge } from "./window-badge";

// one shell in a window of its own (`t-<id>`), titled "folder : process"; closing the window sends it back to the dock
export function TermPopout({ id, board, onLink }: { id: string; board: BoardData | null; onLink: (url: string) => void }) {
  const [now, setNow] = useState<TermNow | null>(null);
  const running = useTermSessions().find((x) => x.term === id);
  const shell = useTermDock().terms[id];
  useEffect(() => {
    let live = true;
    const load = () => void termNow(id).then((n) => live && setNow(n));
    load();
    const t = setInterval(load, 2000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [id]);
  const folder = now?.cwd?.replace(/\/+$/, "").split("/").pop() || null;
  const title = [sessionName(running) ?? folder, now?.process].filter(Boolean).join(" : ") || "Terminal";
  const win = `${TERM_POPOUT}${id}`;
  return (
    <HostWindow name={win} title={title} badge={shell && projectBadge(firstProject(board, [shell]), true)} width={900} height={560} onClose={() => closeWindow(win)}>
      <PopoutBody id={id} title={title} cwd={now?.cwd ?? null} agent={running?.agent ?? null} onLink={onLink}
        onBack={() => closeWindow(win)} />
    </HostWindow>
  );
}

function PopoutBody({ id, title, cwd, agent, onLink, onBack }: {
  id: string; title: string; cwd: string | null; agent: string | null; onLink: (url: string) => void; onBack: () => void;
}) {
  const takeHandoff = useHandoffTarget();
  const theme = useTheme(), scale = useScale();
  const { look, zoom } = useTermLook();
  return (
    <div
      systemTheme={theme === "system"}
      onMouseMove={takeHandoff}
      uiScale={scale}
      className={`flex h-screen w-full flex-col bg-panel text-ink ${theme === "dark" ? "dark" : ""}`}
    >
      <div className="flex h-7 shrink-0 flex-row items-center gap-1.5 border-b border-line pl-2.5 pr-1 text-[12px] text-ink">
        {agent && <AgentIcon a={{ harness: agent, icon: null }} />}
        <span className="min-w-0 flex-1 truncate" title={cwd ?? undefined}>{title}</span>
        <IconButton
          id="term-popout-back"
          tone="close"
          className="grid h-6 w-6 place-items-center rounded-md hover:bg-hover"
          title="back to the dock"
          aria-label="Back to the dock"
          onClick={onBack}
        >
          <DockIcon size={12} />
        </IconButton>
      </div>
      <div className="relative flex min-h-0 flex-1 flex-col bg-block">
        <TerminalView id={id} visible focused {...look} onFocus={() => {}} onLink={onLink}
          // the shell owns the keyboard, but for Ctrl/⌘ + = - 0
          onKeyDown={(e) => {
            if (zoom(e)) e.preventDefault();
            e.stopPropagation();
          }} />
      </div>
    </div>
  );
}
