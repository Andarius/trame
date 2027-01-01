// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { Globe } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { Check, input, Modal } from "../modals/modal-ui";
import type { CanvasShape } from "../reconciler/canvas";
import { useScale } from "../settings/preferences";
import { ToolIcon } from "../ui/icons";
import { PROVIDER_LABEL } from "./agent-run-state.ts";
import { type Bot, botBlocked, botTools, deleteBotTool, mintBotTool, saveBotTool, toolPresets, usePoll } from "./bot-api.ts";
import { Glyph } from "./bot-faces.tsx";
import {
  type BlockedHost,
  type BotTool,
  MAX_HOSTS,
  MAX_TOOLS,
  parseHosts,
  TOOL_NAME,
  TOOL_STATE,
  TOOL_VARIABLE,
  toolsChip,
  toolState,
  toolTitle,
  waitingFirst,
} from "./bot-tools.ts";
import { Button, Chevron, Dropdown, ErrorNote, Field, TextInput } from "./bot-ui.tsx";
import { curve, dashes } from "./BotWiring.tsx";

const HOST = "rounded border border-line bg-canvas px-1.5 py-px font-mono text-[10.5px] text-ink-soft";
const said = (e: unknown) => (e instanceof Error ? e.message : String(e));
const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

// One copy of the bot's tools for the header chip, the Wiring card and the setup.
// `changed`: the bot itself is read again, since its sandbox may start or stop with a key
export function useBotTools(bot: Bot, changed?: () => void) {
  const list = usePoll(() => botTools(bot.id), 5000, bot.id);
  const presets = usePoll(toolPresets, 30_000, "tool-presets");
  const hostless = !!list.data?.some((t) => !t.hosts.length);
  const blocked = usePoll(() => (hostless ? botBlocked(bot.id) : Promise.resolve([])), 5000, `${bot.id}:${hostless}`);
  // `name` null: a new tool
  const [setup, setSetup] = useState<{ name: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const done = () => (setError(null), list.reload(), blocked.reload(), changed?.());
  return {
    list: list.data,
    error: error ?? list.error,
    presets: presets.data,
    blocked: blocked.data ?? [],
    setup,
    openSetup: (name: string | null) => setSetup({ name }),
    closeSetup: () => setSetup(null),
    reload: done,
    remove: (name: string) => deleteBotTool(bot.id, name).then(done, (e) => setError(said(e))),
    saveHosts: (name: string, hosts: string[]) => saveBotTool(bot.id, name, { hosts }).then(done, (e) => setError(said(e))),
  };
}
export type BotTools = ReturnType<typeof useBotTools>;

function State({ tool, sandboxed }: { tool: BotTool; sandboxed: boolean }) {
  const s = TOOL_STATE[toolState(tool, sandboxed)];
  return (
    <span className={`flex shrink-0 flex-row items-center gap-1.5 text-[11px] ${s.text}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${s.dot}`} />
      {s.label}
    </span>
  );
}

function ToolName({ tool }: { tool: BotTool }) {
  return (
    <>
      <span className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-lg bg-active-row">
        <ToolIcon name={tool.name} size={16} />
      </span>
      <div className="min-w-0 flex-1">
        <span className="block truncate text-[12.5px] font-semibold text-ink">{toolTitle(tool.name)}</span>
        <span className="block truncate font-mono text-[10.5px] text-ink-faint">{tool.program ?? tool.name}</span>
      </div>
    </>
  );
}

function Variables({ tool }: { tool: BotTool }) {
  return (
    <>
      {tool.env.length > 0 && (
        <div className="flex flex-row flex-wrap gap-1">
          {tool.env.map((v) => <span key={v} className={HOST}>{v}</span>)}
        </div>
      )}
      {Object.entries(tool.vars).map(([k, v]) => (
        <span key={k} className="block truncate font-mono text-[10.5px] text-ink-faint">{`${k}=${v}`}</span>
      ))}
    </>
  );
}

function ToolActions({ tool, tools, onSetup }: { tool: BotTool; tools: BotTools; onSetup: (name: string) => void }) {
  const [removing, setRemoving] = useState(false);
  if (removing) {
    return (
      <div className="flex flex-row items-center gap-1.5">
        <Button size="sm" variant="danger" onClick={() => void tools.remove(tool.name)}>Confirm removal</Button>
        <Button size="sm" variant="ghost" onClick={() => setRemoving(false)}>Cancel</Button>
      </div>
    );
  }
  return (
    <div className="flex flex-row items-center gap-1.5">
      <Button size="sm" variant={tool.token ? "outline" : "primary"} onClick={() => onSetup(tool.name)}>
        {tool.token ? "Edit" : "Set token"}
      </Button>
      <Button size="sm" variant="ghost" onClick={() => setRemoving(true)}>Remove</Button>
    </div>
  );
}

// The hosts the sandbox refused, to tick the ones a tool without hosts may send its token to.
function HostPicker({ bot, tool, tools }: { bot: Bot; tool: BotTool; tools: BotTools }) {
  const [ticked, setTicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const blocked: BlockedHost[] = tools.blocked;
  const chosen = ticked.filter((h) => blocked.some((b) => b.host === h));
  if (!blocked.length) {
    return <span className="text-[11px] text-ink-soft">{`Ask ${bot.name} to use ${tool.name} once. The hosts it tries to reach will show here.`}</span>;
  }
  const give = () => {
    setBusy(true);
    void tools.saveHosts(tool.name, chosen).finally(() => setBusy(false));
  };
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-[10px] font-medium tracking-[0.8px] text-ink-muted">{`BLOCKED IN ${bot.name.toUpperCase()}'S RUNS`}</span>
      {blocked.map((b) => (
        <div key={b.host} id={`bot-tool-blocked-${b.host}`} className="flex flex-row items-center gap-2">
          <Check
            on={chosen.includes(b.host)}
            disabled={!chosen.includes(b.host) && chosen.length >= MAX_HOSTS}
            onClick={() => setTicked(chosen.includes(b.host) ? chosen.filter((h) => h !== b.host) : [...chosen, b.host])}
          />
          <span className={`min-w-0 truncate ${HOST}`}>{b.host}</span>
          <span className="ml-auto shrink-0 text-[10.5px] text-ink-faint">{count(b.count, "request")}</span>
        </div>
      ))}
      <span className="text-[11px] text-ink-soft">Tick only the hosts that must get the token. The others stay blocked.</span>
      <div className="flex flex-row">
        <Button size="sm" variant="primary" disabled={!chosen.length || busy} onClick={give}>
          {chosen.length ? `Give ${tool.name}'s token to ${count(chosen.length, "host")}` : "Tick its hosts"}
        </Button>
      </div>
    </div>
  );
}

// The header chip: its tools at a glance, and their inventory in a menu.
export function ToolsChip({ bot, tools, open, onToggle, onClose, className }: {
  bot: Bot;
  tools: BotTools;
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  className: string;
}) {
  const list = tools.list;
  if (!list || (!bot.sandbox && !list.length)) return null;
  const chip = toolsChip(list, bot.sandbox);
  const tone = bot.sandbox && list.length ? "border-copper/55 bg-copper/10 text-copper" : "border-chipline text-ink-soft";
  const setup = (name: string | null) => (onClose(), tools.openSetup(name));
  return (
    <Dropdown
      id="bot-tools"
      open={open}
      onToggle={onToggle}
      onClose={onClose}
      width={360}
      maxHeight={560}
      className={`${className} ${tone} hover:border-copper hover:text-copper`}
      menu={
        <>
          <div className="flex flex-row items-center gap-2 border-b border-line px-2 py-1.5">
            <span className="text-[12.5px] font-semibold text-ink">Sandbox tools</span>
            <span className="min-w-0 flex-1 text-[11px] text-ink-faint">{`${list.length} / ${MAX_TOOLS}`}</span>
            <Button id="bot-tools-add" size="sm" variant="primary" disabled={list.length >= MAX_TOOLS} onClick={() => setup(null)}>+ Add tool</Button>
          </div>
          {waitingFirst(list, bot.sandbox).map((t) => (
            <div key={t.name} className="flex flex-col gap-1.5 border-b border-line px-2 py-2">
              <div className={`flex flex-row items-center gap-2 ${bot.sandbox ? "" : "opacity-60"}`}>
                <ToolName tool={t} />
                <State tool={t} sandboxed={bot.sandbox} />
              </div>
              <div className="flex flex-col gap-1.5 pl-[38px]">
                {t.hosts.length > 0 && (
                  <div className="flex flex-row flex-wrap gap-1">
                    {t.hosts.map((h) => <span key={h} className={HOST}>{h}</span>)}
                  </div>
                )}
                <Variables tool={t} />
                {bot.sandbox && t.problem && <span className="text-[11px] text-wait">{t.problem}</span>}
                {!t.hosts.length && <HostPicker bot={bot} tool={t} tools={tools} />}
                <ToolActions tool={t} tools={tools} onSetup={setup} />
              </div>
            </div>
          ))}
          {tools.error && <ErrorNote>{tools.error}</ErrorNote>}
          <span className="px-2 py-1.5 text-[11px] text-ink-faint">
            {bot.sandbox
              ? "Only the listed hosts receive each token. New tools apply to the next run."
              : `Not in use. ${bot.name} runs your own programs with your own logins.`}
          </span>
        </>
      }
    >
      {list.slice(0, 3).map((t) => <ToolIcon key={t.name} name={t.name} size={12} />)}
      {list.length || !bot.sandbox ? chip.label : `+ ${chip.label}`}
      {chip.waiting && <span className="h-1.5 w-1.5 rounded-full bg-wait" />}
      <Chevron />
    </Dropdown>
  );
}

const HOST_H = 32, HOST_GAP = 8;

// One tool's lane: its card, the lock Trame holds the token behind, and a wire to each host.
function Lane({ bot, tool, tools, mid }: { bot: Bot; tool: BotTool; tools: BotTools; mid: number }) {
  const state = toolState(tool, bot.sandbox);
  const rows = Math.max(tool.hosts.length, 1);
  const problem = bot.sandbox ? tool.problem : null;
  const cardH = 116 + Object.keys(tool.vars).length * 18 + (problem ? 18 : 0);
  const hostsH = rows * HOST_H + (rows - 1) * HOST_GAP;
  const h = Math.max(cardH, hostsH);
  const lines = useMemo(() => {
    const shapes: CanvasShape[] = [];
    const on = state === "set";
    const color = on ? "copper" : state === "unused" ? "chipline" : "wait";
    const ends = Array.from({ length: rows }, (_, i) => (h - hostsH) / 2 + i * (HOST_H + HOST_GAP) + HOST_H / 2);
    for (const points of [curve(0, h / 2, mid / 2 - 18, h / 2), ...ends.map((y) => curve(mid / 2 + 18, h / 2, mid, y))]) {
      for (const part of on ? [points] : dashes(points)) shapes.push({ kind: "path", points: part, stroke: 1.6, color });
    }
    return shapes;
  }, [state, rows, h, hostsH, mid]);
  const s = TOOL_STATE[state];
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-row items-center">
        <div
          className={`flex min-w-0 flex-1 flex-col justify-center gap-1.5 overflow-hidden rounded-xl border bg-panel px-3 py-2.5 ${
            problem || state === "token" || state === "hosts" ? "border-wait/45" : "border-line"
          } ${bot.sandbox ? "" : "opacity-60"}`}
          style={{ height: cardH }}
        >
          <div className="flex flex-row items-center gap-2">
            <ToolName tool={tool} />
          </div>
          <Variables tool={tool} />
          {problem && <span className="truncate text-[11px] text-wait" title={problem}>{problem}</span>}
          <ToolActions tool={tool} tools={tools} onSetup={tools.openSetup} />
        </div>
        <div className="relative shrink-0" style={{ width: mid, height: h }}>
          <canvas className="pointer-events-none absolute inset-0" style={{ width: mid, height: h }} draw={lines} aria-hidden="true" />
          <div className="absolute flex flex-col items-center gap-0.5" style={{ left: mid / 2 - 50, top: h / 2 - 14, width: 100 }}>
            <span className={`flex h-7 w-7 items-center justify-center rounded-full border border-chipline bg-panel ${s.text}`}>
              <Glyph name="lock" className="h-3.5 w-3.5" />
            </span>
            <span className={`text-[10.5px] ${s.text}`}>{s.label}</span>
          </div>
        </div>
        <div className={`flex min-w-0 flex-1 flex-col ${bot.sandbox ? "" : "opacity-60"}`} style={{ gap: HOST_GAP }}>
          {tool.hosts.map((host) => (
            <div key={host} className="flex flex-row items-center gap-2 rounded-lg border border-line bg-panel px-3 text-ink-faint" style={{ height: HOST_H }}>
              <Globe size={13} />
              <span className="min-w-0 truncate font-mono text-[11px] text-ink-soft">{host}</span>
            </div>
          ))}
          {!tool.hosts.length && (
            <div className="flex flex-row items-center rounded-lg border border-dashed border-wait px-3 text-[11px] text-wait" style={{ height: HOST_H }}>
              no host yet
            </div>
          )}
        </div>
      </div>
      {!tool.hosts.length && (
        <div className="rounded-xl border border-wait/45 bg-panel px-3 py-2.5">
          <HostPicker bot={bot} tool={tool} tools={tools} />
        </div>
      )}
    </div>
  );
}

