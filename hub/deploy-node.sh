#!/usr/bin/env bash
# DESCRIPTION: Install Trame without a window on a Linux machine, so your other machines can run agents there.
#   Copies this checkout's trame-local, its sandbox relay and PostgreSQL to ~/Apps/trame-node, then runs them
#   as the systemd user service trame-node. The machine is a device of its own (own data folder
#   ~/.local/share/trame-node, own token), so tramecli and its timers there keep working as they do.
#   First run: writes its settings and mints its device token on the hub host (never printed).
#   Later runs: replace the binaries and restart it; settings, token and data are kept.
#   Remote control stays off unless --allow-control is given. Needs the agents' CLIs logged in there.
# USAGE: hub/deploy-node.sh [ssh-host] [--name <device>] [--allow-control] [--root <folder>]... [--hub-host <ssh-host>]
#   ssh-host: where to install (default: $TRACKER_HUB_HOST or 'hub'); --hub-host: where trame-hub runs (default: ssh-host)
#   --name: how the machine shows in Trame (default: ssh-host); --root: a folder agents may start in, besides
#   the projects' checkouts, as seen on that machine (quote '~/Projects')
# EXAMPLES:
#   hub/deploy-node.sh my-server --allow-control --root '~/Projects'
#   hub/deploy-node.sh my-server     # update it
#   ssh my-server 'systemctl --user disable --now trame-node && rm -rf ~/Apps/trame-node ~/.local/share/trame-node'
set -euo pipefail

HOST="${TRACKER_HUB_HOST:-hub}" NAME="" HUB_HOST="" CONTROL=off ROOTS=()
if [[ $# -gt 0 && "$1" != --* ]]; then HOST="$1"; shift; fi
while [[ $# -gt 0 ]]; do
  case "$1" in
    --allow-control) CONTROL=control; shift ;;
    --name) NAME="${2:?--name needs a value}"; shift 2 ;;
    --hub-host) HUB_HOST="${2:?--hub-host needs a value}"; shift 2 ;;
    --root) ROOTS+=("${2:?--root needs a folder}"); shift 2 ;;
    *) echo "unknown option: $1 (see the top of $0)" >&2; exit 2 ;;
  esac
done
NAME="${NAME:-$HOST}" HUB_HOST="${HUB_HOST:-$HOST}"
[[ "$NAME" =~ ^[A-Za-z0-9._-]{1,60}$ ]] || { echo "--name: letters, digits, . _ - only" >&2; exit 2; }
DIR="Apps/trame-node" DATA=".local/share/trame-node"
cd "$(dirname "$0")/.."

[[ "$(ssh "$HOST" 'uname -sm')" == "Linux x86_64" ]] || { echo "$HOST: only Linux x86_64 is supported" >&2; exit 1; }
PG=.scratch/package/pg
[ -x "$PG/usr/lib/postgresql/18/bin/postgres" ] || scripts/rust-package.sh prepare
cargo build --release --locked -p trame-local --bin trame-local -p trame-sandbox-relay --bin trame-sandbox-relay

ssh "$HOST" "mkdir -p ~/$DIR/bin ~/$DATA/certs && chmod 700 ~/$DATA"
rsync -a --delete "$PG/" "$HOST:$DIR/pg/"
# creating the database takes libpq, which this copy of PostgreSQL leaves to the system
ssh "$HOST" "test -d ~/$DATA/postgres || ! ldd ~/$DIR/pg/usr/lib/postgresql/18/bin/initdb | grep 'not found'" ||
  { echo "$HOST lacks a library PostgreSQL needs; for libpq.so.5: sudo apt install libpq5" >&2; exit 1; }
for bin in trame-local trame-sandbox-relay; do
  scp -q "target/release/$bin" "$HOST:$DIR/bin/$bin.new"
  ssh "$HOST" "! ldd ~/$DIR/bin/$bin.new | grep -q 'not found'" ||
    { echo "$bin built here does not run on $HOST; kept its current one" >&2; exit 1; }
done

