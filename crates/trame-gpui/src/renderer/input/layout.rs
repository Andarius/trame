#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "pixel, cell and index values are small and in range"
)]
use super::rich::{Document, Projection};
use crate::bridge::LineEdge;
use gpui::{
    App, Bounds, ContentMask, Hsla, Pixels, Point, SharedString, TextAlign, TextRun, TextStyle,
    UnderlineStyle, Window, WrapBoundary, WrappedLine, WrappedLineLayout, fill, point, px,
    relative, rgba, size,
};
use std::{cell::RefCell, ops::Range, rc::Rc, sync::Arc};

const CARET_WIDTH: Pixels = px(1.5);

struct Line {
    start: usize,
    top: Pixels,
    shaped: WrappedLine,
}

#[derive(Clone, PartialEq)]
pub(super) struct TextShape {
    pub(super) text: SharedString,
    pub(super) placeholder: bool,
    pub(super) placeholder_style: crate::renderer::style::Placeholder,
    pub(super) marked: Option<Range<usize>>,
    pub(super) multiline: bool,
    pub(super) style: TextStyle,
    pub(super) font_size: Pixels,
    pub(super) line_height: Pixels,
    pub(super) rich: Option<(Rc<Document>, bool)>,
    pub(super) masked: bool,
}

#[derive(Clone)]
pub(super) struct TextLayout {
    lines: Rc<[Line]>,
    pub(super) bounds: Bounds<Pixels>,
    pub(super) line_height: Pixels,
    color: Hsla,
    len: usize,
    extent: gpui::Size<Pixels>,
    placeholder: bool,
    multiline: bool,
    projection: Rc<Projection>,
    backgrounds: bool,
}

// GPUI probes several widths before positioning the same shaped text.
pub(super) struct BlockLayouts {
    shape: TextShape,
    widths: RefCell<Vec<TextLayout>>,
}

impl BlockLayouts {
    pub(super) fn for_shape(slot: &mut Option<Rc<Self>>, shape: &TextShape) -> Rc<Self> {
        if let Some(cached) = slot
            && &cached.shape == shape
        {
            return cached.clone();
        }
        let cached = Rc::new(Self {
            shape: shape.clone(),
            widths: RefCell::default(),
        });
        *slot = Some(cached.clone());
        cached
    }

    pub(super) fn at(&self, bounds: Bounds<Pixels>, window: &Window) -> TextLayout {
        let mut widths = self.widths.borrow_mut();
        if let Some(layout) = widths
            .iter()
            .find(|l| l.bounds.size.width == bounds.size.width)
        {
            return TextLayout {
                bounds,
                ..layout.clone()
            };
        }
        let layout = TextLayout::new(&self.shape, bounds, window);
        if widths.len() == 4 {
            widths.remove(0);
        }
        widths.push(layout.clone());
        layout
    }
}

