#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "pixel, cell and index values are small and in range"
)]
use std::{cmp::Ordering, collections::HashSet};

use gpui::{AbsoluteLength, DefiniteLength, FlexDirection, FlexWrap, TextAlign, px, rgba};

use super::{
    Animation, Axis, ClassStyles, Contain, Corner, CssLength, Edge, EdgeGroup, Groups, ObjectFit,
    Slot, Style, TextTransform, Tracking, Variant, Wrap, align_item, color, display, font_weight,
    justify_content, number, overflow, shadow, text_overflow,
};
use crate::fonts;

const POSITION: u16 = 0;
const INSET: u16 = 10;
const Z_INDEX: u16 = 20;
const MARGIN: u16 = 30;
const DISPLAY: u16 = 40;
const VISIBILITY: u16 = 41;
const SIZE: u16 = 50;
const FLEX: u16 = 60;
const CURSOR: u16 = 70;
const POINTER_EVENTS: u16 = 71;
const SELECT: u16 = 72;
const DIRECTION: u16 = 80;
const WRAP: u16 = 81;
const ITEMS: u16 = 82;
const JUSTIFY: u16 = 83;
const GAP: u16 = 84;
const GRID: u16 = 88;
const SELF_ALIGN: u16 = 90;
const OVERFLOW: u16 = 100;
const RADIUS: u16 = 110;
const BORDER_WIDTH: u16 = 130;
const BORDER_STYLE: u16 = 140;
const BORDER_COLOR: u16 = 141;
const DIVIDE_WIDTH: u16 = 142;
const DIVIDE_COLOR: u16 = 143;
const BACKGROUND: u16 = 150;
const BACKGROUND_IMAGE: u16 = 151;
const GRADIENT_STOP: u16 = 152;
const PADDING: u16 = 160;
const TEXT_ALIGN: u16 = 170;
const FONT_FAMILY: u16 = 171;
const FONT_SIZE: u16 = 172;
const LEADING: u16 = 173;
const FONT_WEIGHT: u16 = 174;
const TRACKING: u16 = 175;
const TEXT_OVERFLOW: u16 = 176;
const WHITE_SPACE: u16 = 177;
const TEXT_COLOR: u16 = 178;
const FONT_STYLE: u16 = 179;
const OPACITY: u16 = 180;
const OBJECT_FIT: u16 = 181;
const TEXT_DECORATION: u16 = 182;
const DECORATION_COLOR: u16 = 183;
const TEXT_TRANSFORM: u16 = 184;
const NUMERIC: u16 = 185;
const SHADOW: u16 = 190;
const RING_WIDTH: u16 = 192;
const RING_COLOR: u16 = 193;
const FILTER: u16 = 194;
const ANIMATION: u16 = 195;
const CONTAIN: u16 = 196;

pub(super) fn compile(
    class_name: &str,
    unknown: &mut HashSet<String>,
    groups: &mut Groups,
    dark: bool,
) -> ClassStyles {
    let mut rules = Vec::new();
    let mut styles = ClassStyles::default();
    for candidate in class_name.split_ascii_whitespace() {
        let known = match candidate {
            "group" => {
                styles.groups |= 1;
                true
            }
            "dark" => true,
            _ if no_visible_effect(candidate) => true,
            _ => {
                if let Some(name) = candidate.strip_prefix("group/") {
                    groups.bit(name).map(|bit| styles.groups |= bit).is_some()
                } else if let Some(utility) = candidate.strip_prefix("[&::-webkit-slider-thumb]:") {
                    let thumb = styles.thumb.get_or_insert_with(Style::default);
                    no_visible_effect(utility) || parse(utility, thumb, dark).is_some()
                } else if candidate.starts_with("[&::-moz-range-thumb]:") {
                    // WebKit's thumb rules above style the native range thumb.
                    true
                } else if let Some(utility) = candidate.strip_prefix("placeholder:") {
                    let mut patch = Style::default();
                    let known = parse(utility, &mut patch, dark).is_some();
                    let placeholder = &mut styles.placeholder;
                    placeholder.color = patch.text.color.or(placeholder.color);
                    placeholder.family =
                        patch.text.font_family.clone().or(placeholder.family.take());
                    known && (patch.text.color.is_some() || patch.text.font_family.is_some())
                } else if let Some((variants, group, utility)) = variants(candidate, groups) {
                    let mut patch = Style::default();
                    parse(utility, &mut patch, dark)
                        .map(|order| rules.push((variants, group, order, candidate, patch)))
                        .is_some()
                } else {
                    false
                }
            }
        };
        if !known && unknown.insert(candidate.to_owned()) {
            eprintln!("trame-desktop: unsupported class {candidate:?}");
        }
    }

    // Tailwind orders CSS by variant, property, declaration count, then candidate name.
    rules.sort_unstable_by(|a, b| {
        (a.0, a.2)
            .cmp(&(b.0, b.2))
            .then_with(|| compare_candidates(a.3, b.3))
    });

    for (variants, group, _, _, patch) in rules {
        if variants == 0 {
            styles.base.overlay(patch);
        } else {
            styles.triggers |= variants;
            styles
                .variants
                .entry((variants, group))
                .or_default()
                .overlay(patch);
        }
    }
    styles
}

