# Vendored GPUI

This copy comes from the [GPUI 0.3.0 crate](https://crates.io/crates/gpui/0.3.0).
The archive SHA-256 is `92c8921628e3982138048a3f759d156040a440ca299c99977a8472e4c311035c`.
The sibling `compat/gpui_renderer_wgpu` comes from the
[gpui_renderer_wgpu 0.3.0 crate](https://crates.io/crates/gpui_renderer_wgpu/0.3.0)
(archive SHA-256 `4e18c61ed6fc8c58788a14d847138a601f80e35298c7a51c03e5063624ab1a60`).
The Apache 2.0 license ships in each `LICENSE-APACHE`. The library sources and build
resources are included, plus the color test font the renderer's unit tests read. Upstream
examples, benches and integration tests and their manifest entries are omitted.

Wayland frame scheduling, presentation and the portal stay upstream (`gpui_platform_linux`).

The Linux text system (`gpui_renderer_wgpu/src/cosmic_text_system.rs`) loads a family without
any `m` glyph (symbol and emoji fonts) when nothing else in it loads, so it can be requested by
name. `gpui::set_char_fallback` names the family a character falls back to when its run's font
lacks it; a variation selector stays with its base character.
`Window::paint_glyph_with` takes a `GlyphRendering`: skrifa light or full autohinting on Linux
and optionally plain coverage, without the mono-sprite contrast and gamma correction. Plain
coverage is the top bit of the sprite tile's `padding` (`PLAIN_COVERAGE_TILE_FLAG`), which no
renderer reads, so no type shared with the shaders changes; only `shaders.wgsl` reads the flag.
A hinted or plain-coverage glyph is a grayscale mask, never a subpixel sprite.

Text measures as CSS's `overflow-wrap: normal` does: a min-content query returns the widest run
between wrap opportunities (`LineLayout::min_content_width`), a narrower box wraps a word per line
without breaking it, and a space at the end of a line hangs past the wrap width.
`Style::grid_template_columns` takes CSS track lists (`GridTrack`: lengths, `fr`, `auto`,
`min-content`, `max-content`, `minmax()`), where `grid_cols` only makes equal tracks.

An image samples only its own atlas tile (`fs_poly_sprite`): tiles touch, so a scaled image's edges
would otherwise blend in the neighbouring tile.

A press keeps a div's hover: the pointer must leave the hitbox before the listener reports it
away.

Cached views keep their prepaint and paint ranges relative to the enclosing cached view, so a
nested view stays reusable when its parent renders again; a parent rendering no longer refreshes
its children. `Window::invalidate_cached_view` makes one view render again, and `Window::redraw`
schedules a frame without `refresh`, which `div` uses for press, drag and focus state.
