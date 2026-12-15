#!/usr/bin/env bash
# DESCRIPTION: Build Trame packages for amd64 Ubuntu 24.04 with bundled PostgreSQL 18.
#   deb and appimage also ship what TRAME_PACKAGE_EXTRA holds (scripts/rust-package.sh stages it): tramecli,
#   agent-relay, trame-sandbox-relay, the licence notices and the web app (web/).
# USAGE: [TRAME_PACKAGE_EXTRA=DIR] scripts/package.sh [prepare|deb|appimage] [--no-webview]
# EXAMPLES: scripts/package.sh prepare
#           scripts/package.sh deb --no-webview
#           scripts/package.sh appimage
set -euo pipefail

cd "$(dirname "$0")/.."
mode=${1:-deb}
feature=${2:-}
if [[ $# -gt 2 || ! "$mode" =~ ^(prepare|deb|appimage)$ || ( -n "$feature" && "$feature" != --no-webview ) ]]; then
  echo 'Usage: scripts/package.sh [prepare|deb|appimage] [--no-webview]' >&2
  exit 2
fi
if [[ "$(uname -s)/$(uname -m)" != Linux/x86_64 ]]; then
  echo 'Linux packaging requires an x86_64 Linux host.' >&2
  exit 2
fi

main=$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")
package="$PWD/.scratch/package"
downloads="$package/download"
dist="$package/dist/linux"
pg="$package/pg"
pg_lib=lib/postgresql/18
pg_share=share/postgresql/18
assets="$PWD/packaging/linux"
mkdir -p "$downloads" "$dist"
exec {package_lock}>"$package/lock"
flock "$package_lock"
stage=$(mktemp -d "$package/stage.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT

checksum() {
  printf '%s  %s\n' "$2" "$1" | sha256sum --check --status
}

fetch() {
  local name=$1 sha=$2 url=$3 file="$downloads/$1"
  if [[ ! -f "$file" ]] || ! checksum "$file" "$sha"; then
    curl --fail --silent --show-error --location --retry 3 "$url/$name" --output "$stage/$name"
    checksum "$stage/$name" "$sha"
    mv "$stage/$name" "$file"
  fi
}

pg_ready() {
  local dir=$1
  [[ -x "$dir/usr/$pg_lib/bin/initdb" && -x "$dir/usr/$pg_lib/bin/psql" &&
     -f "$dir/usr/$pg_share/postgres.bki" && -x "$dir/usr/$pg_lib/bin/postgres" &&
     "$("$dir/usr/$pg_lib/bin/postgres" --version)" == 'postgres (PostgreSQL) 18.3 ('* ]]
}

prepare_pg() {
  local prepared="$stage/pg" source="$stage/pg-extracted" file name sha doc
  local pg_url='https://apt-archive.postgresql.org/pub/repos/apt/pool/main/p/postgresql-18'
  local libpq='libpq5_18.3-1.pgdg24.04+1_amd64.deb' patchelf='patchelf_0.18.0-1.1build1_amd64.deb'
  if pg_ready "$pg" && [[ -f "$pg/usr/share/doc/postgresql-18/copyright" &&
                          -f "$pg/usr/share/doc/postgresql-client-18/copyright" &&
                          -f "$pg/usr/$pg_lib/lib/libpq.so.5" ]]; then
    return
  fi
  mkdir -p "$source" "$prepared/usr/$(dirname "$pg_lib")" "$prepared/usr/$(dirname "$pg_share")"
  if pg_ready "$main/.scratch/package/pg"; then
    source="$main/.scratch/package/pg"
  fi
  while read -r name sha; do
    fetch "$name" "$sha" "$pg_url"
    if [[ "$source" == "$stage/pg-extracted" ]]; then
      dpkg-deb -x "$downloads/$name" "$source"
    else
      doc="./usr/share/doc/${name%%_*}/copyright"
      dpkg-deb --fsys-tarfile "$downloads/$name" | tar -x -C "$prepared" "$doc"
    fi
  done <<'PACKAGES'
postgresql-18_18.3-1.pgdg24.04+1_amd64.deb 9e8a64afde91dbf818526b8c200a3ed4a6fd1975171b06a31fe0bd378fe8c7c6
postgresql-client-18_18.3-1.pgdg24.04+1_amd64.deb 571d7977a64de78487d7def807e3cfb304a47a2ece3e62cd01018cf39bb4f6ec
PACKAGES
  cp -a "$source/usr/$pg_lib" "$prepared/usr/$pg_lib"
  cp -a "$source/usr/$pg_share" "$prepared/usr/$pg_share"
  if [[ "$source" == "$stage/pg-extracted" ]]; then
    cp -a "$source/usr/share/doc" "$prepared/usr/share/doc"
  fi
  if ! pg_ready "$prepared"; then
    echo 'Unable to run the packaged PostgreSQL 18.3 on this host.' >&2
    return 1
  fi
  # Keep executables, backend modules and data used by Trame or database recovery.
  for file in "$prepared/usr/$pg_lib"/bin/*; do
    case "${file##*/}" in
      postgres|initdb|psql|pg_dump|pg_restore|pg_resetwal|pg_controldata) ;;
      *) rm "$file" ;;
    esac
  done
  find "$prepared/usr/$pg_lib/lib" -mindepth 1 -maxdepth 1 \
    ! -name 'lib*.so*' ! -name 'plpgsql.*' ! -name 'dict_snowball.*' ! -name '*_and_*' \
    -exec rm -rf -- {} +
  rm -rf "$prepared/usr/$pg_lib/include" "$prepared/usr/$pg_share/contrib" \
    "$prepared/usr/$pg_share/man" "$prepared/usr/$pg_share/doc"
  find "$prepared/usr/$pg_share/extension" -mindepth 1 ! -name 'plpgsql*' -delete
  find "$prepared/usr/share/doc" -mindepth 1 ! -type d ! -name copyright -delete
  find "$prepared/usr/share/doc" -mindepth 1 -type d -empty -delete

  # The PG18 tools use libpq symbols newer than Ubuntu 24.04's default libpq.
  fetch "$libpq" 79915c8c7f8ae908a600e97260491856199311e83c6ea6c4ea4966e89ee1e95c "$pg_url"
  fetch "$patchelf" 962a43e33cd56061522554898557a038ccbb8aa4e1e0f421b2d6f6adf1f80c60 \
    'https://archive.ubuntu.com/ubuntu/pool/universe/p/patchelf'
  dpkg-deb -x "$downloads/$libpq" "$stage/libpq"
  dpkg-deb -x "$downloads/$patchelf" "$stage/patchelf"
  cp -a "$stage/libpq/usr/lib/x86_64-linux-gnu/"libpq.so.5* "$prepared/usr/$pg_lib/lib/"
  install -Dm644 "$stage/libpq/usr/share/doc/libpq5/copyright" "$prepared/usr/share/doc/libpq5/copyright"
  for file in "$prepared/usr/$pg_lib"/bin/*; do
    "$stage/patchelf/usr/bin/patchelf" --add-rpath '$ORIGIN/../lib' "$file"
  done
  "$stage/patchelf/usr/bin/patchelf" --add-rpath '$ORIGIN' "$prepared/usr/$pg_lib/lib/libpqwalreceiver.so"
  rm -rf -- "$pg"
  mv "$prepared" "$pg"
}

build_deb() {
  local libraries installed
  mkdir -p "$stage/debian" "$root/DEBIAN"
  printf 'Source: trame\n\nPackage: trame\nArchitecture: amd64\n' > "$stage/debian/control"
  printf 'libpq 5 trame\n' > "$root/DEBIAN/shlibs"
  libraries=$(cd "$stage" && dpkg-shlibdeps -O --warnings=0 -xtrame \
    "$lib/trame-desktop" "$resources/$pg_lib"/bin/* \
    "$resources/$pg_lib"/lib/*.so "$resources/$pg_lib/lib/libpq.so.5")
  rm "$root/DEBIAN/shlibs"
  installed=$(du -sk "$root" | cut -f1)
  cat > "$root/DEBIAN/control" <<CONTROL
Package: trame
Version: $version
Section: devel
Priority: optional
Architecture: amd64
Maintainer: Trame contributors
Installed-Size: $installed
Depends: ${libraries#shlibs:Depends=}, libvulkan1, libwayland-client0
CONTROL
  if [[ -z "$feature" ]]; then
    printf 'Recommends: libwebkit2gtk-4.1-0\n' >> "$root/DEBIAN/control"
  fi
  printf 'Description: Local-first session tracker for coding work\n Trame tracks coding sessions, pages and comments in a local PostgreSQL database.\n' \
    >> "$root/DEBIAN/control"
  (cd "$root" && find usr -type f -print0 | LC_ALL=C sort -z | xargs -0 md5sum > DEBIAN/md5sums)
  local output="trame_${version}_amd64${suffix}.deb"
  dpkg-deb --root-owner-group --build "$root" "$stage/$output"
  mv "$stage/$output" "$dist/$output"
  printf '%s\n' "$dist/$output"
}

build_appimage() {
  local linuxdeploy=linuxdeploy-x86_64.AppImage appimagetool=appimagetool-x86_64.AppImage
  local runtime=runtime-x86_64 output="Trame-${version}${suffix}-x86_64.AppImage"
  fetch "$linuxdeploy" c20cd71e3a4e3b80c3483cef793cda3f4e990aca14014d23c544ca3ce1270b4d \
    'https://github.com/linuxdeploy/linuxdeploy/releases/download/1-alpha-20251107-1'
  fetch "$appimagetool" ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0 \
    'https://github.com/AppImage/appimagetool/releases/download/1.9.1'
  fetch "$runtime" 2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d \
    'https://github.com/AppImage/type2-runtime/releases/download/20251108'
  chmod +x "$downloads/$linuxdeploy" "$downloads/$appimagetool"
  # Keep Readline with the host for psql (GPL-3).
  "$downloads/$linuxdeploy" --appimage-extract-and-run --appdir "$root" \
    --deploy-deps-only "$lib/trame-desktop" \
    --deploy-deps-only "$resources/$pg_lib/bin" --deploy-deps-only "$resources/$pg_lib/lib" \
    --exclude-library 'libreadline.so*' --desktop-file "$assets/trame-desktop.desktop" \
    --icon-file "$assets/trame-desktop.png" --custom-apprun "$assets/AppRun"
  [[ -f "$root/usr/lib/libpq.so.5" ]]
  rm "$resources/$pg_lib/lib"/libpq.so.5*
  ARCH=x86_64 VERSION="$version" "$downloads/$appimagetool" --appimage-extract-and-run \
    --runtime-file "$downloads/$runtime" --no-appstream --mksquashfs-opt=-processors \
    --mksquashfs-opt=4 "$root" "$stage/$output"
  mv "$stage/$output" "$dist/$output"
  printf '%s\n' "$dist/$output"
}

prepare_pg
if [[ "$mode" == prepare ]]; then
  printf '%s\n' "$pg"
  exit 0
fi

version=$(awk -F '"' '/^version[[:space:]]*=/ { print $2; exit }' ../trame-local/Cargo.toml)
target=${CARGO_TARGET_DIR:-../../target}
features=()
suffix=''
if [[ -n "$feature" ]]; then
  features=(--no-default-features --features wasm-plugins)
  suffix=-no-webview
fi
scripts/build-hermes.sh
if [[ ! -x ui/node_modules/.bin/esbuild ]]; then
  npm ci --prefix ui --no-audit --no-fund
fi
/usr/bin/time -f 'Package profile build: %e s wall, %M KiB peak RSS' \
  cargo build --locked --release -p trame-desktop --target-dir "$target" "${features[@]}"

root="$stage/Trame.AppDir"
if [[ "$mode" == deb ]]; then
  root="$stage/debian/trame"
fi
lib="$root/usr/lib/trame"
resources="$lib/postgres"
doc="$root/usr/share/doc/trame"
mkdir -p "$resources/$(dirname "$pg_lib")" "$resources/$(dirname "$pg_share")" "$doc/licenses"
cp -a "$pg/usr/$pg_lib" "$resources/$pg_lib"
cp -a "$pg/usr/$pg_share" "$resources/$pg_share"
cp -a "$pg/usr/share/doc" "$resources/share/doc"
cp NOTICE "$doc/"
cp licenses/* "$doc/licenses/"
install -Dm755 "$target/release/trame-desktop" "$lib/trame-desktop"
mkdir -p "$root/usr/bin"
ln -s ../lib/trame/trame-desktop "$root/usr/bin/trame"
if [[ -n "${TRAME_PACKAGE_EXTRA:-}" ]]; then
  # the backend runs them from next to its binary; tramecli is on PATH too
  for helper in tramecli agent-relay trame-sandbox-relay; do
    install -m755 "$TRAME_PACKAGE_EXTRA/$helper" "$lib/$helper"
  done
  ln -s ../lib/trame/tramecli "$root/usr/bin/tramecli"
  cp "$TRAME_PACKAGE_EXTRA"/licenses/* "$doc/licenses/"
  # served at / by the backend (config.web_dir = <exe dir>/web)
  cp -a "$TRAME_PACKAGE_EXTRA/web" "$lib/web"
fi
install -Dm644 "$assets/trame-desktop.desktop" "$root/usr/share/applications/trame-desktop.desktop"
install -Dm644 "$assets/trame-desktop.png" "$root/usr/share/icons/hicolor/512x512/apps/trame-desktop.png"
# the desktop entry's Agents and Bots window actions
for icon in agents bots; do
  install -Dm644 "$assets/trame-desktop-$icon-symbolic.svg" \
    "$root/usr/share/icons/hicolor/scalable/apps/trame-desktop-$icon-symbolic.svg"
done

if [[ "$mode" == deb ]]; then
  build_deb
else
  build_appimage
fi
