#!/usr/bin/env bash
# DESCRIPTION: Capture a released plugin in an isolated GPUI host built with this checkout's backend.
# USAGE: crates/trame-desktop/scripts/test-composed-plugin.sh PLUGINS_REPO [--jupyter EXECUTABLE]
# EXAMPLES: crates/trame-desktop/scripts/test-composed-plugin.sh ~/Projects/trame-plugins
set -euo pipefail

project_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
repo=$(cd -- "$project_dir/../.." && pwd)
plugin_repo=$(realpath "${1:?expected a local trame-plugins repository}")
shift
cd "$project_dir"
main=$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")
export CARGO_HOME=${CARGO_HOME:-"$main/.build/cargo"} CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS:-4}
export HERMES_BUILD_DIR=${HERMES_BUILD_DIR:-"$main/.build/hermes"}
mkdir -p .scratch
stage=$(mktemp -d "$project_dir/.scratch/m8-compose.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
mkdir -p "$stage"/{trame,external}
# this checkout's tracked and new files, with their mtimes
(cd "$repo" && git ls-files -z --cached --others --exclude-standard |
  while IFS= read -r -d '' f; do [[ -e $f ]] && printf '%s\0' "$f"; done |
  tar --null -T - -c) | tar -x -C "$stage/trame"
git -C "$plugin_repo" archive deployments-v0.1.0 | tar -x -C "$stage/external"

echo '{"plugins":["../external/plugins/deployments"]}' > "$stage/trame/plugins.local.json"
(cd "$stage/trame" && GIT_CEILING_DIRECTORIES="$stage" node scripts/gen-plugins.ts)
web="$stage/trame/app/web"
npm ci --prefix "$web" --no-audit --no-fund
(cd "$web" && node node_modules/vite/bin/vite.js build --config vite.plugins.config.ts)
(cd "$web" && node node_modules/vite/bin/vite.js build)
npm ci --prefix "$stage/trame/crates/trame-desktop/ui" --prefer-offline --cache "$main/.build/npm" --no-audit --no-fund

ln -s "$(realpath "$repo/.scratch")" "$stage/trame/.scratch"
(cd "$stage/trame" && cargo build --release -p trame-desktop --target-dir "$stage/target")
scripts/headless.sh --plugins --binary "$stage/target/release/trame-desktop" \
  --bundle "$web/dist-plugins/plugins.js" --reference "$web" "$@"
