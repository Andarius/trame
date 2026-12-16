#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_possible_wrap,
    clippy::cast_precision_loss,
    clippy::cast_sign_loss,
    reason = "pixel, cell and index values are small and in range"
)]
use std::{
    cell::RefCell,
    collections::HashMap,
    hash::{DefaultHasher, Hash, Hasher},
    rc::Rc,
    sync::Arc,
};

use alacritty_terminal::{
    grid::Dimensions,
    index::{Column, Line, Point as TermPoint, Side},
    term::{cell::Flags, point_to_viewport},
    vte::ansi::{CursorShape, NamedColor},
};
use gpui::{
    App, Bounds, ContentMask, CursorStyle, DispatchPhase, Element, ElementId, ElementInputHandler,
    Entity, Font, FontStyle, FontWeight, GlobalElementId, GlyphRendering, Hitbox, HitboxBehavior,
    Hsla, InspectorElementId, LayoutId, LineLayout, MouseButton, MouseDownEvent, MouseMoveEvent,
    MouseUpEvent, Pixels, Point, ScrollEvent, SharedString, Size, Style, TextRun, UnderlineStyle,
    WeakEntity, Window, fill, font, point, px, relative, size,
};

use super::{GridSize, Terminal, fallback::Fallback};
use crate::fonts;

const PADDING: Pixels = px(6.);

#[derive(Clone)]
pub(super) struct Metrics {
    font: Font,
    pub(super) cell: Size<Pixels>,
    baseline: Pixels,
    fallback: Rc<Fallback>,
    lines: Rc<Lines>,
}

/// Shaped rows kept across frames: GPUI keeps only the last frame's, so a terminal shown again re-shaped every row.
#[derive(Default)]
struct Lines(RefCell<[HashMap<u64, ShapedRow>; 2]>);

type ShapedRow = (String, Arc<LineLayout>);

impl Lines {
    fn layout(
        &self,
        text: &str,
        font_size: Pixels,
        runs: &[TextRun],
        window: &Window,
    ) -> Arc<LineLayout> {
        let mut hasher = DefaultHasher::new();
        (text, font_size).hash(&mut hasher);
        for run in runs {
            (run.len, &run.font).hash(&mut hasher);
        }
        let key = hasher.finish();
        let [current, previous] = &mut *self.0.borrow_mut();
        if let Some((_, layout)) = current.get(&key).filter(|(kept, _)| kept == text) {
            return layout.clone();
        }
        let layout = match previous.remove(&key).filter(|(kept, _)| kept == text) {
            Some((_, layout)) => layout,
            None => window
                .text_system()
                .layout_line(text, font_size, runs, None),
        };
        current.insert(key, (text.to_owned(), layout.clone()));
        layout
    }

    /// Ends a paint: rows it did not draw are dropped.
    fn finish(&self) {
        let [current, previous] = &mut *self.0.borrow_mut();
        std::mem::swap(current, previous);
        current.clear();
    }
}

impl Metrics {
    fn new(terminal: &Terminal, window: &Window) -> Self {
        let text = window.text_system();
        let requested = terminal.font_family.as_ref();
        let family = if requested == fonts::MONO {
            terminal.font_family.clone()
        } else {
            text.all_font_names()
                .into_iter()
                .find(|family| family.eq_ignore_ascii_case(requested))
                .map_or_else(|| fonts::MONO.into(), Into::into)
        };
        let bundled = family == fonts::MONO;
        let mut font = font(family);
        font.features = fonts::MONO_FEATURES.clone();
        let id = text.resolve_font(&font);
        let font_size = terminal.font_size;
        let width = text
            .ch_advance(id, font_size)
            .unwrap_or(font_size * 0.6)
            .max(px(1.));
        // xterm.js in WebKit: line height 1 over the font's ascent and descent, each rounded.
        let ascent = text.ascent(id, font_size).round();
        // GPUI's descent is negative below the baseline.
        let descent = text.descent(id, font_size).abs().round();
        Self {
            font,
            cell: size(width, (ascent + descent).max(px(1.))),
            baseline: ascent,
            fallback: Rc::new(Fallback::new((!bundled).then_some(id))),
            lines: Rc::default(),
        }
    }

    fn origin(bounds: Bounds<Pixels>) -> Point<Pixels> {
        bounds.origin + point(PADDING, PADDING)
    }

