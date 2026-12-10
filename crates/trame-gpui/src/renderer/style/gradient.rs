#![allow(
    clippy::cast_precision_loss,
    reason = "pixel, cell and index values are small and in range"
)]
use gpui::{
    AbsoluteLength, AnyElement, Bounds, Corners, CornersRefinement, Hsla, IntoElement, Pixels,
    Styled, linear_color_stop, linear_gradient, point, px, size,
};

use super::{color, number, utility::arbitrary};

#[derive(Clone, Copy, Default)]
pub(super) struct Stop {
    color: Option<color::Color>,
    at: Option<f32>,
}

/// Tailwind's `bg-gradient-to-*`/`bg-linear-*` direction and `from-*`/`via-*`/`to-*` stops.
#[derive(Clone, Copy, Default)]
pub(super) struct Parts {
    /// `Some(None)` is `bg-none`.
    angle: Option<Option<f32>>,
    stops: [Stop; 3],
}

/// A whole CSS `linear-gradient()`.
#[derive(Clone)]
pub(super) struct Linear {
    angle: f32,
    stops: Vec<Stop>,
}

/// Resolved colors at positions in 0..=1 along the gradient line.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Gradient {
    pub angle: f32,
    pub stops: Vec<(Hsla, f32)>,
}

impl Parts {
    pub(super) fn overlay(&mut self, patch: Self) {
        self.angle = patch.angle.or(self.angle);
        for (stop, patch) in self.stops.iter_mut().zip(patch.stops) {
            stop.color = patch.color.or(stop.color);
            stop.at = patch.at.or(stop.at);
        }
    }

    /// Parses `gradient-to-r`, `linear-to-r`, `linear-45` or `none` after `bg-`.
    pub(super) fn direction(&mut self, value: &str) -> Option<()> {
        let angle = if value == "none" {
            None
        } else if let Some(side) = value
            .strip_prefix("gradient-to-")
            .or_else(|| value.strip_prefix("linear-to-"))
        {
            Some(side_angle(side)?)
        } else {
            let value = value.strip_prefix("linear-")?;
            Some(arbitrary(value).map_or_else(|| number(value), angle)?)
        };
        self.angle = Some(angle);
        Some(())
    }

    /// Parses a `from-`, `via-` or `to-` value (`index` 0, 1, 2): a color or a percentage.
    pub(super) fn stop(&mut self, index: usize, value: &str, dark: bool) -> Option<()> {
        let stop = &mut self.stops[index];
        if let Some(percent) = value.strip_suffix('%') {
            stop.at = Some(number(percent)? / 100.0);
        } else {
            stop.color = Some(color::utility(value, dark)?);
        }
        Some(())
    }

    fn resolve(&self, current: Hsla) -> Option<Gradient> {
        let angle = self.angle??;
        let [from, via, to] = self.stops;
        let from_color = from.color.map_or(transparent(), |c| c.resolve(current));
        let to_color = to.color.map_or(transparent(), |c| c.resolve(current));
        let mut stops = vec![(from_color, from.at)];
        if let Some(color) = via.color {
            stops.push((color.resolve(current), via.at));
        }
        stops.push((to_color, to.at));
        Some(Gradient::new(angle, stops))
    }
}

impl Linear {
    /// Parses the arguments of a CSS `linear-gradient(...)`.
    pub(super) fn parse(value: &str, dark: bool) -> Option<Self> {
        let body = value
            .trim()
            .strip_prefix("linear-gradient(")?
            .strip_suffix(')')?;
        let mut parts = split_top_level(body).into_iter().peekable();
        let first = parts.peek()?.trim();
        let angle = if let Some(side) = first.strip_prefix("to ") {
            let side: String = side
                .split_ascii_whitespace()
                .map(|word| &word[..1])
                .collect();
            parts.next();
            side_angle(&side)?
        } else if let Some(degrees) = angle(first) {
            parts.next();
            degrees
        } else {
            180.0
        };
        let mut stops = Vec::new();
        for part in parts {
            let part = part.trim();
            // A stop is a color, then up to two positions.
            let (color, positions) = match part.rfind(')') {
                Some(end) => (&part[..=end], &part[end + 1..]),
                None => part.split_once(char::is_whitespace).unwrap_or((part, "")),
            };
            let color = color::parse(color, dark)?;
            let mut positions = positions.split_ascii_whitespace().map(percentage);
            let first = match positions.next() {
                Some(at) => Some(at?),
                None => None,
            };
            stops.push(Stop {
                color: Some(color),
                at: first,
            });
            if let Some(second) = positions.next() {
                stops.push(Stop {
                    color: Some(color),
                    at: Some(second?),
                });
            }
        }
        (stops.len() >= 2).then_some(Self { angle, stops })
    }
}

