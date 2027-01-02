// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/agents/bot-api.ts (licenses/trame-MIT.txt).
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { resizeImage, saveTextFile } from "../reconciler/services";
import { appConfirm } from "../term/controls";
import { termToken } from "../term/term-api";
import type { RunSummary } from "./agent-run-state";
import type { KnownModels, StoredDefaults } from "./bot-agent-defaults.ts";
import type { BlockedHost, BotTool, ToolInput, ToolPreset } from "./bot-tools.ts";
import { shrinkImage } from "./prompt-images.ts";

// A bot: a named agent setup that Slack, a hook or the app starts fresh runs from.
export type Bot = {
  id: string;
  name: string;
  provider: Agent;
  cwd: string | null; // null: its runs use `workspace`
  workspace: string; // the folder Trame keeps for it
  mode: string | null;
  model: string | null; // its own agent's, as is `effort`
  effort: string | null;
  agentDefaults: StoredDefaults; // every agent with a model or an effort set, its own included
  slack: boolean;
  sandbox: boolean; // its runs start sandboxed, or not at all
  sandboxProblem: string | null; // why this machine could not start it sandboxed now, on or off
  sandboxTool: string | null; // the tool to add when its agent's API key is all that is missing
  live: number; // its runs still running (idle or not), against its cap
  working: number; // of those, the ones mid-turn
  waiting: number; // of those, the ones asking a person something
  lastRunAt?: string | null; // when its latest run started; only the list carries it
  role: string | null;
  face: Face | null; // a style letter and a variant; null: f1
  hue: number; // the backend derives one from the name when unset
  project: string | null; // the project page it is assigned; null: its folder's, if any
  instructions: string | null; // system prompt appended to the agent's default prompt
  instructionFiles?: { name: string; bytes: number }[];
  hasImage: boolean;
  slackApp: BotSlackApp | null; // its own Slack app, when it has one
};
// f: flat face on a tile, s: sprite, c: chip, b: blot
export type Face = `${"f" | "s" | "c" | "b"}${1 | 2 | 3 | 4}`;
export type BotInput =
  & Partial<Pick<Bot, "name" | "provider" | "cwd" | "mode" | "model" | "effort" | "slack" | "sandbox" | "face" | "project">>
  & { role?: string; hue?: number | null; instructions?: string | null; agentDefaults?: StoredDefaults };
export type BotHook = { url: string; token: string; header: string };

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = await termToken();
  const r = await fetch(path, { ...init, headers: { "content-type": "application/json", "x-trame-term": token } });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((body as { error?: string }).error ?? `bots: ${r.status}`);
  return body as T;
}

export const listBots = () => call<Bot[]>("/api/agent/bots");
export const createBot = (b: BotInput) => call<Bot>("/api/agent/bots", { method: "POST", body: JSON.stringify(b) });
export const updateBot = (id: string, b: BotInput) =>
  call<Bot>(`/api/agent/bots/${id}`, { method: "PATCH", body: JSON.stringify(b) });
// the models each agent last advertised on this machine; the last answer shows while the next one loads
let lastModels: KnownModels | null = null;
export const knownAgentModels = () => lastModels;
export const agentModels = () => call<KnownModels>("/api/agent/models").then((known) => (lastModels = known));
export const deleteBot = (id: string) => call<{ ok: boolean }>(`/api/agent/bots/${id}`, { method: "DELETE" });
export const botHook = (id: string) => call<BotHook>(`/api/agent/bots/${id}/hook`);
export const rotateBotHook = (id: string) => call<BotHook>(`/api/agent/bots/${id}/hook`, { method: "POST" });
export const runBot = (id: string, text: string, options: StartOptions = {}) =>
  call<RunSummary>(`/api/agent/bots/${id}/runs`, { method: "POST", body: JSON.stringify({ text, ...options }) });

export type {
  Agent,
  BotActivity,
  BotEvent,
  BotRun,
  BotSchedule,
  BotSharing,
  BotSharingAction,
  BotSlack,
  BotSlackApp,
  BotSlackMade,
  BotStats,
  BotWebhook,
  BotWebhookDelivery,
  Daily,
  Decision,
  EventSource,
  Outcome,
  RunSource,
  SharedSlack,
  SlackWorkspace,
  Sources,
  StartOptions,
  WebhookProvider,
  WebhookRelayStatus,
} from "./bot-types.ts";
import type {
  Agent,
  BotActivity,
  BotEvent,
  BotRun,
  BotSchedule,
  BotSharing,
  BotSharingAction,
  BotSlack,
  BotSlackApp,
  BotSlackMade,
  BotStats,
  BotWebhook,
  BotWebhookDelivery,
  SharedSlack,
  SlackWorkspace,
  StartOptions,
  WebhookProvider,
  WebhookRelayStatus,
} from "./bot-types.ts";

