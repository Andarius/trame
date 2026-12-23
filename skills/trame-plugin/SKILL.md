---
name: trame-plugin
description: Write, test, compose, ship and release an out-of-tree Trame plugin (a native Rust module on `crate::plugins::api`, a `web/index.ts` frontend on `@trame/web-api`). Use when creating a new Trame plugin repo, adding a panel, settings, routes or sidebar column to one, wiring its CI against Trame, or cutting a release that Trame announces as an update.
---

# Trame plugin

A Trame plugin is its own git repo: a Rust backend (`src/mod.rs`) and a React frontend. The same
code runs in one of two ways:

- **As its own process** (the default for new plugins): `Cargo.toml` and `src/main.rs` build it
  alone against the `trame-plugin` crate, in seconds. Trame starts the program, proxies
  `/api/plugins/<id>/*` to it over a Unix socket and serves its database calls. Official releases
  run it, and an update never rebuilds Trame.
- **Built into Trame**: `scripts/gen-plugins.ts` writes registries that include `src/mod.rs` as a
  `#[path]` module of `trame-local` and `web/` in one `plugins.js` bundle.

The TypeScript `mod.ts` plugins of the Bun host era were ported. `Andarius/trame-plugins` holds the examples:
`plugins/k8s`, `plugins/deployments` (a sidebar column, forge auth, a tramecli command, fixtures
and e2e specs), `plugins/sql-source` (settings with secrets, a poll loop, database writes,
integration tests); `Getsoren/trame-cockpit` is a private one. The in-tree
`crates/trame-local/src/plugins/notebook.rs` shows a server the plugin spawns or attaches to, a
same-origin proxy with WebSockets and a full-pane panel.

Read `crates/trame-plugin/src/plugin.rs` (the trait), `crates/trame-local/src/plugins/api.rs` and `app/web/src/plugins/index.ts` in the Trame
checkout before coding: they are the contract, and this skill paraphrases them.

**Or WebAssembly.** A plugin that only needs HTTP to known hosts, its settings, page and database
reads and write plans can ship as a component on `crates/trame-local/wit/plugin.wit` instead:
built alone (`cargo build --target wasm32-wasip2 --release`), installed with
`just wasm-plugin-install <dir>` into `<data>/plugins/wasm/<id>/`, loaded at startup, no Trame
rebuild, kept across Trame reinstalls. Start from `crates/trame-local/tests/fixtures/wasm-hello`.
`fetch` reaches only the manifest's `hosts` (`name` or `name:port`), never a loopback or private
address. Write plans are JSON
`[{"op": "create_page", "args": {…}}]`, one op per `api::Write` variant in snake_case. Pick native
when it needs subprocesses, WebSockets, streaming or in-memory state across calls (a WASM plugin
gets a fresh instance per call). The rest of this skill covers native plugins.

## Layout

```
my-plugin/
  Cargo.toml          its own workspace; bin `plugin`, `trame-plugin` and the crates it uses
  src/main.rs         six lines: maps `crate::plugins::api` to `trame_plugin`, calls `serve`
  src/mod.rs          backend: `pub static PLUGIN` implementing crate::plugins::api::Plugin
  src/*.rs            submodules (`mod x;` next to mod.rs), unit tests in #[cfg(test)]
  version.ts          VERSION + REPO + TRAME (supported Trame range), and the release tag check
  web/index.ts        FrontendPlugin (default export), imports Trame only via "@trame/web-api"
  web/*.tsx           Panel, Settings, …   (react, @trame/web-api, ./ and ../model.ts only)
  web/*_test.ts       bun tests for pure web logic (boundary_test.ts is mandatory)
  e2e/*.spec.ts       optional Playwright specs, run by Trame's own e2e project
  e2e/env.json        optional backend env vars for those specs (a fixture switch, never secrets)
  mark-roles.json     optional: what the plugin's page marks mean to the hierarchy
  tsconfig.json       types from ../trame/node_modules for the web side
  .github/workflows/  ci.yml (compose into Trame, clippy, tests, typecheck) and release.yml
  .gitignore          node_modules (a symlink gen-plugins creates) and .scratch
```

