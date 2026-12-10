#![allow(
    clippy::cast_possible_truncation,
    reason = "pixel, cell and index values are small and in range"
)]
use gpui::{BoxShadow, DefiniteLength, relative};
use serde_json::{Map, Value};

use super::{
    Axis, Corner, CssLength, Edge, EdgeGroup, Slot, Style, Tracking, align_item, color, display,
    font_weight, gradient, justify_content, number, overflow, shadow,
    utility::{
        cursor, flex_direction, flex_wrap, grid_tracks, nonnegative, object_fit, opacity,
        overflow_marker, pointer_events, selectable, text_align, z_index,
    },
};

const SHORTHANDS: &[&str] = &[
    "flex",
    "inset",
    "margin",
    "padding",
    "borderWidth",
    "borderRadius",
    "gap",
    "overflow",
    "background",
];

pub(super) fn apply(style: &mut Style, properties: &Map<String, Value>, dark: bool) {
    for key in SHORTHANDS {
        if let Some(value) = properties.get(*key) {
            apply_property(style, key, value, dark);
        }
    }
    for (key, value) in properties {
        if !SHORTHANDS.contains(&key.as_str()) {
            apply_property(style, key, value, dark);
        }
    }
}

fn apply_property(style: &mut Style, key: &str, value: &Value, dark: bool) -> Option<()> {
    if let Some(slot) = geometry_slot(key) {
        let length = length(value)?;
        style.length(slot, length);
        return Some(());
    }
    if let Some(slot) = edge_slot(key) {
        set_edges(style, slot, value)?;
        return Some(());
    }

    match key {
        "display" => style.native.display = Some(display(value.as_str()?)?),
        "position" => style.set_position(value.as_str()?)?,
        "flexDirection" => style.native.flex_direction = Some(flex_direction(value.as_str()?)?),
        "flexWrap" => style.native.flex_wrap = Some(flex_wrap(value.as_str()?)?),
        "flex" => {
            let (grow, shrink, basis) = flex(value)?;
            style.flex(grow, shrink, basis);
        }
        "flexGrow" => style.native.flex_grow = Some(nonnegative(numeric(value)?)?),
        "flexShrink" => style.native.flex_shrink = Some(nonnegative(numeric(value)?)?),
        "alignItems" => style.native.align_items = Some(align_item(value.as_str()?)?),
        "alignSelf" => {
            style.align_self = Some(match value.as_str()? {
                "auto" => None,
                align => Some(align_item(align)?),
            });
        }
        "justifyContent" => style.native.justify_content = Some(justify_content(value.as_str()?)?),
        "gap" => {
            let (row, column) = gap(value)?;
            style.length(Slot::Gap(Axis::Y), row);
            style.length(Slot::Gap(Axis::X), column);
        }
        "background" | "backgroundImage"
            if value.as_str()?.trim_start().starts_with("linear-gradient(") =>
        {
            style.image = Some(Some(gradient::Linear::parse(value.as_str()?, dark)?));
            if key == "background" {
                style.background = color::parse("transparent", dark);
            }
        }
        "backgroundImage" if value.as_str()? == "none" => style.image = Some(None),
        "background" | "backgroundColor" => {
            style.background = Some(color::parse(value.as_str()?, dark)?);
            if key == "background" {
                style.image = Some(None);
            }
        }
        "borderColor" => style.border_color = Some(color::parse(value.as_str()?, dark)?),
        "borderStyle" => style.border_style(value.as_str()?)?,
        "borderRadius" => set_radii(style, value)?,
        "opacity" => {
            let value = value
                .as_str()
                .and_then(opacity)
                .or_else(|| numeric(value))?;
            style.native.opacity = Some(value.clamp(0.0, 1.0));
        }
        "color" => style.text.color = Some(color::parse(value.as_str()?, dark)?.fixed()?),
        "fontSize" => style.text.font_size = Some(length(value)?.absolute()?),
        "fontWeight" => {
            let weight = match value.as_str() {
                Some(weight) => font_weight(weight)?,
                None => gpui::FontWeight(numeric(value)?.clamp(1.0, 1000.0)),
            };
            style.text.font_weight = Some(weight);
        }
        "fontFamily" => style.text.font_family = Some(value.as_str()?.to_owned().into()),
        "lineHeight" => style.leading = Some(line_height(value)?),
        "letterSpacing" => {
            style.tracking = Some(match value.as_str() {
                Some(value) => Tracking::parse(value)?,
                None => Tracking::Pixels(numeric(value)?),
            });
        }
        "textAlign" => style.text.text_align = Some(text_align(value.as_str()?)?),
        "whiteSpace" => style.set_whitespace(value.as_str()?)?,
        "WebkitLineClamp" | "lineClamp" => {
            let lines = if value.as_str() == Some("none") {
                None
            } else {
                let lines = value.as_u64().or_else(|| value.as_str()?.parse().ok())?;
                Some((lines > 0).then(|| usize::try_from(lines).ok()).flatten()?)
            };
            style.set_line_clamp(lines);
        }
        "gridTemplateColumns" => match repeated_grid_tracks(value) {
            Some(columns) => style.grid_cols = Some(columns),
            None => style.native.grid_template_columns = Some(grid_template(value.as_str()?)?),
        },
        "gridTemplateRows" => style.grid_rows = Some(repeated_grid_tracks(value)?),
        "pointerEvents" => style.pointer_events = Some(pointer_events(value.as_str()?)?),
        "userSelect" => style.selectable = Some(selectable(value.as_str()?)?),
        "objectFit" => style.object_fit = Some(object_fit(value.as_str()?)?),
        "textOverflow" => style.text.text_overflow = Some(overflow_marker(value.as_str()?)?),
        "overflow" => {
            let overflow = overflow(value.as_str()?)?;
            style.native.overflow.x = Some(overflow);
            style.native.overflow.y = Some(overflow);
        }
        "overflowX" => style.native.overflow.x = Some(overflow(value.as_str()?)?),
        "overflowY" => style.native.overflow.y = Some(overflow(value.as_str()?)?),
        "zIndex" => {
            style.z_index = Some(match value.as_str() {
                Some(value) => z_index(value)?,
                None => i32::try_from(value.as_i64()?).ok()?,
            });
        }
        "cursor" => style.native.mouse_cursor = Some(cursor(value.as_str()?)?),
        "boxShadow" => style.native.box_shadow = Some(shadows(value, dark)?),
        _ => return None,
    }
    Some(())
}

