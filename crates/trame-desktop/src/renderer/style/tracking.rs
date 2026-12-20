#![allow(
    clippy::cast_precision_loss,
    reason = "pixel, cell and index values are small and in range"
)]
use std::{cell::RefCell, rc::Rc, sync::Arc};

use gpui::{
    AnyElement, App, AvailableSpace, Bounds, Element, ElementId, GlobalElementId,
    InspectorElementId, IntoElement, LayoutId, LineLayout, Pixels, SharedString, Size,
    TextOverflow, TextStyle, WhiteSpace, Window, WrapBoundary, WrappedLine, WrappedLineLayout, px,
    size,
};

use super::number;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Tracking {
    Pixels(f32),
    Em(f32),
    Rem(f32),
}

impl Tracking {
    pub(super) fn parse(value: &str) -> Option<Self> {
        if value == "normal" {
            return Some(Self::Pixels(0.0));
        }
        if let Some(value) = value.strip_suffix("rem") {
            return number(value).map(Self::Rem);
        }
        if let Some(value) = value.strip_suffix("em") {
            return number(value).map(Self::Em);
        }
        number(value.strip_suffix("px").unwrap_or(value)).map(Self::Pixels)
    }

    fn pixels(self, font_size: Pixels, rem_size: Pixels) -> Pixels {
        match self {
            Self::Pixels(value) => px(value),
            Self::Em(value) => font_size * value,
            Self::Rem(value) => rem_size * value,
        }
    }
}

/// CSS `overflow-wrap`: where a word wider than its box may break.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(crate) enum Wrap {
    /// Never: the word overflows.
    #[default]
    Normal,
    /// Anywhere once it overflows; the min-content width is still the widest word.
    BreakWord,
    /// Anywhere, so the min-content width is one letter.
    Anywhere,
}

/// Whether such text draws as GPUI's own text (no tracking, wrap or clamp of the renderer's).
pub(crate) fn plain_text(tracking: Option<Tracking>, wrap: Wrap, clamped: bool) -> bool {
    matches!(
        tracking,
        None | Some(Tracking::Pixels(0.0) | Tracking::Em(0.0) | Tracking::Rem(0.0))
    ) && wrap == Wrap::Normal
        && !clamped
}

/// `clamped`: under a line clamp, whose last line this element ends in an ellipsis.
pub(crate) fn text(
    value: SharedString,
    tracking: Option<Tracking>,
    wrap: Wrap,
    clamped: bool,
) -> AnyElement {
    match tracking {
        _ if plain_text(tracking, wrap, clamped) => value.into_any_element(),
        tracking => TrackedText {
            value,
            tracking: tracking.unwrap_or(Tracking::Pixels(0.0)),
            wrap,
        }
        .into_any_element(),
    }
}

struct TrackedText {
    value: SharedString,
    tracking: Tracking,
    wrap: Wrap,
}

