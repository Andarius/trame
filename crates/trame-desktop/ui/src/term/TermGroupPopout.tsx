// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/term/TermGroupPopout.tsx (licenses/trame-MIT.txt).

import { type ReactNode, useEffect, useState } from "react";
import type { BoardData, Session } from "../api";
import type { AgentPresence } from "../agents/presence";
import { HostWindow } from "../reconciler";
import { useScale, useTheme } from "../settings/preferences";
import { DockIcon } from "../ui/icons";
import { IconButton } from "../ui/ui";
import { EntityIcon, TerminalConfirmation } from "./controls";
import { shellProject } from "./project-for";
import { TermToolsRow, useTermTools } from "./AgentTools";
import { TermCards } from "./TermCards";
import TerminalDock from "./TerminalDock";
import { TermPopout } from "./TermPopout";
import { firstProject, projectBadge } from "./window-badge";
import {
  adoptTerminals, ALL_AGENTS, closeWindow, GROUP_POPOUT, TERM_POPOUT, listTerms, NEW_TERMINAL, useRepoNames, savedShells, setListed,
  type TermInfo, useHandoffTarget, useTermDock, useTermSessions,
} from "./term-api";

const POLL_MS = 3000;
const none = () => {};

// `card`: the right stripe's card details, drawn as in the main window
type Props = {
  board: BoardData | null;
  presence: AgentPresence;
  onLink: (url: string) => void;
  card: (c: Session, close: () => void) => ReactNode;
};

// the windows of their own the dock opened, one per project (or every agent) or shell; closing one brings its shells back
export function TermWindows(props: Props) {
  const { wins, out, terms } = useTermDock();
  if (!props.board) return null; // a window opens on its project's icon
  return wins.map((win) => {
    if (win.startsWith(TERM_POPOUT)) return <TermPopout key={win} id={win.slice(TERM_POPOUT.length)} board={props.board} onLink={props.onLink} />;
    const project = win.slice(GROUP_POPOUT.length);
    const p = props.board?.projects.find((p) => p.id === project);
    const name = p?.name ?? "Project";
    const held = Object.keys(out).filter((id) => out[id].group === project).flatMap((id) => terms[id] ?? []);
    return (
      <HostWindow key={win} name={win} title={project === ALL_AGENTS ? "Agents" : `${name} · agents`}
        badge={projectBadge(p ?? firstProject(props.board, held))} width={900} height={560} onClose={() => closeWindow(win)}>
        <TermGroupPopout project={project} {...props} />
      </HostWindow>
    );
  });
}

// a project's agents in a window of their own (`g-<project>`), or every agent (`g-all`): their list, and their shells
// in a dock of this window's own (tabs, splits), laid out as it was left
export function TermGroupPopout({ project, board, presence, onLink, card }: { project: string } & Props) {
  const takeHandoff = useHandoffTarget();
  const all = project === ALL_AGENTS;
  const [terms, setTerms] = useState<Record<string, TermInfo>>({});
  const sessions = useTermSessions();
  const dock = useTermDock();
  const theme = useTheme(), scale = useScale();
  useEffect(() => {
    const load = () =>
      void listTerms().then((l) => setTerms(Object.fromEntries(l.filter((t) => !t.exited).map((t) => [t.id, t]))), () => {});
    load();
    const t = setInterval(load, POLL_MS);
    return () => clearInterval(t);
  }, []);

  // its agents: a card's project, else the project its shell was opened for, else its folder's
  const projectOf = (t: TermInfo | undefined) => shellProject(board, t);
  // its agents, leaving the shells another window holds; TermCards orders and groups them
  const mine = sessions.filter((x) => terms[x.term] && !dock.out[x.term] && (all || projectOf(terms[x.term]) === project));
  const members = new Set(mine.map((x) => x.term));
  // this window's dock takes in its agents' shells as they appear, and the others it was left holding
  const self = `${GROUP_POPOUT}${project}`;
  const [kept] = useState(() => savedShells(self));
  const memberKey = [...new Set([...mine.map((x) => x.term), ...kept.filter((id) => terms[id])])].sort().join(",");
  const listed = mine.map((x) => x.term).sort().join(",");
  useEffect(() => setListed(self, listed.split(",").filter(Boolean)), [listed, self]);
  useEffect(() => {
    adoptTerminals(self, memberKey.split(",").filter(Boolean).map((id) => terms[id]).filter(Boolean));
  }, [memberKey, self, terms]);
  const current = dock.tabs.find((t) => t.id === dock.active)?.focus ?? null;
  // the right stripe's tool windows for the agent shown, as beside the main window's dock
  const tools = useTermTools({ board, presence, term: current, card: null, visible: true });

  useRepoNames(Object.values(terms).map((t) => t.cwd));
  const p = board?.projects.find((x) => x.id === project);
  const title = all ? "Agents" : p?.name ?? "Project";

  return (
    <div
      systemTheme={theme === "system"}
      onMouseMove={takeHandoff}
      uiScale={scale}
      className={`flex h-screen w-full flex-row bg-panel text-ink ${theme === "dark" ? "dark" : ""}`}
    >
      <div className="flex w-[240px] shrink-0 flex-col border-r border-line bg-sidebar">
        <div className="flex h-8 shrink-0 flex-row items-center gap-1.5 border-b border-line pl-2.5 pr-1 text-[11px] font-medium tracking-[0.8px] text-ink-muted">
          {p && <EntityIcon icon={p.icon} size={14} />}
          <span className="min-w-0 flex-1 truncate">{title.toUpperCase()}</span>
          <IconButton
            id="term-window-back"
            tone="close"
            className="grid h-6 w-6 place-items-center rounded-md hover:bg-hover"
            title="back to the main window"
            aria-label="Back to the main window"
            onClick={() => closeWindow(self)}
          >
            <DockIcon size={12} />
          </IconButton>
        </div>
        <div className="flex min-h-0 flex-1 flex-col px-3 py-3">
          <TermCards
            board={board}
            presence={presence}
            selected={null}
            selectedProject={null}
            all={false}
            selectedTerm={current}
            onSelectAll={none}
            onSelectTerm={none}
            onSelect={none}
            onSelectProject={none}
            recent={null}
            history={false}
            onSelectRecent={none}
            onSelectHistory={none}
            agentRun={null}
            onSelectAgent={none}
            popout={{ only: (x) => members.has(x.term), onNew: () => window.dispatchEvent(new Event(NEW_TERMINAL)) }}
          />
        </div>
      </div>
      <TermToolsRow t={tools} card={card}>
        <TerminalDock board={board} presence={presence} onLink={onLink}
          scope={{ all: true, term: null, card: null, project: all ? null : project, cwd: null }}
          details={tools.tools.length ? !!tools.shown : null} onToggleDetails={tools.toggle} />
      </TermToolsRow>
      <TerminalConfirmation />
    </div>
  );
}