impl TextLayout {
    pub(super) fn new(shape: &TextShape, bounds: Bounds<Pixels>, window: &Window) -> Self {
        let style = &shape.style;
        let line_height = shape.line_height;
        let mut color = style.color;
        if shape.placeholder {
            match shape.placeholder_style.color {
                Some(placeholder) => color = placeholder,
                None => color.a *= 0.55,
            }
        }
        let len = shape.text.len();
        let (text, runs, projection) = if let Some((rich, dark)) = &shape.rich
            && !shape.placeholder
        {
            let (text, runs, projection) =
                rich.project(&shape.text, style, shape.marked.clone(), *dark);
            (text.into(), runs, projection)
        } else if shape.masked && !shape.placeholder {
            let (text, projection) = Projection::masked(&shape.text);
            let runs = vec![style.to_run(text.len())];
            (text.into(), runs, projection)
        } else {
            let mut font = style.font();
            if let Some(family) = shape
                .placeholder_style
                .family
                .clone()
                .filter(|_| shape.placeholder)
            {
                font.family = family;
            }
            let run = |len, underlined: bool| TextRun {
                len,
                font: font.clone(),
                color,
                background_color: None,
                underline: underlined.then_some(UnderlineStyle {
                    color: Some(color),
                    thickness: px(1.),
                    wavy: false,
                }),
                strikethrough: None,
            };
            let runs = match &shape.marked {
                Some(marked) => vec![
                    run(marked.start, false),
                    run(marked.len(), true),
                    run(len - marked.end, false),
                ],
                None => vec![run(len, false)],
            };
            (shape.text.clone(), runs, Projection::default())
        };
        let wrap_width = shape
            .multiline
            .then(|| (bounds.size.width - CARET_WIDTH).max(px(1.)));
        let atom_wrap = projection.has_atoms();
        let shaped = window
            .text_system()
            .shape_text(
                text,
                shape.font_size,
                &runs,
                wrap_width.filter(|_| !atom_wrap),
                None,
            )
            .unwrap_or_default();
        let mut start = 0;
        let mut top = px(0.);
        let mut width = px(0.);
        let lines = shaped
            .into_iter()
            .map(|mut shaped| {
                if let Some(width) = wrap_width.filter(|_| atom_wrap) {
                    wrap_atoms(&mut shaped, start, width, &projection);
                }
                let line_size = shaped.size(line_height);
                if atom_wrap {
                    let mut row_start = px(0.);
                    for boundary in shaped.wrap_boundaries() {
                        let glyph = &shaped.runs()[boundary.run_ix].glyphs[boundary.glyph_ix];
                        width = width.max(glyph.position.x - row_start);
                        row_start = glyph.position.x;
                    }
                    width = width.max(shaped.unwrapped_layout.width - row_start);
                } else {
                    width = width.max(line_size.width);
                }
                let line = Line { start, top, shaped };
                top += line_size.height;
                start += line.shaped.len() + 1;
                line
            })
            .collect();
        Self {
            lines,
            bounds,
            line_height,
            color: style.color,
            len,
            extent: size(width + CARET_WIDTH, top),
            placeholder: shape.placeholder,
            multiline: shape.multiline,
            projection: Rc::new(projection),
            backgrounds: runs.iter().any(|run| run.background_color.is_some()),
        }
    }

    fn point_for_index(&self, index: usize, before_wrap: bool) -> Point<Pixels> {
        if self.placeholder || self.lines.is_empty() {
            return point(px(0.), px(0.));
        }
        let index = self.projection.display_offset(index.min(self.len));
        let line = &self.lines[self.lines.partition_point(|line| line.start <= index) - 1];
        let unwrapped = &line.shaped.unwrapped_layout;
        let boundaries = line.shaped.wrap_boundaries();
        let local = index - line.start;
        let glyph = |boundary: &gpui::WrapBoundary| {
            &unwrapped.runs[boundary.run_ix].glyphs[boundary.glyph_ix]
        };
        let row = boundaries.partition_point(|boundary| {
            let boundary = glyph(boundary).index;
            boundary < local || boundary == local && !before_wrap
        });
        let start_x = row
            .checked_sub(1)
            .map_or(px(0.), |previous| glyph(&boundaries[previous]).position.x);
        point(
            unwrapped.x_for_index(local) - start_x,
            line.top + self.line_height * row,
        )
    }

    fn index_for_point(&self, local: Point<Pixels>) -> (usize, bool) {
        if self.placeholder || self.lines.is_empty() || local.y < px(0.) {
            return (0, false);
        }
        if local.y >= self.extent.height {
            return (self.len, false);
        }
        let line = &self.lines[self.lines.partition_point(|line| line.top <= local.y) - 1];
        let position = point(local.x, local.y - line.top);
        let row = (position.y / self.line_height) as usize;
        let mut index = line
            .shaped
            .closest_index_for_position(position, self.line_height)
            .unwrap_or_else(|boundary| boundary);
        let runs = line.shaped.runs();
        let row_end = line
            .shaped
            .wrap_boundaries()
            .get(row)
            .map(|boundary| runs[boundary.run_ix].glyphs[boundary.glyph_ix].index);
        if let Some(atom) = self.projection.atom_at_display(line.start + index)
            && row_end != Some(index)
        {
            let layout = &line.shaped.unwrapped_layout;
            let start_x = row.checked_sub(1).map_or(px(0.), |previous| {
                let boundary = line.shaped.wrap_boundaries()[previous];
                line.shaped.runs()[boundary.run_ix].glyphs[boundary.glyph_ix]
                    .position
                    .x
            });
            let left = layout.x_for_index(atom.start - line.start);
            let right = layout.x_for_index(atom.end - line.start);
            index = if position.x + start_x < (left + right) / 2. {
                atom.start
            } else {
                atom.end
            } - line.start;
        }
        let before_wrap = row_end == Some(index);
        (
            self.projection.source_offset(line.start + index),
            before_wrap,
        )
    }