The backend reaches Trame only through `crate::plugins::api` (the trait, `Native`, `Db`,
`settings`, `json_response`, `blocking`). Other `crate::` paths compile today and may break
tomorrow. As its own process it declares its dependencies itself. To also build into Trame it is
limited to those `trame-local` declares (axum, reqwest, tokio-tungstenite, serde_json, chrono, …). The frontend never
imports `react-dom`, Trame internals, or its own copy of React: the runtime bundle takes React
and `@trame/web-api` from `window.__trame`. Templates for every file: `references/templates.md`.

## Backend contract (`src/mod.rs`)

`Plugin` methods (`crates/trame-plugin/src/plugin.rs`, one trait for both forms):

- `id()` is the URL slug and the settings key; `label()`, `glyph()`, `description()` show in the plugins manager.
- `version()` returns `Some((VERSION, "owner/name"))` so Trame compares the build against the latest GitHub release and shows "Update available"; a member of a plugins repo returns `"owner/name/<plugin>"` and is compared against its newest `<plugin>-vX.Y.Z` release. Mirror both in `version.ts` for the release workflow.
- `route(native, sub, req)` answers `/api/plugins/<id><sub>` with the whole axum request and returns a boxed future of a full `Response`: stream, set headers, proxy, upgrade WebSockets (see `notebook.rs`). The registry has already gated it. Return `json_response(404, …)` for unknown paths.
- `ungated(sub)` names the sub paths reachable while disabled (a connection test used from the settings UI before enabling).
- `start(native)` runs once at boot whether enabled or not and returns the task to abort at exit. Own the loop and check `settings::plugin(&native.settings, id)["enabled"]` on every tick, so toggling needs no teardown. `on_enabled(native)` refreshes right away instead of waiting a tick.
- `stop()` runs when Trame exits: kill what you spawned (process groups, see `notebook::shutdown`).
- `badge(slice)` reads in-memory state or the settings slice it is handed. No other I/O.
- `sanitize(raw, current)` is **required for any plugin with settings**: the registry saves what it returns, so the default stores nothing. Allowlist each field, coerce types, drop the rest. `settings_view(slice)` redacts the GET: never echo a token, return `hasToken` booleans. A secret that only has to live as long as the process (a token you generated) stays in memory, not in the slice.
- `commands()` declares `tramecli <id> <name> …` subcommands (`CliCommand { name, usage, summary }`); `command(native, name, args)` runs one and returns a `CliReply` (`ok(text, json)` / `fail(text)`, or a custom exit code). The registry checks the gate and the name first; tramecli prints `text`, or `json` under `--json`, and lists the commands on `tramecli <id>`. One reply, no prompts or streaming; it runs in the app, so the app must be up.
- `/enable`, `/settings` and `POST /cli` are owned by the registry. Do not route them.

Live state is a `static` behind a `Mutex` refreshed by the plugin's own loop. Keep the last good
state and flag the error rather than blanking the UI on one failed poll. Blocking work (database,
subprocesses) goes through `blocking(move || …).await`; the database is `Db::connect(&native.root
.join("socket"), &native.origin, Some(native.settings.clone()))`. Writing pages or sessions syncs
to the hub and to other devices, so gate it behind an explicit setting, never behind "enabled"
alone.

