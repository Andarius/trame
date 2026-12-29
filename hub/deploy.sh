#!/usr/bin/env bash
# DESCRIPTION: Deploy the Postgres sync hub to a home server (~/Apps/trame).
#   Copies docker-compose.yml + db/schema.sql, creates .env (password + LAN bind)
#   on first run, then `docker compose up -d` and waits for the healthcheck.
#   Idempotent: re-running redeploys the files and restarts the stack; the
#   existing .env and data volume are kept. schema.sql is re-applied (idempotently)
#   on every deploy once the db is healthy — the hub's migration mechanism.
#   Also installs this checkout's tramecli in ~/.local/bin (TRAME_SKIP_CLI=1 skips it),
#   its hub API (trame-hub, ports 8443 and 8444) in ~/Apps/trame/bin and the link viewer
#   bundle (built here from app/web into app/web/dist-link) in ~/Apps/trame/link-web.
#   Fails unless the hub answers /health on :8443 after the restart.
#   The hub also answers on the TRACKER_ADDRESSES of that .env: names and IPs, comma-separated,
#   where `tailscale` stands for the machine's own there (addresses.sh).
# USAGE: hub/deploy.sh [ssh-host]   (default: $TRACKER_HUB_HOST or 'hub')
# EXAMPLES:
#   just db-deploy
#   hub/deploy.sh my-server
set -euo pipefail

HOST="${1:-${TRACKER_HUB_HOST:-hub}}"
DIR="Apps/trame"
HERE="$(cd "$(dirname "$0")" && pwd)"

ssh "$HOST" "mkdir -p ~/$DIR"
scp -q "$HERE/docker-compose.yml" "$HOST:$DIR/docker-compose.yml"
scp -q "$HERE/../db/schema.sql" "$HOST:$DIR/schema.sql"
scp -q "$HERE/pg_hba.conf" "$HOST:$DIR/pg_hba.conf"
scp -q "$HERE/gen-certs.sh" "$HERE/addresses.sh" "$HOST:$DIR/"
ssh "$HOST" "chmod +x ~/$DIR/gen-certs.sh ~/$DIR/addresses.sh"

# the link viewer bundle, built from this checkout so it can't be stale, then swapped in whole
(cd "$HERE/../app/web" && npm ci --no-audit --no-fund && npm run build:link)
LINK_WEB="$HERE/../app/web/dist-link"
[ -f "$LINK_WEB/link.html" ] || { echo "$LINK_WEB/link.html missing after the build" >&2; exit 1; }
ssh "$HOST" "rm -rf ~/$DIR/link-web.new"
scp -qr "$LINK_WEB" "$HOST:$DIR/link-web.new"
ssh "$HOST" "rm -rf ~/$DIR/link-web.old && { [ ! -d ~/$DIR/link-web ] || mv ~/$DIR/link-web ~/$DIR/link-web.old; } && mv ~/$DIR/link-web.new ~/$DIR/link-web && rm -rf ~/$DIR/link-web.old"

# tramecli from this same checkout, so its protocol matches the hub (`due --send` runs there)
if [ "${TRAME_SKIP_CLI:-}" != 1 ]; then
  (cd "$HERE/.." && cargo build --release --locked -p trame-cli)
  ssh "$HOST" "mkdir -p ~/.local/bin"
  scp -q "$HERE/../target/release/tramecli" "$HOST:.local/bin/tramecli.new"
  # run the staged binary there first: a build for another arch or libc must not replace a working one
  ssh "$HOST" "~/.local/bin/tramecli.new --version && mv ~/.local/bin/tramecli.new ~/.local/bin/tramecli" ||
    { echo "tramecli built here does not run on $HOST; kept its current tramecli" >&2; exit 1; }
fi

# the hub API binary (trame-hub service), staged and checked for missing libraries before it replaces the running one
(cd "$HERE/.." && cargo build --release --locked -p trame-hub)
ssh "$HOST" "mkdir -p ~/$DIR/bin"
scp -q "$HERE/../target/release/trame-hub" "$HOST:$DIR/bin/trame-hub.new"
ssh "$HOST" "! ldd ~/$DIR/bin/trame-hub.new | grep -q 'not found' && mv ~/$DIR/bin/trame-hub.new ~/$DIR/bin/trame-hub" ||
  { echo "trame-hub built here does not run on $HOST; kept its current one" >&2; exit 1; }

