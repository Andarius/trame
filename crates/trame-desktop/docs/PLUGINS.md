# Plugin frontends on GPUI

A Trame frontend plugin ships the same classic JavaScript bundle to the browser and the native app. Build against the web host's React, JSX runtime and `@trame/web-api` externals. The backend manifest supplies the label, glyph, enable switch and routes. Settings → Plugins configures each plugin on this device.

## Loading and compatibility

Before mounting the workspace, the host sets `globalThis.__trame = { React, jsxRuntime, webApi }`. A build made by `scripts/compose-plugins.sh` compiles its plugins bundle into the binary, and that bundle registers first. The host then fetches the script at `/api/plugins/web/wasm/<id>.js` for each `web: true` manifest from `GET /api/plugins`: the installed programs and WASM components. `/api/plugins/web/plugins.js` comes last, so a bundle left by an old install never replaces a package's frontend. A missing composed bundle is normal. `hostEvalScript(name, code)` evaluates each response in the app's Hermes runtime with its route as the source name. The release UI itself loads from embedded bytecode.

A script new to this machine runs from its source, then a background thread compiles it to bytecode under `$XDG_CACHE_HOME/trame-desktop/scripts`. Later starts run the bytecode: 7 ms instead of 106 ms for a 537 KB script. Another source, another Hermes or a damaged file is a miss, which runs the source and compiles it again. The folder can be deleted at any time.

A script appends frontend registrations to `window.__trameRuntimePlugins`. The first registration for an ID wins, including built-ins. A script that throws loses its registrations. Later scripts still load. A composed file is one evaluation unit. Its author must split packages or catch exceptions internally to recover from an exception halfway through its own initialization.

Host API version **1** advertises its capabilities in `webApi.capabilities`. A registration can declare `requires: { version: 1, capabilities: ["panel", "sidebar-column"] }`. Both fields are optional. A version must match exactly and every listed capability must exist. An unmet requirement displays **needs the web UI** with the reason. API checks and component error boundaries help diagnose incompatibility. Plugins share the application's trust and JavaScript globals, as they do on the web. Evaluation has no timeout and cannot interrupt a blocking loop.

## Native web API

| Exports | Native behavior |
| --- | --- |
| `version`, `capabilities` | Integer ABI version and a frozen list of capability names. |
| `getPlugins`, `setPluginEnabled`, `getPluginSettings`, `savePluginSettings`, `getProjects`, `getUdb`, `listUdbs`, `updatePage`, `openInBrowser` | The app's existing API clients, with the web routes, arguments and response shapes. Relative requests use the active backend. |
| `usePluginEnabled`, `openPluginSettings`, `useResolvedTheme` | React subscriptions to enable state and GPUI's light/dark palette. Settings opens the requested plugin. |
| `SidebarColumn`, `createPortal` | An in-flow portal keeps the panel's React context. Pass the provided column ref, or omit the portal target for the window overlay. |
| `Button`, `IconButton`, `Field`, `FieldRow`, `TextInput`, `TextArea`, `Select`, `MenuRow` | Native controls and events. Select supports keyboard navigation and search. Password entry directs users to the web UI. A `FieldRow` value lays out as web block content. |
| `CodeInput` | GPUI only, capability `code-input`: a native code editor for plugins whose browser editor needs a DOM. It has CodeMirror's highlighting, line numbers, fold gutter and placeholders, auto-indent, bracket closing and matching, an async completion list, a keymap of named or custom commands, underlined marks with their message, and a tip under the caret. |
| `Modal`, `Popover`, `appConfirm` | Native overlay, measured anchor or point, and asynchronous confirmation. A full modal occupies the window. |
| `EmptyState`, `EntityIcon`, `ErrorNote`, `StatusDot`, `FIELD_LABEL`, `MENU_LABEL`, `SECTION_LABEL`, `TYPE_GLYPH` | Native components, class strings and property glyph lookup. |
| `timeAgo`, `markOfContent`, `highlightCode` | Relative time, stored block mark lookup and React text spans from the native code tokenizer. Unknown languages return plain text. |
| Type-only exports | `FrontendPlugin`, `PanelProps`, `BlockViewProps`, `PluginBlock`, `PluginBlockData`, `CardFace`, `Block`, `PageDetail`, `Project`, `Session`, `UdbMeta`, `UdbProp`, `Resolved`. The sidebar column is an opaque native ref. |

