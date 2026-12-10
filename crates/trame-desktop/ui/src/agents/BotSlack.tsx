// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/agents/BotSlack.tsx (licenses/trame-MIT.txt).
import { type ReactNode, useEffect, useState } from "react";
import { openInBrowser } from "../api";
import { AgentIcon, appConfirm } from "../term/controls";
import {
  type Bot,
  botSlack,
  type BotSlack,
  connectBotSlack,
  disconnectBotSlack,
  refreshBotSlack,
  sharedSlack,
  updateBotSlack,
  usePoll,
} from "./bot-api.ts";
import { downloadBotIcon, Glyph, Switch } from "./bot-faces.tsx";
import { memberIds } from "./bot-stats.ts";
import { Button, ErrorNote, Field, TextInput } from "./bot-ui.tsx";

const message = (e: unknown) => e instanceof Error ? e.message : String(e);

// The Slack trigger's body: the bot's own Slack app (connect it, or who may ask it), and the shared @Trame app.
export function BotSlackSetup({ bot, reload }: { bot: Bot; reload: () => void }) {
  const { data: slack, error, reload: refresh } = usePoll(() => botSlack(bot.id), 15000, bot.id);
  const changed = () => (refresh(), reload());
  if (!slack) return error ? <ErrorNote className="mt-1.5">{error}</ErrorNote> : <span>…</span>;
  return slack.connected
    ? <Connected key={bot.id} bot={bot} slack={slack} onChange={changed} />
    : <Connect bot={bot} slack={slack} onChange={changed} />;
}

// how a bot without its own app is reached: the shared app, when this machine holds one
function SharedApp({ bot }: { bot: Bot }) {
  const { data } = usePoll(sharedSlack, 60000, "shared");
  if (!data) return null;
  if (!data.shared) return <div>No shared @Trame app on this machine; give {bot.name} its own:</div>;
  return (
    <div>
      <span className="font-mono">@Trame {bot.name}: …</span> in the channel set for Trame
    </div>
  );
}

