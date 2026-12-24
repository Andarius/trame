mod buffer;
mod layout;
mod rich;

use super::clipboard::{self, Pasted};
use crate::{
    bridge::{Kind, LineEdge, Props, SelectionDirection},
    data_host::with_bytes,
};

use buffer::{Buffer, Edit, normalized, utf8_range, utf16_range};
use gpui::{
    App, AsyncApp, Bounds, ClipboardItem, Context, DispatchPhase, ElementId, ElementInputHandler,
    Entity, EntityInputHandler, FocusHandle, GlobalElementId, InspectorElementId, KeyDownEvent,
    LayoutId, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, Pixels, Point,
    ScrollEvent, SharedString, Subscription, TextStyle, UTF16Selection, Window, point, prelude::*,
    px,
};
use layout::{BlockLayouts, TextLayout, TextShape, layout_style};
use rich::Document;
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    ffi::CStr,
    ops::Range,
    rc::Rc,
    sync::atomic::{AtomicU64, Ordering},
};
use unicode_segmentation::UnicodeSegmentation;

/// An `input type="number"`: only number characters, with `min`, `max`, `step` and the arrow keys.
#[derive(Clone, Copy, Default)]
struct Numeric {
    min: Option<f64>,
    max: Option<f64>,
    step: f64,
}

impl Numeric {
    fn clean(text: &str) -> String {
        text.chars()
            .filter(|c| c.is_ascii_digit() || matches!(c, '.' | '-' | '+' | 'e' | 'E'))
            .collect()
    }

    fn stepped(&self, current: &str, up: bool) -> String {
        let value = current
            .trim()
            .parse::<f64>()
            .unwrap_or(self.min.unwrap_or(0.0));
        let mut next = value + if up { self.step } else { -self.step };
        if let Some(min) = self.min {
            next = next.max(min);
        }
        if let Some(max) = self.max {
            next = next.min(max);
        }
        format!("{}", (next * 1e9).round() / 1e9)
    }
}