/// Classes whose CSS effect GPUI never draws: no focus outline, scrollbars or native appearance.
fn no_visible_effect(candidate: &str) -> bool {
    matches!(
        candidate,
        "outline-none"
            | "[scrollbar-width:none]"
            | "[&::-webkit-scrollbar]:hidden"
            | "appearance-none"
            // no textarea grip to hide; GPUI underlines sit at a fixed offset
            | "resize-none"
            | "underline-offset-2"
    )
}

/// Splits the variant prefixes off a candidate. A group hover also returns its group's bit;
/// `None` means a named group could not be interned.
fn variants<'a>(mut candidate: &'a str, groups: &mut Groups) -> Option<(u8, u64, &'a str)> {
    let mut mask = 0;
    let mut group = 0;
    while let Some((prefix, rest)) = candidate.split_once(':') {
        if let Some(name) = prefix.strip_prefix("group-hover/") {
            mask |= Variant::GroupHover.bit();
            group = groups.bit(name)?;
        } else if let Some((variant, _, _)) =
            Variant::ORDERED.iter().find(|(_, name, _)| *name == prefix)
        {
            if matches!(variant, Variant::GroupHover) {
                group = 1;
            }
            mask |= variant.bit();
        } else {
            break;
        }
        candidate = rest;
    }
    Some((mask, group, candidate))
}

fn compare_candidates(mut a: &str, mut b: &str) -> Ordering {
    while let (Some(left), Some(right)) = (a.chars().next(), b.chars().next()) {
        if left.is_ascii_digit() && right.is_ascii_digit() {
            let left_digits = a.bytes().take_while(u8::is_ascii_digit).count();
            let right_digits = b.bytes().take_while(u8::is_ascii_digit).count();
            let left = &a[..left_digits];
            let right = &b[..right_digits];
            let left_number = left.trim_start_matches('0');
            let right_number = right.trim_start_matches('0');
            let order = (left_number.len(), left_number, left).cmp(&(
                right_number.len(),
                right_number,
                right,
            ));
            if order != Ordering::Equal {
                return order;
            }
            a = &a[left_digits..];
            b = &b[right_digits..];
        } else {
            if left != right {
                return left.cmp(&right);
            }
            a = &a[left.len_utf8()..];
            b = &b[right.len_utf8()..];
        }
    }
    a.len().cmp(&b.len())
}

