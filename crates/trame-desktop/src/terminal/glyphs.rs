use gpui::{GlyphHinting, GlyphRendering};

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
                .unwrap_or_else(|| gpui::desktop_glyph_hinting().unwrap_or(GlyphHinting::Light)),
            plain_coverage: !self.contrast,
        }
    }
}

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