export const botSharing = () => call<BotSharing>("/api/agent/bots/sharing");
export const updateBotSharing = (id: string, action: BotSharingAction) =>
  call<{ ok: boolean }>(`/api/agent/bots/${id}/sharing`, { method: "POST", body: JSON.stringify(action) });

export const listBotSchedules = (id: string) => call<BotSchedule[]>(`/api/agent/bots/${id}/schedules`);
export const createBotSchedule = (id: string, b: { name: string; cron: string; prompt: string; enabled?: boolean }) =>
  call<BotSchedule>(`/api/agent/bots/${id}/schedules`, { method: "POST", body: JSON.stringify(b) });
export const updateBotSchedule = (
  id: string,
  sid: string,
  b: Partial<{ name: string; cron: string; prompt: string; enabled: boolean }>,
) => call<BotSchedule>(`/api/agent/bots/${id}/schedules/${sid}`, { method: "PATCH", body: JSON.stringify(b) });
export const deleteBotSchedule = (id: string, sid: string) =>
  call<{ ok: boolean }>(`/api/agent/bots/${id}/schedules/${sid}`, { method: "DELETE" });
export const runBotSchedule = (id: string, sid: string) =>
  call<RunSummary>(`/api/agent/bots/${id}/schedules/${sid}/run`, { method: "POST", body: "{}" });

export const listBotWebhooks = (id: string) => call<BotWebhook[]>(`/api/agent/bots/${id}/webhooks`);
export const createBotWebhook = (
  id: string,
  b: {
    name: string;
    provider: WebhookProvider;
    events: string[];
    authorFilter?: string;
    branchFilter?: string;
    failingOnly?: boolean;
    promptPrefix?: string;
    enabled?: boolean;
  },
) => call<BotWebhook>(`/api/agent/bots/${id}/webhooks`, { method: "POST", body: JSON.stringify(b) });
export const updateBotWebhook = (
  id: string,
  wid: string,
  b: Partial<{
    name: string;
    provider: WebhookProvider;
    events: string[];
    authorFilter: string;
    branchFilter: string;
    failingOnly: boolean;
    promptPrefix: string;
    enabled: boolean;
  }>,
) => call<BotWebhook>(`/api/agent/bots/${id}/webhooks/${wid}`, { method: "PATCH", body: JSON.stringify(b) });
export const deleteBotWebhook = (id: string, wid: string) =>
  call<{ ok: boolean }>(`/api/agent/bots/${id}/webhooks/${wid}`, { method: "DELETE" });
export const botWebhookSecret = (id: string, wid: string, rotate = false) =>
  call<{ secret: string }>(`/api/agent/bots/${id}/webhooks/${wid}/secret`, {
    method: rotate ? "POST" : "GET",
    ...(rotate ? { body: "{}" } : {}),
  });
export const enableBotWebhookHub = (id: string, wid: string) =>
  call<BotWebhook>(`/api/agent/bots/${id}/webhooks/${wid}/hub`, { method: "POST", body: "{}" });
export const disableBotWebhookHub = (id: string, wid: string) =>
  call<BotWebhook>(`/api/agent/bots/${id}/webhooks/${wid}/hub`, { method: "DELETE" });
export const setBotWebhookFunnel = (id: string, wid: string, on: boolean) =>
  call<BotWebhook>(`/api/agent/bots/${id}/webhooks/${wid}/funnel`, on ? { method: "POST", body: "{}" } : { method: "DELETE" });
export const botWebhookDeliveries = (id: string, wid: string, limit = 30) =>
  call<BotWebhookDelivery[]>(`/api/agent/bots/${id}/webhooks/${wid}/deliveries?limit=${limit}`);
export const botWebhookRelayStatus = (id: string) =>
  call<WebhookRelayStatus>(`/api/agent/bots/${id}/webhooks/relay`);
export const fetchBotWebhookRelay = (id: string) =>
  call<WebhookRelayStatus>(`/api/agent/bots/${id}/webhooks/fetch`, { method: "POST", body: "{}" });