/// The background image of a style: an inline `linear-gradient()` wins over utility parts.
pub(super) fn resolve(
    inline: Option<&Option<Linear>>,
    parts: &Parts,
    current: Hsla,
) -> Option<Gradient> {
    match inline {
        Some(Some(linear)) => Some(Gradient::new(
            linear.angle,
            linear
                .stops
                .iter()
                .map(|stop| {
                    let color = stop.color.map_or(current, |c| c.resolve(current));
                    (color, stop.at)
                })
                .collect(),
        )),
        Some(None) => None,
        None => parts.resolve(current),
    }
}

impl Gradient {
    /// Fixes stop positions as CSS does: ends at 0 and 1, gaps spread evenly, never decreasing.
    fn new(angle: f32, stops: Vec<(Hsla, Option<f32>)>) -> Self {
        let last = stops.len() - 1;
        let mut positions: Vec<Option<f32>> = stops.iter().map(|(_, at)| *at).collect();
        positions[0] = positions[0].or(Some(0.0));
        positions[last] = positions[last].or(Some(1.0));
        let mut index = 0;
        while index < last {
            let next = (index + 1..=last)
                .find(|&i| positions[i].is_some())
                .unwrap_or(last);
            let (start, end) = (
                positions[index].unwrap_or(0.0),
                positions[next].unwrap_or(1.0),
            );
            for (i, slot) in positions.iter_mut().enumerate().take(next).skip(index + 1) {
                *slot = Some(start + (end - start) * (i - index) as f32 / (next - index) as f32);
            }
            index = next;
        }
        let mut floor = f32::MIN;
        let stops = stops
            .into_iter()
            .zip(positions)
            .map(|((color, _), at)| {
                floor = floor.max(at.unwrap_or(0.0));
                (color, floor)
            })
            .collect();
        Self {
            angle: angle.rem_euclid(360.0),
            stops,
        }
    }

    /// Quads to paint inside `bounds`: one per segment along an axis, else one two-stop quad.
    pub(crate) fn quads(&self, bounds: Bounds<Pixels>) -> Vec<(Bounds<Pixels>, gpui::Background)> {
        let pair = |from: Hsla, to: Hsla| {
            // Premultiplied interpolation: a transparent end keeps the other end's hue.
            let from = if from.a == 0.0 {
                Hsla { a: 0.0, ..to }
            } else {
                from
            };
            let to = if to.a == 0.0 {
                Hsla { a: 0.0, ..from }
            } else {
                to
            };
            (from, to)
        };
        let axis = match self.angle {
            a if a == 90.0 || a == 270.0 => Some(true),
            a if a == 0.0 || a == 180.0 => Some(false),
            _ => None,
        };
        let Some(horizontal) = axis else {
            let (first, last) = (self.stops[0], self.stops[self.stops.len() - 1]);
            let (from, to) = pair(first.0, last.0);
            return vec![(
                bounds,
                linear_gradient(
                    self.angle,
                    linear_color_stop(from, first.1),
                    linear_color_stop(to, last.1),
                ),
            )];
        };
        let reversed = self.angle == 270.0 || self.angle == 0.0;
        let length = if horizontal {
            bounds.size.width
        } else {
            bounds.size.height
        };
        let mut edges: Vec<(f32, Hsla)> = vec![(0.0, self.stops[0].0)];
        edges.extend(
            self.stops
                .iter()
                .map(|(color, at)| (at.clamp(0.0, 1.0), *color)),
        );
        edges.push((1.0, self.stops[self.stops.len() - 1].0));
        edges
            .windows(2)
            .filter(|pair| pair[1].0 > pair[0].0)
            .map(|segment| {
                let (start, end) = (segment[0].0, segment[1].0);
                let (from, to) = pair(segment[0].1, segment[1].1);
                let (offset, extent) = if reversed {
                    (1.0 - end, end - start)
                } else {
                    (start, end - start)
                };
                let quad = if horizontal {
                    Bounds::new(
                        point(bounds.origin.x + length * offset, bounds.origin.y),
                        size(length * extent, bounds.size.height),
                    )
                } else {
                    Bounds::new(
                        point(bounds.origin.x, bounds.origin.y + length * offset),
                        size(bounds.size.width, length * extent),
                    )
                };
                let angle = if horizontal { 90.0 } else { 180.0 };
                let (from, to) = if reversed { (to, from) } else { (from, to) };
                (
                    quad,
                    linear_gradient(
                        angle,
                        linear_color_stop(from, 0.0),
                        linear_color_stop(to, 1.0),
                    ),
                )
            })
            .collect()
    }
}

