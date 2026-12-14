#!/usr/bin/env bash
# DESCRIPTION: Bundle the TSX UI to a disk file and run it in the native host.
# USAGE: scripts/dev.sh [--self-test]
set -euo pipefail
cd "$(dirname "$0")/.."
main=$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")
export CARGO_HOME=${CARGO_HOME:-"$main/.build/cargo"}
export HERMES_BUILD_DIR=${HERMES_BUILD_DIR:-"$main/.build/hermes"}
scripts/build-hermes.sh
npm ci --prefix ui --prefer-offline --cache "$main/.build/npm" --no-audit --no-fund
mkdir -p .scratch/ui
node ui/build.mjs .scratch/ui/gallery.js
export TRAME_DESKTOP_BUNDLE="$PWD/.scratch/ui/gallery.js"
exec scripts/dev-data.sh cargo run -p trame-desktop --locked -j "${CARGO_BUILD_JOBS:-4}" -- "$@"
