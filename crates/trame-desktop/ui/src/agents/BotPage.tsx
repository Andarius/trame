// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/agents/BotPage.tsx (licenses/trame-MIT.txt).
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { clientColor } from "../components/client-color";
import { Select } from "../plugins/web-api-overlays";
import { projectFor } from "../term/project-for";
import { appConfirm } from "../term/controls";
import type { HostRef } from "../reconciler";
import { pickTermFolder } from "../term/term-api";
import { AgentIcon } from "../term/controls";
import { MODES, modeOf, PROVIDER_LABEL, useAgentRuns } from "./agent-run";
import { BotAgentDefaults, MODE_OPTIONS } from "./BotAgentDefaults.tsx";
import { formDefaults, type KnownModels, sameDefaults, storedDefaults } from "./bot-agent-defaults.ts";
import {
  type Agent,
  agentModels,
  type Bot,
  knownAgentModels,
  BOT_IMAGE_TYPES,
  BOT_NAME,
  botName,
  type BotInput,
  type BotRun,
  botRuns,
  botSharing,
  type BotSharingAction,
  botStats,
  type BotStats,
  createBot,
  deleteBot,
  deleteBotImage,
  downloadConfig,
  type Face,
  fitBotImage,
  hookCommand,
  putBotImage,
  useTriggerActions,
  runBot,
  type RunSource,
  updateBot,
  updateBotSharing,
  useBots,
  usePoll,
} from "./bot-api.ts";
import { AGENTS, type SharedBotSchedule } from "./bot-types.ts";
import { BotAvatar, type BotState, botState, bumpBotImage, FACE_STYLES, Glyph, hueWash, Switch, TRIGGER_TONE } from "./bot-faces.tsx";
import {
  botFolder,
  fmtSeconds,
  folderName,
  nameHue,
  pct,
  runExtras,
  type RunLabel,
  runLabel,
  runSeconds,
  startOptions,
} from "./bot-stats.ts";
import { Button, Chevron, Dropdown, EmptyState, ErrorNote, Field, HueSlider, MenuRow, SegToggle, TextArea, TextInput, timeAgo } from "./bot-ui.tsx";
import { useBotsBoard } from "./Bots.tsx";
import { BotIncoming } from "./BotIncoming.tsx";
import { BotInstructions, approxTokens } from "./BotInstructions.tsx";
import { BotMachines, ShareBotReview } from "./BotMachines.tsx";
import { BotSlackSetup } from "./BotSlack.tsx";
import { type BotTools, ToolSetup, ToolsChip, ToolsReach, useBotTools } from "./BotTools.tsx";
import { BotWiring } from "./BotWiring.tsx";

type Tab = "overview" | "machines" | "incoming" | "instructions" | "wiring" | "settings";
const TABS: { value: Tab; label: string }[] = [
  { value: "overview", label: "Overview" },
  { value: "machines", label: "Machines" },
  { value: "incoming", label: "Incoming" },
  { value: "instructions", label: "Instructions" },
  { value: "wiring", label: "Wiring" },
  { value: "settings", label: "Settings" },
];
export const SOURCE: Record<RunSource, { glyph: "slack" | "hook" | "relay" | "hand" | "clock"; label: string }> = {
  slack: { glyph: "slack", label: "Slack" },
  hook: { glyph: "hook", label: "Hook" },
  app: { glyph: "hand", label: "Trame" },
  relay: { glyph: "relay", label: "Relay" },
  schedule: { glyph: "clock", label: "Schedule" },
};
// what Recent runs is narrowed to, from a Wiring node
export type RunFilter = { source: RunSource } | { outcome: "success" | "error" } | null;
const filterLabel = (f: NonNullable<RunFilter>) =>
  "source" in f ? `${SOURCE[f.source].label} runs` : f.outcome === "success" ? "Finished runs" : "Failed runs";
const keep = (f: RunFilter) => (r: BotRun) =>
  !f || ("source" in f ? r.source === f.source : r.outcome === f.outcome);
const CHIP_SHAPE = "flex flex-row max-w-full items-center gap-1.5 rounded-full border px-2 py-[2px] text-[11px]";
const CHIP = `${CHIP_SHAPE} border-chipline text-ink-soft`;
export const CARD = "rounded-xl border border-line bg-panel";
const CARD_HEAD = "flex flex-row items-center justify-between gap-2 border-b border-line px-3.5 py-[11px]";
const fail = (set: (e: string) => void) => (e: unknown) => set(e instanceof Error ? e.message : String(e));

// A bot in the main pane: its identity, activity and triggers (Overview), how it is wired, its settings.
// `botId` null is a new bot's draft: the quick create form.
export function BotPage(
  { botId, onOpenRun, onCreated, onDeleted }: {
    botId: string | null;
    onOpenRun: (run: string) => void;
    onCreated: (bot: string) => void;
    onDeleted: () => void;
  },
) {
  const { bots, loaded, reload } = useBots(true);
  const bot = botId ? bots.find((b) => b.id === botId) ?? null : null;
  if (!botId) {
    return <QuickCreate onCreated={(b) => (reload(), onCreated(b.id))} />;
  }
  if (!loaded) return null;
  if (!bot) return <EmptyState page>This bot no longer exists.</EmptyState>;
  return <BotView key={bot.id} bot={bot} reload={reload} onOpenRun={onOpenRun} onDeleted={onDeleted} />;
}

const ALL_FACES = FACE_STYLES.flatMap((s) => s.faces);
type Draft = "look" | "agent" | "mode" | "folder" | "trust" | "tools";
// what a sandboxed run reaches, as agent/sandbox.rs sets it
const SANDBOX_NET: Partial<Record<Agent, string>> = { claude: "Anthropic only", codex: "OpenAI only", vibe: "Mistral only", pi: "Z.AI only" };
const SANDBOX_CAPS = "4 GB · 512 processes · 2 CPUs";
// modes that act without asking: outside the sandbox they act as you
const UNATTENDED: ReadonlySet<string> = new Set(["auto", "acceptEdits"]);
// Tailwind's @xl and @3xl container breakpoints, which the renderer has no queries for
const BREAK_XL = 576, BREAK_3XL = 768;
const GROW = { flexGrow: 1.25, flexShrink: 1, flexBasis: 0 };
const BOUND = "rounded border border-line bg-canvas px-1.5 py-px text-[10.5px] text-ink-soft";
const MENU_TITLE = "px-2 pb-1 pt-0.5 text-[10px] font-medium tracking-[0.8px] text-ink-muted";

const agentChip = (p: Agent) => <AgentIcon a={{ harness: p, icon: null }} size={12} />;