    fn grid_size(&self, bounds: Bounds<Pixels>) -> GridSize {
        let available = bounds.size - size(PADDING * 2., PADDING * 2.);
        let cols = (f32::from(available.width) / f32::from(self.cell.width)).floor() as u16;
        let rows = (f32::from(available.height) / f32::from(self.cell.height)).floor() as u16;
        GridSize {
            cols: cols.clamp(2, 1024),
            rows: rows.clamp(1, 512),
        }
    }

    pub(super) fn screen_cell(
        &self,
        bounds: Bounds<Pixels>,
        point: TermPoint,
        offset: usize,
    ) -> Option<Bounds<Pixels>> {
        let display = point_to_viewport(offset, point)?;
        let origin = Self::origin(bounds)
            + gpui::point(
                self.cell.width * display.column.0,
                self.cell.height * display.line,
            );
        bounds
            .contains(&origin)
            .then(|| Bounds::new(origin, self.cell))
    }

    fn mouse_cell(
        &self,
        terminal: &Terminal,
        bounds: Bounds<Pixels>,
        position: Point<Pixels>,
    ) -> (TermPoint, Side) {
        let position = position - Self::origin(bounds);
        let row = (f32::from(position.y) / f32::from(self.cell.height)).floor() as i32;
        let line = row.clamp(0, terminal.model.screen_lines() as i32 - 1)
            - terminal.model.grid().display_offset() as i32;
        let x = f32::from(position.x) / f32::from(self.cell.width);
        let column = (x.floor() as usize).min(terminal.model.columns() - 1);
        let side = if x < column as f32 + 0.5 {
            Side::Left
        } else {
            Side::Right
        };
        (TermPoint::new(Line(line), Column(column)), side)
    }
}

pub(super) struct GridElement(pub(super) Entity<Terminal>);

impl Element for GridElement {
    type RequestLayoutState = ();
    type PrepaintState = Option<(Hitbox, Metrics)>;

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, ()) {
        let style = Style {
            flex_grow: 1.,
            size: size(relative(1.).into(), relative(1.).into()),
            ..Style::default()
        };
        (window.request_layout(style, [], cx), ())
    }

    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        (): &mut (),
        window: &mut Window,
        cx: &mut App,
    ) -> Self::PrepaintState {
        if bounds.size.width <= px(0.) || bounds.size.height <= px(0.) {
            return None;
        }
        let hitbox = window.insert_hitbox(bounds, HitboxBehavior::Normal);
        let metrics = self.0.update(cx, |terminal, cx| {
            let metrics = terminal
                .metrics
                .clone()
                .unwrap_or_else(|| Metrics::new(terminal, window));
            terminal.metrics = Some(metrics.clone());
            if bounds.size.width > PADDING * 2. && bounds.size.height > PADDING * 2. {
                terminal.set_size(metrics.grid_size(bounds), cx);
            }
            metrics
        });
        Some((hitbox, metrics))
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        (): &mut (),
        prepaint: &mut Self::PrepaintState,
        window: &mut Window,
        cx: &mut App,
    ) {
        let Some((hitbox, metrics)) = prepaint else {
            return;
        };
        let terminal = self.0.read(cx);
        let focus = terminal.focus.clone();
        let pointer = if terminal.mouse.has_link() {
            CursorStyle::PointingHand
        } else {
            CursorStyle::IBeam
        };
        window.handle_input(&focus, ElementInputHandler::new(bounds, self.0.clone()), cx);
        window.set_cursor_style(pointer, hitbox);
        self.listeners(hitbox.clone(), metrics.clone(), window);
        window.with_content_mask(Some(ContentMask { bounds }), |window| {
            paint_grid(terminal, bounds, metrics, window);
        });
        if terminal.trace && terminal.painted_generation != Some(terminal.generation) {
            self.0.update(cx, |terminal, _| {
                eprintln!("trame_terminal_paint={}", terminal.generation);
                terminal.painted_generation = Some(terminal.generation);
            });
        }
    }
}

