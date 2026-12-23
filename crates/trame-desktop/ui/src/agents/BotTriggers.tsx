// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { ChevronDown, ChevronRight, Clock, Copy, Globe, Play, Plus, RefreshCw, Trash2, Webhook } from "lucide-react";
import { type ReactNode, useState } from "react";
import { openInBrowser } from "../api";
import Icon from "../components/lucide";
import { appConfirm } from "../term/controls";
import { ForgeMark } from "../term/LinkPreview";
import {
  type Bot,
  type BotSchedule,
  type BotWebhook,
  type BotWebhookDelivery,
  botWebhookDeliveries,
  botWebhookRelayStatus,
  botWebhookSecret,
  createBotSchedule,
  createBotWebhook,
  deleteBotSchedule,
  deleteBotWebhook,
  disableBotWebhookHub,
  enableBotWebhookHub,
  fetchBotWebhookRelay,
  runBotSchedule,
  setBotWebhookFunnel,
  updateBotSchedule,
  updateBotWebhook,
  usePoll,
  type WebhookProvider,
} from "./bot-api.ts";
import { Switch } from "./bot-faces.tsx";
import { Button, ErrorNote, Field, SegToggle, TextArea, TextInput, timeAgo } from "./bot-ui.tsx";

const CARD = "rounded-xl border border-line bg-panel";
const CARD_HEAD = "flex flex-row items-center justify-between gap-2 border-b border-line px-3.5 py-2.5";
const TITLE = "flex flex-row items-center gap-1.5 text-[10.5px] font-semibold tracking-[0.7px] text-ink-muted";
const PILL = "inline-flex flex-row items-center gap-1 rounded border border-line bg-card px-1.5 py-px font-mono text-[10.5px] text-ink-soft";
const CRON_PRESETS = ["*/30 * * * *", "@hourly", "@daily", "0 9 * * 1-5"];

const PROVIDER_LABEL: Record<WebhookProvider, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  generic: "Generic",
};

export function ProviderIcon({ provider, size = 12 }: { provider: WebhookProvider; size?: number }) {
  if (provider === "github") return <ForgeMark url="https://github.com" size={size} />;
  if (provider === "gitlab") return <ForgeMark url="https://gitlab.com" size={size} />;
  return <Webhook size={size} className="shrink-0 text-copper" />;
}

// Tailscale's mark: three by three dots, the T of them solid
const TAILSCALE: [string, Record<string, string | number>][] = [4, 12, 20].flatMap((cy) =>
  [4, 12, 20].map((cx): [string, Record<string, string | number>] => [
    "circle",
    { cx, cy, r: 3, fill: "currentColor", stroke: "none", opacity: cy === 12 || (cy === 20 && cx === 12) ? 1 : 0.35 },
  ])
);
const TailscaleMark = ({ size = 11 }: { size?: number }) => <Icon iconNode={TAILSCALE} size={size} className="shrink-0" />;

const CHIP = "inline-flex flex-row items-center gap-1 rounded border px-1.5 py-px font-mono text-[10px]";
const CHIP_TONE = {
  ok: "border-live/35 bg-live/10 text-live",
  bad: "border-blocked/40 bg-blocked/10 text-blocked",
  off: "border-line bg-card text-ink-faint",
};