    pub(super) fn size(&self) -> gpui::Size<Pixels> {
        self.extent
    }

    pub(super) fn at_outer_rows(&self, index: usize, before_wrap: bool) -> (bool, bool) {
        let y = self.point_for_index(index, before_wrap).y;
        (y == px(0.), y + self.line_height >= self.extent.height)
    }

    pub(super) fn index_at(&self, position: Point<Pixels>, scroll: Point<Pixels>) -> (usize, bool) {
        let mut position = position - self.origin(scroll);
        if !self.multiline {
            position.y = px(0.);
        }
        self.index_for_point(position)
    }

    pub(super) fn vertically(
        &self,
        index: usize,
        before_wrap: bool,
        up: bool,
        desired_x: &mut Option<Pixels>,
    ) -> (usize, bool) {
        let start = self.point_for_index(index, before_wrap);
        let x = *desired_x.get_or_insert(start.x);
        let row_offset = if up { -0.5 } else { 1.5 };
        self.index_for_point(point(x, start.y + self.line_height * row_offset))
    }

    pub(super) fn row_boundary(&self, index: usize, before_wrap: bool, end: bool) -> (usize, bool) {
        let x = if end { Pixels::MAX } else { px(0.) };
        let row = self.point_for_index(index, before_wrap).y;
        self.index_for_point(point(x, row + self.line_height / 2.))
    }

    pub(super) fn caret_on_outer_row(
        &self,
        x: Pixels,
        scroll: Point<Pixels>,
        edge: LineEdge,
    ) -> (usize, bool) {
        let y = match edge {
            LineEdge::First => self.line_height / 2.,
            LineEdge::Last => self.extent.height - self.line_height / 2.,
        };
        self.index_for_point(point(x - self.origin(scroll).x, y))
    }

    fn origin(&self, scroll: Point<Pixels>) -> Point<Pixels> {
        let mut origin = self.bounds.origin - scroll;
        if !self.multiline {
            origin.y += ((self.bounds.size.height - self.line_height) / 2.).max(px(0.));
        }
        origin
    }

    pub(super) fn clamp_scroll(
        &self,
        mut scroll: Point<Pixels>,
        cursor: Option<(usize, bool)>,
    ) -> Point<Pixels> {
        if self.placeholder {
            return Point::default();
        }
        let viewport = self.bounds.size;
        if let Some((cursor, before_wrap)) = cursor {
            let cursor = self.point_for_index(cursor, before_wrap);
            scroll.x = scroll
                .x
                .min(cursor.x)
                .max(cursor.x + CARET_WIDTH - viewport.width);
            scroll.y = scroll
                .y
                .min(cursor.y)
                .max(cursor.y + self.line_height - viewport.height);
        }
        let overflow = |extent: Pixels, viewport: Pixels| (extent - viewport).max(px(0.));
        scroll.x = scroll
            .x
            .clamp(px(0.), overflow(self.extent.width, viewport.width));
        scroll.y = scroll
            .y
            .clamp(px(0.), overflow(self.extent.height, viewport.height));
        scroll
    }

    pub(super) fn caret(
        &self,
        index: usize,
        before_wrap: bool,
        scroll: Point<Pixels>,
    ) -> Bounds<Pixels> {
        Bounds::new(
            self.origin(scroll) + self.point_for_index(index, before_wrap),
            size(CARET_WIDTH, self.line_height),
        )
    }

