#!/usr/bin/env bash
# DESCRIPTION: Build a GPUI release binary with a plugins.json's native plugins composed in and their frontend compiled in.
# USAGE: crates/trame-desktop/scripts/compose-plugins.sh PLUGINS_JSON [--lock LOCK_JSON] [--backend REF] [--stage DIR] [--out BINARY] [--reference]
#   PLUGINS_JSON  {"plugins": ["owner/repo[@tag]", ...]}, the live app's plugins.json format.
#   --lock        pin each repo to the tag and commit a previous build recorded (compose-plugins.ts lock.json).
#   --backend     take the backend and web app from this Trame ref (the installed release's tag), GPUI from this checkout;
#                 default: all of this checkout.
#   --stage       the persistent build directory; the binary's isolation root lives there (default MAIN/.build/compose-plugins).
#   --out         also copy the binary there (it is built at STAGE/target/release/trame-desktop), its backend to OUT.backend,
#                 the web app with the same plugins to OUT.web and the helpers the backend runs (tramecli, agent-relay,
#                 trame-sandbox-relay) to OUT.helpers: what install-trame-data.sh installs.
#   --reference   also build the web app with the same plugins (STAGE/trame/app/web/dist), for side-by-side captures.
# EXAMPLES: crates/trame-desktop/scripts/compose-plugins.sh ~/.local/share/trame/plugins.json --backend v0.39.0 --out .scratch/bins/trame-desktop
set -euo pipefail

project_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
repo=$(cd -- "$project_dir/../.." && pwd)
main=$(dirname "$(git -C "$repo" rev-parse --path-format=absolute --git-common-dir)")
spec_file=$(realpath "${1:?expected a plugins.json}")
shift
lock_in= backend= stage="$main/.build/compose-plugins" out= reference=false
while (($#)); do
  case $1 in
    --lock) lock_in=$(realpath "$2"); shift 2 ;;
    --backend) backend=$2; shift 2 ;;
    --stage) stage=$(realpath -m "$2"); shift 2 ;;
    --out) out=$(realpath -m "$2"); shift 2 ;;
    --reference) reference=true; shift ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done
cd "$repo"
export CARGO_HOME=${CARGO_HOME:-"$main/.build/cargo"} CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS:-4}
export CARGO_NET_GIT_FETCH_WITH_CLI=true
export HERMES_BUILD_DIR=${HERMES_BUILD_DIR:-"$main/.build/hermes"}
# a local build skips LTO and splits crates across codegen units (as rust-package.sh does); TRAME_FULL_RELEASE=1 keeps both
if [[ -z "${TRAME_FULL_RELEASE:-}" ]]; then
  export CARGO_PROFILE_RELEASE_LTO=false CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16
fi
"$project_dir/scripts/build-hermes.sh"

# copy files with their mtimes, which Cargo fingerprints path crates by
copy_tree() {
  (cd "$1" && git ls-files -z --cached --others --exclude-standard . |
    while IFS= read -r -d '' f; do [[ -e $f ]] && printf '%s\0' "$f"; done |
    tar --null -T - -c) | tar -x -C "$2"
}

mkdir -p "$stage"
rm -rf -- "$stage/trame" "$stage/plugins"
mkdir -p "$stage"/{trame,plugins}
if [[ -z $backend ]]; then
  copy_tree "$repo" "$stage/trame"
  source="$repo $(git rev-parse HEAD)"
  backend_desc="$(git rev-parse --abbrev-ref HEAD) $(git rev-parse HEAD)"
else
  commit=$(git rev-parse --verify "$backend^{commit}")
  git archive "$commit" | tar -x -C "$stage/trame"
  rm -rf -- "$stage/trame/crates/trame-desktop"
  mkdir -p "$stage/trame/crates/trame-desktop"
  copy_tree "$project_dir" "$stage/trame/crates/trame-desktop"
  # releases from before the import lack its workspace entries (their crates/trame-desktop was the Tauri shell)
  python3 - "$repo/Cargo.toml" "$stage/trame/Cargo.toml" <<'PY'
import re, sys
ours, theirs = (open(p).read() for p in sys.argv[1:])
if '"crates/trame-desktop"' not in theirs:
    members = re.search(r'^members = \[(.*)\]$', theirs, re.M)
    theirs = theirs[:members.end(1)] + ', "crates/trame-desktop"' + theirs[members.end(1):]
if '"crates/trame-desktop/compat"' not in theirs:
    theirs = theirs.replace('resolver = "2"', 'exclude = ["crates/trame-desktop/compat"]\nresolver = "2"', 1)
if "[patch.crates-io]" not in theirs:
    patch = re.search(r'^\[patch\.crates-io\]\n(?:.+\n?)+', ours, re.M)
    theirs = theirs.rstrip("\n") + "\n\n" + patch.group(0)
open(sys.argv[2], "w").write(theirs)
PY
  source="$repo $commit"
  backend_desc="${backend#origin/} $commit"
fi
echo "backend: $backend_desc"