fn repeated_grid_tracks(value: &Value) -> Option<Option<u16>> {
    let value = value.as_str()?;
    if value == "none" {
        return Some(None);
    }
    let (count, track) = value
        .strip_prefix("repeat(")?
        .strip_suffix(')')?
        .split_once(',')?;
    match track.trim() {
        "1fr" | "minmax(0, 1fr)" | "minmax(0,1fr)" => grid_tracks(count.trim()),
        _ => None,
    }
}

/// A `grid-template-columns` track list: px, fr, auto, min-/max-content, `minmax()` and `repeat()`.
pub(super) fn grid_template(value: &str) -> Option<Vec<gpui::GridTrack>> {
    let mut tracks = Vec::new();
    for token in top_level(value, char::is_whitespace) {
        if let Some(inner) = token
            .strip_prefix("repeat(")
            .and_then(|t| t.strip_suffix(')'))
        {
            let (count, list) = inner.split_once(',')?;
            let repeated = grid_template(list)?;
            for _ in 0..count.trim().parse::<u16>().ok()? {
                tracks.extend_from_slice(&repeated);
            }
        } else if let Some(inner) = token
            .strip_prefix("minmax(")
            .and_then(|t| t.strip_suffix(')'))
        {
            let (min, max) = inner.split_once(',')?;
            let min = track_breadth(min.trim())?;
            if matches!(min, gpui::GridTrackBreadth::Fraction(_)) {
                return None;
            }
            tracks.push(gpui::GridTrack {
                min,
                max: track_breadth(max.trim())?,
            });
        } else {
            let breadth = track_breadth(token)?;
            let min = match breadth {
                gpui::GridTrackBreadth::Fraction(_) => gpui::GridTrackBreadth::Auto,
                breadth => breadth,
            };
            tracks.push(gpui::GridTrack { min, max: breadth });
        }
    }
    (!tracks.is_empty()).then_some(tracks)
}