if ! ssh "$HOST" "test -f ~/$DATA/settings.json"; then
  LOCAL="${TRACKER_SETTINGS_FILE:-${XDG_DATA_HOME:-$HOME/.local/share}/trame/settings.json}"
  CA="${TRACKER_TLS_DIR:-$(dirname "$LOCAL")/certs}/ca.crt"
  SETTINGS="$(python3 - "$LOCAL" "$CONTROL" ${ROOTS[@]+"${ROOTS[@]}"} <<'PY'
import json, sys
local, control, *roots = sys.argv[1:]
hub = json.load(open(local)).get("hubApi")
if not hub:
    sys.exit("this machine has no hub address (Settings › Hub): nothing to connect the new one to")
print(json.dumps({"hubApi": hub, "remoteControl": control, "remoteAllowedRoots": roots}))
PY
)"
  scp -q "$CA" "$HOST:$DATA/certs/ca.crt"
  # the token goes from the hub to the new machine's own secrets file, never to the terminal
  ssh "$HUB_HOST" "docker exec trame-hub trame-hub token mint '$NAME'" |
    python3 -c 'import json, sys; print(json.dumps({"hubApiToken": sys.stdin.read().strip()}))' |
    ssh "$HOST" "umask 077 && cat > ~/$DATA/secrets.json && [ \$(stat -c %s ~/$DATA/secrets.json) -gt 30 ]" ||
    { echo "could not mint a device token on $HUB_HOST" >&2; exit 1; }
  ssh "$HOST" "umask 077 && cat > ~/$DATA/settings.json" <<<"$SETTINGS"
elif [[ "$CONTROL" == control || ${#ROOTS[@]} -gt 0 ]]; then
  echo "note: $HOST is already set up, its settings are kept (--allow-control and --root only apply to a first run)" >&2
fi

ssh "$HOST" bash -s "$DIR" "$DATA" "$NAME" <<'REMOTE'
set -euo pipefail
DIR="$1" DATA="$2" NAME="$3"
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/trame-node.service <<UNIT
[Unit]
Description=Trame without a window: runs agents for this user's other machines

[Service]
Environment=TRACKER_NODE_ID=$NAME
Environment=TRAME_LOCAL_DIR=%h/$DATA
Environment=TRAME_SECRETS_FILE=%h/$DATA/secrets.json
Environment=TRAME_PG_BIN=%h/$DIR/pg/usr/lib/postgresql/18/bin
Environment=TRAME_WEB_DIR=%h/$DIR/web
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin
# agy signed in over SSH keeps it in a file, and looks there only when it sees SSH
Environment=SSH_CONNECTION=trame-node
# Vibe likewise: its browser sign-in, saved in a file on a server without a keyring
Environment=VIBE_TOKEN_STORE=file
WorkingDirectory=%h
ExecStart=%h/$DIR/bin/trame-local
Restart=on-failure
RestartSec=5
KillMode=mixed
TimeoutStopSec=30

[Install]
WantedBy=default.target
UNIT
systemctl --user daemon-reload
systemctl --user stop trame-node 2>/dev/null || true
for bin in trame-local trame-sandbox-relay; do mv ~/"$DIR/bin/$bin.new" ~/"$DIR/bin/$bin"; done
systemctl --user enable --quiet trame-node
systemctl --user start trame-node
for _ in $(seq 60); do
  PORT=$(grep -oE '"port": *[0-9]+' ~/"$DATA/port.json" 2>/dev/null | grep -oE '[0-9]+$' || true)
  [ -n "$PORT" ] && curl -fsS --max-time 2 "http://127.0.0.1:$PORT/api/fleet" > /dev/null 2>&1 && break
  PORT=""
  sleep 1
done
[ -n "$PORT" ] || { echo "trame-node did not start:" >&2; journalctl --user -u trame-node -n 20 --no-pager >&2; exit 1; }
[ "$(loginctl show-user "$USER" -p Linger --value)" = yes ] ||
  echo "note: it stops when you log out; keep it running with: sudo loginctl enable-linger $USER" >&2
echo "trame-node is running on $(hostname) as '$NAME' (logs: journalctl --user -u trame-node)"
REMOTE