function Connected({ bot, slack, onChange }: { bot: Bot; slack: BotSlack; onChange: () => void }) {
  const [members, setMembers] = useState(slack.allowed?.join(", ") ?? "");
  const [replacing, setReplacing] = useState(false);
  const [appToken, setAppToken] = useState("");
  const [botToken, setBotToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ on: "who" | "tokens"; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const name = slack.botName || bot.name;
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 2500);
    return () => clearTimeout(t);
  }, [notice]);
  const failed = (e: unknown) => (setNotice(null), setError(message(e)));
  const run = (work: Promise<unknown>, on: "who" | "tokens", text: string) => {
    setBusy(true);
    return work.then(() => (setError(null), setNotice({ on, text }), onChange()), failed).finally(() => setBusy(false));
  };
  const save = (who: { allowed?: string[]; anyone?: boolean }) => run(updateBotSlack(bot.id, who), "who", "saved");
  const saveMembers = () => {
    const allowed = memberIds(members);
    setMembers(allowed.join(", "));
    if (allowed.join() !== (slack.allowed ?? []).join()) void save({ allowed });
  };
  const closeReplace = () => (setReplacing(false), setAppToken(""), setBotToken(""), setError(null));
  const replace = () =>
    run(
      connectBotSlack(bot.id, { appToken, botToken, allowed: slack.allowed ?? [], anyone: !!slack.anyone }).then(closeReplace),
      "tokens",
      "app switched",
    );
  const refresh = () => run(refreshBotSlack(bot.id), "tokens", "name read from Slack");
  const appPage = `https://api.slack.com/apps/${slack.appId ?? ""}`;
  const renamed = name.toLowerCase() !== bot.name.toLowerCase();
  const disconnect = async () => {
    if (!await appConfirm(`Disconnect @${name}? Trame forgets its tokens; the app stays in Slack.`, "Disconnect")) return;
    setBusy(true);
    disconnectBotSlack(bot.id).then(onChange, failed).finally(() => setBusy(false));
  };
  const paused = !slack.error && !bot.slack;
  const state = slack.error
    ? `${slack.error}: replace its tokens`
    : bot.slack && !slack.listening
    ? "Not answering from this machine: Trame runs offline or isolated"
    : null;
  const nobody = !slack.anyone && !slack.allowed?.length;
  return (
    <div className="flex flex-col gap-3">
      <div>
        <div className="flex flex-row items-center gap-1.5">
          <span className={`h-[7px] w-[7px] rounded-full ${state || paused ? "bg-chipline" : "bg-live"}`} />
          <span className="font-mono text-[12px] text-ink">@{name}</span>
          <span>in {slack.teamName}</span>
        </div>
        {state
          ? <ErrorNote className="mt-1.5">{state}</ErrorNote>
          : <div className="mt-0.5">{paused ? "paused: turn the tile's switch on to answer mentions" : "mention it in any channel it's invited to"}</div>}
      </div>
      <Field group label="WHO MAY ASK" hint={notice?.on === "who" ? notice.text : slack.anyone ? undefined : "Profile → ⋯ → Copy member ID"}>
        <div className="flex flex-row items-center gap-2 text-ink-soft">
          <Switch on={!!slack.anyone} disabled={busy} label="anyone in the workspace may ask" onChange={(anyone) => void save({ anyone })} />
          <Glyph name="people" /> anyone in {slack.teamName}
        </div>
        {!slack.anyone && (
          <TextInput
            mono
            className="mt-1.5"
            placeholder="U0123ABCD, U0456EFGH"
            aria-label="member IDs who may ask"
            value={members}
            onChange={(e) => setMembers(e.target.value)}
            onBlur={saveMembers}
            onKeyDown={(e) => e.key === "Enter" && saveMembers()}
          />
        )}
        {nobody && <div className="mt-1">no one can ask until you add a member ID</div>}
      </Field>
      <Field group label="SLACK APP" hint={notice?.on === "tokens" ? notice.text : undefined}>
        <div className="font-mono text-ink-soft">@{name} · {slack.appToken} · {slack.botToken}</div>
        {renamed && !replacing && (
          <div className="mt-1">
            Slack calls it @{name}, Trame calls it {bot.name}: rename it in Slack then read the name again, or use another app.
          </div>
        )}
        {replacing
          ? (
            <div className="mt-1.5 flex flex-col gap-1.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <Button size="sm" className="flex flex-row items-center gap-1" onClick={() => void openInBrowser(slack.manifestUrl)}>
                  <Glyph name="slack" /> Create @{bot.name} in Slack
                </Button>
                <span>or take the tokens of an app you already have</span>
              </div>
              <TextInput mono type="password" autoComplete="off" placeholder="xapp-… app-level token" aria-label="app-level token" value={appToken} onChange={(e) => setAppToken(e.target.value)} />
              <TextInput mono type="password" autoComplete="off" placeholder="xoxb-… bot token" aria-label="bot token" value={botToken} onChange={(e) => setBotToken(e.target.value)} />
              <div className="flex flex-row gap-1.5">
                <Button size="sm" variant="primary" disabled={busy || !appToken || !botToken} onClick={() => void replace()}>{busy ? "Checking…" : "Switch to this app"}</Button>
                <Button size="sm" variant="ghost" onClick={closeReplace}>Cancel</Button>
              </div>
            </div>
          )
          : (
            <div className="mt-1.5 flex flex-row flex-wrap gap-1.5">
              <Button size="sm" title="App Home → Your App's Presence in Slack → Edit" onClick={() => void openInBrowser(`${appPage}/app-home`)}>Rename in Slack ↗</Button>
              <Button size="sm" title="the app's settings in Slack: icon, description, Agents & AI Apps" onClick={() => void openInBrowser(`${appPage}/general`)}>App info ↗</Button>
              <Button size="sm" className="flex flex-row items-center gap-1" title="a PNG of its face, to upload in Slack" onClick={() => void downloadBotIcon(bot).catch(failed)}>
                <Glyph name="download" /> Download icon
              </Button>
              <Button size="sm" disabled={busy} title="after a rename in Slack" onClick={() => void refresh()}>Read name again</Button>
              <Button size="sm" onClick={() => setReplacing(true)}>Use another app…</Button>
            </div>
          )}
      </Field>
      {error && <ErrorNote>{error}</ErrorNote>}
      <div className="border-t border-line pt-2.5">
        <Button size="sm" variant="danger" disabled={busy} onClick={() => void disconnect()}>Disconnect from Slack</Button>
      </div>
    </div>
  );
}

// what an agent needs to walk the user through connecting the bot's own Slack app; the tokens stay with the user
const claudeSteps = (name: string, manifestUrl: string) =>
  `Help me connect my Trame bot "${name}" to Slack as its own app, so people can write @${name} in a channel. Go one step at a time and wait for me after each.

1. Have me open ${manifestUrl} , pick the workspace and click Create.
2. In the app's Basic Information, under App-Level Tokens, have me generate a token with the connections:write scope (it starts with xapp-).
3. Have me click Install to Workspace, then open OAuth & Permissions and find the Bot User OAuth Token (it starts with xoxb-).
4. Have me paste both tokens in Trame: bot ${name}, Slack, Connect. I choose who may ask there, then click Connect.
5. Have me invite @${name} to a channel and mention it, to check it answers.

Never ask me to send you the tokens: I paste them into Trame myself.`;

const B = ({ children }: { children: ReactNode }) => <span className="font-semibold text-ink-soft">{children}</span>;

