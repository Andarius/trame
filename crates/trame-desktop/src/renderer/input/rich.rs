#![allow(
    clippy::cast_possible_wrap,
    reason = "pixel, cell and index values are small and in range"
)]
use super::{super::style::parse_color, buffer::normalized};
use crate::bridge::EditorSpan;
use gpui::{FontStyle, FontWeight, StrikethroughStyle, TextRun, TextStyle, UnderlineStyle, px};
use std::ops::Range;

#[derive(Default, PartialEq)]
pub(super) struct Document {
    source: String,
    spans: Vec<Span>,
}

#[derive(PartialEq)]
struct Span {
    bytes: Range<usize>,
    style: EditorSpan,
}

struct Replacement {
    source: Range<usize>,
    display: Range<usize>,
}

#[derive(Default)]
pub(super) struct Projection {
    replacements: Vec<Replacement>,
}

impl Document {
    pub(super) fn new(source: &str, spans: &[EditorSpan]) -> Self {
        if spans.is_empty() {
            return Self::default();
        }
        let mut utf8 = Vec::new();
        let mut previous = None;
        let mut offset = 0;
        for ch in source.chars() {
            if (previous, ch) != (Some('\r'), '\n') {
                offset += ch.len_utf8();
            }
            utf8.extend(std::iter::repeat_n(offset, ch.len_utf16()));
            previous = Some(ch);
        }
        let source = normalized(source, true).into_owned();
        let offset = |index: usize| {
            if index == 0 {
                0
            } else {
                utf8.get(index - 1).copied().unwrap_or(source.len())
            }
        };
        let mut spans: Vec<_> = spans
            .iter()
            .filter_map(|span| {
                let bytes = offset(span.start)..offset(span.end);
                (!bytes.is_empty()).then(|| Span {
                    bytes,
                    style: span.clone(),
                })
            })
            .collect();
        spans.sort_by_key(|span| span.bytes.start);
        let mut last_chip_end = 0;
        for span in &mut spans {
            let Some(label) = &span.style.chip else {
                continue;
            };
            // a chip over several lines folds them, as a code editor's fold placeholder does
            if label.is_empty() || label.contains(['\n', '\r']) || span.bytes.start < last_chip_end
            {
                span.style.chip = None;
            } else {
                last_chip_end = span.bytes.end;
            }
        }
        Self { source, spans }
    }

