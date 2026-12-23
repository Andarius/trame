// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/agents/Bots.tsx at v0.38.0 (licenses/trame-MIT.txt).
import { createContext, useContext, useState } from "react";
import type { BoardData, Project } from "../api";
import { NewChip } from "../app/Sidebar";
import { clientColor } from "../components/client-color";
import { EntityIcon, MenuRow, Popover, PresenceDot } from "../term/controls";
import { useLocalStorage } from "../term/preferences";
import { droppedOutside } from "../term/term-api";
import { BotIcon, ChartIcon, PlusIcon, PopOutIcon } from "../ui/icons";
import { daysSince, shortAge } from "../sessions/board-model";
import { type Bot, useBots } from "./bot-api.ts";
import { BotAvatar, type BotState, botState, Glyph } from "./bot-faces.tsx";
import { BOT_SECTIONS_CODEC, BOT_SECTIONS_KEY, type BotGroup, type BotSection, groupBots, nameSection, placeBot, sectionOfBot } from "./bot-groups.ts";
import { botFolder } from "./bot-stats.ts";
import { SECTION_LABEL } from "./bot-ui.tsx";

// the ones that need you first, then the working ones; otherwise as the API lists them
const RANK: Record<BotState, number> = { "needs you": 0, working: 1, idle: 2 };
const byState = (a: Bot, b: Bot) => RANK[botState(a)] - RANK[botState(b)];
const ROW = "flex w-full flex-row items-center gap-2 rounded-md px-2 py-1 text-left text-[12.5px]";

// the board the bot views place bots in projects with
export const BotsBoard = createContext<BoardData | null>(null);
export const useBotsBoard = () => useContext(BotsBoard);

export const useBotSections = () => useLocalStorage<BotSection[]>(BOT_SECTIONS_KEY, [], BOT_SECTIONS_CODEC);

const groupKey = ({ section, project }: BotGroup<Bot>) => (section !== null ? `section:${section}` : `project:${project?.id ?? "none"}`);

// a group's heading over its bots: the section's name, or the project's icon, else its color dot
export function GroupHeading({ group: { section, project }, sections, className }: {
  group: BotGroup<Bot>;
  sections: boolean; // the list has sections of the user's own
  className: string;
}) {
  return (
    <div className={`flex min-w-0 flex-row items-center gap-1.5 ${className}`}>
      {project && (project.icon
        ? <EntityIcon icon={project.icon} size={12} />
        : <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: clientColor(project.name, project.color) }} />)}
      <span className="truncate">{section ?? project?.name ?? (sections ? "Other bots" : "No project")}</span>
    </div>
  );
}

// a section's name being typed: Enter keeps it, Escape or a click elsewhere doesn't
function SectionName({ initial, onDone }: { initial: string; onDone: (name: string | null) => void }) {
  const [name, setName] = useState(initial);
  return (
    <input
      id="bots-section-name"
      autoFocus
      aria-label="Section name"
      placeholder="Section name"
      value={name}
      onChange={(e) => setName(e.target.value)}
      onBlur={() => onDone(null)}
      onKeyDown={(e) => {
        if (e.key === "Enter") onDone(name);
        else if (e.key === "Escape") onDone(null);
        else return;
        e.preventDefault();
      }}
      className="mx-1 min-w-0 shrink-0 rounded-md border border-line bg-transparent px-2 py-1 text-[12px] text-ink focus:border-copper"
    />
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
  const [sections, setSections] = useBotSections();
  const groups = groupBots(board, [...bots].sort(byState), sections);
  const [dragged, setDragged] = useState<string | null>(null);
  const [dropOn, setDropOn] = useState<string | null>(null);
  // the section being named: "" for a new one
  const [naming, setNaming] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; section?: string; bot?: string } | null>(null);
  const move = (bot: string, to: string | null) => setSections((all) => placeBot(all, bot, to));
  const rename = (name: string | null) => {
    const from = naming;
    setNaming(null);
    if (name !== null) setSections((all) => nameSection(all, from || null, name));
  };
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
        {groups.map((group) => {
          const key = groupKey(group);
          const { section } = group;
          // a bot dropped on a section moves there; on the bots without one, it leaves its section
          const droppable = dragged !== null && sectionOfBot(sections, dragged) !== section;
          return (
            <div
              key={key}
              id={`bots-group-${key}`}
              className={`flex flex-col gap-0.5 rounded-md${droppable && dropOn === key ? " bg-copper/10 ring-1 ring-copper/40" : ""}`}
              onDragEnter={droppable ? () => setDropOn(key) : undefined}
              onDragLeave={droppable ? () => setDropOn(null) : undefined}
              onDragOver={droppable ? (e) => (e.preventDefault(), dropOn !== key && setDropOn(key)) : undefined}
              onDrop={droppable ? (e) => {
                e.preventDefault();
                move(dragged, section);
                setDropOn(null);
                setDragged(null);
              } : undefined}
            >
              {naming !== null && naming === section ? <SectionName initial={section} onDone={rename} /> : (groups.length > 1 || group.project !== null || section !== null) && (
                <div onContextMenu={section === null ? undefined : (e) => (e.preventDefault(), setMenu({ x: e.clientX, y: e.clientY, section }))}
                  title={section === null ? undefined : "right-click: rename or remove this section"}>
                  <GroupHeading group={group} sections={sections.length > 0} className="px-2 pb-0.5 pt-2 text-[11px] text-ink-faint" />
                </div>
              )}
              {group.bots.length === 0 && <span className="px-2 pb-1 text-[11px] text-ink-faint">Drop a bot here</span>}
              {group.bots.map((b) => {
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
                    onContextMenu={sections.length ? (e) => (e.preventDefault(), setMenu({ x: e.clientX, y: e.clientY, bot: b.id })) : undefined}
                    draggable
                    dragPreview={b.name}
                    onDragStart={() => setDragged(b.id)}
                    onDragEnd={(e) => {
                      setDragged(null);
                      setDropOn(null);
                      if (onPopOut && droppedOutside(e)) onPopOut(b.id);
                    }}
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
              })}
            </div>
          );
        })}
        {bots.length > 0 && (naming === "" ? <SectionName initial="" onDone={rename} /> : (
          <button
            type="button"
            id="bots-new-section"
            title="a section of your own: drag bots onto it"
            className="flex shrink-0 flex-row items-center gap-1.5 px-2 py-1 text-left text-[11.5px] text-ink-faint hover:text-ink-soft"
            onClick={() => setNaming("")}
          >
            <PlusIcon size={11} />
            New section
          </button>
        ))}
        {menu && (
          <Popover point={menu} onClose={() => setMenu(null)} className="w-48">
            {menu.section !== undefined
              ? (
                <>
                  <MenuRow id="bots-section-rename" onClick={() => (setNaming(menu.section!), setMenu(null))}>Rename section</MenuRow>
                  <MenuRow
                    id="bots-section-remove"
                    title="its bots go back to their projects"
                    onClick={() => (setSections((all) => all.filter((s) => s.name !== menu.section)), setMenu(null))}
                  >
                    Remove section
                  </MenuRow>
                </>
              )
              : [...sections.map((s) => s.name), null].filter((to) => to !== sectionOfBot(sections, menu.bot!)).map((to) => (
                <MenuRow key={to ?? ""} id={`bots-move-${to ?? "out"}`} onClick={() => (move(menu.bot!, to), setMenu(null))}>
                  {to === null ? "Take out of its section" : `Move to ${to}`}
                </MenuRow>
              ))}
          </Popover>
        )}
      </div>
    </div>
  );
}
