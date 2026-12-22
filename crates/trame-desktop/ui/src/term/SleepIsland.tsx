// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { useEffect, useState } from "react";
import { agentName } from "../agents/presence";
import { CloseIcon, MoonIcon, PlayIcon } from "../ui/icons";
import { AgentIcon } from "./controls";
import { closeTerminal, repoName, resumeTerminal, useTermDock, useTermSessions } from "./term-api";
import { shortModel } from "./agent-inbox";

// "just now", "12m", "6h", "2d"
const ago = (since: number, now: number) => {
  const min = Math.max(0, Math.floor((now - since * 1000) / 60_000));
  return min < 1 ? "just now" : min < 60 ? `${min}m` : min < 1440 ? `${Math.floor(min / 60)}h` : `${Math.floor(min / 1440)}d`;
};
const named = (agent: string) => {
  const name = agentName(agent);
  return name.charAt(0).toUpperCase() + name.slice(1);
};

// a suspended agent's pane: its screen stays as it left it, dimmed and framed, with a badge and a floating island; Enter resumes
export function SleepIsland({ id, since }: { id: string; since: number | null }) {
  const cwd = useTermDock().terms[id]?.cwd ?? null;
  const agent = useTermSessions().find((x) => x.term === id);
  const [now, setNow] = useState(Date.now());
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const when = since ? ago(since, now) : null;
  const who = agent ? named(agent.agent) : "Agent";
  const detail = [repoName(cwd), shortModel(agent?.model), "scroll & copy stay active"].filter(Boolean).join(" · ");
  const resume = () => void resumeTerminal(id).then(() => setError(null), (e: Error) => setError(e.message));
  return (
    <>
      <div id={`term-dim-${id}`} className="pointer-events-none absolute inset-0 bg-canvas/45" />
      <div className="pointer-events-none absolute inset-1 rounded-md border border-dashed border-chipline" />
      <span id={`term-sleeping-${id}`} className="pointer-events-none absolute right-3 top-2 flex flex-row items-center gap-1 rounded-full border border-chipline bg-panel px-2 py-0.5 text-[11px] text-ink-soft">
        <MoonIcon size={11} />
        {when ? `Sleeping · ${when}` : "Sleeping"}
      </span>
      <div className="pointer-events-none absolute inset-x-0 bottom-4 flex flex-row justify-center px-4">
        <div id={`term-island-${id}`} className="pointer-events-auto flex min-w-0 max-w-[720px] flex-row items-center gap-3 rounded-xl border border-chipline bg-panel-modal px-3 py-2.5 shadow-lg shadow-black/40">
          <span className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line bg-block">
            {agent ? <AgentIcon a={{ harness: agent.agent, icon: null }} size={16} /> : <MoonIcon size={14} />}
            <span className="absolute -bottom-1 -right-1 flex h-[14px] w-[14px] items-center justify-center rounded-full border border-line bg-panel text-ink-muted">
              <MoonIcon size={9} />
            </span>
          </span>
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="flex flex-row items-center gap-1.5 text-[12.5px]">
              <span className="font-medium text-ink">{since ? `${who} suspended` : `${who} restored at launch`}</span>
              {when && <span className="text-ink-faint">{when === "just now" ? "· just now" : `· ${when} ago`}</span>}
            </span>
            <span className="truncate text-[11.5px] text-ink-muted">{error ?? detail}</span>
          </span>
          <button id={`term-island-close-${id}`} type="button" title="close the shell without resuming"
            className="ml-2 flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-ink-muted hover:bg-hover hover:text-blocked"
            onClick={() => void closeTerminal(id)}>
            <CloseIcon />
          </button>
          <button id={`term-island-resume-${id}`} type="button" title="resume the agent on its conversation (Enter)"
            className="flex shrink-0 flex-row items-center gap-1.5 rounded-md bg-copper px-3 py-1.5 text-[12px] font-medium text-copper-ink hover:brightness-110"
            onClick={resume}>
            <PlayIcon size={10} />
            Resume
            <span className="rounded border border-copper-ink/30 px-1 text-[10px] leading-[14px]">↵</span>
          </button>
        </div>
      </div>
    </>
  );
}
