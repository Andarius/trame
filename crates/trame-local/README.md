# Native local runtime

Trame runs an axum backend in the desktop app's process and supervises bundled PostgreSQL
18 on a private Unix socket. React and the hub protocol remain unchanged. Normal
startup does not run a TypeScript backend. The standalone `trame-local`
binary serves the same backend without a window.

## Worktree verification

All development checks below use disposable data inside this worktree. Debug
builds require a worktree `.scratch` root. Set `TRAME_ISOLATED=1` for the same
confinement in release builds. `TRAME_OFFLINE=1` disables hub and remote work;
it is a separate network switch. Never point these commands at running app data.

```sh
export TRAME_ISOLATED=1
export TRAME_OFFLINE=1
export TRAME_LOCAL_DIR="$PWD/.scratch/native-app"
export TRACKER_PORT=0
bash scripts/rust-package.sh prepare
export TRAME_PG_BIN="$PWD/.scratch/package/pg/usr/lib/postgresql/18/bin"
npm ci --prefix app/web
npm run build --prefix app/web
cargo build -p trame-local -p trame-cli --locked
target/debug/trame-local
```

The bound port and PID are published privately in `$TRAME_LOCAL_DIR/port.json`
(or `TRACKER_PORT_FILE`). Ports 8787 and 5181 are refused. PostgreSQL has no TCP
listener; its socket filename must fit Linux's 107-byte limit. Host, Origin and
Fetch-Site checks protect the HTTP front door. Local CLI access needs no token,
matching the existing local API.

```sh
cargo test --workspace --locked
bash scripts/rust-e2e.sh
python3 scripts/rust-db-lifecycle-test.py
npm test
```

## Legacy data

Trame no longer migrates PGlite data. When a `pglite/` directory holds data and no
PostgreSQL cluster exists yet, startup refuses with
`legacy PGlite data at <dir> needs migrating: run Trame v0.19.x once, then upgrade`.
Interrupted `.migrate-*` staging also blocks startup until it is inspected.

## Installed resources

Release `Config::from_env()` uses `TRAME_LOCAL_DIR`, otherwise `$XDG_DATA_HOME/trame`
(or `~/.local/share/trame`); debug defaults to `.scratch/dev-local`. Release
`TRAME_OFFLINE=1` disables network activity without changing the data root.
The desktop supplies its bundled PostgreSQL and web
resource paths; `TRAME_PG_BIN` and `TRAME_WEB_DIR` override them. Device settings, outbox, assets and port discovery retain their
existing environment overrides. Node identity defaults to the hostname.

The schema remains `db/schema.sql`, embedded into Rust and reapplied at startup.
`protocol/rust-entities.json` is generated from the shared TypeScript wire registry;
run `node scripts/rust-protocol.ts --check` to check drift.

```sh
bash scripts/rust-package.sh deb
bash scripts/rust-package.sh appimage
```

Packaging includes the native CLI, PG18 resources (pruned to the server, `initdb`,
`psql` and dump/recovery tools) and built frontend. Snapcraft extracts the Debian
payload; like the deb, the classic snap uses the host's runtime libraries.
Package verification and outstanding platform limits are recorded in
`.scratch/full-packaging-report.html`.