# Clone each plugin at its locked tag (or the spec's own tag) and check the commit it resolved to.
mapfile -t specs < <(node -e 'for (const p of JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).plugins) console.log(p)' "$spec_file")
paths=()
for spec in "${specs[@]}"; do
  repo_name=${spec%@*}
  ref=$([[ $spec == *@* ]] && echo "${spec#*@}" || true)
  commit=
  [[ $repo_name =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || { echo "Only owner/repo specs are supported: $spec" >&2; exit 1; }
  if [[ -n $lock_in ]]; then
    locked=$(node -e 'const [lock, repo] = process.argv.slice(1);
      const p = JSON.parse(require("fs").readFileSync(lock, "utf8")).plugins.find((p) => p.repo === repo);
      if (p) console.log(`${p.tag} ${p.commit}`)' "$lock_in" "$repo_name")
    [[ -n $locked ]] || { echo "$repo_name is not in $lock_in" >&2; exit 1; }
    read -r ref commit <<<"$locked"
  fi
  if [[ -z $ref ]]; then
    # the latest release is the highest vX.Y.Z tag; git needs no GitHub login for a public repo
    tags=$(git ls-remote --tags --refs "https://github.com/$repo_name.git" 'v*')
    ref=$(sed -n 's#.*refs/tags/##p' <<<"$tags" | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -n 1 || true)
    [[ -n $ref ]] || { echo "$repo_name has no release tag" >&2; exit 1; }
  fi
  dir="$stage/plugins/${repo_name//\//__}"
  git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$ref" "https://github.com/$repo_name.git" "$dir"
  head=$(git -C "$dir" rev-parse HEAD)
  if [[ -n $commit && $head != "$commit" ]]; then
    echo "$repo_name@$ref is $head, the lock has $commit" >&2
    exit 1
  fi
  [[ -f $dir/src/mod.rs ]] || { echo "$repo_name@$ref has no native backend (src/mod.rs)" >&2; exit 1; }
  echo "$repo_name@$ref $head"
  paths+=("$dir")
done
node -e 'console.log(JSON.stringify({ plugins: process.argv.slice(1) }, null, 2))' "${paths[@]}" > "$stage/trame/plugins.local.json"

# gen-plugins must not reach this repository's git index; releases before Node support need Bun.
runtime=node
if grep -q 'Bun\.' "$stage/trame/scripts/gen-plugins.ts"; then runtime=bun; fi
(cd "$stage/trame" && GIT_CEILING_DIRECTORIES="$stage" "$runtime" scripts/gen-plugins.ts)
web="$stage/trame/app/web"
npm ci --prefix "$web" --no-audit --no-fund --loglevel=error
# the web app as the live build makes it, before the GPUI patches: the reference, and OUT.web
if $reference || [[ -n $out ]]; then
  (cd "$web" && node node_modules/vite/bin/vite.js build --logLevel warn)
fi
# Frontend code that needs a browser DOM gets a GPUI patch per plugin release (compat/plugins/OWNER__REPO@TAG.patch).
for dir in "${paths[@]}"; do
  name=$(basename "$dir")
  tag=$(git -C "$dir" describe --tags --exact-match 2>/dev/null || true)
  patch="$project_dir/compat/plugins/$name@$tag.patch"
  if [[ -f $patch ]]; then
    git -C "$dir" apply "$patch"
    echo "patched $name@$tag for GPUI"
  elif compgen -G "$project_dir/compat/plugins/$name@*.patch" >/dev/null; then
    echo "warning: no GPUI patch for $name@$tag; its browser-only parts show 'needs the web UI'" >&2
  fi
done
(cd "$web" && node node_modules/vite/bin/vite.js build --config vite.plugins.config.ts --logLevel warn)
npm ci --prefix "$stage/trame/crates/trame-desktop/ui" --prefer-offline --cache "$main/.build/npm" --no-audit --no-fund --loglevel=error

# The backend's isolation root is its workspace's .scratch: this checkout's, where dev-data.sh puts isolated runs.
mkdir -p "$repo/.scratch"
ln -sfnT "$(realpath "$repo/.scratch")" "$stage/trame/.scratch"

# git archive stamps the backend's crates with their commit's time, which can predate the last build: rebuild them
# when the source changes (crates/trame-desktop, compat crates included, is copied with its checkout's mtimes). The
# marker is written only after a build succeeds, so an interrupted one cleans again; a crate this source lacks is skipped.
if [[ $(cat "$stage/source" 2>/dev/null) != "$source" ]]; then
  rm -f "$stage/source"
  for crate in trame-local trame-core trame-protocol trame-cli trame-sandbox-relay; do
    if (cd "$stage/trame" && cargo pkgid "$crate" >/dev/null 2>&1); then
      (cd "$stage/trame" && cargo clean --release --target-dir "$stage/target" -p "$crate")
    fi
  done
fi
# the helpers the backend runs from next to its binary, from its own source, in the same build: shared crates compile once
packages=(-p trame-desktop)
[[ -n $out ]] && packages+=(-p trame-cli -p trame-sandbox-relay)
(cd "$stage/trame" && TRAME_DESKTOP_PLUGINS_BUNDLE="$web/dist-plugins/plugins.js" \
  cargo build --release "${packages[@]}" --target-dir "$stage/target")
echo "$source" > "$stage/source"
binary="$stage/target/release/trame-desktop"
if [[ -n $out ]]; then
  triple=$(rustc -vV | sed -n 's/^host: //p')
  (cd "$stage/trame" && bash scripts/fetch-agent-relay.sh "$stage/package" "$triple")
  mkdir -p "$(dirname "$out")"
  cp -f "$binary" "$out.tmp"
  mv -f "$out.tmp" "$out"
  echo "$backend_desc" > "$out.backend"
  rm -rf "$out.web.tmp" "$out.helpers.tmp"
  cp -a "$web/dist" "$out.web.tmp"
  rm -rf "$out.web"
  mv "$out.web.tmp" "$out.web"
  mkdir "$out.helpers.tmp"
  cp "$stage/target/release/tramecli" "$stage/target/release/trame-sandbox-relay" "$out.helpers.tmp/"
  cp "$stage/package/agent-relay-$triple" "$out.helpers.tmp/agent-relay"
  rm -rf "$out.helpers"
  mv "$out.helpers.tmp" "$out.helpers"
  binary=$out
fi
echo "Binary: $binary"
echo "Plugins bundle: $web/dist-plugins/plugins.js"
if $reference; then
  echo "Web reference: $web"
fi
