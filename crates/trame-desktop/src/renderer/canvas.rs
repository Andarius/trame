use std::{cell::RefCell, collections::HashMap, rc::Rc};

use gpui::{
    Bounds, ContentMask, Font, FontId, FontWeight, PathBuilder, TextRun, Window, canvas, fill,
    font, point, prelude::*, px, size,
};
use serde::Deserialize;

use crate::{bridge::Props, terminal::fallback::Fallback};

thread_local! {
    // per UI font: the faces drawing the glyphs it lacks, as the terminal picks them
    static FALLBACKS: RefCell<HashMap<FontId, Rc<Fallback>>> = RefCell::default();
}

/// Runs of `text` in `base`, a glyph it lacks in the face the terminal's fallback picks.
fn runs(text: &str, base: &Font, color: gpui::Hsla, window: &Window) -> Vec<TextRun> {
    let id = window.text_system().resolve_font(base);
    let fallback = FALLBACKS.with_borrow_mut(|all| {
        all.entry(id)
            .or_insert_with(|| Rc::new(Fallback::new(Some(id))))
            .clone()
    });
    let mut runs: Vec<(usize, Option<gpui::SharedString>)> = Vec::new();
    for c in text.chars() {
        let family = fallback.family(c, window);
        match runs.last_mut() {
            Some((len, last)) if *last == family => *len += c.len_utf8(),
            _ => runs.push((c.len_utf8(), family)),
        }
    }
    runs.into_iter()
        .map(|(len, family)| TextRun {
            len,
            font: family.map_or_else(
                || base.clone(),
                |family| Font {
                    weight: base.weight,
                    ..font(family)
                },
            ),
            color,
            background_color: None,
            underline: None,
            strikethrough: None,
        })
        .collect()
}

#[derive(Debug, Deserialize)]
pub(crate) struct Shape {
    color: String,
    opacity: Option<f32>,
    #[serde(flatten)]
    geometry: Geometry,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Geometry {
    Rect {
        x: f32,
        y: f32,
        width: f32,
        height: f32,
        radius: Option<f32>,
    },
    Circle {
        x: f32,
        y: f32,
        radius: f32,
    },
    Path {
        points: Vec<[f32; 2]>,
        stroke: Option<f32>,
    },
    Text {
        x: f32,
        y: f32,
        text: String,
        size: f32,
        align: Option<Align>,
        weight: Option<f32>,
    },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Align {
    Start,
    Center,
    End,
}

pub(super) fn element(props: Rc<Props>, dark: bool) -> impl gpui::IntoElement {
    crate::terminal::fallback::warm_up();
    canvas(
        |_, _, _| (),
        move |bounds, (), window, cx| {
            if !window.content_mask().bounds.intersects(&bounds) {
                return;
            }
            let at = |x, y| bounds.origin + point(px(x), px(y));
            window.with_content_mask(Some(ContentMask { bounds }), |window| {
                for shape in &props.draw {
                    let Some(mut color) = super::style::parse_color(&shape.color, dark) else {
                        continue;
                    };
                    color.a *= shape.opacity.unwrap_or(1.).clamp(0., 1.);
                    match &shape.geometry {
                        Geometry::Rect {
                            x,
                            y,
                            width,
                            height,
                            radius,
                        } => {
                            let bounds = Bounds::new(at(*x, *y), size(px(*width), px(*height)));
                            window.paint_quad(
                                fill(bounds, color).corner_radii(px(radius.unwrap_or(0.))),
                            );
                        }
                        Geometry::Circle { x, y, radius } => {
                            let diameter = px(*radius * 2.);
                            let bounds =
                                Bounds::new(at(x - radius, y - radius), size(diameter, diameter));
                            window.paint_quad(fill(bounds, color).corner_radii(px(*radius)));
                        }
                        Geometry::Path { points, stroke } => {
                            let Some(([x, y], rest)) = points.split_first() else {
                                continue;
                            };
                            let mut builder = stroke
                                .map_or_else(PathBuilder::fill, |w| PathBuilder::stroke(px(w)));
                            builder.move_to(at(*x, *y));
                            for &[x, y] in rest {
                                builder.line_to(at(x, y));
                            }
                            if stroke.is_none() {
                                builder.close();
                            }
                            if let Ok(path) = builder.build() {
                                window.paint_path(path, color);
                            }
                        }
                        Geometry::Text {
                            x,
                            y,
                            text,
                            size,
                            align,
                            weight,
                        } => {
                            let text = text.replace(['\n', '\r'], " ");
                            let mut base = window.text_style().font();
                            if let Some(weight) = weight {
                                base.weight = FontWeight(weight.clamp(100., 900.));
                            }
                            let runs = runs(&text, &base, color, window);
                            let line = window.text_system().shape_line(
                                text.into(),
                                px(*size),
                                &runs,
                                None,
                            );
                            let x = match align {
                                Some(Align::Center) => *x - f32::from(line.width) / 2.,
                                Some(Align::End) => *x - f32::from(line.width),
                                _ => *x,
                            };
                            let _ = line.paint(
                                at(x, *y),
                                px(*size + 2.),
                                gpui::TextAlign::Left,
                                None,
                                window,
                                cx,
                            );
                        }
                    }
                }
            });
        },
    )
    .absolute()
    .inset_0()
    .size_full()
}