// A new bot: a name and what it does; its look and its three defaults open in place.
function QuickCreate({ onCreated }: { onCreated: (b: Bot) => void }) {
  const [name, setName] = useState("");
  const [role, setRole] = useState("");
  const [provider, setProvider] = useState<Agent>("claude");
  const [mode, setMode] = useState<string>("auto");
  const [cwd, setCwd] = useState<string | null>(null);
  const [face, setFace] = useState<Face>("s1");
  const [hue, setHue] = useState<number | null>(null); // null: follows the name
  const [open, setOpen] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shownHue = hue ?? nameHue(name || "bot");
  const valid = BOT_NAME.test(name);
  const preview = { id: "", hue: shownHue, face, hasImage: false, provider };
  const toggle = (d: Draft) => setOpen(open === d ? null : d);
  const chip = `${CHIP} hover:border-copper hover:text-copper`;
  const shuffle = () => {
    setFace(ALL_FACES[Math.floor(Math.random() * ALL_FACES.length)]);
    setHue(Math.floor(Math.random() * 360));
  };
  const choose = async () => {
    setOpen(null);
    const picked = await pickTermFolder(cwd).catch((e: Error) => ({ error: e.message }));
    if (typeof picked === "string") {
      const folder = picked.replace(/\/+$/, "") || "/";
      setCwd(folder);
      if (!name) setName(botName(folder));
    } else if (picked && "error" in picked) setError(picked.error);
  };
  const create = () => {
    if (!valid || busy) return;
    setBusy(true);
    createBot({ name, cwd, provider, mode: provider === "claude" ? mode : null, role: role.trim(), face, hue: shownHue })
      .then(onCreated, (e) => (setBusy(false), fail(setError)(e)));
  };
  return (
    <div id="bot-create" className="flex min-h-full w-full shrink-0 flex-col items-center justify-center bg-canvas px-7 py-10" style={hueWash(shownHue, 0.1)}>
      <div className="flex w-full max-w-[460px] flex-col gap-[18px]">
        <div className="flex flex-col items-center gap-2.5">
          <Dropdown
            id="bot-create-look"
            maxHeight={420}
            title="change the look"
            className="relative block rounded-[23px]"
            open={open === "look"}
            onToggle={() => toggle("look")}
            onClose={() => setOpen(null)}
            width={260}
            menu={
              <div className="flex flex-col gap-3 p-1">
                <div className="flex flex-row items-center justify-between">
                  <span className="text-[13px] font-semibold text-ink">Look</span>
                  <Button size="sm" onClick={shuffle}>Shuffle</Button>
                </div>
                <FacePicker bot={preview} picked={face} onPick={setFace} />
                <HueSlider value={shownHue} onChange={setHue} />
                <span className="text-[10.5px] text-ink-faint">A picture can replace it once the bot exists.</span>
              </div>
            }
          >
            <BotAvatar bot={preview} size="xl" />
            <span className="absolute -bottom-1 -right-1 flex h-[22px] w-[22px] items-center justify-center rounded-full border border-chipline bg-panel text-ink-soft">
              <Glyph name="acceptEdits" />
            </span>
          </Dropdown>
          <div className="flex flex-col items-center">
            <span className="text-[22px] font-semibold tracking-[-0.01em] text-ink">New bot</span>
            <span className="mt-0.5 text-[13px] text-ink-soft">Two fields. The rest has sensible defaults.</span>
          </div>
        </div>
        <div className={`${CARD} flex flex-col gap-3.5 p-[18px]`}>
          <Field label="NAME" hint={name && !valid ? "lowercase letters, digits and dashes" : undefined}>
            <TextInput
              id="bot-create-name"
              mono
              autoFocus
              value={name}
              placeholder="my-project"
              onChange={(e) => setName(e.target.value.toLowerCase())}
              onKeyDown={(e) => e.key === "Enter" && create()}
            />
          </Field>
          <Field label="WHAT IT DOES" hint={`${role.length}/120`}>
            <TextInput
              id="bot-create-role"
              value={role}
              maxLength={120}
              placeholder="Triages failing checks and opens a fix PR"
              onChange={(e) => setRole(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && create()}
            />
          </Field>
          <Field label="DEFAULTS" hint="click one to change it" group className="border-t border-line pt-3">
            <div className="flex flex-row flex-wrap gap-1.5">
              <Dropdown
                open={open === "agent"}
                onToggle={() => toggle("agent")}
                onClose={() => setOpen(null)}
                className={chip}
                menu={AGENTS.map((p) => (
                  <MenuRow key={p} active={p === provider} onClick={() => (setProvider(p), setOpen(null))}>
                    {agentChip(p)}
                    {PROVIDER_LABEL[p]}
                  </MenuRow>
                ))}
              >
                {agentChip(provider)}
                {PROVIDER_LABEL[provider]}
                <Chevron />
              </Dropdown>
              {provider === "claude" && (
                <Dropdown
                  open={open === "mode"}
                  onToggle={() => toggle("mode")}
                  onClose={() => setOpen(null)}
                  className={chip}
                  width={300}
                  menu={MODES.map((m) => (
                    <MenuRow key={m.mode} active={m.mode === mode} onClick={() => (setMode(m.mode), setOpen(null))}>
                      <Glyph name={m.mode} />
                      {m.label}
                      <span className="ml-auto pl-3 text-[10.5px] text-ink-faint">{m.hint}</span>
                    </MenuRow>
                  ))}
                >
                  <Glyph name={modeOf(mode)!.mode} />
                  {modeOf(mode)!.label}
                  <Chevron />
                </Dropdown>
              )}
              <Dropdown
                open={open === "folder"}
                onToggle={() => toggle("folder")}
                onClose={() => setOpen(null)}
                className={`${chip} ${cwd ? "font-mono" : ""}`}
                title={cwd ?? undefined}
                menu={
                  <>
                    <MenuRow active={!cwd} onClick={() => (setCwd(null), setOpen(null))}>
                      <Glyph name="folder" />
                      Its own workspace
                    </MenuRow>
                    <MenuRow active={!!cwd} onClick={() => void choose()}>
                      <Glyph name="folder" />
                      Choose a folder…
                    </MenuRow>
                  </>
                }
              >
                <Glyph name="folder" />
                <span className="truncate">{cwd ? folderName(cwd) : "its own workspace"}</span>
                <Chevron />
              </Dropdown>
            </div>
          </Field>
          {error && <ErrorNote>{error}</ErrorNote>}
          <Button id="bot-create-submit" variant="primary" className="justify-center py-1.5" disabled={!valid || busy} onClick={create}>
            {name ? `Create ${name}` : "Create bot"}
          </Button>
        </div>
        <div className="flex flex-col items-center gap-2">
          <span className="text-[10px] font-medium tracking-[0.8px] text-ink-muted">THEN START IT FROM</span>
          <div className="flex flex-row gap-2">
            {([["slack", "Slack"], ["hook", "A hook"], ["hand", "By hand"]] as const).map(([g, label]) => (
              <span key={g} className={CHIP}>
                <Glyph name={g} />
                {label}
              </span>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

// Every generated avatar on the bot's color, one row per style.
function FacePicker(
  { bot, picked, onPick }: { bot: Parameters<typeof BotAvatar>[0]["bot"]; picked: Face | null; onPick: (face: Face) => void },
) {
  return (
    <div className="flex flex-col gap-2">
      {FACE_STYLES.map((style) => (
        <div key={style.name} className="flex flex-row gap-2.5">
          {style.faces.map((f, i) => (
            <button
              key={f}
              id={`face-${f}`}
              type="button"
              aria-label={`${style.name} ${i + 1}`}
              title={`${style.name} ${i + 1}`}
              aria-pressed={picked === f}
              className={`flex items-center justify-center rounded-[12px] border-2 p-px ${
                picked === f ? "border-copper" : "border-transparent opacity-80 hover:opacity-100"
              }`}
              onClick={() => onPick(f)}
            >
              <BotAvatar bot={{ ...bot, face: f }} size="m" />
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}

// A picked picture, checked and shrunk as the web does, then stored as the bot's image.
function uploadBotImage(bot: Bot, file: File | undefined, done: () => void, failed: (e: unknown) => void) {
  if (!file) return;
  if (!BOT_IMAGE_TYPES.includes(file.type)) return failed(new Error("Use a PNG, JPEG or WebP image."));
  fitBotImage(file).then((img) => putBotImage(bot.id, img)).then(() => (bumpBotImage(bot.id), done()), failed);
}

// The hero's face: a click picks another face, color or image, saved at once.
function AvatarMenu({ bot, state, reload }: { bot: Bot; state: BotState; reload: () => void }) {
  const [open, setOpen] = useState(false);
  const [hue, setHue] = useState(bot.hue);
  const [error, setError] = useState<string | null>(null);
  const file = useRef<HostRef>(null);
  const failed = (e: unknown) => setError(e instanceof Error ? e.message : String(e));
  const save = (b: Parameters<typeof updateBot>[1]) => updateBot(bot.id, b).then(() => (setError(null), reload()), failed);
  return (
    <Dropdown
      id="bot-avatar"
      maxHeight={420}
      title="change the face, color or picture"
      className="group relative block shrink-0 rounded-[23px]"
      open={open}
      onToggle={() => (setHue(bot.hue), setOpen(!open))}
      onClose={() => setOpen(false)}
      width={260}
      menu={
        <div className="flex flex-col gap-3 p-1">
          <FacePicker
            bot={{ ...bot, hue, hasImage: false }}
            picked={bot.hasImage ? null : bot.face ?? "f1"}
            onPick={(face) => void save({ face })}
          />
          <HueSlider value={hue} onChange={setHue} onCommit={() => void save({ hue })} />
          <div className="flex flex-row gap-1.5">
            <Button id="bot-avatar-upload" size="sm" className="flex flex-row items-center gap-1.5" onClick={() => file.current?.click()}>
              <Glyph name="folder" />
              {bot.hasImage ? "Replace picture…" : "Upload picture…"}
            </Button>
            {bot.hasImage && (
              <Button size="sm" variant="danger" onClick={() => void deleteBotImage(bot.id).then(() => (bumpBotImage(bot.id), reload()), failed)}>
                Remove
              </Button>
            )}
            <input
              ref={file}
              type="file"
              accept={BOT_IMAGE_TYPES.join(",")}
              className="hidden"
              onChange={(e) => (uploadBotImage(bot, e.target.files?.[0], () => (setError(null), reload()), failed), (e.target.value = ""))}
            />
          </div>
          <span className="text-[10.5px] text-ink-faint">PNG, JPEG or WebP · large ones are shrunk</span>
          {error && <ErrorNote>{error}</ErrorNote>}
        </div>
      }
    >
      <BotAvatar bot={bot} size="xl" state={state} provider ring="border-canvas" />
      <span className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-[23px] bg-black/45 text-[11px] font-medium text-white opacity-0 group-hover:opacity-100">
        Change
      </span>
    </Dropdown>
  );
}

// Text that turns into its own input on click; Enter or leaving it saves, Escape gives up.
function InlineText(
  { value, placeholder, label, className, valid, onSave }: {
    value: string;
    placeholder: string;
    label: string;
    className: string;
    valid?: (v: string) => boolean;
    onSave: (v: string) => void;
  },
) {
  const [draft, setDraft] = useState<string | null>(null);
  if (draft === null) {
    return (
      <button
        id={`bot-${label}`}
        type="button"
        title={`click to change the ${label}`}
        className={`${className} -mx-1 block max-w-full truncate rounded px-1 text-left hover:bg-hover ${value ? "" : "text-ink-faint"}`}
        onClick={() => setDraft(value)}
      >
        {value || placeholder}
      </button>
    );
  }
  const next = draft.trim();
  const bad = !!valid && !valid(next);
  const commit = () => {
    if (bad) return;
    setDraft(null);
    if (next !== value) onSave(next);
  };
  return (
    <input
      autoFocus
      aria-label={label}
      aria-invalid={bad}
      className={`${className} -mx-1 block w-full rounded border bg-canvas px-1 ${bad ? "border-blocked" : "border-copper"}`}
      value={draft}
      placeholder={placeholder}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => (bad ? setDraft(null) : commit())}
      onKeyDown={(e) => (e.key === "Enter" ? commit() : e.key === "Escape" && setDraft(null))}
    />
  );
}

// The hero's name, role and defaults: each changes in place and saves at once.
function HeroIdentity({ bot, tools, reload, children }: { bot: Bot; tools: BotTools; reload: () => void; children?: ReactNode }) {
  const [open, setOpen] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  // a switch keeps its popover open to show what it changed
  const save = (b: BotInput, keepOpen = false) => (
    keepOpen || setOpen(null),
      updateBot(bot.id, b).then(() => (setError(null), reload()), (e) => setError(e instanceof Error ? e.message : String(e)))
  );
  const toggle = (d: Draft) => setOpen(open === d ? null : d);
  const chip = `${CHIP} hover:border-copper hover:text-copper`;
  const choose = async () => {
    setOpen(null);
    const picked = await pickTermFolder(bot.cwd ?? null).catch((e: Error) => ({ error: e.message }));
    if (typeof picked === "string") void save({ cwd: picked.replace(/\/+$/, "") || "/" });
    else if (picked && "error" in picked) setError(picked.error);
  };
  return (
    <>
      <InlineText
        label="name"
        value={bot.name}
        placeholder="name"
        className="m-0 text-[22px] font-semibold tracking-[-0.01em] text-ink"
        valid={(v) => BOT_NAME.test(v)}
        onSave={(name) => void save({ name })}
      />
      <InlineText
        label="role"
        value={bot.role ?? ""}
        placeholder="Give it a role…"
        className="mb-2 mt-0.5 text-[13px] text-ink-soft"
        onSave={(role) => void save({ role })}
      />
      <div className="flex flex-row flex-wrap gap-1.5">
        <Dropdown
          id="bot-agent"
          open={open === "agent"}
          onToggle={() => toggle("agent")}
          onClose={() => setOpen(null)}
          className={chip}
          menu={AGENTS.map((p) => (
            <MenuRow key={p} active={p === bot.provider} onClick={() => void save({ provider: p, mode: p === "claude" ? bot.mode ?? "auto" : null })}>
              {agentChip(p)}
              {PROVIDER_LABEL[p]}
            </MenuRow>
          ))}
        >
          {agentChip(bot.provider)}
          {PROVIDER_LABEL[bot.provider]}
          <Chevron />
        </Dropdown>
        <TrustChip bot={bot} open={open === "trust"} onToggle={() => toggle("trust")} onClose={() => setOpen(null)} save={save} />
        <ToolsChip bot={bot} tools={tools} open={open === "tools"} onToggle={() => toggle("tools")} onClose={() => setOpen(null)} className={CHIP_SHAPE} />
        <Dropdown
          id="bot-folder"
          open={open === "folder"}
          onToggle={() => toggle("folder")}
          onClose={() => setOpen(null)}
          className={`${chip} ${bot.cwd ? "font-mono" : ""}`}
          title={bot.cwd ?? bot.workspace}
          menu={
            <>
              <MenuRow active={!bot.cwd} onClick={() => void save({ cwd: null })}>
                <Glyph name="folder" />
                Its own workspace
              </MenuRow>
              <MenuRow active={!!bot.cwd} onClick={() => void choose()}>
                <Glyph name="folder" />
                Choose a folder…
              </MenuRow>
            </>
          }
        >
          <Glyph name="folder" className="h-3.5 w-3.5" />
          <span className="truncate">{bot.cwd ?? "own workspace"}</span>
          <Chevron />
        </Dropdown>
        {children}
      </div>
      {error && <ErrorNote className="mt-1.5">{error}</ErrorNote>}
    </>
  );
}

// The bot's permission mode and sandbox as one chip: acting without asking outside the sandbox is amber.
function TrustChip(
  { bot, open, onToggle, onClose, save }: {
    bot: Bot;
    open: boolean;
    onToggle: () => void;
    onClose: () => void;
    save: (b: BotInput, keepOpen?: boolean) => void;
  },
) {
  const mode = bot.provider === "claude" ? modeOf(bot.mode ?? "auto") : null;
  const broken = bot.sandbox && !!bot.sandboxProblem;
  const exposed = !bot.sandbox && !!mode && UNATTENDED.has(mode.mode);
  const tone = broken || exposed ? "border-wait/45 text-wait" : bot.sandbox ? "border-live/40 text-live" : "border-chipline text-ink-soft";
  const net = SANDBOX_NET[bot.provider];
  return (
    <Dropdown
      id="bot-trust"
      maxHeight={340}
      open={open}
      onToggle={onToggle}
      onClose={onClose}
      width={330}
      className={`${CHIP_SHAPE} ${tone} hover:border-copper hover:text-copper`}
      title={broken ? bot.sandboxProblem ?? undefined : exposed ? "acts without asking, as you, with all your files" : undefined}
      menu={
        <>
          {mode && (
            <>
              <span className={MENU_TITLE}>PERMISSION MODE</span>
              {MODES.map((m) => (
                <MenuRow key={m.mode} active={m.mode === mode.mode} onClick={() => void save({ mode: m.mode })}>
                  <Glyph name={m.mode} />
                  {m.label}
                  <span className="ml-auto pl-3 text-[10.5px] text-ink-faint">{m.hint}</span>
                </MenuRow>
              ))}
            </>
          )}
          <div className={`flex flex-col gap-1.5 px-2 pb-1 pt-2 ${mode ? "mt-1.5 border-t border-line" : ""}`}>
            <div className="flex flex-row items-center justify-between gap-2 text-xs text-ink">
              Run in a sandbox
              <Switch
                on={bot.sandbox}
                disabled={!bot.sandbox && !!bot.sandboxProblem && !bot.sandboxTool}
                label={bot.sandbox ? "run as you, outside the sandbox" : "run in a sandbox"}
                onChange={(sandbox) => void save({ sandbox }, true)}
              />
            </div>
            {net && (
              <div className={`flex flex-row flex-wrap gap-1 ${bot.sandbox ? "" : "opacity-60"}`}>
                <span className={`${BOUND} ${bot.cwd ? "font-mono" : ""}`} title={bot.cwd ?? bot.workspace}>
                  {bot.cwd ? `${bot.cwd} · read-only` : "own workspace"}
                </span>
                <span className={BOUND}>{net}</span>
                <span className={BOUND}>{SANDBOX_CAPS}</span>
              </div>
            )}
            {bot.sandboxProblem
              ? <span className={`text-[11px] ${bot.sandbox ? "text-wait" : "text-ink-faint"}`}>{bot.sandboxProblem}</span>
              : !bot.sandbox && (
                <span className={`text-[11px] ${exposed ? "text-wait" : "text-ink-faint"}`}>
                  {exposed ? "Now it acts without asking, as you, with all your files." : "Now it runs as you, with all your files."}
                </span>
              )}
          </div>
        </>
      }
    >
      <Glyph name={broken || exposed ? "warn" : bot.sandbox ? "lock" : "unlock"} />
      {mode && (
        <>
          {mode.label}
          <span className="opacity-50">·</span>
        </>
      )}
      {broken ? "Sandbox can't start" : bot.sandbox ? "Sandboxed" : "Not sandboxed"}
      <Chevron />
    </Dropdown>
  );
}

// The bot's live runs in its header: a click opens the only one, or lists several to pick from.
function LiveChip(
  { bot, runs, state, onOpenRun }: { bot: Bot; runs: BotRun[] | null; state: BotState; onOpenRun: (run: string) => void },
) {
  const [open, setOpen] = useState(false);
  const live = useMemo(() => {
    const live = (runs ?? []).filter((r) => !r.remote && r.live && ["working", "needs you"].includes(runLabel(r)));
    // the runs waiting on the user come first
    return [...live.filter((r) => r.needsYou), ...live.filter((r) => !r.needsYou)];
  }, [runs]);
  const body = (
    <>
      <Dot label={state === "working" ? "working" : "needs you"} />
      {state === "working" ? `${Math.max(bot.working, 1)} running` : "needs you"}
    </>
  );
  const chip = `${CHIP} hover:border-copper hover:text-copper`;
  if (live.length === 0) return <span id="bot-live-chip" className={CHIP}>{body}</span>;
  if (live.length === 1) {
    return (
      <button id="bot-live-chip" type="button" title="open this run" className={chip} onClick={() => onOpenRun(live[0].id)}>
        {body}
      </button>
    );
  }
  return (
    <Dropdown
      id="bot-live-chip"
      title="open a run"
      className={chip}
      width={340}
      open={open}
      onToggle={() => setOpen(!open)}
      onClose={() => setOpen(false)}
      menu={live.map((r) => (
        <MenuRow key={r.id} onClick={() => (setOpen(false), onOpenRun(r.id))}>
          <Dot label={runLabel(r)} />
          <span className="min-w-0 flex-1 truncate">{r.summary || "no task"}</span>
          <span className="ml-auto shrink-0 pl-3 text-[10.5px] text-ink-faint">{timeAgo(r.startedAt)}</span>
        </MenuRow>
      ))}
    >
      {body}
      <Chevron />
    </Dropdown>
  );
}

function BotView(
  { bot, reload, onOpenRun, onDeleted }: { bot: Bot; reload: () => void; onOpenRun: (run: string) => void; onDeleted: () => void },
) {
  const [tab, setTab] = useState<Tab>("overview");
  const [filter, setFilter] = useState<RunFilter>(null);
  const runs = usePoll(() => botRuns(bot.id, 50), 5000, bot.id);
  const stats = usePoll(() => botStats(bot.id, 30), 30_000, bot.id);
  const sharing = usePoll(botSharing, 5000, "bot-sharing");
  const shared = sharing.data?.bots[bot.id];
  const [review, setReview] = useState(false);
  const [sharingBusy, setSharingBusy] = useState(false);
  const [sharingError, setSharingError] = useState<string | null>(null);
  const [composing, setComposing] = useState(false);
  const [width, setWidth] = useState(Infinity);
  const state = botState(bot, runs.data);
  const startProblem = !shared ? undefined : !shared.enabled ? "Enable this bot on this machine first"
    : shared.conflict ? "Resolve the shared settings conflict first" : shared.stopping ? "Sharing stops once the hub confirms" : shared.revision === 0 ? "The hub has not accepted this bot" : !shared.online ? "Reconnect the Trame hub first" : shared.problem || undefined;
  const tools = useBotTools(bot, reload);
  const updateSharing = async (action: BotSharingAction) => {
    if (sharingBusy) return;
    setSharingBusy(true);
    setSharingError(null);
    try {
      await updateBotSharing(bot.id, action);
      if (action.action === "share") {
        setReview(false);
        setTab("machines");
      }
      if (action.action === "unshare") setTab("overview");
      sharing.reload();
      runs.reload();
      tools.reload();
    } catch (e) {
      fail(setSharingError)(e);
    } finally {
      setSharingBusy(false);
    }
  };
  return (
    <div id="bot-page" className="flex min-h-full w-full shrink-0 flex-col bg-canvas" onLayout={(box) => setWidth(box.width)}>
      <div className="border-b border-line px-7 pb-[18px] pt-[26px]" style={hueWash(bot.hue)}>
        <div className="flex flex-row items-center gap-[18px]">
          <AvatarMenu bot={bot} state={state} reload={reload} />
          <div className="min-w-0 flex-1">
            <HeroIdentity bot={bot} tools={tools} reload={reload}>
              {shared && <span className={CHIP}>Shared · {shared.devices.length} {shared.devices.length === 1 ? "machine" : "machines"}</span>}
              {bot.instructions && (
                <button
                  id="bot-prompt-chip"
                  type="button"
                  title="Edit system instructions"
                  className={`${CHIP_SHAPE} border-copper/55 bg-copper/10 text-copper hover:border-copper`}
                  onClick={() => setTab("instructions")}
                >
                  ~{approxTokens(bot.instructions)} tok prompt
                </button>
              )}
              {state !== "idle" && <LiveChip bot={bot} runs={runs.data} state={state} onOpenRun={onOpenRun} />}
            </HeroIdentity>
          </div>
          <div className="flex flex-row flex-wrap justify-end gap-2 self-start">
            {sharing.data?.available && !shared && (
              <Button id="bot-share-review" onClick={() => (setSharingError(null), setReview(true))}>Share bot…</Button>
            )}
            <Button id="bot-run-now" variant="primary" className="flex flex-row items-center gap-1.5" disabled={!!startProblem}
              title={startProblem} onClick={() => setComposing(!composing)}>
              <Glyph name="play" />
              Run now
            </Button>
          </div>
        </div>
        {composing && !startProblem && (
          <RunComposer
            bot={bot}
            onCancel={() => setComposing(false)}
            onRun={(run) => (setComposing(false), runs.reload(), reload(), onOpenRun(run))}
          />
        )}
      </div>
      <div className={`flex flex-row gap-4 border-b border-line px-7 ${shared ? "flex-wrap" : ""}`} role="tablist">
        {TABS.filter((t) => t.value !== "machines" || shared).map((t) => (
          <button
            key={t.value}
            id={`bot-tab-${t.value}`}
            type="button"
            role="tab"
            aria-selected={tab === t.value}
            className={`-mb-px flex flex-row items-center border-b-2 py-2.5 text-[13px] font-medium ${
              tab === t.value ? "border-copper text-ink" : "border-transparent text-ink-muted hover:text-ink-soft"
            }`}
            onClick={() => setTab(t.value)}
          >
            {t.label}
            {t.value === "overview" && stats.data ? <span className="ml-1.5 text-ink-faint">{stats.data.runs}</span> : null}
            {t.value === "instructions" && bot.instructions ? <span className="ml-1.5 h-1.5 w-1.5 rounded-full bg-copper" /> : null}
          </button>
        ))}
      </div>
      {sharing.data?.error && <ErrorNote className="mx-7 mt-3">{sharing.data.error}</ErrorNote>}
      {(tab === "overview" || (tab === "machines" && !shared)) && (
        <Overview
          bot={bot}
          runs={runs.data}
          runsError={runs.error}
          stats={stats.data}
          reload={reload}
          onOpenRun={onOpenRun}
          filter={filter}
          onFilter={setFilter}
          width={width}
        />
      )}
      {tab === "machines" && shared && sharing.data && (
        <BotMachines shared={shared} device={sharing.data.device} slackEnabled={bot.slack} tools={tools} busy={sharingBusy} error={sharingError ?? sharing.error}
          width={width} history={<MachineHistory runs={runs.data} error={runs.error} schedules={shared.schedules} />} onUpdate={(action) => void updateSharing(action)} />
      )}
      {review && sharing.data && (
        <ShareBotReview name={bot.name} device={sharing.data.device} available={sharing.data.available && !shared} busy={sharingBusy} error={sharingError}
          onClose={() => setReview(false)} onShare={(zone) => void updateSharing({ action: "share", zone })} />
      )}
      {tab === "incoming" && <BotIncoming bot={bot} onOpenRun={onOpenRun} width={width} />}
      {tab === "instructions" && (
        <BotInstructions
          key={`${bot.id}:${bot.instructions ?? ""}`}
          bot={bot}
          onSaved={reload}
          width={width}
        />
      )}
      {tab === "wiring" && (
        <BotWiring
          bot={bot}
          state={state}
          runs={runs.data}
          stats={stats.data}
          reload={reload}
          onShow={(f) => (setFilter(f), setTab("overview"))}
          onOpenRun={onOpenRun}
          onSettings={() => setTab("settings")}
          width={width}
        />
      )}
      {tab === "wiring" && <ToolsReach bot={bot} tools={tools} reach={SANDBOX_NET[bot.provider]?.replace(" only", "") ?? "its agent's API"} width={width} />}
      {tools.setup && <ToolSetup key={tools.setup.name ?? ""} bot={bot} tools={tools} />}
      {tab === "settings" && <Settings key={[bot.name, bot.role, bot.provider, bot.mode, bot.cwd, bot.project].join("|")} bot={bot} onSaved={reload} onDeleted={onDeleted} reload={reload} width={width} />}
    </div>
  );
}

function RunComposer({ bot, onRun, onCancel }: { bot: Bot; onRun: (run: string) => void; onCancel: () => void }) {
  const defaults = { agent: bot.provider, mode: modeOf(bot.mode)?.mode ?? "auto" };
  const [task, setTask] = useState("");
  const [agent, setAgent] = useState<Agent>(bot.provider);
  const [mode, setMode] = useState<string>(defaults.mode);
  const [cwd, setCwd] = useState<string | null>(null); // null: the bot's folder
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = () => {
    if (!task.trim() || busy) return;
    setBusy(true);
    runBot(bot.id, task.trim(), startOptions(defaults, { agent, mode, cwd }))
      .then((r) => onRun(r.id), (e) => (setBusy(false), fail(setError)(e)));
  };
  const pickAgent = (a: Agent) => {
    setAgent(a);
    setMode(a === bot.provider ? defaults.mode : "auto");
  };
  return (
    <div className="relative mt-4 flex flex-col gap-2 rounded-xl border border-line bg-panel p-3">
      <TextArea
        id="bot-run-task"
        autoFocus
        rows={3}
        value={task}
        placeholder={`What should ${bot.name} do?`}
        onChange={(e) => setTask(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) run();
          if (e.key === "Escape") onCancel();
        }}
      />
      <div className="flex flex-row flex-wrap items-center gap-x-3 gap-y-1.5">
        <span className="text-[11px] text-ink-faint">Start with</span>
        <SegToggle options={PROVIDERS} value={agent} onChange={pickAgent} />
        {agent === "claude" && <SegToggle options={MODE_OPTIONS} value={mode} onChange={setMode} />}
        <FolderMenu bot={bot} cwd={cwd} onChange={setCwd} onError={setError} />
      </div>
      {error && <ErrorNote>{error}</ErrorNote>}
      <div className="flex flex-row items-center gap-2">
        <span className="text-[11px] text-ink-faint">a fresh run · ⌘/Ctrl+Enter</span>
        <Button variant="ghost" className="ml-auto" onClick={onCancel}>Cancel</Button>
        <Button id="bot-run-submit" variant="primary" disabled={!task.trim() || busy} onClick={run}>Run</Button>
      </div>
    </div>
  );
}

// a start's folder: the bot's own (its folder or workspace), or one chosen for this run
function FolderMenu(
  { bot, cwd, onChange, onError }: {
    bot: Bot;
    cwd: string | null;
    onChange: (cwd: string | null) => void;
    onError: (e: string) => void;
  },
) {
  const [open, setOpen] = useState(false);
  const choose = async () => {
    setOpen(false);
    const picked = await pickTermFolder(cwd ?? bot.cwd ?? null).catch((e: Error) => ({ error: e.message }));
    if (typeof picked === "string") onChange(picked.replace(/\/+$/, "") || "/");
    else if (picked && "error" in picked) onError(picked.error);
  };
  return (
    <Dropdown
      open={open}
      onToggle={() => setOpen(!open)}
      onClose={() => setOpen(false)}
      title={cwd ?? bot.cwd ?? bot.workspace}
      className={`${CHIP} hover:border-copper hover:text-copper ${cwd ? "border-copper/55 text-copper" : ""}`}
      menu={
        <>
          <MenuRow active={!cwd} onClick={() => (onChange(null), setOpen(false))}>
            <Glyph name="folder" />
            Default ({botFolder(bot)})
          </MenuRow>
          <MenuRow onClick={() => void choose()}>
            <Glyph name="folder" />
            Choose…
          </MenuRow>
        </>
      }
    >
      <Glyph name="folder" />
      <span className="truncate">{cwd ? folderName(cwd) : botFolder(bot)}</span>
    </Dropdown>
  );
}

const LABEL_DOT: Record<RunLabel, string> = {
  working: "bg-live",
  "needs you": "bg-wait",
  finished: "bg-ink-faint",
  failed: "bg-blocked",
  stopped: "border border-ink-faint",
  unconfirmed: "bg-wait",
  skipped: "border border-ink-faint",
};
function Dot({ label, tone }: { label: RunLabel; tone?: string }) {
  return <span className={`h-[7px] w-[7px] shrink-0 rounded-full ${tone ?? LABEL_DOT[label]}`} />;
}
export function RunStatus({ label, emphasizeFinished }: { label: RunLabel; emphasizeFinished?: boolean }) {
  const completed = emphasizeFinished && label === "finished";
  return (
    <span className={`flex shrink-0 flex-row items-center gap-1.5 text-[11px] ${completed ? "text-live" : "text-ink-soft"}`}>
      <Dot label={label} tone={completed ? "bg-live" : undefined} />
      {label}
    </span>
  );
}

function Kpi({ value, label }: { value: ReactNode; label: string }) {
  return (
    <div className="min-w-0 flex-1 rounded-[10px] border border-line bg-panel px-3 py-2.5">
      <span className="block text-[18px] font-semibold text-ink">{value}</span>
      <span className="block text-[11px] text-ink-faint">{label}</span>
    </div>
  );
}

function Overview(
  { bot, runs: everyRun, runsError, stats, reload, onOpenRun, filter, onFilter, width }: {
    bot: Bot;
    runs: BotRun[] | null;
    runsError: string | null;
    stats: BotStats | null;
    reload: () => void;
    onOpenRun: (run: string) => void;
    filter: RunFilter;
    onFilter: (f: RunFilter) => void;
    width: number;
  },
) {
  const open = useAgentRuns(true);
  const held = useMemo(() => new Set(open.map((r) => r.id)), [open]);
  const runs = useMemo(() => everyRun?.filter(keep(filter)) ?? null, [everyRun, filter]);
  const [all, setAll] = useState(false);
  const spark = stats?.daily.slice(-14) ?? [];
  const max = Math.max(1, ...spark.map((d) => d.runs));
  const finished = stats ? pct(stats.success, stats.runs) : null;
  const sparkTile = (
    <div className="min-w-0 flex-1 rounded-[10px] border border-line bg-panel px-3 py-2.5">
      <div className="flex h-[26px] flex-row items-end gap-[2px]" aria-label="runs per day, last 14 days">
        {spark.map((d) => (
          <div
            key={d.day}
            title={`${d.day}: ${d.runs} run${d.runs === 1 ? "" : "s"}${d.failed ? `, ${d.failed} failed` : ""}`}
            className={`w-[5px] rounded-[2px] ${d.runs ? (d.failed ? "bg-blocked" : "bg-copper/70") : "bg-line"}`}
            style={{ height: d.runs ? Math.max(3, Math.round((d.runs / max) * 26)) : 2 }}
          />
        ))}
      </div>
      <span className="block text-[11px] text-ink-faint">14 days</span>
    </div>
  );
  const shown = all ? runs ?? [] : (runs ?? []).slice(0, 8);
  return (
    <div className={`flex gap-4 px-7 py-[18px] ${width >= BREAK_3XL ? "flex-row items-start" : "flex-col"}`}>
      <div className="flex min-w-0 flex-col gap-3.5" style={width >= BREAK_3XL ? GROW : undefined}>
        {/* four tiles across from 576px, else 2×2 */}
        <div className="flex flex-col gap-2.5">
          <div className="flex flex-row gap-2.5">
            <Kpi value={stats?.runs ?? "—"} label="runs, 30 days" />
            <Kpi value={finished == null ? "—" : `${finished}%`} label="finished" />
            {width >= BREAK_XL && <Kpi value={fmtSeconds(stats?.medianSeconds) ?? "—"} label="median run" />}
            {width >= BREAK_XL && sparkTile}
          </div>
          {width < BREAK_XL && (
            <div className="flex flex-row gap-2.5">
              <Kpi value={fmtSeconds(stats?.medianSeconds) ?? "—"} label="median run" />
              {sparkTile}
            </div>
          )}
        </div>
        <div className={CARD}>
          <div className={CARD_HEAD}>
            <span className="flex flex-row items-center gap-2 text-[12px] font-semibold text-ink">
              Recent runs
              {filter && (
                <button
                  id="bot-filter-clear"
                  type="button"
                  className={`${CHIP} font-normal hover:border-copper hover:text-copper`}
                  title="show every run"
                  onClick={() => onFilter(null)}
                >
                  {"source" in filter && <Glyph name={SOURCE[filter.source].glyph} />}
                  {filterLabel(filter)} ✕
                </button>
              )}
            </span>
            {(runs?.length ?? 0) > 8 && (
              <Button variant="link" onClick={() => setAll(!all)}>{all ? "Fewer" : `All ${runs!.length} →`}</Button>
            )}
          </div>
          {runsError && !runs && <div className="px-3.5 py-3"><ErrorNote>{runsError}</ErrorNote></div>}
          {runs && !runs.length && filter && (
            <span className="block px-3.5 py-5 text-center text-[12px] text-ink-faint">No {filterLabel(filter).toLowerCase()} yet.</span>
          )}
          {runs && !runs.length && !filter && (
            <span className="block px-3.5 py-5 text-center text-[12px] text-ink-faint">
              No runs yet. Start one with Run now
              {bot.slack ? `, a Slack mention (${bot.slackApp ? `@${bot.slackApp.botName || bot.name} …` : `@Trame ${bot.name}: …`})` : ""}{" "}
              or its hook.
            </span>
          )}
          {shown.map((r, i) => {
            const label = runLabel(r);
            const can = !r.remote && !r.unconfirmed && !r.skipped && (r.live || held.has(r.id));
            const took = fmtSeconds(runSeconds(r));
            const extra = runExtras(bot, r);
            return (
              <button
                key={r.id}
                id={`bot-run-${r.id}`}
                type="button"
                disabled={!can}
                title={r.skipped ? "This schedule was skipped" : r.unconfirmed ? "A machine claimed this schedule. Its start is unconfirmed." : r.remote ? "This run is on another machine" : can ? "open this run" : "this run was closed; only its record stays"}
                className={`flex w-full flex-row items-center gap-2.5 px-3.5 py-[9px] text-left ${i ? "border-t border-line-soft" : ""} ${can ? "hover:bg-hover" : ""}`}
                onClick={() => onOpenRun(r.id)}
              >
                <span
                  className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-md bg-active-row text-ink-soft"
                  title={SOURCE[r.source].label}
                >
                  <Glyph name={SOURCE[r.source].glyph} />
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="block truncate text-[12.5px] text-ink">{r.summary || (r.remote || r.unconfirmed || r.skipped ? SOURCE[r.source].label : <span className="italic text-ink-faint">no task</span>)}</span>
                  <span className="flex flex-row items-center gap-1 truncate text-[11px] text-ink-faint">
                    {extra.agent && (
                      <span title={PROVIDER_LABEL[extra.agent]}>
                        {agentChip(extra.agent)}
                      </span>
                    )}
                    {extra.folder && (
                      <span className="flex flex-row items-center gap-0.5 font-mono" title={r.cwd ?? undefined}>
                        <Glyph name="folder" className="h-3 w-3" />
                        {extra.folder} ·
                      </span>
                    )}
                    <span className="truncate">
                      {r.requester && `${r.requester} · `}{timeAgo(r.startedAt)}
                      {took && ` · ${took}`}
                    </span>
                  </span>
                </span>
                {r.device && <span className="max-w-[108px] truncate text-[11px] text-ink-muted" title={r.device}>{r.device}</span>}
                <RunStatus label={label} />
              </button>
            );
          })}
        </div>
      </div>
      <div className={`min-w-0 ${width >= BREAK_3XL ? "flex-1" : ""}`}>
        <StartedBy bot={bot} runs={runs} reload={reload} />
      </div>
    </div>
  );
}

function MachineHistory({ runs, error, schedules }: { runs: BotRun[] | null; error: string | null; schedules: SharedBotSchedule[] }) {
  if (error && !runs) return <ErrorNote>{error}</ErrorNote>;
  if (runs && !runs.length) return <span className="text-[12px] text-ink-muted">No runs yet.</span>;
  return (
    <div className="flex flex-col gap-1.5">
      {runs?.slice(0, 5).map((run) => {
        const summary = run.summary || schedules.find((schedule) => schedule.id === run.scheduleId)?.name || SOURCE[run.source].label;
        return (
          <div key={run.id} className="flex flex-row flex-wrap items-center gap-x-3 gap-y-1 py-0.5">
            <span className="min-w-[115px] flex-1 truncate text-[12px] text-ink" title={summary}>{summary}</span>
            <span className="w-[78px] text-[11.5px] text-ink-muted">{timeAgo(run.startedAt)}</span>
            <span className="w-[92px] truncate text-[11.5px] text-ink-soft" title={run.device}>{run.device ?? "—"}</span>
            <span className="w-[85px]"><RunStatus label={runLabel(run)} emphasizeFinished /></span>
          </div>
        );
      })}
    </div>
  );
}

type Way = "slack" | "hook";

// One way to start the bot: its state and its action; picking it opens its setup under the tiles.
function WayTile(
  { glyph, title, about, picked, onPick, aside, children }: {
    glyph: Way;
    title: string;
    about: string;
    picked: boolean;
    onPick: () => void;
    aside?: ReactNode;
    children: ReactNode;
  },
) {
  return (
    <div className={`flex min-w-0 flex-1 flex-col gap-2 rounded-[10px] border p-3 ${picked ? "border-copper bg-copper/5" : "border-line bg-canvas"}`}>
      <div className="flex flex-row items-start justify-between">
        <span className={`flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-[9px] ${TRIGGER_TONE[glyph]}`}>
          <Glyph name={glyph} className="h-[18px] w-[18px]" />
        </span>
        {aside}
      </div>
      <button id={`bot-way-${glyph}`} type="button" aria-expanded={picked} className="flex flex-col text-left" onClick={onPick}>
        <span className="text-[13px] font-semibold text-ink">{title}</span>
        <span className="mt-0.5 block text-[11.5px] text-ink-faint">{about}</span>
      </button>
      <div className="mt-auto flex flex-row items-center gap-1.5 text-[11.5px] text-ink-soft">{children}</div>
    </div>
  );
}

function StartedBy({ bot, runs, reload }: { bot: Bot; runs: BotRun[] | null; reload: () => void }) {
  const { hook, notice, error, copy, toggleSlack } = useTriggerActions(bot, reload);
  const [picked, setPicked] = useState<Way | null>(null);
  const pick = (w: Way) => setPicked(picked === w ? null : w);
  const lastHook = runs?.find((r) => r.source === "hook");
  const called = lastHook ? `last call ${timeAgo(lastHook.startedAt)}` : "never called";
  const own = bot.slackApp?.connected ? bot.slackApp.botName || bot.name : null;
  const slackSwitch = <Switch on={bot.slack} label={bot.slack ? "stop Slack mentions" : "start on Slack mentions"} onChange={toggleSlack} />;
  return (
    <div className={CARD}>
      <div className={CARD_HEAD}>
        <span className="text-[12px] font-semibold text-ink">Start {bot.name} from</span>
        <span className="text-[11px] text-ink-faint">{picked ? "click another tile to switch" : "independent: use one, several or none"}</span>
      </div>
      <div className="flex flex-col gap-2.5 p-3.5">
        <div className="flex flex-row items-stretch gap-2.5">
          <WayTile
            glyph="slack"
            title="Slack"
            about={`Your team mentions ${own ? `@${own}` : "it"} in a channel`}
            picked={picked === "slack"}
            onPick={() => pick("slack")}
            aside={(bot.slack || own) && slackSwitch}
          >
            {bot.slack
              ? <><span className="h-[7px] w-[7px] rounded-full bg-live" />{own ? `on as @${own}` : "on"}</>
              : picked === "slack"
              ? <span className="font-medium text-copper">setting up</span>
              : own
              ? "paused"
              : <Button size="sm" variant="primary" onClick={() => setPicked("slack")}>Connect</Button>}
            {(bot.slack || own) && (
              <Button size="sm" className="ml-auto" onClick={() => pick("slack")}>{picked === "slack" ? "Close" : "Manage"}</Button>
            )}
          </WayTile>
          <WayTile
            glyph="hook"
            title="Hook"
            about="CI, cron or a script calls a URL"
            picked={picked === "hook"}
            onPick={() => pick("hook")}
          >
            {picked === "hook"
              ? <span className="text-ink-faint">{called}</span>
              : <Button size="sm" onClick={() => (setPicked("hook"), void copy(false))}>Copy command</Button>}
          </WayTile>
        </div>
        {picked === "slack" && (
          <div className="rounded-[10px] border border-copper/60 bg-canvas p-3 text-[11.5px] text-ink-faint">
            {!own && (
              <div className="mb-2 flex flex-row items-center justify-between gap-2 text-ink-soft">
                Start on Slack mentions
                {slackSwitch}
              </div>
            )}
            <BotSlackSetup bot={bot} reload={reload} />
          </div>
        )}
        {picked === "hook" && (
          <div className="rounded-[10px] border border-copper/60 bg-canvas p-3 text-[11.5px] text-ink-faint">
            <div className="text-[12px] font-semibold text-ink">Start {bot.name} from a script</div>
            <div>cron, CI or anything that can send a request · {called}</div>
            {hook && (
              <div className="mt-2 truncate rounded-[7px] border border-line bg-panel px-2 py-1.5 font-mono text-[11px] text-ink-soft">
                {hookCommand({ ...hook, token: "••••" })}
              </div>
            )}
            <div className="mt-2 flex flex-row gap-1.5">
              <Button size="sm" variant="primary" onClick={() => void copy(false)}>Copy hook command</Button>
              <Button size="sm" variant="ghost" title="make a new secret; the old command stops working" onClick={() => void copy(true)}>
                New secret
              </Button>
            </div>
            <div className="mt-1.5">
              its body may also set <span className="font-mono">"agent"</span> ({AGENTS.join(", ")}) and <span className="font-mono">"mode"</span>
            </div>
            {notice && <div className="mt-1.5 text-ink-muted">{notice}</div>}
            {error && <ErrorNote className="mt-1.5">{error}</ErrorNote>}
          </div>
        )}
        <div className="flex flex-row items-center gap-2 text-[11px] text-ink-faint">
          Later:
          <span className={CHIP}>Agent relay</span>
          <span className={CHIP}>Schedule</span>
        </div>
      </div>
    </div>
  );
}

const PROVIDERS: { value: Agent; label: ReactNode }[] = AGENTS.map((p) => ({
  value: p,
  label: (
    <span className="flex flex-row items-center gap-1.5">
      {agentChip(p)}
      {PROVIDER_LABEL[p]}
    </span>
  ),
}));
function Settings(
  { bot, onSaved, onDeleted, reload, width }: { bot: Bot; onSaved: (b: Bot) => void; onDeleted: () => void; reload: () => void; width: number },
) {
  const [name, setName] = useState(bot.name);
  const [cwd, setCwd] = useState(bot.cwd ?? "");
  const [provider, setProvider] = useState<Agent>(bot.provider);
  const [mode, setMode] = useState<string>(modeOf(bot.mode ?? "auto")?.mode ?? "auto");
  const [role, setRole] = useState(bot.role ?? "");
  const [face, setFace] = useState<Face>(bot.face ?? "f1");
  const [hue, setHue] = useState(bot.hue);
  const [project, setProject] = useState(bot.project ?? "");
  const savedDefaults = useMemo(() => formDefaults(bot.agentDefaults), [bot.agentDefaults]);
  const [defaults, setDefaults] = useState(savedDefaults);
  const [known, setKnown] = useState<KnownModels | null>(knownAgentModels);
  useEffect(() => void agentModels().then(setKnown, () => setKnown((k) => k ?? {})), []);
  const board = useBotsBoard();
  const folderProject = projectFor(board, cwd || null);
  const projectOptions = [
    { value: "", label: folderProject ? `its folder's: ${folderProject.name}` : "none" },
    ...(board?.projects ?? []).map((p) => ({ value: p.id, label: p.name, dot: clientColor(p.name, p.color), icon: p.icon })),
  ];
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const file = useRef<HostRef>(null);
  const valid = BOT_NAME.test(name) && (!cwd || cwd.startsWith("/"));
  const onError = fail((e) => (setNotice(null), setError(e)));
  const dirty = name !== bot.name || cwd !== (bot.cwd ?? "") || provider !== bot.provider
    || role.trim() !== (bot.role ?? "") || project !== (bot.project ?? "") || face !== (bot.face ?? "f1") || hue !== bot.hue
    || (provider === "claude" && mode !== (modeOf(bot.mode ?? "auto")?.mode ?? "auto")) || !sameDefaults(defaults, savedDefaults);

  const choose = async () => {
    const picked = await pickTermFolder(cwd || null).catch((e: Error) => ({ error: e.message }));
    if (typeof picked === "string") {
      const folder = picked.replace(/\/+$/, "");
      setCwd(folder);
      if (!name) setName(botName(folder));
    } else if (picked && "error" in picked) setError(picked.error);
  };
  const save = async () => {
    if (!valid || busy) return;
    setBusy(true);
    setError(null);
    const body = {
      name,
      cwd: cwd || null,
      provider,
      mode: provider === "claude" ? mode : null,
      agentDefaults: storedDefaults(defaults),
      role: role.trim(),
      project: project || null,
      face,
      ...(hue !== bot.hue ? { hue } : {}),
    };
    try {
      const saved = await updateBot(bot.id, body);
      setDefaults(formDefaults(saved.agentDefaults));
      setNotice("Saved");
      onSaved(saved);
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };
  const removeImage = () => deleteBotImage(bot.id).then(() => (bumpBotImage(bot.id), reload()), onError);
  const remove = async () => {
    if (await appConfirm(`Delete the bot ${bot.name}? Its runs stay.`, "Delete")) deleteBot(bot.id).then(onDeleted, onError);
  };
  const preview = { id: bot.id, hue, face, hasImage: bot.hasImage, provider };
  const wide = width >= BREAK_3XL;
  const enter = (e: { key: string }) => e.key === "Enter" && void save();

  return (
    <div id="bot-settings" className="flex flex-col gap-4 px-7 py-[18px]">
      <div className={`flex gap-4 ${wide ? "flex-row items-stretch" : "flex-col"}`}>
        <div className={`${CARD} flex min-w-0 flex-col gap-3.5 p-4`} style={wide ? GROW : undefined}>
          <Field label="NAME">
            <TextInput id="bot-settings-name" mono value={name} placeholder="my-project" onChange={(e) => setName(e.target.value.toLowerCase())} onKeyDown={enter} />
          </Field>
          <Field label="FOLDER" hint={cwd ? "where its runs work" : "optional"} group>
            <div className="flex flex-row gap-1.5">
              <TextInput mono value={cwd} placeholder="its own workspace" onChange={(e) => setCwd(e.target.value)} onKeyDown={enter} />
              <Button onClick={() => void choose()} className="flex flex-row items-center gap-1.5"><Glyph name="folder" />Choose…</Button>
              {cwd && <Button variant="ghost" onClick={() => setCwd("")}>Clear</Button>}
            </div>
            {!cwd && (
              <div className="truncate text-[10.5px] text-ink-faint" title={bot.workspace}>
                without one, its runs work in <span className="font-mono">{bot.workspace}</span>
              </div>
            )}
          </Field>
          <Field label="ROLE" hint={`${role.length}/120`}>
            <TextInput
              id="bot-settings-role"
              value={role}
              maxLength={120}
              placeholder="Triages failing checks and opens a fix PR"
              onChange={(e) => setRole(e.target.value)}
              onKeyDown={enter}
            />
          </Field>
          <Field label="PROJECT" hint="groups it with the project's bots">
            <div id="bot-settings-project" className="flex flex-col">
              <Select value={project} options={projectOptions} onChange={setProject} />
            </div>
          </Field>
        </div>
        <div className={`${CARD} flex min-w-0 flex-col gap-3.5 self-start p-4 ${wide ? "flex-1" : ""}`}>
          <div className="flex flex-row items-center gap-3">
            <BotAvatar bot={preview} size="l" provider />
            <div className="min-w-0">
              <div className="truncate text-[15px] font-semibold text-ink">{name || "unnamed"}</div>
              <div className="truncate text-[12px] text-ink-soft">{role || folderName(cwd) || "no role yet"}</div>
            </div>
          </div>
          {!bot.hasImage && (
            <Field label="FACE" group>
              <FacePicker bot={preview} picked={face} onPick={setFace} />
            </Field>
          )}
          <Field label={bot.hasImage ? "PAGE COLOR" : "COLOR"} hint={String(hue)}>
            <HueSlider value={hue} onChange={setHue} />
          </Field>
          <Field label="IMAGE" hint={bot.hasImage ? "remove it to pick a face" : "PNG, JPEG or WebP · large ones are shrunk"} group>
            <div className="flex flex-row gap-1.5">
              <Button id="bot-settings-upload" size="sm" onClick={() => file.current?.click()}>{bot.hasImage ? "Replace image…" : "Upload image…"}</Button>
              {bot.hasImage && <Button size="sm" variant="danger" onClick={() => void removeImage()}>Remove</Button>}
              <input
                ref={file}
                type="file"
                accept={BOT_IMAGE_TYPES.join(",")}
                className="hidden"
                onChange={(e) => (uploadBotImage(bot, e.target.files?.[0], () => (setError(null), reload()), onError), (e.target.value = ""))}
              />
            </div>
          </Field>
        </div>
      </div>
      <div className={`${CARD} flex min-w-0 flex-col p-4`}>
        <BotAgentDefaults
          provider={provider}
          onProvider={setProvider}
          defaults={defaults}
          onDefaults={setDefaults}
          saved={savedDefaults}
          mode={mode}
          onMode={setMode}
          known={known}
        />
      </div>
      <div className="flex flex-row items-center gap-2">
        <Button id="bot-delete" variant="danger" className="border border-blocked/40 text-blocked" onClick={() => void remove()}>Delete bot</Button>
        <Button
          id="bot-export"
          onClick={() =>
            void downloadConfig(`${bot.name}.bot.json`, { bot: bot.id })
              .then((saved) => (setError(null), saved && setNotice("Exported")), onError)}
        >
          Export
        </Button>
        {error && <ErrorNote className="min-w-0 flex-1">{error}</ErrorNote>}
        <span className="ml-auto text-[11.5px] text-ink-muted">{dirty ? "unsaved changes" : notice}</span>
        <Button id="bot-save" variant="primary" disabled={!valid || busy || !dirty} onClick={() => void save()}>
          {busy ? "Saving…" : !dirty && notice === "Saved" ? "Saved ✓" : "Save"}
        </Button>
      </div>
    </div>
  );
}
