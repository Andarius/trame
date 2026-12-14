# Trame on GPUI + Hermes

A native desktop shell for Trame. GPUI (Zed's GPU UI framework) owns the window and the main
thread and paints a retained element tree. React 19 runs on Hermes, statically linked into the
same Rust binary, and drives that tree through a thin JSI bridge. Rich blocks can embed an
optional [system webview](docs/WEBVIEW.md). Node, Bun and esbuild are build-time tools.

For a distributable desktop build, see [Linux packages and the macOS distribution plan](docs/PACKAGING.md).

## Process layout

```
trame-desktop (one binary)
├── main thread: GPUI app loop
│   ├── Hermes runtime (JSI)          React 19 + custom reconciler + the ported Trame UI (HBC)
│   ├── host bridge (C++ ↔ Rust)      ops queue JS→Rust, events Rust→JS, timers, microtasks
│   └── renderer (Rust)               retained tree of nodes → GPUI elements, styles, input, text
├── tokio runtime (worker threads)
│   ├── trame-local::supervise()      the existing backend, in process: axum on 127.0.0.1,
│   │                                 embedded Postgres 18, plugins, pty, MCP
│   └── host I/O                      fetch / WebSocket / EventSource for JS, completed on main
└── pg supervisor (re-exec of the same binary, trame_local::pg::supervisor_args())
```

## Decisions

### Backend: trame-local from the same workspace, in process
`trame-local = { path = "../trame-local", default-features = false }`.
The Tauri shell already runs it exactly this way (`trame_local::supervise(config, ready, stop)`
on a tokio runtime, `pg::supervisor_args()` first thing in `main`), so we copy that 40-line
contract instead of inventing a sidecar protocol. Why not spawn a separate backend binary: two
binaries to package and version-match, an extra process, and the pg supervisor re-exec trick
already expects the shell binary. Why not rewrite: the decision is to keep the backend. A build
on Trame's own data takes the backend from the installed release's tag
(`scripts/compose-plugins.sh --backend vX.Y.Z`), so its schema never runs ahead of Trame.

The UI still talks to the backend over loopback HTTP (`/api/*`, `/api/term/<id>/ws`): the API is
the stable contract the web UI, tramecli and MCP already share, so the ported `api.ts` stays close
to the original. fetch/WebSocket are host objects implemented in Rust (reqwest +
tokio-tungstenite on the tokio runtime), results posted back to the GPUI main thread and resolved
as JS promises there, then microtasks drained.

### JS engine: Hermes, embedded via a thin C++ JSI bridge
From the spike (`explore-libs/gpui-hermes-spike`): Hermes pinned at
`820aa0d4b5fe5d3ed7900e1274211ef561081b3f`, built with CMake into static libs
(`hermesvm_a`, `jsi`, `boost_context`), `cc` compiles `native/bridge.cpp`, Rust sees a small
`extern "C"` surface. Bytecode (`hermesc -O`) is `include_bytes!`'d in release; dev mode loads a
JS bundle from disk for fast iteration. Both profiles link the full static Hermes VM so installed plugin bundles can evaluate
in the app runtime. Release accepts a disk bundle via `TRAME_DESKTOP_BUNDLE`. See the
[plugin host API](docs/PLUGINS.md). Nitro targets React Native's module system and codegen. This host uses JSI
directly.

Bridge shape (the only hot path): JS batches renderer mutations into one flat op buffer per
commit (`create/append/insert/remove/setProps/setText`), flushed once in `resetAfterCommit`
through a single host function. Props are serialized as compact JSON per op (style objects,
className strings, event-handler presence flags); handlers stay in JS, keyed by `(nodeId,
eventName)`. Rust→JS events go through one `dispatchEvent(nodeId, name, payload)` global.
Timers (`setTimeout`/`setInterval`/`requestAnimationFrame`) are GPUI timers owned by Rust;
microtasks drained after every host callback.

### Renderer: port of gpuix's native renderer, transport swapped from napi to JSI
`explore-libs/gpuix` (Apache-2.0) already has a React host config, a retained tree keyed by u64
ids, a style system, text input with IME and selection, scroll, images and a headless test
renderer. We port its `packages/native` renderer and `packages/react` reconciler, replace the
napi layer with our JSI ops buffer, and credit the upstream in `NOTICE`. Cargo pins GPUI 0.2.2
and uses the local patch for [Wayland frame scheduling](docs/PERFORMANCE.md). Its public div,
text, input-event and timer APIs cover the M1a host. Taffy lays out children in React order.
Prepaint and paint visit siblings in z-index order.

### Styling: a Tailwind subset in className
The web UI is styled with Tailwind 4 utility classes plus `styles.css` tokens. The renderer
accepts `className` and resolves a supported Tailwind subset (flex/grid-lite, spacing, sizing,
colors from the Trame theme tokens, borders/radius, typography, overflow, position, opacity,
`hover:`/`focus:`/`dark:` variants) to GPUI styles, cached per class string. Unknown classes are
reported once in dev. This keeps ported components close to their originals; inline `style`
objects map to the same style struct.

### Element set
Host elements: `div`, `span`/text, `button`, `input`, `textarea`, `img`, `svg`-lite (icon paths;
lucide icons are compiled to path data at build time), `scroll` (any `overflow-auto` div),
`canvas` (paint callbacks for charts), `terminal` (native, M4), `richtext` (native block editing).
Floating layers (menus, popovers, tooltips, modals) via a portal root rendered as GPUI deferred
overlays. Focus, tab order, keyboard shortcuts, clipboard and IME are host services.

### Block editor

A page and its card’s specs pane share a document keyed by page ID. Its source of truth is the API’s
block array. Text blocks keep their inline Markdown, including link destinations, todo dates and
decision answers. React sends the focused block’s source and UTF-16 style ranges to `<richtext>`.
The renderer extends the same GPUI input buffer, clipboard and platform IME handler as `<textarea>`.
It maps chip labels back to entire source tokens for selection and deletion. A copied chip retains
its Markdown. Other inline marks show their delimiters while editing. Code fences use the
reader’s tokenizer for live highlighting.

The input handles movement within wrapped lines. React handles block splits, merges, indentation,
drag moves and document undo. The slash menu and formatting toolbar use the caret coordinates
from GPUI. Shift+Up/Down at a block boundary or Shift+click extends a whole-block selection.
Copying it serializes the selected blocks to Markdown. Diagrams and HTML switch between an
editable source block and an [embedded preview](docs/WEBVIEW.md).

Table cells commit with Enter or move with Tab. Row selection supports ranges, reordering and
deletion. Width controls update the same Markdown separator dashes as the web editor’s resize
handles. An interactive HTML block receives its saved data on load and can send updates through
`window.trame.send(data)`.

Long documents measure groups of ordinary paragraphs and retain their height when scrolled
offscreen. The active group, annotated blocks, rich blocks and tab or fold sections stay mounted.

Content saves debounce for 800 ms. Leaving a page flushes pending edits. The document queues
writes to the same page so a slower request cannot overwrite the next edit. Polling checks for
external changes every five seconds and skips focused input, pending writes and in-flight edits.
The page API accepts a whole block array without a version precondition, so simultaneous writers
in different clients can overwrite one another. A failed write keeps the local draft for retry.

### DOM-only libraries in the current UI
| Web UI dependency | Replacement |
|---|---|
| xterm.js | native terminal element: `alacritty_terminal` + GPUI paint, pty via trame-local's WebSocket (M4) |
| CodeMirror (code blocks, SQL, Python) | native rich-text input with the Markdown reader’s TypeScript tokenizer |
| recharts, d3-force graph | `canvas` element + small JS chart code; the sessions graph keeps d3-force, which needs no DOM (M7) |
| dnd-kit | renderer drag events (`onDragStart/Over/Drop`) on host elements (M3) |
| mermaid, excalidraw, HTML blocks and reports | [Optional embedded webview](docs/WEBVIEW.md) with a native source and browser fallback |

### Repo layout
```
Cargo.toml            trame-desktop-shell, the GUI library: it does not depend on trame-local
build.rs              Hermes static libs + bridge.cpp; JS bundle → HBC
native/               bridge.cpp, host.js (globals, timers, fetch shim)
src/                  lib.rs (run), engine.rs (Hermes), bridge ops, renderer/, io.rs
app/                  the trame-desktop binary: main.rs, backend.rs (starts trame-local)
ui/                   package.json, esbuild config, src/ (reconciler + ported Trame UI)
scripts/              build-hermes.sh, headless.sh (Xvfb + lavapipe screenshots), dev.sh
docs/                 PLAN.md, porting notes
.scratch/             isolated Trame data, screenshots, logs (gitignored)
```

### Build and verify the Linux gallery

Run these commands in `crates/trame-desktop` with the workspace's Rust toolchain, a C++ compiler,
Node 22 and npm. A fresh Hermes build also uses CMake and Ninja.

```sh
export CARGO_HOME="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/.build/cargo"
export CARGO_BUILD_JOBS=4
scripts/build-hermes.sh
npm ci --prefix ui --no-audit --no-fund
cargo build --locked --release -p trame-desktop
TRAME_DESKTOP_SCREEN=gallery scripts/dev-data.sh ../../target/release/trame-desktop
```

`scripts/dev.sh` opens the sessions board on isolated demo data. Set `TRAME_DESKTOP_SCREEN=gallery` to open
the gallery. The launcher bundles the TSX and opens a debug window with `TRAME_DESKTOP_BUNDLE`
pointing to the JS file. The release binary embeds optimized bytecode. To select a Hermes build, set
`HERMES_BUILD_DIR` and optionally `HERMES_SOURCE_DIR` (defaults to its sibling `hermes-src`).

```sh
cargo test --locked -p trame-desktop -p trame-desktop-shell
../../target/release/trame-desktop --self-test
scripts/headless.sh --click 166 380 --expect-change 245 314 30 34 --idle 10
```

The harness uses Xvfb, KWin X11, lavapipe, ImageMagick, and Python 3.12+ with Pillow and XTest.
Coordinates are relative to the application window. In `.scratch/shots/`, `gallery.png` shows
**Clicks 0** and `gallery-clicked.png` shows **Clicks 1**. The harness prints the app’s idle CPU
as a percentage of one core and shuts down the private X11 session.

### Dev data isolation
Always `TRAME_ISOLATED=1` with `TRAME_LOCAL_DIR`/root under `.scratch/`, `TRAME_PG_BIN` pointing at
the packaged Postgres 18 binaries, and a port/port-file that cannot collide with the live app.
Headless runs use Xvfb + kwin_x11 + lavapipe (`VK_DRIVER_FILES=.../lvp_icd.json`).
