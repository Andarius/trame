# Trame

**A desktop workspace for running coding agents in parallel without losing track of them.**
Start Claude Code, Codex, Antigravity, Mistral Vibe or Pi in Trame's terminals. Every session becomes a card on a
board, and the agents that need you rise to the top. Plans and notes live in pages your agents can read, write and
comment on. Close a session today and **Resume** it next week.

Local-first: everything runs and is stored on your machine, offline. A self-hosted hub syncs several machines, and it
is optional.

![Agents in Trame: a Claude session running outside is moved into a Trame tab](docs/move-into-trame.gif)

- **Agents**: every running agent in one sidebar, grouped by project, with what each is doing, which one is *waiting
  on you*, its forks, subagents and follow-ups. Tabs, split panes, pop-out windows.
  **Inbox** gathers requests, failed runs and unread replies; **Ctrl/⌘+Shift+K** finds any agent, folded groups
  included. In a conversation, click a command or filename in a reply to see its recorded result or edit.
- **Board**: sessions as cards in status columns × swimlanes (project, story); the columns are yours to define.
  `/trame-track` from any agent session files or updates its card.
- **Pages**: Markdown pages with todos, inline comment threads agents answer, decision blocks an agent asks you to
  fill in, sandboxed interactive HTML blocks, and read-only share links.