Panels, per-plugin settings, page headers, card badges and fields, card faces for assigner queries, and inline database actions and empty states have native insertion points. The page editor and read view resolve plugin blocks through `blockOf(type)` even while disabled and supply the web block callbacks. Editors can enumerate `pluginBlocks()` for insertion. An unregistered block retains its source view.

## HTML in plugin markup

The plugin JSX runtime maps HTML to the host's elements. Inline tags become spans and every other tag a block. `style`, `script` and other document tags render nothing. Tables become flex rows of equal cells. `<a href>` opens the system browser and `<select>` the native Select. An `<iframe srcDoc>` renders in the [embedded webview](WEBVIEW.md). Checkbox and radio inputs draw Chromium's box in the copper accent, and a label that wraps one toggles it. Strong, emphasis, code and `pre` keep their browser defaults, and a CSS `box-shadow` string becomes a host shadow or, flat and inset, a border.

The renderer stacks children, so the runtime emulates inline layout. Text and inline boxes flow on lines and wrap by words, as the Markdown reader does, and an inline box in a block keeps its content width. Event targets support `closest()` for tags, classes and attributes.

## Rendering limits

The renderer resolves its Tailwind `className` subset and inline styles. Plugin stylesheets are ignored. Raw DOM access (`document.*`, `DOMParser`), embedded browser editors and general SVG documents require the web UI. JSX `svg` supports icon-sized simple shapes. Plugins can declare a `dom` capability to request that fallback.

The built-in `notebook` uses the notebook backend's Jupyter proxy. It starts or attaches to Jupyter, browses notebooks and runs code cells on a per-document kernel. Native output lasts for the panel session. Exports read the saved notebook. Open in JupyterLab provides editing and interactive widgets. The separate `notebook-cells` plugin adds code-cell blocks to pages; it has no panel, so the two never share a rail entry.

## Plugins that run as their own process

A package in `<data>/plugins/native/<id>/` (`plugin`, `plugin.json`, optional `plugin.js`, `plugin.css` and `mark-roles.json`) needs no composed build. `trame-local` starts the program at boot, restarts it after a crash and stops it on exit. `just plugin-install DIR` builds and installs one. The frontend loads at the next app start.

Two Unix sockets under `<data>/socket` connect them. Trame binds the first and hands it to the program as stdin, so requests wait in it across a restart; it carries `/api/plugins/<id>/*`, WebSockets included. The second serves the plugin's settings reads and database sessions, which run inside Trame's own transactions. A plugin that dies loses its session and its transaction rolls back. The program stops by itself when Trame disappears.

```mermaid
stateDiagram-v2
  [*] --> Starting
  Starting --> Ready: first line of the events stream
  Ready --> Starting: exits, fewer than 3 quick crashes
  Starting --> Refused: no answer in 10 s, cannot start, 3rd quick crash
  Ready --> Refused: 3rd quick crash
  Refused --> Ready: a later try answers
```

Requests queue while a plugin is Starting, reach it when Ready, and get a 503 with the reason when Refused. A crash is quick when the program served for less than 10 s.

`POST /api/plugins/<id>/reload` runs what the package folder now holds. It answers once the outcome is known:

| Status | Body | Meaning |
| --- | --- | --- |
| 200 | the plugin's manifest | the new program answers |
| 200 | `{"removed": id}` | the folder is gone and the plugin stopped |
| 400 | `{"error"}` | the package is not valid; the running plugin was left alone |
| 404 | `{"error"}` | no such package, running or on disk |
| 502 | `{"error"}` | the old program stopped and the new one does not answer |

Only one program per id runs, so the old one stops before the new one starts, and requests get a 503 in between. `scripts/package-plugin.ts` holds the previous package in `plugins/native/.staging-<id>/` until the reload succeeds. On an error it renames that package back and reloads again.

A database session that holds Trame's write lock (`exclusive`, `transaction`, `rehearse`) is dropped after 10 s without a call, after 10 s with a reply the plugin does not read, and after 30 s in total. The total is checked between calls: one slow query runs to its end.

## Composing the live app's plugins

`scripts/compose-plugins.sh` builds a release binary with the native plugins of a `plugins.json`, the live app's format, composed into its backend and their frontend compiled in. Each plugin is taken at the tag `plugins.json` pins, else at its latest release; `--lock` pins the tags and commits a previous build recorded instead.

```sh
scripts/compose-plugins.sh ~/.local/share/trame/plugins.json \
  --backend v0.39.0 --out .scratch/bins/trame-desktop-plugins
scripts/install-trame-data.sh .scratch/bins/trame-desktop-plugins
```