impl GridElement {
    fn listeners(&self, hitbox: Hitbox, metrics: Metrics, window: &mut Window) {
        let entity = self.0.clone();
        let target = hitbox.clone();
        let geometry = metrics.clone();
        window.on_mouse_event(move |event: &MouseDownEvent, phase, window, cx| {
            // an overlay over the pane (the selection bubble) can keep the press for itself
            if phase == DispatchPhase::Bubble
                && target.is_hovered(window)
                && !window.default_prevented()
            {
                entity.update(cx, |terminal, cx| {
                    if !terminal.focus.is_focused(window) {
                        terminal.focus.focus(window, cx);
                        // a repaint registers its text input; a click the program takes paints nothing
                        cx.notify();
                    }
                    let (point, side) =
                        geometry.mouse_cell(terminal, target.bounds, event.position);
                    terminal.mouse_down(event, point, side, cx);
                    // a program that takes the mouse keeps its right clicks; Shift opens the pane's menu
                    if event.button == MouseButton::Right && terminal.report_mouse(event.modifiers)
                    {
                        cx.stop_propagation();
                    }
                });
            }
        });

        let entity = self.0.clone();
        let target = hitbox.clone();
        let geometry = metrics.clone();
        window.on_mouse_event(move |event: &MouseUpEvent, phase, window, cx| {
            if phase == DispatchPhase::Bubble {
                entity.update(cx, |terminal, cx| {
                    let (point, _) = geometry.mouse_cell(terminal, target.bounds, event.position);
                    let local = event.position - target.bounds.origin;
                    terminal.mouse_up(event, point, local, target.is_hovered(window), cx);
                });
            }
        });

        let entity = self.0.clone();
        let target = hitbox.clone();
        let geometry = metrics.clone();
        window.on_mouse_event(move |event: &MouseMoveEvent, phase, window, cx| {
            if phase == DispatchPhase::Bubble {
                entity.update(cx, |terminal, cx| {
                    let (point, side) =
                        geometry.mouse_cell(terminal, target.bounds, event.position);
                    terminal.mouse_move(event, point, side, target.is_hovered(window), cx);
                });
            }
        });

        let entity = self.0.clone();
        window.on_mouse_event(move |event: &ScrollEvent, phase, window, cx| {
            if phase == DispatchPhase::Bubble && hitbox.should_handle_scroll(window) {
                entity.update(cx, |terminal, cx| {
                    let (point, _) = metrics.mouse_cell(terminal, hitbox.bounds, event.position);
                    let delta = f32::from(event.delta.pixel_delta(metrics.cell.height).y)
                        / f32::from(metrics.cell.height);
                    terminal.scroll(delta, point, event.modifiers, cx);
                });
                cx.stop_propagation();
            }
        });
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Underline {
    Single,
    Double,
    Curly,
    Dotted,
    Dashed,
}

impl Underline {
    fn from_cell(flags: Flags, link: bool) -> Option<Self> {
        for (flag, style) in [
            (Flags::DOUBLE_UNDERLINE, Self::Double),
            (Flags::UNDERCURL, Self::Curly),
            (Flags::DOTTED_UNDERLINE, Self::Dotted),
            (Flags::DASHED_UNDERLINE, Self::Dashed),
            (Flags::UNDERLINE, Self::Single),
        ] {
            if flags.contains(flag) {
                return Some(style);
            }
        }
        link.then_some(Self::Single)
    }
}

#[derive(Clone, Copy, PartialEq)]
struct Decorations {
    background: Hsla,
    underline: Option<(Underline, Hsla)>,
    strike: Option<Hsla>,
}

struct GlyphCell {
    byte: usize,
    column: usize,
    color: Hsla,
    visible: bool,
}

#[derive(Default)]
struct Row {
    text: String,
    glyph_cells: Vec<GlyphCell>,
    text_runs: Vec<TextRun>,
    decorations: Vec<(usize, Decorations)>,
    visible: bool,
}

impl Row {
    fn append(
        &mut self,
        column: usize,
        cell: &alacritty_terminal::term::cell::Cell,
        color: Hsla,
        metrics: &Metrics,
        family: Option<SharedString>,
    ) {
        let flags = cell.flags;
        if flags.intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER) {
            return;
        }
        let index = self.text.len();
        let shown = !flags.contains(Flags::HIDDEN) && (cell.c != ' ' || cell.zerowidth().is_some());
        self.visible |= shown;
        self.glyph_cells.push(GlyphCell {
            byte: index,
            column,
            color,
            visible: shown,
        });
        self.text.push(if shown { cell.c } else { ' ' });
        if shown && let Some(extra) = cell.zerowidth() {
            self.text.extend(extra);
        }
        let mut font = metrics.font.clone();
        if let Some(family) = family {
            font.family = family;
        }
        if flags.contains(Flags::BOLD) {
            font.weight = FontWeight::BOLD;
        }
        if flags.contains(Flags::ITALIC) {
            font.style = FontStyle::Italic;
        }
        let len = self.text.len() - index;
        if let Some(previous) = self.text_runs.last_mut()
            && previous.font == font
        {
            previous.len += len;
        } else {
            self.text_runs.push(TextRun {
                len,
                font,
                color: Hsla::default(),
                background_color: None,
                underline: None,
                strikethrough: None,
            });
        }
    }

    fn paint(
        &mut self,
        origin: Point<Pixels>,
        metrics: &Metrics,
        font_size: Pixels,
        glyphs: GlyphRendering,
        cols: usize,
        background: Hsla,
        window: &mut Window,
    ) {
        for (i, &(column, d)) in self.decorations.iter().enumerate() {
            let end = self
                .decorations
                .get(i + 1)
                .map_or(cols, |(column, _)| *column);
            let width = metrics.cell.width * (end - column);
            let origin = origin + point(metrics.cell.width * column, px(0.));
            if d.background != background {
                window.paint_quad(fill(
                    Bounds::new(origin, size(width, metrics.cell.height)),
                    d.background,
                ));
            }
            if let Some((style, color)) = d.underline {
                paint_underline(origin, width, metrics.cell.height, style, color, window);
            }
            if let Some(color) = d.strike {
                let origin = origin + point(px(0.), metrics.baseline - font_size * 0.3);
                window.paint_quad(fill(Bounds::new(origin, size(width, px(1.))), color));
            }
        }
        if self.visible {
            let layout = metrics
                .lines
                .layout(&self.text, font_size, &self.text_runs, window);
            let mut last_cluster = None;
            let mut cluster_x = px(0.);
            for run in &layout.runs {
                for glyph in &run.glyphs {
                    let cell_index = self
                        .glyph_cells
                        .partition_point(|cell| cell.byte <= glyph.index)
                        .saturating_sub(1);
                    let cell = &self.glyph_cells[cell_index];
                    if last_cluster != Some(cell_index) {
                        last_cluster = Some(cell_index);
                        cluster_x = glyph.position.x;
                    }
                    if !cell.visible {
                        continue;
                    }
                    // Keep fallback glyphs and combining marks anchored in their VTE cell.
                    let position = origin
                        + point(
                            metrics.cell.width * cell.column + glyph.position.x - cluster_x,
                            metrics.baseline + glyph.position.y,
                        );
                    if glyph.is_emoji {
                        let _ = window.paint_emoji(position, run.font_id, glyph.id, font_size);
                    } else {
                        let _ = window.paint_glyph_with(
                            position,
                            run.font_id,
                            glyph.id,
                            font_size,
                            cell.color,
                            glyphs,
                        );
                    }
                }
            }
        }
        self.text.clear();
        self.glyph_cells.clear();
        self.text_runs.clear();
        self.decorations.clear();
        self.visible = false;
    }
}

fn paint_grid(terminal: &Terminal, bounds: Bounds<Pixels>, metrics: &Metrics, window: &mut Window) {
    let started = crate::perf::enabled().then(std::time::Instant::now);
    let grid = terminal.model.renderable_content();
    let background = terminal.palette.named(NamedColor::Background, grid.colors);
    window.paint_quad(fill(bounds, background));
    let cursor = grid.cursor.point;
    let focused = terminal.focused;
    let model = terminal.model.grid();
    let cursor_wide = model[cursor].flags.contains(Flags::WIDE_CHAR);
    let cols = model.columns();
    let origin = Metrics::origin(bounds);
    let mut row = Row::default();
    for entry in grid.display_iter {
        let cell = entry.cell;
        let flags = cell.flags;
        let column = entry.point.column.0;
        let spacer = flags.contains(Flags::WIDE_CHAR_SPACER) && column > 0;
        let leading = if spacer {
            &model[TermPoint::new(entry.point.line, Column(column - 1))]
        } else {
            cell
        };
        let mut fg = terminal
            .palette
            .resolve(leading.fg, leading.flags, grid.colors);
        let mut bg = terminal
            .palette
            .resolve(leading.bg, Flags::empty(), grid.colors);
        if leading.flags.contains(Flags::INVERSE) {
            std::mem::swap(&mut fg, &mut bg);
        }
        if grid
            .selection
            .is_some_and(|selection| selection.contains_cell(&entry, cursor, grid.cursor.shape))
        {
            bg = bg.blend(terminal.palette.selection);
            fg = terminal.palette.selection_text.unwrap_or(fg);
        }
        let hyperlink = leading.hyperlink();
        let link = terminal.mouse.highlights(
            entry.point,
            hyperlink
                .as_ref()
                .map(alacritty_terminal::term::cell::Hyperlink::uri),
        );
        let decorations = Decorations {
            background: bg,
            underline: Underline::from_cell(leading.flags, link).map(|style| {
                let color = leading.underline_color().map_or(fg, |color| {
                    terminal.palette.resolve(color, leading.flags, grid.colors)
                });
                (style, color)
            }),
            strike: leading.flags.contains(Flags::STRIKEOUT).then_some(fg),
        };
        if row
            .decorations
            .last()
            .is_none_or(|&(_, previous)| previous != decorations)
        {
            row.decorations.push((column, decorations));
        }
        let family = metrics.fallback.family(cell.c, window);
        row.append(column, cell, fg, metrics, family);
        if column == cols - 1 {
            let line = (entry.point.line.0 + grid.display_offset as i32) as usize;
            row.paint(
                origin + point(px(0.), metrics.cell.height * line),
                metrics,
                terminal.font_size,
                terminal.glyphs.rendering(),
                cols,
                background,
                window,
            );
        }
    }
    metrics.lines.finish();
    if let Some(started) = started {
        let ms = started.elapsed().as_secs_f64() * 1000.;
        crate::perf::mark(format_args!("term_paint ms={ms:.2}"));
    }
    if grid.cursor.shape != CursorShape::Hidden
        && let Some(mut caret) = metrics.screen_cell(bounds, cursor, grid.display_offset)
    {
        if cursor_wide {
            caret.size.width *= 2.;
        }
        if focused && !terminal.composition.is_empty() {
            paint_composition(terminal, caret, metrics, grid.colors, window);
        }
    }
}

/// The caret in its own view, so a blink repaints one cell and the cached grid stays untouched.
pub(super) struct CaretElement(pub(super) WeakEntity<Terminal>);

impl Element for CaretElement {
    type RequestLayoutState = ();
    type PrepaintState = ();

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, ()) {
        let style = Style {
            size: size(relative(1.).into(), relative(1.).into()),
            ..Style::default()
        };
        (window.request_layout(style, [], cx), ())
    }

    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        _: Bounds<Pixels>,
        (): &mut (),
        window: &mut Window,
        cx: &mut App,
    ) {
        let Some(terminal) = self.0.upgrade() else {
            return;
        };
        terminal.update(cx, |terminal, cx| {
            terminal.set_focused(
                terminal.focus.is_focused(window) && window.is_window_active(),
                cx,
            );
        });
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        (): &mut (),
        (): &mut (),
        window: &mut Window,
        cx: &mut App,
    ) {
        let Some(terminal) = self.0.upgrade() else {
            return;
        };
        let terminal = terminal.read(cx);
        if let Some(metrics) = terminal.metrics.as_ref() {
            window.with_content_mask(Some(ContentMask { bounds }), |window| {
                paint_caret(terminal, bounds, metrics, window);
            });
        }
    }
}