- **Databases**: Notion-style tables with sortable, filterable, groupable views.
- **Plugins**: opt-in native or WebAssembly plugins add panels, blocks and commands.
- **Bots**: named agent setups that [Slack, a hook or the app start](docs/slack-agent.md) in a project folder.

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/Andarius/trame/master/bin/quickstart.sh | bash
```

Installs the latest release (Linux x64: snap, deb or AppImage; macOS arm64: DMG) and the agent skills for Claude Code
and Codex. Read [the script](bin/quickstart.sh) first if you prefer, or grab a package from the
[releases page](https://github.com/Andarius/trame/releases). Then open Trame, start an agent from **New terminal**, and
run `/trame-track` in it. No server, account or hub needed.

[SECURITY.md](SECURITY.md#what-trame-touches-on-your-machine) lists what Trame writes outside the app. Trame is pre-1.0
and moves fast: bugs and ideas are welcome in [issues](https://github.com/Andarius/trame/issues/new/choose).

Quickstart options: `TRAME_DIR` (checkout location, default `~/trame`), `TRAME_APP=snap|deb|appimage|dmg|source`,
`TRAME_VERSION=v0.9.0` pins a release, `TRAME_TARGETS=claude|codex|none`, and `TRAME_SKILL_DIRS=~/.gemini/skills` for
any other agent CLI that reads an Agent Skills directory.

## Screens

Screens use demo data. An older full walkthrough: [GIF](docs/demo.gif) · [MP4](docs/demo.mp4).

| Agents — every running agent, the one waiting on you on top | Split panes, tabs and pop-out windows |
| :--- | :--- |
| [![agents sidebar](docs/agents-sidebar.png)](docs/agents-sidebar.png) | [![split panes](docs/terminals-split.gif)](docs/terminals-split.gif) |
| **Kanban board — status columns** | **Swimlanes — group by project, story or tag** |
| [![board](docs/board.png)](docs/board.png) | [![grouped board](docs/board-grouped.png)](docs/board-grouped.png) |
| **Session drawer — resume in Claude Code / Codex** | **Sortable list view** |
| [![drawer](docs/drawer.png)](docs/drawer.png) | [![list](docs/list.png)](docs/list.png) |
| **Pages — notes & docs next to the work** | **Databases — Notion-style tables** |
| [![page](docs/page.png)](docs/page.png) | [![database](docs/database.png)](docs/database.png) |
| **Agent presence — who is on which todo, live** | **…and which agent needs you** |
| [![agent presence](docs/presence.gif)](docs/presence.gif) | [![agent presence still](docs/presence.png)](docs/presence.png) |
| **Agents — choose where each section goes** | **Rank the same sections in a follow-up question** |
| [![Place sidebar sections](docs/agent-question-zones.png)](docs/agent-question-zones.png) | [![Rank sidebar sections](docs/agent-question-rank.png)](docs/agent-question-rank.png) |
| **Page activity — every linked agent's worklog, one timeline** | **Card activity — worklog + presence events** |
| [![page activity](docs/activity.png)](docs/activity.png) | [![card activity](docs/card-activity.png)](docs/card-activity.png) |
| **Decision fence — an agent's question, answered in the page** | **…the answer stays as marks** |
| [![decision fence](docs/decision.gif)](docs/decision.gif) | [![decision fence still](docs/decision.png)](docs/decision.png) |
| **Reminders — due todos flag late, and gather in the sidebar** | |
| [![reminders](docs/reminders.png)](docs/reminders.png) | |

## Setup

### 1. Wire session tracking

Sessions have their own tags, independent of story and specs-page tags. Use the
**Tags** picker in either the side panel or full-screen session view to add or
remove multiple tags, including labels such as `priority:P1`. Session tags appear
on board cards and list rows. The CLI/MCP writer contract below documents tag keys.

Agents talk to Trame through **`tramecli`**, one compiled binary that wraps the
writers (`track`, `page`, `comment`, `watch`, `list`) — its `--help` carries the
full agent contract, including the field-composition conventions:

```bash
tramecli --help          # commands overview
tramecli track --help    # the writer contract agents compose against
tramecli list            # open sessions grouped by story (--json for jq)
```

It ships in the snap (aliased to `tramecli` by `bin/snap-install-release.sh`) and as
a per-platform release asset. With the binary on PATH, install the agent docs from
it — no checkout needed:

```bash
tramecli setup                   # interactive target picker
tramecli setup --claude --codex --gemini  # non-interactive; --codex also covers Pi and Vibe
```

From a dev checkout, `just setup` compiles a fresh binary and runs its setup —
flags pass through, and any agent CLI that reads an Agent Skills directory works:
```bash
just setup --claude --codex --gemini
```

In Codex, use `$trame-track`, `$trame-track paused "note"`, or `$trame-track list`
for sessions, and `$trame-page` to create or comment on standalone Trame pages.
Codex exposes `CODEX_THREAD_ID`, so the session writer automatically links the card
to the current resumable session; no hook is needed.

In Claude Code the same skills land in `~/.claude/skills/`: `/trame-track` records the
current session as a card on the board — it reads the repo, branch, and a one-line note
from the conversation and writes through the native local API (syncing to the hub when
online, else queued in the outbox). From any repo: `/trame-track` to log the session, or
`/trame-track paused|blocked|done "note"` to set its status with a note. `trame-page` is
picked up automatically when you ask to save a document, note, or plan as a Trame page,
and `/trame-watch <page>` answers feedback on a page live from the session. (The docs
call the bare `tramecli`; setup links the binary into `~/.local/bin` when that name is
not already on PATH.)

For the card's **Resume** button to work, the writer needs the Claude session UUID — skills
can't see their own session id, so a `UserPromptSubmit` hook records it per-cwd into
`~/.local/share/trame/claude-sessions.json`. Register it in `~/.claude/settings.json`
(per machine):
```json
"hooks": {
  "UserPromptSubmit": [{ "matcher": "", "hooks": [{
    "type": "command",
    "command": "tramecli hook",
    "timeout": 5
  }] }]
}
```
`tramecli setup --presence` installs this hook with the presence hooks.
Without the hook `/trame-track` still works — the card just has no transcript link. Cards
imported from the app's Claude Code + Codex dialog carry the UUID as their id and never need it.

### 2. Page comments & the agent watcher

Any page block can hold a thread of inline comments. Agents leave review comments with the
`trame_add_comment` MCP tool or `tramecli comment` (identify the page by title, the
block by a unique text quote). `agent` is the id of the model actually writing — **Codex**
and **Claude** get a branded avatar, any other model id (`glm`, `gemini`, …) gets a generated
one — so the author is honest, not forced to a harness seat. Agent comments stay out of your
own author identity.

```bash
# an agent leaving a comment (JSON as arg or on stdin)
echo '{"page_title":"Release plan","block_text":"Ship the first release",
       "body":"Clarify the rollback criterion.","agent":"codex"}' | tramecli comment
