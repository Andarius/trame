#![allow(clippy::unreadable_literal, reason = "hex RGB color tables")]
use gpui::{Hsla, Rgba, rgb};

use super::{
    number,
    utility::{arbitrary, modifier, opacity},
};

mod palette;

#[derive(Clone, Copy, PartialEq)]
pub(super) struct Color {
    value: Option<Hsla>,
    opacity: f32,
}

impl Color {
    pub(super) fn fixed(self) -> Option<Hsla> {
        self.value.map(|value| self.resolve(value))
    }

    pub(super) fn resolve(self, current: Hsla) -> Hsla {
        let mut color = self.value.unwrap_or(current);
        color.a *= self.opacity;
        color
    }
}

pub(super) fn utility(value: &str, dark: bool) -> Option<Color> {
    let (value, alpha) = modifier(value);
    let mut color = if let Some(value) = arbitrary(value) {
        let value = value.strip_prefix("color:").unwrap_or(value);
        parse(&value.replace('_', " "), dark)?
    } else {
        parse(value, dark)?
    };
    if let Some(alpha) = alpha {
        let alpha = if let Some(value) = arbitrary(alpha) {
            opacity(value)?
        } else {
            number(alpha)? / 100.0
        };
        color.opacity = alpha.clamp(0.0, 1.0);
    }
    Some(color)
}

pub(super) fn parse(value: &str, dark: bool) -> Option<Color> {
    let value = value.trim();
    if value.eq_ignore_ascii_case("currentcolor") || value == "current" {
        return Some(Color {
            value: None,
            opacity: 1.0,
        });
    }
    let color = if value.starts_with('#') {
        Rgba::try_from(value).ok()?
    } else if let Some(value) = value
        .strip_prefix("var(--color-")
        .and_then(|value| value.strip_suffix(')'))
    {
        rgb(token(value, dark).or_else(|| palette::lookup(value))?)
    } else if let Some(value) = value
        .strip_prefix("rgb(")
        .or_else(|| value.strip_prefix("rgba("))
    {
        parse_rgb(value.strip_suffix(')')?)?
    } else if let Some(value) = value
        .strip_prefix("hsl(")
        .or_else(|| value.strip_prefix("hsla("))
    {
        return Some(Color {
            value: Some(parse_hsl(value.strip_suffix(')')?)?),
            opacity: 1.0,
        });
    } else if value.eq_ignore_ascii_case("transparent") {
        gpui::rgba(0x00000000)
    } else {
        let value = value.to_ascii_lowercase();
        rgb(token(&value, dark)
            .or_else(|| palette::lookup(&value))
            .or_else(|| named(&value))?)
    };
    Some(Color {
        value: Some(color.into()),
        opacity: 1.0,
    })
}

fn parse_rgb(value: &str) -> Option<Rgba> {
    let mut parts = value
        .split(|character: char| character.is_ascii_whitespace() || matches!(character, ',' | '/'))
        .filter(|component| !component.is_empty());
    let mut channel = || {
        let component = parts.next()?;
        let value = if let Some(percent) = component.strip_suffix('%') {
            number(percent)? / 100.0
        } else {
            number(component)? / 255.0
        };
        Some(value.clamp(0.0, 1.0))
    };
    let r = channel()?;
    let g = channel()?;
    let b = channel()?;
    let a = parts.next().map_or(Some(1.0), opacity)?.clamp(0.0, 1.0);
    parts.next().is_none().then_some(Rgba { r, g, b, a })
}

/// CSS `hsl()`/`hsla()` arguments, comma or space separated, with an optional alpha.
fn parse_hsl(value: &str) -> Option<Hsla> {
    let mut parts = value
        .split(|character: char| character.is_ascii_whitespace() || matches!(character, ',' | '/'))
        .filter(|component| !component.is_empty());
    let hue = parts.next()?;
    let hue = number(hue.strip_suffix("deg").unwrap_or(hue))?.rem_euclid(360.0);
    let mut percent = || {
        let value = number(parts.next()?.strip_suffix('%')?)?;
        Some((value / 100.0).clamp(0.0, 1.0))
    };
    let saturation = percent()?;
    let lightness = percent()?;
    let alpha = parts.next().map_or(Some(1.0), opacity)?.clamp(0.0, 1.0);
    parts
        .next()
        .is_none()
        .then(|| gpui::hsla(hue / 360.0, saturation, lightness, alpha))
}

