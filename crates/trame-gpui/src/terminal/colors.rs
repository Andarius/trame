#![allow(clippy::unreadable_literal, reason = "hex RGB color tables")]
#![allow(
    clippy::cast_possible_truncation,
    reason = "pixel, cell and index values are small and in range"
)]
use alacritty_terminal::{
    term::{cell::Flags, color::Colors},
    vte::ansi::{Color, NamedColor, Rgb},
};
use gpui::{Hsla, Rgba, rgba};
use serde_json::Value;

const NAMES: [&str; 16] = [
    "black",
    "red",
    "green",
    "yellow",
    "blue",
    "magenta",
    "cyan",
    "white",
    "brightBlack",
    "brightRed",
    "brightGreen",
    "brightYellow",
    "brightBlue",
    "brightMagenta",
    "brightCyan",
    "brightWhite",
];
// the JetBrains terminal's 16 ANSI colors (BLOCK_TERMINAL_* of its Dark and Light schemes)
const DARK: [u32; 16] = [
    0x000000, 0xf27481, 0x6bcc62, 0xe0ce70, 0x5594fa, 0xc092fa, 0x47ccbd, 0xced0d6, 0x4e5157,
    0xff6b7a, 0x67ff59, 0xffec1a, 0x3399ff, 0xd970ff, 0x40ffe9, 0xffffff,
];
const LIGHT: [u32; 16] = [
    0x000000, 0xc93645, 0x357d1f, 0xb2a400, 0x225cd6, 0x6e32e5, 0x007a80, 0xbec0c5, 0x6c707e,
    0xff5462, 0x3dcc3d, 0xd4bb00, 0x009dff, 0xd659ff, 0x31c4b3, 0xd2d4d9,
];

#[derive(PartialEq)]
pub(super) struct Palette {
    ansi: [u32; 16],
    foreground: u32,
    background: u32,
    cursor: u32,
    pub(super) selection: Hsla,
    pub(super) selection_text: Option<Hsla>,
    pub(super) cursor_text: Option<Hsla>,
}

impl Palette {
    pub(super) fn new(theme: Option<&Value>, dark: bool) -> Self {
        let (ink, block) = crate::renderer::ink_and_block(dark);
        let read = |key| {
            theme
                .and_then(|theme| theme.get(key)?.as_str())
                .and_then(hex)
        };
        let opaque = |key, fallback| read(key).map_or(fallback, |color| color >> 8);
        Self {
            ansi: std::array::from_fn(|index| {
                opaque(NAMES[index], if dark { DARK } else { LIGHT }[index])
            }),
            foreground: opaque("foreground", ink),
            background: opaque("background", block),
            cursor: opaque("cursor", 0xc98a63),
            selection: rgba(read("selectionBackground").unwrap_or(0xc98a6355)).into(),
            selection_text: read("selectionForeground").map(|color| rgba(color).into()),
            cursor_text: read("cursorAccent").map(|color| rgba(color).into()),
        }
    }

    pub(super) fn rgb(&self, index: usize, overrides: &Colors) -> Rgb {
        const FOREGROUND: usize = NamedColor::Foreground as usize;
        const BACKGROUND: usize = NamedColor::Background as usize;
        const CURSOR: usize = NamedColor::Cursor as usize;
        const DIM_BLACK: usize = NamedColor::DimBlack as usize;
        const DIM_WHITE: usize = NamedColor::DimWhite as usize;
        const BRIGHT_FOREGROUND: usize = NamedColor::BrightForeground as usize;
        const DIM_FOREGROUND: usize = NamedColor::DimForeground as usize;

        if index < alacritty_terminal::term::color::COUNT
            && let Some(color) = overrides[index]
        {
            return color;
        }
        match index {
            0..=15 => unpack(self.ansi[index]),
            16..=231 => {
                let index = index - 16;
                let values = [0, 95, 135, 175, 215, 255];
                Rgb {
                    r: values[index / 36],
                    g: values[index / 6 % 6],
                    b: values[index % 6],
                }
            }
            232..=255 => {
                let level = ((index - 232) * 10 + 8) as u8;
                Rgb {
                    r: level,
                    g: level,
                    b: level,
                }
            }
            BACKGROUND => unpack(self.background),
            CURSOR => unpack(self.cursor),
            DIM_BLACK..=DIM_WHITE => dim(self.rgb(index - DIM_BLACK, overrides)),
            DIM_FOREGROUND => dim(self.rgb(FOREGROUND, overrides)),
            BRIGHT_FOREGROUND => self.rgb(FOREGROUND, overrides),
            _ => unpack(self.foreground),
        }
    }