/// An absolutely placed layer painting `gradient` under the element's children.
#[allow(
    clippy::needless_pass_by_value,
    reason = "moved into the paint closure"
)]
pub(crate) fn layer(gradient: Gradient, radii: CornersRefinement<AbsoluteLength>) -> AnyElement {
    gpui::canvas(
        |_, _, _| (),
        move |bounds, (), window, _| {
            let rem = window.rem_size();
            let radius = |r: Option<AbsoluteLength>| r.map_or(px(0.0), |r| r.to_pixels(rem));
            let radii = Corners {
                top_left: radius(radii.top_left),
                top_right: radius(radii.top_right),
                bottom_right: radius(radii.bottom_right),
                bottom_left: radius(radii.bottom_left),
            }
            .clamp_radii_for_quad_size(bounds.size);
            for (quad, background) in gradient.quads(bounds) {
                // Each segment keeps only the corners it shares with the box.
                let at = |x: bool, y: bool, r: Pixels| {
                    let x_edge = if x {
                        quad.left() <= bounds.left()
                    } else {
                        quad.right() >= bounds.right()
                    };
                    let y_edge = if y {
                        quad.top() <= bounds.top()
                    } else {
                        quad.bottom() >= bounds.bottom()
                    };
                    if x_edge && y_edge { r } else { px(0.0) }
                };
                let corners = Corners {
                    top_left: at(true, true, radii.top_left),
                    top_right: at(false, true, radii.top_right),
                    bottom_right: at(false, false, radii.bottom_right),
                    bottom_left: at(true, false, radii.bottom_left),
                }
                .clamp_radii_for_quad_size(quad.size);
                window.paint_quad(gpui::quad(
                    quad,
                    corners,
                    background,
                    px(0.0),
                    gpui::transparent_black(),
                    gpui::BorderStyle::Solid,
                ));
            }
        },
    )
    .absolute()
    .inset_0()
    .into_any_element()
}

fn transparent() -> Hsla {
    gpui::transparent_black()
}

fn side_angle(side: &str) -> Option<f32> {
    Some(match side {
        "t" => 0.0,
        "tr" | "rt" => 45.0,
        "r" => 90.0,
        "br" | "rb" => 135.0,
        "b" => 180.0,
        "bl" | "lb" => 225.0,
        "l" => 270.0,
        "tl" | "lt" => 315.0,
        _ => return None,
    })
}

fn angle(value: &str) -> Option<f32> {
    let value = value.trim();
    for (unit, degrees) in [
        ("deg", 1.0),
        ("grad", 0.9),
        ("rad", 180.0 / std::f32::consts::PI),
        ("turn", 360.0),
    ] {
        if let Some(number) = value.strip_suffix(unit) {
            return super::number(number).map(|n| n * degrees);
        }
    }
    None
}

fn percentage(value: &str) -> Option<f32> {
    number(value.strip_suffix('%')?).map(|value| value / 100.0)
}

