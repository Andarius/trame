#!/usr/bin/env bash
# DESCRIPTION: Capture Trame on a private X11 display using software Vulkan.
# USAGE: scripts/headless.sh [--board|--data|--pages|--previews|--graph|--wave|--editing|--m7|--plugins|--webview|--terminal|--caret|--agents|--idle-profile|--package|--bots|--dock|--tour|--kit|--windows|--drawer|--views|--resume|--notebook|--popout|--final|--explore-perf|--charts|--frames] [CAPTURE OPTIONS]
# EXAMPLES: scripts/headless.sh --board --binary ../../target/release/trame-desktop
set -euo pipefail

project_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
capture=capture.py
display=1000x700x24
if [[ ${TRAME_DESKTOP_SCREEN:-} == probe ]]; then
  capture=capture-probe.py
elif [[ ${TRAME_DESKTOP_SCREEN:-} != kit && ${TRAME_DESKTOP_SCREEN:-} != kit-dark ]]; then
  export TRAME_DESKTOP_SCREEN=gallery
fi
case ${1:-} in
  --board|--data|--pages|--previews|--graph|--wave|--editing|--m7|--plugins|--terminal|--caret|--agents|--idle-profile|--package|--shell|--bots|--dock|--tour|--windows|--drawer|--views|--resume|--notebook|--popout|--final|--explore-perf|--charts|--frames)
    capture=capture-${1#--}.py
    if [[ $capture == capture-idle-profile.py ]]; then
      capture=capture-idle.py
    fi
    shift
    display=1600x1000x24
    # windows of their own open beside the main one
    [[ $capture == capture-windows.py || $capture == capture-popout.py ]] && display=2400x1000x24
    unset TRAME_DESKTOP_SCREEN
    export TRAME_DESKTOP_TRACE_XTEST=1
    export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-${XDG_CACHE_HOME:-$HOME/.cache}/ms-playwright}"
    ;;
esac
if [[ ${1:-} == --kit ]]; then
  shift
  capture=capture-kit.py
  export TRAME_DESKTOP_SCREEN=kit
fi
if [[ ${1:-} == --webview ]]; then
  shift
  capture=capture-webview.py
  display=1600x1000x24
  export TRAME_DESKTOP_WIDE_GALLERY=1 TRAME_DESKTOP_TRACE_XTEST=1
fi
if [[ ($capture == capture-webview.py || $capture == capture-previews.py) && ${1:-} == --wayland ]]; then
  wayland=true
fi
if [[ ${1:-} == --help || ${1:-} == -h ]]; then
  exec python3 -B "$project_dir/scripts/$capture" --help
fi

mkdir -p "$project_dir/.scratch"
run_dir=$(mktemp -d "$project_dir/.scratch/headless.XXXXXXXX")
runtime_dir="$run_dir/runtime"
if [[ $capture == capture-package.py || $capture == capture-webview.py || $capture == capture-previews.py || $capture == capture-editing.py || $capture == capture-m7.py || $capture == capture-notebook.py || $capture == capture-explore-perf.py || $capture == capture-plugins.py ]]; then
  # WebKit's sandbox bus socket must fit in sockaddr_un.
  runtime_dir=$(mktemp -d /tmp/trame-wv.XXXXXXXX)
fi
cleanup() {
  # D-Bus-activated helpers (portals, wallet, a launched browser) can outlive the private bus.
  for proc in /proc/[0-9]*; do
    [[ ${proc#/proc/} == "$$" ]] && continue
    if grep -qxzF "XDG_RUNTIME_DIR=$runtime_dir" "$proc/environ" 2>/dev/null; then
      kill "${proc#/proc/}" 2>/dev/null || true
    fi
  done
  # The private desktop portal releases its FUSE mount after D-Bus exits.
  for ((i=0; i<50; i++)); do
    mountpoint -q "$runtime_dir/doc" || break
    sleep 0.1
  done
  rm -rf --one-file-system -- "$runtime_dir" "$run_dir"
}
trap cleanup EXIT

export XDG_RUNTIME_DIR="$runtime_dir"
export XDG_CACHE_HOME="$run_dir/cache"
export XDG_CONFIG_HOME="$run_dir/config"
export XDG_DATA_HOME="$run_dir/data"
export XDG_STATE_HOME="$run_dir/state"
mkdir -p -m 700 -- "$XDG_RUNTIME_DIR" "$XDG_CACHE_HOME" "$XDG_CONFIG_HOME" "$XDG_DATA_HOME" "$XDG_STATE_HOME"

# Every external open lands in this shim, never in a real browser or URL handler.
mkdir -m 700 -- "$run_dir/bin"
cat > "$run_dir/bin/xdg-open" <<'EOF'
#!/bin/sh
# DESCRIPTION: Record external opens on the private test display.
# USAGE: xdg-open URL
set -eu
printf '%s\n' "$1" > "${TRAME_TEST_OPENED:-/dev/null}"
EOF
chmod 700 "$run_dir/bin/xdg-open"
export PATH="$run_dir/bin:$PATH"
# No OpenURI portal on the private bus, so GPUI's open_url falls back to xdg-open.
mkdir -p -- "$XDG_DATA_HOME/dbus-1/services"
printf '[D-BUS Service]\nName=org.freedesktop.portal.Desktop\nExec=/bin/false\n' \
  > "$XDG_DATA_HOME/dbus-1/services/org.freedesktop.portal.Desktop.service"

if [[ $capture == capture-package.py || $capture == capture-terminal.py || $capture == capture-caret.py || $capture == capture-frames.py || $capture == capture-dock.py || $capture == capture-windows.py || $capture == capture-drawer.py || $capture == capture-popout.py || $capture == capture-idle.py || $capture == capture-final.py ]]; then
  export SHELL=/bin/zsh ZDOTDIR="$run_dir/shell" HISTFILE=/dev/null
  mkdir -m 700 -- "$ZDOTDIR"
  echo "PROMPT='%1~ %# '" > "$ZDOTDIR/.zshrc"
fi
export PYTHONDONTWRITEBYTECODE=1
export QT_QPA_PLATFORM=xcb
export VK_DRIVER_FILES="${LAVAPIPE_ICD:-/usr/share/vulkan/icd.d/lvp_icd.json}"
export LP_NUM_THREADS=${LP_NUM_THREADS:-2}
export TRAME_DESKTOP_TRACE_COMMITS=1
unset WAYLAND_DISPLAY WAYLAND_SOCKET

if [[ ! -r $VK_DRIVER_FILES ]]; then
  echo "Lavapipe ICD could not be read: $VK_DRIVER_FILES" >&2
  exit 1
fi

if [[ ${wayland:-false} == true ]]; then
  unset DISPLAY QT_QPA_PLATFORM
  export XDG_SESSION_TYPE=wayland
  "$project_dir/scripts/dev-data.sh" --ephemeral dbus-run-session -- python3 -B "$project_dir/scripts/$capture" "$@"
  exit
fi

# D-Bus inside Xvfb: activated services (portals, kwalletd) get the private display, never the desktop's.
DISPLAY= "$project_dir/scripts/dev-data.sh" --ephemeral xvfb-run -a -s "-screen 0 $display -nolisten tcp" \
  dbus-run-session -- python3 -B "$project_dir/scripts/$capture" "$@"