impl Element for TrackedText {
    type RequestLayoutState = Rc<RefCell<ShapedText>>;
    type PrepaintState = ();

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static std::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        window: &mut Window,
        _: &mut App,
    ) -> (LayoutId, Self::RequestLayoutState) {
        let style = window.text_style();
        let font_size = style.font_size.to_pixels(window.rem_size());
        let tracking = self.tracking.pixels(font_size, window.rem_size());
        let line_height = style
            .line_height
            .to_pixels(font_size.into(), window.rem_size());
        let state = Rc::new(RefCell::new(ShapedText {
            lines: Vec::new(),
            line_height,
            style,
        }));
        let measured = state.clone();
        let text = self.value.clone();
        let wrap = self.wrap;
        let id = window.request_measured_layout(
            gpui::Style::default(),
            move |known, available, window, _| {
                let mut state = measured.borrow_mut();
                // `overflow-wrap: anywhere`: as narrow as its widest letter, as tall as its own lines
                if wrap == Wrap::Anywhere
                    && known.width.is_none()
                    && available.width == AvailableSpace::MinContent
                {
                    let narrow = shape(
                        &text,
                        &state.style,
                        font_size,
                        tracking,
                        Some(px(0.)),
                        wrap,
                        window,
                    );
                    let width = narrow
                        .iter()
                        .map(|line| line.size(state.line_height).width.ceil())
                        .fold(px(0.), Pixels::max);
                    return size(width, state.line_height * (text.split('\n').count() as f32));
                }
                // CSS min-content: wrapped at its widest word, measured but not kept for paint
                if known.width.is_none()
                    && available.width == AvailableSpace::MinContent
                    && state.style.white_space == WhiteSpace::Normal
                {
                    let unwrapped =
                        shape(&text, &state.style, font_size, tracking, None, wrap, window);
                    let widest = unwrapped.iter().fold(px(0.), |widest, line| {
                        widest.max(min_content_width(&line.unwrapped_layout, &line.text))
                    });
                    let lines = shape(
                        &text,
                        &state.style,
                        font_size,
                        tracking,
                        Some(widest),
                        wrap,
                        window,
                    );
                    return lines.iter().fold(Size::default(), |total, line| {
                        let line_size = line.size(state.line_height);
                        size(
                            total.width.max(line_size.width.ceil()),
                            total.height + line_size.height,
                        )
                    });
                }
                let available_width = known.width.or(match available.width {
                    AvailableSpace::Definite(width) => Some(width),
                    _ => None,
                });
                state.lines = shape(
                    &text,
                    &state.style,
                    font_size,
                    tracking,
                    available_width,
                    wrap,
                    window,
                );
                let result: Size<Pixels> =
                    state.lines.iter().fold(Size::default(), |total, line| {
                        let line_size = line.size(state.line_height);
                        size(
                            total.width.max(line_size.width.ceil()),
                            total.height + line_size.height,
                        )
                    });
                result
            },
        );
        (id, state)
    }

    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        _: Bounds<Pixels>,
        _: &mut Self::RequestLayoutState,
        _: &mut Window,
        _: &mut App,
    ) {
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        state: &mut Self::RequestLayoutState,
        (): &mut (),
        window: &mut Window,
        cx: &mut App,
    ) {
        let state = state.borrow();
        let mut origin = bounds.origin;
        for line in &state.lines {
            let align = state.style.text_align;
            let line_height = state.line_height;
            if let Err(error) = line
                .paint_background(origin, line_height, align, Some(bounds), window, cx)
                .and_then(|()| line.paint(origin, line_height, align, Some(bounds), window, cx))
            {
                eprintln!("trame-desktop: could not paint tracked text: {error}");
            }
            origin.y += line.size(line_height).height;
        }
    }
}

struct ShapedText {
    lines: Vec<WrappedLine>,
    line_height: Pixels,
    style: TextStyle,
}