Write through `api::apply(db, &[Write::…])`: it runs a plan of page, session, status, tag and
user-database (column, row) writes in one transaction, so a failed poll leaves nothing
half-written. A write it lacks is a new `Write` variant in Trame, not a new helper re-export. Reads
stay plain `db.query` (`read_database(db, id)` for a user database's columns and rows). Several
plans in one transaction: `db.transaction(|db| …)`; a dry run that reads its own writes then
discards them: `db.rehearse(|db| …)`.

## Frontend contract (`web/index.ts`)

`FrontendPlugin` slots (`app/web/src/plugins/index.ts`): `Panel` (own rail entry and view; it
fills the pane, an iframe or a table is fine), `column: true` (the Panel receives
`PanelProps.column` and renders its list into the host's sidebar column through `SidebarColumn`),
`Settings`, `PageHeader`, `DatabaseActions`, `DatabaseEmpty`, `CardBadge`, `useCardFaces`,
`CardFields`, `metadataMarks`, `blocks`. Declare only the slots you fill. The host renders them and
never names the plugin. `blocks` adds page block types (`PluginBlock`: `type`, a "/" menu `label` and
`hint`, `create()` for a new block's fields, a `View` taking `BlockViewProps`, `wide` to widen the
page). The View renders even while the plugin is off, with `enabled: false`: show what the block holds
and offer `onOpenSettings`. `Block` leaves plugin blocks out: declare the block's shape in the
plugin and cast `page.content` to a union with it (`plugins/notebook-cells` in `Andarius/trame-plugins` does).

From `@trame/web-api`: `getPluginSettings(id)` / `savePluginSettings(id, patch)` (GET/POST
`/api/plugins/<id>/settings`), `openInBrowser(url)`, `getUdb(id)` / `listUdbs()` (user databases),
`FieldRow`, `Select`, `Modal`, `timeAgo`, `TYPE_GLYPH`, `highlightCode`, `SidebarColumn`, types
`PanelProps`, `CardFace`, `PageDetail`, `Session`, `UdbProp`, `UdbMeta`; the full list is
`app/web/src/plugin-api.ts`. Tailwind classes work
because gen-plugins points Tailwind at `web/` (`@source`); use the host's tokens (`text-ink`,
`bg-panel`, `border-line`, `text-copper`, …) rather than raw colours. No modal portal exists in
the API: a dialog is a `fixed inset-0` overlay rendered inside the panel.

Plain `fetch("/api/plugins/<id>/…")` reaches your own routes; the same origin also serves
WebSockets your route upgrades. Preferences that need no sync go to `localStorage` wrapped in
try/catch; anything shared goes through the settings slice.

## Run as its own process

From the Trame checkout (after `npm ci --prefix app/web`):

```bash
just plugin-install ../my-plugin --fast --local --data <data folder of the dev app>   # edit loop: seconds
just plugin-install ../my-plugin                                                      # the installed app
```

`scripts/package-plugin.ts` builds the binary, writes `plugin.json` from `plugin --manifest`,
bundles `web/`, swaps the folder `<data>/plugins/native/<id>/` and calls
`POST /api/plugins/<id>/reload`, which answers once the new program serves. If it does not, the
script puts the previous package back, reloads it and exits 1 with the reason. A page reload loads
the frontend. `--test` runs `cargo test` first, built the same way. `--local` uses the checkout's
`crates/trame-plugin`; without it the plugin's `Cargo.lock` decides. An id is lowercase letters,
digits and `-`, not `web`; one already built into that Trame is refused.

What differs from being built in (`crates/trame-plugin`, `crates/trame-local/src/plugins/process.rs`):

- A crash or `abort` restarts only the plugin, and an open transaction rolls back. In-memory state
  is lost. After three quick crashes, or a start that takes over 10 s, requests get a 503 with the
  reason while Trame keeps trying: `start` must return at once and leave slow work to its task.
- `settings::plugin` and `Db` ask Trame over the socket on each call. `db.exclusive`, `transaction`
  and `rehearse` hold Trame's write lock: 10 s between two calls and 30 s in total, then Trame ends
  the session and rolls back. Fetch from the network before, and never open a second `Db` inside
  one: it waits for the lock the first one holds.
- `eprintln!` lands in Trame's log. `start` runs in the plugin. On exit Trame calls `stop` once,
  waits 5 s, then ends the process and everything it started.
- `PROTOCOL` (`crates/trame-plugin/src/contract.rs`) is checked at load. Bump it when a message
  changes shape, never for an added optional field.

One frontend serves both hosts. `"capabilities" in webApi` is true in the desktop app, which has no
DOM: pick a canvas view there (`GraphCanvas.tsx` beside `GraphSvg.tsx` in `Andarius/trame-k8s`).

## Build into Trame and run locally

In the Trame checkout, with the plugin next to it:

```bash
echo '{ "plugins": ["../my-plugin"] }' > plugins.local.json   # gitignored, several paths allowed
just plugins          # gen registries (Rust + web) + symlink my-plugin/node_modules → app/web/node_modules
just dev              # desktop app from this checkout with the plugin compiled in (isolated data)
just serve            # same backend without the window, for curl and Playwright
```

The Rust registry is `crates/trame-local/src/plugins/local.gen.rs` (a `#[path]` module per
plugin), the web one `app/web/src/plugins/local.gen.ts`; both are `--skip-worktree` while
composed: never commit them in Trame. A backend change needs a rebuild (`just dev` again), a web
change `npm run build` in `app/web` and a reload.

## Checks

From the Trame checkout, with the plugin composed:

```bash
cargo clippy -p trame-local --all-targets --locked -- -D warnings   # the plugin compiles under Trame's lints
cargo test -p trame-local --locked --lib local_gen::                # your #[cfg(test)] tests (composed modules live under plugins::local_gen)
node scripts/package-plugin.ts ../my-plugin --fast --local --test   # the same tests as its own program, then the package
(cd app/web && npm run typecheck)                                   # web side
(cd ../my-plugin && ../trame/node_modules/.bin/oxlint -c ../trame/.oxlintrc.json web && bun test)
just e2e                                                            # runs e2e/*.spec.ts as its own project
```

CI reproduces this: check out `Andarius/trame` beside the plugin, write `plugins.local.json`,
`npm ci` (in Trame and its `app/web`) + `node scripts/gen-plugins.ts`, install the toolchain from Trame's
`rust-toolchain.toml`, then the same commands. A plugin that uses a new `Plugin` or
`FrontendPlugin` method fails CI until that Trame change is on `master`, so merge the Trame PR
first and re-run. Integration tests that need PostgreSQL go in `tests/*.rs`: gen-plugins wraps each
into trame-local's tests (with `crate::common::TestDb`), run as `--test 'plugin_<id>_*'`.

Tests: pure parsing, URL mapping and settings sanitizing are the high-value targets, as
`#[test]` tables in the module. `web/boundary_test.ts` lists the allowed import specifiers and
fails on anything else.

## Release

`version.ts` holds `VERSION`, `REPO` and `TRAME`, the Trame range the release works with
(`">=0.25.0 <0.26.0"`: space-separated `>=`, `>`, `<=`, `<`, `=` comparators). Builds from repo
links refuse a plugin without one, or one whose range excludes the Trame being built. `VERSION`/`REPO`: `src/mod.rs` returns the same pair from `version()`
(`version_test.ts` keeps them equal). `release.yml` runs on `v*` tags: it runs
`bun version.ts "$GITHUB_REF_NAME"` (refuses a tag that differs from `VERSION`) then
`gh release create --verify-tag --generate-notes`. To ship: bump `VERSION`, merge,
`git tag vX.Y.Z <merge commit>`, `git push origin vX.Y.Z`. Trame checks the latest release hourly
and shows "Update available" in the plugins manager and Settings.

A plugins repo holds several plugins as `plugins/<name>/`, each laid out as above with its own
`version.ts`, released as `<name>-vX.Y.Z` tags and installed as `owner/repo/<name>`
(`Andarius/trame-plugins` is one).

Users install a plugin by its repo link, never from a checkout: `tramecli plugins add owner/repo`
builds Trame locally with it, and a repo calling `Andarius/trame/.github/workflows/compose.yml`
builds and publishes their own self-updating Trame (docs: "Plugins"). Both fetch the latest
release tag, so an unreleased plugin cannot be installed; compose rebuilds pick up a new tag.

## Conventions

Terse one-line comments on non-obvious lines only; English everywhere. The README has three
sections: Use (the compose command, what the plugin reads and writes, what it never touches),
Test, Release. Nothing network-facing happens until the plugin is enabled and configured.
