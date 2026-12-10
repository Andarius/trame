# Vendored taffy

This copy comes from the [taffy 0.9.0 crate](https://crates.io/crates/taffy/0.9.0), which GPUI 0.2.2 pins.
The archive SHA-256 is `a13e5d13f79d558b5d353a98072ca8ca0e99da429467804de959aa8c83c9a004`.
The MIT license ships in `LICENSE.md`. The examples and their manifest entries are omitted.

`distribute_remaining_free_space` in `src/compute/flexbox.rs` takes taffy main's fix: when auto
margins absorb a line's free space, the items are still placed with the main-axis `gap`. In 0.9.0
an `ml-auto` item dropped every gap of its row.

`determine_container_main_size` in `src/compute/flexbox.rs` multiplies a negative max-content flex fraction by the same scaled shrink factor it divided by. In 0.9.0 it used `max(1, shrink) * basis`, so an item with `flex-shrink: 0` and a negative margin took `basis * margin` off an auto-height column (a `-mt-2.5` line cut a page's height by 190 px).
