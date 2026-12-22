// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/agents/Bots.tsx at v0.38.0 (licenses/trame-MIT.txt).
import { createContext, useContext } from "react";
import type { BoardData, Project } from "../api";
import { NewChip } from "../app/Sidebar";
import { clientColor } from "../components/client-color";
import { EntityIcon, PresenceDot } from "../term/controls";
import { droppedOutside } from "../term/term-api";
import { BotIcon, ChartIcon, PopOutIcon } from "../ui/icons";
import { daysSince, shortAge } from "../sessions/board-model";
import { type Bot, useBots } from "./bot-api.ts";
import { BotAvatar, type BotState, botState, Glyph } from "./bot-faces.tsx";
import { groupBots } from "./bot-groups.ts";
import { botFolder } from "./bot-stats.ts";
import { SECTION_LABEL } from "./bot-ui.tsx";

// the ones that need you first, then the working ones; otherwise as the API lists them
const RANK: Record<BotState, number> = { "needs you": 0, working: 1, idle: 2 };
const byState = (a: Bot, b: Bot) => RANK[botState(a)] - RANK[botState(b)];
const ROW = "flex w-full flex-row items-center gap-2 rounded-md px-2 py-1 text-left text-[12.5px]";

// the board the bot views place bots in projects with
export const BotsBoard = createContext<BoardData | null>(null);
export const useBotsBoard = () => useContext(BotsBoard);

// a project's heading over its bots: its icon, else its color dot
export function ProjectHeading({ project, className }: { project: Project | null; className: string }) {
  return (
    <div className={`flex flex-row items-center gap-1.5 ${className}`}>
      {project && (project.icon
        ? <EntityIcon icon={project.icon} size={12} />
        : <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: clientColor(project.name, project.color) }} />)}
      <span className="truncate">{project?.name ?? "No project"}</span>
    </div>
  );
}

// The Bots view's column: All bots, then every bot with what it is doing.
// `selected` is the main pane's: null for All bots, "new" for a draft, else a bot id.
// `onPopOut` moves the view to a window of its own, on a bot when its row was dragged out; absent in that window.
export function BotsColumn({ selected, onSelect, onPopOut }: {
  selected: string | null;
  onSelect: (sel: string | null) => void;
  onPopOut?: (bot?: string) => void;
}) {
  const { bots, loaded } = useBots(true);
  const board = useBotsBoard();
  const groups = groupBots(board, [...bots].sort(byState));
  const working = bots.filter((b) => botState(b) === "working").length;
  const asking = bots.filter((b) => botState(b) === "needs you").length;
  return (
    <div id="bots-column" aria-label="Bots" className="flex flex-col gap-3">
      {bots.length > 0 && (
        <button
          id="bots-all"
          type="button"
          title="every bot's activity over four weeks"
          className={`${ROW} ${selected === null ? "bg-active-row text-ink" : "text-ink-soft hover:bg-hover hover:text-ink"}`}
          onClick={() => onSelect(null)}
        >
          <span className="grid h-[22px] w-[22px] shrink-0 place-items-center text-ink-muted">
            <ChartIcon size={14} />
          </span>
          <span className="font-medium">All bots</span>
        </button>
      )}
      <div className="flex flex-col gap-0.5">
        <div className="flex flex-row items-center px-2 pb-1">
          <span className={`flex min-w-0 flex-1 flex-row items-center gap-1 whitespace-nowrap ${SECTION_LABEL}`}>
            <BotIcon size={12} />
            BOTS
            {bots.length > 0 && <span>· {bots.length}</span>}
            {asking > 0 && (
              <span className="flex flex-row items-center gap-1 tracking-normal text-wait" title={`${asking} need${asking === 1 ? "s" : ""} you`}>
                · <PresenceDot state="waiting" size="md" />
                {asking}
              </span>
            )}
            {working > 0 && <span className="tracking-normal text-live">· {working} working</span>}
          </span>
          <button
            id="bots-new"
            type="button"
            title="new bot: an agent that Slack, a hook or you can start in one folder"
            aria-label="new bot"
            className={`mr-1 flex h-5 w-5 items-center justify-center rounded text-[15px] leading-none hover:bg-active-row hover:text-ink ${
              selected === "new" ? "bg-active-row text-ink" : "text-ink-muted"
            }`}
            onClick={() => onSelect("new")}
          >
            +
          </button>
          {onPopOut && (
            <button
              id="bots-popout"
              type="button"
              title="move the bots to a window of their own, or drag one out of this window"
              aria-label="Open the bots in their own window"
              className="mr-1 flex h-5 w-5 items-center justify-center rounded text-ink-muted hover:bg-active-row hover:text-ink"
              onClick={() => onPopOut()}
            >
              <PopOutIcon size={12} />
            </button>
          )}
        </div>
        {loaded && bots.length === 0 && <NewChip label="New bot" indent={8} onClick={() => onSelect("new")} />}
        {groups.map(({ project, bots: grouped }) => [
          (groups.length > 1 || project !== null) && (
            <ProjectHeading key={`project-${project?.id ?? "none"}`} project={project} className="px-2 pb-0.5 pt-2 text-[11px] text-ink-faint" />
          ),
          ...grouped.map((b) => {
          const state = botState(b);
          return (
            <button
              key={b.id}
              id={`bot-row-${b.id}`}
              type="button"
              title={b.cwd ?? b.workspace}
              className={`${ROW} ${
                selected === b.id
                  ? "bg-active-row text-ink"
                  : `${state === "needs you" ? "bg-wait/[0.14] " : ""}text-ink-soft hover:bg-hover hover:text-ink`
              }`}
              onClick={() => onSelect(b.id)}
              draggable={!!onPopOut}
              dragPreview={b.name}
              onDragEnd={onPopOut && ((e) => droppedOutside(e) && onPopOut(b.id))}
            >
              <BotAvatar bot={b} state={state === "idle" ? null : state} ring="border-sidebar" />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="flex flex-row items-center gap-2">
                  <span className="min-w-0 flex-1 truncate font-medium">{b.name}</span>
                  {state === "idle" && b.lastRunAt && (
                    <span className="shrink-0 font-mono text-[10px] tabular-nums text-ink-faint" title="its latest run started">
                      {shortAge(daysSince(b.lastRunAt))}
                    </span>
                  )}
                </span>
                <span className="flex min-w-0 flex-row items-center gap-1 text-[11px] text-ink-faint">
                  {state === "idle" && b.slack && (
                    <span className="shrink-0" title="Slack mentions start it">
                      <Glyph name="slack" className="h-2.5 w-2.5" />
                    </span>
                  )}
                  <span className={`truncate ${state === "needs you" ? "text-wait" : state === "working" ? "text-live" : ""}`}>
                    {state === "idle" ? b.role || botFolder(b) : state}
                  </span>
                </span>
              </span>
            </button>
          );
          }),
        ])}
      </div>
    </div>
  );
}
