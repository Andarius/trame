#!/usr/bin/env bash
# DESCRIPTION: Run the GPUI host on the pinned backend's isolated demo workspace.
# USAGE: scripts/dev-data.sh [--ephemeral] [COMMAND [ARG...]]
# EXAMPLES: TRAME_DESKTOP_SCREEN=probe scripts/dev-data.sh
set -euo pipefail
cd "$(dirname "$0")/.."
main=$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")
export CARGO_HOME=${CARGO_HOME:-"$main/.build/cargo"}
export CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS:-4}
export CARGO_NET_GIT_FETCH_WITH_CLI=true
platform=$(rustc -vV | sed -n 's/^host: //p')
manifest=$(cargo metadata --locked --format-version 1 --filter-platform "$platform" |
  python3 -c 'import json,sys; print(next(p["manifest_path"] for p in json.load(sys.stdin)["packages"] if p["name"] == "trame-local"))')
checkout=$(realpath "$(dirname "$manifest")/../..")
scratch="$checkout/.scratch"

# PostgreSQL canonicalizes its socket path, which must fit in sockaddr_un.
backing="$main/.build/pg-scratch"
if [[ -L $backing ]]; then
  echo "Refusing a symlink for the private scratch directory: $backing" >&2
  exit 1
fi
if [[ ! -e $scratch && ! -L $scratch ]]; then
  mkdir -p -m 700 "$backing"
  ln -sn "$backing" "$scratch" || [[ $(realpath "$scratch") == "$(realpath "$backing")" ]]
fi
if [[ -L $scratch && $(realpath "$scratch") != "$(realpath "$backing")" ]]; then
  echo "Unexpected backend .scratch symlink: $scratch" >&2
  exit 1
fi
if [[ ${1:-} == --ephemeral ]]; then
  shift
  TRAME_LOCAL_DIR=$(mktemp -d "$scratch/shot.XXXXXXXX")
  trap 'rm -rf -- "$TRAME_LOCAL_DIR"' EXIT
else
  worktree=$(git rev-parse --show-toplevel | sha256sum | cut -c1-8)
  TRAME_LOCAL_DIR=${TRAME_LOCAL_DIR:-"$scratch/gpui-$worktree"}
fi
# Python resolves missing paths on BSD too, like GNU realpath -m.
root=$(python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$TRAME_LOCAL_DIR/demo")
if [[ $root != "$(realpath "$scratch")/"* ]]; then
  echo "Refusing TRAME_LOCAL_DIR outside $scratch" >&2
  exit 1
fi
socket="$root/socket/.s.PGSQL.55439"
socket_limit=107
[[ $(uname -s) == Darwin ]] && socket_limit=103
if (( $(LC_ALL=C printf %s "$socket" | wc -c) > socket_limit )); then
  echo "Postgres socket path too long: $socket" >&2
  exit 1
fi
# Rich blocks open the staged web reader on this same demo origin.
if [[ -z ${TRAME_WEB_DIR:-} && -f .scratch/webref/app/web/dist/index.html ]]; then
  export TRAME_WEB_DIR="$PWD/.scratch/webref/app/web/dist"
fi
export TRAME_LOCAL_DIR TRAME_ISOLATED=1 TRAME_DEMO=1 TRACKER_PORT=0
# Trame's staged PostgreSQL: this checkout's, else the main checkout's, else stage it here
pg_bin=.scratch/package/pg/usr/lib/postgresql/18/bin
if [[ -z ${TRAME_PG_BIN:-} ]]; then
  for base in "$checkout" "$main"; do
    if [[ -x $base/$pg_bin/postgres ]]; then TRAME_PG_BIN=$base/$pg_bin; break; fi
  done
  if [[ -z ${TRAME_PG_BIN:-} ]]; then
    bash "$checkout/scripts/rust-package.sh" prepare
    TRAME_PG_BIN=$checkout/$pg_bin
  fi
fi
export TRAME_PG_BIN
unset TRACKER_PORT_FILE TRACKER_DATA_DIR TRACKER_SETTINGS_FILE TRACKER_OUTBOX
mkdir -p -m 700 "$root"
echo "Isolated Trame root: $root (port file: $root/port.json)" >&2

if [[ ! -e $root/bundle.json ]]; then
  bundle=$(mktemp "$root/.bundle.XXXXXXXX")
  # The backend's demo::seed replays the official format-1 release asset.
  if curl -fsSL 'https://github.com/Andarius/trame/releases/download/demo-f1/demo.json' -o "$bundle" ||
     gh release download demo-f1 -R Andarius/trame --pattern demo.json --output - > "$bundle"; then
    mv -f "$bundle" "$root/bundle.json"
  else
    rm -f "$bundle"
    exit 1
  fi
fi

if (($# == 0)); then
  set -- cargo run -p trame-desktop --locked
fi
"$@"
