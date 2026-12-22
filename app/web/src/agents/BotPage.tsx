import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { pickTermFolder } from "../term/term-api";
import { ChevronIcon } from "../ui/icons";
import { appConfirm, Button, Popover, EmptyState, ErrorNote, Field, MenuRow, SegToggle, TextArea, TextInput, timeAgo } from "../ui/ui";
import { MODES, modeOf, PROVIDER_LABEL, useAgentRuns } from "./agent-run";
import { AgentIcon } from "./agents";
import {
  type Agent,
  type Bot,
  fitBotImage,
  BOT_IMAGE_TYPES,
  BOT_NAME,
  botName,
  type BotInput,
  type BotRun,
  botRuns,
  botStats,
  type BotStats,
  createBot,
  deleteBot,
  deleteBotImage,
  downloadConfig,
  type Face,
  hookCommand,
  putBotImage,
  useTriggerActions,
  runBot,
  type RunSource,
  updateBot,
  useBots,
  usePoll,
} from "./bot-api";
import { AGENTS } from "./bot-types";
import { BotAvatar, type BotState, botState, bumpBotImage, FACE_STYLES, Glyph, hueWash, Switch, TRIGGER_TONE } from "./bot-faces";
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
} from "./bot-stats";
import { BotSlackSetup } from "./BotSlack";
import { BotWiring } from "./BotWiring";
import { showCombo } from "../app/keymap";

type Tab = "overview" | "wiring" | "settings";
const TABS: { value: Tab; label: string }[] = [
  { value: "overview", label: "Overview" },
  { value: "wiring", label: "Wiring" },
  { value: "settings", label: "Settings" },
];
export const SOURCE: Record<RunSource, { glyph: "slack" | "hook" | "relay" | "hand"; label: string }> = {
  slack: { glyph: "slack", label: "Slack" },
  hook: { glyph: "hook", label: "Hook" },
  app: { glyph: "hand", label: "Trame" },
  relay: { glyph: "relay", label: "Relay" },
};
// what Recent runs is narrowed to, from a Wiring node
export type RunFilter = { source: RunSource } | { outcome: "success" | "error" } | null;
const filterLabel = (f: NonNullable<RunFilter>) =>
  "source" in f ? `${SOURCE[f.source].label} runs` : f.outcome === "success" ? "Finished runs" : "Failed runs";
const keep = (f: RunFilter) => (r: BotRun) =>
  !f || ("source" in f ? r.source === f.source : r.outcome === f.outcome);
const CHIP_SHAPE = "inline-flex max-w-full items-center gap-1.5 rounded-full border px-2 py-[2px] text-[11px]";
const CHIP = `${CHIP_SHAPE} border-chipline text-ink-soft`;
export const CARD = "rounded-xl border border-line bg-panel";
const CARD_HEAD = "flex items-center justify-between gap-2 border-b border-line px-3.5 py-[11px]";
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

function HueSlider({ value, onChange, onCommit }: { value: number; onChange: (hue: number) => void; onCommit?: () => void }) {
  return (
    <input
      type="range"
      min={0}
      max={359}
      value={value}
      aria-label="color"
      className={`h-2 w-full cursor-pointer appearance-none rounded-full ${THUMB}`}
      style={{ background: HUE_TRACK }}
      onChange={(e) => onChange(Number(e.target.value))}
      onPointerUp={onCommit}
      onKeyUp={onCommit}
    />
  );
}

