#!/usr/bin/env bash
# DESCRIPTION: Install a plugin build of trame-gpui as "Trame (GPUI)", an app on Trame's own data
#   (~/.local/lib/trame-gpui-trame, launcher ~/.local/bin/trame-gpui-trame, app-menu entry), and the
#   trame:// handler that opens links in it while it is open, else in Trame. Also installs the
#   installed Trame's web build, so its http://127.0.0.1:<port> links open in a browser.
# USAGE: [TRAME_WEB_DIST=DIR] crates/trame-gpui/scripts/install-trame-data.sh BINARY
#   TRAME_WEB_DIST defaults to the local plugin build's ~/.cache/trame/build/app/web/dist.
#   BINARY must come from compose-plugins.sh --backend <the installed Trame's tag>: a newer backend can migrate the
#   data past what Trame opens. TRAME_GPUI_ANY_BACKEND=1 skips that check.
# EXAMPLES: TRAME_UPDATE_REPO=none crates/trame-gpui/scripts/compose-plugins.sh ~/.local/share/trame/plugins.json --backend v0.39.0 --out .scratch/bins/trame
#           crates/trame-gpui/scripts/install-trame-data.sh .scratch/bins/trame
set -euo pipefail

if [[ $# -ne 1 || ! -x $1 ]]; then
  echo 'Usage: crates/trame-gpui/scripts/install-trame-data.sh BINARY' >&2
  exit 2
fi
binary=$(realpath "$1")
cd "$(dirname "$0")/.."
backend=$(cat "$binary.backend" 2>/dev/null || true)
if [[ $backend != v[0-9]* && $backend != backport/* && -z ${TRAME_GPUI_ANY_BACKEND:-} ]]; then
  echo "$1 was not built against a Trame release (backend: ${backend:-unknown}): rebuild with compose-plugins.sh --backend <tag>" >&2
  exit 1
fi
scripts/package.sh prepare
pg="$PWD/.scratch/package/pg"
share=${XDG_DATA_HOME:-$HOME/.local/share}
lib=$HOME/.local/lib/trame-gpui-trame
launcher=$HOME/.local/bin/trame-gpui-trame
web=${TRAME_WEB_DIST:-$HOME/.cache/trame/build/app/web/dist}
if [[ ! -f $web/index.html ]]; then
  echo "No web build in $web: run tramecli plugins build, or set TRAME_WEB_DIST" >&2
  exit 1
fi

mkdir -p "$HOME/.local/lib"
staged=$(mktemp -d "$HOME/.local/lib/.trame-gpui-trame.XXXXXXXX")
trap 'rm -rf -- "$staged"' EXIT
# the package's layout: PostgreSQL finds its share directory relative to its binaries
mkdir -p "$staged/postgres/lib/postgresql" "$staged/postgres/share/postgresql"
cp -a "$pg/usr/lib/postgresql/18" "$staged/postgres/lib/postgresql/"
cp -a "$pg/usr/share/postgresql/18" "$staged/postgres/share/postgresql/"
install -m755 "$binary" "$staged/trame-gpui"
# served at / by the embedded backend (config.web_dir = <exe dir>/web)
cp -a "$web" "$staged/web"
chmod 755 "$staged"
rm -rf -- "$lib.old"
if [[ -e $lib ]]; then mv "$lib" "$lib.old"; fi
mv "$staged" "$lib"
rm -rf -- "$lib.old"

install -Dm755 packaging/linux/trame-gpui-trame "$launcher"
install -Dm644 packaging/linux/trame-gpui.png "$share/icons/hicolor/512x512/apps/trame-gpui.png"
mkdir -p "$share/applications"
sed "s#@LAUNCHER@#$launcher#" packaging/linux/trame-gpui-trame.desktop > "$share/applications/trame-gpui-trame.desktop"
sed "s#@LAUNCHER@#$launcher#" packaging/linux/trame-gpui-link.desktop > "$share/applications/trame-gpui-link.desktop"
update-desktop-database "$share/applications" 2>/dev/null || true
# trame:// links go to whichever app holds the data; undo: xdg-mime default trame.desktop x-scheme-handler/trame
xdg-mime default trame-gpui-link.desktop x-scheme-handler/trame
echo "Installed Trame (GPUI): $launcher"
