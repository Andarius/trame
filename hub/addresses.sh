#!/usr/bin/env bash
# DESCRIPTION: Make the hub answer on more addresses than the one Docker publishes (TRACKER_ADDRESSES).
#   A systemd user socket forwards them to that one; TLS stays end to end. Not Docker ports: Docker
#   would refuse to start the hub when it comes up before a VPN has its address.
#   Runs in the deploy dir on the hub (called by deploy.sh). Idempotent.
# USAGE: addresses.sh list [name|ip|tailscale]...            one per line; tailscale = this machine's own there
#        addresses.sh forward <hub-ip> <port> [name|ip]...   forward the IPs; with none, remove the forwarder
# EXAMPLES:
#   ./addresses.sh list tailscale hub.example.com
#   ./addresses.sh forward 192.168.1.x 8443 100.64.0.x 10.8.0.x
set -euo pipefail

UNIT=trame-hub-addresses
PROXY=/usr/lib/systemd/systemd-socket-proxyd
DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
USAGE="usage: addresses.sh list [name|ip|tailscale]... | forward <hub-ip> <port> [name|ip]..."

tailscale_names() {
  local ip
  ip="$(tailscale ip -4 2>/dev/null | head -n 1)" || true
  [ -n "$ip" ] || { echo "TRACKER_ADDRESSES has tailscale, but it is not running on $(hostname)" >&2; return 1; }
  # no name when MagicDNS is off
  tailscale status --json --peers=false | grep -oP '"DNSName": *"\K[^"]+' | head -n 1 | sed 's/\.$//' || true
  echo "$ip"
}

check() {
  [[ "$1" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]] ||
    { echo "TRACKER_ADDRESSES: '$1' is not a name or an IPv4 address" >&2; return 1; }
}

case "${1:?$USAGE}" in
list)
  shift
  for item in "$@"; do
    if [ "$item" = tailscale ]; then
      tailscale_names
    else
      check "$item"
      echo "$item"
    fi
  done
  ;;
forward)
  hub="${2:?$USAGE}" port="${3:?$USAGE}"
  shift 3
  ips=()
  for item in "$@"; do
    check "$item"
    # a name needs no listener, and 0.0.0.0 already covers every address
    if [[ "$item" =~ ^[0-9.]+$ && "$item" != "$hub" && "$hub" != 0.0.0.0 ]]; then ips+=("$item"); fi
  done
  if [ ${#ips[@]} -eq 0 ]; then
    [ -f "$DIR/$UNIT.socket" ] || exit 0
    systemctl --user disable --quiet --now "$UNIT.socket"
    systemctl --user stop "$UNIT.service"
    rm "$DIR/$UNIT.socket" "$DIR/$UNIT.service"
    systemctl --user daemon-reload
    echo "forwarder removed: the hub answers on $hub only"
    exit 0
  fi
  [ -x "$PROXY" ] || { echo "$PROXY is missing" >&2; exit 1; }
  mkdir -p "$DIR"
  {
    printf '[Unit]\nDescription=Trame hub on its other addresses\n\n[Socket]\n'
    printf "ListenStream=%s:$port\n" "${ips[@]}"
    printf '# listens even before a VPN has the address\nFreeBind=yes\n\n[Install]\nWantedBy=sockets.target\n'
  } > "$DIR/$UNIT.socket"
  cat > "$DIR/$UNIT.service" <<UNITFILE
[Unit]
Description=Trame hub on its other addresses: forwards to $hub
Requires=$UNIT.socket
After=$UNIT.socket

[Service]
ExecStart=$PROXY $hub:$port
UNITFILE
  systemctl --user daemon-reload
  systemctl --user stop "$UNIT.socket" "$UNIT.service" 2>/dev/null || true
  systemctl --user enable --quiet --now "$UNIT.socket"
  [ "$(loginctl show-user "$USER" -p Linger --value)" = yes ] ||
    echo "note: this stops when you log out; keep it with: sudo loginctl enable-linger $USER" >&2
  failed=0
  for ip in "${ips[@]}"; do
    curl -fsSk --max-time 5 "https://$ip:$port/health" > /dev/null ||
      { echo "no answer from the hub on $ip:$port: is it an address of $(hostname)?" >&2; failed=1; }
  done
  exit "$failed"
  ;;
*)
  echo "$USAGE" >&2
  exit 1
  ;;
esac
