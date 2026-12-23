// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/agents/bot-types.ts (licenses/trame-MIT.txt).
export type RunSource = "slack" | "hook" | "app" | "relay" | "schedule";
export type Outcome = "success" | "error" | "interrupted";
export type WebhookProvider = "github" | "gitlab" | "generic";
export type BotSchedule = {
  id: string;
  botId: string;
  name: string;
  cron: string;
  prompt: string;
  enabled: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastRunId: string | null;
  lastError: string | null;
};
export type BotWebhook = {
  id: string;
  botId: string;
  name: string;
  provider: WebhookProvider;
  events: string[];
  authorFilter: string;
  branchFilter: string;
  failingOnly: boolean;
  promptPrefix: string;
  enabled: boolean;
  localUrl: string;
  hubRelayId: string | null;
  hubUrl: string | null;
  // null when it does not use Tailscale Funnel; neither `url` nor `error` while it opens
  funnel: { url: string | null; error: string | null; allowUrl: string | null } | null;
  lastEventAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
};
export type BotWebhookDelivery = {
  id: string;
  via: "local" | "hub" | "funnel";
  event: string;
  deliveryId: string | null;
  status: "started" | "ignored" | "pong" | "rejected" | "duplicate" | "disabled" | "error";
  reason: string | null;
  runId: string | null;
  receivedAt: string;
};
export type WebhookRelayStatus = {
  configured: boolean;
  lastFetchAt: string | null;
  lastFetchCount: number;
  lastError: string | null;
};
// the agents a bot can run
export const AGENTS = ["claude", "codex", "agy", "vibe", "pi"] as const;
export type Agent = (typeof AGENTS)[number];
// what one start may change from the bot's defaults; a hook can't set `cwd`
export type StartOptions = { cwd?: string; agent?: Agent; mode?: string };
// one run a bot started, kept after the run itself is closed
export type BotRun = {
  id: string;
  source: RunSource;
  summary: string;
  requester: string;
  startedAt: string;
  endedAt: string | null;
  outcome: Outcome | null;
  live: boolean;
  needsYou: boolean;
  cwd: string | null; // where it worked; null before this was kept
  agent: Agent | null;
};
export type Daily = { day: string; runs: number; failed: number };
// Something that reached a bot, and what the bot did with it.
export type EventSource = "slack" | "webhook" | "hook" | "schedule" | "app";
export type Decision = "started" | "ignored" | "rejected" | "duplicate" | "skipped";
export type BotEvent = {
  id: string;
  source: EventSource;
  provider: WebhookProvider | null; // a webhook's
  origin: string; // where it came from: a channel, a webhook, a schedule
  sender: string;
  said: string; // its first 200 characters
  decision: Decision;
  reason: string | null; // why it started nothing
  warning: string | null; // what its run got less of
  receivedAt: string;
  runId: string | null;
  startedAt: string | null;
  endedAt: string | null;
  outcome: Outcome | null;
  live: boolean;
  needsYou: boolean;
};
export type Sources = Record<RunSource, number>;
export type BotStats = {
  runs: number;
  success: number;
  error: number;
  interrupted: number;
  medianSeconds: number | null;
  daily: Daily[];
  sources: Sources;
  lastStartedAt: string | null;
};
export type BotActivity = { bot: string; runs: number; success: number; daily: Daily[]; sources: Sources };
// a bot's own Slack app, as the bot list shows it
export type BotSlackApp = { connected: true; botUser: string; botName: string; teamName: string };
// a bot's own Slack app in full; the tokens only masked
export type BotSlack = {
  connected: boolean;
  team?: string;
  teamName?: string;
  botUser?: string; // its Slack user id
  botName?: string; // its Slack user name, the @name people type
  appId?: string | null;
  allowed?: string[];
  anyone?: boolean;
  appToken?: string;
  botToken?: string;
  listening: boolean; // its Socket Mode listener runs on this machine
  error: string | null; // why Slack stopped it
  manifestUrl: string; // creates the app in Slack, named after the bot
};
// the Slack app Trame made for a bot, and the pages its tokens come from
export type BotSlackMade = { appId: string; team: string; created: boolean; installUrl: string; tokensUrl: string };
// a workspace whose app configuration token Trame holds: it can create apps there
export type SlackWorkspace = { team: string; user: string };
// the shared @Trame app this machine holds, if any
export type SharedSlack = { shared: { connected: boolean; channel: string } | null };