fn parse(class: &str, style: &mut Style, dark: bool) -> Option<(u16, u8)> {
    if let Some(value) = class.strip_prefix("whitespace-") {
        style.set_whitespace(value)?;
        return Some((WHITE_SPACE, 1));
    }
    if let Some(value) = class.strip_prefix("line-clamp-") {
        style.set_line_clamp(if value == "none" {
            None
        } else {
            let lines = arbitrary(value).unwrap_or(value).parse::<usize>().ok()?;
            Some((lines > 0).then_some(lines)?)
        });
        return Some((OVERFLOW, 0));
    }
    if let Some(value) = class.strip_prefix("pointer-events-") {
        style.pointer_events = Some(pointer_events(value)?);
        return Some((POINTER_EVENTS, 1));
    }
    if let Some(value) = class.strip_prefix("select-") {
        style.selectable = Some(selectable(value)?);
        return Some((SELECT, 1));
    }
    if let Some(value) = class.strip_prefix("space-") {
        let (axis, value) = value.split_once('-')?;
        let axis = match axis {
            "x" => Axis::X,
            "y" => Axis::Y,
            _ => return None,
        };
        style.space[axis as usize] = Some(spacing(value, false)?);
        return Some((GAP + 3 + axis as u16, 1));
    }
    let order = match class {
        "italic" => {
            style.text.font_style = Some(gpui::FontStyle::Italic);
            FONT_STYLE
        }
        "underline" => {
            style.text.underline = Some(gpui::UnderlineStyle {
                thickness: px(1.0),
                ..Default::default()
            });
            TEXT_DECORATION
        }
        "line-through" => {
            style.text.strikethrough = Some(gpui::StrikethroughStyle {
                thickness: px(1.0),
                ..Default::default()
            });
            TEXT_DECORATION
        }
        "flex" | "block" | "grid" | "hidden" => {
            style.native.display = display(class);
            DISPLAY
        }
        "visible" | "invisible" => {
            style.native.visibility = Some(if class == "visible" {
                gpui::Visibility::Visible
            } else {
                gpui::Visibility::Hidden
            });
            VISIBILITY
        }
        // Text already flows as inline runs, so the outer display is the box's own layout.
        "inline-block" | "inline-flex" | "inline-grid" => {
            style.native.display = display(&class[7..]);
            DISPLAY
        }
        "uppercase" | "lowercase" | "capitalize" | "normal-case" => {
            style.transform = Some(match class {
                "uppercase" => TextTransform::Uppercase,
                "lowercase" => TextTransform::Lowercase,
                "capitalize" => TextTransform::Capitalize,
                _ => TextTransform::None,
            });
            TEXT_TRANSFORM
        }
        "tabular-nums" | "normal-nums" => {
            style.tabular = Some(class == "tabular-nums");
            NUMERIC
        }
        "flex-row" | "flex-col" | "flex-row-reverse" | "flex-col-reverse" => {
            style.native.flex_direction = Some(flex_direction(&class[5..])?);
            DIRECTION
        }
        "flex-wrap" | "flex-nowrap" | "flex-wrap-reverse" => {
            style.native.flex_wrap = Some(flex_wrap(&class[5..])?);
            WRAP
        }
        "flex-1" | "flex-none" | "flex-auto" | "flex-initial" => {
            let (grow, shrink, basis) = match class {
                "flex-1" => (1.0, 1.0, CssLength::fraction(0.0)),
                "flex-auto" => (1.0, 1.0, CssLength::AUTO),
                "flex-initial" => (0.0, 1.0, CssLength::AUTO),
                _ => (0.0, 0.0, CssLength::AUTO),
            };
            style.flex(grow, shrink, basis);
            FLEX
        }
        "relative" | "absolute" | "static" | "sticky" => {
            style.set_position(class)?;
            POSITION
        }
        "truncate" => {
            style.truncate();
            return Some((OVERFLOW, 0));
        }
        "break-words" | "wrap-break-word" | "break-normal" | "wrap-normal" => {
            style.overflow_wrap = Some(if class.ends_with("normal") {
                Wrap::Normal
            } else {
                Wrap::BreakWord
            });
            WHITE_SPACE
        }
        // and these also let the box shrink below its longest word
        "[overflow-wrap:anywhere]" | "wrap-anywhere" | "break-all" => {
            style.overflow_wrap = Some(Wrap::Anywhere);
            WHITE_SPACE
        }
        "grayscale" | "grayscale-0" => {
            style.grayscale = Some(class == "grayscale");
            FILTER
        }
        // size containment: GPUI may reuse the box's children until something in them changes
        "contain-strict" | "contain-content" | "contain-none" => {
            style.contain = Some(match class {
                "contain-strict" => Contain::Strict,
                "contain-content" => Contain::Content,
                _ => Contain::None,
            });
            CONTAIN
        }
        "animate-pulse" | "animate-spin" | "animate-none" => {
            style.animation = Some(match class {
                "animate-pulse" => Animation::Pulse,
                "animate-spin" => Animation::Spin,
                _ => Animation::None,
            });
            ANIMATION
        }
        "text-ellipsis" | "text-clip" => {
            style.text.text_overflow = overflow_marker(&class[5..]);
            TEXT_OVERFLOW
        }
        "border" => {
            style.edges(Slot::Border, EdgeGroup::All, CssLength::pixels(1.0));
            BORDER_WIDTH
        }
        "border-solid" | "border-dashed" | "border-none" => {
            style.border_style(&class[7..])?;
            BORDER_STYLE
        }
        "rounded" => {
            set_radii(style, ALL_CORNERS, CssLength::pixels(4.0));
            RADIUS
        }
        "ring" => {
            style.ring_width = Some(1.0);
            RING_WIDTH
        }
        "grow" | "shrink" => {
            set_flex_factor(style, class, 1.0);
            FLEX + if class == "shrink" { 1 } else { 2 }
        }
        "w-fit" => {
            style.fit_width = Some(true);
            SIZE
        }
        "shadow-sm" | "shadow-md" | "shadow-lg" | "shadow-xl" | "shadow-2xl" | "shadow-none" => {
            style.native.box_shadow = Some(match class {
                "shadow-sm" => vec![
                    shadow(0.0, 1.0, 3.0, 0.0, rgba(0x0000_001a)),
                    shadow(0.0, 1.0, 2.0, -1.0, rgba(0x0000_001a)),
                ],
                "shadow-md" => vec![
                    shadow(0.0, 4.0, 6.0, -1.0, rgba(0x0000_001a)),
                    shadow(0.0, 2.0, 4.0, -2.0, rgba(0x0000_001a)),
                ],
                "shadow-lg" => vec![
                    shadow(0.0, 10.0, 15.0, -3.0, rgba(0x0000_001a)),
                    shadow(0.0, 4.0, 6.0, -4.0, rgba(0x0000_001a)),
                ],
                "shadow-xl" => vec![
                    shadow(0.0, 20.0, 25.0, -5.0, rgba(0x0000_001a)),
                    shadow(0.0, 8.0, 10.0, -6.0, rgba(0x0000_001a)),
                ],
                "shadow-2xl" => vec![shadow(0.0, 25.0, 50.0, -12.0, rgba(0x0000_0040))],
                _ => Vec::new(),
            });
            SHADOW
        }
        _ => return parse_value(class, style, dark),
    };
    Some((order, 1))
}