    pub(super) fn resolve(&self, color: Color, flags: Flags, overrides: &Colors) -> Hsla {
        let faded = flags.contains(Flags::DIM);
        let color = match color {
            Color::Named(color) if faded => self.rgb(color.to_dim() as usize, overrides),
            Color::Named(color) => self.rgb(color as usize, overrides),
            Color::Indexed(index) if faded && index < 8 => {
                self.rgb(NamedColor::DimBlack as usize + index as usize, overrides)
            }
            Color::Indexed(index) => {
                let color = self.rgb(index as usize, overrides);
                if faded { dim(color) } else { color }
            }
            Color::Spec(color) if faded => dim(color),
            Color::Spec(color) => color,
        };
        Rgba {
            r: f32::from(color.r) / 255.,
            g: f32::from(color.g) / 255.,
            b: f32::from(color.b) / 255.,
            a: 1.,
        }
        .into()
    }

    pub(super) fn named(&self, color: NamedColor, overrides: &Colors) -> Hsla {
        self.resolve(Color::Named(color), Flags::empty(), overrides)
    }
}

fn unpack(color: u32) -> Rgb {
    Rgb {
        r: (color >> 16) as u8,
        g: (color >> 8) as u8,
        b: color as u8,
    }
}

fn dim(color: Rgb) -> Rgb {
    let component = |value: u8| (u16::from(value) * 2 / 3) as u8;
    Rgb {
        r: component(color.r),
        g: component(color.g),
        b: component(color.b),
    }
}

fn hex(color: &str) -> Option<u32> {
    let color = color.strip_prefix('#')?;
    if !color.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    let value = u32::from_str_radix(color, 16).ok()?;
    match color.len() {
        3 | 4 => {
            let value = if color.len() == 3 {
                (value << 4) | 0xf
            } else {
                value
            };
            let expand = |shift: u32, output: u32| (((value >> shift) & 0xf) * 17) << output;
            Some(expand(12, 24) | expand(8, 16) | expand(4, 8) | expand(0, 0))
        }
        6 => Some((value << 8) | 0xff),
        8 => Some(value),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn indexed_colors_follow_the_cube_and_grayscale() {
        let palette = Palette::new(None, false);
        for (index, expected) in [
            (16, 0),
            (21, 0x0000ff),
            (196, 0xff0000),
            (231, 0xffffff),
            (232, 0x080808),
            (255, 0xeeeeee),
        ] {
            assert_eq!(
                palette.rgb(index, &Colors::default()),
                unpack(expected),
                "{index}"
            );
        }
    }

    #[test]
    fn osc_palette_overrides_theme_and_faint_color_uses_the_override() {
        let palette = Palette::new(
            Some(&json!({"red": "#abc", "background": "#121314", "selectionBackground": "#1234"})),
            true,
        );
        let mut colors = Colors::default();
        assert_eq!(palette.rgb(1, &colors), unpack(0xaabbcc));
        assert_eq!(palette.rgb(2, &colors), unpack(0x6bcc62));
        assert_eq!(Palette::new(None, false).rgb(2, &colors), unpack(0x357d1f));
        assert_eq!(palette.rgb(257, &colors), unpack(0x121314));
        assert_eq!(palette.selection, rgba(0x11223344).into());
        colors[1] = Some(unpack(0x9000f0));
        assert_eq!(palette.rgb(1, &colors), unpack(0x9000f0));
        assert_eq!(
            palette.rgb(NamedColor::DimRed as usize, &colors),
            unpack(0x6000a0)
        );
    }
}
