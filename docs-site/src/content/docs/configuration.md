---
title: Configuration & secrets
description: Where Trame stores configuration and credentials, and how to export and import portable config bundles.
---

Trame keeps portable preferences separate from machine-local credentials. Settings, board rules, and bots (with their avatars and own-workspace files) export as a single secret-free JSON bundle, while tokens stay on disk in `~/.config/trame/secrets.json`.

## File layout

| File or store | Default location | Mode | Contents |
| --- | --- | --- | --- |
| Portable settings | `~/.local/share/trame/settings.json` | `0600` | UI preferences, hub URL, report folders, allowed hosts, board views, plugin settings |
| Machine-local secrets | `~/.config/trame/secrets.json` | `0600` | `hubApiToken`, bot webhook secrets, bot Slack tokens, Slack workspace config tokens |
| CLI connector secrets | `~/.config/trame/connectors.env` | `0600` | Telegram and connector credentials used by `tramecli connector` |
| Local Postgres | `~/.local/share/trame/postgres` | `0700` | `status_rules` (synced), `agent_bots`, `agent_bot_images`, Slack metadata (local) |
| Bot workspaces | `~/.local/share/trame/bots/<bot-id>/` | `0700` | Working directory for bots with no custom folder (`cwd` empty) |

`XDG_DATA_HOME` overrides `~/.local/share` and `XDG_CONFIG_HOME` overrides `~/.config`.

## Local secrets

Machine-local credentials live in `~/.config/trame/secrets.json` (parent directory `0700`, atomic writes at `0600`):

- `hubApiToken` — device bearer token for the sync hub (`TRACKER_HUB_API_TOKEN` env var overrides when unset).
- `bots.<bot-name>.hook` — webhook secret presented in `x-trame-hook` to trigger a bot.
- `bots.<bot-name>.webhooks.<webhook-name>` — signing secret (`X-Hub-Signature-256`, `X-Gitlab-Token`, or `x-trame-hook`) for a bot's [named webhook](../bot-webhooks/).
- `bots.<bot-name>.slack.{appToken, botToken}` — Socket Mode (`xapp-…`) and Bot User (`xoxb-…`) tokens for a bot's own Slack app.
- `slackConfig.<team-id>.{refreshToken, accessToken}` — rotating Slack app-configuration tokens (`xoxe-…`).

Override the path with `TRAME_SECRETS_FILE`. In isolated or demo runs (`TRAME_ISOLATED=1`, `TRAME_DEMO=1`, or debug builds), Trame stores secrets at `<root>/secrets.json` inside the isolated root so test instances never read or rotate real credentials.

On startup, Trame automatically migrates legacy tokens out of `settings.json` (`hubApiToken`) and local Postgres columns (`agent_bots.hook`, `agent_bot_slack`, `agent_slack_config`) into `secrets.json` and clears the old locations.

## Export and import

### From the app

- **Full config**: open **Settings › About Trame › Configuration backup** and choose **Export config** or **Import config…**.
- **Single bot**: open a bot's **Settings** tab and click **Export** to save `<name>.bot.json`.
- **Import bots**: click **Import…** on the **Bots** overview screen.

### From `tramecli`

Requires a running Trame app (local port file, or pass `--url http://127.0.0.1:<port>` to target another instance such as a dev build).

```bash
# Export full config (settings, board rules, bots + avatars + own workspaces)
tramecli config export trame-config.json

# Preview an import without writing anything
tramecli config import trame-config.json --dry-run

# Apply the import (merges bots and rules by name)
tramecli config import trame-config.json

# Promote a single bot from a dev instance straight into the real app
tramecli bot export bot-creator --url http://127.0.0.1:41234 | tramecli bot import
```

Useful flags:

| Flag | Commands | Effect |
| --- | --- | --- |
| `--scope <list>` | `config export` | Comma-separated subset of `settings`, `rules`, `bots` (default: all three) |
| `--bot <name>` | `config export`, `config import`, `bot import` | Restrict export or import to one bot |
| `--dry-run` | `config import`, `bot import` | Validate and report planned changes without modifying files or Postgres |
| `--replace` | `config import`, `bot import` | Remove extra files from imported bot workspaces (skips `.git`) |
| `--url <base>` | all | Target a specific local Trame instance instead of the default port file |
| `--json` | `config import`, `bot import` | Print the raw JSON import report |

### HTTP API

Both endpoints are local-only (not exposed on the sync hub) and require the app token in `x-trame-term` or `?token=…` (from `GET /api/term/token`).

