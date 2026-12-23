#!/usr/bin/env bash
# DESCRIPTION: Stage the pinned agent relay binary for a desktop package.
# USAGE: bash scripts/fetch-agent-relay.sh PACKAGE_DIR RUST_TARGET
# EXAMPLES: bash scripts/fetch-agent-relay.sh .scratch/package x86_64-unknown-linux-gnu
set -euo pipefail

package="$1"
target="$2"
version=v0.5.0
case "$target" in
    x86_64-unknown-linux-gnu)
        asset=agent-relay-linux-amd64
        sha=c5b2d762d7eb7b0719680a2e227ba97f8b88e4b19cf82ff7d6a8740c1b27f654
        ;;
    aarch64-apple-darwin)
        asset=agent-relay-darwin-arm64
        sha=655848aa25a8c560bfb5307f27c3b682f6c1d74d411edb6adacd8564279cd4a5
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