fn parse_value(class: &str, style: &mut Style, dark: bool) -> Option<(u16, u8)> {
    if let Some(order) = dimension(class, style) {
        return Some((order, 1));
    }
    if let Some(order) = edge_length(class, style) {
        return Some((order, 1));
    }

    let (prefix, value) = class.split_once('-')?;
    let order = match prefix {
        "cursor" => {
            style.native.mouse_cursor = Some(cursor(value)?);
            CURSOR
        }
        "decoration" => {
            style.decoration = Some(color::utility(value, dark)?);
            DECORATION_COLOR
        }
        "shadow" => {
            style.shadow_color = Some(color::utility(value, dark)?);
            SHADOW + 1
        }
        "grid" => {
            if let Some(value) = value.strip_prefix("cols-") {
                style.grid_cols = Some(grid_tracks(value)?);
                GRID
            } else {
                let value = value.strip_prefix("rows-")?;
                style.grid_rows = Some(grid_tracks(value)?);
                GRID + 1
            }
        }
        "col" => {
            use gpui::GridPlacement::{Line, Span};
            let span = value.strip_prefix("span-")?;
            style.native.grid_location_mut().column = if span == "full" {
                Line(1)..Line(-1)
            } else {
                let span = Span(number(span)?.clamp(1.0, 64.0) as u16);
                span..span
            };
            GRID + 2
        }
        "items" => {
            style.native.align_items = Some(align_item(value)?);
            ITEMS
        }
        "justify" => {
            style.native.justify_content = Some(justify_content(value)?);
            JUSTIFY
        }
        "self" => {
            style.align_self = Some(if value == "auto" {
                None
            } else {
                Some(align_item(value)?)
            });
            SELF_ALIGN
        }
        "overflow" => {
            if let Some(value) = value.strip_prefix("x-") {
                style.native.overflow.x = Some(overflow(value)?);
                OVERFLOW + 1
            } else if let Some(value) = value.strip_prefix("y-") {
                style.native.overflow.y = Some(overflow(value)?);
                OVERFLOW + 2
            } else {
                let overflow = overflow(value)?;
                style.native.overflow.x = Some(overflow);
                style.native.overflow.y = Some(overflow);
                OVERFLOW
            }
        }
        "grow" | "shrink" => {
            let value = nonnegative(number(arbitrary(value).unwrap_or(value))?)?;
            set_flex_factor(style, prefix, value);
            FLEX + if prefix == "shrink" { 1 } else { 2 }
        }
        "bg" => {
            if style.gradient.direction(value).is_some() {
                BACKGROUND_IMAGE
            } else {
                style.background = Some(color::utility(value, dark)?);
                BACKGROUND
            }
        }
        "from" | "via" | "to" => {
            let index = ["from", "via", "to"].iter().position(|p| *p == prefix)?;
            style.gradient.stop(index, value, dark)?;
            GRADIENT_STOP + index as u16
        }
        "divide" => {
            let (axis, width) = value.split_once('-').unwrap_or((value, "1"));
            let axis = match axis {
                "x" => Some(Axis::X),
                "y" => Some(Axis::Y),
                _ => None,
            };
            if let Some(axis) = axis {
                style.divider.widths[axis as usize] = Some(px(pixel_width(width)?).into());
                DIVIDE_WIDTH + axis as u16
            } else {
                style.divider.color = Some(color::utility(value, dark)?);
                DIVIDE_COLOR + 1
            }
        }
        "border" => border(style, value, dark)?,
        "rounded" => radius(style, value)?,
        "text" => return text(style, value, dark),
        "font" if matches!(value, "sans" | "mono") => {
            let (family, features) = if value == "mono" {
                (fonts::MONO, fonts::MONO_FEATURES.clone())
            } else {
                (fonts::SANS, gpui::FontFeatures::default())
            };
            style.text.font_family = Some(family.into());
            style.text.font_features = Some(features);
            FONT_FAMILY
        }
        "font" => {
            style.text.font_weight = Some(font_weight(arbitrary(value).unwrap_or(value))?);
            FONT_WEIGHT
        }
        "leading" => {
            style.leading = Some(leading(value)?);
            LEADING
        }
        "tracking" => {
            style.tracking = Some(tracking(value)?);
            TRACKING
        }
        "opacity" => {
            let value = if let Some(value) = arbitrary(value) {
                opacity(value)?
            } else {
                number(value)? / 100.0
            };
            style.native.opacity = Some(value.clamp(0.0, 1.0));
            OPACITY
        }
        "brightness" => {
            let value = if let Some(value) = arbitrary(value) {
                opacity(value)?
            } else {
                number(value)? / 100.0
            };
            style.brightness = Some(value.max(0.0));
            FILTER
        }
        "object" => {
            style.object_fit = Some(object_fit(value)?);
            OBJECT_FIT
        }
        "ring" => {
            if let Some(width) = pixel_width(value) {
                style.ring_width = Some(width);
                RING_WIDTH
            } else {
                style.ring_color = Some(color::utility(value, dark)?);
                RING_COLOR
            }
        }
        "z" => {
            style.z_index = Some(z_index(arbitrary(value).unwrap_or(value))?);
            Z_INDEX
        }
        "" => {
            let value = value.strip_prefix("z-")?;
            style.z_index = Some(z_index(arbitrary(value).unwrap_or(value))?.checked_neg()?);
            Z_INDEX
        }
        _ => return None,
    };
    Some((order, 1))
}

