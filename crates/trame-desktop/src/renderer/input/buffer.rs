use serde_json::{Value, json};
use std::{borrow::Cow, collections::VecDeque, ffi::CStr, ops::Range};
use unicode_segmentation::UnicodeSegmentation;

const HISTORY_LIMIT: usize = 64;

#[derive(Clone, Copy, Default)]
struct Selection {
    anchor: usize,
    head: usize,
}

#[derive(Clone, Default)]
struct Snapshot {
    text: String,
    selection: Selection,
}

struct Composition {
    before: Snapshot,
    range: Range<usize>,
}

#[derive(Default)]
pub(super) struct Buffer {
    current: Snapshot,
    composition: Option<Composition>,
    undo: VecDeque<Snapshot>,
    redo: Vec<Snapshot>,
}

enum CompositionEdit {
    Update { started: bool, text: String },
    End(String),
}

#[derive(Default)]
pub(super) struct Edit {
    composition: Option<CompositionEdit>,
    changed: bool,
}

impl Edit {
    pub(super) fn affects_layout(&self) -> bool {
        self.changed || self.composition.is_some()
    }

    pub(super) fn emit(self, value: &str, mut dispatch: impl FnMut(&'static CStr, Value)) {
        let mut event = |name, data: Option<&str>, is_composing| {
            let mut payload = json!({
                "value": value,
                "target": { "value": value },
                "isComposing": is_composing,
            });
            if let Some(data) = data {
                payload["data"] = json!(data);
            }
            dispatch(name, payload);
        };
        match self.composition {
            Some(CompositionEdit::Update { started, text }) => {
                if started {
                    event(c"onCompositionStart", Some(""), true);
                }
                event(c"onCompositionUpdate", Some(&text), true);
            }
            Some(CompositionEdit::End(text)) => event(c"onCompositionEnd", Some(&text), false),
            None => {}
        }
        if self.changed {
            event(c"onChange", None, false);
        }
    }
}

impl Buffer {
    pub(super) fn text(&self) -> &str {
        &self.current.text
    }

    pub(super) fn cursor(&self) -> usize {
        self.current.selection.head
    }

    pub(super) fn selection(&self) -> Range<usize> {
        let Selection { anchor, head } = self.current.selection;
        anchor.min(head)..anchor.max(head)
    }

    pub(super) fn selection_reversed(&self) -> bool {
        self.cursor() < self.current.selection.anchor
    }

    pub(super) fn marked(&self) -> Option<Range<usize>> {
        self.composition.as_ref().map(|mark| mark.range.clone())
    }

    pub(super) fn marked_matches(&self, text: &str) -> bool {
        self.marked()
            .is_some_and(|range| &self.text()[range] == text)
    }

    pub(super) fn set_selection(&mut self, range: Range<usize>) {
        self.set_selection_direction(range, false);
    }

    pub(super) fn set_selection_direction(&mut self, range: Range<usize>, reversed: bool) {
        let (anchor, head) = if reversed {
            (range.end, range.start)
        } else {
            (range.start, range.end)
        };
        self.current.selection = Selection { anchor, head };
    }

    pub(super) fn move_to(&mut self, index: usize, extend: bool) {
        self.current.selection.head = index;
        if !extend {
            self.current.selection.anchor = index;
        }
    }

    pub(super) fn set_external(&mut self, text: String, initial: bool) {
        self.cancel_composition();
        if text == self.current.text {
            return;
        }
        let selection = if initial {
            Selection {
                anchor: text.len(),
                head: text.len(),
            }
        } else {
            Selection {
                anchor: text.floor_char_boundary(self.current.selection.anchor),
                head: text.floor_char_boundary(self.current.selection.head),
            }
        };
        self.current = Snapshot { text, selection };
        self.undo.clear();
        self.redo.clear();
    }

    pub(super) fn replace(&mut self, range: Range<usize>, text: &str) -> Edit {
        let composition = self.composition.take();
        let cursor = range.start + text.len();
        if composition.is_none() && &self.text()[range.clone()] == text {
            self.move_to(cursor, false);
            return Edit::default();
        }
        let ended = composition.is_some();
        let before = composition.map_or_else(|| self.current.clone(), |mark| mark.before);
        self.current.text.replace_range(range, text);
        self.move_to(cursor, false);
        Edit {
            changed: self.record(before),
            composition: ended.then(|| CompositionEdit::End(text.to_owned())),
        }
    }

    fn mark(&mut self, range: Range<usize>, text: &str, selected: Range<usize>) -> Edit {
        let started = self.composition.is_none();
        let start = range.start;
        let marked_range = start..start + text.len();
        if let Some(mark) = &mut self.composition {
            mark.range = marked_range;
        } else {
            self.composition = Some(Composition {
                before: self.current.clone(),
                range: marked_range,
            });
        }
        self.current.text.replace_range(range, text);
        self.set_selection(start + selected.start..start + selected.end);
        Edit {
            composition: Some(CompositionEdit::Update {
                started,
                text: text.to_owned(),
            }),
            changed: false,
        }
    }