fn split_top_level(value: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let (mut depth, mut start) = (0usize, 0);
    for (index, ch) in value.char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => depth = depth.saturating_sub(1),
            ',' if depth == 0 => {
                parts.push(&value[start..index]);
                start = index + 1;
            }
            _ => {}
        }
    }
    parts.push(&value[start..]);
    parts
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hsl(h: f32, s: f32, l: f32, a: f32) -> Hsla {
        gpui::hsla(h / 360.0, s, l, a)
    }

    #[test]
    fn parses_css_linear_gradients_with_stop_positions() {
        let wash = Linear::parse(
            "linear-gradient(180deg, hsl(200 60% 50% / 0.1), transparent 75%)",
            false,
        )
        .unwrap();
        let wash = resolve(Some(&Some(wash)), &Parts::default(), Hsla::default()).unwrap();
        assert_eq!(wash.angle, 180.0);
        assert_eq!(
            wash.stops,
            [(hsl(200.0, 0.6, 0.5, 0.1), 0.0), (transparent(), 0.75)]
        );

        let track = Linear::parse(
            "linear-gradient(90deg, hsl(0 70% 55%), hsl(60 70% 55%), hsl(120, 70%, 55%) 40%, rgba(0, 0, 255, 1))",
            false,
        )
        .unwrap();
        let track = resolve(Some(&Some(track)), &Parts::default(), Hsla::default()).unwrap();
        let positions: Vec<f32> = track.stops.iter().map(|(_, at)| *at).collect();
        assert_eq!(positions, [0.0, 0.2, 0.4, 1.0]);

        let arbitrary = color::utility("[hsla(-30deg,_100%,_50%,_50%)]", false)
            .unwrap()
            .fixed();
        assert_eq!(arbitrary, Some(hsl(330.0, 1.0, 0.5, 0.5)));
        assert!(color::parse("hsl(10 50 50%)", false).is_none());

        let corner = Linear::parse("linear-gradient(to top left, red, blue)", false).unwrap();
        assert_eq!(corner.angle, 315.0);
        assert!(Linear::parse("linear-gradient(90deg, red)", false).is_none());
        assert!(Linear::parse("radial-gradient(red, blue)", false).is_none());
    }

    #[test]
    fn utility_parts_default_to_transparent_ends() {
        let mut parts = Parts::default();
        parts.direction("gradient-to-r").unwrap();
        parts.stop(0, "red-500", false).unwrap();
        parts.stop(1, "10%", false).unwrap();
        let gradient = resolve(None, &parts, Hsla::default()).unwrap();
        assert_eq!(gradient.angle, 90.0);
        assert_eq!(gradient.stops.len(), 2);
        assert_eq!(gradient.stops[1], (transparent(), 1.0));
        parts.direction("none").unwrap();
        assert!(resolve(None, &parts, Hsla::default()).is_none());
        assert!(resolve(Some(&None), &Parts::default(), Hsla::default()).is_none());
    }

    #[test]
    fn axis_gradients_paint_one_quad_per_segment() {
        let gradient = Gradient::new(
            90.0,
            vec![
                (hsl(0.0, 0.7, 0.55, 1.0), None),
                (hsl(120.0, 0.7, 0.55, 1.0), None),
                (transparent(), Some(0.75)),
            ],
        );
        let bounds = Bounds::new(point(px(10.0), px(0.0)), size(px(200.0), px(8.0)));
        let quads = gradient.quads(bounds);
        let widths: Vec<f32> = quads.iter().map(|(b, _)| f32::from(b.size.width)).collect();
        assert_eq!(widths, [75.0, 75.0, 50.0]);
        assert_eq!(f32::from(quads[2].0.origin.x), 160.0);
        let bottom_up = Gradient::new(
            0.0,
            vec![(hsl(0.0, 1.0, 0.5, 1.0), None), (transparent(), Some(0.25))],
        );
        let quads = bottom_up.quads(bounds);
        assert_eq!(f32::from(quads[0].0.origin.y), 6.0);
        assert_eq!(quads.len(), 2);
        let diagonal = Gradient::new(
            45.0,
            vec![(transparent(), None), (hsl(0.0, 1.0, 0.5, 1.0), None)],
        );
        assert_eq!(diagonal.quads(bounds).len(), 1);
    }
}