fn dimension(class: &str, style: &mut Style) -> Option<u16> {
    if let Some(value) = class.strip_prefix("size-") {
        let length = match value {
            "auto" => CssLength::AUTO,
            "full" => CssLength::fraction(1.0),
            _ => spacing(value, false)?,
        };
        style.length(Slot::Size(Axis::X), length);
        style.length(Slot::Size(Axis::Y), length);
        return Some(SIZE - 1);
    }
    for (index, (prefix, slot, axis)) in [
        ("h-", Slot::Size(Axis::Y), Axis::Y),
        ("max-h-", Slot::Maximum(Axis::Y), Axis::Y),
        ("min-h-", Slot::Minimum(Axis::Y), Axis::Y),
        ("w-", Slot::Size(Axis::X), Axis::X),
        ("max-w-", Slot::Maximum(Axis::X), Axis::X),
        ("min-w-", Slot::Minimum(Axis::X), Axis::X),
        ("basis-", Slot::Basis, Axis::X),
    ]
    .into_iter()
    .enumerate()
    {
        if let Some(value) = class.strip_prefix(prefix) {
            let length = match value {
                "screen" => CssLength::Viewport(axis, 1.0),
                "full" => CssLength::fraction(1.0),
                "auto" | "none" => CssLength::AUTO,
                _ => {
                    if let Some((n, d)) = value.split_once('/') {
                        let ratio = nonnegative(number(n)?)? / number(d)?;
                        CssLength::fraction(nonnegative(ratio)?)
                    } else if axis == Axis::X && slot != Slot::Basis {
                        container_width(value)
                            .map(CssLength::pixels)
                            .or_else(|| spacing(value, false))?
                    } else {
                        spacing(value, false)?
                    }
                }
            };
            style.length(slot, length);
            return Some(if slot == Slot::Basis {
                FLEX + 3
            } else {
                SIZE + index as u16
            });
        }
    }
    let value = class.strip_prefix("gap-")?;
    let (axis, value) = if let Some(value) = value.strip_prefix("x-") {
        (Some(Axis::X), value)
    } else if let Some(value) = value.strip_prefix("y-") {
        (Some(Axis::Y), value)
    } else {
        (None, value)
    };
    let length = spacing(value, false)?;
    if length == CssLength::AUTO {
        return None;
    }
    if let Some(axis) = axis {
        style.length(Slot::Gap(axis), length);
        Some(GAP + 1 + axis as u16)
    } else {
        style.length(Slot::Gap(Axis::X), length);
        style.length(Slot::Gap(Axis::Y), length);
        Some(GAP)
    }
}

fn pixel_width(value: &str) -> Option<f32> {
    let value = arbitrary(value).unwrap_or(value);
    nonnegative(number(value.strip_suffix("px").unwrap_or(value))?)
}