    pub(super) fn finish_composition(&mut self) -> Edit {
        let Some(mark) = self.composition.take() else {
            return Edit::default();
        };
        let text = self.text()[mark.range].to_owned();
        Edit {
            composition: Some(CompositionEdit::End(text)),
            changed: self.record(mark.before),
        }
    }

    pub(super) fn cancel_composition(&mut self) -> Edit {
        let Some(mark) = self.composition.take() else {
            return Edit::default();
        };
        self.current = mark.before;
        Edit {
            composition: Some(CompositionEdit::End(String::new())),
            changed: false,
        }
    }

    pub(super) fn step_history(&mut self, redo: bool) -> Edit {
        if redo {
            let Some(next) = self.redo.pop() else {
                return Edit::default();
            };
            self.undo
                .push_back(std::mem::replace(&mut self.current, next));
        } else {
            let Some(previous) = self.undo.pop_back() else {
                return Edit::default();
            };
            self.redo
                .push(std::mem::replace(&mut self.current, previous));
        }
        Edit {
            changed: true,
            composition: None,
        }
    }

    fn record(&mut self, before: Snapshot) -> bool {
        if self.current.text == before.text {
            return false;
        }
        if self.undo.len() == HISTORY_LIMIT {
            self.undo.pop_front();
        }
        self.undo.push_back(before);
        self.redo.clear();
        true
    }

    pub(super) fn boundary(&self, offset: usize, before: bool, word: bool) -> usize {
        let text = self.text();
        match (before, word) {
            (true, true) => text
                .unicode_word_indices()
                .take_while(|(index, _)| *index < offset)
                .last()
                .map_or(0, |(index, _)| index),
            (false, true) => text
                .unicode_word_indices()
                .map(|(index, word)| index + word.len())
                .find(|index| *index > offset)
                .unwrap_or(text.len()),
            (true, false) => text
                .grapheme_indices(true)
                .rev()
                .find_map(|(index, _)| (index < offset).then_some(index))
                .unwrap_or(0),
            (false, false) => text
                .grapheme_indices(true)
                .find_map(|(index, _)| (index > offset).then_some(index))
                .unwrap_or(text.len()),
        }
    }

    pub(super) fn insert_platform_text(
        &mut self,
        range: Option<Range<usize>>,
        text: &str,
        multiline: bool,
    ) -> Edit {
        let explicit_range = range.is_some();
        let range = self.replacement_range(range);
        // GPUI sends deletion of the marked range when the platform cancels preedit.
        if explicit_range && text.is_empty() && self.marked().as_ref() == Some(&range) {
            self.cancel_composition()
        } else {
            self.replace(range, &normalized(text, multiline))
        }
    }

    pub(super) fn preedit(
        &mut self,
        range: Option<Range<usize>>,
        text: &str,
        new_selection: Option<Range<usize>>,
        multiline: bool,
    ) -> Edit {
        if text.is_empty() {
            return self.cancel_composition();
        }
        let original = text;
        let text = normalized(original, multiline);
        let selection = if let Some(selection) = new_selection {
            let offsets = utf8_range(original, selection);
            normalized(&original[..offsets.start], multiline).len()
                ..normalized(&original[..offsets.end], multiline).len()
        } else {
            text.len()..text.len()
        };
        self.mark(self.replacement_range(range), &text, selection)
    }

    fn replacement_range(&self, range_utf16: Option<Range<usize>>) -> Range<usize> {
        range_utf16
            .map(|range| utf8_range(self.text(), range))
            .or_else(|| self.marked())
            .unwrap_or_else(|| self.selection())
    }
}

pub(super) fn normalized(text: &str, multiline: bool) -> Cow<'_, str> {
    if multiline && text.contains('\r') {
        Cow::Owned(text.replace("\r\n", "\n").replace('\r', "\n"))
    } else if !multiline && text.contains(['\r', '\n']) {
        Cow::Owned(text.replace("\r\n", " ").replace(['\r', '\n'], " "))
    } else {
        Cow::Borrowed(text)
    }
}

pub(super) fn utf8_range(text: &str, range: Range<usize>) -> Range<usize> {
    let offset = |units: usize| {
        let mut utf16 = 0;
        for (index, character) in text.char_indices() {
            if utf16 >= units {
                return index;
            }
            utf16 += character.len_utf16();
        }
        text.len()
    };
    let start = offset(range.start);
    start..offset(range.end).max(start)
}