const ALL_FACES = FACE_STYLES.flatMap((s) => s.faces);
type Draft = "look" | "agent" | "mode" | "folder" | "trust";
// what a sandboxed run reaches, as agent/sandbox.rs sets it
const SANDBOX_NET: Partial<Record<Agent, string>> = { claude: "Anthropic only", codex: "OpenAI only" };
const SANDBOX_CAPS = "4 GB · 512 processes · 2 CPUs";
// modes that act without asking: outside the sandbox they act as you
const UNATTENDED: ReadonlySet<string> = new Set(["auto", "acceptEdits"]);
const BOUND = "rounded border border-line bg-canvas px-1.5 py-px text-[10.5px] text-ink-soft";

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
  // a picture to upload once the bot exists: shrunk already, with a URL for the preview
  const [picture, setPicture] = useState<{ blob: Blob; url: string } | null>(null);
  const [lookError, setLookError] = useState<string | null>(null);
  const [created, setCreated] = useState<Bot | null>(null); // made, but its picture failed
  useEffect(() => () => {
    if (picture) URL.revokeObjectURL(picture.url);
  }, [picture]);
  const shownHue = hue ?? nameHue(name || "bot");
  const valid = BOT_NAME.test(name);
  const preview = { id: "", hue: shownHue, face, hasImage: false, provider };
  const toggle = (d: Draft) => setOpen(open === d ? null : d);
  const chip = `${CHIP} hover:border-copper hover:text-copper`;
  // a face picked, by hand or shuffled, replaces the picture
  const pickFace = (f: Face) => (setFace(f), setPicture(null));
  const shuffle = () => {
    pickFace(ALL_FACES[Math.floor(Math.random() * ALL_FACES.length)]);
    setHue(Math.floor(Math.random() * 360));
  };
  const choosePicture = (f: File) =>
    fitBotImage(f).then((blob) => (setLookError(null), setPicture({ blob, url: URL.createObjectURL(blob) })), fail(setLookError));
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
    if (created) return onCreated(created);
    if (!valid || busy) return;
    setBusy(true);
    createBot({ name, cwd, provider, mode: provider === "claude" ? mode : null, role: role.trim(), face, hue: shownHue }).then(
      (b) =>
        picture
          ? putBotImage(b.id, picture.blob).then(() => (bumpBotImage(b.id), onCreated(b)), (e) => {
            setCreated(b);
            setBusy(false);
            fail(setError)(new Error(`${b.name} is created, but its picture was not saved: ${e instanceof Error ? e.message : e}`));
          })
          : onCreated(b),
      (e) => (setBusy(false), fail(setError)(e)),
    );
  };
  return (
    <form
      className="grid min-h-full place-items-center bg-canvas px-7 py-10"
      style={hueWash(shownHue, 0.1)}
      onSubmit={(e) => (e.preventDefault(), create())}
    >
      <div className="flex w-full max-w-[460px] flex-col gap-[18px]">
        <div className="flex flex-col items-center gap-2.5">
          <span className="relative">
            <button
              type="button"
              title="change the look"
              aria-label="change the look"
              aria-expanded={open === "look"}
              className="relative block rounded-[24%] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-copper"
              onClick={() => toggle("look")}
            >
              <BotAvatar bot={preview} size="xl" src={picture?.url} />
              <span className="absolute -bottom-1 -right-1 grid h-[22px] w-[22px] place-items-center rounded-full border border-chipline bg-panel text-ink-soft">
                <Glyph name="acceptEdits" />
              </span>
            </button>
            {open === "look" && (
              <Popover onClose={() => setOpen(null)} style={{ width: 260 }}>
                <div className="flex flex-col gap-3 p-1">
                  <div className="flex items-center justify-between">
                    <span className="text-[13px] font-semibold text-ink">Look</span>
                    <Button size="sm" onClick={shuffle}>Shuffle</Button>
                  </div>
                  <FacePicker bot={preview} picked={picture ? null : face} onPick={pickFace} />
                  <HueSlider value={shownHue} onChange={setHue} />
                  <PictureButtons has={!!picture} onFile={(f) => void choosePicture(f)} onRemove={() => setPicture(null)} onError={setLookError} />
                  <span className="text-[10.5px] text-ink-faint">
                    {picture ? "Uploaded when you create the bot · PNG, JPEG or WebP" : "PNG, JPEG or WebP · large ones are shrunk"}
                  </span>
                  {lookError && <ErrorNote>{lookError}</ErrorNote>}
                </div>
              </Popover>
            )}
          </span>
          <div className="text-center">
            <h2 className="m-0 text-[22px] font-semibold tracking-[-0.01em] text-ink">New bot</h2>
            <p className="mt-0.5 text-ink-soft">Two fields. The rest has sensible defaults.</p>
          </div>
        </div>
        <div className={`${CARD} flex flex-col gap-3.5 p-[18px]`}>
          <Field label="NAME" hint={name && !valid ? "lowercase letters, digits and dashes" : undefined}>
            <TextInput mono autoFocus value={name} placeholder="my-project" onChange={(e) => setName(e.target.value.toLowerCase())} />
          </Field>
          <Field label="WHAT IT DOES" hint={`${role.length}/120`}>
            <TextInput
              value={role}
              maxLength={120}
              placeholder="Triages failing checks and opens a fix PR"
              onChange={(e) => setRole(e.target.value)}
            />
          </Field>
          <Field label="DEFAULTS" hint="click one to change it" group className="border-t border-line pt-3">
            <div className="flex flex-wrap gap-1.5">
              <span className="relative">
                <button type="button" className={chip} aria-expanded={open === "agent"} onClick={() => toggle("agent")}>
                  <AgentIcon a={{ harness: provider, icon: null }} size="h-3 w-3" />
                  {PROVIDER_LABEL[provider]}
                  <ChevronIcon size={11} />
                </button>
                {open === "agent" && (
                  <Popover onClose={() => setOpen(null)}>
                    {AGENTS.map((p) => (
                      <MenuRow key={p} active={p === provider} onClick={() => (setProvider(p), setOpen(null))}>
                        <AgentIcon a={{ harness: p, icon: null }} size="h-3 w-3" />
                        {PROVIDER_LABEL[p]}
                      </MenuRow>
                    ))}
                  </Popover>
                )}
              </span>
              {provider === "claude" && (
                <span className="relative">
                  <button type="button" className={chip} aria-expanded={open === "mode"} onClick={() => toggle("mode")}>
                    <Glyph name={modeOf(mode)!.mode} />
                    {modeOf(mode)!.label}
                    <ChevronIcon size={11} />
                  </button>
                  {open === "mode" && (
                    <Popover onClose={() => setOpen(null)} style={{ width: 300 }}>
                      {MODES.map((m) => (
                        <MenuRow key={m.mode} active={m.mode === mode} onClick={() => (setMode(m.mode), setOpen(null))}>
                          <Glyph name={m.mode} />
                          {m.label}
                          <span className="ml-auto pl-3 text-[10.5px] text-ink-faint">{m.hint}</span>
                        </MenuRow>
                      ))}
                    </Popover>
                  )}
                </span>
              )}
              <span className="relative">
                <button type="button" className={`${chip} ${cwd ? "font-mono" : ""}`} title={cwd ?? undefined} aria-expanded={open === "folder"} onClick={() => toggle("folder")}>
                  <Glyph name="folder" />
                  <span className="truncate">{cwd ? folderName(cwd) : "its own workspace"}</span>
                  <ChevronIcon size={11} />
                </button>
                {open === "folder" && (
                  <Popover onClose={() => setOpen(null)}>
                    <MenuRow active={!cwd} onClick={() => (setCwd(null), setOpen(null))}>
                      <Glyph name="folder" />
                      Its own workspace
                    </MenuRow>
                    <MenuRow active={!!cwd} onClick={() => void choose()}>
                      <Glyph name="folder" />
                      Choose a folder…
                    </MenuRow>
                  </Popover>
                )}
              </span>
            </div>
          </Field>
          {error && <ErrorNote>{error}</ErrorNote>}
          <Button type="submit" variant="primary" className="justify-center py-1.5" disabled={!created && (!valid || busy)}>
            {created ? `Open ${created.name}` : name ? `Create ${name}` : "Create bot"}
          </Button>
        </div>
        <div className="flex flex-col items-center gap-2">
          <span className="text-[10px] font-medium uppercase tracking-[0.8px] text-ink-muted">Then start it from</span>
          <div className="flex gap-2">
            {([["slack", "Slack"], ["hook", "A hook"], ["hand", "By hand"]] as const).map(([g, label]) => (
              <span key={g} className={CHIP}>
                <Glyph name={g} />
                {label}
              </span>
            ))}
          </div>
        </div>
      </div>
    </form>
  );
}