- `GET /api/config/export` — query parameters: `scope` (`settings,rules,bots`), `bot` (bot UUID or slug name; omits `settings` and `rules`).
- `POST /api/config/import` — JSON body up to 20 MiB; query parameters: `dryRun=1`, `replace=1`, `bot=<name>`.

## Bundle format

Exports produce a versioned JSON object (`version: 1`) containing zero secrets:

```json
{
  "version": 1,
  "exportedAt": "2026-12-19T15:10:00Z",
  "settings": {
    "terminalLimit": 48,
    "boardViews": [{ "name": "Active", "q": "status:in_progress", "group": "project" }]
  },
  "rules": [
    { "name": "WIP limit", "definition": { "count": "status:in_progress", "limit": 3 } }
  ],
  "bots": [
    {
      "name": "bot-creator",
      "provider": "agy",
      "model": "gemini-4-neon-high",
      "effort": null,
      "agentDefaults": { "codex": { "model": "gpt-6.2", "effort": "high" } },
      "cwd": null,
      "role": "Creates other bots in Trame",
      "instructions": "Ask for slug, provider, folder, and concise rules before emitting a bundle.",
      "projectName": "Trame",
      "slackConfig": {
        "teamId": "T01234567",
        "teamName": "Workspace",
        "appId": "A01234567",
        "allowed": ["U01234567"],
        "anyone": false
      },
      "avatar": { "contentType": "image/png", "base64": "<BASE64>" },
      "workspace": {
        "CLAUDE.md": { "text": "# Instructions\n" }
      }
    }
  ]
}
```

- **Settings**: only keys on an explicit portable allowlist are exported or applied (`reportPaths`, `ignorePaths`, `starredPaths`, `htmlFilter`, `hubApi`, `linkBase`, `authorName`, `authorAvatar`, `agentPresence`, `terminalLimit`, `autoSuspendMinutes`, `agySandboxSkipPermissions`, `remoteControl`, `boardViews`, `embedHosts`, `artifactHosts`, `claudeAccounts`, `managedRelay`, `usageCommand`, `plugins`). Ephemeral caches and `hubApiToken` are never exported, and importing an empty `hubApi` never clears an existing `hubApiToken`.
- **Bots**: bots support `claude`, `codex`, `agy`, `vibe`, and `pi`. `model` and `effort` are those of the bot's `provider`; `agentDefaults` holds the other agents', by agent name, and is left out when none is set. `null` leaves the choice to the agent. Each bot's `project_id` exports as `projectName` and resolves case-insensitively to a local project page on import.
- **Workspaces**: exported only for bots using their own workspace (`cwd: null`). UTF-8 files serialize as `{"text": "…"}` and binary files as `{"base64": "…"}`. Symlinks and `.git`, `node_modules`, `target`, `.venv`, `__pycache__` directories are skipped. Caps: 2 MiB per file, 16 MiB total across the bundle, 500 files per bot.

## Import behavior & limitations

- **Merge by name**: re-importing updates matching rules and bots in place. Existing bot IDs, webhook secrets, and Slack connections are preserved. Because bot secrets in `secrets.json` are keyed by bot name, importing onto a machine that already holds `bots.<name>.hook` or `bots.<name>.slack` automatically re-attaches them without regenerating or re-pasting tokens; otherwise a fresh webhook secret is generated.
- **Slack app config (`slackConfig`)**: exports non-secret metadata (`teamId`, `teamName`, `appId`, `botUserId`, `botUserName`, `botSlackId`, `allowed`, `anyone`) without tokens. On import, `appId` is restored so `tramecli bot slack <name>` reuses the existing Slack app; if `secrets.json` has no tokens for that bot, a warning reminds you to connect them.
- **Missing folder (`cwd`)**: if an imported bot names a folder that does not exist on the target machine, Trame falls back to the bot's own workspace and returns a warning.
- **Missing project (`projectName`)**: if no matching project page exists, the bot is left unassigned and a warning is returned.
- **Sandbox mismatch**: if a bot requests `sandbox: true` on a host without `bwrap`/`systemd-run` or for a provider without sandbox support (`claude`, `codex`, `vibe` and `pi` run sandboxed), sandbox mode is disabled on import with a warning.
- **Workspace path safety**: imports reject absolute paths, `..` traversal, null bytes, and `.git/` entries with HTTP `400`.
- **What is not exported**: secrets (`secrets.json`, `connectors.env`), Slack OAuth/Socket tokens, bot run history (`agent_bot_runs`), and board data (cards, pages, databases — those sync through the hub).
