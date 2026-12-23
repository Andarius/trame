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
  createBotSlackApp,
  disconnectBotSlack,
  refreshBotSlack,
  sharedSlack,
  slackWorkspaces,
  updateBotSlack,
  usePoll,
} from "./bot-api.ts";
import { downloadBotIcon, Glyph, Switch } from "./bot-faces.tsx";
import { manifestOf, memberIds, tokenApp } from "./bot-stats.ts";
import { Button, ErrorNote, Field, SegToggle, TextInput } from "./bot-ui.tsx";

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
  const appPage = appPages(slack.appId ?? "");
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

// a new Slack app for the bot, or one that exists already
type Way = "new" | "existing";
const WAYS: { value: Way; label: string; id: string }[] = [
  { value: "new", label: "New Slack app", id: "bot-slack-new" },
  { value: "existing", label: "I have a Slack app", id: "bot-slack-existing" },
];
const APPS_PAGE = "https://api.slack.com/apps";
const appPages = (id: string) => `${APPS_PAGE}/${id}`;

// what an agent needs to walk the user through connecting the bot's own Slack app; the tokens stay with the user
const claudeSteps = (name: string, manifestUrl: string, way: Way) =>
  `Help me connect my Trame bot "${name}" to Slack as its own app, so people can write @${name} in a channel. Go one step at a time and wait for me after each.

${
    way === "new"
      ? `1. Have me open ${manifestUrl} , pick the workspace and click Create. If Slack asks how to create the app instead, have me choose Paste a manifest and paste the one Trame copies: bot ${name}, Slack, Copy manifest.
2. In the app's Basic Information, under App-Level Tokens, have me generate a token with the connections:write scope (it starts with xapp-).
3. Have me click Install to Workspace, then open OAuth & Permissions and find the Bot User OAuth Token (it starts with xoxb-).
4. Have me paste both tokens in Trame: bot ${name}, Slack. I choose who may ask there, then click Connect.`
      : `1. Have me open ${APPS_PAGE} and pick the app I already have.
2. In its Basic Information, under App-Level Tokens, have me copy its token, or generate one with the connections:write scope (it starts with xapp-).
3. Have me open OAuth & Permissions and find the Bot User OAuth Token (it starts with xoxb-); if there is none, Install to Workspace first.
4. Have me paste both tokens in Trame: bot ${name}, Slack, I have a Slack app. I choose who may ask there, then click Connect. If Trame says Slack refused the app token, or the bot never answers, the app lacks Socket Mode or the mention event: have me paste Trame's manifest (Copy manifest) in the app's App Manifest page.`
  }
5. Have me invite @${name} to a channel and mention it, to check it answers.

Never ask me to send you the tokens: I paste them into Trame myself.`;

const B = ({ children }: { children: ReactNode }) => <span className="font-semibold text-ink-soft">{children}</span>;
const Words = ({ children }: { children: ReactNode }) => <div className="flex flex-row flex-wrap items-baseline gap-x-1">{children}</div>;
const Row = ({ children }: { children: ReactNode }) => <div className="mt-1 flex flex-row flex-wrap items-center gap-1.5">{children}</div>;

function Step({ n, title, children }: { n: number; title?: string; children: ReactNode }) {
  return (
    <div className="flex flex-row gap-2">
      <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-chart-5/15 text-[10px] font-semibold text-chart-5">
        {n}
      </span>
      <div className="min-w-0 flex-1">
        {title && <div className="font-semibold text-ink">{title}</div>}
        {children}
      </div>
    </div>
  );
}

