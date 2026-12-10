# Wayland performance

The raw traces, tables and screenshots behind these numbers (`evidence/`) are not in this repository.

GPUI dispatches every pointer event. A dirty window draws when the compositor
has released its previous frame callback. Once the window is clean, the event
loop sleeps. MouseDown dispatches directly to the application. After the initial
XDG handshake, Vulkan WSI commits pending Wayland state with its buffer.
The draw requests a callback immediately before presentation. If acquire or
present returns out-of-date, GPUI retains the pending scene, recreates the
swapchain and wakes the event loop for a retry. A suboptimal acquire succeeds.

Both the baseline and the candidate use upstream GPUI’s `DisplaySync::Recent`.
The measurement driver records the actual mode from each successful
`vkCreateSwapchainKHR` in the GPUI process. Nitro uses GTK on the same Sway
compositor. Earlier trials did not capture GPUI's selected mode.

## Targets and measurement

The Intel Wayland targets are terminal echo and typing at or below 20 ms p50,
idle CPU at or below 0.25% of one core, and main-thread context switches near
Nitro’s. The drawer target is at most 51 ms p50. First populated board should
start without a regression. The presentation target includes tear-free physical
output. No numerical target was set for PSS or software Vulkan.

Each full trial launches a new process with a private demo database. Startup
runs from just before exec to a captured card title matching the calibrated
pixels, after the backend reports seven seeded cards. Observing the seeded API
gives an upper bound on when the backend became ready. The first successful
Vulkan queue present precedes observation of the populated board. The full
trials share OS caches and host load. They log Vulkan milestones
with Wayland protocol tracing disabled. Wake trials enable protocol tracing.

Each full trial records 24 terminal echoes, 100 typed keys, five drawer opens
and 30 seconds idle. Input percentiles pool individual samples. CPU and PSS
cover the app process tree excluding PostgreSQL. Context switches cover the
main thread. Nitro detects new glyph ink on each key. GPUI detects a change in
the editor region and verifies all 100 appended glyph groups at the end.
Process PSS, DRM residency and nominal texture sizes use overlapping accounting.

## Results

Six interleaved full pairs per renderer did not reproduce the original
populated-board penalty of +270 ms on Intel and +217 ms on llvmpipe. Paired
differences (reviewed minus before, p50 / p95) were −85 / +137 ms on Intel
and −3 / +86 ms on llvmpipe. Time from observing the seeded API to matching
the title pixels fell at both percentiles on both renderers. The historical
block runs cannot distinguish cache effects from other host load.

Software Vulkan did map its first frame later in the reviewed build. Six
additional protocol-traced pairs explain the distinction. Both builds
acknowledged first configure in 0.03 / 0.04 ms. The baseline presented a
clear with zero draws. The reviewed build issued 6 / 7 draws in its first
buffer and spent 124 / 160 ms inside the first Vulkan queue present, versus
2.2 / 2.4 ms before. The first buffer attach preceded the frame callback in
both builds. The populated-board data gives no basis for reinstating an
empty initial frame.

Removing the MouseDown bufferless commit preserved the Intel input gains.
In six alternating full pairs of reviewed and fixed binaries, drawer latency
was 35.4 / 78.5 ms with the old path and 36.4 / 65.2 ms without it. Echo
and typing both stayed below 17 ms p50. The separate software full runs
showed a drawer cost of 67 / 115 ms on the fix, versus 51 / 86 ms reviewed.

On Intel, sending the external rename two seconds after an unchanged poll
reproduced the historical three-second wait. Before and after, the next
five-second workspace timer issued a conditional board GET with the new title.
Write-to-request was 2,999 / 3,000 ms before and 2,999 / 3,003 ms after
(p50 / p95). Response-to-visible-title took 36 / 43 ms and 37 / 43 ms.
The probe saw the application commit and buffer attach without input or
configure. The original 3,080 ms observation had no wake-source trace.

Three trials per binary verified resize, fractional scale, focus loss and
return, a pending frame callback across a hidden workspace, an IME commit and
a persisted card drag. Each fixed trial also forced an out-of-date acquire on
an idle resize. The swapchain was recreated and a new buffer committed before
a second configure or input. Changed pixels were observed 62 / 70 ms after
the resize. Acquire failure was injected. Driver-originated failure at
queue present was not forced.