fn track_breadth(value: &str) -> Option<gpui::GridTrackBreadth> {
    use gpui::GridTrackBreadth::{Auto, Fraction, Length, MaxContent, MinContent};
    Some(match value {
        "auto" => Auto,
        "min-content" => MinContent,
        "max-content" => MaxContent,
        _ if value.ends_with("fr") => Fraction(nonnegative(number(&value[..value.len() - 2])?)?),
        _ => {
            let length = CssLength::parse(value)?;
            Length(length.is_nonnegative().then_some(length)?.absolute()?)
        }
    })
}

/// Splits on `separator` outside parentheses, dropping empty pieces.
fn top_level(value: &str, separator: impl Fn(char) -> bool) -> Vec<&str> {
    let (mut pieces, mut depth, mut start) = (Vec::new(), 0usize, 0);
    for (index, ch) in value.char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => depth = depth.saturating_sub(1),
            ch if depth == 0 && separator(ch) => {
                pieces.push(&value[start..index]);
                start = index + ch.len_utf8();
            }
            _ => {}
        }
    }
    pieces.push(&value[start..]);
    pieces
        .into_iter()
        .map(str::trim)
        .filter(|piece| !piece.is_empty())
        .collect()
}

fn geometry_slot(key: &str) -> Option<Slot> {
    use Axis::{X, Y};
    use Corner::{BottomLeft, BottomRight, TopLeft, TopRight};
    use Edge::{Bottom, Left, Right, Top};

    Some(match key {
        "width" => Slot::Size(X),
        "height" => Slot::Size(Y),
        "minWidth" => Slot::Minimum(X),
        "minHeight" => Slot::Minimum(Y),
        "maxWidth" => Slot::Maximum(X),
        "maxHeight" => Slot::Maximum(Y),
        "flexBasis" => Slot::Basis,
        "columnGap" => Slot::Gap(X),
        "rowGap" => Slot::Gap(Y),
        "top" => Slot::Inset(Top),
        "right" => Slot::Inset(Right),
        "bottom" => Slot::Inset(Bottom),
        "left" => Slot::Inset(Left),
        "marginTop" => Slot::Margin(Top),
        "marginRight" => Slot::Margin(Right),
        "marginBottom" => Slot::Margin(Bottom),
        "marginLeft" => Slot::Margin(Left),
        "paddingTop" => Slot::Padding(Top),
        "paddingRight" => Slot::Padding(Right),
        "paddingBottom" => Slot::Padding(Bottom),
        "paddingLeft" => Slot::Padding(Left),
        "borderTopWidth" => Slot::Border(Top),
        "borderRightWidth" => Slot::Border(Right),
        "borderBottomWidth" => Slot::Border(Bottom),
        "borderLeftWidth" => Slot::Border(Left),
        "borderTopLeftRadius" => Slot::Radius(TopLeft),
        "borderTopRightRadius" => Slot::Radius(TopRight),
        "borderBottomRightRadius" => Slot::Radius(BottomRight),
        "borderBottomLeftRadius" => Slot::Radius(BottomLeft),
        _ => return None,
    })
}

fn edge_slot(key: &str) -> Option<fn(Edge) -> Slot> {
    Some(match key {
        "padding" => Slot::Padding,
        "margin" => Slot::Margin,
        "inset" => Slot::Inset,
        "borderWidth" => Slot::Border,
        _ => return None,
    })
}

fn length(value: &Value) -> Option<CssLength> {
    match value.as_str() {
        Some("none") => Some(CssLength::AUTO),
        Some(value) => CssLength::parse(value),
        None => numeric(value).map(CssLength::pixels),
    }
}

fn numeric(value: &Value) -> Option<f32> {
    let value = value.as_f64()? as f32;
    value.is_finite().then_some(value)
}

pub(super) fn line_height(value: &Value) -> Option<DefiniteLength> {
    match value.as_str() {
        Some(value) => parse_line_height(value),
        None => Some(relative(nonnegative(numeric(value)?)?)),
    }
}