// Every generated avatar on the bot's color, one row per style.
function FacePicker(
  { bot, picked, onPick }: { bot: Parameters<typeof BotAvatar>[0]["bot"]; picked: Face | null; onPick: (face: Face) => void },
) {
  return (
    <div className="flex flex-col gap-2">
      {FACE_STYLES.map((style) => (
        <div key={style.name} className="flex gap-2.5">
          {style.faces.map((f, i) => (
            <button
              key={f}
              type="button"
              aria-label={`${style.name} ${i + 1}`}
              title={`${style.name} ${i + 1}`}
              aria-pressed={picked === f}
              className={`grid place-items-center rounded-[30%] p-0.5 ${
                picked === f ? "outline-2 outline-offset-2 outline-copper" : "opacity-80 hover:opacity-100"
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

// Upload or replace a bot's picture, and remove it; `onFile` only gets a PNG, JPEG or WebP.
function PictureButtons({ has, onFile, onRemove, onError }: {
  has: boolean;
  onFile: (f: File) => void;
  onRemove: () => void;
  onError: (message: string) => void;
}) {
  const file = useRef<HTMLInputElement>(null);
  const pick = (f: File | undefined) => f && (BOT_IMAGE_TYPES.includes(f.type) ? onFile(f) : onError("Use a PNG, JPEG or WebP image."));
  return (
    <div className="flex gap-1.5">
      <Button size="sm" className="inline-flex items-center gap-1.5" onClick={() => file.current?.click()}>
        <Glyph name="folder" />
        {has ? "Replace picture…" : "Upload picture…"}
      </Button>
      {has && <Button size="sm" variant="danger" onClick={onRemove}>Remove</Button>}
      <input
        ref={file}
        type="file"
        accept={BOT_IMAGE_TYPES.join(",")}
        className="hidden"
        onChange={(e) => (pick(e.target.files?.[0]), (e.target.value = ""))}
      />
    </div>
  );
}

// The hero's face: a click picks another face, color or image, saved at once.
function AvatarMenu({ bot, state, reload }: { bot: Bot; state: BotState; reload: () => void }) {
  const [open, setOpen] = useState(false);
  const [hue, setHue] = useState(bot.hue);
  const [error, setError] = useState<string | null>(null);
  const failed = (e: unknown) => setError(e instanceof Error ? e.message : String(e));
  const save = (b: Parameters<typeof updateBot>[1]) => updateBot(bot.id, b).then(() => (setError(null), reload()), failed);
  const upload = (f: File) =>
    fitBotImage(f).then((img) => putBotImage(bot.id, img)).then(() => (bumpBotImage(bot.id), setError(null), reload()), failed);
  return (
    <span className="relative shrink-0">
      <button
        type="button"
        title="change the face, color or picture"
        aria-label="change the face, color or picture"
        className="group/av relative block rounded-[24%] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-copper"
        onClick={() => (setHue(bot.hue), setOpen(!open))}
      >
        <BotAvatar bot={bot} size="xl" state={state} provider ring="border-canvas" />
        <span className="pointer-events-none absolute inset-0 grid place-items-center rounded-[24%] bg-black/45 text-[11px] font-medium text-white opacity-0 transition-opacity group-hover/av:opacity-100">
          Change
        </span>
      </button>
      {open && (
        <Popover onClose={() => setOpen(false)} style={{ width: 260 }}>
          <div className="flex flex-col gap-3 p-1">
            <FacePicker
              bot={{ ...bot, hue, hasImage: false }}
              picked={bot.hasImage ? null : bot.face ?? "f1"}
              onPick={(face) => void save({ face })}
            />
            <HueSlider value={hue} onChange={setHue} onCommit={() => void save({ hue })} />
            <PictureButtons
              has={bot.hasImage}
              onFile={(f) => void upload(f)}
              onRemove={() => void deleteBotImage(bot.id).then(() => (bumpBotImage(bot.id), reload()), failed)}
              onError={setError}
            />
            <span className="text-[10.5px] text-ink-faint">PNG, JPEG or WebP · large ones are shrunk</span>
            {error && <ErrorNote>{error}</ErrorNote>}
          </div>
        </Popover>
      )}
    </span>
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
        type="button"
        title={`click to change the ${label}`}
        className={`${className} -mx-1 block max-w-full truncate rounded px-1 text-left hover:bg-white/[0.06] ${value ? "" : "text-ink-faint"}`}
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
      className={`${className} -mx-1 block w-full rounded border bg-canvas px-1 outline-none ${bad ? "border-red-500/70" : "border-copper"}`}
      value={draft}
      placeholder={placeholder}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => (bad ? setDraft(null) : commit())}
      onKeyDown={(e) => (e.key === "Enter" ? commit() : e.key === "Escape" && setDraft(null))}
    />
  );
}

// The hero's name, role and defaults: each changes in place and saves at once.
function HeroIdentity({ bot, reload, children }: { bot: Bot; reload: () => void; children?: ReactNode }) {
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
      <div className="flex flex-wrap gap-1.5">
        <span className="relative">
          <button type="button" className={chip} aria-expanded={open === "agent"} onClick={() => toggle("agent")}>
            <AgentIcon a={{ harness: bot.provider, icon: null }} size="h-3 w-3" />
            {PROVIDER_LABEL[bot.provider]}
            <ChevronIcon size={11} />
          </button>
          {open === "agent" && (
            <Popover onClose={() => setOpen(null)}>
              {AGENTS.map((p) => (
                <MenuRow key={p} active={p === bot.provider} onClick={() => void save({ provider: p, mode: p === "claude" ? bot.mode ?? "auto" : null })}>
                  <AgentIcon a={{ harness: p, icon: null }} size="h-3 w-3" />
                  {PROVIDER_LABEL[p]}
                </MenuRow>
              ))}
            </Popover>
          )}
        </span>
        <TrustChip bot={bot} open={open === "trust"} onToggle={() => toggle("trust")} onClose={() => setOpen(null)} save={save} />
        <span className="relative">
          <button type="button" className={`${chip} ${bot.cwd ? "font-mono" : ""}`} title={bot.cwd ?? bot.workspace} aria-expanded={open === "folder"} onClick={() => toggle("folder")}>
            <Glyph name="folder" className="h-3.5 w-3.5" />
            <span className="truncate">{bot.cwd ?? "own workspace"}</span>
            <ChevronIcon size={11} />
          </button>
          {open === "folder" && (
            <Popover onClose={() => setOpen(null)}>
              <MenuRow active={!bot.cwd} onClick={() => void save({ cwd: null })}>
                <Glyph name="folder" />
                Its own workspace
              </MenuRow>
              <MenuRow active={!!bot.cwd} onClick={() => void choose()}>
                <Glyph name="folder" />
                Choose a folder…
              </MenuRow>
            </Popover>
          )}
        </span>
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
    <span className="relative">
      <button
        type="button"
        className={`${CHIP_SHAPE} ${tone} hover:border-copper hover:text-copper`}
        title={broken ? bot.sandboxProblem ?? undefined : exposed ? "acts without asking, as you, with all your files" : undefined}
        aria-expanded={open}
        onClick={onToggle}
      >
        <Glyph name={broken || exposed ? "warn" : bot.sandbox ? "lock" : "unlock"} />
        {mode && (
          <>
            {mode.label}
            <span aria-hidden className="opacity-50">·</span>
          </>
        )}
        {broken ? "Sandbox can't start" : bot.sandbox ? "Sandboxed" : "Not sandboxed"}
        <ChevronIcon size={11} />
      </button>
      {open && (
        <Popover onClose={onClose} style={{ width: 330 }}>
          {mode && (
            <>
              <p className="m-0 px-2 pb-1 pt-0.5 text-[10px] font-medium uppercase tracking-[0.8px] text-ink-muted">Permission mode</p>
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
            <div className="flex items-center justify-between gap-2 text-xs text-ink">
              Run in a sandbox
              <Switch
                on={bot.sandbox}
                disabled={!bot.sandbox && !!bot.sandboxProblem}
                label={bot.sandbox ? "run as you, outside the sandbox" : "run in a sandbox"}
                onChange={(sandbox) => void save({ sandbox }, true)}
              />
            </div>
            {net && (
              <div className={`flex flex-wrap gap-1 ${bot.sandbox ? "" : "opacity-60"}`}>
                <span className={`${BOUND} ${bot.cwd ? "font-mono" : ""}`} title={bot.cwd ?? bot.workspace}>
                  {bot.cwd ? `${bot.cwd} · read-only` : "own workspace"}
                </span>
                <span className={BOUND}>{net}</span>
                <span className={BOUND}>{SANDBOX_CAPS}</span>
              </div>
            )}
            {bot.sandboxProblem
              ? <p className={`m-0 text-[11px] ${bot.sandbox ? "text-wait" : "text-ink-faint"}`}>{bot.sandboxProblem}</p>
              : !bot.sandbox && (
                <p className={`m-0 text-[11px] ${exposed ? "text-wait" : "text-ink-faint"}`}>
                  {exposed ? "Now it acts without asking, as you, with all your files." : "Now it runs as you, with all your files."}
                </p>
              )}
          </div>
        </Popover>
      )}
    </span>
  );
}

function BotView(
  { bot, reload, onOpenRun, onDeleted }: { bot: Bot; reload: () => void; onOpenRun: (run: string) => void; onDeleted: () => void },
) {
  const [tab, setTab] = useState<Tab>("overview");
  const [filter, setFilter] = useState<RunFilter>(null);
  const runs = usePoll(() => botRuns(bot.id, 50), 5000, bot.id);
  const stats = usePoll(() => botStats(bot.id, 30), 30_000, bot.id);
  const [composing, setComposing] = useState(false);
  const state = botState(bot, runs.data);
  return (
    <div className="@container min-h-full bg-canvas">
      <div className="border-b border-line px-7 pb-[18px] pt-[26px]" style={hueWash(bot.hue)}>
        <div className="flex items-center gap-[18px]">
          <AvatarMenu bot={bot} state={state} reload={reload} />
          <div className="min-w-0 flex-1">
            <HeroIdentity bot={bot} reload={reload}>
              {state !== "idle" && (
                <span className={CHIP}>
                  <Dot label={state === "working" ? "working" : "needs you"} />
                  {state === "working" ? `${Math.max(bot.working, 1)} running` : "needs you"}
                </span>
              )}
            </HeroIdentity>
          </div>
          <div className="flex gap-2 self-start">
            <Button variant="primary" className="inline-flex items-center gap-1.5" onClick={() => setComposing(!composing)}>
              <Glyph name="play" />
              Run now
            </Button>
          </div>
        </div>
        {composing && (
          <RunComposer
            bot={bot}
            onCancel={() => setComposing(false)}
            onRun={(run) => (setComposing(false), runs.reload(), reload(), onOpenRun(run))}
          />
        )}
      </div>
      <div className="flex gap-4 border-b border-line px-7" role="tablist">
        {TABS.map((t) => (
          <button
            key={t.value}
            type="button"
            role="tab"
            aria-selected={tab === t.value}
            className={`-mb-px border-b-2 py-2.5 text-[13px] font-medium ${
              tab === t.value ? "border-copper text-ink" : "border-transparent text-ink-muted hover:text-ink-soft"
            }`}
            onClick={() => setTab(t.value)}
          >
            {t.label}
            {t.value === "overview" && stats.data ? <span className="ml-1.5 text-ink-faint">{stats.data.runs}</span> : null}
          </button>
        ))}
      </div>
      {tab === "overview" && (
        <Overview
          bot={bot}
          runs={runs.data}
          runsError={runs.error}
          stats={stats.data}
          reload={reload}
          onOpenRun={onOpenRun}
          filter={filter}
          onFilter={setFilter}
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
          onSettings={() => setTab("settings")}
        />
      )}
      {tab === "settings" && <Settings key={[bot.name, bot.role, bot.provider, bot.mode, bot.cwd].join("|")} bot={bot} onSaved={reload} onDeleted={onDeleted} reload={reload} />}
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
    <div className="mt-4 flex flex-col gap-2 rounded-xl border border-line bg-panel p-3">
      <TextArea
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
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span className="text-[11px] text-ink-faint">Start with</span>
        <span className="flex gap-0.5">
          <SegToggle options={PROVIDERS} value={agent} onChange={pickAgent} />
        </span>
        {agent === "claude" && (
          <span className="flex gap-0.5">
            <SegToggle<string> options={MODE_OPTIONS} value={mode} onChange={setMode} />
          </span>
        )}
        <FolderMenu bot={bot} cwd={cwd} onChange={setCwd} onError={setError} />
      </div>
      {error && <ErrorNote>{error}</ErrorNote>}
      <div className="flex items-center gap-2">
        <span className="text-[11px] text-ink-faint">a fresh run · {showCombo("Mod+Enter")}</span>
        <Button variant="ghost" className="ml-auto" onClick={onCancel}>Cancel</Button>
        <Button variant="primary" disabled={!task.trim() || busy} onClick={run}>Run</Button>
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
    <span className="relative">
      <button
        type="button"
        title={cwd ?? bot.cwd ?? bot.workspace}
        className={`${CHIP} hover:border-copper hover:text-copper ${cwd ? "border-copper/55 text-copper" : ""}`}
        onClick={() => setOpen(!open)}
      >
        <Glyph name="folder" />
        <span className="truncate">{cwd ? folderName(cwd) : botFolder(bot)}</span>
      </button>
      {open && (
        <Popover onClose={() => setOpen(false)}>
          <MenuRow active={!cwd} onClick={() => (onChange(null), setOpen(false))}>
            <Glyph name="folder" />
            Default ({botFolder(bot)})
          </MenuRow>
          <MenuRow onClick={() => void choose()}>
            <Glyph name="folder" />
            Choose…
          </MenuRow>
        </Popover>
      )}
    </span>
  );
}

const LABEL_DOT: Record<RunLabel, string> = {
  working: "bg-live",
  "needs you": "bg-wait",
  finished: "bg-ink-faint",
  failed: "bg-blocked",
  stopped: "border border-ink-faint",
};
function Dot({ label }: { label: RunLabel }) {
  return <span className={`h-[7px] w-[7px] shrink-0 rounded-full ${LABEL_DOT[label]}`} />;
}
export function RunStatus({ label }: { label: RunLabel }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] text-ink-soft">
      <Dot label={label} />
      {label}
    </span>
  );
}

function Kpi({ value, label }: { value: ReactNode; label: string }) {
  return (
    <div className="rounded-[10px] border border-line bg-panel px-3 py-2.5">
      <b className="block text-[18px] font-semibold text-ink">{value}</b>
      <span className="block text-[11px] text-ink-faint">{label}</span>
    </div>
  );
}

function Overview(
  { bot, runs: everyRun, runsError, stats, reload, onOpenRun, filter, onFilter }: {
    bot: Bot;
    runs: BotRun[] | null;
    runsError: string | null;
    stats: BotStats | null;
    reload: () => void;
    onOpenRun: (run: string) => void;
    filter: RunFilter;
    onFilter: (f: RunFilter) => void;
  },
) {
  const open = useAgentRuns(true);
  const held = useMemo(() => new Set(open.map((r) => r.id)), [open]);
  const runs = useMemo(() => everyRun?.filter(keep(filter)) ?? null, [everyRun, filter]);
  const [all, setAll] = useState(false);
  const spark = stats?.daily.slice(-14) ?? [];
  const max = Math.max(1, ...spark.map((d) => d.runs));
  const finished = stats ? pct(stats.success, stats.runs) : null;
  const shown = all ? runs ?? [] : (runs ?? []).slice(0, 8);
  return (
    <div className="grid gap-4 px-7 py-[18px] @3xl:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
      <div className="flex min-w-0 flex-col gap-3.5">
        <div className="grid grid-cols-2 gap-2.5 @xl:grid-cols-4">
          <Kpi value={stats?.runs ?? "—"} label="runs, 30 days" />
          <Kpi value={finished == null ? "—" : `${finished}%`} label="finished" />
          <Kpi value={fmtSeconds(stats?.medianSeconds) ?? "—"} label="median run" />
          <div className="rounded-[10px] border border-line bg-panel px-3 py-2.5">
            <div className="flex h-[26px] items-end gap-[2px]" aria-label="runs per day, last 14 days">
              {spark.map((d) => (
                <i
                  key={d.day}
                  title={`${d.day}: ${d.runs} run${d.runs === 1 ? "" : "s"}${d.failed ? `, ${d.failed} failed` : ""}`}
                  className={`w-[5px] rounded-[2px] ${d.runs ? (d.failed ? "bg-blocked" : "bg-copper/70") : "bg-line"}`}
                  style={{ height: d.runs ? `${Math.max(12, (d.runs / max) * 100)}%` : "2px" }}
                />
              ))}
            </div>
            <span className="block text-[11px] text-ink-faint">14 days</span>
          </div>
        </div>
        <div className={CARD}>
          <div className={CARD_HEAD}>
            <h4 className="m-0 flex items-center gap-2 text-[12px] font-semibold text-ink">
              Recent runs
              {filter && (
                <button
                  type="button"
                  className={`${CHIP} hover:border-copper hover:text-copper`}
                  title="show every run"
                  onClick={() => onFilter(null)}
                >
                  {"source" in filter && <Glyph name={SOURCE[filter.source].glyph} />}
                  {filterLabel(filter)} ✕
                </button>
              )}
            </h4>
            {(runs?.length ?? 0) > 8 && (
              <Button variant="link" onClick={() => setAll(!all)}>{all ? "Fewer" : `All ${runs!.length} →`}</Button>
            )}
          </div>
          {runsError && !runs && <div className="px-3.5 py-3"><ErrorNote>{runsError}</ErrorNote></div>}
          {runs && !runs.length && filter && (
            <p className="px-3.5 py-5 text-center text-[12px] text-ink-faint">No {filterLabel(filter).toLowerCase()} yet.</p>
          )}
          {runs && !runs.length && !filter && (
            <p className="px-3.5 py-5 text-center text-[12px] text-ink-faint">
              No runs yet. Start one with Run now
              {bot.slack ? `, a Slack mention (${bot.slackApp ? `@${bot.slackApp.botName || bot.name} …` : `@Trame ${bot.name}: …`})` : ""}{" "}
              or its hook.
            </p>
          )}
          {shown.map((r) => {
            const label = runLabel(r);
            const can = r.live || held.has(r.id);
            const took = fmtSeconds(runSeconds(r));
            const extra = runExtras(bot, r);
            return (
              <button
                key={r.id}
                type="button"
                disabled={!can}
                title={can ? "open this run" : "this run was closed; only its record stays"}
                className="flex w-full items-center gap-2.5 border-t border-line-soft px-3.5 py-[9px] text-left first-of-type:border-t-0 enabled:hover:bg-hover"
                onClick={() => onOpenRun(r.id)}
              >
                <span
                  className="grid h-[22px] w-[22px] shrink-0 place-items-center rounded-md bg-active-row text-ink-soft"
                  title={SOURCE[r.source].label}
                >
                  <Glyph name={SOURCE[r.source].glyph} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[12.5px] text-ink">{r.summary || <i className="text-ink-faint">no task</i>}</span>
                  <small className="flex items-center gap-1 truncate text-[11px] text-ink-faint">
                    {extra.agent && (
                      <span title={PROVIDER_LABEL[extra.agent]}>
                        <AgentIcon a={{ harness: extra.agent, icon: null }} size="h-3 w-3" />
                      </span>
                    )}
                    {extra.folder && (
                      <span className="inline-flex items-center gap-0.5 font-mono" title={r.cwd ?? undefined}>
                        <Glyph name="folder" className="h-3 w-3" />
                        {extra.folder} ·
                      </span>
                    )}
                    <span className="truncate">
                      {r.requester} · {timeAgo(r.startedAt)}
                      {took && ` · ${took}`}
                    </span>
                  </small>
                </span>
                <RunStatus label={label} />
              </button>
            );
          })}
        </div>
      </div>
      <StartedBy bot={bot} runs={runs} reload={reload} />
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
    <div className={`flex min-w-0 flex-1 flex-col gap-2 rounded-[10px] border p-3 ${picked ? "border-copper bg-copper/[0.06]" : "border-line bg-canvas"}`}>
      <div className="flex items-start justify-between">
        <span className={`grid h-[34px] w-[34px] shrink-0 place-items-center rounded-[9px] ${TRIGGER_TONE[glyph]}`}>
          <Glyph name={glyph} className="h-[18px] w-[18px]" />
        </span>
        {aside}
      </div>
      <button type="button" aria-expanded={picked} className="text-left" onClick={onPick}>
        <h5 className="m-0 text-[13px] font-semibold text-ink">{title}</h5>
        <span className="mt-0.5 block text-[11.5px] text-ink-faint">{about}</span>
      </button>
      <div className="mt-auto flex items-center gap-1.5 text-[11.5px] text-ink-soft">{children}</div>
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
    <div className={`${CARD} self-start`}>
      <div className={CARD_HEAD}>
        <h4 className="m-0 text-[12px] font-semibold text-ink">Start {bot.name} from</h4>
        <span className="text-[11px] text-ink-faint">{picked ? "click another tile to switch" : "independent: use one, several or none"}</span>
      </div>
      <div className="flex flex-col gap-2.5 p-3.5">
        <div className="flex items-stretch gap-2.5">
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
              ? <span className="inline-flex items-center gap-1 font-medium text-copper">setting up <ChevronIcon size={12} /></span>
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
              <div className="mb-2 flex items-center justify-between gap-2 text-ink-soft">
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
            <div className="mt-2 flex gap-1.5">
              <Button size="sm" variant="primary" onClick={() => void copy(false)}>Copy hook command</Button>
              <Button size="sm" variant="ghost" title="make a new secret; the old command stops working" onClick={() => void copy(true)}>
                New secret
              </Button>
            </div>
            <div className="mt-1.5">
              its body may also set <code>"agent"</code> ({AGENTS.join(", ")}) and <code>"mode"</code>
            </div>
            {notice && <div className="mt-1.5 text-ink-muted">{notice}</div>}
            {error && <ErrorNote className="mt-1.5">{error}</ErrorNote>}
          </div>
        )}
        <div className="flex items-center gap-2 text-[11px] text-ink-faint">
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
    <span className="inline-flex items-center gap-1.5">
      <AgentIcon a={{ harness: p, icon: null }} size="h-3 w-3" />
      {PROVIDER_LABEL[p]}
    </span>
  ),
}));
const MODE_OPTIONS = MODES.map((m) => ({
  value: m.mode as string,
  label: (
    <span className="inline-flex items-center gap-1.5">
      <Glyph name={m.mode} />
      {m.label}
    </span>
  ),
}));
const HUE_TRACK = `linear-gradient(90deg, ${[0, 60, 120, 180, 240, 300, 359].map((h) => `hsl(${h} 70% 55%)`).join(", ")})`;
const THUMB =
  "[&::-webkit-slider-thumb]:h-3.5 [&::-webkit-slider-thumb]:w-3.5 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:border-2 [&::-webkit-slider-thumb]:border-canvas [&::-webkit-slider-thumb]:bg-ink [&::-moz-range-thumb]:h-3 [&::-moz-range-thumb]:w-3 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-2 [&::-moz-range-thumb]:border-canvas [&::-moz-range-thumb]:bg-ink";

function Settings(
  { bot, onSaved, onDeleted, reload }: { bot: Bot; onSaved: (b: Bot) => void; onDeleted: () => void; reload: () => void },
) {
  const [name, setName] = useState(bot.name);
  const [cwd, setCwd] = useState(bot.cwd ?? "");
  const [provider, setProvider] = useState<Agent>(bot.provider);
  const [mode, setMode] = useState<string>(modeOf(bot.mode ?? "auto")?.mode ?? "auto");
  const [role, setRole] = useState(bot.role ?? "");
  const [face, setFace] = useState<Face>(bot.face ?? "f1");
  const [hue, setHue] = useState(bot.hue);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const valid = BOT_NAME.test(name) && (!cwd || cwd.startsWith("/"));
  const onError = fail((e) => (setNotice(null), setError(e)));
  const dirty = name !== bot.name || cwd !== (bot.cwd ?? "") || provider !== bot.provider
    || role.trim() !== (bot.role ?? "") || face !== (bot.face ?? "f1") || hue !== bot.hue
    || (provider === "claude" && mode !== (modeOf(bot.mode ?? "auto")?.mode ?? "auto"));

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
      role: role.trim(),
      face,
      ...(hue !== bot.hue ? { hue } : {}),
    };
    try {
      const saved = await updateBot(bot.id, body);
      setNotice("Saved");
      onSaved(saved);
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };
  const upload = (f: File | undefined) => {
    if (!f) return;
    if (!BOT_IMAGE_TYPES.includes(f.type)) return setError("Use a PNG, JPEG or WebP image.");
    fitBotImage(f).then((img) => putBotImage(bot.id, img)).then(() => (bumpBotImage(bot.id), setError(null), reload()), onError);
  };
  const removeImage = () => deleteBotImage(bot.id).then(() => (bumpBotImage(bot.id), reload()), onError);
  const remove = async () => {
    if (await appConfirm(`Delete the bot ${bot.name}? Its runs stay.`)) deleteBot(bot.id).then(onDeleted, onError);
  };
  const preview = { id: bot.id, hue, face, hasImage: bot.hasImage, provider };

  return (
    <form
      className="grid gap-4 px-7 py-[18px] @3xl:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]"
      onSubmit={(e) => (e.preventDefault(), void save())}
    >
      <div className={`${CARD} flex min-w-0 flex-col gap-3.5 p-4`}>
        <Field label="NAME">
          <TextInput mono value={name} placeholder="my-project" onChange={(e) => setName(e.target.value.toLowerCase())} />
        </Field>
        <Field
          label="FOLDER"
          hint={cwd ? "where its runs work" : "optional"}
          group
        >
          <div className="flex gap-1.5">
            <TextInput mono value={cwd} placeholder="its own workspace" onChange={(e) => setCwd(e.target.value)} />
            <Button onClick={() => void choose()} className="inline-flex items-center gap-1.5"><Glyph name="folder" />Choose…</Button>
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
            value={role}
            maxLength={120}
            placeholder="Triages failing checks and opens a fix PR"
            onChange={(e) => setRole(e.target.value)}
          />
        </Field>
        <Field label="DEFAULT AGENT" group>
          <div className="flex flex-wrap gap-1">
            <SegToggle options={PROVIDERS} value={provider} onChange={setProvider} />
          </div>
        </Field>
        {provider === "claude" && (
          <Field label="DEFAULT MODE" hint={MODES.find((m) => m.mode === mode)?.hint} group>
            <div className="flex flex-wrap gap-1">
              <SegToggle<string> options={MODE_OPTIONS} value={mode} onChange={setMode} />
            </div>
          </Field>
        )}
      </div>
      <div className={`${CARD} flex min-w-0 flex-col gap-3.5 self-start p-4`}>
        <div className="flex items-center gap-3">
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
          <div className="flex gap-1.5">
            <Button size="sm" onClick={() => file.current?.click()}>{bot.hasImage ? "Replace image…" : "Upload image…"}</Button>
            {bot.hasImage && <Button size="sm" variant="danger" onClick={() => void removeImage()}>Remove</Button>}
            <input
              ref={file}
              type="file"
              accept={BOT_IMAGE_TYPES.join(",")}
              className="hidden"
              onChange={(e) => (upload(e.target.files?.[0]), (e.target.value = ""))}
            />
          </div>
        </Field>
      </div>
      <div className="flex items-center gap-2 @3xl:col-span-2">
        <Button variant="danger" onClick={() => void remove()}>Delete bot</Button>
        <Button
          onClick={() =>
            void downloadConfig(`${bot.name}.bot.json`, { bot: bot.id })
              .then(() => (setError(null), setNotice("Exported")), fail(setError))}
        >
          Export
        </Button>
        {error && <ErrorNote className="min-w-0 flex-1">{error}</ErrorNote>}
        <span className="ml-auto text-[11.5px] text-ink-muted">{dirty ? "unsaved changes" : notice}</span>
        <Button type="submit" variant="primary" disabled={!valid || busy || !dirty}>
          {busy ? "Saving…" : !dirty && notice === "Saved" ? "Saved ✓" : "Save"}
        </Button>
      </div>
    </form>
  );
}