The existing timer animation, caret and unsolicited PTY output checks also pass
on the fixed Intel build.

The original source-to-binary and test attestations were handwritten
and have been removed. The raw timing rows retain their measured ELF digests.

## Reproduce

`scripts/wayland-perf/` depends on the external M9 Python harness in
`~/Projects/trame-nitro`, revision `8629ed33957a53cbe262f107b208fe87d7cd8064`.
Use a prepared worktree of that revision. Its `docs/PACKAGING.md` describes
the extracted Nitro package and GPUI reference deb. The runner needs its
`scripts/compare_gpui.py`, `compare_measure.py`, `compare_namespace.py`,
`harness/`, pinned Wayland tools, both extracted packages and seven-card seed.
It copies and patches the harness in a temporary directory. Every GUI launch
uses bubblewrap, a new headless Sway session, private D-Bus, private HOME,
and a disposable PostgreSQL instance. The host must allow user namespaces.

Run the following in Bash from the GPUI performance worktree. Build serially with the
same toolchain, locked release profile, Hermes compiler and local
`ui/node_modules` installed from `ui/package-lock.json` in each source checkout.
Use the packaged GPUI backend's Cargo cache so its compiled scratch location
matches the namespace mount. The baseline, reviewed and fixed source revisions
are in their generated build records.

```bash
nitro="$HOME/Projects/trame-nitro"
m9="$nitro/.worktrees/r1"
main=$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")
out="$PWD/.scratch/reproduce"
mkdir -p "$out"
export CARGO_BUILD_JOBS=3 RUSTC_WRAPPER= CARGO_HOME="$main/.build/cargo" TRAME_UPDATE_REPO=none
free -g
JOBS=3 scripts/build-hermes.sh
git worktree add --detach "$out/baseline" 2fe4a58
git worktree add --detach "$out/reviewed" 5afacb8
# Install npm dependencies locally in the baseline, reviewed and candidate sources.
for src in "$out/baseline" "$out/reviewed" "$PWD"; do (cd "$src/ui" && npm ci); done
for case in before reviewed after; do
  case "$case" in before) src="$out/baseline";; reviewed) src="$out/reviewed";; after) src="$PWD";; esac
  dest="$out/builds/$case"
  if [[ "$case" == after ]]; then dest="$out"; fi
  free -g
  python3 -B scripts/wayland-perf/provenance.py build "$src" "$dest" \
    --target-dir "$out/target" --binary-output "$out/$case.elf"
done
free -g
python3 -B scripts/wayland-perf/provenance.py test "$PWD" "$out" --target-dir "$out/target"
```

The builds record the JS and bytecode
hashes, executable SHA-256, Git revision, toolchain and Cargo exit status. The
test record contains the command, exit status, suite totals and raw test log.

Build the hardware wlroots variant against Nitro's pinned Wayland prefix.
Use a fresh output directory for each command.

```bash
export PKG_CONFIG_PATH="$nitro/.build/wayland/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
meson setup --buildtype release --wrap-mode nodownload -Dc_std=c11 '-Dbackends=[]' \
  -Drenderers=gles2 -Dallocators=gbm -Dsession=disabled -Dxwayland=disabled \
  -Dcolor-management=disabled -Dexamples=false "$out/wlr" "$nitro/.build/wayland/sources/wlroots-0.18.2"
meson compile -C "$out/wlr" -j3
run=(python3 -B scripts/wayland-perf/run.py "$m9")
hw=(--render-node /dev/dri/renderD128 --wlroots "$out/wlr/libwlroots-0.18.so")
"${run[@]}" "$out/interleaved/hardware" --product gpui --binary "$out/reviewed.elf" \
  --full-baseline "$out/before.elf" "${hw[@]}"
"${run[@]}" "$out/interleaved/llvmpipe" --product gpui --binary "$out/reviewed.elf" \
  --full-baseline "$out/before.elf"
"${run[@]}" "$out/first-frame" --product gpui --binary "$out/reviewed.elf" \
  --startup-baseline "$out/before.elf" --trace-startup
"${run[@]}" "$out/final/hardware" --product gpui --binary "$out/after.elf" "${hw[@]}"
"${run[@]}" "$out/final/llvmpipe" --product gpui --binary "$out/after.elf"
"${run[@]}" "$out/final/nitro" --product nitro "${hw[@]}"
"${run[@]}" "$out/click-pairs" --product gpui --binary "$out/after.elf" \
  --full-baseline "$out/reviewed.elf" "${hw[@]}"
```