ssh "$HOST" bash -s "$DIR" <<'REMOTE'
set -euo pipefail
cd ~/"$1"
if [ ! -f .env ]; then
  LAN_IP=$(ip -4 route get 1.1.1.1 | grep -oP 'src \K[\d.]+')
  {
    echo "POSTGRES_PASSWORD=$(openssl rand -hex 16)"
    echo "TRACKER_BIND=$LAN_IP"
    echo "TRACKER_SCHEMA=./schema.sql"
  } > .env
  chmod 600 .env
  echo "created .env (bind: $LAN_IP)"
fi
# deployed layout is flat (link-web/ beside the compose file), unlike the repo — pin the mount
grep -q TRACKER_LINK_WEB_SRC .env || echo "TRACKER_LINK_WEB_SRC=./link-web" >> .env
grep -q TRACKER_FORMULA_PASSWORD .env || echo "TRACKER_FORMULA_PASSWORD=$(openssl rand -hex 16)" >> .env
# public hostname for share links, routed by the host's Traefik (set your own)
grep -q TRACKER_LINK_HOST .env || echo "TRACKER_LINK_HOST=links.example.com  # ← set me" >> .env
# further names and IPs the hub answers on: a VPN, your own DNS name (none by default)
grep -q TRACKER_ADDRESSES .env || echo "TRACKER_ADDRESSES=  # e.g. tailscale,hub.example.com" >> .env
. ./.env
# shellcheck disable=SC2086 # one word per address
ADDRESSES=$(./addresses.sh list ${TRACKER_ADDRESSES//,/ })
# shellcheck disable=SC2086
./gen-certs.sh init "$TRACKER_BIND" "$(hostname)" $ADDRESSES
# the retired Bun API held :8443 and :8444: free them before trame-hub binds them
if docker inspect trame-api > /dev/null 2>&1; then
  docker rm -f trame-api > /dev/null
  echo "trame-api (Bun) removed; trame-hub takes :8443 and :8444"
fi
docker compose up -d --remove-orphans
for _ in $(seq 30); do
  status=$(docker inspect -f '{{.State.Health.Status}}' trame-db 2>/dev/null || echo starting)
  [ "$status" = healthy ] && break
  sleep 2
done
[ "$status" = healthy ] || { echo "trame-db not healthy: $status" >&2; docker logs --tail 20 trame-db >&2; exit 1; }
# schema.sql is fully idempotent — this is how schema changes reach an existing hub
# (the initdb mount only runs on an empty data volume)
docker exec -i trame-db psql -q -U tracker -d tracker -v ON_ERROR_STOP=1 < schema.sql
echo "schema.sql applied"
# pg_hba.conf is a bind mount — reload so new rules (e.g. the formula role) apply
docker exec trame-db psql -q -U tracker -d tracker -c "select pg_reload_conf()" > /dev/null
# a replaced binary or link bundle is not a config change: restart to load them
docker restart trame-hub > /dev/null
echo "trame-hub restarted"
for _ in $(seq 30); do
  curl -fsSk --max-time 2 "https://$TRACKER_BIND:8443/health" > /dev/null 2>&1 && break
  sleep 1
done
curl -fsSk --max-time 2 "https://$TRACKER_BIND:8443/health" > /dev/null ||
  { echo "trame-hub not answering /health on :8443" >&2; docker logs --tail 20 trame-hub >&2; exit 1; }
echo "hub ready — laptops sync through the API: https://$TRACKER_BIND:8443"
for address in $ADDRESSES; do echo "also: https://$address:${TRACKER_API_PORT:-8443}"; done
# shellcheck disable=SC2086
./addresses.sh forward "$TRACKER_BIND" "${TRACKER_API_PORT:-8443}" $ADDRESSES ||
  echo "TRACKER_ADDRESSES: not all of them work; https://$TRACKER_BIND:8443 does" >&2
echo "per laptop: fetch the CA once (just hub-ca), mint a device token:"
echo "  docker exec trame-hub trame-hub token mint <node-id> [user-id]"
echo "or onboard a guest (new user, device binding and token):"
echo "  docker exec trame-hub trame-hub invite <display-name> <node-id>"
echo "then set hubApi/hubApiToken in the laptop's settings.json"
REMOTE
