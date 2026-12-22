// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { GitBranch as BranchIcon, Terminal as TerminalIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { commandId, machineInfo, startRemoteRun } from "../agents/agent-run";
import { folderLabel, type MachineInfo, type RemoteAgentChoice, remoteFolders, worktreeOf } from "../agents/remote-start";
import type { ProjectRepo } from "../api";
import { DeviceIcon } from "../ui/icons";
import { AgentIcon, SECTION_LABEL } from "./controls";
import type { Device } from "./fleet";

export const chipClass = (on: boolean) =>
  `flex flex-row items-center gap-1.5 rounded-md border px-2.5 py-1 text-[12px] ${
    on ? "border-copper/60 bg-copper/10 text-ink" : "border-line text-ink-muted hover:text-ink disabled:opacity-50"
  }`;
const agentKey = (a: RemoteAgentChoice) => `${a.provider}:${a.account ?? ""}`;
export const NOT_CONTROLLED = { observe: "watch only", off: "remote control off" };

// where the agent runs: this computer, or another one that allows it
export function MachineChips({ fleet, node, onPick }: { fleet: Device[]; node: string | null; onPick: (node: string | null) => void }) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className={SECTION_LABEL}>ON</div>
      <div className="flex flex-row flex-wrap gap-1.5">
        <button id="term-on-here" type="button" aria-pressed={node === null} className={chipClass(node === null)} onClick={() => onPick(null)}>
          <DeviceIcon size={14} />
          This computer
        </button>
        {fleet.map((d) => {
          const why = d.control === "control" ? null : NOT_CONTROLLED[d.control ?? "off"];
          return (
            <button key={d.device} id={`term-on-${d.device}`} type="button" aria-pressed={node === d.device} disabled={!!why}
              title={why ? `Allow Control on ${d.label}: Settings › Agents › Remote` : undefined}
              className={chipClass(node === d.device)} onClick={() => onPick(d.device)}>
              <DeviceIcon kind={d.kind} size={14} />
              {d.label}
              {why && <span className="text-[11px] text-ink-faint">{why}</span>}
            </button>
          );
        })}
      </div>
      {node && (
        <span className="text-[11.5px] text-ink-muted">
          Keeps running there when this computer sleeps. Shells open on this computer only.
        </span>
      )}
    </div>
  );
}

// The dialog's choices for another machine: its agents, then its folders; `projects` is the dialog's own section.
export function RemoteStart({ device, repos, names, projects, onStarted }: {
  device: Device;
  repos: ProjectRepo[]; // the chosen project's
  names: Map<string, string>; // repo names by git remote
  projects: ReactNode;
  onStarted: (run: string) => void;
}) {
  const [info, setInfo] = useState<MachineInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [starting, setStarting] = useState<string | null>(null);
  const [asked, setAsked] = useState(0);
  // one command per choice, kept until it succeeds: a retry can't start a second agent
  const commands = useRef(new Map<string, string>());
  useEffect(() => {
    let active = true;
    setInfo(null);
    setError(null);
    machineInfo(device.device).then(
      (i) => active && setInfo(i),
      (e: Error) => active && setError(e.message),
    );
    return () => { active = false; };
  }, [device.device, asked]);
  const agents = info?.agents ?? [];
  const agent = agents.find((a) => agentKey(a) === picked) ?? agents.find((a) => !a.refused) ?? null;
  const folders = remoteFolders(info?.folders ?? [], repos.map((r) => r.remote), query);
  const start = async (cwd: string) => {
    if (!agent || agent.refused || starting) return;
    const key = `${agentKey(agent)}:${cwd}`;
    const cmdId = commands.current.get(key) ?? commandId();
    commands.current.set(key, cmdId);
    setStarting(cwd);
    setError(null);
    try {
      const run = await startRemoteRun(device.device, { cmdId, cwd, provider: agent.provider, account: agent.account ?? undefined });
      commands.current.delete(key);
      onStarted(`${device.device}/${run.id}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStarting(null);
    }
  };
  return (
    <>
      {error && (
        <span className="flex flex-row items-center gap-2 text-[11.5px] text-blocked">
          <span className="min-w-0 flex-1">{error}</span>
          {!info && <button type="button" className="rounded-md border border-line px-2 py-0.5 text-ink-muted hover:text-ink" onClick={() => setAsked(asked + 1)}>Try again</button>}
        </span>
      )}
      <div className="flex flex-col gap-1.5">
        <div className={SECTION_LABEL}>RUN</div>
        <div className="flex flex-row flex-wrap gap-1.5">
          {agents.map((a) => (
            <button key={agentKey(a)} type="button" aria-pressed={a === agent} disabled={!!a.refused} title={a.refused ?? undefined}
              className={chipClass(a === agent)} onClick={() => setPicked(agentKey(a))}>
              <AgentIcon a={{ harness: a.provider, icon: null }} />
              {a.label}
              {a.account && <span className="text-[11px] text-ink-faint">{a.account.split("/").at(-1)}</span>}
            </button>
          ))}
          {!info && !error && <span className="px-1 py-1 text-[11px] text-ink-faint">{`asking ${device.label}…`}</span>}
          {info && !agents.length && <span className="px-1 py-1 text-[11px] text-ink-faint">{`No agent is installed on ${device.label}.`}</span>}
        </div>
        {info?.sandboxed && (
          <span className="text-[11.5px] text-ink-muted">{`${device.label} sandboxes these agents: they read the folder but can't change it.`}</span>
        )}
      </div>
      {projects}
      <div className="flex flex-col gap-1.5">
        <div className="flex flex-row items-center gap-2">
          <div className={SECTION_LABEL}>IN</div>
          <input
            id="term-remote-search"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter") return;
              e.preventDefault();
              if (folders[0]) void start(folders[0].path);
            }}
            placeholder={`type to search the folders of ${device.label}…`}
            aria-label={`Search the folders of ${device.label}`}
            className="min-w-0 flex-1 rounded-md border border-line bg-transparent px-2 py-1 text-[12px] text-ink outline-none placeholder:text-ink-faint focus:border-copper/50"
          />
        </div>
        <div className="flex max-h-[320px] flex-col overflow-y-auto">
          {info && !folders.length && (
            <span className="px-2 py-1.5 text-[12px] text-ink-faint">
              {query.trim() ? "No folder matches." : `No folder to start in: allow one in Settings › Agents › Remote on ${device.label}.`}
            </span>
          )}
          {folders.map((f, i) => {
            const main = worktreeOf(f);
            return (
              <button key={f.path} type="button" title={f.path} disabled={!!starting || !agent}
                className={`flex w-full flex-row items-center gap-2 rounded-md border border-transparent px-2 py-1.5 text-left text-[12.5px] hover:bg-active-row focus-visible:bg-active-row ${starting === f.path ? "text-ink" : "text-ink-soft"}`}
                onClick={() => void start(f.path)}>
                {main ? <BranchIcon size={14} className="text-copper" /> : <TerminalIcon size={14} className="text-ink-muted" />}
                <span className="min-w-0 truncate">{folderLabel(f, names)}</span>
                {main && <span className="shrink-0 rounded border border-copper/40 px-1 text-[10.5px] text-copper">{`worktree of ${main}`}</span>}
                <span className="ml-auto max-w-[45%] truncate text-[11px] text-ink-faint">{starting === f.path ? "starting…" : f.path}</span>
                {i === 0 && <span className="shrink-0 rounded border border-line bg-well px-1 font-mono text-[10px] text-ink-muted">↵</span>}
              </button>
            );
          })}
        </div>
      </div>
    </>
  );
}
