#!/usr/bin/env bash
# DESCRIPTION: Stage the pinned agent relay binary for a desktop package.
# USAGE: bash scripts/fetch-agent-relay.sh PACKAGE_DIR RUST_TARGET
# EXAMPLES: bash scripts/fetch-agent-relay.sh .scratch/package x86_64-unknown-linux-gnu
set -euo pipefail

package="$1"
target="$2"
version=v0.3.0
case "$target" in
    x86_64-unknown-linux-gnu)
        asset=agent-relay-linux-amd64
        sha=1be43c74b5f2703f075f6a66a943c680e344253cddff5b32cb8f6eefe92d2aaa
        ;;
    aarch64-apple-darwin)
        asset=agent-relay-darwin-arm64
        sha=a458791ccfe3c86354eb5099ff7695ac7cb25487e6daa23cbd7f9c4e217f9973
        ;;
    *) echo "unsupported agent relay target: $target" >&2; exit 2 ;;
esac

matches() {
    printf '%s  %s\n' "$sha" "$1" | shasum -a 256 -c --status
}

mkdir -p "$package"
output="$package/agent-relay-$target"
if [[ -f "$output" ]] && matches "$output"; then
    chmod 0755 "$output"
    exit 0
fi
download="$(mktemp "$output.XXXXXX")"
trap 'rm -f -- "$download"' EXIT
curl -fsSL --retry 3 "https://github.com/Andarius/agent-relay/releases/download/$version/$asset" -o "$download"
if ! matches "$download"; then
    echo "agent relay checksum mismatch: $version/$asset" >&2
    exit 1
fi
chmod 0755 "$download"
mv -f -- "$download" "$output"
