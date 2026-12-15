#!/usr/bin/env bash
# DESCRIPTION: Lay out Trame.app from the release build (GPUI app, helpers, PostgreSQL, web UI), ad-hoc sign it
#   and pack dist/macos/Trame.dmg. scripts/rust-package.sh dmg runs it after building.
# USAGE: scripts/macos-app.sh <package-dir> <version>
# EXAMPLES: scripts/macos-app.sh .scratch/package 0.43.0
set -euo pipefail

cd "$(dirname "$0")/.."
package=$1
version=$2
[[ "$(uname -s)/$(uname -m)" == Darwin/arm64 && "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
triple=aarch64-apple-darwin
stage=$(mktemp -d "$package/macos.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
app="$stage/Trame.app"
macos="$app/Contents/MacOS"
resources="$app/Contents/Resources"
mkdir -p "$macos" "$resources/postgres/lib/postgresql" "$resources/postgres/doc"

sed "s/@VERSION@/$version/g" crates/trame-desktop/packaging/macos/Info.plist >"$app/Contents/Info.plist"
plutil -lint "$app/Contents/Info.plist" >/dev/null
install -m755 target/release/trame-desktop "$macos/trame"
install -m755 target/release/tramecli "$macos/tramecli"
install -m755 target/release/trame-sandbox-relay "$macos/trame-sandbox-relay"
install -m755 "$package/agent-relay-$triple" "$macos/agent-relay"
# relocatable PostgreSQL: bin/, lib/ and share/ stay siblings
cp -a "$package/pg/usr/lib/postgresql/18" "$resources/postgres/lib/postgresql/18"
cp -a "$package/pg/usr/share/doc/." "$resources/postgres/doc/"
cp -a "$package/licenses" "$resources/licenses"
cp -a app/web/dist "$resources/web"

iconset="$stage/icon.iconset"
mkdir -p "$iconset"
for size in 16 32 128 256 512; do
    sips -z "$size" "$size" app/assets/icon.png --out "$iconset/icon_${size}x${size}.png" >/dev/null
    sips -z $((size * 2)) $((size * 2)) app/assets/icon.png --out "$iconset/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$iconset" -o "$resources/icon.icns"

# inside out: nested Mach-O files first, then the bundle seals them
while IFS= read -r -d '' file; do
    if file -b "$file" | grep -q Mach-O; then
        codesign --force --sign - --timestamp=none "$file"
    fi
done < <(find "$resources" "$macos" -type f -perm -u+x -print0; find "$resources" -name '*.dylib' -print0)
codesign --force --sign - --timestamp=none "$app"
codesign --verify --strict "$app"
"$macos/trame" --self-test

volume="$stage/volume"
mkdir -p "$volume"
mv "$app" "$volume/"
ln -s /Applications "$volume/Applications"
mkdir -p dist/macos
rm -f dist/macos/Trame.dmg
hdiutil create -quiet -volname Trame -srcfolder "$volume" -fs HFS+ -format UDZO dist/macos/Trame.dmg
printf '%s\n' "$PWD/dist/macos/Trame.dmg"
