#!/usr/bin/env bash
# DESCRIPTION: Build native desktop packages (Linux x86_64, macOS arm64) with pinned PostgreSQL and agent relay.
# USAGE: scripts/rust-package.sh [prepare|cli|deb|appimage|dmg]
# Locally (plugin rebuilds included) it builds without LTO (fast rebuilds); CI, or TRAME_FULL_RELEASE=1
# (bin/quickstart.sh), uses the shipped release profile. Switching between the two rebuilds everything once.
# EXAMPLES: scripts/rust-package.sh deb
#           scripts/rust-package.sh dmg   # on macOS arm64
set -euo pipefail

cd "$(dirname "$0")/.."
mode="${1:-deb}"
platform="$(uname -s)/$(uname -m)"
case "$platform/$mode" in
    Linux/x86_64/prepare|Linux/x86_64/cli|Linux/x86_64/deb|Linux/x86_64/appimage) ;;
    Darwin/arm64/prepare|Darwin/arm64/cli|Darwin/arm64/dmg) ;;
    *) echo "unsupported: $mode on $platform (Linux x86_64: prepare|cli|deb|appimage, macOS arm64: prepare|cli|dmg)" >&2; exit 2 ;;
esac

sha="$(git rev-parse --short HEAD 2>/dev/null || printf src)"
dirty="$(git status --porcelain --untracked-files=normal 2>/dev/null || true)"
export TRAME_BUILD="$sha${dirty:+-dirty}"
# local packages skip LTO and keep incremental: ~6s instead of ~75s per rebuild; CI ships the full profile
if [[ -z "${CI:-}" && -z "${TRAME_FULL_RELEASE:-}" ]]; then
    export CARGO_PROFILE_RELEASE_LTO=false CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16 CARGO_PROFILE_RELEASE_INCREMENTAL=true
    # linuxdeploy's per-library dpkg-query copyright lookups: AppImage bundling ~178s → ~32s; CI keeps them
    export DISABLE_COPYRIGHT_FILES_DEPLOYMENT=1
fi
# psql uses the host's GNU Readline (GPL-3) instead of shipping it in the AppImage
export LINUXDEPLOY_EXCLUDED_LIBRARIES="libreadline.so*"
if [[ "$mode" == cli ]]; then
    cargo build -p trame-cli --release --locked
    mkdir -p dist
    cp target/release/tramecli dist/tramecli
    exit 0
fi