fn container_width(value: &str) -> Option<f32> {
    let rem = match value {
        "3xs" => 16.0,
        "2xs" => 18.0,
        "xs" => 20.0,
        "sm" => 24.0,
        "md" => 28.0,
        "lg" => 32.0,
        "xl" => 36.0,
        "2xl" => 42.0,
        "3xl" => 48.0,
        "4xl" => 56.0,
        "5xl" => 64.0,
        "6xl" => 72.0,
        "7xl" => 80.0,
        _ => return None,
    };
    Some(rem * 16.0)
}

fn edge_length(class: &str, style: &mut Style) -> Option<u16> {
    let (class, negative) = class
        .strip_prefix('-')
        .map_or((class, false), |name| (name, true));
    let (prefix, rest) = class.split_once('-')?;
    let (group, value, slot, order): (EdgeGroup, &str, fn(Edge) -> Slot, _) = match prefix {
        "inset" => {
            let (group, value) = rest
                .split_once('-')
                .and_then(|(direction, value)| Some((directions(direction)?, value)))
                .unwrap_or((EdgeGroup::All, rest));
            (group, value, Slot::Inset, INSET)
        }
        "top" => (EdgeGroup::Side(Edge::Top), rest, Slot::Inset, INSET),
        "right" => (EdgeGroup::Side(Edge::Right), rest, Slot::Inset, INSET),
        "bottom" => (EdgeGroup::Side(Edge::Bottom), rest, Slot::Inset, INSET),
        "left" => (EdgeGroup::Side(Edge::Left), rest, Slot::Inset, INSET),
        _ => {
            if let Some(direction) = prefix.strip_prefix('p') {
                (directions(direction)?, rest, Slot::Padding, PADDING)
            } else {
                let direction = prefix.strip_prefix('m')?;
                (directions(direction)?, rest, Slot::Margin, MARGIN)
            }
        }
    };

    let negative_allowed = order != PADDING;
    if !negative_allowed && negative {
        return None;
    }
    let mut length = if order == INSET && value == "full" {
        CssLength::fraction(1.0)
    } else if order == INSET && !value.starts_with('[') {
        if let Some((n, d)) = value.split_once('/') {
            CssLength::fraction(nonnegative(number(n)? / number(d)?)?)
        } else {
            spacing(value, true)?
        }
    } else {
        spacing(value, negative_allowed)?
    };
    if negative {
        length = length.negated();
    }
    if length == CssLength::AUTO && !negative_allowed {
        return None;
    }
    style.edges(slot, group, length);
    Some(order + group.order())
}

fn border(style: &mut Style, value: &str, dark: bool) -> Option<u16> {
    let (group, rest) = value
        .split_once('-')
        .and_then(|(direction, value)| Some((directions(direction)?, value)))
        .or_else(|| Some((directions(value)?, "")))
        .unwrap_or((EdgeGroup::All, value));
    let length = if let Some(value) = arbitrary(rest) {
        CssLength::parse(value).filter(|length| length.absolute().is_some())
    } else if rest.is_empty() {
        Some(CssLength::pixels(1.0))
    } else {
        number(rest).and_then(nonnegative).map(CssLength::pixels)
    };
    if let Some(length) = length {
        style.edges(Slot::Border, group, length);
        return Some(BORDER_WIDTH + group.order());
    }
    if !matches!(group, EdgeGroup::All) {
        return None;
    }
    style.border_color = Some(color::utility(value, dark)?);
    Some(BORDER_COLOR)
}

const ALL_CORNERS: &[Corner] = &[
    Corner::TopLeft,
    Corner::TopRight,
    Corner::BottomRight,
    Corner::BottomLeft,
];

fn radius(style: &mut Style, value: &str) -> Option<u16> {
    use Corner::{BottomLeft, BottomRight, TopLeft, TopRight};

    let (position, size) = value.split_once('-').unwrap_or((value, ""));
    let (corners, index): (&[Corner], _) = match position {
        "t" => (&[TopLeft, TopRight], 1),
        "r" => (&[TopRight, BottomRight], 2),
        "b" => (&[BottomLeft, BottomRight], 3),
        "l" => (&[TopLeft, BottomLeft], 4),
        "tl" => (&[TopLeft], 5),
        "tr" => (&[TopRight], 6),
        "br" => (&[BottomRight], 7),
        "bl" => (&[BottomLeft], 8),
        _ => (ALL_CORNERS, 0),
    };
    let size = if index == 0 { value } else { size };
    let length = if let Some(value) = arbitrary(size) {
        CssLength::parse(value).filter(|length| length.absolute().is_some())?
    } else {
        let px = match size {
            "none" => 0.0,
            "xs" => 2.0,
            "sm" => 4.0,
            "" | "md" => {
                if size.is_empty() {
                    4.0
                } else {
                    6.0
                }
            }
            "lg" => 8.0,
            "xl" => 12.0,
            "2xl" => 16.0,
            "3xl" => 24.0,
            "4xl" => 32.0,
            "full" => 9999.0,
            _ => return None,
        };
        CssLength::pixels(px)
    };
    set_radii(style, corners, length);
    Some(RADIUS + index)
}