fn paint_caret(
    terminal: &Terminal,
    bounds: Bounds<Pixels>,
    metrics: &Metrics,
    window: &mut Window,
) {
    let grid = terminal.model.renderable_content();
    let focused = terminal.focused;
    if grid.cursor.shape == CursorShape::Hidden
        || !terminal.caret_shown()
        || (focused && !terminal.composition.is_empty())
    {
        return;
    }
    let model = terminal.model.grid();
    let cursor = grid.cursor.point;
    let Some(mut caret) = metrics.screen_cell(bounds, cursor, grid.display_offset) else {
        return;
    };
    let cell = &model[cursor];
    let wide = cell.flags.contains(Flags::WIDE_CHAR);
    if wide {
        caret.size.width *= 2.;
    }
    let color = terminal.palette.named(NamedColor::Cursor, grid.colors);
    if focused && grid.cursor.shape == CursorShape::Block {
        let background = terminal.palette.named(NamedColor::Background, grid.colors);
        let bg = terminal
            .palette
            .resolve(cell.bg, Flags::empty(), grid.colors);
        let bg = if cell.flags.contains(Flags::INVERSE) {
            terminal.palette.resolve(cell.fg, cell.flags, grid.colors)
        } else {
            bg
        };
        let text = terminal.palette.cursor_text.unwrap_or(bg);
        let mut row = Row::default();
        row.decorations.push((
            0,
            Decorations {
                background: color,
                underline: None,
                strike: None,
            },
        ));
        row.append(
            0,
            cell,
            text,
            metrics,
            metrics.fallback.family(cell.c, window),
        );
        row.paint(
            caret.origin,
            metrics,
            terminal.font_size,
            terminal.glyphs.rendering(),
            if wide { 2 } else { 1 },
            background,
            window,
        );
    } else {
        paint_cursor(caret, grid.cursor.shape, focused, color, window);
    }
}

