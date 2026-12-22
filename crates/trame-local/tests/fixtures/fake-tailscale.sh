#!/usr/bin/env bash
# DESCRIPTION: Stands in for `tailscale funnel` in the agent tests: logs its arguments, announces a
#   public URL like the real one, then holds it until it is killed.
# USAGE: FAKE_TAILSCALE_LOG=args.log fake-tailscale.sh funnel --yes --https=8443 http://127.0.0.1:PORT
set -euo pipefail

echo "$*" >>"$FAKE_TAILSCALE_LOG"
printf 'Available on the internet:\n\nhttps://box.example.ts.net:8443/\n|-- proxy %s\n\nPress Ctrl+C to exit.\n' "${!#}"
exec sleep 600