fn set_radii(style: &mut Style, corners: &[Corner], length: CssLength) {
    for corner in corners {
        style.length(Slot::Radius(*corner), length);
    }
}

fn text(style: &mut Style, value: &str, dark: bool) -> Option<(u16, u8)> {
    if let Some(align) = text_align(value) {
        style.text.text_align = Some(align);
        return Some((TEXT_ALIGN, 1));
    }

    let (size, modifier) = modifier(value);
    if let Some((font_size, default_leading)) = text_size(size) {
        style.text.font_size = Some(font_size);
        if let Some(default_leading) = default_leading {
            style.default_leading = Some(default_leading);
        }
        if let Some(value) = modifier {
            style.leading = Some(leading(value)?);
        }
        return Some((
            FONT_SIZE,
            u8::from(!(default_leading.is_some() || modifier.is_some())),
        ));
    }

    if let Some(em) = arbitrary(size)
        .and_then(|value| value.strip_suffix("em"))
        .filter(|value| !value.ends_with('r'))
    {
        style.font_em = Some(nonnegative(number(em)?)?);
        return Some((FONT_SIZE, 1));
    }

    style.text.color = Some(color::utility(value, dark)?.fixed()?);
    Some((TEXT_COLOR, 1))
}

fn text_size(value: &str) -> Option<(AbsoluteLength, Option<DefiniteLength>)> {
    if let Some(value) = arbitrary(value) {
        let value = value.strip_prefix("length:").unwrap_or(value);
        let size = CssLength::parse(value)?.absolute()?;
        return Some((size, None));
    }
    let (size, height) = match value {
        "xs" => (12.0, 16.0),
        "sm" => (14.0, 20.0),
        "base" => (16.0, 24.0),
        "lg" => (18.0, 28.0),
        "xl" => (20.0, 28.0),
        "2xl" => (24.0, 32.0),
        "3xl" => (30.0, 36.0),
        "4xl" => (36.0, 40.0),
        "5xl" => (48.0, 48.0),
        "6xl" => (60.0, 60.0),
        "7xl" => (72.0, 72.0),
        "8xl" => (96.0, 96.0),
        "9xl" => (128.0, 128.0),
        _ => return None,
    };
    Some((px(size).into(), Some(gpui::relative(height / size))))
}

fn leading(value: &str) -> Option<DefiniteLength> {
    if let Some(value) = arbitrary(value) {
        return super::inline::parse_line_height(value);
    }
    let fraction = match value {
        "none" => 1.0,
        "tight" => 1.25,
        "snug" => 1.375,
        "normal" => 1.5,
        "relaxed" => 1.625,
        "loose" => 2.0,
        _ => return spacing(value, false)?.definite(),
    };
    Some(gpui::relative(fraction))
}

fn tracking(value: &str) -> Option<Tracking> {
    if let Some(value) = arbitrary(value) {
        return Tracking::parse(value);
    }
    let em = match value {
        "tighter" => -0.05,
        "tight" => -0.025,
        "normal" => 0.0,
        "wide" => 0.025,
        "wider" => 0.05,
        "widest" => 0.1,
        _ => return None,
    };
    Some(Tracking::Em(em))
}

fn spacing(value: &str, allow_negative: bool) -> Option<CssLength> {
    if let Some(value) = arbitrary(value) {
        return CssLength::parse(value).filter(|_| allow_negative || !value.starts_with('-'));
    }
    match value {
        "px" => Some(CssLength::pixels(1.0)),
        "auto" if allow_negative => Some(CssLength::AUTO),
        _ => Some(CssLength::pixels(nonnegative(number(value)?)? * 4.0)),
    }
}

fn directions(value: &str) -> Option<EdgeGroup> {
    Some(match value {
        "" => EdgeGroup::All,
        "x" => EdgeGroup::Axis(Axis::X),
        "y" => EdgeGroup::Axis(Axis::Y),
        "t" => EdgeGroup::Side(Edge::Top),
        "r" | "e" => EdgeGroup::Side(Edge::Right),
        "b" => EdgeGroup::Side(Edge::Bottom),
        "l" | "s" => EdgeGroup::Side(Edge::Left),
        _ => return None,
    })
}