// The Wiring tab's card: what the sandbox reaches with each tool's token.
export function ToolsReach({ bot, tools, reach, width }: { bot: Bot; tools: BotTools; reach: string; width: number }) {
  const list = tools.list;
  if (!list) return tools.error ? <div className="px-7 pb-[18px]"><ErrorNote>{tools.error}</ErrorNote></div> : null;
  const mid = width < 720 ? 100 : 160;
  const column = "min-w-0 flex-1 text-[10px] font-medium tracking-[0.8px] text-ink-muted";
  return (
    <div className="flex shrink-0 flex-col px-7 pb-[18px]">
      <div id="bot-tools-reach" className="flex flex-col rounded-xl border border-line">
        <div className="flex flex-row items-center gap-2 border-b border-line px-3.5 py-[11px]">
          <span className="text-[12.5px] font-semibold text-ink">{`Tools ${bot.name} can reach`}</span>
          <span className="min-w-0 flex-1 text-[11px] text-ink-faint">
            {bot.sandbox ? `${list.length} / ${MAX_TOOLS}` : `${list.length} / ${MAX_TOOLS} · Not in use`}
          </span>
          <Button size="sm" variant="primary" disabled={list.length >= MAX_TOOLS} onClick={() => tools.openSetup(null)}>+ Add tool</Button>
        </div>
        {!list.length
          ? (
            <div className="flex flex-col items-start gap-2 px-3.5 py-4">
              <span className="text-[12px] text-ink-soft">
                {bot.sandbox
                  ? `Only ${reach} is reachable. Connect a tool to give ${bot.name} access to another service.`
                  : `Not in use. ${bot.name} runs your own programs with your own logins.`}
              </span>
              <Button size="sm" onClick={() => tools.openSetup(null)}>+ Connect a tool</Button>
            </div>
          )
          : (
            <div className="flex flex-col gap-4 p-3.5">
              <div className="flex flex-row">
                <span className={column}>INSIDE THE SANDBOX</span>
                <div className="flex shrink-0 flex-row justify-center" style={{ width: mid }}>
                  <span className="text-[10px] font-medium tracking-[0.8px] text-ink-muted">TRAME</span>
                </div>
                <span className={column}>EXACT DESTINATIONS</span>
              </div>
              {list.map((t) => <Lane key={t.name} bot={bot} tool={t} tools={tools} mid={mid} />)}
              {tools.error && <ErrorNote>{tools.error}</ErrorNote>}
            </div>
          )}
        <div className="flex flex-row items-center gap-2 border-t border-line px-3.5 py-2.5 text-[11px] text-ink-muted">
          <Glyph name="lock" />
          <span className="min-w-0 flex-1">Programs read placeholders. Trame inserts each token as the request leaves, only for the connected hosts.</span>
        </div>
      </div>
    </div>
  );
}

