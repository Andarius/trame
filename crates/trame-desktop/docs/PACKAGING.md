# Package Trame

Build the unsigned Linux amd64 packages on an Ubuntu 24.04-compatible host. Start with the
[Linux build prerequisites](../ARCHITECTURE.md#build-and-verify-the-linux-gallery). Packaging
also uses curl, dpkg-dev, binutils, util-linux and GNU time. The script fetches a pinned
patchelf. The first build needs network access for pinned resources. No package-manager installation is part of the build.

## Build the Linux packages

Run from the worktree root with the pinned Rust toolchain.

```sh
export CARGO_HOME="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/.build/cargo"
export CARGO_BUILD_JOBS=3
scripts/package.sh prepare
scripts/package.sh deb
scripts/package.sh appimage
ls -lh .scratch/package/dist/linux/
```

The release builds them through `scripts/rust-package.sh deb|appimage` at the repository root,
which also stages the helpers, licences and browser UI (`TRAME_PACKAGE_EXTRA`).

`prepare` stages the PostgreSQL 18 runtime and its licenses in `.scratch/package/pg`.
Both package commands also prepare missing resources. They compile the native executable in
the `dist` Cargo profile with thin LTO and one codegen unit. The binary embeds the Hermes
bytecode, Inter and JetBrains Mono. The default build embeds the WebKit helper and diagram
bundles too. PostgreSQL lives next to the executable under the private application directory.

The default build compiles the rich-block helper against the WebKitGTK 4.1 development
files. The deb recommends the runtime library. On a machine without that library, the board
and editor open normally and rich previews offer source and **Open in browser**. Opening the backend root URL in a standalone browser requires
a separate web build. Add `--no-webview` after `deb` or `appimage` to omit the helper and diagram bundles.
[Webview behavior](WEBVIEW.md)

## Choose the data directory

The packaged application opens Trame's data in `${XDG_DATA_HOME:-$HOME/.local/share}/trame`,
the directory the Tauri app used, so an upgrade keeps its workspace. It discards inherited
`TRACKER_*` settings and Trame's path overrides when starting normally. Development runs with
`scripts/dev-data.sh` keep the pinned backend's scratch confinement.

Set an absolute `XDG_DATA_HOME` to a private directory to test a package on throwaway data.
The launcher rejects symlinks in the data path (on macOS `/tmp` is one). Use a short path so
PostgreSQL's Unix socket name fits the limit (107 bytes on Linux, 103 on macOS).

The deb is the `trame` package: it replaces the Tauri one, installs the app in `/usr/lib/trame`
with `tramecli`, `agent-relay`, `trame-sandbox-relay` and the browser UI beside it, links `trame`
and `tramecli` into `/usr/bin`, and registers `trame-desktop.desktop` as the `trame://` handler.
For example, `trame://page/<PAGE_UUID>` opens a page. A second invocation sends the link to the
running app's private socket. For a standalone AppImage, desktop integration must point the
entry's `Exec` at the AppImage's permanent location and pass `%u`.

The desktop entry has two actions, listed in a task manager's or launcher's menu: **Agents window** sends
`trame://window/agents` and **Bots window** sends `trame://window/bots`. The running app opens or raises that
window; when no app runs, Trame starts and opens it.

## Verify without installing

These commands extract a deb to a private root, run the AppImage through its extraction
runtime, and verify a seeded seven-card board with the shipped PostgreSQL executable.
The capture harness requires the private X11 and lavapipe setup used by the [data probe](DATA.md).
It creates and removes a fresh home and database for each launch.

```sh
out=.scratch/package/dist/linux
deb=$(find "$out" -name 'trame_*_amd64.deb' -print -quit)
image=$(find "$out" -name '*-x86_64.AppImage' ! -name '*no-webview*' -print -quit)
dpkg-deb --info "$deb"
dpkg-deb -c "$deb"
dpkg -x "$deb" .scratch/compare/deb-root
scripts/headless.sh --package --binary .scratch/compare/deb-root/usr/bin/trame-desktop
scripts/headless.sh --package --appimage --binary "$image"
scripts/headless.sh --terminal --font-only --binary .scratch/compare/deb-root/usr/bin/trame-desktop
```

The harness writes `.scratch/shots/m9-{deb,appimage,page,term-font}.png` and
`.scratch/compare/gpui.json`. The deb run calibrates input locations, then repeats with
three fresh workspaces and renderer tracing disabled. Input latency ends when pixels change.

## macOS arm64 development build — verified, 2026-12-10

Tested on macOS 27.2 with Xcode 26.6, Homebrew `cmake` and `ninja`, Node 22 and Rust 1.100.0.
Rich previews are not ported yet, so the build disables the `webview` feature. Run from
`crates/trame-desktop`:

```bash
scripts/build-hermes.sh
npm ci --prefix ui
cargo build -p trame-desktop --locked --no-default-features
scripts/dev-data.sh ../../target/debug/trame-desktop
```

`build.rs` links Hermes against libc++ and CoreFoundation on macOS instead of libstdc++ and
ICU. `scripts/dev-data.sh` runs the pinned arm64 PostgreSQL that
`scripts/rust-package.sh prepare` stages, with a separate data directory under
`.build/pg-scratch`. Debug builds always run trame-local in isolated mode, so they never open
`~/.local/share/trame`. A second launch on the same workspace stops at the workspace lock;
`scripts/dev-data.sh --ephemeral` gives a throwaway one. Verified so far: `--self-test`
passes, the demo workspace seeds, the window opens, and SIGTERM
stops the app and its PostgreSQL cleanly.

Still Linux-only:

- Rich previews: the `webview` feature only builds the WebKitGTK helper.
- `scripts/package.sh` (deb, AppImage) and the `scripts/headless.sh` capture harness.
- Release builds with Hermes bytecode have not been tried on macOS yet.

## macOS arm64 distribution plan — unverified, 2026-11-27

Every step below is proposed and untested for Trame. The target is a drag-to-install DMG
containing `Trame.app` and an `Applications` link. Validation requires an Apple Silicon
Mac, Xcode with Metal tooling and a separate clean test account.

1. **Compile native components.** Build the pinned Hermes source, `hermesc`, JSI and Boost
   Context natively for arm64 with the same deployment target as the Rust host. Generate HBC
   with that matching compiler. Adapt the Linux linker flags in `build.rs` for Apple's C++
   runtime and the ICU dependencies. With GPUI's `runtime_shaders` disabled, its build script
   invokes `xcrun metal` and `xcrun metallib` ahead of time. Verify the embedded shader library
   on a machine without Xcode.
2. **Lay out the bundle.** Put the executable in `Contents/MacOS`, metadata and the private
   URL scheme in `Info.plist`, and icons and licenses in `Contents/Resources`. Give the bundle
   a distinct identifier and use a private Application Support directory. Stage the pinned arm64
   PostgreSQL distribution from Trame's macOS recipe, retaining its relative bin, lib and share
   paths. Locate it from the app bundle, audit dylibs with `otool -L`, fix install names and
   verify server initialization after moving the app to another directory.
3. **Implement rich previews.** Create nonpersistent WKWebViews on the main thread and send
   asynchronous snapshots to GPUI. Port the message bridge, navigation restrictions, input,
   clipping and source fallback. Exercise each in a signed bundle. [Webview design](WEBVIEW.md)
4. **Sign and distribute.** Sign nested Mach-O libraries, helpers and executables inside out
   with Developer ID Application, hardened runtime and timestamps. Sign the app, verify its
   signature, build the read-only DMG and sign the disk image. Submit the DMG with
   `xcrun notarytool submit … --keychain-profile … --wait`, inspect the notarization log,
   staple the accepted ticket and validate it with `xcrun stapler validate`.
   [Apple distribution guide](https://developer.apple.com/documentation/xcode/packaging-mac-software-for-distribution)
   · [Apple notarization guide](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)
5. **Test delivery.** Download the quarantined DMG under a clean account and verify Gatekeeper,
   offline launch, Metal rendering, demo seeding, rich previews, URL handling and clean shutdown
   of PostgreSQL. Record the minimum supported macOS version and distribution size after testing.