// one address a webhook can be called at, or why it has none
function AddressRow(
  { icon, label, url, error, children }: {
    icon?: ReactNode;
    label: string;
    url: string | null;
    error?: string | null;
    children: ReactNode;
  },
) {
  return (
    <div className="flex flex-row items-center gap-2 rounded-md border border-line bg-panel px-2.5 py-1.5">
      <span className={`flex w-[58px] shrink-0 flex-row items-center gap-1.5 text-[10.5px] ${error ? "text-blocked" : "text-ink-muted"}`}>
        {icon}
        {label}
      </span>
      {error
        ? <span className="min-w-0 flex-1 text-[10.5px] text-blocked">{error}</span>
        : <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-ink-soft" title={url ?? undefined}>{url ?? "opening…"}</span>}
      {children}
    </div>
  );
}

const PROVIDER_OPTIONS: { value: WebhookProvider; label: React.ReactNode }[] = [
  { value: "github", label: <span className="flex flex-row items-center gap-1.5"><ProviderIcon provider="github" size={12} />GitHub</span> },
  { value: "gitlab", label: <span className="flex flex-row items-center gap-1.5"><ProviderIcon provider="gitlab" size={12} />GitLab</span> },
  { value: "generic", label: <span className="flex flex-row items-center gap-1.5"><ProviderIcon provider="generic" size={12} />Generic</span> },
];

const DEFAULT_EVENTS: Record<WebhookProvider, string> = {
  github: "workflow_run, check_suite",
  gitlab: "pipeline, merge_request",
  generic: "",
};

function fmtNext(iso: string | null): string {
  if (!iso) return "paused";
  const ms = Date.parse(iso) - Date.now();
  if (Number.isNaN(ms)) return iso;
  const mins = Math.max(0, Math.round(ms / 60_000));
  const time = new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (mins < 60) return `next ${time} (in ${mins}m)`;
  const hrs = Math.round(mins / 60);
  return `next ${time} (in ${hrs}h)`;
}

export function BotTriggers(
  { bot, webhooks, schedules, reloadTriggers, onOpenRun, width }: {
    bot: Bot;
    webhooks: BotWebhook[];
    schedules: BotSchedule[];
    reloadTriggers: () => void;
    onOpenRun: (run: string) => void;
    width: number;
  },
) {
  const wide = width >= 820;
  return (
    <div className={`mt-4 flex gap-4 ${wide ? "flex-row items-start" : "flex-col"}`}>
      <div className="min-w-0 flex-1">
        <WebhooksCard bot={bot} webhooks={webhooks} reload={reloadTriggers} onOpenRun={onOpenRun} />
      </div>
      <div className="min-w-0 flex-1">
        <SchedulesCard bot={bot} schedules={schedules} reload={reloadTriggers} onOpenRun={onOpenRun} />
      </div>
    </div>
  );
}

const DELIVERY_TONE: Record<BotWebhookDelivery["status"], string> = {
  started: "border-live/35 bg-live/10 text-live",
  pong: "border-live/35 bg-live/10 text-live",
  ignored: "border-line bg-card text-ink-muted",
  duplicate: "border-line bg-card text-ink-muted",
  disabled: "border-line bg-card text-ink-muted",
  rejected: "border-blocked/40 bg-blocked/10 text-blocked",
  error: "border-blocked/40 bg-blocked/10 text-blocked",
};

function DeliveryHistory(
  { botId, webhookId, onOpenRun }: { botId: string; webhookId: string; onOpenRun: (run: string) => void },
) {
  const log = usePoll(() => botWebhookDeliveries(botId, webhookId, 30), 5000, `${botId}:${webhookId}`);
  const rows = log.data ?? [];
  return (
    <div className="mt-1 flex flex-col gap-1 border-t border-line pt-2">
      <div className="flex flex-row items-center justify-between text-[10px] font-semibold tracking-[0.6px] text-ink-faint">
        <span>RECENT DELIVERIES ({rows.length})</span>
        <button type="button" className="text-ink-muted hover:text-ink" onClick={log.reload}>Refresh</button>
      </div>
      {log.error && <ErrorNote>{log.error}</ErrorNote>}
      {rows.length === 0 ? (
        <span className="py-1 text-[11px] text-ink-faint">No deliveries recorded yet.</span>
      ) : (
        rows.map((d) => (
          <div key={d.id} className="flex flex-row flex-wrap items-center gap-1.5 rounded border border-line-soft bg-panel px-2 py-1 text-[10.5px]">
            <span className={`rounded border px-1.5 py-px font-mono text-[10px] ${DELIVERY_TONE[d.status]}`}>
              {d.status}
            </span>
            <span className="rounded border border-line bg-well px-1 py-px font-mono text-[9.5px] text-ink-faint">
              {d.via}
            </span>
            {d.event && <span className="font-mono text-ink-soft">{d.event}</span>}
            {d.reason && <span className="min-w-0 flex-1 truncate text-ink-muted" title={d.reason}>{d.reason}</span>}
            {d.runId && (
              <button
                type="button"
                className="font-mono text-[10px] text-copper hover:underline"
                onClick={() => onOpenRun(d.runId!)}
              >
                open run →
              </button>
            )}
            <span className="ml-auto shrink-0 text-[10px] text-ink-faint" title={d.receivedAt}>
              {timeAgo(d.receivedAt)}
            </span>
          </div>
        ))
      )}
    </div>
  );
}

function WebhooksCard(
  { bot, webhooks, reload, onOpenRun }: {
    bot: Bot;
    webhooks: BotWebhook[];
    reload: () => void;
    onOpenRun: (run: string) => void;
  },
) {
  const relay = usePoll(() => botWebhookRelayStatus(bot.id), 10_000, bot.id);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [fetching, setFetching] = useState(false);
  const [adding, setAdding] = useState(false);
  const [provider, setProvider] = useState<WebhookProvider>("github");
  const [name, setName] = useState("github-renovate");
  const [events, setEvents] = useState(DEFAULT_EVENTS.github);
  const [authorFilter, setAuthorFilter] = useState("renovate");
  const [branchFilter, setBranchFilter] = useState("");
  const [failingOnly, setFailingOnly] = useState(true);
  const [promptPrefix, setPromptPrefix] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const pickProvider = (next: WebhookProvider) => {
    setProvider(next);
    if (name === "github-renovate" || name === "gitlab-renovate" || name === "generic-hook") {
      setName(next === "generic" ? "generic-hook" : `${next}-renovate`);
    }
    setEvents(DEFAULT_EVENTS[next]);
  };

  const create = async () => {
    if (busy || !name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const evs = events.split(",").map((s) => s.trim()).filter(Boolean);
      await createBotWebhook(bot.id, {
        name: name.trim().toLowerCase(),
        provider,
        events: evs,
        authorFilter: authorFilter.trim(),
        branchFilter: branchFilter.trim(),
        failingOnly,
        promptPrefix: promptPrefix.trim(),
      });
      setAdding(false);
      setNotice("Webhook created");
      reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const copyText = (text: string, label: string) => {
    void navigator.clipboard.writeText(text).then(
      () => (setError(null), setNotice(`Copied ${label}`)),
      () => setError("Clipboard unavailable"),
    );
  };

  const copySecret = async (wh: BotWebhook, rotate = false) => {
    setError(null);
    try {
      const { secret } = await botWebhookSecret(bot.id, wh.id, rotate);
      copyText(secret, rotate ? "new secret" : wh.provider === "gitlab" ? "X-Gitlab-Token" : "signing secret");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const toggleHub = async (wh: BotWebhook) => {
    setError(null);
    try {
      if (wh.hubUrl) {
        await disableBotWebhookHub(bot.id, wh.id);
        setNotice("Public hub URL disabled");
      } else {
        await enableBotWebhookHub(bot.id, wh.id);
        setNotice("Public hub URL enabled");
      }
      reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const setFunnel = async (wh: BotWebhook, on: boolean) => {
    setError(null);
    setNotice(null);
    try {
      const { funnel } = await setBotWebhookFunnel(bot.id, wh.id, on);
      if (!on) setNotice("Funnel turned off");
      else if (funnel?.url) setNotice("Public through Tailscale Funnel while Trame runs");
      reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const remove = async (wh: BotWebhook) => {
    if (!(await appConfirm(`Delete webhook "${wh.name}"?`, "Delete"))) return;
    try {
      await deleteBotWebhook(bot.id, wh.id);
      reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const fetchHubNow = async () => {
    if (fetching) return;
    setFetching(true);
    setError(null);
    try {
      await fetchBotWebhookRelay(bot.id);
      relay.reload();
      reload();
      setNotice("Checked hub for pending webhooks");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setFetching(false);
    }
  };

  const r = relay.data;
  const hubStatus = r?.lastError
    ? { tone: "text-blocked", text: "hub fetch error", title: r.lastError }
    : r?.lastFetchAt
    ? {
      tone: "text-ink-faint",
      text: `hub checked ${timeAgo(r.lastFetchAt)}${r.lastFetchCount ? ` (${r.lastFetchCount})` : ""}`,
      title: r.lastFetchAt,
    }
    : r?.configured
    ? { tone: "text-ink-faint", text: "hub ready", title: "Hub relay configured" }
    : { tone: "text-ink-faint", text: "no hub", title: "No sync hub configured" };

  return (
    <div className={CARD}>
      <div className={CARD_HEAD}>
        <div className="flex min-w-0 flex-row items-center gap-2">
          <span className={TITLE}><Webhook size={12} className="text-copper" />WEBHOOKS</span>
          <span className={`truncate text-[10.5px] ${hubStatus.tone}`} title={hubStatus.title}>
            · {hubStatus.text}
          </span>
        </div>
        <div className="flex shrink-0 flex-row items-center gap-1.5">
          {r?.configured && (
            <Button size="sm" variant="ghost" title="Fetch pending webhooks from hub now" disabled={fetching} onClick={() => void fetchHubNow()}>
              <RefreshCw size={11} />
            </Button>
          )}
          <Button id="bot-add-webhook" size="sm" variant={adding ? "ghost" : "primary"} onClick={() => setAdding(!adding)}>
            {adding ? "Cancel" : <span className="flex flex-row items-center gap-1"><Plus size={12} />Add webhook</span>}
          </Button>
        </div>
      </div>
      <div className="flex flex-col gap-2.5 p-3.5">
        {adding && (
          <div className="flex flex-col gap-2.5 rounded-lg border border-copper/40 bg-well p-3">
            <Field label="PROVIDER" group>
              <SegToggle options={PROVIDER_OPTIONS} value={provider} onChange={pickProvider} />
            </Field>
            <div className="flex flex-row gap-2">
              <Field label="NAME" className="flex-1">
                <TextInput mono value={name} placeholder="github-renovate" onChange={(e) => setName(e.target.value.toLowerCase())} />
              </Field>
              <Field label="EVENTS (CSV)" className="flex-1">
                <TextInput mono value={events} placeholder="workflow_run, check_suite" onChange={(e) => setEvents(e.target.value)} />
              </Field>
            </div>
            <div className="flex flex-row gap-2">
              <Field label="AUTHOR FILTER" hint="optional, CSV" className="flex-1">
                <TextInput mono value={authorFilter} placeholder="renovate" onChange={(e) => setAuthorFilter(e.target.value)} />
              </Field>
              <Field label="BRANCH FILTER" hint="optional, CSV" className="flex-1">
                <TextInput mono value={branchFilter} placeholder="renovate/" onChange={(e) => setBranchFilter(e.target.value)} />
              </Field>
            </div>
            <div className="flex flex-row items-center justify-between gap-2 pt-0.5 text-[11.5px] text-ink-soft">
              <span>Trigger on failing checks / pipelines only</span>
              <Switch on={failingOnly} label="failing only" onChange={setFailingOnly} />
            </div>
            <Field label="PROMPT PREFIX" hint="optional">
              <TextInput value={promptPrefix} placeholder="Inspect logs and explain the failure." onChange={(e) => setPromptPrefix(e.target.value)} />
            </Field>
            <div className="flex flex-row justify-end gap-2">
              <Button size="sm" variant="primary" disabled={busy || !name.trim()} onClick={() => void create()}>
                {busy ? "Creating…" : "Create webhook"}
              </Button>
            </div>
          </div>
        )}

        {webhooks.length === 0 && !adding && (
          <div className="rounded-lg border border-line-soft bg-well px-3 py-3 text-[11.5px] text-ink-muted">
            No GitHub or GitLab webhooks yet. Add one to receive signed deliveries locally, through your public Trame hub or over Tailscale Funnel.
          </div>
        )}

        {webhooks.map((wh) => {
          const { funnel } = wh;
          const copyUrl = (url: string) => (
            <Button size="sm" onClick={() => copyText(url, "webhook URL")}>
              <span className="flex flex-row items-center gap-1"><Copy size={11} />Copy URL</span>
            </Button>
          );
          return (
            <div key={wh.id} className="flex flex-col gap-2 rounded-lg border border-line-soft bg-well p-3">
              <div className="flex flex-row items-center justify-between gap-2">
                <div className="flex min-w-0 flex-row flex-wrap items-center gap-1.5">
                  <span className="inline-flex flex-row items-center gap-1.5 rounded border border-chipline bg-card px-1.5 py-0.5 text-[10.5px] font-medium text-ink">
                    <ProviderIcon provider={wh.provider} size={11} />
                    {PROVIDER_LABEL[wh.provider]}
                  </span>
                  <span className="truncate font-mono text-[12px] font-semibold text-ink">{wh.name}</span>
                  {wh.hubUrl && <span className={`${CHIP} ${CHIP_TONE.ok}`}><Globe size={9} />hub</span>}
                  {funnel && (
                    <span className={`${CHIP} ${CHIP_TONE[funnel.url ? "ok" : funnel.error ? "bad" : "off"]}`}>
                      <TailscaleMark size={9} />funnel
                    </span>
                  )}
                  {!wh.hubUrl && !funnel && <span className={`${CHIP} ${CHIP_TONE.off}`}>local only</span>}
                </div>
                <div className="flex shrink-0 flex-row items-center gap-1.5">
                  <Switch
                    on={wh.enabled}
                    label={wh.enabled ? "disable webhook" : "enable webhook"}
                    onChange={(enabled) => void updateBotWebhook(bot.id, wh.id, { enabled }).then(reload, (e) => setError(String(e)))}
                  />
                  <Button size="sm" variant="ghost" title="Delete webhook" onClick={() => void remove(wh)}>
                    <Trash2 size={12} className="text-blocked" />
                  </Button>
                </div>
              </div>

              {wh.hubUrl && <AddressRow icon={<Globe size={11} />} label="Hub" url={wh.hubUrl}>{copyUrl(wh.hubUrl)}</AddressRow>}
              {funnel && (
                <AddressRow icon={<TailscaleMark />} label="Funnel" url={funnel.url} error={funnel.error}>
                  {funnel.url
                    ? copyUrl(funnel.url)
                    : funnel.allowUrl
                    ? <Button size="sm" onClick={() => void openInBrowser(funnel.allowUrl!)}>Allow Funnel</Button>
                    : funnel.error
                    ? <Button size="sm" onClick={() => void setFunnel(wh, true)}>Retry</Button>
                    : null}
                </AddressRow>
              )}
              {!wh.hubUrl && !funnel && <AddressRow label="Local" url={wh.localUrl}>{copyUrl(wh.localUrl)}</AddressRow>}

              <div className="flex flex-row flex-wrap items-center gap-1.5">
                {wh.events.length > 0 && <span className={PILL}>{wh.events.join(", ")}</span>}
                {wh.authorFilter && <span className={PILL}>author: {wh.authorFilter}</span>}
                {wh.branchFilter && <span className={PILL}>branch: {wh.branchFilter}</span>}
                {wh.failingOnly && <span className={PILL}>failing only</span>}
              </div>

              <div className="flex flex-row flex-wrap items-center justify-between gap-2 pt-0.5">
                <div className="flex flex-row flex-wrap items-center gap-1.5">
                  <Button size="sm" onClick={() => void copySecret(wh, false)}>
                    {wh.provider === "gitlab" ? "Copy token" : "Copy secret"}
                  </Button>
                  <Button size="sm" variant="ghost" title="Rotate secret" onClick={() => void copySecret(wh, true)}>
                    <RefreshCw size={11} />
                  </Button>
                  <Button size="sm" title="The hub keeps deliveries for up to 24 h while Trame is closed" onClick={() => void toggleHub(wh)}>
                    <span className="flex flex-row items-center gap-1"><Globe size={11} />{wh.hubUrl ? "Turn off hub URL" : "Turn on hub URL"}</span>
                  </Button>
                  <Button id={`bot-webhook-funnel-${wh.id}`} size="sm" title="Tailscale Funnel calls this machine directly, only while Trame runs" onClick={() => void setFunnel(wh, !funnel)}>
                    <span className="flex flex-row items-center gap-1"><TailscaleMark />{funnel ? "Turn off Funnel" : "Turn on Funnel"}</span>
                  </Button>
                </div>
                <button
                  type="button"
                  id={`bot-webhook-log-${wh.id}`}
                  className="flex flex-row items-center gap-1 text-[10.5px] text-ink-muted hover:text-ink"
                  onClick={() => setExpanded((prev) => ({ ...prev, [wh.id]: !prev[wh.id] }))}
                >
                  {expanded[wh.id] ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                  <span className={wh.lastStatus === "error" || wh.lastStatus === "rejected" ? "text-blocked" : ""}>
                    {wh.lastEventAt ? `${wh.lastStatus ?? "event"} · ${timeAgo(wh.lastEventAt)}` : "Deliveries"}
                  </span>
                </button>
              </div>
              {wh.lastError && !expanded[wh.id] && <span className="text-[10.5px] text-ink-muted">{wh.lastError}</span>}
              {expanded[wh.id] && <DeliveryHistory botId={bot.id} webhookId={wh.id} onOpenRun={onOpenRun} />}
            </div>
          );
        })}

        {notice && <span className="text-[11px] text-live">{notice}</span>}
        {error && <ErrorNote>{error}</ErrorNote>}
      </div>
    </div>
  );
}

function SchedulesCard(
  { bot, schedules, reload, onOpenRun }: {
    bot: Bot;
    schedules: BotSchedule[];
    reload: () => void;
    onOpenRun: (run: string) => void;
  },
) {
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("renovate-sweep");
  const [cron, setCron] = useState("*/30 * * * *");
  const [prompt, setPrompt] = useState("Check failing Renovate PRs via gh and failing Renovate MRs via glab; summarize root causes for any new failures.");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const create = async () => {
    if (busy || !name.trim() || !cron.trim() || !prompt.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await createBotSchedule(bot.id, {
        name: name.trim().toLowerCase(),
        cron: cron.trim(),
        prompt: prompt.trim(),
      });
      setAdding(false);
      reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const runNow = async (s: BotSchedule) => {
    setError(null);
    try {
      const r = await runBotSchedule(bot.id, s.id);
      reload();
      onOpenRun(r.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const remove = async (s: BotSchedule) => {
    if (!(await appConfirm(`Delete schedule "${s.name}"?`, "Delete"))) return;
    try {
      await deleteBotSchedule(bot.id, s.id);
      reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className={CARD}>
      <div className={CARD_HEAD}>
        <span className={TITLE}><Clock size={12} className="text-live" />SCHEDULES (LOCAL CRON)</span>
        <Button id="bot-add-schedule" size="sm" variant={adding ? "ghost" : "primary"} onClick={() => setAdding(!adding)}>
          {adding ? "Cancel" : <span className="flex flex-row items-center gap-1"><Plus size={12} />Add schedule</span>}
        </Button>
      </div>
      <div className="flex flex-col gap-2.5 p-3.5">
        {adding && (
          <div className="flex flex-col gap-2.5 rounded-lg border border-live/35 bg-well p-3">
            <div className="flex flex-row gap-2">
              <Field label="NAME" className="flex-1">
                <TextInput mono value={name} placeholder="renovate-sweep" onChange={(e) => setName(e.target.value.toLowerCase())} />
              </Field>
              <Field label="CRON (LOCAL TIME)" className="flex-1">
                <TextInput mono value={cron} placeholder="*/30 * * * *" onChange={(e) => setCron(e.target.value)} />
              </Field>
            </div>
            <div className="flex flex-row flex-wrap gap-1.5">
              {CRON_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  className={`rounded border px-2 py-0.5 font-mono text-[10.5px] ${
                    cron === preset ? "border-live/50 bg-live/10 text-live" : "border-line bg-card text-ink-soft hover:text-ink"
                  }`}
                  onClick={() => setCron(preset)}
                >
                  {preset}
                </button>
              ))}
            </div>
            <Field label="TASK PROMPT">
              <TextArea rows={3} value={prompt} placeholder="What should this bot check on each tick?" onChange={(e) => setPrompt(e.target.value)} />
            </Field>
            <div className="flex flex-row justify-end">
              <Button size="sm" variant="primary" disabled={busy || !name.trim() || !cron.trim() || !prompt.trim()} onClick={() => void create()}>
                {busy ? "Creating…" : "Create schedule"}
              </Button>
            </div>
          </div>
        )}

        {schedules.length === 0 && !adding && (
          <div className="rounded-lg border border-line-soft bg-well px-3 py-3 text-[11.5px] text-ink-muted">
            No schedules yet. Add a cron schedule (local time) to wake this bot automatically.
          </div>
        )}

        {schedules.map((s) => (
          <div key={s.id} className="flex flex-col gap-2 rounded-lg border border-line-soft bg-well p-3">
            <div className="flex flex-row items-center justify-between gap-2">
              <div className="flex min-w-0 flex-row items-center gap-1.5">
                <span className="inline-flex flex-row items-center gap-1 rounded border border-live/35 bg-live/10 px-1.5 py-px font-mono text-[10.5px] text-live">
                  <Clock size={10} />
                  {s.cron}
                </span>
                <span className="truncate font-mono text-[12px] font-semibold text-ink">{s.name}</span>
              </div>
              <div className="flex shrink-0 flex-row items-center gap-1.5">
                <Button size="sm" onClick={() => void runNow(s)}>
                  <span className="flex flex-row items-center gap-1"><Play size={10} />Run now</span>
                </Button>
                <Switch
                  on={s.enabled}
                  label={s.enabled ? "pause schedule" : "resume schedule"}
                  onChange={(enabled) => void updateBotSchedule(bot.id, s.id, { enabled }).then(reload, (e) => setError(String(e)))}
                />
                <Button size="sm" variant="ghost" title="Delete schedule" onClick={() => void remove(s)}>
                  <Trash2 size={12} className="text-blocked" />
                </Button>
              </div>
            </div>

            <div className="text-[11.5px] text-ink-soft">{s.prompt}</div>

            <div className="flex flex-row items-center justify-between gap-2 text-[10.5px] text-ink-faint">
              <span>{fmtNext(s.nextRunAt)}</span>
              <span>
                {s.lastRunAt ? `last ${timeAgo(s.lastRunAt)}${s.lastError ? ` · ${s.lastError}` : ""}` : "never run"}
              </span>
            </div>
          </div>
        ))}

        <div className="flex flex-col gap-0.5 rounded-lg border border-live/25 bg-live/10 px-3 py-2 text-[11px] text-ink-soft">
          <span className="font-semibold text-ink">Public webhook URLs</span>
          <span>
            The hub keeps deliveries for up to 24 h while Trame is closed. Tailscale Funnel calls this machine directly and keeps nothing for later. Signatures are checked on this machine.
          </span>
        </div>

        {error && <ErrorNote>{error}</ErrorNote>}
      </div>
    </div>
  );
}