pub(super) fn utf16_range(text: &str, range: Range<usize>) -> Range<usize> {
    text[..range.start].encode_utf16().count()..text[..range.end].encode_utf16().count()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        bridge::{Id, Kind, ROOT},
        data_host::with_bytes,
        engine::{Engine, Turn},
    };

    #[test]
    fn ime_edits_reach_a_controlled_hermes_textarea() {
        let mut engine = Engine::open(true).unwrap();
        engine
            .turn(Turn::Event(ROOT, c"hostTestInput", "{}"))
            .unwrap();
        let id = engine.tree().nodes[&ROOT].children[0];
        let node = &engine.tree().nodes[&id];
        assert_eq!(node.kind, Kind::Textarea);
        let original = node.props.value.clone().unwrap();
        let mut buffer = Buffer::default();
        buffer.set_external(original.clone(), true);
        let target = utf8_range(buffer.text(), 1..3);
        buffer.set_selection(target);

        let edit = buffer.preedit(Some(1..3), "字🧑‍💻", Some(1..6), true);
        dispatch(&mut engine, id, &buffer, edit);
        assert_eq!(utf16_range(buffer.text(), buffer.selection()), 2..7);

        let edit = buffer.preedit(None, "日本", None, true);
        dispatch(&mut engine, id, &buffer, edit);
        assert_eq!(
            engine.tree().nodes[&id].props.value.as_deref(),
            Some(original.as_str())
        );

        let edit = buffer.insert_platform_text(None, "日本語", true);
        dispatch(&mut engine, id, &buffer, edit);
        assert_eq!(
            engine.tree().nodes[&id].props.value.as_deref(),
            Some("a日本語b")
        );

        let edit = buffer.step_history(false);
        dispatch(&mut engine, id, &buffer, edit);
        assert_eq!(
            engine.tree().nodes[&id].props.value.as_deref(),
            Some(original.as_str())
        );
        assert_eq!(utf16_range(buffer.text(), buffer.selection()), 1..3);

        let edit = buffer.step_history(true);
        dispatch(&mut engine, id, &buffer, edit);
        assert_eq!(
            engine.tree().nodes[&id].props.value.as_deref(),
            Some("a日本語b")
        );
    }

    #[test]
    fn each_paste_gets_its_own_files_or_an_error() {
        let mut engine = Engine::open(true).unwrap();
        let mut turn = |id, name, data: Value, bytes: Vec<Vec<u8>>| {
            with_bytes(bytes, || {
                engine
                    .turn(Turn::Event(id, name, &data.to_string()))
                    .unwrap();
            });
            let id = engine.tree().nodes[&ROOT].children[0];
            (id, engine.tree().nodes[&id].props.value.clone().unwrap())
        };
        let (id, _) = turn(ROOT, c"hostTestPaste", json!({}), Vec::new());
        for request in 1..=4 {
            let paste = turn(id, c"onPaste", json!({ "request": request }), Vec::new());
            assert_eq!(paste, (id, String::new()));
        }
        let png = json!([{ "name": "b.png", "type": "image/png", "lastModified": 0 }]);
        for (reply, bytes, ended) in [
            (
                json!({ "request": 2, "files": png }),
                vec![vec![1, 2, 3]],
                "b.png image/png 3",
            ),
            (
                json!({ "request": 1, "error": "unread" }),
                Vec::new(),
                "unread",
            ),
            (json!({ "request": 3, "files": [] }), Vec::new(), "none"),
        ] {
            assert_eq!(turn(id, c"hostPaste", reply, bytes), (id, ended.into()));
        }
        let (other, _) = turn(ROOT, c"hostTestInput", json!({}), Vec::new());
        assert_ne!(other, id);
        let reply = json!({ "request": 4, "files": png });
        let (_, ended) = turn(id, c"hostPaste", reply, vec![vec![1]]);
        assert_eq!(ended, "The text box was closed before the paste was read.");
    }

    fn dispatch(engine: &mut Engine, id: Id, buffer: &Buffer, edit: Edit) {
        edit.emit(buffer.text(), |name, data| {
            engine
                .turn(Turn::Event(id, name, &data.to_string()))
                .unwrap();
        });
    }

    #[test]
    fn cancellation_preserves_reversed_selection_and_undo_history() {
        let mut buffer = Buffer::default();
        assert!(buffer.insert_platform_text(None, "a🧑‍💻", false).changed);
        let end = buffer.text().len();
        assert_eq!(buffer.boundary(end, true, false), 1);
        buffer.set_selection(end..1);
        buffer.preedit(None, "文", None, false);
        let range = utf16_range(buffer.text(), buffer.marked().unwrap());
        let cancel = buffer.insert_platform_text(Some(range), "", false);
        assert!(matches!(cancel.composition, Some(CompositionEdit::End(text)) if text.is_empty()));
        assert!(!cancel.changed);
        assert!(buffer.selection_reversed());
        assert_eq!(buffer.selection(), 1..end);
        assert!(buffer.step_history(false).changed);
        assert_eq!(buffer.text(), "");
    }
}
