# React host elements

Use these host elements when translating a React screen to GPUI. The Linux examples assume a built Hermes VM, installed UI dependencies and the headless tools from the [Linux build instructions](../../ARCHITECTURE.md#build-and-verify-the-linux-gallery).

Run `TRAME_DESKTOP_SCREEN=gallery scripts/dev-data.sh ../../target/release/trame-desktop` from `crates/trame-desktop` to open the gallery with isolated demo data.

## Input, focus and clipboard

Use `value` and `onChange={e => setValue(e.target.value)}` on `input` and `textarea`. Both accept `placeholder`, `autoFocus`, `disabled`, and `defaultValue`. The editor uses GPUI's platform text input handler. Preedit updates send `onCompositionStart` and `onCompositionUpdate`. Committing sends `onCompositionEnd` and then `onChange`. Selection, clipboard shortcuts, grapheme movement and a 64-entry undo history with redo live in the editor entity.

An `input` with `type="password"` draws one dot per character over its value and refuses copy and cut. `type="range"` takes `min`, `max`, `step` and a controlled `value`; a press, drag or arrow key sends `onChange` with `target.value`, a release outside the track still sends `onMouseUp`, and `[&::-webkit-slider-thumb]:` classes style the thumb. `type="file"` opens the platform file dialog on click or `ref.click()` and delivers `File` objects in `target.files`; set `TRAME_DESKTOP_PICK_FILES` to a path list to skip the dialog in captures. `resizeImage(blob, { maxSide, type, quality })` from `reconciler/services` downscales and re-encodes an image in Rust, in place of a canvas. The focused element receives `onKeyUp`.

With `onPaste`, an `input` or `textarea` receives a pasted image, or the images among files copied in a file manager. The event comes with the key press, before anything is read, so a handler can hold back a send that follows at once. `event.files` is a promise:

- It resolves with the images as `File` objects, each typed by its first bytes. One paste reads 64 MiB at most, and files past that are left out.
- It resolves with `[]` when none of the copied files is an image. The text copied with them, if any, is pasted instead.
- It rejects with an `Error` whose message is meant for the user, when nothing could be read, when every image is past the limit, or when the box was removed meanwhile.

A box that has lost the focus still gets its files. When the clipboard holds text and no copied files, the text is pasted and `onPaste` stays silent, except on X11, where an image beside the text wins.

On Wayland the clipboard is read off the UI thread. On X11 and macOS GPUI reads the clipboard itself in the key handler, and only the copied files are read off the UI thread.

Buttons and editors are focusable by default. Set `tabIndex` on another host to make it focusable. Negative values allow imperative focus and skip sequential navigation. Positive values precede zero, with ties in tree order. Tab navigation activates `focus-visible:` styles. `onKeyDown` bubbles through the host tree and then to `window.addEventListener("keydown", fn)`. `preventDefault()` cancels the native key action. `navigator.clipboard.readText()` and `writeText(text)` return promises backed by the GPUI clipboard.

## Refs, measurement and portals

A host ref exposes `focus()`, `blur()`, `click()`, `contains(otherRef.current)`, `querySelector()` for tag names with an optional `:not(:disabled)`, `getBoundingClientRect()`, settable `scrollTop` and `scrollLeft`, `scrollTo({left, top})`, `scrollTo(x, y)` and `scrollIntoView()`. An `onWheel` event on a scroller carries its offsets, so `e.currentTarget.scrollLeft += e.deltaY` scrolls a strip sideways. Rectangles use window-client pixels. GPUI collects them during prepaint and sends the snapshot after drawing. The React build adapter runs application `useLayoutEffect` callbacks against the matching frame, including on first mount. An intervening commit discards stale geometry. Unmount cancels a queued effect. Between frames, reads return the last delivered bounds. Virtual rows outside the paint range have an empty rect and can still be scrolled into view by ref.

Import `createPortal` from `react-dom` and `overlayRoot` from the reconciler. A React portal retains React context and paints into GPUI's deferred layer above the window contents. Position a menu using the trigger's `rect.left` and `rect.bottom`, or `onContextMenu` client coordinates. Put the full-window outside-click target before the overlay panel. The [overlay examples](../../ui/src/gallery-interactions.tsx) show a cancellable tooltip timer, Escape handling and focus restoration.

## Scrolling and drag

Use `overflow-auto`, `overflow-y-auto` or `overflow-x-auto`. Scroll handles survive commits and keyed reorders. `onScroll` supplies offsets and viewport/content sizes. Add `virtualRowHeight={32}` for uniform-height direct children. Starting at 64 rows, the renderer keeps logical row IDs and paints the visible range plus overscan. Ordinary containers support variable-sized children through GPUI layout, which costs every element on every frame: for hundreds of variable-height rows, `WindowedRows` in `ui/src/ui` mounts only the chunks near the viewport.

Set `draggable` on the source and `onDrop` on a target. A press followed by movement starts GPUI's native drag. Set MIME-keyed strings in `onDragStart` using `e.dataTransfer.setData(type, text)` and read them in `onDrop` with `getData(type)`. The deepest eligible target receives enter/over/leave transitions. An accepted release sends drop and then end, even when the drop handler remounts the card. Escape cancels the gesture. Supply `dragPreview="Card title"` to label the pointer preview.

## Media and styling

`img` supports image data URLs, file URLs, loopback HTTP(S) without redirects, and network HTTP(S) images. A network image loads on the I/O runtime, up to 16 MiB and five redirects that stay off this machine. It is cached in memory for the session and on disk for a week under `$XDG_CACHE_HOME/trame-desktop/remote`, and a stale copy serves when the network fails. An image that cannot load shows its `alt` text, as a browser does. The GPUI asset cache shares decoded images. Canvas `text` shapes take a `weight` and draw a glyph their font lacks in the face the terminal's fallback picks. Named imports from `lucide-react` retain their package path and shape data at build time. The adapter emits one host `svg` per icon. The usvg/resvg rasterizer handles curves, rounded strokes and joins, with cached pixels for each size, color and stroke width.

Set `systemTheme` on the root to use the window appearance for Trame color tokens and `dark:` utilities. The gallery uses the root `dark` class for its theme setting. Colors accept `hsl()` and `hsla()`. Backgrounds accept an inline `linear-gradient(...)` and the `bg-gradient-to-*` and `bg-linear-*` utilities with `from-*`, `via-*` and `to-*` stops; a GPUI quad holds two stops, so an axis-aligned gradient paints one quad per segment and other angles keep their end stops. `truncate` draws its ellipsis. Styling covers group hover (including named `group/<name>` groups), focus, keyboard-visible focus, pressed and disabled states, equal grid tracks, sibling spacing and dividers, whitespace, text case, tabular numbers, underline colors, placeholder colors, line clamp, word wrapping, pointer suppression, and a top-sticky child within a vertical scroller. `transition` accepts the class and applies the target style immediately. GPUI draws no focus outlines or scrollbars, so `outline-none` and the scrollbar-hiding classes are accepted without effect.

Text sizes itself as in CSS. Its min-content width is its widest word, so a flex item or an `auto` grid track wraps its text before overflowing. A word wider than its box overflows it unless `break-words` or `break-all` lets it break. An inline `gridTemplateColumns` takes a track list with lengths, `fr`, `auto`, `min-content`, `max-content`, `minmax()` and `repeat()`, so one grid of cells lays out like an auto table. A grid with `overflow-x-auto` scrolls the cells that overflow it.

## Limits

The fixed-height optimization requires uniform rows. Animated images display their first frame. The private X11 check exercises dead-key composition. Testing an external IME candidate window requires a desktop session with that IME enabled.

## Linux verification

```sh
export CARGO_HOME="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/.build/cargo"
cargo build --locked --release -p trame-desktop
cargo test --locked -p trame-desktop -p trame-desktop-shell
../../target/release/trame-desktop --self-test
KWIN_COMPOSE=N scripts/headless.sh --m1b --idle 10
```

The private Xvfb run captures PNGs in `.scratch/shots/m1b-*.png`. XTest types, selects, composes a dead key, uses the system clipboard, scrolls to an unpainted row, opens and dismisses portals, and drops a card. Scroll samples time the host draw through GPUI paint, wheel input to paint, and intervals between wheel-driven paints. GPU presentation latency is outside those measurements. Idle CPU is a percentage of one core.