    fn adjusted<'a>(
        &'a self,
        current: &str,
    ) -> impl Iterator<Item = (Range<usize>, &'a EditorSpan)> + 'a {
        // IME changes the buffer before controlled props catch up.
        let edit = (!self.spans.is_empty() && self.source != current).then(|| {
            let start = self
                .source
                .chars()
                .zip(current.chars())
                .take_while(|(before, after)| before == after)
                .map(|(ch, _)| ch.len_utf8())
                .sum::<usize>();
            let suffix = self.source[start..]
                .chars()
                .rev()
                .zip(current[start..].chars().rev())
                .take_while(|(before, after)| before == after)
                .map(|(ch, _)| ch.len_utf8())
                .sum::<usize>();
            (
                start..self.source.len() - suffix,
                current.len() as isize - self.source.len() as isize,
            )
        });
        self.spans.iter().filter_map(move |span| {
            let mut bytes = span.bytes.clone();
            if let Some((edit, delta)) = &edit {
                if bytes.start >= edit.end {
                    bytes.start = bytes.start.saturating_add_signed(*delta);
                    bytes.end = bytes.end.saturating_add_signed(*delta);
                } else if bytes.end > edit.start {
                    return None;
                }
            }
            Some((bytes, &span.style))
        })
    }

    pub(super) fn expand(&self, text: &str, mut range: Range<usize>) -> Range<usize> {
        if range.is_empty() {
            let offset = self.snap(text, range.start, None);
            return offset..offset;
        }
        for (chip, _) in self.adjusted(text).filter(|(_, span)| span.chip.is_some()) {
            if chip.start < range.end && range.start < chip.end {
                range.start = range.start.min(chip.start);
                range.end = range.end.max(chip.end);
            }
        }
        range
    }

    pub(super) fn snap(&self, text: &str, offset: usize, before: Option<bool>) -> usize {
        self.adjusted(text)
            .find_map(|(chip, span)| {
                (span.chip.is_some() && chip.start < offset && offset < chip.end)
                    .then(|| edge(offset, &chip, before))
            })
            .unwrap_or(offset)
    }

    #[allow(
        clippy::needless_pass_by_value,
        reason = "the marked range is part of the call's inputs"
    )]
    pub(super) fn project(
        &self,
        source: &str,
        style: &TextStyle,
        marked: Option<Range<usize>>,
        dark: bool,
    ) -> (String, Vec<TextRun>, Projection) {
        let spans: Vec<_> = self.adjusted(source).collect();
        let mut boundaries = vec![0, source.len()];
        for (range, _) in &spans {
            boundaries.extend([range.start, range.end]);
        }
        if let Some(marked) = &marked {
            boundaries.extend([marked.start, marked.end]);
        }
        boundaries.sort_unstable();
        boundaries.dedup();

        let mut display = String::with_capacity(source.len());
        let mut runs = Vec::new();
        let mut projection = Projection::default();
        let mut active = Vec::<&(Range<usize>, &EditorSpan)>::new();
        let mut next = spans.iter().peekable();
        let mut source_end = 0;
        for pair in boundaries.windows(2) {
            let [start, end] = [pair[0], pair[1]];
            if start < source_end {
                continue;
            }
            active.retain(|(range, _)| range.end > start);
            while next.peek().is_some_and(|(range, _)| range.start <= start) {
                if let Some(span) = next.next().filter(|(range, _)| range.end > start) {
                    active.push(span);
                }
            }
            let start_display = display.len();
            if let Some((range, chip)) = active.iter().find_map(|(range, span)| {
                span.chip
                    .as_deref()
                    .filter(|_| range.start == start)
                    .map(|chip| (range, chip))
            }) {
                display.extend(['\u{2009}']);
                display.push_str(chip);
                display.extend(['\u{2009}']);
                source_end = range.end;
                projection.replacements.push(Replacement {
                    source: range.clone(),
                    display: start_display..display.len(),
                });
            } else {
                display.push_str(&source[start..end]);
            }
            let mut run = style.to_run(display.len() - start_display);
            for (_, span) in &active {
                apply(&mut run, span, dark);
            }
            if marked
                .as_ref()
                .is_some_and(|marked| marked.contains(&start))
            {
                run.underline = Some(underline());
            }
            runs.push(run);
        }
        (display, runs, projection)
    }
}

fn apply(run: &mut TextRun, span: &EditorSpan, dark: bool) {
    let color =
        |value: &Option<String>| value.as_deref().and_then(|value| parse_color(value, dark));
    if let Some(color) = color(&span.color) {
        run.color = color;
    }
    if let Some(color) = color(&span.background_color) {
        run.background_color = Some(color);
    }
    if span.bold {
        run.font.weight = FontWeight::BOLD;
    }
    if span.italic {
        run.font.style = FontStyle::Italic;
    }
    if span.strike {
        run.strikethrough = Some(StrikethroughStyle {
            thickness: px(1.),
            color: None,
        });
    }
    if span.underline {
        run.underline = Some(underline());
    }
    if span.mono {
        run.font.family = crate::fonts::MONO.into();
        run.font.features = crate::fonts::MONO_FEATURES.clone();
    }
}

fn underline() -> UnderlineStyle {
    UnderlineStyle {
        color: None,
        thickness: px(1.),
        wavy: false,
    }
}

fn edge(index: usize, range: &Range<usize>, before: Option<bool>) -> usize {
    if before.unwrap_or(index - range.start < range.end - index) {
        range.start
    } else {
        range.end
    }
}

impl Projection {
    /// A password field's dots: one per grapheme, each mapped back to its source bytes.
    pub(super) fn masked(source: &str) -> (String, Self) {
        use unicode_segmentation::UnicodeSegmentation;
        let mut display = String::with_capacity(source.len());
        let replacements = source
            .grapheme_indices(true)
            .map(|(start, grapheme)| {
                let at = display.len();
                display.push('•');
                Replacement {
                    source: start..start + grapheme.len(),
                    display: at..display.len(),
                }
            })
            .collect();
        (display, Self { replacements })
    }

    pub(super) fn has_atoms(&self) -> bool {
        !self.replacements.is_empty()
    }