const CUSTOM = "custom";

// A field that can't be changed: the renderer's inputs have no read-only state.
function Fixed({ children }: { children: string }) {
  return <div className="truncate rounded-md border border-line bg-well px-2.5 py-1.5 font-mono text-xs text-ink-soft">{children}</div>;
}

function Step({ n, title, stacked, children }: { n: number; title: string; stacked: boolean; children: ReactNode }) {
  return (
    <div className={`flex min-w-0 flex-col gap-2.5 ${stacked ? "" : "flex-1"}`}>
      <div className="flex flex-row items-center gap-2">
        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-copper text-[10.5px] text-copper">{n}</span>
        <span className="text-[12.5px] font-semibold text-ink">{title}</span>
      </div>
      {children}
    </div>
  );
}

// Choose a program, define its access, give it a token; an existing tool takes new hosts or a new token.
export function ToolSetup({ bot, tools }: { bot: Bot; tools: BotTools }) {
  const scale = useScale();
  const requested = tools.list?.find((t) => t.name === tools.setup?.name) ?? null;
  const editing = requested?.unconfigured ? null : requested;
  const pending = requested?.unconfigured ? requested.name : null;
  const knownPreset = tools.presets?.find((p) => p.name === pending);
  const [choice, setChoice] = useState<string | null>(() => pending ? knownPreset?.name ?? CUSTOM : null);
  const [name, setName] = useState(pending ?? "");
  const [program, setProgram] = useState("");
  const [variable, setVariable] = useState("");
  const [fields, setFields] = useState<string[]>(() => {
    const hosts = editing?.hosts ?? knownPreset?.hosts;
    return hosts?.length ? [...hosts] : [""];
  });
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stacked, setStacked] = useState(false);

  const preset = tools.presets?.find((p) => p.name === choice) ?? null;
  const custom = !editing && choice === CUSTOM;
  const toolName = editing?.name ?? preset?.name ?? name;
  // an agent's API key: it has no program
  const keyOf = custom ? null : tools.presets?.find((p) => p.name === toolName)?.agent ?? null;
  const variables = editing?.env ?? preset?.env ?? (variable ? [variable] : []);
  // a variable made from the first host (gcx) would no longer match it
  const locked = !!editing && Object.values(editing.vars).includes(`https://${editing.hosts[0]}`);
  const parsed = locked ? { hosts: editing.hosts, error: null } : parseHosts(fields, !editing && !custom);
  const moved = !!editing && parsed.hosts.join(" ") !== editing.hosts.join(" ");
  const taken = tools.list?.some((t) => t.name === name && !t.unconfigured) ?? false;
  const problem = !editing && !choice
    ? "Choose a program or a key."
    : custom && !TOOL_NAME.test(name)
    ? "A name is a-z, 0-9 and inner dashes, up to 32 characters."
    : custom && (taken || tools.presets?.some((p) => p.name === name))
    ? `${name} is ${taken ? "already added" : "a preset: choose it above"}.`
    : custom && !program.trim()
    ? "Enter its program."
    : custom && !TOOL_VARIABLE.test(variable)
    ? "A variable is letters, digits and _."
    : parsed.error;
  const ready = !problem && !busy && (!!token || (moved && !!editing?.token));
  const word = keyOf ? "key" : "token";
  const action = !editing ? (keyOf ? "Add key" : `Add ${toolName || "tool"}`) : !token && moved ? "Save hosts" : editing.token ? `Replace ${word}` : `Set ${word}`;

  const choose = (next: string) => {
    setChoice(next);
    const hosts = tools.presets?.find((p) => p.name === next)?.hosts;
    setFields(hosts?.length ? [...hosts] : [""]);
    setError(null);
  };
  const save = () => {
    if (!ready) return;
    setBusy(true);
    setError(null);
    const body = editing
      ? { ...(moved ? { hosts: parsed.hosts } : {}), ...(token ? { secret: token } : {}) }
      : custom
      ? { hosts: parsed.hosts, env: [variable], program: program.trim(), secret: token }
      : { hosts: parsed.hosts, secret: token };
    saveBotTool(bot.id, toolName, body).then(
      () => (setToken(""), tools.reload(), tools.closeSetup()),
      (e) => (setBusy(false), setError(said(e))),
    );
  };
  const mints = !custom && !editing?.token && !!tools.presets?.find((p) => p.name === toolName)?.mint;
  // without a host, the backend takes the Grafana gcx is logged in to
  const badHosts = parsed.hosts.length ? parsed.error : null;
  const [minting, setMinting] = useState(false);
  const mint = () => {
    setBusy(true);
    setMinting(true);
    setError(null);
    mintBotTool(bot.id, toolName, { hosts: parsed.hosts }).then(
      () => (tools.reload(), tools.closeSetup()),
      (e) => (setBusy(false), setMinting(false), setError(said(e))),
    );
  };
  const programChoice = (id: string, label: string, note: string, off: boolean) => {
    const on = (editing?.name ?? choice) === id;
    return (
      <button
        key={id}
        id={`bot-tool-choice-${id}`}
        type="button"
        aria-pressed={on}
        disabled={off || !!editing}
        className={`flex flex-row items-center gap-2 rounded-lg border px-2.5 py-2 text-left disabled:opacity-40 ${on ? "border-copper bg-copper/10" : "border-line hover:bg-hover"}`}
        onClick={() => choose(id)}
      >
        <ToolIcon name={id} size={16} />
        <div className="min-w-0 flex-1">
          <span className="block truncate text-[12px] font-medium text-ink">{label}</span>
          <span className="block text-[10.5px] text-ink-faint">{note}</span>
        </div>
      </button>
    );
  };
  const listed = editing && !tools.presets?.some((p) => p.name === editing.name);

  return (
    <Modal
      id="bot-tool-setup"
      width={stacked ? 460 : 920}
      tall
      onViewport={(box) => setStacked(box.width < 960 * scale)}
      onClose={tools.closeSetup}
      onSubmit={save}
      busy={busy}
      header={
        <>
          <span className="min-w-0 flex-1 text-[13px] font-semibold text-ink">
            {editing ? `${toolTitle(editing.name)} · ${action}` : `Add a tool to ${bot.name}`}
          </span>
          <Button size="sm" variant="ghost" disabled={busy} onClick={tools.closeSetup}>Cancel</Button>
        </>
      }
    >
      <div className={`flex gap-5 ${stacked ? "flex-col" : "flex-row items-start"}`}>
        <Step n={1} title="Choose a program or a key" stacked={stacked}>
          {(tools.presets ?? []).map((p) => {
            const added = !editing && !!tools.list?.some((t) => t.name === p.name);
            const note = added
              ? "already added"
              : !editing && !p.installed
              ? `${p.name} is not installed on this machine`
              : p.agent
              ? `Runs ${PROVIDER_LABEL[p.agent]} in the sandbox`
              : p.name;
            return programChoice(p.name, toolTitle(p.name), note, added || !p.installed);
          })}
          {listed ? programChoice(editing.name, editing.name, "Your program", false) : programChoice(CUSTOM, "Custom program", "Your program", false)}
        </Step>
        <Step n={2} title="Define access" stacked={stacked}>
          {!editing && !choice ? <span className="text-[11.5px] text-ink-faint">Choose a program or a key first.</span> : (
            <>
              <Field label="NAME">
                {custom
                  ? <TextInput id="bot-tool-name" mono value={name} placeholder="linear" onChange={(e) => setName(e.target.value.toLowerCase())} />
                  : <Fixed>{toolName}</Fixed>}
              </Field>
              <Field label={keyOf ? "AGENT" : "PROGRAM"}>
                {keyOf
                  ? <Fixed>{PROVIDER_LABEL[keyOf]}</Fixed>
                  : custom
                  ? <TextInput id="bot-tool-program" mono value={program} placeholder="/usr/local/bin/linear" onChange={(e) => setProgram(e.target.value)} />
                  : <Fixed>{editing ? editing.program ?? editing.name : preset?.program ?? toolName}</Fixed>}
              </Field>
              <Field label="PLACEHOLDER VARIABLE">
                {custom
                  ? <TextInput id="bot-tool-variable" mono value={variable} placeholder="LINEAR_API_KEY" onChange={(e) => setVariable(e.target.value)} />
                  : <Fixed>{variables.join(", ") || (keyOf ? "none: it is in the agent's login" : "none")}</Fixed>}
              </Field>
              <Field label="EXACT HOSTS" hint={`${parsed.hosts.length} / ${MAX_HOSTS}`} group>
                {locked
                  ? editing.hosts.map((h) => <Fixed key={h}>{h}</Fixed>)
                  : (
                    <div className="flex flex-col gap-1.5">
                      {fields.map((value, i) => (
                        <div key={i} className="flex flex-row items-center gap-1.5">
                          <div className="flex min-w-0 flex-1 flex-row rounded-md border border-chipline px-2.5 py-1.5">
                            <input
                              id={`bot-tool-host-${i}`}
                              className={`${input} font-mono text-xs`}
                              aria-label="exact host"
                              value={value}
                              placeholder={choice === "gcx" ? "acme.grafana.net" : "api.example.com"}
                              onChange={(e) => setFields(fields.map((f, j) => (j === i ? e.target.value : f)))}
                            />
                          </div>
                          {fields.length > 1 && (
                            <Button size="sm" variant="ghost" title="remove host" onClick={() => setFields(fields.filter((_, j) => j !== i))}>×</Button>
                          )}
                        </div>
                      ))}
                      <div className="flex flex-row">
                        <Button size="sm" variant="ghost" disabled={fields.length >= MAX_HOSTS} onClick={() => setFields([...fields, ""])}>+ Add host</Button>
                      </div>
                    </div>
                  )}
              </Field>
              {editing
                ? Object.entries(editing.vars).map(([k, v]) => <Fixed key={k}>{`${k}=${v}`}</Fixed>)
                : preset?.server && <Fixed>{`${preset.server}=https://${parsed.hosts[0] ?? "<host>"}`}</Fixed>}
              {custom && (
                <div className="flex flex-col gap-1 rounded-lg border border-copper/30 bg-copper/10 px-2.5 py-2">
                  <span className="text-[12px] font-semibold text-ink">Not sure which hosts it calls?</span>
                  <span className="text-[11px] text-ink-soft">
                    {`Add ${name || "it"} without a host. Its token goes nowhere yet. Ask ${bot.name} to use it once, then pick the hosts from what the sandbox blocked.`}
                  </span>
                </div>
              )}
            </>
          )}
        </Step>
        <Step n={3} title={`Give it a ${word}`} stacked={stacked}>
          <div className="flex flex-col gap-1.5 rounded-lg border border-line bg-well px-3 py-2.5">
            <div className="flex flex-row items-center gap-2">
              <ToolIcon name={toolName} size={16} />
              <span className="min-w-0 truncate text-[12.5px] font-semibold text-ink">{toolName || "new tool"}</span>
            </div>
            <span className="text-[10px] font-medium tracking-[0.8px] text-ink-muted">{`${word.toUpperCase()} GOES ONLY TO`}</span>
            {parsed.hosts.length
              ? parsed.hosts.map((h, i) => <span key={i} className={`truncate ${HOST}`}>{h}</span>)
              : <span className="text-[11px] text-wait">No host yet</span>}
            <span className="text-[10px] font-medium tracking-[0.8px] text-ink-muted">BOT READS A PLACEHOLDER IN</span>
            <span className="truncate font-mono text-[11px] text-ink-soft">{variables.join(", ") || (keyOf ? "its agent's login" : "not named yet")}</span>
          </div>
          <span className="text-[11.5px] text-ink-soft">
            {keyOf
              ? `${bot.name} runs on this key, but never reads it. Make a key for this bot only, with a spending limit.`
              : `${bot.name} can use the service, but never reads the token. Make the token read-only, for this bot only.`}
          </span>
          {mints && (
            <div className="flex flex-col gap-1.5">
              <div className="flex flex-row">
                <Button id="bot-tool-mint" size="sm" disabled={busy || !!badHosts} onClick={mint}>
                  {minting ? "Creating the token…" : "Create a read-only token"}
                </Button>
              </div>
              <span className="text-[11px] text-ink-faint">{`Creates a Viewer service account named ${bot.name} in your Grafana stack, with gcx.`}</span>
            </div>
          )}
          <Field label={word.toUpperCase()}>
            <TextInput
              id="bot-tool-token"
              mono
              type="password"
              autoComplete="off"
              autoFocus={!!editing}
              placeholder={editing?.token ? `Leave empty to keep its ${word}` : `Paste ${word}`}
              aria-label="token"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && !e.ctrlKey && !e.metaKey && save()}
            />
          </Field>
          <span className="text-[11px] text-ink-faint">Trame adds it when the request leaves. You cannot read it back.</span>
          {problem && (!!token || fields.some((f) => f.trim())) && <span className="text-[11px] text-wait">{problem}</span>}
          {error && <ErrorNote>{error}</ErrorNote>}
          <div className="flex flex-row justify-end">
            <Button id="bot-tool-save" variant="primary" disabled={!ready} onClick={save}>{action}</Button>
          </div>
        </Step>
      </div>
    </Modal>
  );
}