fn paint_cursor(
    caret: Bounds<Pixels>,
    shape: CursorShape,
    focused: bool,
    color: Hsla,
    window: &mut Window,
) {
    match shape {
        CursorShape::Block if focused => {}
        CursorShape::Block | CursorShape::HollowBlock => {
            let pixel = px(1.);
            let horizontal = size(caret.size.width, pixel);
            let vertical = size(pixel, caret.size.height);
            for (origin, size) in [
                (caret.origin, horizontal),
                (point(caret.left(), caret.bottom() - pixel), horizontal),
                (caret.origin, vertical),
                (point(caret.right() - pixel, caret.top()), vertical),
            ] {
                window.paint_quad(fill(Bounds::new(origin, size), color));
            }
        }
        CursorShape::Underline => window.paint_quad(fill(
            Bounds::new(
                point(caret.left(), caret.bottom() - px(2.)),
                size(caret.size.width, px(2.)),
            ),
            color,
        )),
        CursorShape::Beam => window.paint_quad(fill(
            Bounds::new(caret.origin, size(px(2.), caret.size.height)),
            color,
        )),
        CursorShape::Hidden => {}
    }
}

fn paint_underline(
    origin: Point<Pixels>,
    width: Pixels,
    height: Pixels,
    style: Underline,
    color: Hsla,
    window: &mut Window,
) {
    let y = origin.y + height - px(2.);
    match style {
        Underline::Single | Underline::Double | Underline::Curly => {
            let wavy = style == Underline::Curly;
            let settings = UnderlineStyle {
                color: Some(color),
                thickness: px(1.),
                wavy,
            };
            window.paint_underline(
                point(origin.x, y - if wavy { px(1.) } else { px(0.) }),
                width,
                &settings,
            );
            if style == Underline::Double {
                window.paint_underline(point(origin.x, y - px(2.)), width, &settings);
            }
        }
        Underline::Dotted | Underline::Dashed => {
            let length = if style == Underline::Dotted {
                px(1.)
            } else {
                px(3.)
            };
            let mut x = px(0.);
            while x < width {
                window.paint_quad(fill(
                    Bounds::new(point(origin.x + x, y), size(length.min(width - x), px(1.))),
                    color,
                ));
                x += length + px(1.);
            }
        }
    }
}