    pub(super) fn atom_at_display(&self, offset: usize) -> Option<&Range<usize>> {
        self.replacements
            .get(
                self.replacements
                    .partition_point(|entry| entry.display.end <= offset),
            )
            .filter(|entry| entry.display.contains(&offset))
            .map(|entry| &entry.display)
    }

    pub(super) fn display_offset(&self, source: usize) -> usize {
        self.offset(source, false)
    }

    pub(super) fn source_offset(&self, display: usize) -> usize {
        self.offset(display, true)
    }

    fn offset(&self, index: usize, from_display: bool) -> usize {
        let ranges = |entry: &Replacement| {
            if from_display {
                (entry.display.clone(), entry.source.clone())
            } else {
                (entry.source.clone(), entry.display.clone())
            }
        };
        let next = self
            .replacements
            .partition_point(|entry| ranges(entry).0.end <= index);
        if let Some(entry) = self.replacements.get(next) {
            let (from, to) = ranges(entry);
            if index == from.start {
                return to.start;
            }
            if from.contains(&index) {
                return if edge(index, &from, None) == from.start {
                    to.start
                } else {
                    to.end
                };
            }
        }
        next.checked_sub(1).map_or(index, |previous| {
            let (from, to) = ranges(&self.replacements[previous]);
            to.end + index - from.end
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masks_each_grapheme_with_one_dot() {
        let source = "ab🧪é";
        let (display, projection) = Projection::masked(source);
        assert_eq!(display, "••••");
        assert_eq!(projection.display_offset(2), 6);
        assert_eq!(projection.display_offset(source.len()), display.len());
        assert_eq!(projection.source_offset(9), 6);
        assert_eq!(projection.source_offset(7), 2);
        assert_eq!(Projection::masked("").0, "");
    }

    #[test]
    fn projects_styled_chips_without_changing_source_offsets() {
        let source = "🧪 {{green:ok}} and code";
        let spans: Vec<EditorSpan> = serde_json::from_str(
            r##"[
            {"start":3,"end":15,"chip":"ok","bold":true,"backgroundColor":"#44886622"},
            {"start":20,"end":24,"mono":true,"color":"#aa6547"}
        ]"##,
        )
        .unwrap();
        let document = Document::new(source, &spans);
        let style = TextStyle::default();
        let (text, runs, projection) = document.project(source, &style, None, false);
        assert_eq!(text, "🧪  ok  and code");
        assert_eq!(runs.iter().map(|run| run.len).sum::<usize>(), text.len());
        assert_eq!(runs[1].font.weight, FontWeight::BOLD);
        assert!(runs[1].background_color.is_some());
        assert_eq!(runs[3].font.family.as_ref(), crate::fonts::MONO);
        assert_eq!(projection.display_offset(5), 5);
        assert_eq!(projection.display_offset(17), 13);
        assert_eq!(projection.source_offset(13), 17);
        assert_eq!(document.expand(source, 8..9), 5..17);
        assert_eq!(document.snap(source, 12, Some(true)), 5);
        assert_eq!(document.snap(source, 12, Some(false)), 17);

        let edited = format!("• {source}");
        let (display, runs, _) = document.project(&edited, &style, Some(0..3), false);
        assert_eq!(display, format!("• {text}"));
        assert!(runs[0].underline.is_some());
        assert_eq!(document.expand(&edited, 12..13), 9..21);

        let source = "a\r\n🧪 {{green:ok}}";
        let document = Document::new(
            source,
            &[EditorSpan {
                start: 6,
                end: 18,
                ..spans[0].clone()
            }],
        );
        assert_eq!(
            document
                .project("a\n🧪 {{green:ok}}", &style, None, false)
                .0,
            "a\n🧪  ok "
        );

        let source = "if x:\n    y\n    z\nw";
        let fold: Vec<EditorSpan> =
            serde_json::from_str(r#"[{"start":5,"end":17,"chip":"…"}]"#).unwrap();
        let document = Document::new(source, &fold);
        let (text, _, projection) = document.project(source, &style, None, false);
        assert_eq!(text, "if x:\u{2009}…\u{2009}\nw");
        assert_eq!(projection.source_offset(text.len() - 1), source.len() - 1);
        assert_eq!(document.expand(source, 8..9), 5..17);
    }
}