    pub(super) fn paint(
        &self,
        cursor: (usize, bool),
        selection: Range<usize>,
        extra: &[Range<usize>],
        scroll: Point<Pixels>,
        focused: bool,
        window: &mut Window,
        cx: &mut App,
    ) {
        let origin = self.origin(scroll);
        window.with_content_mask(
            Some(ContentMask {
                bounds: self.bounds,
            }),
            |window| {
                if self.backgrounds {
                    for line in self.lines.iter() {
                        let y = origin.y + line.top;
                        if y >= self.bounds.bottom() {
                            break;
                        }
                        if y + line.shaped.size(self.line_height).height > self.bounds.top() {
                            let _ = line.shaped.paint_background(
                                point(origin.x, y),
                                self.line_height,
                                TextAlign::Left,
                                None,
                                window,
                                cx,
                            );
                        }
                    }
                }
                if focused && !selection.is_empty() {
                    self.paint_selection(selection.clone(), origin, window);
                }
                for range in extra.iter().filter(|range| focused && !range.is_empty()) {
                    self.paint_selection(range.clone(), origin, window);
                }
                for line in self.lines.iter() {
                    let y = origin.y + line.top;
                    if y >= self.bounds.bottom() {
                        break;
                    }
                    if y + line.shaped.size(self.line_height).height > self.bounds.top() {
                        let _ = line.shaped.paint(
                            point(origin.x, y),
                            self.line_height,
                            TextAlign::Left,
                            None,
                            window,
                            cx,
                        );
                    }
                }
                if focused && selection.is_empty() {
                    window.paint_quad(fill(self.caret(cursor.0, cursor.1, scroll), self.color));
                }
                for range in extra.iter().filter(|range| focused && range.is_empty()) {
                    window.paint_quad(fill(self.caret(range.start, false, scroll), self.color));
                }
            },
        );
    }

    fn paint_selection(&self, selection: Range<usize>, origin: Point<Pixels>, window: &mut Window) {
        let start = origin + self.point_for_index(selection.start, false);
        let end = origin + self.point_for_index(selection.end, true);
        let mut paint = |left: Pixels, top: Pixels, right: Pixels, bottom: Pixels| {
            let bounds =
                Bounds::from_corners(point(left.min(right), top), point(left.max(right), bottom));
            window.paint_quad(fill(bounds, rgba(0x507c_ff66)));
        };
        if start.y == end.y {
            paint(start.x, start.y, end.x, end.y + self.line_height);
            return;
        }
        paint(
            start.x,
            start.y,
            self.bounds.right(),
            start.y + self.line_height,
        );
        if end.y > start.y + self.line_height {
            paint(
                origin.x,
                start.y + self.line_height,
                self.bounds.right(),
                end.y,
            );
        }
        paint(origin.x, end.y, end.x, end.y + self.line_height);
    }
}

pub(super) fn layout_style(multiline: bool, measured: bool, window: &Window) -> gpui::Style {
    let mut style = gpui::Style {
        flex_grow: 1.,
        ..Default::default()
    };
    style.size.width = relative(1.).into();
    if !measured {
        let rows = if multiline { 3. } else { 1. };
        style.size.height = (window.line_height() * rows).into();
    }
    style.min_size.height = px(0.).into();
    style
}

fn wrap_atoms(line: &mut WrappedLine, start: usize, width: Pixels, projection: &Projection) {
    let unwrapped = &line.unwrapped_layout;
    if unwrapped.width <= width {
        return;
    }
    // GPUI can break long text at any glyph, so measure each chip as one item.
    let mut items = Vec::new();
    let mut previous_atom = None;
    for (run_ix, run) in unwrapped.runs.iter().enumerate() {
        for (glyph_ix, glyph) in run.glyphs.iter().enumerate() {
            let atom = projection
                .atom_at_display(start + glyph.index)
                .map(|range| range.start);
            if atom.is_some() && atom == previous_atom {
                continue;
            }
            let space = line.text[glyph.index..].starts_with(char::is_whitespace);
            items.push((
                WrapBoundary { run_ix, glyph_ix },
                glyph.position.x,
                space && atom.is_none(),
                atom.is_some(),
            ));
            previous_atom = atom;
        }
    }
    let mut boundaries = Vec::new();
    let mut row = 0;
    let mut index = 0;
    let mut preferred = None;
    while index < items.len() {
        let (_, _, space, atom) = items[index];
        if index > row && (atom || !space && items[index - 1].2) {
            preferred = Some(index);
        }
        let next_x = items.get(index + 1).map_or(unwrapped.width, |item| item.1);
        if index > row && next_x - items[row].1 > width {
            row = preferred.take().unwrap_or(index);
            boundaries.push(items[row].0);
            index = row;
        }
        index += 1;
    }
    **line = Arc::new(WrappedLineLayout {
        unwrapped_layout: unwrapped.clone(),
        wrap_boundaries: boundaries.into_iter().collect(),
        wrap_width: Some(width),
    });
}