fn paint_composition(
    terminal: &Terminal,
    caret: Bounds<Pixels>,
    metrics: &Metrics,
    colors: &alacritty_terminal::term::color::Colors,
    window: &mut Window,
) {
    let foreground = terminal.palette.named(NamedColor::Foreground, colors);
    let background = terminal.palette.named(NamedColor::Background, colors);
    let layout = window.text_system().layout_line(
        &terminal.composition,
        terminal.font_size,
        &[TextRun {
            len: terminal.composition.len(),
            font: metrics.font.clone(),
            color: foreground,
            background_color: None,
            underline: None,
            strikethrough: None,
        }],
        None,
    );
    window.paint_quad(fill(
        Bounds::new(caret.origin, size(layout.width, caret.size.height)),
        background,
    ));
    paint_underline(
        caret.origin,
        layout.width,
        caret.size.height,
        Underline::Single,
        foreground,
        window,
    );
    for run in &layout.runs {
        for glyph in &run.glyphs {
            let position = caret.origin + glyph.position + point(px(0.), metrics.baseline);
            if glyph.is_emoji {
                let _ = window.paint_emoji(position, run.font_id, glyph.id, terminal.font_size);
            } else {
                let _ = window.paint_glyph_with(
                    position,
                    run.font_id,
                    glyph.id,
                    terminal.font_size,
                    foreground,
                    terminal.glyphs.rendering(),
                );
            }
        }
    }
}