function Connect({ bot, slack, onChange }: { bot: Bot; slack: BotSlack; onChange: () => void }) {
  const [way, setWay] = useState<Way>("new");
  const [appToken, setAppToken] = useState("");
  const [botToken, setBotToken] = useState("");
  const [made, setMade] = useState<{ appId: string; created: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<"steps" | "manifest" | null>(null);
  // where Trame can create the app itself; none in most setups
  const { data: workspaces } = usePoll(slackWorkspaces, 60000, "slack-workspaces");
  const failed = (e: unknown) => setError(message(e));
  const copy = (what: "steps" | "manifest", text: string) =>
    navigator.clipboard.writeText(text).then(() => (setError(null), setCopied(what)), failed);
  const create = (team: string) => {
    setBusy(true);
    createBotSlackApp(bot.id, team).then((m) => (setError(null), setMade(m)), failed).finally(() => setBusy(false));
  };
  // the pasted token names its app; before that, the app Trame just made
  const app = tokenApp(appToken) ?? (way === "new" ? made?.appId ?? null : null);
  const copyManifest = (
    <Button id="bot-slack-manifest" size="sm" variant="ghost" onClick={() => void copy("manifest", manifestOf(slack.manifestUrl))}>
      {copied === "manifest" ? "Copied" : "Copy manifest"}
    </Button>
  );
  const byHand = (
    <>
      <Row>
        <Button size="sm" className="flex flex-row items-center gap-1" onClick={() => void openInBrowser(slack.manifestUrl)}>
          <Glyph name="slack" /> Create in Slack
        </Button>
        <span>pick the workspace, then Create</span>
      </Row>
      <Row>
        {copyManifest}
        <span className="min-w-0 flex-1">if Slack asks how to create it: Paste a manifest</span>
      </Row>
    </>
  );
  return (
    <>
      <SharedApp bot={bot} />
      <div className="mt-2.5 text-[12px] font-semibold text-ink">Connect @{bot.name} to Slack</div>
      <div className="mb-1.5">its own app: mention it in any channel, no name prefix</div>
      <div className="mb-2.5 flex flex-row flex-wrap items-center gap-1.5">
        <SegToggle options={WAYS} value={way} onChange={setWay} />
        <Button
          size="sm"
          className="flex flex-row items-center gap-1"
          title="paste them to Claude: it walks you through the steps"
          onClick={() => void copy("steps", claudeSteps(bot.name, slack.manifestUrl, way))}
        >
          <AgentIcon a={{ harness: "claude", icon: null }} size={12} />
          {copied === "steps" ? "Copied" : "Copy Claude instructions"}
        </Button>
      </div>
      <div className="flex flex-col gap-2.5">
        {way === "new"
          ? (
            <Step n={1} title="Create the app">
              {made
                ? <div className="mt-1 text-live">app {made.appId} {made.created ? "created" : "found"} in Slack</div>
                : workspaces?.map((w) => (
                  <Row key={w.team}>
                    <Button id={`bot-slack-create-${w.team}`} size="sm" className="flex flex-row items-center gap-1" disabled={busy} onClick={() => create(w.team)}>
                      <Glyph name="slack" /> {busy ? "Creating…" : `Create @${bot.name} in Slack`}
                    </Button>
                    <span>Trame creates it in {w.team}</span>
                  </Row>
                ))}
              {!made && (!workspaces?.length || error) && byHand}
              <Row>
                <Button
                  id="bot-slack-icon"
                  size="sm"
                  variant="ghost"
                  className="flex flex-row items-center gap-1"
                  onClick={() => void downloadBotIcon(bot).catch(failed)}
                >
                  <Glyph name="download" /> Download icon
                </Button>
                <span className="min-w-0 flex-1">upload it in Basic Information → Display Information</span>
              </Row>
            </Step>
          )
          : (
            <Step n={1} title="Open your app">
              <Row>
                <Button size="sm" onClick={() => void openInBrowser(APPS_PAGE)}>Your Slack apps ↗</Button>
                <span>pick the app</span>
              </Row>
              <Row>
                {copyManifest}
                <span className="min-w-0 flex-1">made by hand? paste it in its App Manifest</span>
              </Row>
            </Step>
          )}
        <Step n={2} title="App-level token">
          {way === "new"
            ? (
              <Words>
                <span>In</span><B>Basic Information</B><span>, generate an</span><B>App-Level Token</B><span>with the</span>
                <span className="font-mono">connections:write</span><span>scope</span>
              </Words>
            )
            : (
              <>
                <Words><span>Copy its</span><B>App-Level Token</B><span>from</span><B>Basic Information</B></Words>
                <Words><span>none yet: generate one with the</span><span className="font-mono">connections:write</span><span>scope</span></Words>
              </>
            )}
          {way === "new" && made && (
            <Row>
              <Button size="sm" onClick={() => void openInBrowser(`${appPages(made.appId)}/general`)}>Open Basic Information ↗</Button>
            </Row>
          )}
          <TextInput
            id="bot-slack-app-token"
            mono
            className="mt-1.5"
            type="password"
            autoComplete="off"
            placeholder="xapp-… app-level token"
            aria-label="app-level token"
            value={appToken}
            onChange={(e) => setAppToken(e.target.value)}
          />
        </Step>
        <Step n={3} title="Bot token">
          {way === "new"
            ? <Words><B>Install to Workspace</B><span>, then copy the</span><B>Bot User OAuth Token</B></Words>
            : <Words><span>Copy the</span><B>Bot User OAuth Token</B><span>from OAuth &amp; Permissions</span></Words>}
          <Row>
            <Button id="bot-slack-install" size="sm" disabled={!app} onClick={() => void openInBrowser(`${appPages(app ?? "")}/oauth`)}>
              {way === "new" ? "Open the install page ↗" : "Open OAuth & Permissions ↗"}
            </Button>
            {!app && <span>once the app-level token is pasted</span>}
          </Row>
          <TextInput
            id="bot-slack-bot-token"
            mono
            className="mt-1.5"
            type="password"
            autoComplete="off"
            placeholder="xoxb-… bot token"
            aria-label="bot token"
            value={botToken}
            onChange={(e) => setBotToken(e.target.value)}
          />
        </Step>
        <Step n={4}>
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
