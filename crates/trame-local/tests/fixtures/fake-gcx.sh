#!/usr/bin/env bash
# DESCRIPTION: Stands in for the Grafana CLI in the agent tests: answers the calls minting a token makes
#   from the files `config`, `accounts` and `key` of $FAKE_GCX, and logs each call in `calls` there.
#   An empty `key` refuses the token.
# USAGE: FAKE_GCX=<dir> fake-gcx.sh --agent org service-accounts list --limit 0 -o json
set -euo pipefail

call="$*"
echo "$call" >>"$FAKE_GCX/calls"

refuse() {
  printf '{"type":"gcx.error","error":{"summary":"%s","details":"403 Forbidden\\n\\ntoken: from-its-config"}}\n' "$1"
  exit 1
}

case "$call" in
  *" config view "*) cat "$FAKE_GCX/config" ;;
  *" service-accounts list --limit 0 "*) cat "$FAKE_GCX/accounts" ;;
  *" service-accounts create ada --role Viewer "*)
    echo '{"type":"gcx.mutation","action":"created","target":{"kind":"ServiceAccount","id":"7","name":"ada"}}'
    ;;
  *" service-accounts create-token 7 "*" --ttl 0 --output-file "*)
    file=${call##* --output-file }
    file=${file%% *}
    [[ $(ls -ld "$(dirname "$file")") == drwx------* && ! -e $file ]] || refuse "not a private new file"
    [[ -s $FAKE_GCX/key ]] || refuse "token refused"
    echo "$6" >"$FAKE_GCX/made"
    cat "$FAKE_GCX/key" >"$file"
    echo '{"type":"gcx.artifact_receipt","action":"created"}'
    ;;
  *" api /api/serviceaccounts/7/tokens "*)
    if [[ -e $FAKE_GCX/made ]]; then
      printf '[{"id":2,"name":"other"},{"id":3,"name":"%s"}]\n' "$(cat "$FAKE_GCX/made")"
    else
      echo '[{"id":2,"name":"other"}]'
    fi
    ;;
  *" service-accounts delete-token 7 3 --force "*) echo '{"type":"gcx.mutation","action":"deleted"}' ;;
  *) refuse "unexpected call: $call" ;;
esac