fn shape(
    text: &SharedString,
    style: &TextStyle,
    font_size: Pixels,
    tracking: Pixels,
    width: Option<Pixels>,
    mode: Wrap,
    window: &Window,
) -> Vec<WrappedLine> {
    let mut lines = shape_unwrapped(text.clone(), style, font_size, window);
    let mut remaining = style.line_clamp.unwrap_or(usize::MAX);
    let mut count = 0;
    for line in &mut lines {
        if remaining == 0 {
            break;
        }
        let mut layout = spaced_layout(&line.unwrapped_layout, tracking);
        if let (Some(width), Some(TextOverflow::Truncate(suffix))) = (width, &style.text_overflow)
            && layout.width > width
            && style.white_space == WhiteSpace::Nowrap
        {
            let suffix_layout = window.text_system().shape_line(
                suffix.clone(),
                font_size,
                &[style.to_run(suffix.len())],
                None,
            );
            let suffix_width = spaced_layout(&suffix_layout, tracking).width;
            let end = truncate_index(&layout, width - suffix_width - tracking);
            let shortened = SharedString::from(format!("{}{}", &line.text[..end], suffix));
            if let Some(shortened) = shape_unwrapped(shortened, style, font_size, window).pop() {
                *line = shortened;
                layout = spaced_layout(&line.unwrapped_layout, tracking);
            }
        }
        let mut native = WrappedLineLayout {
            unwrapped_layout: Arc::new(layout),
            ..Default::default()
        };
        if let Some(width) = width.filter(|_| style.white_space == WhiteSpace::Normal) {
            wrap(&mut native, &line.text, width, mode);
        }
        // CSS line-clamp: the last line shown ends in the marker, cut to fit
        if let (Some(width), Some(TextOverflow::Truncate(suffix))) = (width, &style.text_overflow)
            && style.white_space == WhiteSpace::Normal
            && native.wrap_boundaries.len() >= remaining
        {
            let source = line.text.clone();
            let fits = |end: usize| {
                let candidate = format!("{}{}", source[..end].trim_end(), suffix);
                let shaped = shape_unwrapped(candidate.into(), style, font_size, window).pop()?;
                let mut wrapped = WrappedLineLayout {
                    unwrapped_layout: Arc::new(spaced_layout(&shaped.unwrapped_layout, tracking)),
                    ..Default::default()
                };
                wrap(&mut wrapped, &shaped.text, width, mode);
                (wrapped.wrap_boundaries.len() < remaining).then_some((shaped, wrapped))
            };
            let ends: Vec<usize> = source.char_indices().map(|(i, _)| i).collect();
            let (mut low, mut high) = (0, ends.len().saturating_sub(1));
            let mut best = fits(0);
            while low < high {
                let middle = (low + high).div_ceil(2);
                match fits(ends[middle]) {
                    Some(found) => {
                        best = Some(found);
                        low = middle;
                    }
                    None => high = middle - 1,
                }
            }
            if let Some((shaped, wrapped)) = best {
                *line = shaped;
                native = wrapped;
            }
        }
        native.wrap_boundaries.truncate(remaining - 1);
        remaining -= native.wrap_boundaries.len() + 1;
        count += 1;
        **line = Arc::new(native);
    }
    lines.truncate(count);
    lines
}

fn shape_unwrapped(
    text: SharedString,
    style: &TextStyle,
    font_size: Pixels,
    window: &Window,
) -> Vec<WrappedLine> {
    let runs = [style.to_run(text.len())];
    match window
        .text_system()
        .shape_text(text, font_size, &runs, None, None)
    {
        Ok(lines) => lines.into_iter().collect(),
        Err(error) => {
            eprintln!("trame-desktop: could not shape tracked text: {error}");
            Vec::new()
        }
    }
}

fn spaced_layout(line: &LineLayout, spacing: Pixels) -> LineLayout {
    let mut runs = line.runs.clone();
    let mut previous = None;
    let mut offset = px(0.0);
    for run in &mut runs {
        let mut glyphs = std::mem::take(&mut run.glyphs).into_vec();
        for glyph in &mut glyphs {
            if previous.is_some() && previous != Some(glyph.index) {
                offset += spacing;
            }
            previous = Some(glyph.index);
            glyph.position.x += offset;
        }
        run.glyphs = gpui::ShapedGlyphs::from_vec(glyphs);
    }
    LineLayout {
        width: (line.width + offset).max(px(0.0)),
        runs,
        ascent: line.ascent,
        descent: line.descent,
        font_size: line.font_size,
        len: line.len,
    }
}

fn truncate_index(line: &LineLayout, limit: Pixels) -> usize {
    line.runs
        .iter()
        .flat_map(|run| &run.glyphs)
        .take_while(|glyph| glyph.position.x <= limit)
        .last()
        .map_or(0, |glyph| glyph.index)
}

fn wrap(layout: &mut WrappedLineLayout, text: &str, width: Pixels, mode: Wrap) {
    if layout.width() <= width {
        return;
    }
    layout.wrap_width = Some(width);
    let (boundaries, clusters) = clusters(&layout.unwrapped_layout);
    let breaks = line_breaks(&clusters, layout.unwrapped_layout.width, text, width, mode);
    layout
        .wrap_boundaries
        .extend(breaks.into_iter().map(|cluster| boundaries[cluster]));
}

/// The widest word of a shaped line: where `wrap` may break, trailing spaces excluded.
fn min_content_width(layout: &LineLayout, text: &str) -> Pixels {
    widest_word(&clusters(layout).1, layout.width, text)
}