```

Reply to an agent's comment in the UI and the **watcher** closes the loop: it marks your
reply *seen*, shows *"Claude is answering…"*, runs the thread's agent to compose an answer,
and posts it — with a `model · tokens · seconds` footer. Run it in its own terminal:

```bash
tramecli answer                     # answer any thread whose agent it can run
tramecli answer --cwd ~/Projects/some-repo  # let the agent read that repo when answering (read-only)
tramecli answer --agents claude     # only handle Claude threads
tramecli answer --once --dry-run    # one pass, print prompts without answering
```

The CLI runs read-only, but the thread text is attacker-controllable on a shared page and is
fed to a tool-capable agent: don't point `--cwd` at a repo holding secrets on shared/multi-user
pages — a crafted reply could coax the agent into leaking file contents into its answer.

It finds the running app via the port file, polls every 5s, processes one reply at a time,
and survives app restarts (backs off) and its own crashes (a stuck *answering…* self-heals).
Failures retry twice then park as *no answer* until you edit the reply — never a loop. The
agent CLIs must be installed and authenticated in that shell; each answer spends real tokens.
`codex` and `claude` are built in; **any other model** (`glm`, `gemini`, …) is answerable by
giving it a runner via `TRAME_WATCH_<AGENT>_CMD` — e.g. `TRAME_WATCH_GLM_CMD="glm -p {}"`
(the `{}` placeholder is replaced by the prompt; no `{}` → prompt on stdin). The same env var
overrides the built-ins, e.g. `TRAME_WATCH_CLAUDE_CMD="claude -p {} --output-format json --model haiku"`.

The top of each page shows a **presence** stack (Notion-style avatars): you while the page is
open, plus every agent a running `tramecli answer` is covering (copper ring). It's device-local and
ephemeral — never synced — so avatars fade ~20s after a tab closes or the watcher stops.

### 3. Plugins (optional)

⚙ Settings → **Manage plugins**. Everything ships disabled — a networked plugin never reaches
out until you switch it on.

**Deployments** (GitHub/GitLab releases waiting for approval) is its own plugin now:
[trame-plugins/deployments](https://github.com/Andarius/trame-plugins/tree/main/plugins/deployments), added like any other
(`tramecli plugins add Andarius/trame-plugins/deployments`). Its settings carry over.

**SQL sources** (fill a database from a read-only query on a PostgreSQL you choose) is its own
plugin now: [trame-plugins/sql-source](https://github.com/Andarius/trame-plugins/tree/main/plugins/sql-source)
(`tramecli plugins add Andarius/trame-plugins/sql-source`). Its settings and connections carry over.

**Notebook** shows one Jupyter notebook in the sidebar, nothing else: no file browser, menus or
side panels (**Open in browser** gives the full JupyterLab). Pick the notebook from the server's
folder in the panel bar. **Start JupyterLab** launches a server in the folder
you pick (`jupyter lab` when it is on your `PATH`, else `uvx --from jupyterlab jupyter lab`; set a
project command such as `uv run --with jupyterlab jupyter lab` in the plugin settings), or
**Attach** to a server already running on this machine (found through Jupyter's runtime dir, or by
URL and token, or paste the Lab URL from your browser). Trame proxies the server under its own
origin, so the Lab iframe needs no CSP exception; the token stays in the backend. Lab follows Trame's light/dark theme, **Export →
Trame report** turns the open notebook into a report, **Export → .html** writes it next to the
notebook. A server Trame started stops with Trame; an attached one is only detached.

> The token of a spawned server is generated per start and never written to disk; an attached
> server's token is read from Jupyter's runtime file and kept in memory only.

![Notebook plugin: start a server, pick a notebook, see it alone in the sidebar](docs/notebook.gif)

**Out-of-tree plugins** are composed at build time: list their checkouts in a gitignored
`plugins.local.json` (`{ "plugins": ["../my-plugin"] }`) and run `just plugins`. A plugin repo
holds `src/mod.rs`, a Rust module compiled into `trame-local` that exports `pub static PLUGIN`
implementing `plugins::api::Plugin` (manifest, routes with the full axum request and response,
settings sanitizing, start and stop), and `web/index.ts`, a `FrontendPlugin` on
`@trame/web-api`, plus optional `e2e/` specs and `mark-roles.json`. The registry owns
`/enable`, `/settings` and the enabled gate; the plugin answers everything else under
`/api/plugins/<id>/`. The `trame-plugin` skill (installed by `tramecli setup`) walks an agent
through writing, composing, testing and releasing one.

### 4. Multi-machine sync (optional)

The hub is a small API in front of Postgres on a machine you own (Docker + openssl; certs are generated there and the
CA key never leaves it). Laptops reach it over the LAN, and over [any other address you give it](#hub-addresses): a VPN, your own DNS name.

```bash
just db-deploy       # ssh: copies compose+schema+hba, the hub binary and link viewer to ~/Apps/trame, creates .env+certs, starts it
just hub-ca          # per laptop: fetch ca.crt (trusts the API's TLS)
```
First run generates the password and the CA/server certs, and binds to the hub's LAN IP
(never 0.0.0.0). Postgres itself has **no host port** — laptops talk to the hub API
(`crates/trame-hub`) on `:8443`, which terminates TLS with the same private-CA cert. Idempotent — rerun to redeploy
(re-applies the schema and restarts the API).

Then on each laptop, mint a device token on the hub (`<node-id>` = the laptop's `TRACKER_NODE_ID`), then point the app at the API:
```bash
# e.g. for the laptop whose TRACKER_NODE_ID is "mbp-14"
ssh <hub> "docker exec trame-hub trame-hub token mint mbp-14"
# → prints the token ONCE (only its sha-256 is stored); re-run mint for a fresh one, revoke old rows in api_tokens
```
Paste the URL + token in ⚙ Settings → Sync hub, or add to `~/.local/share/trame/settings.json` (chmod 600):
```json
{ "hubApi": "https://192.168.1.x:8443", "hubApiToken": "<minted token>" }
```
Env (shell profile, or the project `.env` for `just`):
```bash
export TRACKER_NODE_ID="mbp-14"                                   # unique per machine
# folders scanned (depth 4) for *.html reports + *.excalidraw drawings, shown+searchable in Explore
export TRACKER_REPORT_PATHS="$HOME/Projects:$HOME/code"
# hostnames the `embed` page block may frame (comma-separated; Settings › Embeds overrides)
export TRACKER_EMBED_HOSTS="grafana.example.com"
# optional: client names detected from a repo path (/<Client>/); anything else → "Side-projects"
export TRACKER_CLIENTS="Acme,Globex"
```

#### Hub addresses

The hub answers on its LAN IP. To reach it from elsewhere, list more names and addresses in `~/Apps/trame/.env` on the
hub, then run `just db-deploy` again:
```bash
# tailscale = the hub's own Tailscale name and address; an IP must be one the hub has; a DNS name must point to one
TRACKER_ADDRESSES=tailscale,10.8.0.x,hub.example.com
```
The certificate covers all of them, signed by the same CA. Each laptop uses one of these as its `hubApi`. Details:
[Hub addresses](https://andarius.github.io/trame/sync-walkthrough/#hub-addresses).

### 5. Build from source

Source builds (Linux x86_64, macOS arm64) use **Rust**, CMake and Ninja (Hermes), the GPUI and WebKitGTK build libraries on Linux, and **Node.js 22.18+/npm** for the UI bundles, scripts and tests.

```bash
just web-build
just dev                # the desktop app on an isolated demo workspace
just serve              # isolated offline backend; .scratch/dev/port.json
just web-dev            # Vite HMR on an isolated backend (starts one unless just serve runs)
just web-live           # Vite HMR on the running Trame app: real data, real writes
```

Development recipes use disposable worktree data. For an installed runtime and legacy-data cutover,
follow the [native runtime guide](docs-site/src/content/docs/native-runtime.md); source builds do not attach to the live app.

Repository layout:
```
db/schema.sql              shared schema (hub AND local PostgreSQL) — idempotent; re-applying it IS the migration
docs-site/                 Astro + Starlight docs (data model, hub API design, release notes) — `just docs`
protocol/                  versioned sync protocol shared by app and hub (entities, LWW rule, html-block bridge)
hub/docker-compose.yml     the hub: Postgres (docker-network only) + the Rust API (crates/trame-hub) in front of it
hub/deploy.sh              deploy the hub over ssh (~/Apps/trame) — `just db-deploy`
hub/gen-certs.sh           private CA + server certs, runs on the hub (called by deploy)
hub/fetch-ca.sh            fetch the hub's ca.crt so this laptop trusts the API's TLS — `just hub-ca`
hub/pg_hba.conf            Postgres auth rules: local + docker network only, anything else rejected
crates/trame-local/         axum API, supervised PostgreSQL, sync, plugins, files and migration
crates/trame-core/          shared markdown/merge/todo logic, also compiled to Wasm
crates/trame-cli/           native tramecli writers, setup, watcher and MCP stdio server
crates/trame-desktop/       the desktop app: GPUI + Hermes, Linux and macOS packaging — `just desktop-check`
app/web/                   the browser UI (React + Vite), served by the backend; also the public link viewer and plugin web build
scripts/rust-db-migrate.ts  legacy PGlite export helper (dev/CI only; no longer bundled in packages)
bin/quickstart.sh          curl-able laptop setup: clone + packaged app + agent integrations
skills/trame-{track,page,watch,plugin}/ the agent skills (Claude Code, Codex & friends) — embedded in tramecli, installed by `tramecli setup`
```

See [native runtime and migration](crates/trame-local/README.md) for isolated development, packaging, and the one-shot PGlite conversion.

## How it's built

Stack: **GPUI + Rust** app → **bundled PostgreSQL 18** (offline read+write) →
custom **changeset LWW sync over HTTPS** → a small **Bun API in front of Postgres** on a home
server (the hub), with **WebSocket nudges** so edits propagate between machines in seconds.
No PowerSync, no Electric. Everything is Postgres, so the SQL is identical on the laptop and
the hub. (Design + migration story: `docs-site/src/content/docs/hub-api.md`.)

```
 laptop A (Trame app)                          laptop B (Trame app)
   ├─ local PG18    ◀── read/write offline ──▶  local PG18
   └─ sync ─┐  POST /sync (mutations ⇅ changes)  ┌─ sync
            ├──────────▶  Bun API @ hub   ◀──────┤   (auth boundary; Docker, home LAN)
            └── WSS ◀──  "changed, pull now"  ──▶┘        └─▶ Postgres (source of truth)
 /trame-track ─▶ local app if running, else local outbox.jsonl (app drains on launch)
