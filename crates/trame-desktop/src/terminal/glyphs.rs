use std::sync::atomic::{AtomicU8, Ordering};

use gpui::{App, GlyphHinting, GlyphRendering};

static DESKTOP_HINTING: AtomicU8 = AtomicU8::new(0);

/// The Text rendering settings; `Desktop` follows the desktop's font hinting.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(super) struct Glyphs {
    hinting: Option<GlyphHinting>,
    contrast: bool,
}

impl Glyphs {
    /// Reads the settings' `desktop`, `slight`, `full` or `none` hinting; anything else follows the desktop.
    pub(super) fn new(hinting: Option<&str>, contrast: bool) -> Self {
        let hinting = match hinting {
            Some("slight") => Some(GlyphHinting::Light),
            Some("full") => Some(GlyphHinting::Full),
            Some("none") => Some(GlyphHinting::None),
            _ => None,
        };
        Self { hinting, contrast }
    }

    /// The portal's hinting is read when painting, so a desktop change applies live.
    pub(super) fn rendering(self) -> GlyphRendering {
        GlyphRendering {
            hinting: self
                .hinting
                .unwrap_or_else(|| desktop_hinting().unwrap_or(GlyphHinting::Light)),
            plain_coverage: !self.contrast,
        }
    }
}

/// The portal's `font-hinting` once read; `None` before, or without a portal.
fn desktop_hinting() -> Option<GlyphHinting> {
    match DESKTOP_HINTING.load(Ordering::Relaxed) {
        1 => Some(GlyphHinting::None),
        2 => Some(GlyphHinting::Light),
        3 => Some(GlyphHinting::Full),
        _ => None,
    }
}

#[cfg(any(target_os = "linux", target_os = "freebsd"))]
fn set_desktop_hinting(name: &str) {
    let value = match name {
        "none" => 1,
        "slight" => 2,
        "medium" | "full" => 3,
        _ => 0,
    };
    DESKTOP_HINTING.store(value, Ordering::Relaxed);
}

/// Follows the desktop portal's `font-hinting` in the background.
#[cfg(any(target_os = "linux", target_os = "freebsd"))]
pub(crate) fn follow_desktop_hinting(cx: &App) {
    use ashpd::desktop::settings::Settings;
    use futures_util::StreamExt as _;

    const SCHEMA: &str = "org.gnome.desktop.interface";
    cx.background_executor()
        .spawn(async {
            let Ok(settings) = Settings::new().await else {
                return;
            };
            if let Ok(hinting) = settings.read::<String>(SCHEMA, "font-hinting").await {
                set_desktop_hinting(&hinting);
            }
            let Ok(mut changes) = settings
                .receive_setting_changed_with_args::<String>(SCHEMA, "font-hinting")
                .await
            else {
                return;
            };
            while let Some(Ok(hinting)) = changes.next().await {
                set_desktop_hinting(&hinting);
            }
        })
        .detach();
}

#[cfg(not(any(target_os = "linux", target_os = "freebsd")))]
pub(crate) fn follow_desktop_hinting(_cx: &App) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_map_to_glyph_rendering() {
        for (hinting, contrast, expected) in [
            (Some("slight"), false, (GlyphHinting::Light, true)),
            (Some("full"), true, (GlyphHinting::Full, false)),
            (Some("none"), false, (GlyphHinting::None, true)),
            // Desktop without a portal falls back to light
            (Some("desktop"), false, (GlyphHinting::Light, true)),
            (None, true, (GlyphHinting::Light, false)),
        ] {
            let rendering = Glyphs::new(hinting, contrast).rendering();
            assert_eq!((rendering.hinting, rendering.plain_coverage), expected);
        }
    }
}