const INK: u32 = 0x1c1f26;

pub(crate) fn ink_and_block(dark: bool) -> (u32, u32) {
    if dark {
        (0xe6e9ef, 0x0e1014)
    } else {
        (INK, 0xeef0f3)
    }
}

pub(super) fn ink() -> Hsla {
    rgb(INK).into()
}

fn token(value: &str, dark: bool) -> Option<u32> {
    let (light, night) = match value {
        "canvas" => (0xf6f7f9, 0x0c0d10),
        "sidebar" => (0xeef0f3, 0x0a0b0d),
        "panel" => (0xffffff, 0x14161b),
        "panel-modal" => (0xfafbfc, 0x171923),
        "card" => (0xeef0f4, 0x1d2129),
        "line" => (0xe2e5ea, 0x232633),
        "line-soft" => (0xedeef1, 0x1a1d24),
        "chipline" => (0xc7ccd6, 0x3a4150),
        "ink" => return Some(ink_and_block(dark).0),
        "ink-soft" => (0x4b5262, 0xa9b2c3),
        "ink-muted" => (0x626a7c, 0x8b93a3),
        "ink-faint" => (0x8a91a0, 0x6b7385),
        "copper" => (0xc98a63, 0xc98a63),
        "copper-ink" => (0x120e0b, 0x120e0b),
        "active" => (0x7bd88f, 0x7bd88f),
        "paused" => (0xe3c567, 0xe3c567),
        "blocked" => (0xe06c75, 0xe06c75),
        "done" => (0x6b7280, 0x6b7280),
        "live" => (0x15803d, 0x7bd88f),
        "wait" => (0xa16207, 0xe3c567),
        "active-row" => (0xeef1f5, 0x1a1d26),
        "hover" => (0xf2f3f6, 0x1b1e26),
        "well" => (0xeef0f4, 0x101219),
        "overlay-border" => (0xccd1da, 0x323649),
        "tab-active" => (0xe7eaf0, 0x272b37),
        "block" => return Some(ink_and_block(dark).1),
        "chip-active-bg" => (0xe3f7ea, 0x12291d),
        "chip-active-border" => (0xbfe8cc, 0x1d4531),
        "chart-1" => (0x2a78d6, 0x3987e5),
        "chart-2" => (0xeb6834, 0xd95926),
        "chart-3" => (0x1baf7a, 0x199e70),
        "chart-4" => (0xeda100, 0xc98500),
        "chart-5" => (0xe87ba4, 0xd55181),
        "chart-6" => (0x008300, 0x008300),
        "chart-7" => (0x4a3aa7, 0x9085e9),
        "chart-8" => (0xe34948, 0xe66767),
        _ => return None,
    };
    Some(if dark { night } else { light })
}

fn named(value: &str) -> Option<u32> {
    Some(match value {
        "black" => 0x000000,
        "silver" => 0xc0c0c0,
        "gray" | "grey" => 0x808080,
        "white" => 0xffffff,
        "maroon" => 0x800000,
        "red" => 0xff0000,
        "purple" => 0x800080,
        "fuchsia" | "magenta" => 0xff00ff,
        "green" => 0x008000,
        "lime" => 0x00ff00,
        "olive" => 0x808000,
        "yellow" => 0xffff00,
        "navy" => 0x000080,
        "blue" => 0x0000ff,
        "teal" => 0x008080,
        "aqua" | "cyan" => 0x00ffff,
        "orange" => 0xffa500,
        "rebeccapurple" => 0x663399,
        _ => return None,
    })
}