export const botRuns = (id: string, limit = 50) => call<BotRun[]>(`/api/agent/bots/${id}/runs?limit=${limit}`);
export const botIncoming = (id: string, limit = 100) => call<BotEvent[]>(`/api/agent/bots/${id}/incoming?limit=${limit}`);
export const botStats = (id: string, days = 30) => call<BotStats>(`/api/agent/bots/${id}/stats?days=${days}`);
export const botsActivity = (days = 28) => call<BotActivity[]>(`/api/agent/bots/activity?days=${days}`);
export const botSlack = (id: string) => call<BotSlack>(`/api/agent/bots/${id}/slack`);
export const connectBotSlack = (id: string, b: { appToken: string; botToken: string; allowed: string[]; anyone: boolean }) =>
  call<BotSlack>(`/api/agent/bots/${id}/slack`, { method: "PUT", body: JSON.stringify(b) });
export const updateBotSlack = (id: string, b: { allowed?: string[]; anyone?: boolean }) =>
  call<BotSlack>(`/api/agent/bots/${id}/slack`, { method: "PATCH", body: JSON.stringify(b) });
export const refreshBotSlack = (id: string) =>
  call<BotSlack>(`/api/agent/bots/${id}/slack`, { method: "PATCH", body: JSON.stringify({ refresh: true }) });
export const disconnectBotSlack = (id: string) => call<{ ok: boolean }>(`/api/agent/bots/${id}/slack`, { method: "DELETE" });
export const sharedSlack = () => call<SharedSlack>("/api/agent/slack");
export const slackWorkspaces = () => call<SlackWorkspace[]>("/api/agent/slack/config");
// creates the bot's Slack app in `team`, or finds the one Trame made for it before
export const createBotSlackApp = (id: string, team: string) =>
  call<BotSlackMade>(`/api/agent/bots/${id}/slack/app`, { method: "POST", body: JSON.stringify({ team }) });
export const botTools = (id: string) => call<BotTool[]>(`/api/agent/bots/${id}/tools`);
export const saveBotTool = (id: string, name: string, b: ToolInput) =>
  call<BotTool>(`/api/agent/bots/${id}/tools/${name}`, { method: "PUT", body: JSON.stringify(b) });
// the tool, saved with a read-only token made with this machine's own login
export const mintBotTool = (id: string, name: string, b: { hosts?: string[] }) =>
  call<BotTool>(`/api/agent/bots/${id}/tools/${name}/mint`, { method: "POST", body: JSON.stringify(b) });
export const deleteBotTool = (id: string, name: string) =>
  call<{ ok: boolean }>(`/api/agent/bots/${id}/tools/${name}`, { method: "DELETE" });
export const toolPresets = () => call<ToolPreset[]>("/api/agent/tool-presets");
export const botBlocked = (id: string) => call<BlockedHost[]>(`/api/agent/bots/${id}/blocked`);
export const BOT_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];
export const BOT_IMAGE_MAX = 256 * 1024;
// No canvas here: the host downscales and re-encodes, as the web does with one.
export async function fitBotImage(file: Blob): Promise<Blob> {
  if (file.size <= BOT_IMAGE_MAX) return file;
  const fit = await shrinkImage(file, BOT_IMAGE_MAX, [512, 256], resizeImage);
  if (!fit) throw new Error("The image could not be shrunk under 256 KiB.");
  return fit;
}
export async function putBotImage(id: string, file: Blob) {
  const r = await fetch(`/api/agent/bots/${id}/image`, {
    method: "PUT",
    body: file,
    headers: { "content-type": file.type, "x-trame-term": await termToken() },
  });
  if (!r.ok) {
    const body = await r.json().catch(() => ({}));
    throw new Error((body as { error?: string }).error ?? `image: ${r.status}`);
  }
}
export const deleteBotImage = (id: string) => call<{ ok: boolean }>(`/api/agent/bots/${id}/image`, { method: "DELETE" });
// <img> can't send the header; `v` busts the cache after a change
export const botImageUrl = (id: string, token: string, v = 0) =>
  new URL(`/api/agent/bots/${id}/image?token=${encodeURIComponent(token)}&v=${v}`, globalThis.__trameBaseURL).href;

export type ConfigImportResult = {
  dryRun: boolean;
  settings: { updated: string[] };
  rules: { created: string[]; updated: string[] };
  bots: { created: string[]; updated: string[]; workspaceFiles: number };
  warnings: string[];
};

export const exportConfig = (opts?: { scope?: string; bot?: string }) => {
  const q = new URLSearchParams();
  if (opts?.scope) q.set("scope", opts.scope);
  if (opts?.bot) q.set("bot", opts.bot);
  const qs = q.toString();
  return call<Record<string, unknown>>(`/api/config/export${qs ? `?${qs}` : ""}`);
};