fn set_flex_factor(style: &mut Style, prefix: &str, value: f32) {
    if prefix == "grow" {
        style.native.flex_grow = Some(value);
    } else {
        style.native.flex_shrink = Some(value);
    }
}

pub(super) fn nonnegative(value: f32) -> Option<f32> {
    (value >= 0.0 && value.is_finite()).then_some(value)
}

pub(super) fn arbitrary(value: &str) -> Option<&str> {
    value.strip_prefix('[')?.strip_suffix(']')
}

pub(super) fn modifier(value: &str) -> (&str, Option<&str>) {
    let mut depth = 0usize;
    for (index, ch) in value.char_indices() {
        match ch {
            '[' => depth += 1,
            ']' => depth = depth.saturating_sub(1),
            '/' if depth == 0 => return (&value[..index], Some(&value[index + 1..])),
            _ => {}
        }
    }
    (value, None)
}

pub(super) fn flex_direction(value: &str) -> Option<FlexDirection> {
    Some(match value {
        "row" => FlexDirection::Row,
        "column" | "col" => FlexDirection::Column,
        "row-reverse" => FlexDirection::RowReverse,
        "column-reverse" | "col-reverse" => FlexDirection::ColumnReverse,
        _ => return None,
    })
}

pub(super) fn flex_wrap(value: &str) -> Option<FlexWrap> {
    Some(match value {
        "nowrap" => FlexWrap::NoWrap,
        "wrap" => FlexWrap::Wrap,
        "wrap-reverse" => FlexWrap::WrapReverse,
        _ => return None,
    })
}

pub(super) fn z_index(value: &str) -> Option<i32> {
    if value == "auto" {
        Some(0)
    } else {
        value.parse().ok()
    }
}

pub(super) fn cursor(value: &str) -> Option<gpui::CursorStyle> {
    Some(match value {
        "pointer" => gpui::CursorStyle::PointingHand,
        "default" | "auto" => gpui::CursorStyle::Arrow,
        "text" => gpui::CursorStyle::IBeam,
        "not-allowed" => gpui::CursorStyle::OperationNotAllowed,
        "grab" => gpui::CursorStyle::OpenHand,
        "grabbing" => gpui::CursorStyle::ClosedHand,
        "crosshair" => gpui::CursorStyle::Crosshair,
        "col-resize" => gpui::CursorStyle::ResizeColumn,
        "row-resize" => gpui::CursorStyle::ResizeRow,
        "ew-resize" => gpui::CursorStyle::ResizeLeftRight,
        "ns-resize" => gpui::CursorStyle::ResizeUpDown,
        _ => return None,
    })
}

pub(super) fn text_align(value: &str) -> Option<TextAlign> {
    Some(match value {
        "left" | "start" => TextAlign::Left,
        "right" | "end" => TextAlign::Right,
        "center" => TextAlign::Center,
        _ => return None,
    })
}

pub(super) fn pointer_events(value: &str) -> Option<bool> {
    match value {
        "auto" => Some(true),
        "none" => Some(false),
        _ => None,
    }
}

pub(super) fn selectable(value: &str) -> Option<bool> {
    match value {
        "text" | "auto" | "all" => Some(true),
        "none" => Some(false),
        _ => None,
    }
}

pub(super) fn grid_tracks(value: &str) -> Option<Option<u16>> {
    if value == "none" {
        return Some(None);
    }
    let tracks = value.parse().ok()?;
    (tracks > 0).then_some(Some(tracks))
}

pub(super) fn object_fit(value: &str) -> Option<ObjectFit> {
    Some(match value {
        "fill" => ObjectFit::Fill,
        "contain" => ObjectFit::Contain,
        "cover" => ObjectFit::Cover,
        "none" => ObjectFit::None,
        "scale-down" => ObjectFit::ScaleDown,
        _ => return None,
    })
}

pub(super) fn overflow_marker(value: &str) -> Option<gpui::TextOverflow> {
    Some(text_overflow(match value {
        "ellipsis" => "…",
        "clip" => "",
        _ => return None,
    }))
}

pub(super) fn border_style(value: &str) -> Option<gpui::BorderStyle> {
    Some(match value {
        "solid" => gpui::BorderStyle::Solid,
        "dashed" => gpui::BorderStyle::Dashed,
        _ => return None,
    })
}

pub(super) fn opacity(value: &str) -> Option<f32> {
    if let Some(value) = value.strip_suffix('%') {
        number(value).map(|value| value / 100.0)
    } else {
        number(value)
    }
}
