// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/term/TermGroupPopout.tsx (licenses/trame-MIT.txt).

import { useEffect, useState } from "react";
import type { BoardData } from "../api";
import type { AgentPresence } from "../agents/presence";
import { HostWindow } from "../reconciler";
import { useScale, useTheme } from "../settings/preferences";
import { keysOf, showCombo } from "../app/keymap";
import { DockIcon, PlusIcon } from "../ui/icons";
import { IconButton } from "../ui/ui";
import { AgentIcon, EntityIcon, PresenceDot, TerminalConfirmation } from "./controls";
import { projectFor } from "./project-for";
import { GROUP_HEAD } from "./TermCards";
import TerminalDock from "./TerminalDock";
import { TermPopout } from "./TermPopout";
import {
  adoptTerminals, ALL_AGENTS, closeWindow, GROUP_POPOUT, TERM_POPOUT, listTerms, NEW_TERMINAL, repoName, revealTerminal, useRepoNames, savedShells, sessionLabel,
  type TermInfo, type TermSession, useTermDock, useTermSessions,
} from "./term-api";

const POLL_MS = 3000;

type Props = { board: BoardData | null; presence: AgentPresence; onLink: (url: string) => void };

// the windows of their own the dock opened, one per project (or every agent) or shell; closing one brings its shells back
export function TermWindows(props: Props) {
  const { wins } = useTermDock();
  return wins.map((win) => {
    if (win.startsWith(TERM_POPOUT)) return <TermPopout key={win} id={win.slice(TERM_POPOUT.length)} onLink={props.onLink} />;
    const project = win.slice(GROUP_POPOUT.length);
    const name = props.board?.projects.find((p) => p.id === project)?.name ?? "Project";
    return (
      <HostWindow key={win} name={win} title={project === ALL_AGENTS ? "Agents" : `${name} · agents`}
        width={900} height={560} onClose={() => closeWindow(win)}>
        <TermGroupPopout project={project} {...props} />
      </HostWindow>
    );
  });
}

// a project's agents in a window of their own (`g-<project>`), or every agent (`g-all`): their list, and their shells
// in a dock of this window's own (tabs, splits), laid out as it was left
export function TermGroupPopout({ project, board, presence, onLink }: { project: string } & Props) {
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

  // its agents: a card's project, else the project its shell was opened for
  const cardProject = new Map(board?.sessions.map((s) => [s.id, s.client_id]));
  const projectOf = (t: TermInfo | undefined) => (t?.card && cardProject.get(t.card)) || t?.project || projectFor(board, t?.cwd)?.id || null;
  const name = (id: string | null) => (id && board?.projects.find((x) => x.id === id)?.name) || "No project";
  // as the sidebar: those waiting on you first, then the latest active; every agent's window by project first,
  // leaving the shells another window holds
  const seen = (x: TermSession) => x.updated_at ?? x.started_at ?? 0;
  const mine = sessions
    .filter((x) => terms[x.term] && !dock.out[x.term] && (all || projectOf(terms[x.term]) === project))
    .sort((a, b) =>
      (all ? name(projectOf(terms[a.term])).localeCompare(name(projectOf(terms[b.term]))) : 0) ||
      Number(!!b.waiting) - Number(!!a.waiting) || seen(b) - seen(a)
    );
  // this window's dock takes in its agents' shells as they appear, and the others it was left holding
  const self = `${GROUP_POPOUT}${project}`;
  const [kept] = useState(() => savedShells(self));
  const memberKey = [...new Set([...mine.map((x) => x.term), ...kept.filter((id) => terms[id])])].sort().join(",");
  useEffect(() => {
    adoptTerminals(self, memberKey.split(",").filter(Boolean).map((id) => terms[id]).filter(Boolean));
  }, [memberKey, self, terms]);
  const current = dock.tabs.find((t) => t.id === dock.active)?.focus ?? null;

  useRepoNames(Object.values(terms).map((t) => t.cwd));
  const p = board?.projects.find((x) => x.id === project);
  const title = all ? "Agents" : p?.name ?? "Project";

  return (
    <div
      systemTheme={theme === "system"}
      uiScale={scale}
      className={`flex h-screen w-full flex-row bg-panel text-ink ${theme === "dark" ? "dark" : ""}`}
    >
      <div className="flex w-56 shrink-0 flex-col border-r border-line bg-sidebar">
        <div className="flex h-8 shrink-0 flex-row items-center gap-1.5 border-b border-line pl-2.5 pr-1 text-[11px] font-medium tracking-[0.8px] text-ink-muted">
          {p && <EntityIcon icon={p.icon} size={14} />}
          <span className="min-w-0 flex-1 truncate">{title.toUpperCase()}</span>
          <span className="tabular-nums text-ink-faint">{mine.length}</span>
          <IconButton
            id="term-window-new"
            tone="close"
            className="grid h-6 w-6 place-items-center rounded-md hover:bg-hover"
            title={`New terminal or agent (${keysOf("term.newHere").map((k) => showCombo(k)).join(", ")})`}
            aria-label="New terminal or agent"
            onClick={() => window.dispatchEvent(new Event(NEW_TERMINAL))}
          >
            <PlusIcon size={13} />
          </IconButton>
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
        <div aria-label="Agents" className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto p-1.5">
          {mine.length === 0 && <span className="px-2 py-1 text-[11.5px] text-ink-muted">No agent running{all ? "" : " in this project"}.</span>}
          {mine.map((x, i) => {
            const t = terms[x.term];
            const group = all ? name(projectOf(t)) : null;
            const head = group !== null && (i === 0 || name(projectOf(terms[mine[i - 1].term])) !== group);
            const state = x.waiting ? "waiting" : x.asleep ? (x.suspended ? "suspended" : "not resumed") : x.busy ? "working" : x.done ? "done" : "idle";
            return [
              head && (
                <div key={`head:${group}`} className={`${GROUP_HEAD} ${i ? "mt-2" : ""}`}>
                  <EntityIcon icon={board?.projects.find((p) => p.id === projectOf(t))?.icon} size={14} />
                  <span className="truncate">{group!.toUpperCase()}</span>
                </div>
              ),
              <button
                key={x.term}
                id={`term-window-agent-${x.term}`}
                type="button"
                onClick={() => void revealTerminal(x.term, self)}
                className={`flex flex-col rounded-md px-2 py-1.5 text-left text-[12.5px] ${
                  x.term === current ? "bg-active-row text-ink" : "text-ink-soft hover:bg-hover"
                } ${x.waiting ? "bg-wait/[0.14]" : ""}`}
              >
                <span className="flex flex-row items-center gap-2">
                  <PresenceDot size="md" state={x.waiting ? "waiting" : x.busy ? "working" : "off"} className="shrink-0" />
                  <span className="min-w-0 flex-1 truncate">{sessionLabel(x)}</span>
                </span>
                <span className="flex flex-row items-center gap-1.5 pl-[15px] text-[11px] text-ink-muted">
                  <AgentIcon a={{ harness: x.agent, icon: null }} />
                  <span className="truncate">{[repoName(t?.cwd ?? null), state].filter(Boolean).join(" · ")}</span>
                </span>
              </button>,
            ];
          })}
        </div>
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <TerminalDock board={board} presence={presence} onLink={onLink}
          scope={{ all: true, term: null, card: null, project: all ? null : project, cwd: null }} />
      </div>
      <TerminalConfirmation />
    </div>
  );
}