function Step({ n, children }: { n: number; children: ReactNode }) {
  return (
    <div className="flex flex-row gap-2">
      <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-chart-5/15 text-[10px] font-semibold text-chart-5">
        {n}
      </span>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

function Connect({ bot, slack, onChange }: { bot: Bot; slack: BotSlack; onChange: () => void }) {
  const [appToken, setAppToken] = useState("");
  const [botToken, setBotToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const copySteps = () =>
    navigator.clipboard.writeText(claudeSteps(bot.name, slack.manifestUrl)).then(() => setCopied(true), (e) => setError(message(e)));
  return (
    <>
      <SharedApp bot={bot} />
      <div className="mt-2.5 text-[12px] font-semibold text-ink">Connect @{bot.name} to Slack</div>
      <div className="mb-1.5">its own app: mention it in any channel, no name prefix</div>
      <div className="mb-2 flex flex-wrap items-center gap-1.5">
        <Button size="sm" className="flex flex-row items-center gap-1" onClick={() => void copySteps()}>
          <AgentIcon a={{ harness: "claude", icon: null }} size={12} />
          {copied ? "Copied" : "Copy Claude instructions"}
        </Button>
        <span>paste them to Claude: it walks you through the steps</span>
      </div>
      <div className="flex flex-col gap-2">
        <Step n={1}>
          <div className="flex flex-row flex-wrap items-center gap-1.5">
            <Button size="sm" className="flex flex-row items-center gap-1" onClick={() => void openInBrowser(slack.manifestUrl)}>
              <Glyph name="slack" /> Create in Slack
            </Button>
            <span>pick the workspace, then Create</span>
          </div>
          <div className="mt-1 flex flex-row items-center gap-1.5">
            <Button
              id="bot-slack-icon"
              size="sm"
              variant="ghost"
              className="flex flex-row items-center gap-1"
              onClick={() => void downloadBotIcon(bot).catch((e) => setError(message(e)))}
            >
              <Glyph name="download" /> Download icon
            </Button>
            <span className="min-w-0 flex-1">upload it in the app's Basic Information → Display Information</span>
          </div>
        </Step>
        <Step n={2}>
          <div className="flex flex-row flex-wrap items-baseline gap-x-1">
            <span>In</span><B>Basic Information</B><span>, generate an</span><B>App-Level Token</B><span>with the</span>
            <span className="font-mono">connections:write</span><span>scope</span>
          </div>
        </Step>
        <Step n={3}>
          <div className="flex flex-row flex-wrap items-baseline gap-x-1">
            <B>Install to Workspace</B><span>, then copy the</span><B>Bot User OAuth Token</B><span>from OAuth &amp; Permissions</span>
          </div>
        </Step>
        <Step n={4}>
          Paste both here
          <div className="mt-1.5 flex flex-col gap-1.5">
            <TextInput
              id="bot-slack-app-token"
              mono
              type="password"
              autoComplete="off"
              placeholder="xapp-… app-level token"
              aria-label="app-level token"
              value={appToken}
              onChange={(e) => setAppToken(e.target.value)}
            />
            <TextInput
              id="bot-slack-bot-token"
              mono
              type="password"
              autoComplete="off"
              placeholder="xoxb-… bot token"
              aria-label="bot token"
              value={botToken}
              onChange={(e) => setBotToken(e.target.value)}
            />
          </div>
          <WhoMayAsk
            action="Connect"
            onSubmit={(who) => connectBotSlack(bot.id, { appToken, botToken, ...who }).then(onChange)}
          />
        </Step>
      </div>
      {error && <ErrorNote className="mt-1.5">{error}</ErrorNote>}
    </>
  );
}

// "Who may ask": Slack member IDs or anyone; `onSubmit` rejects with the error to show
function WhoMayAsk(
  { action, onSubmit }: {
    action: string;
    onSubmit: (who: { allowed: string[]; anyone: boolean }) => Promise<unknown>;
  },
) {
  const [members, setMembers] = useState("");
  const [anyone, setAnyone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = () => {
    setBusy(true);
    onSubmit({ allowed: memberIds(members), anyone })
      .then(() => setError(null), (e) => setError(message(e)))
      .finally(() => setBusy(false));
  };
  return (
    <div className="mt-2 flex flex-col gap-1.5">
      <Field label="WHO MAY ASK" hint="Profile → ⋯ → Copy member ID">
        <TextInput
          mono
          placeholder="U0123ABCD, U0456EFGH"
          value={members}
          disabled={anyone}
          onChange={(e) => setMembers(e.target.value)}
        />
      </Field>
      <div className="flex flex-row items-center gap-2">
        <Switch on={anyone} label="anyone in the workspace may ask" onChange={setAnyone} />
        <Glyph name="people" /> anyone in the workspace
      </div>
      <div className="flex flex-row gap-1.5">
        <Button size="sm" variant="primary" disabled={busy} onClick={submit}>{busy ? `${action}…` : action}</Button>
      </div>
      {error && <ErrorNote>{error}</ErrorNote>}
    </div>
  );
}
