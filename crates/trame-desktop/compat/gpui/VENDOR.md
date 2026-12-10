# Vendored GPUI

This copy comes from the [GPUI 0.2.2 crate](https://crates.io/crates/gpui/0.2.2).
The archive SHA-256 is `979b45cfa6ec723b6f42330915a1b3769b930d02b2d505f9697f8ca602bee707`.
The Apache 2.0 license ships in `LICENSE-APACHE`. The library sources and build
resources are included. Upstream examples and integration tests and their manifest
entries are omitted.

The Wayland backend dispatches every pointer event. It limits draws to one per
outstanding compositor frame callback. Invalidation, synchronous draws and
next-frame callbacks wake a clean window. The initial XDG handshake commits an
empty surface. After configuration, Vulkan WSI commits the buffer and its
pending Wayland state together.

GPUI 0.2.2 already requests `DisplaySync::Recent`. Blade 0.7.1 tries MAILBOX,
FIFO_RELAXED and IMMEDIATE in that order. Commit `119fc94` described pointer
coalescing and mailbox selection as changes. Its net scheduling change was to
delay the press-state draw on MouseDown.

The sibling `compat/blade-graphics` is based on the 0.7.1 crate (archive SHA-256
`e71cfb73b98eb9f58ee84048aa1bdf4e7497fd20c141b57523499fa066b48fed`).
Its Vulkan backend exposes whether acquire obtained an image and whether present
queued it, and accepts a hook immediately before presentation. GPUI uses this
hook for the Wayland frame callback. An out-of-date result leaves the scene
pending, recreates the swapchain and arms a retry timer. Vulkan suboptimal
success returns a usable image.

The Linux text backend shares bundled font bytes with fontdb.
Text runs merge only when they share a font; a family without any `m` glyph
(symbol and emoji fonts) still loads when requested by name.
`Window::paint_glyph_with` takes a `GlyphRendering`: skrifa light or full autohinting on Linux
and optionally plain coverage, without the mono-sprite contrast and gamma correction.
`desktop_glyph_hinting()` reports the portal's `font-hinting` once read.

A text element keys its cached measurement on the truncation width as well as the wrap width,
so `text_overflow` text first measured at its max-content width is cut with its suffix once
its box is narrower.

Text measures as CSS's `overflow-wrap: normal` does: a min-content query returns the widest run
between wrap opportunities (`LineLayout::min_content_width`), a narrower box wraps a word per line
without breaking it, and a space at the end of a line hangs past the wrap width.
`Style::grid_template_columns` takes CSS track lists (`GridTrack`: lengths, `fr`, `auto`,
`min-content`, `max-content`, `minmax()`), where `grid_cols` only makes equal tracks.

A div's hover listener also runs when a paint finds its hitbox newly under or away from a
still pointer, outside a drag, so hover follows layout changes as a browser's does. A press
keeps the hover: the pointer must leave the hitbox before the listener reports it away.

Cached views keep their prepaint and paint ranges relative to the enclosing cached view, so a
nested view stays reusable when its parent renders again; a parent rendering no longer refreshes
its children. `Window::invalidate_cached_view` makes one view render again, and `Window::redraw`
schedules a frame without `refresh`, which `div` uses for press, drag and focus state.
