tramecli bot — the bots of the running Trame app

  tramecli bot list [--json]            the bots: id, name, agent, whether Slack is connected
  tramecli bot share <bot> --zone <zone>
                                      share via your hub, e.g. --zone Europe/Paris
  tramecli bot machines <bot> [--json]  show where a shared bot is ready
  tramecli bot enable <bot>             enable it on this machine
  tramecli bot disable <bot>            prevent new starts on this machine
  tramecli bot unshare <bot>            return to local use on the original machine
  tramecli bot export <bot> [file] [--url <base>]
                                      export one bot (config, avatar, workspace; no secrets)
  tramecli bot import [file] [--bot <name>] [--dry-run] [--replace] [--url <base>]
                                      import bot(s) from a JSON bundle (or stdin)
  tramecli bot slack <bot> [--team <T…> | --app <A…>] [--allow <U…,U…> | --anyone]
                                      give the bot its own Slack app, from the terminal
  tramecli bot slack <bot> --update    give its Slack app today's scopes and events
  tramecli bot tool <bot> <name> [--host <h>]... [--env <VAR>]... [--set <K=V>]... [--program <path>]
                                      give the bot's sandbox a tool and its token
  tramecli bot tool <bot> gcx --mint [--host <h>]
                                      the same, with a read-only token Trame creates
  tramecli bot tool <bot> <name> --remove
                                      take it away
  tramecli bot tools <bot> [--json]    its tools: hosts, variables, program

`slack` walks the whole setup:

1. Trame creates the bot's Slack app from its manifest (name, description,
   colour, Socket Mode, mention scopes). This uses the workspace's app
   configuration token: the first time, it opens https://api.slack.com/apps and
   asks for the Refresh Token (`xoxe-…`) generated there. Trame keeps it and
   rotates it every 12 hours; `--team` picks the workspace when it holds several.
2. It opens the app's Basic Information page: generate an App-Level Token with
   `connections:write`, then paste it (`xapp-…`).
3. It opens the app's OAuth page: Install to Workspace, then paste the Bot User
   OAuth Token (`xoxb-…`).
4. It asks who may ask, unless `--allow` or `--anyone` says so.

Tokens are read with the terminal's echo off and never printed. Slack creates
app-level tokens only from its own page, so step 2 stays manual. `--allow`
lists the Slack member IDs who may ask the bot; `--anyone` lets anyone in the
workspace ask. Running it again reuses the app it created.

`--app` connects an app that already exists, such as one created on the bot's
page or kept from a bot that was deleted, and skips step 1. Its App ID is under
Basic Information → App Credentials, and in the app's URL.

`--update` is for a bot connected before Trame's bot apps gained a scope or an
event: an app without the history scopes gives its agent the mention alone,
and one without the message events misses a thread reply that does not mention
it. It adds what is missing to the app's manifest with the workspace's
configuration token, keeps the rest, and opens the OAuth page to reinstall the
app when its scopes grew. The bot's tokens stay the same.

`tool` asks for the token with the terminal's echo off (Enter keeps the one
stored). The sandbox holds a placeholder in the `--env` variables; Trame sends
the real token to the `--host` names only, each an exact name (no `*`). `--set`
adds a plain variable, and `--program` lets the sandbox run a program of this
machine. Without `--host`, the tool is kept and its token goes nowhere: `tools`
lists the hosts the sandbox blocked in the bot's runs, to add with `--host`.

`gh`, `sentry` and `gcx` have presets for the options left out:

  tramecli bot tool ada gh
  tramecli bot tool ada sentry
  tramecli bot tool ada gcx --host acme.grafana.net --set GRAFANA_ORG_ID=1

gcx needs its organization or stack next to the host: `--set GRAFANA_ORG_ID=<n>`
for a self-hosted Grafana, `--set GRAFANA_STACK_ID=<n>` for Grafana Cloud.
Without it, gcx stops with `missing stacks.default.grafana.org-id or
stacks.default.grafana.stack-id`. On an existing tool, `--set` replaces the plain
variables, except those its preset sets.

`--mint` creates gcx's token instead of asking for it, with your own gcx login,
which must be allowed to create service accounts:

  tramecli bot tool ada gcx --mint

It uses the Viewer service account named after the bot in the Grafana gcx is
logged in to, creates it the first time, and gives it a token that does not
expire. The host and the organization or stack come from gcx's config; `--host`
is for a Grafana gcx reaches at another address than https on port 443. Each
`--mint` adds a token. To revoke one, delete it from the service account in
Grafana, or delete the account to revoke them all.

A sandboxed bot on Vibe or pi runs on an API key instead of your login. Make a
key for the bot, then add it as a tool:

  tramecli bot tool ada vibe    Vibe: a Mistral API key
  tramecli bot tool ada zai     pi: a Z.AI API key, the one pi provider that
                                runs sandboxed
