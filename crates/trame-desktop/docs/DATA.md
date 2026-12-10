# Run the native data probe

The probe displays the isolated backend's status, board columns, session counts and the first
20 session titles. Run it from `crates/trame-desktop` on Linux with Node 22, npm, the workspace Rust
toolchain and a staged PostgreSQL 18 installation. The build and capture tools are listed in
[the architecture guide](../ARCHITECTURE.md#build-and-verify-the-linux-gallery).

```sh
export CARGO_HOME="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/.build/cargo"
export CARGO_NET_GIT_FETCH_WITH_CLI=true CARGO_BUILD_JOBS=4
scripts/build-hermes.sh
npm ci --prefix ui --no-audit --no-fund
cargo build --locked
cargo test --locked
node --test native/data-host.test.mjs
TRAME_DESKTOP_SCREEN=probe scripts/dev-data.sh ../../target/debug/trame-desktop
```

The window shows **Connected** once it has loaded status and board data. Close the window
to stop the backend. Use the headless harness to capture an external update with Xvfb and lavapipe.

```sh
TRAME_DESKTOP_SCREEN=probe scripts/headless.sh --binary ../../target/debug/trame-desktop
```

This creates a fresh demo cluster, waits for seeding and a React commit, and saves
`.scratch/shots/probe.png`. It checks the isolated port file's owner, posts a session with curl,
waits for the new count and saves `.scratch/shots/probe-live.png`. Closing the window must
remove the port file and stop both PostgreSQL and its supervisor before the harness removes the cluster.

## Startup and isolation

The launcher resolves `trame-local`'s checkout through Cargo metadata and prints the demo data root
and port file. Its per-worktree database persists between ordinary launches. On this checkout the
canonical socket path would exceed PostgreSQL's Unix socket limit, so the launcher points the
dependency's `.scratch` at the shorter `.build/pg-scratch` in the main GPUI project.
The backend's own `scratch_root` validates the canonical data root. The launcher sets
`TRAME_ISOLATED=1`, `TRAME_DEMO=1`, and `TRACKER_PORT=0`. The supervisor reuses its saved
webview port if available and otherwise binds an ephemeral port on loopback.

The first launch downloads the official `demo-f1/demo.json` release asset into the isolated
`demo/bundle.json`. The backend replays it and writes its `seeded` marker. If startup
finds a partially seeded database, it preserves the previous demo under `demo-incomplete-*`
and replays the bundle into a fresh database. The launcher uses
Trame's staged PostgreSQL in `.scratch/package/pg` (`scripts/rust-package.sh prepare`), from this
checkout or else the main one.
`TRAME_PG_BIN` can point to another staged PostgreSQL 18 installation.

The in-process backend is this workspace's `trame-local` with its default features disabled. The optional
`wasm-plugins` feature pulls in Wasmtime and WASI. The probe uses the built-in HTTP routes.
GPUI's archive dependency still requests xattr 0.2, which fails to build with the backend's
libc on Linux. The local compatibility crate re-exports xattr 1.x for that caller.

## UI contracts

The native `api.ts`, `query.ts` and `tree.ts` port the web client's contracts. The probe fetches
`/api/status` and `/api/board` on mount and every five seconds after the previous refresh.
It keeps the board's ETag with its snapshot and sends `If-None-Match`. A 304 preserves the
snapshot. WebSockets serve other routes, including terminal attachments.

The host resolves relative URLs against the bound backend. It supports buffered fetch request and
response bodies, abort signals, text and binary WebSocket frames and reconnecting EventSource.
I/O runs on Tokio. The GPUI foreground task delivers events to Hermes, drains microtasks and
reschedules the renderer's timer. Requests are limited to the bound origin, bypass proxies and
return redirects directly. The host provides UTF-8 text codecs and mutable URL/search parameters.

## Limitations

The probe runs on Linux with X11 only; Wayland, macOS and Windows are not set up. WASM plugins do
not load, because the `wasm-plugins` feature is off. Hermes is built without Intl. The date shim formats numeric and named date fields, weekday, time fields and 12/24-hour clocks
in English using local time. Date locale methods delegate to it. Locale selection, IANA time-zone
conversion and the full Intl date-style presets are outside this subset.

## Run the sessions board

After the Linux build, launch the release binary with the same isolated data launcher.

```sh
scripts/dev-data.sh ../../target/release/trame-desktop
```

For a headless check, run the following command in the worktree. It starts a fresh demo,
opens a card, moves it between columns, and reads back the saved status through the API.

```sh
scripts/headless.sh --board
```

The four native captures are in `.scratch/shots/m3-*.png`. The harness prints paint and input
latency, idle CPU and resident memory, then shuts down the temporary PostgreSQL cluster.