# Keep only what the app runs (postgres, initdb, psql) plus dump/recovery tools; no contrib, headers or docs.
prune_pg() {
    local root="$1" share="$2" file
    for file in "$root"/bin/*; do
        case "$(basename "$file")" in
            postgres|initdb|psql|pg_dump|pg_restore|pg_resetwal|pg_controldata) ;;
            *) rm -f "$file" ;;
        esac
    done
    for file in "$root"/lib/*; do
        case "$(basename "$file")" in
            lib*.so*|lib*.dylib|plpgsql.*|dict_snowball.*|*_and_*) ;;
            *) rm -rf "$file" ;;
        esac
    done
    find "$share/extension" -mindepth 1 ! -name 'plpgsql*' -delete
    rm -rf "$share/man" "$share/doc"
}

# Licence notices of the compiled-in crates and JS packages, plus the project's own, shipped as a resource.
gen_licenses() {
    local dir="$package/licenses"
    rm -rf "$dir"
    mkdir -p "$dir"
    node scripts/third-party-licenses.ts "$dir/THIRD-PARTY-LICENSES.txt"
    cp NOTICE LICENSE-MIT LICENSE-APACHE "$dir/"
}

package="$PWD/.scratch/package"

# Composed plugins' frontends (scripts/compose-plugins.ts): the desktop app embeds them as one bundle.
plugins_bundle() {
    grep -q 'LOCAL_PLUGINS: FrontendPlugin\[\] = \[\];' app/web/src/plugins/local.gen.ts && return
    (cd app/web && TRAME_PLUGINS_WEB_OUT="$package/plugins-web" npx vite build -c vite.plugins.config.ts --logLevel warn)
    export TRAME_DESKTOP_PLUGINS_BUNDLE="$package/plugins-web/plugins.js"
}

pg="$package/pg"
mkdir -p "$package/licenses"
if [[ "$platform" == Darwin/arm64 ]]; then
    # relocatable build: bin/, lib/ and share/ must stay siblings
    name=postgresql-18.6.0-aarch64-apple-darwin
    sum=a257bcdb8aa3301a13d6a5bcec48f8c9517045b7cbae71e50788b2615539e95b
    if [[ ! -x "$pg/usr/lib/postgresql/18/bin/postgres" ]]; then
        mkdir -p "$package/download" "$pg/usr/lib/postgresql/18"
        file="$package/download/$name.tar.gz"
        if [[ ! -f "$file" ]] || ! printf '%s  %s\n' "$sum" "$file" | shasum -a 256 -c - --status; then
            curl -fL --retry 3 "https://github.com/theseus-rs/postgresql-binaries/releases/download/18.6.0/$name.tar.gz" -o "$file"
        fi
        printf '%s  %s\n' "$sum" "$file" | shasum -a 256 -c - --status
        tar -xzf "$file" -C "$pg/usr/lib/postgresql/18" --strip-components 1
    fi
    [[ "$($pg/usr/lib/postgresql/18/bin/postgres --version)" == 'postgres (PostgreSQL) 18.6'* ]]
    [[ -f "$pg/usr/lib/postgresql/18/share/postgres.bki" ]]
    prune_pg "$pg/usr/lib/postgresql/18" "$pg/usr/lib/postgresql/18/share"
    rm -rf "$pg/usr/lib/postgresql/18/include"
    # keep the licence files of the PostgreSQL tarball (shipped as resources)
    mkdir -p "$pg/usr/share/doc/postgresql"
    for f in "$pg"/usr/lib/postgresql/18/{COPYRIGHT*,LICENSE*,copyright*}; do
        [[ -f "$f" ]] && cp "$f" "$pg/usr/share/doc/postgresql/"
    done
    triple=aarch64-apple-darwin
    # Info.plist's LSMinimumSystemVersion; the same value keeps C deps cached across builds
    export MACOSX_DEPLOYMENT_TARGET=12.0
    [[ "$(rustc -vV | sed -n 's/^host: //p')" == "$triple" ]]
    bash scripts/fetch-agent-relay.sh "$package" "$triple"
    if [[ "$mode" == prepare ]]; then
        cargo build -p trame-cli -p trame-sandbox-relay --locked
        cp target/debug/tramecli "$package/tramecli-$triple"
        cp target/debug/trame-sandbox-relay "$package/trame-sandbox-relay-$triple"
        exit 0
    fi
    npm ci --prefix app/web
    gen_licenses
    npm run build --prefix app/web
    cargo build -p trame-cli -p trame-sandbox-relay --release --locked
    bash crates/trame-desktop/scripts/build-hermes.sh
    npm ci --prefix crates/trame-desktop/ui --no-audit --no-fund
    plugins_bundle
    # rich previews still need a WKWebView port: the app offers source and Open in browser
    cargo build -p trame-desktop --release --locked --no-default-features --features wasm-plugins
    bash scripts/macos-app.sh "$package" "$(awk -F '"' '/^version[[:space:]]*=/ { print $2; exit }' crates/trame-local/Cargo.toml)"
    mkdir -p dist/macos
    cp target/release/tramecli dist/macos/tramecli
    exit 0
fi
# a tree from before the copyright files were kept is rebuilt
if [[ -x "$pg/usr/lib/postgresql/18/bin/postgres" && -z "$(find "$pg/usr/share/doc" -name copyright 2>/dev/null)" ]]; then
    rm -rf "$pg"
fi
if [[ ! -x "$pg/usr/lib/postgresql/18/bin/postgres" ]]; then
    if [[ -x .scratch/stage0/pg18/usr/lib/postgresql/18/bin/postgres ]]; then
        cp -a .scratch/stage0/pg18 "$pg"
    else
        mkdir -p "$package/download"
        while read -r name sha; do
            file="$package/download/$name"
            if [[ ! -f "$file" ]] || ! printf '%s  %s\n' "$sha" "$file" | sha256sum -c - --status; then
                curl -fL --retry 3 "https://apt-archive.postgresql.org/pub/repos/apt/pool/main/p/postgresql-18/$name" -o "$file"
            fi
            printf '%s  %s\n' "$sha" "$file" | sha256sum -c - --status
            dpkg-deb -x "$file" "$pg"
        done <<'PACKAGES'
postgresql-18_18.3-1.pgdg24.04+1_amd64.deb 9e8a64afde91dbf818526b8c200a3ed4a6fd1975171b06a31fe0bd378fe8c7c6
postgresql-client-18_18.3-1.pgdg24.04+1_amd64.deb 571d7977a64de78487d7def807e3cfb304a47a2ece3e62cd01018cf39bb4f6ec
PACKAGES
    fi
fi
[[ "$($pg/usr/lib/postgresql/18/bin/postgres --version)" == 'postgres (PostgreSQL) 18.3'* ]]
[[ -f "$pg/usr/share/postgresql/18/postgres.bki" ]]

prune_pg "$pg/usr/lib/postgresql/18" "$pg/usr/share/postgresql/18"
rm -rf "$pg/usr/share/man" "$pg/usr/share/lintian" "$pg/etc"
# keep PostgreSQL's copyright files (shipped as resources); drop the rest of the docs
find "$pg/usr/share/doc" -mindepth 1 ! -type d ! -name copyright -delete
find "$pg/usr/share/doc" -mindepth 1 -type d -empty -delete
[[ -n "$(find "$pg/usr/share/doc" -name copyright)" ]]

triple="$(rustc -vV | sed -n 's/^host: //p')"
[[ "$triple" == x86_64-unknown-linux-gnu ]]
bash scripts/fetch-agent-relay.sh "$package" "$triple"
if [[ "$mode" == prepare ]]; then
    cargo build -p trame-cli -p trame-sandbox-relay --locked
    cp target/debug/tramecli "$package/tramecli-$triple"
    cp target/debug/trame-sandbox-relay "$package/trame-sandbox-relay-$triple"
    exit 0
fi

npm ci --prefix app/web
gen_licenses
npm run build --prefix app/web
cargo build -p trame-cli -p trame-sandbox-relay --release --locked
extra="$package/linux-extra"
rm -rf "$extra"
mkdir -p "$extra"
cp target/release/tramecli target/release/trame-sandbox-relay "$extra/"
cp "$package/agent-relay-$triple" "$extra/agent-relay"
cp -a "$package/licenses" "$extra/licenses"
cp -a app/web/dist "$extra/web"
plugins_bundle
TRAME_PACKAGE_EXTRA="$extra" bash crates/trame-desktop/scripts/package.sh "$mode"
mkdir -p dist/linux
rm -f dist/linux/trame.deb dist/linux/Trame.AppImage
if [[ "$mode" == deb ]]; then
    find crates/trame-desktop/.scratch/package/dist/linux -maxdepth 1 -name 'trame_*_amd64.deb' -newer "$extra" -exec cp '{}' dist/linux/trame.deb \;
    [[ -f dist/linux/trame.deb ]]
    [[ "$(dpkg-deb -c dist/linux/trame.deb)" == *" ./usr/lib/trame/agent-relay"* ]]
else
    find crates/trame-desktop/.scratch/package/dist/linux -maxdepth 1 -name 'Trame-*-x86_64.AppImage' ! -name '*no-webview*' -newer "$extra" -exec cp '{}' dist/linux/Trame.AppImage \;
    [[ -f dist/linux/Trame.AppImage ]]
fi