```

### How sync works

Hub and clients must use the same protocol version. Deploy the hub schema and API
before restarting updated clients; older clients keep local data but cannot sync
until upgraded. Session tags require protocol 6.

- **Transport**: HTTPS to the Bun API on `:8443` (TLS terminated by the API with the hub's
  private-CA cert — `just hub-ca` fetches the CA once per laptop). Every request carries a
  **per-device bearer token**, minted on the hub and stored sha-256 at rest, revocable.
  Postgres itself has no host port — the API is the only way in.
- **Changesets**: `POST /sync` sends local mutations since a cursor and returns
  `{acknowledgements, rejectedMutations, changes, nextCursor}`. The cursor is a
  **server-issued monotonic revision** (`change_log.rev`) — client clocks never order
  delivery. A bad mutation is rejected alone; the rest of the batch lands.
- **LWW merge**: every row has `updated_at` (value clock), `origin` (writing node), and
  `deleted` (soft delete). Hub and laptop apply the same rule from the shared `protocol/`
  package: `on conflict … do update … where excluded.updated_at >` the stored row's.
- **Authorization**: the hub checks every mutation against the caller's access — members see
  the whole workspace, guests only shared subtrees (grants back-fill history, revocations
  send tombstones). Comment authorship is pinned server-side.
- **Realtime**: triggers append to `change_log` and `pg_notify`; the API debounces and nudges
  connected laptops over WSS ("changed, pull now"), and local writes debounce a push — edits
  propagate device-to-device in a couple of seconds. The 15s poll stays as fallback.

```mermaid
flowchart LR
    subgraph laptop [Laptop — each machine]
        app[GPUI desktop / Rust axum] --> pgl[(local Postgres 18<br/>offline read/write)]
        pgl <--> sync[Rust changeset push/pull]
        rt[Rust WSS client]
    end
    subgraph hub [Hub — home server, Docker]
        api[Bun API :8443<br/>device tokens + ACLs] --> pg[(Postgres 18<br/>docker-network only)]
        links[:8444 — public /l/* pages<br/>behind any reverse proxy]
        pg -. LISTEN/NOTIFY .-> api
        pg --> links
    end
    sync <==>|HTTPS, private-CA TLS,<br/>bearer device token| api
    rt <-.->|WSS — nudges only,<br/>data rides /sync| api
```

## Packaging & releases

Linux x64 and macOS arm64 packages contain the GPUI desktop app, native Rust backend and CLI, PostgreSQL 18,
and the browser UI's assets; startup needs no JavaScript runtime or TypeScript sidecar. Packages no longer
bundle the legacy PGlite migration helper: run v0.19.x once to convert `pglite/` data, then upgrade.

`just bundle` builds the deb, `snapcraft --destructive-mode` builds the classic snap, and
`just bundle-appimage` builds the best-effort AppImage. Release publication requires a manual
workflow dispatch for the exact `v*` tag with `allow_native_cutover=true`, after its full CI gate.
Tag pushes alone cannot publish. Native AppImage assets use `native-x64.AppImage` names so
legacy AppImage updaters cannot silently install a database-runtime migration.

macOS arm64 ships an ad-hoc signed DMG (`scripts/rust-package.sh dmg`); Macs move their data by
re-pulling from the hub rather than converting `pglite/`. Snap installation and hosted release
execution still need qualification.

**Auto-update**: the AppImage and the macOS `.app` check the latest release every 6h,
download it in the background and swap it in place; a banner offers **Restart now** (or the
next launch runs it). deb/snap/source installs only get a link to the release.
`TRACKER_AUTO_UPDATE=0` keeps the check but skips the download; `TRACKER_UPDATE_CHECK=0`
disables both.

See [native runtime and migration](crates/trame-local/README.md) for data paths, backup and
rollback instructions, isolated tests, and package requirements.

## License

Licensed under either of [Apache License, Version 2.0](LICENSE-APACHE) or [MIT license](LICENSE-MIT) at your option. Third-party brand marks are excluded; see [NOTICE](NOTICE). Contributions are covered by the same terms ([CONTRIBUTING.md](CONTRIBUTING.md)). Security reports: [SECURITY.md](SECURITY.md).