For wake attribution, use the candidate’s generated release `gallery.js`. Match
its SHA-256 to `js_sha256` in the candidate build record. The wake probe adds
the same JS instrumentation to both executables through `TRAME_DESKTOP_BUNDLE`.
It records which timer issued the conditional board request, when the renamed
card was delivered, the buffer attach, and the first observed changed pixels.
Only the candidate trials arm the one-shot acquire fault after the common checks.

```bash
bundle_sha=$(jq -r '.js_sha256' "$out/build.json")
gallery=$(find "$out/target/release/build" -path '*/out/gallery.js' -exec sha256sum {} + |
  awk -v sha="$bundle_sha" '$1 == sha {print $2; exit}')
"${run[@]}" "$out/wake-pairs" --product gpui --binary "$out/after.elf" \
  --wake-baseline "$out/before.elf" --wake-source "$gallery" "${hw[@]}"
```

The hardware configuration uses the Intel Mesa ICD and GLES2 Sway. Omitting
the render node selects lavapipe and Pixman Sway. Full pairs alternate AB, BA
for six pairs per renderer using a single calibration per series.

To regenerate the follow-up report for a fresh run, include the historical
blocks used for the startup comparison and the original software Nitro
reference. Run the existing timer, caret and PTY smoke with `--wake`.

```bash
"${run[@]}" "$out/final/wake" --product gpui --binary "$out/after.elf" --wake "${hw[@]}"
cp -a evidence/wayland-perf/{hardware,llvmpipe} "$out/"
python3 -B scripts/wayland-perf/summary.py "$out" --round > "$out/round.json"
python3 -B scripts/wayland-perf/summary.py "$out" --round --markdown > "$out/round.md"
```

## Limitations

Blade 0.7.1 tries MAILBOX, FIFO_RELAXED and IMMEDIATE for `DisplaySync::Recent`.
A FIFO-only device reaches upstream’s `.unwrap()` with no match and panics.
The IMMEDIATE fallback permits tearing. Headless capture does not verify physical
scanout, variable refresh or behavior on every desktop compositor.

## Explore

`TRAME_DESKTOP_TRACE_PERF=1` prints `trame_perf` lines on stderr, stamped with
wall-clock milliseconds: each JS turn with its commits (`turn`), each frame's
element count and build, layout, prepaint and total times (`frame`), each
backend request (`fetch`), and the preview pipeline in the host and the
WebKit helper (`webview_*`, `helper_*`).

`scripts/headless.sh --explore-perf --reference <app/web>` copies up to 560
HTML reports from `~/Projects/*/.scratch`, publishes 80 of them, and times
Explore in the native app, then in the v0.37.0 web app on the same backend.
It writes logs, JSON results and screenshots to `.scratch/parity-explore-perf/`.

With 492 files and 80 reports on Xvfb with lavapipe, on a loaded host (p50):

| Step | Before | After | Web |
| --- | --- | --- | --- |
| Open Explore, first time / again | 357 / 425 ms | 114 / 37 ms | 105–146 / 82–114 ms |
| Show a report not seen yet | 1,185 ms | 491 ms | 54–75 ms |
| Switch back to a report | 926 ms | 139 ms | 46–60 ms |
| Keystroke in the search, p50 / p95 | 24 / 152 ms | 30 / 60 ms | 8 / 26 ms |
| Frame while scrolling / hovering the list | 75 / 69 ms | 8 / 7 ms | 16.7 ms frame interval |

Three causes. GPUI lays out the whole window on every frame, and the list
made it 3,600 elements; `WindowedRows` now mounts only the rows near the
viewport, for 320–510 elements.
Each preview started a new WebKit content process; an empty view now keeps
it. Fetch bodies crossed into JS as byte arrays that JS decoded itself; text
now arrives as a string. Of the time to show a new report, 370 ms is WebKit
loading and rendering the document in software.
