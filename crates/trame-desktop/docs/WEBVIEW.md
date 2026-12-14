# Embedded webviews for rich page blocks

A React page can embed HTML, Mermaid or an Excalidraw scene inside a native GPUI scroll container. The default Cargo feature `webview` builds a helper process: on Linux against WebKitGTK 4.1 and GTK 3, on macOS against WKWebView ([macOS helper](#macos-helper)). The desktop executable launches the helper on the first preview. A `--no-default-features` build omits the helper and diagram bundles. Both builds use the [isolated Linux launcher](../ARCHITECTURE.md#build-and-verify-the-linux-gallery).

## React contract

The following JSX fragment forwards messages to the parent component.

```tsx
<webview html={markup} height="auto" onMessage={({ message }) => handleMessage(message)} />
```

Supply either `html` or `src`. A source can be a `data:text/html` URL or a report on the bound backend (`/report/<id>` or `/report-file?path=…`). The trusted host fetches report HTML. `window.trame.postMessage(value)` delivers JSON to the component. For diagrams, pass the source text in `html` with `kind="mermaid"` or `kind="excalidraw"`. Each library comes from a pinned npm package and loads from the binary. Excalidraw exports a read-only SVG with system font fallbacks.

A numeric height fixes the box in logical pixels. The default `"auto"` uses a script message with the measured body height. The renderer injects the inherited light or dark theme when it creates the document and recreates the document when the theme changes. Payloads are limited to 10 MiB, each snapshot side to 4,096 pixels and each frame to 8,388,608 pixels.

## Compositing and input

X11 and Wayland use the same path. GTK owns a blocking GLib main loop in the helper. Mount, resize, input and document changes schedule work. WebKit snapshots the visible area of an offscreen GTK window in device pixels. On Wayland it uses the primary monitor’s scale even though the window is offscreen. The helper sends that resolution, or the viewport size when a frame would exceed the limits. A reader thread receives the BGRA pixels and wakes GPUI, which uploads the image and paints it under the element’s content mask. Scrolling moves the existing image. Native hit testing places menus above it and directs clicks to the correct block. This costs a frame copy and texture upload per update. A child X11 window or Wayland subsurface would require separate clipping, stacking and input synchronization with GPUI’s window. [WebKit snapshot API](https://webkitgtk.org/reference/webkit2gtk/stable/method.WebView.get_snapshot.html)

One ephemeral context and related views share a WebKit content process. An empty view, created when the helper starts, keeps that process running between previews. Without it, closing the last preview stopped the process and the next preview waited for a new sandboxed one. A warm process also renders faster: loading the same 20 reports a second time in one helper took 3.0 s against 7.9 s for the first pass (Xvfb, lavapipe). WebKitGTK 2.38 or later enforces an opaque document origin. Its policy allows inline scripts and styles, with data URLs for images, media and fonts. The host inlines a block's `<script src>` from the network, fetched and cached like a [network image](../src/renderer/README.md#media-and-styling): a page that loads a library from a CDN, such as a Plotly figure, runs as in a browser. A script that cannot load keeps its tag, so the page shows its own offline fallback. The helper rejects later navigation, denies permissions and restricts socket creation before WebKit starts. A missing library, failed initialization or failed first snapshot displays the source and **Open in browser**. Set `TRAME_DESKTOP_DISABLE_WEBVIEW=1` to exercise that path. The browser action opens an existing report URL or a temporary sandboxed HTML file. [Related WebKit views](https://webkitgtk.org/reference/webkit2gtk/stable/ctor.WebView.new_with_related_view.html)

## Measurements and limits

With WebKitGTK 2.52.6, GTK 3.24.41 and lavapipe, `scripts/headless.sh --webview` measured **512 ms** from first block layout to Mermaid paint on Xvfb. Summed desktop and helper-tree RSS rose **422 MiB** for one diagram and **544 MiB** for five, from a **157 MiB** native baseline. The next four averaged 30 MiB each and all five used one content process. Idle CPU with one visible diagram was **0.79% of one core** over five seconds. Summed RSS counts shared library pages in each process. Virtual KWin Wayland at scale 1 reached first paint in **455 ms**. `scripts/headless.sh --webview --wayland` checks first paint at scale 2.

`scripts/headless.sh --previews` seeds a page with every preview type: HTML blocks and fences, a published report, an HTML file, Mermaid and Excalidraw. It fails when a preview falls back to its source, reloads or receives no frame in edit mode, read mode or Explore. Add `--wayland` to open the page on a virtual output at scale 2. `python3 scripts/preview_fixtures.py ROOT` seeds the same page into a running isolated backend.

These previews support primary clicks and basic keys. GPUI owns scrolling, Tab and app shortcuts. DOM changes trigger snapshots. Continuous video, canvas animation, drag selection and IME inside the block are outside this implementation. [Plugin pages](#plugin-pages) take full input.

## Plugin pages

`<webview appUrl={url} />` embeds a page that the bound backend serves under `/api/plugins/<id>/`, such as the notebook plugin's JupyterLab. The host refuses any other URL. These pages run in a second helper process, started with `--app`. Its sockets may also use IP. Cookies and local storage last for the session. Top-level navigation stays under the plugin's prefix, and other links open in the system browser. Downloads, permissions, dialogs and new windows are refused.

The page fills the element's box. It renders at the window's scale: the WebKit view is that many times larger and zoomed to match. Instead of asynchronous snapshots, the helper copies the damaged rectangle of the offscreen window after each repaint, at most every 8 ms. The host patches its copy of the frame.

A focused page receives every key, as an iframe would, so GPUI and React shortcuts apply only outside it. Clicking outside the page returns the keyboard to the app. Keys reach WebKit as GDK key events with their modifiers. Dead keys compose, and an IME commit inserts its text. Presses, drags, multiple clicks, hover and wheel deltas are forwarded, and the page reports its CSS cursor. An offscreen window can't use the Wayland clipboard, so copy and cut send their text to the host clipboard, and paste shortcuts carry the host clipboard to the page. The helper never claims the primary selection, because Wayland refuses it and WebKit then collapses a drag selection. IME preedit text shows only in the input method's own window.

`scripts/headless.sh --notebook --jupyter <jupyter-lab>` opens a notebook, types and runs a cell, saves and reloads it. It also drag-selects and copies, composes accented text, pastes, scrolls with the wheel and opens the command palette outside the page. On Xvfb with lavapipe, the median latency from keystroke to GPUI paint while typing in a cell was 21–53 ms in six of seven runs. WebKit took 12–24 ms of it, the pipe 1–3 ms, the main-thread queue 0–18 ms and the next paint 6–14 ms. The seventh, with a load average of 25 on 16 cores, measured 97 ms, 55 ms of it in the queue. Set `TRAME_DESKTOP_TRACE_XTEST=1` to print each sample as `webview_input_latency_ms`.

## macOS helper

`src/webview/worker.m` speaks the same protocol on AppKit's main loop. Each view lives in a borderless window placed far off screen, with a nonpersistent data store. A private `trame-doc:` scheme serves each document once, with the Linux policy as a `Content-Security-Policy` header: its `sandbox` gives the opaque origin. A content rule list blocks every other URL, and WebRTC, WebGL and media devices are off. The navigation delegate allows only the document's own load, and the UI delegate refuses dialogs, new windows, file choosers and capture permissions. App pages keep Linux's loopback scope and system-browser links.

Frames come from `takeSnapshotWithConfiguration` at the window's backing scale, or at the requested scale for app pages. WKWebView reports no damage, so the helper polls app pages and sends the rectangle that differs from the last frame: 8 ms after a change, 16 ms within half a second of input, otherwise every 0.5 s. Input arrives as synthesized `NSEvent`s. A focused page's window answers `isKeyWindow`, so the caret shows without activating the helper. With no Edit menu, a ⌘C, ⌘X, ⌘V, ⌘A or ⌘Z the page does not handle runs its editing command from the page script. The helper keeps no warm spare views.