pub(super) fn parse_line_height(value: &str) -> Option<DefiniteLength> {
    if value == "normal" {
        return Some(relative(1.5));
    }
    if let Some(ratio) = number(value) {
        return Some(relative(nonnegative(ratio)?));
    }
    if let Some(ratio) = value.strip_suffix("em").and_then(number) {
        return Some(relative(nonnegative(ratio)?));
    }
    CssLength::parse(value)?.definite()
}

fn gap(value: &Value) -> Option<(CssLength, CssLength)> {
    if let Some(value) = value.as_str() {
        let mut values = value.split_ascii_whitespace().map(CssLength::parse);
        let row = values.next()??;
        let column = values.next().unwrap_or(Some(row))?;
        return values.next().is_none().then_some((row, column));
    }
    let length = length(value)?;
    Some((length, length))
}

fn flex(value: &Value) -> Option<(f32, f32, CssLength)> {
    let value = match value.as_str() {
        Some("none") => return Some((0.0, 0.0, CssLength::AUTO)),
        Some("auto") => return Some((1.0, 1.0, CssLength::AUTO)),
        Some("initial") => return Some((0.0, 1.0, CssLength::AUTO)),
        Some(value) => value,
        None => return Some((nonnegative(numeric(value)?)?, 1.0, CssLength::fraction(0.0))),
    };
    let mut parts = value.split_ascii_whitespace();
    let grow = nonnegative(number(parts.next()?)?)?;
    let mut shrink = 1.0;
    let mut basis = CssLength::fraction(0.0);
    if let Some(second) = parts.next() {
        if let Some(value) = number(second) {
            shrink = nonnegative(value)?;
            if let Some(value) = parts.next() {
                basis = CssLength::parse(value)?;
            }
        } else {
            basis = CssLength::parse(second)?;
        }
    }
    parts.next().is_none().then_some((grow, shrink, basis))
}

fn quad(value: &Value) -> Option<[CssLength; 4]> {
    let Some(value) = value.as_str() else {
        return Some([length(value)?; 4]);
    };
    let mut parts = value.split_ascii_whitespace().map(CssLength::parse);
    let first = parts.next()??;
    let second = parts.next().unwrap_or(Some(first))?;
    let third = parts.next().unwrap_or(Some(first))?;
    let fourth = parts.next().unwrap_or(Some(second))?;
    parts
        .next()
        .is_none()
        .then_some([first, second, third, fourth])
}

fn set_edges(style: &mut Style, slot: fn(Edge) -> Slot, value: &Value) -> Option<()> {
    let values = EdgeGroup::All.edges().iter().copied().zip(quad(value)?);
    if !values
        .clone()
        .all(|(edge, length)| slot(edge).accepts(length))
    {
        return None;
    }
    for (edge, length) in values {
        style.length(slot(edge), length);
    }
    Some(())
}

fn set_radii(style: &mut Style, value: &Value) -> Option<()> {
    let lengths = quad(value)?;
    if lengths.iter().any(|length| length.absolute().is_none()) {
        return None;
    }
    for (corner, length) in [
        Corner::TopLeft,
        Corner::TopRight,
        Corner::BottomRight,
        Corner::BottomLeft,
    ]
    .into_iter()
    .zip(lengths)
    {
        style.length(Slot::Radius(corner), length);
    }
    Some(())
}

fn shadows(value: &Value, dark: bool) -> Option<Vec<BoxShadow>> {
    if value.as_str() == Some("none") {
        return Some(Vec::new());
    }
    let entries = value
        .as_array()
        .map_or_else(|| std::slice::from_ref(value), Vec::as_slice);
    entries
        .iter()
        .map(|value| {
            let entry = value.as_object()?;
            let component = |key| entry.get(key).map_or(Some(0.0), numeric);
            let color = color::parse(entry.get("color")?.as_str()?, dark)?.fixed()?;
            Some(shadow(
                component("offsetX")?,
                component("offsetY")?,
                component("blurRadius")?.max(0.0),
                component("spreadRadius")?,
                color,
            ))
        })
        .collect()
}