export const importConfig = (bundle: unknown, opts?: { dryRun?: boolean; replace?: boolean; bot?: string }) => {
  const q = new URLSearchParams();
  if (opts?.dryRun) q.set("dryRun", "1");
  if (opts?.replace) q.set("replace", "1");
  if (opts?.bot) q.set("bot", opts.bot);
  const qs = q.toString();
  return call<ConfigImportResult>(`/api/config/import${qs ? `?${qs}` : ""}`, {
    method: "POST",
    body: JSON.stringify(bundle),
  });
};

export async function downloadConfig(name: string, opts?: { scope?: string; bot?: string }) {
  const bundle = await exportConfig(opts);
  return saveTextFile(`${JSON.stringify(bundle, null, 2)}\n`, name);
}

export async function readJsonFile(file: Blob): Promise<unknown> {
  const raw = typeof file.text === "function"
    ? await file.text()
    : new TextDecoder().decode(new Uint8Array(await file.arrayBuffer()));
  return JSON.parse(raw);
}

export function formatImportSummary(res: ConfigImportResult) {
  const parts: string[] = [];
  if (res.settings.updated.length) parts.push(`${res.settings.updated.length} settings`);
  const rulesN = res.rules.created.length + res.rules.updated.length;
  if (rulesN) parts.push(`${rulesN} rule${rulesN === 1 ? "" : "s"}`);
  const botsN = res.bots.created.length + res.bots.updated.length;
  if (botsN) {
    const ws = res.bots.workspaceFiles ? ` (${res.bots.workspaceFiles} workspace file${res.bots.workspaceFiles === 1 ? "" : "s"})` : "";
    parts.push(`${botsN} bot${botsN === 1 ? "" : "s"}${ws}`);
  }
  return parts.length ? `Imported ${parts.join(", ")}.` : "Nothing to import.";
}

// Polls `load` every `ms` while mounted; a new `key` restarts it.
export function usePoll<T>(load: () => Promise<T>, ms: number, key: string) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const latest = useRef(load);
  latest.current = load;
  useEffect(() => {
    let alive = true;
    const run = () =>
      latest.current().then((d) => alive && (setData(d), setError(null)), (e: Error) => alive && setError(e.message));
    void run();
    const timer = setInterval(run, ms);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [key, ms, tick]);
  return { data, error, reload: () => setTick((t) => t + 1) };
}

// what a cron, CI job or script runs to start the bot
export const hookCommand = (h: BotHook) =>
  `curl -X POST ${h.url} -H '${h.header}: ${h.token}' -H 'content-type: application/json' -d '{"text":"…","from":"my-hook"}'`;

// The bot list, one copy for every view: polled every 5 s while anything shows it.
let shared: Bot[] | null = null;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;
const fetchBots = () =>
  listBots().then((b) => {
    shared = b;
    for (const l of listeners) l();
  }, () => {});
// refetch now, after a change, so the rail, the column and the page agree at once
export const reloadBots = () => void fetchBots();
function subscribe(l: () => void) {
  listeners.add(l);
  if (!timer) {
    void fetchBots();
    timer = setInterval(() => void fetchBots(), 5000);
  }
  return () => {
    listeners.delete(l);
    if (!listeners.size && timer) {
      clearInterval(timer);
      timer = null;
    }
  };
}
const off = () => () => {};

// The bots, refreshed while something shows them; `reload` after a change.
export function useBots(enabled = true) {
  const bots = useSyncExternalStore(enabled ? subscribe : off, () => (enabled ? shared : null));
  return { bots: bots ?? [], loaded: bots !== null, reload: reloadBots };
}

// a name is how Slack addresses the bot: `name: task`
export const BOT_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const botName = (folder: string) =>
  (folder.split("/").filter(Boolean).pop() ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+/, "").slice(0, 32);

// Slack on/off and the hook command, shared by the bot page's Started by and Wiring
export function useTriggerActions(bot: Bot, reload: () => void) {
  const [hook, setHook] = useState<BotHook | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const failed = (e: unknown) => setError(e instanceof Error ? e.message : String(e));
  const toggleSlack = (on: boolean) => updateBot(bot.id, { slack: on }).then(reload, failed);
  const copy = async (fresh: boolean) => {
    if (fresh && !await appConfirm("Make a new secret? The current hook command stops working.", "New secret")) return;
    (fresh ? rotateBotHook(bot.id) : botHook(bot.id))
      .then((h) => (setHook(h), navigator.clipboard.writeText(hookCommand(h))))
      .then(() => (setError(null), setNotice(fresh ? "New secret made; its command is copied." : "Hook command copied.")), failed);
  };
  return { hook, notice, error, copy, toggleSlack };
}
