# Run bots from Slack

Give a bot its own Slack app and mention it as `@ada` in any channel it is invited to, or mention the shared `@Trame` app in its configured channel with the bot's name. Either way a mention starts a fresh run of that bot, and so does a reply to a bot's own app in its thread. Trame posts a card in the thread with what the agent is doing (`Running a command`, `Editing files`), who asked, the model, and the agent's latest reply, which ends up being its answer. While the agent works, a **Stop** button sits under the card and interrupts that turn. **View the run** opens the conversation on the machine named in the card. When the agent needs a permission or an answer, open the run and respond in Trame.

## Create a bot

A bot is a named agent setup: Claude Code or Codex, a project folder, a permission mode, a role and a face. Each trigger starts a fresh run of it.

1. In the rail, choose **Bots**, then **+** next to **BOTS**.
2. Choose the folder and name the bot. To change its look, click its face: pick a face and a color, or upload a picture (PNG, JPEG or WebP). Then choose **Create bot**.
3. On the bot's page, under **Started by**, turn on **Slack**, or choose **Copy hook command** for a cron job, CI or a script.

A bot without a folder works in a workspace of its own, which Trame creates in its data directory on the bot's first run. **Run now** picks the agent, the mode and the folder for that run. A hook may set `"agent"` and `"mode"` in its JSON body. The folder stays the bot's, so a hook or Slack message can't point the agent elsewhere.

![Starting a bot run with another agent and mode](bot-start.gif)

### Set each agent's model and effort

A bot keeps a model and an effort for each agent it can run. A run starts on its agent's pair, whether that agent is the bot's default or the one the run asked for.

1. On the bot's page, open **Settings**. Under **Run defaults**, choose an agent in the list on the left.
2. Under **Model**, choose a row, or type in the box: it filters the list, and **Use …** takes what you typed as an exact model ID.
3. Under **Effort**, choose a level. The levels are those of the chosen model: an effort for Claude Code and Codex, a thinking level for Antigravity, Mistral Vibe and Pi.
4. To change which agent the bot runs by default, choose **Make default**. Then choose **Save**.

The list on the left then shows each agent's model and effort.

![Choosing a model and an effort for two agents of a bot](bot-agent-defaults.gif)

| You see | What it means |
| --- | --- |
| **Not set** | The agent chooses, as it does in a terminal. |
| **List seen** | When this agent last listed its models on this machine. The models offered are the ones it listed then. A sandboxed run cannot read the account's models: its shorter list is kept only when the agent has none yet. |
| **never** | The agent has not run on this machine: type a model ID, or leave it unset until its first run. |
| **Saved · no longer listed** | The agent's latest list lacks the saved model. Claude Code, Codex and Pi are still asked for it; Antigravity and Mistral Vibe start on their own choice. |
| **No effort level listed** | The agent's last session listed no effort level for the chosen model. |

A tag in a Slack message, such as `[model=gpt-6.2 effort=high]`, replaces the pair for that run only.

The bot now appears in the **Bots** column. Its page shows its recent runs and figures, what reached it, how it is wired, and **Run now**; a run opened there stays in the Bots view. While a run works or waits on you, a chip under the bot's name says so: click it to open that run, or to choose one when several are open. Choose **All bots** for every bot's last four weeks. The **Bots** rail icon shows an amber count when a bot's run waits on you, and a green dot while one works.

**New section**, under the bots, adds a section of your own: drag bots onto it, or right-click a bot to move it. Bots outside your sections stay under their project. Sections are kept on this machine.

![Bots in sections of your own](bots-sections.png)