fn number(value: Option<&Value>) -> Option<f64> {
    match value? {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
}

type Dispatch = dyn Fn(&'static CStr, Value, &mut App);

pub(super) struct Input {
    focus: FocusHandle,
    dispatch: Rc<Dispatch>,
    buffer: Buffer,
    controlled: Option<String>,
    configured: bool,
    pending_ime_commit: bool,
    placeholder: SharedString,
    placeholder_style: super::style::Placeholder,
    multiline: bool,
    masked: bool,
    numeric: Option<Numeric>,
    rich: Option<RichInput>,
    disabled: bool,
    takes_files: bool,
    layout: Option<Rc<TextLayout>>,
    scroll: Point<Pixels>,
    follow_cursor: bool,
    desired_x: Option<Pixels>,
    before_wrap: bool,
    dragging: bool,
    // which Alt+press is selecting (0: none), so a drag adds one selection, not one per move
    alt_click: u32,
    alt_presses: u32,
    last_selection: Option<(usize, usize, bool, bool)>,
    blur: Option<Subscription>,
}

#[derive(Default)]
struct RichInput {
    document: Rc<Document>,
    layouts: RefCell<Option<Rc<BlockLayouts>>>,
    props: Option<Rc<Props>>,
    text_style: Option<TextStyle>,
    pending_caret: Option<CaretTarget>,
    dark: bool,
}

pub(super) enum CaretTarget {
    Line(Pixels, LineEdge),
    Point(Point<Pixels>),
}

impl Input {
    pub(super) fn new(
        focus: FocusHandle,
        kind: Kind,
        dispatch: impl Fn(&'static CStr, Value, &mut App) + 'static,
    ) -> Self {
        Self {
            focus,
            dispatch: Rc::new(dispatch),
            buffer: Buffer::default(),
            controlled: None,
            configured: false,
            pending_ime_commit: false,
            placeholder: SharedString::default(),
            placeholder_style: super::style::Placeholder::default(),
            multiline: kind != Kind::Input,
            masked: false,
            numeric: None,
            rich: (kind == Kind::RichText).then(RichInput::default),
            disabled: false,
            takes_files: false,
            layout: None,
            scroll: Point::default(),
            follow_cursor: true,
            desired_x: None,
            before_wrap: false,
            dragging: false,
            alt_click: 0,
            alt_presses: 0,
            last_selection: None,
            blur: None,
        }
    }

    pub(super) fn set_focus(&mut self, focus: FocusHandle) {
        if self.focus != focus {
            self.focus = focus;
            self.blur = None;
        }
    }

    pub(super) fn sync(
        &mut self,
        props: &Rc<Props>,
        dark: bool,
        placeholder_style: super::style::Placeholder,
    ) {
        self.placeholder_style = placeholder_style;
        let initial = !self.configured;
        if props.disabled && !self.disabled {
            self.dragging = false;
            self.pending_ime_commit = false;
            self.buffer.cancel_composition();
        }
        let value = props.value.as_deref();
        let next = value.or(if initial {
            props.default_value.as_deref()
        } else {
            None
        });
        let controlled_changed = self.controlled.as_deref() != value;
        if let Some(next) = next
            && (self.buffer.marked().is_none() || controlled_changed)
        {
            let next = normalized(next, self.multiline);
            if next != self.buffer.text() {
                self.buffer.set_external(next.into_owned(), initial);
                self.pending_ime_commit = false;
                self.follow_cursor = true;
                self.desired_x = None;
                self.before_wrap = false;
            }
        }
        if controlled_changed {
            self.controlled = value.map(str::to_owned);
        }
        let placeholder = props.placeholder.as_deref().unwrap_or_default();
        if self.placeholder.as_ref() != placeholder {
            self.placeholder = normalized(placeholder, self.multiline).into_owned().into();
        }
        if let Some(rich) = &mut self.rich {
            if !rich
                .props
                .as_ref()
                .is_some_and(|previous| Rc::ptr_eq(previous, props))
            {
                let source = next.unwrap_or(self.buffer.text());
                rich.document = Rc::new(Document::new(source, &props.spans));
                rich.props = Some(props.clone());
                if self.buffer.marked().is_none() {
                    let selection = rich
                        .document
                        .expand(self.buffer.text(), self.buffer.selection());
                    self.buffer
                        .set_selection_direction(selection, self.buffer.selection_reversed());
                }
            }
            rich.dark = dark;
        }
        self.disabled = props.disabled;
        self.takes_files = props.on_paste;
        self.masked = !self.multiline && props.input_type.as_deref() == Some("password");
        self.numeric =
            (!self.multiline && props.input_type.as_deref() == Some("number")).then(|| Numeric {
                min: number(props.min.as_ref()),
                max: number(props.max.as_ref()),
                step: number(props.step.as_ref())
                    .filter(|s| *s > 0.0)
                    .unwrap_or(1.0),
            });
        self.configured = true;
    }

    pub(super) fn set_selection_range(
        &mut self,
        range: Range<usize>,
        direction: Option<SelectionDirection>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.finish_composition(window, cx);
        if let Some(rich) = &mut self.rich {
            rich.pending_caret = None;
        }
        let range = utf8_range(self.buffer.text(), range.start.min(range.end)..range.end);
        let range = self.atomic_range(range);
        self.buffer.set_selection_direction(
            range,
            matches!(direction, Some(SelectionDirection::Backward)),
        );
        self.before_wrap = false;
        self.refresh_rich_layout(window);
        self.edited(window, cx);
    }

    pub(super) fn set_caret(
        &mut self,
        target: CaretTarget,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.rich.is_some() {
            self.finish_composition(window, cx);
            if let Some(rich) = &mut self.rich {
                rich.pending_caret = Some(target);
            }
        }
    }

    pub(super) fn add_selection_payload(&self, payload: &mut Value) {
        let range = self.buffer.selection();
        let range = utf16_range(self.buffer.text(), range);
        let cursor = self.buffer.cursor();
        let direction = if range.is_empty() {
            "none"
        } else if self.buffer.selection_reversed() {
            "backward"
        } else {
            "forward"
        };
        let (caret, first_line, last_line) = self.layout.as_ref().map_or_else(
            || (Bounds::default(), true, true),
            |layout| {
                let (first, last) = layout.at_outer_rows(cursor, self.before_wrap);
                (
                    layout.caret(cursor, self.before_wrap, self.scroll),
                    first,
                    last,
                )
            },
        );
        let selection = json!({
            "value": self.buffer.text(),
            "selectionStart": range.start,
            "selectionEnd": range.end,
            "selectionDirection": direction,
            "x": f32::from(caret.left()),
            "top": f32::from(caret.top()),
            "y": f32::from(caret.bottom()),
            "firstLine": first_line,
            "lastLine": last_line,
            "isComposing": self.buffer.marked().is_some(),
        });
        payload["target"] = selection.clone();
        if let (Some(payload), Value::Object(selection)) = (payload.as_object_mut(), selection) {
            payload.extend(selection);
        }
    }

    /// The carets and selections of a code editor besides the one the buffer holds, as byte ranges.
    fn extra_selections(&self) -> Vec<Range<usize>> {
        let Some(props) = self.rich.as_ref().and_then(|rich| rich.props.as_ref()) else {
            return Vec::new();
        };
        let text = self.buffer.text();
        props
            .extra_selections
            .iter()
            .map(|&(start, end)| utf8_range(text, start.min(end)..end))
            .collect()
    }

    fn atomic_range(&self, range: Range<usize>) -> Range<usize> {
        self.rich.as_ref().map_or_else(
            || range.clone(),
            |rich| rich.document.expand(self.buffer.text(), range.clone()),
        )
    }

    fn snap(&self, offset: usize, before: Option<bool>) -> usize {
        self.rich.as_ref().map_or(offset, |rich| {
            rich.document.snap(self.buffer.text(), offset, before)
        })
    }

    fn shape(&self, style: TextStyle, window: &Window) -> TextShape {
        let marked = self.buffer.marked();
        let placeholder = self.buffer.text().is_empty() && marked.is_none();
        let text = if placeholder {
            self.placeholder.clone()
        } else {
            SharedString::from(self.buffer.text().to_owned())
        };
        let font_size = style.font_size.to_pixels(window.rem_size());
        let line_height = style
            .line_height
            .to_pixels(font_size.into(), window.rem_size())
            .max(px(1.));
        TextShape {
            text,
            placeholder,
            placeholder_style: self.placeholder_style.clone(),
            marked,
            multiline: self.multiline,
            style,
            font_size,
            line_height,
            rich: self
                .rich
                .as_ref()
                .map(|rich| (rich.document.clone(), rich.dark)),
            masked: self.masked,
        }
    }

    pub(super) fn key_down(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.disabled || !self.focus.is_focused(window) {
            return false;
        }
        let key = event.keystroke.key.as_str();
        if self.buffer.marked().is_some() {
            if key == "escape" {
                self.cancel_composition(window, cx);
                return true;
            }
            if !self.pending_ime_commit {
                return false;
            }
            self.finish_composition(window, cx);
        }

        let modifiers = event.keystroke.modifiers;
        let shortcut = modifiers.secondary(cx) && !modifiers.alt && !modifiers.function;
        if shortcut {
            match key {
                "a" => {
                    self.buffer.set_selection(0..self.buffer.text().len());
                    self.before_wrap = false;
                    self.edited(window, cx);
                    return true;
                }
                "x" | "c" => {
                    let range = self.buffer.selection();
                    if !range.is_empty() && !self.masked {
                        cx.write_to_clipboard(ClipboardItem::new_string(
                            self.buffer.text()[range.clone()].to_owned(),
                        ));
                        if key == "x" {
                            self.replace(range, "", window, cx);
                        }
                    }
                    return true;
                }
                "v" => {
                    if !(self.takes_files && self.paste_files(window, cx)) {
                        self.paste_text(window, cx);
                    }
                    return true;
                }
                "z" | "y" => {
                    let edit = self.buffer.step_history(key == "y" || modifiers.shift);
                    self.deliver(edit, window, cx);
                    return true;
                }
                _ => {}
            }
        }

        let extend = modifiers.shift;
        let cursor = self.buffer.cursor();
        let selection = self.buffer.selection();
        let word = if cfg!(target_os = "macos") {
            modifiers.alt && !modifiers.platform && !modifiers.control
        } else {
            modifiers.control && !modifiers.alt && !modifiers.platform
        };
        let bare =
            !modifiers.alt && !modifiers.control && !modifiers.platform && !modifiers.function;
        match key {
            "left" | "right" if bare || word => {
                let before = key == "left";
                let next = if extend || selection.is_empty() {
                    self.snap(self.buffer.boundary(cursor, before, word), Some(before))
                } else if before {
                    selection.start
                } else {
                    selection.end
                };
                self.before_wrap = false;
                self.buffer.move_to(next, extend);
            }
            "home" | "end" if bare || shortcut => {
                let text = self.buffer.text();
                if !shortcut
                    && self.rich.is_some()
                    && let Some(layout) = &self.layout
                {
                    let (next, before_wrap) =
                        layout.row_boundary(cursor, self.before_wrap, key == "end");
                    self.before_wrap = before_wrap;
                    self.buffer.move_to(next, extend);
                    self.edited(window, cx);
                    return true;
                }
                self.before_wrap = false;
                let next = match (key, shortcut) {
                    ("home", true) => 0,
                    ("home", false) => text[..cursor].rfind('\n').map_or(0, |index| index + 1),
                    (_, true) => text.len(),
                    (_, false) => text[cursor..]
                        .find('\n')
                        .map_or(text.len(), |index| cursor + index),
                };
                self.buffer.move_to(self.snap(next, None), extend);
            }
            "up" | "down" if bare && self.multiline => {
                if let Some(layout) = &self.layout {
                    let (next, before_wrap) = layout.vertically(
                        cursor,
                        self.before_wrap,
                        key == "up",
                        &mut self.desired_x,
                    );
                    self.before_wrap = self.rich.is_some() && before_wrap;
                    self.buffer.move_to(
                        self.snap(self.buffer.text().floor_char_boundary(next), None),
                        extend,
                    );
                }
                self.follow_cursor = true;
                self.emit_selection(window, cx);
                cx.notify();
                return true;
            }
            "backspace" | "delete" if bare || word => {
                let range = if selection.is_empty() {
                    let next = self.buffer.boundary(cursor, key == "backspace", word);
                    cursor.min(next)..cursor.max(next)
                } else {
                    selection
                };
                self.replace(range, "", window, cx);
                return true;
            }
            "up" | "down" if bare && self.numeric.is_some() => {
                let next = self
                    .numeric
                    .expect("numeric")
                    .stepped(self.buffer.text(), key == "up");
                let end = self.buffer.text().len();
                self.replace(0..end, &next, window, cx);
                return true;
            }
            "enter" | "return" if bare && self.multiline => {
                self.replace(selection, "\n", window, cx);
                return true;
            }
            "enter" | "return" if bare => return true,
            _ => return false,
        }
        self.edited(window, cx);
        true
    }

    fn edited(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.follow_cursor = true;
        self.desired_x = None;
        self.emit_selection(window, cx);
        cx.notify();
    }

    fn queue(
        &self,
        event: &'static CStr,
        payload: Value,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let dispatch = self.dispatch.clone();
        window.defer(cx, move |_, cx| dispatch(event, payload, cx));
    }

    fn paste_text(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(text) = cx.read_from_clipboard().and_then(|item| item.text()) {
            self.replace(self.buffer.selection(), &text, window, cx);
        }
    }

    /// Sends `onPaste`, then its files as `hostPaste` once they are read; false when text is to be pasted.
    fn paste_files(&self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        static REQUESTS: AtomicU64 = AtomicU64::new(0);
        let Some(read) = clipboard::files(window, cx) else {
            return false;
        };
        let request = REQUESTS.fetch_add(1, Ordering::Relaxed);
        self.queue(c"onPaste", json!({ "request": request }), window, cx);
        let dispatch = self.dispatch.clone();
        cx.spawn_in(window, async move |input, cx| {
            let pasted = crate::remote::blocking(read).await.unwrap_or_else(|error| {
                eprintln!("trame-desktop: paste: {error:#}");
                Err(clipboard::IMAGE_UNREAD)
            });
            let (reply, bytes) = match pasted {
                Ok(Pasted::Files(files)) => {
                    let (files, bytes): (Vec<_>, _) = files.into_iter().unzip();
                    (json!({ "request": request, "files": files }), bytes)
                }
                Ok(Pasted::Text(text)) => {
                    let _ = input.update_in(cx, |input, window, cx| {
                        if !input.disabled {
                            input.replace(input.buffer.selection(), &text, window, cx);
                        }
                    });
                    (json!({ "request": request, "files": [] }), Vec::new())
                }
                Err(error) => (json!({ "request": request, "error": error }), Vec::new()),
            };
            // not `update_in`: a closed window's box is answered too
            AsyncApp::update(cx, |cx| {
                with_bytes(bytes, || dispatch(c"hostPaste", reply, cx));
            });
        })
        .detach();
        true
    }

    fn emit_selection(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let range = self.buffer.selection();
        let selection = (
            range.start,
            range.end,
            self.buffer.selection_reversed(),
            self.before_wrap,
        );
        if self.last_selection.replace(selection) == Some(selection)
            || !self.focus.is_focused(window)
        {
            return;
        }
        let mut payload = json!({ "altClick": self.alt_click });
        self.add_selection_payload(&mut payload);
        self.queue(c"onSelect", payload, window, cx);
    }

    fn refresh_rich_layout(&mut self, window: &Window) {
        if let Some(rich) = &self.rich
            && let Some(style) = rich.text_style.clone()
            && let Some(bounds) = self.layout.as_ref().map(|layout| layout.bounds)
        {
            let shape = self.shape(style, window);
            let layouts = BlockLayouts::for_shape(&mut rich.layouts.borrow_mut(), &shape);
            let layout = layouts.at(bounds, window);
            self.scroll =
                layout.clamp_scroll(self.scroll, Some((self.buffer.cursor(), self.before_wrap)));
            self.layout = Some(Rc::new(layout));
        }
    }

    fn replace(
        &mut self,
        range: Range<usize>,
        text: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let range = self.atomic_range(range);
        self.before_wrap = false;
        let text = if self.numeric.is_some() {
            Numeric::clean(text)
        } else {
            text.to_owned()
        };
        let edit = self
            .buffer
            .replace(range, &normalized(&text, self.multiline));
        self.deliver(edit, window, cx);
    }

    fn finish_composition(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.pending_ime_commit = false;
        if self.buffer.marked().is_some() {
            let edit = self.buffer.finish_composition();
            self.deliver(edit, window, cx);
        }
    }

    fn cancel_composition(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.pending_ime_commit = false;
        if self.buffer.marked().is_some() {
            let edit = self.buffer.cancel_composition();
            self.deliver(edit, window, cx);
        }
    }

    fn deliver(&mut self, edit: Edit, window: &mut Window, cx: &mut Context<Self>) {
        if edit.affects_layout() {
            self.before_wrap = false;
            self.refresh_rich_layout(window);
        }
        edit.emit(self.buffer.text(), |event, mut payload| {
            self.add_selection_payload(&mut payload);
            self.queue(event, payload, window, cx);
        });
        self.edited(window, cx);
    }

    pub(super) fn mouse_down(
        &mut self,
        event: &MouseDownEvent,
        selectable: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.disabled {
            return;
        }
        self.finish_composition(window, cx);
        let (index, before_wrap) = self.mouse_index(event.position);
        self.before_wrap = before_wrap && event.click_count == 1;
        self.dragging = selectable && event.click_count == 1;
        self.alt_click = if event.modifiers.alt && event.click_count == 1 {
            self.alt_presses += 1;
            self.alt_presses
        } else {
            0
        };
        match (selectable, event.click_count) {
            (true, 3..) => self.buffer.set_selection(0..self.buffer.text().len()),
            (true, 2) if self.masked => self.buffer.set_selection(0..self.buffer.text().len()),
            (true, 2) => {
                let range =
                    self.buffer
                        .text()
                        .split_word_bound_indices()
                        .find_map(|(start, word)| {
                            let end = start + word.len();
                            (start <= index && (index < end || end == self.buffer.text().len()))
                                .then_some(start..end)
                        });
                if let Some(range) = range {
                    let range = self.atomic_range(range);
                    self.buffer.set_selection(range);
                }
            }
            _ => self
                .buffer
                .move_to(index, selectable && event.modifiers.shift),
        }
        self.edited(window, cx);
    }

    fn platform_range(&self, range: Option<Range<usize>>) -> Option<Range<usize>> {
        range.map(|range| {
            let text = self.buffer.text();
            let range = self.atomic_range(utf8_range(text, range));
            utf16_range(text, range)
        })
    }

    fn mouse_index(&self, position: Point<Pixels>) -> (usize, bool) {
        let (index, before_wrap) = self
            .layout
            .as_ref()
            .map_or((0, false), |layout| layout.index_at(position, self.scroll));
        (
            self.snap(self.buffer.text().floor_char_boundary(index), None),
            self.rich.is_some() && before_wrap,
        )
    }

    fn drag_to(&mut self, event: &MouseMoveEvent, window: &mut Window, cx: &mut Context<Self>) {
        if self.dragging {
            let (index, before_wrap) = self.mouse_index(event.position);
            self.before_wrap = before_wrap;
            self.buffer.move_to(index, true);
            self.edited(window, cx);
        }
    }

    pub(super) fn scroll_wheel(
        &mut self,
        event: &ScrollEvent,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(layout) = &self.layout {
            let delta = event.delta.pixel_delta(layout.line_height);
            let scroll = layout.clamp_scroll(self.scroll - point(px(0.), delta.y), None);
            if scroll != self.scroll {
                self.scroll = scroll;
                self.follow_cursor = false;
                cx.stop_propagation();
                cx.notify();
            }
        }
    }
}

impl EntityInputHandler for Input {
    fn text_for_range(
        &mut self,
        range: Range<usize>,
        adjusted: &mut Option<Range<usize>>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<String> {
        let text = self.buffer.text();
        let range = utf8_range(text, range);
        *adjusted = Some(utf16_range(text, range.clone()));
        Some(text[range].to_owned())
    }

    fn selected_text_range(
        &mut self,
        ignore_disabled_input: bool,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<UTF16Selection> {
        (!self.disabled || ignore_disabled_input).then(|| UTF16Selection {
            range: utf16_range(self.buffer.text(), self.buffer.selection()),
            reversed: self.buffer.selection_reversed(),
        })
    }

    fn marked_text_range(&self, _: &mut Window, _: &mut Context<Self>) -> Option<Range<usize>> {
        self.buffer
            .marked()
            .map(|range| utf16_range(self.buffer.text(), range))
    }

    fn unmark_text(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.finish_composition(window, cx);
    }

    fn replace_text_in_range(
        &mut self,
        range: Option<Range<usize>>,
        text: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.disabled || !self.focus.is_focused(window) {
            return;
        }
        if cfg!(target_os = "linux") && range.is_none() && self.buffer.marked_matches(text) {
            // Linux GPUI forwards the literal XKB preedit before delivering Escape.
            if !self.pending_ime_commit {
                self.pending_ime_commit = true;
                let input = cx.weak_entity();
                window.on_next_frame(move |window, cx| {
                    let _ = input.update(cx, |input, cx| {
                        if input.pending_ime_commit {
                            input.finish_composition(window, cx);
                        }
                    });
                });
                cx.notify();
            }
            return;
        }
        if self.pending_ime_commit {
            self.finish_composition(window, cx);
        }
        let range = self.platform_range(range);
        let cleaned = self.numeric.map(|_| Numeric::clean(text));
        if cleaned.as_deref() == Some("") && !text.is_empty() {
            return;
        }
        let edit = self.buffer.insert_platform_text(
            range,
            cleaned.as_deref().unwrap_or(text),
            self.multiline,
        );
        self.deliver(edit, window, cx);
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        range: Option<Range<usize>>,
        text: &str,
        new_selection: Option<Range<usize>>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.disabled || !self.focus.is_focused(window) {
            return;
        }
        if self.pending_ime_commit {
            self.finish_composition(window, cx);
        }
        let range = self.platform_range(range);
        let edit = self
            .buffer
            .preedit(range, text, new_selection, self.multiline);
        self.deliver(edit, window, cx);
    }

    fn bounds_for_range(
        &mut self,
        range: Range<usize>,
        _: Bounds<Pixels>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        let start = utf8_range(self.buffer.text(), range).start;
        self.layout.as_ref().map(|layout| {
            layout.caret(
                start,
                self.before_wrap && start == self.buffer.cursor(),
                self.scroll,
            )
        })
    }

    fn character_index_for_point(
        &mut self,
        position: Point<Pixels>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<usize> {
        let layout = self.layout.as_ref()?;
        layout.bounds.contains(&position).then(|| {
            let (index, _) = self.mouse_index(position);
            utf16_range(self.buffer.text(), index..index).start
        })
    }
}

impl Render for Input {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.blur.is_none() {
            self.blur = Some(cx.on_blur(&self.focus, window, |input, window, cx| {
                input.dragging = false;
                input.cancel_composition(window, cx);
            }));
        }
        TextElement(cx.entity())
    }
}

struct TextElement(Entity<Input>);

struct TextRequest {
    shape: TextShape,
    measured: Option<Rc<BlockLayouts>>,
}

impl Element for TextElement {
    type RequestLayoutState = TextRequest;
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
    ) -> (LayoutId, TextRequest) {
        let input = self.0.read(cx);
        let shape = input.shape(window.text_style(), window);
        let measured_layout = input
            .rich
            .as_ref()
            .map(|rich| BlockLayouts::for_shape(&mut rich.layouts.borrow_mut(), &shape));
        let style = layout_style(input.multiline, measured_layout.is_some(), window);
        let id = if let Some(measured_layout) = &measured_layout {
            let line_height = shape.line_height;
            let measured_layout = measured_layout.clone();
            window.request_measured_layout(style, move |known, available, window, _| {
                let width = known.width.or(match available.width {
                    gpui::AvailableSpace::Definite(width) => Some(width),
                    _ => None,
                });
                let bounds = Bounds::new(
                    Point::default(),
                    gpui::size(width.unwrap_or(Pixels::MAX), px(0.)),
                );
                let layout = measured_layout.at(bounds, window);
                let extent = layout.size();
                gpui::size(
                    width.unwrap_or(extent.width),
                    extent.height.max(line_height),
                )
            })
        } else {
            window.request_layout(style, [], cx)
        };
        (
            id,
            TextRequest {
                shape,
                measured: measured_layout,
            },
        )
    }

    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        request: &mut TextRequest,
        window: &mut Window,
        cx: &mut App,
    ) {
        self.0.update(cx, |input, cx| {
            let pending = input.rich.as_mut().and_then(|rich| {
                rich.text_style = Some(request.shape.style.clone());
                rich.pending_caret.take()
            });
            let layout = match &request.measured {
                Some(cache) => cache.at(bounds, window),
                None => TextLayout::new(&request.shape, bounds, window),
            };
            if let Some(target) = &pending {
                let (index, before_wrap) = match *target {
                    CaretTarget::Line(x, edge) => {
                        input.desired_x = Some(x - bounds.left() + input.scroll.x);
                        layout.caret_on_outer_row(x, input.scroll, edge)
                    }
                    CaretTarget::Point(point) => {
                        input.desired_x = None;
                        layout.index_at(point, input.scroll)
                    }
                };
                let index = input.snap(input.buffer.text().floor_char_boundary(index), None);
                input.buffer.move_to(index, false);
                input.before_wrap = before_wrap;
                input.follow_cursor = true;
            }
            let cursor = input
                .follow_cursor
                .then(|| (input.buffer.cursor(), input.before_wrap));
            input.scroll = layout.clamp_scroll(input.scroll, cursor);
            input.follow_cursor = false;
            input.layout = Some(Rc::new(layout));
            if pending.is_some() {
                input.emit_selection(window, cx);
            }
        });
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut TextRequest,
        (): &mut (),
        window: &mut Window,
        cx: &mut App,
    ) {
        let input = self.0.read(cx);
        let Some(layout) = input.layout.clone() else {
            return;
        };
        let focused = !input.disabled && input.focus.is_focused(window);
        if focused {
            window.handle_input(
                &input.focus,
                ElementInputHandler::new(bounds, self.0.clone()),
                cx,
            );
            let view = self.0.clone();
            window.on_mouse_event(move |event: &MouseUpEvent, phase, _, cx| {
                if phase == DispatchPhase::Capture && event.button == MouseButton::Left {
                    view.update(cx, |input, _| {
                        input.dragging = false;
                        input.alt_click = 0;
                    });
                }
            });
            let view = self.0.clone();
            window.on_mouse_event(move |event: &MouseMoveEvent, phase, window, cx| {
                if phase == DispatchPhase::Bubble && event.pressed_button == Some(MouseButton::Left)
                {
                    view.update(cx, |input, cx| input.drag_to(event, window, cx));
                }
            });
        }
        layout.paint(
            (input.buffer.cursor(), input.before_wrap),
            input.buffer.selection(),
            &input.extra_selections(),
            input.scroll,
            focused && window.is_window_active(),
            window,
            cx,
        );
    }
}

#[cfg(test)]
mod numeric_tests {
    use super::Numeric;

    #[test]
    fn number_fields_keep_number_characters_and_step_within_bounds() {
        assert_eq!(Numeric::clean("1a2.5-x"), "12.5-");
        let n = Numeric {
            min: Some(1.0),
            max: Some(30.0),
            step: 1.0,
        };
        for (current, up, expected) in [
            ("2", true, "3"),
            ("1", false, "1"),
            ("30", true, "30"),
            ("", true, "2"),
            ("x", false, "1"),
        ] {
            assert_eq!(n.stepped(current, up), expected, "{current} {up}");
        }
    }
}
