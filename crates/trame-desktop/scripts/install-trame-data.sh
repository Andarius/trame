#!/usr/bin/env bash
# DESCRIPTION: Install a plugin build of trame-desktop as "Trame", an app on Trame's own data
#   (~/.local/lib/trame-desktop-trame, launcher ~/.local/bin/trame-desktop-trame, app-menu entry), the
#   trame:// handler, the build's web app, so its http://127.0.0.1:<port> links open in a browser, and the
#   update script its "Update now" runs (packaging/linux/trame-desktop-update).
#   A Tauri AppImage still installed gets its menu entry renamed "Trame (old)".
# USAGE: [TRAME_WEB_DIST=DIR] crates/trame-desktop/scripts/install-trame-data.sh BINARY
#   BINARY, BINARY.web and BINARY.helpers come from compose-plugins.sh --backend <release tag> --out BINARY; TRAME_WEB_DIST
#   overrides the web app. Only release backends open Trame's data, since a development one can carry
#   schema changes no release has; TRAME_DESKTOP_ANY_BACKEND=1 skips that check.
# EXAMPLES: crates/trame-desktop/scripts/compose-plugins.sh ~/.local/share/trame/plugins.json --backend v0.39.0 --out .scratch/bins/trame
#           crates/trame-desktop/scripts/install-trame-data.sh .scratch/bins/trame
set -euo pipefail

if [[ $# -ne 1 || ! -x $1 ]]; then
  echo 'Usage: crates/trame-desktop/scripts/install-trame-data.sh BINARY' >&2
  exit 2
fi
binary=$(realpath "$1")
cd "$(dirname "$0")/.."
backend=$(cat "$binary.backend" 2>/dev/null || true)
if [[ $backend != v[0-9]* && $backend != backport/* && -z ${TRAME_DESKTOP_ANY_BACKEND:-} ]]; then
  echo "$1 was not built against a Trame release (backend: ${backend:-unknown}): rebuild with compose-plugins.sh --backend <tag>" >&2
  exit 1
fi
scripts/package.sh prepare
pg="$PWD/.scratch/package/pg"
share=${XDG_DATA_HOME:-$HOME/.local/share}
lib=$HOME/.local/lib/trame-desktop-trame
launcher=$HOME/.local/bin/trame-desktop-trame
web=${TRAME_WEB_DIST:-$binary.web}
if [[ ! -f $web/index.html ]]; then
  echo "No web build in $web: compose with --out, which writes it, or set TRAME_WEB_DIST" >&2
  exit 1
fi
helpers=$binary.helpers
if [[ ! -x $helpers/tramecli || ! -x $helpers/agent-relay || ! -x $helpers/trame-sandbox-relay ]]; then
  echo "No helpers in $helpers: compose with --out, which builds them" >&2
  exit 1
fi

mkdir -p "$HOME/.local/lib"
staged=$(mktemp -d "$HOME/.local/lib/.trame-desktop-trame.XXXXXXXX")
trap 'rm -rf -- "$staged"' EXIT
# the package's layout: PostgreSQL finds its share directory relative to its binaries
mkdir -p "$staged/postgres/lib/postgresql" "$staged/postgres/share/postgresql"
cp -a "$pg/usr/lib/postgresql/18" "$staged/postgres/lib/postgresql/"
cp -a "$pg/usr/share/postgresql/18" "$staged/postgres/share/postgresql/"
install -m755 "$binary" "$staged/trame-desktop"
# the backend runs them from next to its binary: the sandbox, the agent relay, presence hooks
install -m755 "$helpers"/* "$staged/"
install -m755 packaging/linux/trame-desktop-update "$staged/update"
# served at / by the embedded backend (config.web_dir = <exe dir>/web)
cp -a "$web" "$staged/web"
chmod 755 "$staged"
rm -rf -- "$lib.old"
if [[ -e $lib ]]; then mv "$lib" "$lib.old"; fi
mv "$staged" "$lib"
rm -rf -- "$lib.old"

install -Dm755 packaging/linux/trame-desktop-trame "$launcher"
install -Dm644 packaging/linux/trame-desktop.png "$share/icons/hicolor/512x512/apps/trame-desktop.png"
for icon in agents bots; do
  install -Dm644 "packaging/linux/trame-desktop-$icon-symbolic.svg" "$share/icons/hicolor/scalable/apps/trame-desktop-$icon-symbolic.svg"
done
mkdir -p "$share/applications"
sed "s#@LAUNCHER@#$launcher#" packaging/linux/trame-desktop-trame.desktop > "$share/applications/trame-desktop-trame.desktop"
sed "s#@LAUNCHER@#$launcher#" packaging/linux/trame-desktop-link.desktop > "$share/applications/trame-desktop-link.desktop"
# while the Tauri app stays installed, its entry is named apart (it rewrites it only once it goes stale)
if [[ -f $share/applications/trame.desktop ]]; then
  sed -i 's/^Name=Trame$/Name=Trame (old)/' "$share/applications/trame.desktop"
fi
update-desktop-database "$share/applications" 2>/dev/null || true
# trame:// links go to whichever app holds the data; undo: xdg-mime default trame.desktop x-scheme-handler/trame
xdg-mime default trame-desktop-link.desktop x-scheme-handler/trame
echo "Installed Trame: $launcher"