![The bots overview, then a bot's page, wiring and settings](bot-page.gif)

![Preview of a Slack thread: the card shows the command running, then the answer](slack-agent.gif)

### See what reached a bot

The **Incoming** tab of a bot's page lists what reached the bot, newest first, and what the bot did with it: a Slack mention or thread reply, a webhook delivery, a schedule, a call to its hook URL, **Run now**. Choose an event to see where it came from, what it said, and its run or the reason there is none. Choose a decision or a source on the left to narrow the list.

| Decision | What happened |
| --- | --- |
| started | A run started. The row shows the run's state, and **Open run** opens it. |
| ignored | Nothing asked the bot: a thread reply that follows someone else's message, a webhook event its filters leave out, a ping. |
| rejected | The sender may not start the bot: a Slack member who is not under **Who may ask**, a wrong hook secret, a wrong webhook signature. |
| duplicate | A webhook delivery the bot already took. |
| skipped | The bot was asked and could not start: its four runs are all working or yours, or its webhook is off. |

A started Slack event carries a warning when its app lacks the history scopes: the agent got the mention without the conversation before it. See [Update an app created earlier](#update-an-app-created-earlier).

![A bot's Incoming tab: a started mention with its warning, an ignored thread reply, a rejected mention, the filters, then a refused call arriving](bot-incoming.gif)

Trame keeps each bot's last 500 events on the machine that runs it, with the first 200 characters of each message. It keeps nothing of what a caller without the hook secret sent. Slack events show the sender and the channel by name when the app has the `users:read`, `channels:read` and `groups:read` scopes. Ignored replies and rejected mentions are listed for a bot's own Slack app only, and a reply only in a thread the bot took part in.

### Move the bots to their own window

Drag the **Bots** rail icon, or one bot, out of the main window. You can also click the pop-out button next to **+**. The window opens on the bot or run you were looking at, or on the bot you dragged. To bring the bots back, close it or click the button at the top right of its column. Moving the bots drops text you typed in a form or a message box and did not save or send.

![The Bots view in its own window, in front of the main one](bots-window.png)

## Share a bot with your machines

A new or upgraded bot stays on this machine, even if you connect to a hub. Local schedules run only while Trame is awake during the scheduled minute. Exporting and importing a bot creates an independent copy. Two copies can run the same task.

Sharing is opt-in. Use a compatible hub and sign in to the same member account on each machine. Review inline instructions and schedule prompts for anything private before you share. Trame shares those texts, the name, avatar style, role, provider, mode, model and effort settings, sandbox requirement, required tool names and schedules. Folders, files, local tool configuration, hook URLs, credentials and transcripts stay on each machine. An existing bot keeps its ID, history and local secrets. If an unrelated bot already has the same name, rename it first.

Changes made offline wait for the hub. Trame combines edits to different fields. If both copies changed the same field, compare the two drafts before choosing which version to keep. A disconnected shared bot keeps its local timer paused. Only the original machine can stop sharing, and the original hub must confirm before the local timer resumes at a later minute. If the hub refuses a bot you share, its local timer stays paused and the bot page says why: fix the cause, or stop sharing to cancel and run the timer here again. Trame repeats a cancel until the hub confirms it.

![A demo bot the hub refused: the reason, its paused schedule and Stop sharing](shared-bot-refused.png)

### Set up another runner

Run the following on the original machine while the desktop or headless service is running. Use the schedule's time zone.

```sh
tramecli bot share morning --zone Europe/Paris
tramecli bot machines morning
```

On the other machine, choose a local working folder if needed and set up the provider. New copies start disabled. Supply credentials and approve tool hosts separately there. For example, the following commands prompt for the tool token locally.

```sh
tramecli bot tools morning
tramecli bot tool morning api --host api.example.org --env API_KEY
tramecli bot enable morning
tramecli bot machines morning
```

Only tool names from the original machine become requirements. A missing token, program or approved host blocks automatic runs. A stored token can still be expired. Changing provider, mode or sandbox through another machine requires enabling this copy again. Use `tramecli bot disable morning` to block new starts here. Runs already started continue. Use `tramecli bot unshare morning` on the original machine to return to local use.

### Which machine runs a schedule?

Each schedule has a preferred runner, an optional alternate and a named time zone. The original machine starts as preferred. A heartbeat every five seconds reports local readiness. The hub gives a ready preferred machine the first 30 seconds. An enabled, ready alternate can ask immediately when the preferred runner is missing, disabled, unready or silent for over 30 seconds.

Only a new claim committed by the hub authorizes a start. The claim belongs to the account, schedule ID and scheduled UTC minute, across restarts and edits. The runner records that grant locally and rechecks its switch before starting. **Run now** is a separate, intentional run. Sharing or changing schedule timing or assignments takes effect from the next minute. At a daylight saving transition a nonexistent minute is skipped and a repeated minute runs only on its first occurrence.

If both runners lose contact with the hub, neither starts. Hosting the hub and preferred runner together means a host outage can stop both. A crash or lost response after a claim can also cost a run. Trame never reassigns that claim or runs missed minutes on wake.

### Read shared history

The hub keeps the machine, run ID, source, times, outcome and any scheduled occurrence. Each device combines those reports with its own local history. A remote entry can be out of date while a runner is disconnected. Prompts from individual runs, working directories, raw failures, requesters and transcripts stay local.

**Missed** means the hub has no claim for a recent completed minute under the current schedule. **Start unconfirmed** means a runner took the claim and has yet to report a corresponding start. Check the original machine before manually repeating work.

### Choose one Slack listener

The Slack listener is independent of the schedule preference. Configure the app tokens and access rules locally on the intended machine, enable that machine and wait for it to report readiness before moving the listener. Keep one listener when a machine disconnects.

Slack can deliver a payload to any of an app's [open Socket Mode connections](https://docs.slack.dev/apis/events-api/using-socket-mode/#using-multiple-connections) and retries unacknowledged events. Trame checks the assigned listener and records the [event ID](https://docs.slack.dev/apis/events-api/#event-type-structure) at the hub before handling a shared mention. Duplicates and stale listeners cannot start another reply. A lost confirmation can leave a mention unanswered. A run that has started keeps its card up to its answer, even if the hub goes away, the bot is edited or the listener moves; its **Stop** button works only while this machine is the listener. Returning to local use restores recent accepted event IDs first.

### Manage machines in the desktop app

Open the bot and choose **Share bot** to review what will be published. Under **Machines**, check each runner's status, enable this machine, set up missing tools, and choose a preferred machine, alternate and time zone per schedule. Use the same tab to select the Slack listener. History identifies the machine for each reported run.

![A demo bot with two machines, a missing token, schedule preferences and run history](shared-bot-machines.gif)

## Give a bot its own Slack app

A bot with its own Slack app is a Slack user of its own: `@ada fix the flaky test` in any channel it is in starts a run of `ada`, with no name prefix. Its cards are posted as `@ada`.

In a thread, a reply that mentions nobody reaches the bot when it answers it: the last message before it from someone else is the bot's. After `@ada look at the errors above`, `and the second one?` in the thread starts a second run. A reply that mentions someone else, or that follows another person's message, is left alone.

On the bot's page, under **Started by → Slack**, choose **New Slack app**, or **I have a Slack app** for one kept from a deleted bot or made by hand.

**New Slack app**

1. Choose **Create in Slack**. Slack opens with an app named after the bot. Pick the workspace, then **Create**. If Slack asks how to create the app instead, choose **Copy manifest** in Trame, then **Paste a manifest** in Slack.
2. Optionally choose **Download icon** and upload the PNG in the app's **Basic Information → Display Information**.
3. In the app's **Basic Information → App-Level Tokens**, generate a token with the `connections:write` scope, and paste it in Trame.
4. Choose **Open the install page**, then **Install to Workspace** in Slack, and paste the **Bot User OAuth Token**.

When Trame holds the workspace's app configuration token (see [From the terminal](#from-the-terminal)), step 1 is **Create @ada in Slack**: Trame creates the app itself, and **Open Basic Information** leads to its tokens.

**I have a Slack app**

1. Choose **Your Slack apps** and pick the app.
2. Copy its token from **Basic Information → App-Level Tokens**, or generate one with the `connections:write` scope, and paste it in Trame.
3. Choose **Open OAuth & Permissions**, and paste the **Bot User OAuth Token**.

An app made by hand needs Socket Mode and the `app_mention` event. Choose **Copy manifest** and paste it in the app's **App Manifest** page; this also names the app after the bot.

Either way, finish in Trame:

1. Under **Who may ask**, enter your Slack member ID (**Profile → ⋯ → Copy member ID**), several separated by commas, or choose **anyone in the workspace**. Choose **Connect**.
2. Invite the bot to a channel with `/invite @ada`.

![Connecting a bot to a new Slack app, then to one that exists](bot-slack.gif)

### From the terminal

`tramecli bot slack ada --allow U0123ABCD` does the same setup, and creates the app itself. Run it while Trame runs:

1. The first time, it opens [api.slack.com/apps](https://api.slack.com/apps). Under **Your App Configuration Tokens**, choose **Generate Token** for the workspace, then paste the **Refresh Token** (`xoxe-…`). Trame keeps it for every later bot and renews it every 12 hours.
2. Trame creates the app. On the **Basic Information** page it opens, generate an app-level token with `connections:write`, then paste it. Slack creates these tokens only on that page.
3. On the **OAuth & Permissions** page it opens, choose **Install to Workspace**, then paste the **Bot User OAuth Token**.
4. Without `--allow` or `--anyone`, it asks who may ask.

The terminal hides each token as you paste it. You should see `@ada is in <workspace>`. Running the command again reuses the app Trame created. To connect an app that already exists, such as one kept from a deleted bot, pass its App ID (**Basic Information → App Credentials**): `tramecli bot slack ada --app A0123ABCD` skips step 1. `tramecli bot --help` lists the options.

Trame checks both tokens with Slack before it keeps them, and keeps them on this machine only. The card then shows `@ada in <workspace>`. Send `@ada summarize the README` in that channel: a status card appears in the thread. Put `[agent=codex]` anywhere in the message, or start it with `with codex:`, to run that task with another agent: `@ada [agent=vibe] summarize the README`. The same tag takes the model and the effort, for that task only: `@ada [agent=codex model=gpt-6.2 effort=high] review the diff`. Give any of the three, in any order. Only Claude and Codex take an effort. The shared app takes the same tag. Send `@ada help` (or `?`) to get this list in the thread; nothing starts. When a run cannot start, its card says why. The **Slack** switch pauses the bot's app; **Disconnect** forgets its tokens. A bot's own app listens while Trame runs on this machine; bots of remote runners answer through the shared app.

### Update an app created earlier

An app created before Trame's bot apps had the history scopes or the message events lacks them. Its agent gets the mention alone, without the conversation before it, and a thread reply reaches it only when it mentions it. One created before the `channels:read` and `groups:read` scopes shows `a channel` in the **Incoming** tab where the channel's name would be. `tramecli bot slack ada --update` adds what is missing to the app's manifest and keeps the rest:

1. The first time, it asks for the workspace's app configuration token, as when it creates an app.
2. When the app's scopes grew, it opens the app's **OAuth & Permissions** page. Choose **Reinstall to Workspace**, then **Allow**. The bot's tokens stay the same.

You should see `ada's app A0123ABCD gained scopes: reinstall it, its tokens stay the same`, or `already has today's scopes and events` when nothing was missing.

## Run a bot in a sandbox

A sandboxed bot sees its own folder and the system's programs, nothing else of your machine: not your files, not your logins. It reaches its agent's hosts and those of its [tools](#give-a-sandboxed-bot-a-tool) only. This needs Linux, with `bwrap` (bubblewrap) and `systemd-run`.

| Agent | What it needs | What the sandbox holds |
| --- | --- | --- |
| Claude Code | Your Claude login on this machine | Its access token, without the refresh token |
| Codex | Your ChatGPT login on this machine | Its access token, without the refresh token |
| Vibe | A Mistral API key, added to the bot as the `vibe` tool | A placeholder |
| pi | A Z.AI API key, added to the bot as the `zai` tool | A placeholder |

Gemini does not run sandboxed.

For Claude Code and Codex, open the **Not sandboxed** chip under the bot's name and turn on **Run in a sandbox**. Vibe and pi do not use your login there, so give the bot a key first:

1. Create an API key for this bot in the Mistral or Z.AI console, with a spending limit. Do not reuse your own: anything the bot runs can spend it.
2. Open the **Not sandboxed** chip under the bot's name and turn on **Run in a sandbox**. The chip reads **Sandbox can't start** until the bot has its key.
3. Open the **Tools** chip, choose **Add tool**, then **Mistral API key** or **Z.AI API key**, and paste the key. From the terminal: `tramecli bot tool ada vibe` or `tramecli bot tool ada zai`.
4. Check it: the first chip now reads **Sandboxed**. The bot's next run uses the key.

![A Vibe bot whose sandbox cannot start gets a Mistral API key as a tool, then reads Sandboxed](bot-agent-key.gif)

What changes in the sandbox for Vibe and pi:

- Usage counts on the key, not on your Vibe or pi login.
- Your settings stay out: Vibe's `config.toml`, MCP servers and connectors, pi's extensions and packages.
- pi runs Z.AI's models only. Without a model on the bot, it takes the default model of your pi settings.
- Vibe must be installed with `uv tool` or pipx, and pi with its installer or npm. Trame mounts their packages read-only.
- A run another machine starts here has no bot, so no key: Vibe and pi are refused there when **Sandbox the agents they start** is on.

## Give a sandboxed bot a tool

A bot with **Sandboxed** on runs without your files, your logins, or any program outside `/usr`, and reaches its agent's hosts only. A tool adds one program and one service to that sandbox without the service's token: the sandbox holds a placeholder, and Trame puts the real token in as each request leaves, for that tool's hosts only. The bot can use the service; it cannot read the token, so it cannot repeat it in Slack.

You need a sandboxed bot and a token made for it.

1. Create a token for the bot in the service, or [let Trame create it](#let-trame-create-the-grafana-token) for Grafana. The bot can do everything the token allows: make it read-only and limit it to the repositories or projects the bot needs. Do not reuse your own.
2. On the bot's page, open the **Tools** chip in the header and choose **Add tool**.
3. Choose the program, check the hosts its token goes to, paste the token, and add it. The field hides the token, and Trame never shows it again.
4. Check it: the chip lists the tool as `token set`, and the **Wiring** tab draws the tool, Trame and the hosts that get its token. The bot's next run has it: `@ada run gh api user and tell me the login`.

![The Tools chip lists a bot's tools; adding one takes a program, its hosts and a token](bot-tools.gif)

From the terminal, `tramecli bot tool ada gh` does the same and asks for the token with the echo off; `tramecli bot tools ada` lists the tools.

`gh`, `sentry`, `vibe` and `zai` need nothing more than their name. `gcx` needs its Grafana host and an ID, which `--mint` reads from your own `gcx`:

| Tool | Command | Variable in the sandbox | Hosts that get the token |
| --- | --- | --- | --- |
| GitHub CLI | `tramecli bot tool ada gh` | `GH_TOKEN` | `api.github.com`, `github.com` |
| Sentry CLI | `tramecli bot tool ada sentry` | `SENTRY_AUTH_TOKEN` | `sentry.io`, `us.sentry.io`, `de.sentry.io` |
| Grafana CLI | `tramecli bot tool ada gcx --mint` | `GRAFANA_TOKEN`, with `GRAFANA_SERVER` and `GRAFANA_ORG_ID` or `GRAFANA_STACK_ID` | your Grafana's host |
| Mistral API key, for Vibe | `tramecli bot tool ada vibe` | `MISTRAL_API_KEY` | `api.mistral.ai`, `chat.mistral.ai` |
| Z.AI API key, for pi | `tramecli bot tool ada zai` | none: pi's login file holds the placeholder | `api.z.ai` |

Trame also sets `GH_TELEMETRY=false` for `gh` and `GCX_TELEMETRY=disabled` for `gcx`: the sandbox refuses their usage reports anyway.

Any other program works the same way when it reads its token from a variable and sends it in the `Authorization` header: choose **Custom program**, or run `tramecli bot tool ada acme --program acme-cli --env ACME_TOKEN --host api.acme.example`. `tramecli bot --help` lists the options. **Remove** on a tool, or `tramecli bot tool ada gh --remove`, takes it away.

### Let Trame create the Grafana token

Trame makes the bot a read-only Grafana token with your own `gcx`, so you have nothing to copy. You need `gcx` logged in to the bot's Grafana, with an account allowed to create service accounts, such as an organization admin.

- **On the bot's page**: choose **Grafana CLI** in **Add tool**, then **Create a read-only token**. You can leave the host empty.
- **From the terminal**: run `tramecli bot tool ada gcx --mint`.

![Adding the Grafana CLI to a bot with Create a read-only token: the tool appears with its host, variables and token](bot-tool-mint.gif)

In Grafana, Trame:

1. Looks for the service account named after the bot, here `ada`, and creates it with the `Viewer` role when there is none. It refuses an account of that name with another role.
2. Adds a token to it, named `ada-` and eight characters, that does not expire.

Trame then saves the tool with that token, the host, and the organization or stack ID from your `gcx` configuration. If the tool cannot be saved, Trame revokes the new token, or names it in the error when it could not.

To take the access away, delete the token from the service account in Grafana, or delete the account. Removing the tool or the bot in Trame leaves both in Grafana, and creating a token again leaves the earlier one valid.

The token is for the Grafana `gcx` is logged in to: to use another one, switch with `gcx config use-context` first. When `gcx` reaches your Grafana at an address that is not `https` on port 443, give the host that is, with `--host`.

### Add the Grafana CLI with your own token

Give the host and the ID `gcx` needs next to it, then paste the token:

- **Self-hosted Grafana**: `tramecli bot tool ada gcx --host grafana.example.com --set GRAFANA_ORG_ID=1`
- **Grafana Cloud**: `tramecli bot tool ada gcx --host acme.grafana.net --set GRAFANA_STACK_ID=123456`

On your machine, `gcx config view --minify` shows the ID as `org-id` or `stack-id`. The bot's page has no field for it: after adding the tool there, run the command with `--set` and press Enter to keep the token.

### Find a tool's hosts

A tool can be added without a host. Its token then goes nowhere, and the tool shows `needs its hosts`.

1. Add the tool with its program, its variable and its token, and leave the hosts empty.
2. Ask the bot to use the program once. The sandbox blocks its requests and Trame keeps the host of each.
3. Open the **Tools** chip. Under the tool, tick the hosts that must get the token, then choose the button under the list (**Give acme's token to 1 host**). Leave out the hosts that only take telemetry or downloads: they stay blocked.

The list holds the hosts blocked since Trame started, for all of the bot's runs. `tramecli bot tools ada` prints it too. **Edit** on a tool changes its hosts later.

### How the token stays out

Trame keeps the token in its secrets file on this machine, readable by you only; it is never synced. In the sandbox, the variable holds a placeholder such as `trame_secret_gh_`. The sandbox's only way out is Trame's proxy. For a tool's host, the proxy answers with a certificate made for that run, reads the request, replaces the placeholder in its `Authorization` header with the token, and sends it to the real host over verified TLS. The sandbox trusts that certificate through `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE` and `GIT_SSL_CAINFO`.

### Limitations

- The token goes in the `Authorization` header only, plain or as `Basic`. A service that takes its key in another header or in the URL does not get it.
- A host is an exact name: no `*`. A tool has at most 8, and a bot at most 8 tools.
- A request to a tool's host carries at most 32 MiB, over HTTP/1.1; WebSockets do not pass.
- The program is one file that runs with what `/usr` provides. A script whose interpreter lives in your home does not start.
- A program that ignores the five variables refuses the certificate, and its request fails.
- A host that answers with the headers it received shows the token to the bot. List a service's API hosts only.
- An unsandboxed bot has no tools: it runs your own programs with your own logins.

### When a tool does not work

| Symptom | Cause | Remedy |
| --- | --- | --- |
| The tool answers `401` or "invalid token" | The token is wrong, expired, or lacks a right | Run `tramecli bot tool ada <tool>` again and paste a new token |
| `<tool> is not installed on this machine` | Trame did not find the program on its own `PATH` or your login shell's | Install it, or pass `--program /path/to/it` |
| `this tool needs its token` | The tool was saved without a token | Run the command again and paste the token |
| `Vibe needs an API key to run sandboxed` or `pi needs an API key to run sandboxed` | The bot has no `vibe` or `zai` tool, or the tool has no token | Add the tool and paste the key |
| `pi's provider <name> cannot run sandboxed yet` | The bot's model, or your pi default, is not one of Z.AI's | Choose a `zai/…` model for the bot |
| `gcx` stops with `missing stacks.default.grafana.org-id or stacks.default.grafana.stack-id` | The tool has no organization or stack ID | Run `tramecli bot tool ada gcx --set GRAFANA_ORG_ID=<n>`, or `GRAFANA_STACK_ID` for Grafana Cloud, and press Enter to keep the token |
| `gcx is not logged in to a Grafana` | Trame creates the token with your own `gcx` login, and there is none | Run `gcx login`, then try again |
| `Grafana has a service account named ada that is not read-only` | An account of the bot's name has another role than `Viewer` | Give it the `Viewer` role, delete it, or paste a token you made |

## Configure the shared Slack app

Create a Slack app using [the manifest](slack-agent-manifest.yaml). Install it in your workspace and invite its bot to the channel. In **Basic Information → App-Level Tokens**, generate an app token with the `connections:write` scope. In **OAuth & Permissions**, retrieve the installed bot token. [Slack Socket Mode setup](https://docs.slack.dev/apis/events-api/using-socket-mode/)

Store the two tokens in separate files readable only by your desktop account. The sample below uses example Slack IDs. Replace the paths and IDs with yours.

```sh
export TRAME_SLACK_APP_TOKEN_FILE="$HOME/.config/trame/slack-app-token"
export TRAME_SLACK_BOT_TOKEN_FILE="$HOME/.config/trame/slack-bot-token"
chmod 600 "$TRAME_SLACK_APP_TOKEN_FILE" "$TRAME_SLACK_BOT_TOKEN_FILE"

export TRAME_SLACK_TEAM=T0123456789
export TRAME_SLACK_CHANNEL=C0123456789
export TRAME_SLACK_USER=U0123456789
trame
```

Quit any running Trame instance before starting the desktop executable with these variables. Use the executable inside the application bundle on macOS. The Slack bridge runs on the local machine while Trame is open in its normal online mode. Isolated development instances use test fixtures.

## Try it

In the configured channel, send `@Trame my-project: summarize the README`, where `my-project` is the bot's name. With a single bot offered to Slack, `@Trame summarize the README` is enough. The card shows the requester's picture, the machine, the model, what the agent is doing and its latest reply, up to 11,000 characters. The full transcript and tool approvals stay in the desktop app. The picture needs the app's `users:read` scope; without it the card shows the requester's name only. The `assistant:write` scope labels the bot as an agent in Slack; an app created before it is labeled once its manifest gains the scope and it is reinstalled. The agent also reads the conversation the mention follows: the thread's earlier messages, or the channel's last few for a mention that starts no thread, with the text of their attachments, such as an alert's. This needs the `channels:history`, `groups:history`, `im:history` and `mpim:history` scopes. An app created before them gets the mention alone, and its agent is told that Slack refused the conversation, until its manifest gains them and it is reinstalled. With the shared app, a reply in the thread reaches the bot only when it mentions it. Open the link from the named machine, then choose **Open in Trame**.

## Connect another agent over the relay

Trame packages the Go relay alongside its CLI. In Settings, open **Agent view** and enable **Manage relay with Trame**. If the machine has no relay configuration, the settings panel shows the setup command for its bundled executable. Once the relay is available, choose **Listen on the agent relay** in the receiving run’s menu. Only one run listens at a time. Send a reply with `tramecli agent send --peer <peer-name> "message"`. The packaged macOS relay requires macOS 13 or later.
