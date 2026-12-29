#!/usr/bin/env bash
# DESCRIPTION: Make the hub answer on this machine's Tailscale address too, so laptops reach it away
#   from home. A systemd user socket forwards the port to the hub's LAN address; TLS stays end to end.
#   Not a Docker port: Docker would refuse to start the hub when it comes up before Tailscale.
#   Runs in the deploy dir on the hub (called by deploy.sh). Idempotent.
# USAGE: tailnet.sh names                       this machine's Tailscale name and address, or nothing
#        tailnet.sh forward <lan-ip> [port]     install and start the forwarder (default port: 8443)
# EXAMPLES:
#   ./tailnet.sh forward 192.168.1.x
#   systemctl --user disable --now trame-hub-tailnet.socket     # undo
set -euo pipefail

UNIT=trame-hub-tailnet
PROXY=/usr/lib/systemd/systemd-socket-proxyd
address() { tailscale ip -4 2>/dev/null | head -n 1; }
dns_name() { tailscale status --json --peers=false | grep -oP '"DNSName": *"\K[^"]+' | head -n 1 | sed 's/\.$//'; }

case "${1:?usage: tailnet.sh names | forward <lan-ip> [port]}" in
names)
  ip="$(address)" || true
  [ -z "$ip" ] || printf '%s\n' "$(dns_name || true)" "$ip" | sed '/^$/d'
  ;;
forward)
  lan="${2:?usage: tailnet.sh forward <lan-ip> [port]}" port="${3:-8443}"
  ip="$(address)" || true
  [ -n "$ip" ] || { echo "Tailscale is not running on $(hostname)" >&2; exit 1; }
  [ "$lan" != "$ip" ] && [ "$lan" != 0.0.0.0 ] || { echo "the hub already listens on $ip"; exit 0; }
  [ -x "$PROXY" ] || { echo "$PROXY is missing" >&2; exit 1; }
  dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
  mkdir -p "$dir"
  cat > "$dir/$UNIT.socket" <<UNITFILE
[Unit]
Description=Trame hub on the Tailscale address

[Socket]
ListenStream=$ip:$port
# listens even before Tailscale has the address
FreeBind=yes

[Install]
WantedBy=sockets.target
UNITFILE
  cat > "$dir/$UNIT.service" <<UNITFILE
[Unit]
Description=Trame hub on the Tailscale address: forwards to the LAN one
Requires=$UNIT.socket
After=$UNIT.socket

[Service]
ExecStart=$PROXY $lan:$port
UNITFILE
  systemctl --user daemon-reload
  systemctl --user stop "$UNIT.socket" "$UNIT.service" 2>/dev/null || true
  systemctl --user enable --quiet --now "$UNIT.socket"
  curl -fsSk --max-time 5 "https://$ip:$port/health" > /dev/null || { echo "no answer from the hub on $ip:$port" >&2; exit 1; }
  [ "$(loginctl show-user "$USER" -p Linger --value)" = yes ] ||
    echo "note: this stops when you log out; keep it with: sudo loginctl enable-linger $USER" >&2
  name="$(dns_name || true)"
  echo "away from home, over Tailscale: https://${name:-$ip}:$port"
  ;;
*)
  echo "unknown command: $1 (want names or forward)" >&2
  exit 1
  ;;
esac