`--out` writes the binary, its backend (`.backend`), the web app with the same plugins (`.web`) and the helpers the backend runs from next to its binary (`.helpers`: `tramecli`, `agent-relay`, `trame-sandbox-relay`); `install-trame-data.sh` installs them as the "Trame" app on Trame's own data.

### Updating the installed app

The installed app updates itself. When Trame or one of its plugins has a newer release, the update banner's **Update now** runs `~/.local/lib/trame-desktop-trame/update`. The script clones Trame at its latest release into `~/.cache/trame/desktop` and runs that release's `compose-plugins.sh` and `install-trame-data.sh`. **Restart** then starts the new build through the launcher, which backs the data up first. The build log is `~/.local/share/trame/plugins-build.log`.

The script needs `git`, `cargo`, Node 22.18 or later with `npm`, `cmake`, `ninja`, `python3`, `curl` and `dpkg-deb`, from the login shell's `PATH`, plus git credentials for a private plugin repository. The first update builds Hermes and every crate; later ones are incremental. A release from before the updater, v0.39.0 and older, is refused: install the build by hand as above.

The script stages this checkout, or with `--backend REF` Trame at that ref with this checkout's `crates/trame-desktop` laid over it. It clones each plugin at its tag and checks the locked commit, runs `gen-plugins.ts` and builds `vite.plugins.config.ts`. It then builds `trame-desktop` in the staged workspace with the bundle in `TRAME_DESKTOP_PLUGINS_BUNDLE`. The stage, `.build/compose-plugins` in the main checkout by default, persists: an isolated run's `.scratch` root lives there, and the next build is incremental. `--reference` also builds the web app with the same plugins, before any GPUI patch.

Frontend code that only works in a browser carries both views and picks one by `webApi.capabilities`, or gets a patch per plugin release, `compat/plugins/OWNER__REPO@TAG.patch`, applied before the GPUI bundle is built. A release without a patch builds unpatched, with a warning. The current patches cover the following code.

| Plugin | Patched for GPUI |
| --- | --- |
| `Andarius/trame-notebook-cells@v0.4.1` | The CodeMirror cell editor uses `CodeInput`, with the leading imports folded at start, kernel completion, quick doc, parameter info, reformat and optimize imports. An imported PyCharm keymap runs its line, comment, indent, fold, case and completion actions; Multiple carets (Alt+click, Ctrl+Alt+Up/Down, Ctrl+D) and the search panel (Ctrl+F: replace, case, regexp, whole word) are native too. Command-mode focus and page order use registered host elements instead of `document` queries. A pandas DataFrame is parsed without `DOMParser`. A Plotly figure renders in the webview, which loads plotly.js through the host. |
| `Andarius/trame-k8s@v0.2.1` | The graph views keep their d3-force layout and draw on the host canvas with their own zoom, pan, drag, hover and click instead of d3 on an SVG DOM. The layout ticks run natively through `globalThis.__trameGpuiForce` (`ui/src/force/native.ts`, `src/force.rs`), with the label and ring forces ported too; positions are bit-identical to d3 on Hermes. |

`scripts/headless.sh --plugins --binary STAGE/target/release/trame-desktop --fixtures STAGE/plugins --reference STAGE/trame/app/web --theme light` captures the plugins on offline fixtures. Its HOME has no kubeconfig or credentials, a fixture `kubectl` answers the k8s plugin, the Cockpit plugin reads its sample fixture, and HTTP goes to a dead proxy. It saves native and web side by sides under `.scratch/parity-plugins/`.

## Backend build

The default release keeps Trame v0.38.0's `wasm-plugins` feature disabled. Composed native plugins and their JS asset route work in this build. Installed WASM components and their individual asset routes require a backend compiled with the feature.

On Linux x86-64, the pre-plugin-host baseline at `7dc1ab9` measured 53,287,856 bytes without Wasmtime and 70,023,088 with it (+15.96 MiB). Release builds took 165.00 s and 235.60 s (+70.60 s) on a Core Ultra 9 285H with Rust 1.100.0, four jobs, separate empty Cargo targets, cached crates and prebuilt Hermes. The comparison uses one run per configuration.

The capture command uses local source checkouts, a staged PostgreSQL 18, Playwright Chromium and optional JupyterLab.

```sh
scripts/test-composed-plugin.sh ~/Projects/trame ~/Projects/trame-plugins
```

The harness builds the tagged Deployments plugin with its sample backend data, opens settings from its sidebar and writes the native captures and web references to `.scratch/shots/`. Pass `--jupyter /absolute/path/to/jupyter-lab` to select a Python environment.