/// A line's grapheme clusters: where each starts, as a wrap boundary and as (byte index, x).
fn clusters(layout: &LineLayout) -> (Vec<WrapBoundary>, Vec<(usize, Pixels)>) {
    let mut boundaries = Vec::new();
    let mut clusters: Vec<(usize, Pixels)> = Vec::new();
    for (run_ix, run) in layout.runs.iter().enumerate() {
        for (glyph_ix, glyph) in run.glyphs.iter().enumerate() {
            if clusters
                .last()
                .is_some_and(|(index, _)| *index == glyph.index)
            {
                continue;
            }
            boundaries.push(WrapBoundary { run_ix, glyph_ix });
            clusters.push((glyph.index, glyph.position.x));
        }
    }
    (boundaries, clusters)
}

/// The clusters that start a new line at `width`; `end` is the line's full width.
fn line_breaks(
    clusters: &[(usize, Pixels)],
    end: Pixels,
    text: &str,
    width: Pixels,
    mode: Wrap,
) -> Vec<usize> {
    let space = |index: usize| text[index..].starts_with(char::is_whitespace);
    let mut breaks = Vec::new();
    let mut start = px(0.0);
    let mut word = None;
    for (at, &(index, x)) in clusters.iter().enumerate() {
        let next = clusters.get(at + 1).map_or(end, |(_, x)| *x);
        if at > 0 && space(clusters[at - 1].0) && x > start {
            word = Some((at, x));
        }
        // a space at the end of a line hangs past the width, as in CSS
        if next - start > width && x > start && !space(index) {
            // under `overflow-wrap: normal` a word too wide for the line overflows it
            if let Some((at, x)) = word.take().or((mode != Wrap::Normal).then_some((at, x))) {
                breaks.push(at);
                start = x;
            }
        }
    }
    breaks
}

fn widest_word(clusters: &[(usize, Pixels)], end: Pixels, text: &str) -> Pixels {
    let space = |index: usize| text[index..].starts_with(char::is_whitespace);
    let mut widest = px(0.0);
    let mut start = px(0.0);
    for (at, &(index, x)) in clusters.iter().enumerate() {
        if at > 0 && space(clusters[at - 1].0) {
            start = x;
        }
        if !space(index) {
            widest = widest.max(clusters.get(at + 1).map_or(end, |(_, x)| *x) - start);
        }
    }
    widest
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A monospace line: one 10px cluster per character.
    fn mono(text: &str) -> (Vec<(usize, Pixels)>, Pixels) {
        let clusters: Vec<_> = text
            .char_indices()
            .enumerate()
            .map(|(n, (i, _))| (i, px(n as f32 * 10.0)))
            .collect();
        let end = px(clusters.len() as f32 * 10.0);
        (clusters, end)
    }

    #[test]
    fn min_content_is_the_widest_word_without_trailing_spaces() {
        let (clusters, end) = mono("ab cde  f ");
        assert_eq!(widest_word(&clusters, end, "ab cde  f "), px(30.0));
        let (clusters, end) = mono("");
        assert_eq!(widest_word(&clusters, end, ""), px(0.0));
    }

    #[test]
    fn breaks_between_words_and_lets_a_space_hang() {
        let text = "ab cde f";
        let (clusters, end) = mono(text);
        // "ab " is 30px: its space hangs past 25px instead of pushing "ab" down
        assert_eq!(
            line_breaks(&clusters, end, text, px(25.0), Wrap::Normal),
            [3, 7]
        );
        assert_eq!(
            line_breaks(&clusters, end, text, px(60.0), Wrap::Normal),
            [7]
        );
    }

    #[test]
    fn a_word_wider_than_the_line_breaks_only_when_overflow_wrap_allows() {
        let text = "abcdef gh";
        let (clusters, end) = mono(text);
        assert_eq!(
            line_breaks(&clusters, end, text, px(30.0), Wrap::Normal),
            [7]
        );
        assert_eq!(
            line_breaks(&clusters, end, text, px(30.0), Wrap::BreakWord),
            [3, 7]
        );
        // at no width at all, a word per line: CSS's min-content height
        assert_eq!(
            line_breaks(&clusters, end, text, px(0.0), Wrap::Normal),
            [7]
        );
    }
}
