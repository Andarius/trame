#!/usr/bin/env bash
# DESCRIPTION: Generate the hub's TLS material (private CA + server cert, served by
#   the hub API). Runs in the deploy dir on the hub (called by deploy.sh) and in
#   hub/ locally (called by `just db`). Idempotent: existing keys/certs are kept; a server
#   cert that lacks a wanted name is signed again (same key and CA, names only added).
#   Layout (relative to cwd):
#     ca/     ca.key ca.crt                 — never mounted; the CA key stays here
#     certs/  ca.crt server.crt server.key  — mounted into the container
# USAGE: gen-certs.sh init <lan-ip> [dns-name|ip...]   CA + server cert if missing
# EXAMPLES:
#   ./gen-certs.sh init 192.168.1.x "$(hostname)"
#   ./gen-certs.sh init 192.168.1.x "$(hostname)" hub.example.ts.net 100.64.0.x
set -euo pipefail

case "${1:?usage: gen-certs.sh init <lan-ip> [dns-name|ip...]}" in
init)
  ip="${2:?usage: gen-certs.sh init <lan-ip> [dns-name|ip...]}"
  shift 2
  mkdir -p ca certs
  chmod 700 ca
  if [ ! -f ca/ca.key ]; then
    openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
      -keyout ca/ca.key -out ca/ca.crt -subj "/CN=trame-hub-ca"
    chmod 600 ca/ca.key
    echo "created CA (ca/ca.crt)"
  fi
  # DNS:tracker-hub is what clients verify against (stable across IP changes).
  san="IP:$ip,DNS:tracker-hub"
  for name in "$@"; do
    if [[ "$name" =~ ^[0-9.]+$ ]]; then san="$san,IP:$name"; else san="$san,DNS:$name"; fi
  done
  if [ ! -f certs/server.key ]; then
    # macOS rejects server certs over 825 days or without serverAuth ("not standards compliant").
    openssl req -newkey rsa:2048 -nodes -keyout certs/server.key \
      -out certs/server.csr -subj "/CN=tracker-hub"
    openssl x509 -req -in certs/server.csr -CA ca/ca.crt -CAkey ca/ca.key \
      -CAcreateserial -days 825 -out certs/server.crt \
      -extfile <(printf "subjectAltName=%s\nextendedKeyUsage=serverAuth" "$san")
    rm certs/server.csr
    # Postgres wants the key owned by postgres (<=600) or root (<=640); bind mounts
    # keep the host uid, so chown to the image's postgres uid from inside a container.
    docker run --rm -v "$PWD/certs:/c" postgres:18 \
      sh -c 'chown postgres:postgres /c/server.key && chmod 600 /c/server.key'
    echo "created server cert (SAN: $san)"
  else
    have="$(openssl x509 -in certs/server.crt -noout -ext subjectAltName | tail -n 1 | sed 's/IP Address:/IP:/g; s/ //g')"
    all="$have"
    for name in ${san//,/ }; do [[ ",$all," == *",$name,"* ]] || all="$all,$name"; done
    if [ "$all" != "$have" ]; then
      # signs the public key already in the cert: server.key belongs to postgres and stays unread
      openssl x509 -new -subj "/CN=tracker-hub" -CA ca/ca.crt -CAkey ca/ca.key \
        -force_pubkey <(openssl x509 -in certs/server.crt -noout -pubkey) \
        -CAcreateserial -days 825 -out certs/server.crt.new \
        -extfile <(printf "subjectAltName=%s\nextendedKeyUsage=serverAuth" "$all")
      openssl verify -CAfile ca/ca.crt certs/server.crt.new > /dev/null
      mv certs/server.crt.new certs/server.crt
      echo "server cert signed again (SAN: $all); restart trame-hub to load it"
    fi
  fi
  cp -f ca/ca.crt certs/ca.crt
  ;;
*)
  echo "unknown mode: $1 (want init)" >&2
  exit 1
  ;;
esac
