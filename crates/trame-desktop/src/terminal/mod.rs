#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "pixel, cell and index values are small and in range"
)]
mod blink;
mod colors;
pub(crate) mod fallback;
mod glyphs;
mod keys;
mod mouse;
pub(crate) mod preferences;
mod reflow;
pub(crate) mod transport;
mod view;

use std::{cell::RefCell, ops::Range, rc::Rc, time::Instant};

use alacritty_terminal::{
    event::{Event, EventListener, WindowSize},
    grid::{Dimensions, Scroll},
    term::{Config, Osc52, Term, TermMode},
    vte::ansi::{CursorShape, CursorStyle, Processor},
};
use gpui::{
    App, AppContext, Bounds, ClipboardItem, Context, Entity, EntityInputHandler, FocusHandle,
    KeyDownEvent, Pixels, Point, Render, SharedString, Subscription, Task, UTF16Selection,
    WeakEntity, Window, px,
};
use serde_json::Value;

use crate::fonts;
use blink::{Blink, blinks};
use colors::Palette;
use glyphs::Glyphs;
pub(crate) use glyphs::follow_desktop_hinting;
use mouse::MouseState;
use view::{CaretElement, GridElement, Metrics};

#[derive(Clone, Copy, PartialEq, Eq)]
struct GridSize {
    cols: u16,
    rows: u16,
}

impl Dimensions for GridSize {
    fn total_lines(&self) -> usize {
        self.screen_lines()
    }

    fn screen_lines(&self) -> usize {
        usize::from(self.rows)
    }

    fn columns(&self) -> usize {
        usize::from(self.cols)
    }
}

#[derive(Clone, Default)]
struct Events(Rc<RefCell<Vec<Event>>>);

impl EventListener for Events {
    fn send_event(&self, event: Event) {
        if matches!(
            event,
            Event::PtyWrite(_)
                | Event::Title(_)
                | Event::ResetTitle
                | Event::ColorRequest(..)
                | Event::TextAreaSizeRequest(_)
        ) {
            self.0.borrow_mut().push(event);
        }
    }
}

type TextCallback = Box<dyn Fn(String, &mut App)>;

/// A finished selection: where the mouse let go in the pane, and whether the program takes a paste safely.
#[derive(Clone, Copy, PartialEq)]
pub(crate) struct SelectionEnd {
    pub x: f32,
    pub y: f32,
    pub paste: bool,
}

/// The link under the mouse: a URL, or an image path the shell printed; where the mouse met it in the window.
#[derive(Clone, PartialEq)]
pub(crate) struct LinkHover {
    pub url: String,
    pub image: bool,
    pub x: f32,
    pub y: f32,
}

type HoverCallback = Box<dyn Fn(Option<LinkHover>, &mut App)>;
type SelectionCallback = Box<dyn Fn(Option<SelectionEnd>, &mut App)>;

pub(crate) struct TerminalCallbacks {
    pub input: Box<dyn Fn(Vec<u8>)>,
    pub resize: Box<dyn Fn(u16, u16)>,
    pub title: TextCallback,
    pub link: TextCallback,
    // an image path clicked: shown full size
    pub image: TextCallback,
    pub hover: HoverCallback,
    pub selection: SelectionCallback,
}

pub(crate) struct Terminal {
    model: Term<Events>,
    parser: Processor,
    events: Events,
    sync: Option<(Instant, Task<()>)>,
    callbacks: Rc<TerminalCallbacks>,
    focus: FocusHandle,
    blur: Option<Subscription>,
    focus_in: Option<Subscription>,
    focused: bool,
    blink: Blink,
    blink_task: Option<Task<()>>,
    caret: Entity<Caret>,
    size: GridSize,
    sized: bool,
    metrics: Option<Metrics>,
    font_family: SharedString,
    font_size: Pixels,
    glyphs: Glyphs,
    palette: Palette,
    title: String,
    composition: String,
    mouse: MouseState,
    generation: u64,
    painted_generation: Option<u64>,
    trace: bool,
    // a read-only terminal: this text, drawn again at each new size
    replay: Option<Rc<[u8]>>,
    bindings: Option<Vec<keys::Binding>>,
    click_links: bool,
}

impl Terminal {
    pub(crate) fn new(
        cx: &mut App,
        focus: FocusHandle,
        callbacks: TerminalCallbacks,
    ) -> Entity<Self> {
        let events = Events::default();
        let size = GridSize { cols: 80, rows: 24 };
        fallback::warm_up();
        cx.new(|cx| {
            let weak = cx.entity().downgrade();
            Self {
                caret: cx.new(|_| Caret(weak)),
                model: new_grid(size, events.clone()),
                parser: Processor::new(),
                events,
                sync: None,
                callbacks: Rc::new(callbacks),
                focus,
                blur: None,
                focus_in: None,
                focused: false,
                blink: Blink::new(Instant::now()),
                blink_task: None,
                size,
                sized: false,
                metrics: None,
                font_family: fonts::MONO.into(),
                font_size: px(13.),
                glyphs: Glyphs::default(),
                palette: Palette::new(None, false),
                title: String::new(),
                composition: String::new(),
                mouse: MouseState::default(),
                generation: 0,
                painted_generation: None,
                trace: std::env::var_os("TRAME_DESKTOP_TRACE_XTEST").is_some(),
                replay: None,
                bindings: None,
                click_links: false,
            }
        })
    }

    /// The user's key bindings (JSON from Settings); `None` keeps the built-in defaults.
    pub(crate) fn set_key_bindings(&mut self, json: Option<&str>) {
        self.bindings = json.map(keys::parse_bindings);
    }

    pub(crate) fn set_click_links(&mut self, on: bool) {
        self.click_links = on;
    }

    pub(crate) fn configure(
        &mut self,
        font_size: f32,
        hinting: Option<&str>,
        contrast: bool,
        theme: Option<&Value>,
        dark: bool,
        cx: &mut Context<Self>,
    ) {
        let font_size = if font_size.is_finite() {
            px(font_size.clamp(8., 32.))
        } else {
            px(13.)
        };
        let font_family: SharedString = theme
            .and_then(|theme| theme.get("fontFamily")?.as_str())
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .unwrap_or(fonts::MONO)
            .to_owned()
            .into();
        let palette = Palette::new(theme, dark);
        let glyphs = Glyphs::new(hinting, contrast);
        if glyphs != self.glyphs {
            self.glyphs = glyphs;
            cx.notify();
        }
        if (font_size, &font_family, &palette) != (self.font_size, &self.font_family, &self.palette)
        {
            self.font_size = font_size;
            self.font_family = font_family;
            self.palette = palette;
            self.metrics = None;
            cx.notify();
        }
    }

    pub(crate) fn output(&mut self, bytes: &[u8], cx: &mut Context<Self>) {
        self.parser.advance(&mut self.model, bytes);
        let deadline = self.parser.sync_timeout().sync_timeout();
        if self.sync.as_ref().map(|(time, _)| *time) != deadline {
            self.sync = deadline.map(|deadline| {
                let timer = cx
                    .background_executor()
                    .timer(deadline.saturating_duration_since(Instant::now()));
                let task = cx.spawn(async move |terminal, cx| {
                    timer.await;
                    let _ = terminal.update(cx, |terminal, cx| {
                        if let Some((_, task)) = terminal.sync.take() {
                            task.detach();
                        }
                        terminal.parser.stop_sync(&mut terminal.model);
                        terminal.output_changed(cx);
                    });
                });
                (deadline, task)
            });
        }
        self.output_changed(cx);
    }

    /// Shows `text` (ANSI) read-only, with no cursor, scrolled to its end.
    pub(crate) fn show_replay(&mut self, text: &str, cx: &mut Context<Self>) {
        let bytes: Rc<[u8]> = format!("\x1b[?25l{text}").into_bytes().into();
        if self.replay.as_ref() != Some(&bytes) {
            self.replay = Some(bytes);
            self.redraw_replay(cx);
        }
    }

    fn redraw_replay(&mut self, cx: &mut Context<Self>) {
        if let Some(bytes) = self.replay.clone() {
            self.reset(cx);
            self.output(&bytes, cx);
        }
    }

    pub(crate) fn reset(&mut self, cx: &mut Context<Self>) {
        self.model = new_grid(self.size, self.events.clone());
        self.parser = Processor::new();
        self.sync = None;
        self.mouse.clear_hover();
        self.sync_hover(cx);
        self.mouse = MouseState::default();
        self.composition.clear();
        self.set_title(String::new(), cx);
        self.output_changed(cx);
    }

    fn output_changed(&mut self, cx: &mut Context<Self>) {
        let events = self.events.0.take();
        let mut title = None;
        for event in events {
            match event {
                Event::PtyWrite(text) => (self.callbacks.input)(text.into_bytes()),
                Event::Title(text) => title = Some(text),
                Event::ResetTitle => title = Some(String::new()),
                Event::ColorRequest(index, format) => {
                    let color = self.palette.rgb(index, self.model.colors());
                    (self.callbacks.input)(format(color).into_bytes());
                }
                Event::TextAreaSizeRequest(format) => {
                    let metrics = self.metrics.as_ref();
                    let window_size = WindowSize {
                        num_lines: self.size.rows,
                        num_cols: self.size.cols,
                        cell_width: metrics.map_or(8, |m| f32::from(m.cell.width).round() as u16),
                        cell_height: metrics
                            .map_or(17, |m| f32::from(m.cell.height).round() as u16),
                    };
                    (self.callbacks.input)(format(window_size).into_bytes());
                }
                _ => {}
            }
        }
        if let Some(title) = title {
            self.set_title(title, cx);
        }
        self.refresh_hover(cx);
        if self.model.selection.is_none() {
            self.report_selection(None, cx);
        }
        self.generation = self.generation.wrapping_add(1);
        self.restart_blink(cx);
        cx.notify();
        self.notify_caret(cx);
    }

    fn cursor_blinks(&self) -> bool {
        blinks(self.focused, self.model.cursor_style())
    }

    /// Shows the caret now and keeps one timer running while it should blink.
    fn restart_blink(&mut self, cx: &mut Context<Self>) {
        self.blink.restart(Instant::now());
        if self.blink_task.is_some() || !self.cursor_blinks() {
            return;
        }
        self.blink_task = Some(cx.spawn(async move |terminal, cx| {
            loop {
                let Ok(wait) = terminal.read_with(cx, |terminal, _| {
                    terminal.blink.until_change(Instant::now())
                }) else {
                    return;
                };
                cx.background_executor().timer(wait).await;
                let more = terminal.update(cx, |terminal, cx| {
                    let more = terminal.cursor_blinks();
                    if more {
                        terminal.notify_caret(cx);
                    } else if let Some(task) = terminal.blink_task.take() {
                        task.detach();
                    }
                    more
                });
                if !more.unwrap_or(false) {
                    return;
                }
            }
        }));
    }

    /// The overlay showing the caret, to place beside the (cached) grid.
    pub(crate) fn caret(&self) -> Entity<Caret> {
        self.caret.clone()
    }

    fn notify_caret(&self, cx: &mut Context<Self>) {
        self.caret.update(cx, |_, cx| cx.notify());
    }

    /// Whether the caret is in its drawn phase; an unfocused shell keeps its outline.
    fn caret_shown(&self) -> bool {
        !self.cursor_blinks() || self.blink.visible(Instant::now())
    }

    /// Tells the UI a selection ended (for its Copy / Reply bubble) or went away.
    fn report_selection(&mut self, end: Option<SelectionEnd>, cx: &mut Context<Self>) {
        if self.mouse.selection_end == end {
            return;
        }
        self.mouse.selection_end = end;
        let callbacks = self.callbacks.clone();
        cx.defer(move |cx| (callbacks.selection)(end, cx));
    }

    /// Pastes the clipboard as typed text, bracketed when the program asked for it.
    pub(crate) fn paste_clipboard(&mut self, cx: &mut Context<Self>) {
        if let Some(text) = cx.read_from_clipboard().and_then(|item| item.text()) {
            self.send_text(keys::paste(&text, *self.model.mode()), cx);
        }
    }

    /// The bubble's Copy (to the clipboard) or Reply (a `> ` quote pasted at the prompt).
    pub(crate) fn act_on_selection(&mut self, reply: bool, cx: &mut Context<Self>) {
        let Some(text) = self.model.selection_to_string().filter(|t| !t.is_empty()) else {
            return;
        };
        let mode = *self.model.mode();
        // without bracketed paste every newline runs a line, and `> text` truncates a file in a shell
        if reply && mode.contains(TermMode::BRACKETED_PASTE) {
            self.send_text(keys::paste(&quote_reply(&text), mode), cx);
        } else {
            cx.write_to_clipboard(ClipboardItem::new_string(text));
        }
        self.model.selection = None;
        self.report_selection(None, cx);
        cx.notify();
    }

    fn set_title(&mut self, title: String, cx: &mut Context<Self>) {
        if self.title != title {
            self.title.clone_from(&title);
            let callbacks = self.callbacks.clone();
            cx.defer(move |cx| (callbacks.title)(title, cx));
        }
    }

    fn set_size(&mut self, size: GridSize, cx: &mut Context<Self>) {
        if self.size != size || !self.sized {
            if crate::perf::enabled() {
                crate::perf::mark(format_args!(
                    "term_resize cols={} rows={}",
                    size.cols, size.rows
                ));
            }
            self.sized = true;
            self.size = size;
            reflow::resize(&mut self.model, size);
            self.mouse.clear_hover();
            (self.callbacks.resize)(size.cols, size.rows);
            // the text is ours: wrapped again at the new width
            self.redraw_replay(cx);
        }
    }

    fn set_focused(&mut self, focused: bool, cx: &mut Context<Self>) {
        if self.focused != focused {
            self.focused = focused;
            // Repaint the cached grid to register or drop its text input handler.
            cx.notify();
            self.restart_blink(cx);
            self.notify_caret(cx);
            if !focused {
                self.composition.clear();
            }
            if self.model.mode().contains(TermMode::FOCUS_IN_OUT) {
                (self.callbacks.input)(if focused { b"\x1b[I" } else { b"\x1b[O" }.to_vec());
            }
        }
    }

    pub(crate) fn key_down(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.focus.is_focused(window) {
            return false;
        }
        let key = &event.keystroke;
        let name = key.key.as_str();
        let modifiers = key.modifiers;
        let clipboard = if cfg!(target_os = "macos") {
            modifiers.platform
        } else {
            modifiers.control && modifiers.shift
        };
        if clipboard && !modifiers.alt {
            match name {
                "c" | "C" => {
                    if let Some(text) = self.model.selection_to_string() {
                        cx.write_to_clipboard(ClipboardItem::new_string(text));
                    }
                    return true;
                }
                "v" | "V" => {
                    self.paste_clipboard(cx);
                    return true;
                }
                _ => {}
            }
        }
        if cfg!(not(target_os = "macos"))
            && modifiers.shift
            && !modifiers.alt
            && !modifiers.control
            && !self.model.mode().contains(TermMode::ALT_SCREEN)
        {
            let scroll = match name {
                "pageup" => Some(Scroll::PageUp),
                "pagedown" => Some(Scroll::PageDown),
                "home" => Some(Scroll::Top),
                "end" => Some(Scroll::Bottom),
                _ => None,
            };
            if let Some(scroll) = scroll {
                self.model.scroll_display(scroll);
                self.mouse.clear_hover();
                self.sync_hover(cx);
                cx.notify();
                return true;
            }
        }
        if let Some(bindings) = &self.bindings {
            let bound = keys::custom(bindings, key).map(<[u8]>::to_vec);
            // Ctrl+Enter's built-in "send now" is a default binding: removing it types a plain Enter.
            let enter = matches!(name, "enter" | "return")
                && modifiers.control
                && !modifiers.shift
                && !modifiers.alt;
            if let Some(bytes) = bound.or_else(|| enter.then(|| vec![b'\r'])) {
                self.send_text(bytes, cx);
                return true;
            }
        }
        if let Some(bytes) = keys::encode(key, *self.model.mode()) {
            self.send_text(bytes, cx);
            true
        } else {
            false
        }
    }

    /// Files dropped from the file manager: their quoted paths, pasted at the prompt.
    pub(crate) fn drop_paths(
        &mut self,
        paths: &[std::path::PathBuf],
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let words: Vec<_> = paths
            .iter()
            .map(|path| keys::shell_word(&path.to_string_lossy()))
            .collect();
        if words.is_empty() {
            return;
        }
        let text = format!("{} ", words.join(" "));
        self.send_text(keys::paste(&text, *self.model.mode()), cx);
        window.focus(&self.focus, cx);
    }

    fn send_text(&mut self, bytes: Vec<u8>, cx: &mut Context<Self>) {
        if bytes.is_empty() {
            return;
        }
        let selection = self.model.selection.take().is_some();
        if selection {
            self.report_selection(None, cx);
        }
        let scrolled = self.model.grid().display_offset() != 0;
        if scrolled {
            self.model.scroll_display(Scroll::Bottom);
            self.mouse.clear_hover();
            self.sync_hover(cx);
        }
        self.restart_blink(cx);
        if selection || scrolled {
            cx.notify();
        }
        (self.callbacks.input)(bytes);
    }
}

/// The selection as a quote to answer under, like a chat's Reply: `> ` lines, terminal padding trimmed.
fn quote_reply(text: &str) -> String {
    let lines: Vec<&str> = text
        .split('\n')
        .map(|l| l.trim_end_matches([' ', '\t']))
        .collect();
    let body = lines.join("\n");
    let quoted: Vec<String> = body
        .trim_matches('\n')
        .split('\n')
        .map(|l| format!("> {l}"))
        .collect();
    format!("{}\n\n", quoted.join("\n"))
}

fn new_grid(size: GridSize, events: Events) -> Term<Events> {
    Term::new(
        Config {
            osc52: Osc52::Disabled,
            // xterm.js `cursorBlink: true`: blink until the program asks for a steady style
            default_cursor_style: CursorStyle {
                shape: CursorShape::Block,
                blinking: true,
            },
            ..Config::default()
        },
        &size,
        events,
    )
}

/// The terminal's caret, drawn over its grid in a view of its own.
pub(crate) struct Caret(WeakEntity<Terminal>);

impl Render for Caret {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl gpui::IntoElement {
        CaretElement(self.0.clone())
    }
}

impl Render for Terminal {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl gpui::IntoElement {
        if self.blur.is_none() {
            self.blur = Some(cx.on_blur(&self.focus, window, |terminal, _, cx| {
                terminal.set_focused(false, cx);
            }));
            self.focus_in = Some(cx.on_focus(&self.focus, window, |terminal, window, cx| {
                terminal.set_focused(window.is_window_active(), cx);
            }));
        }
        GridElement(cx.entity())
    }
}

impl EntityInputHandler for Terminal {
    fn text_for_range(
        &mut self,
        range: Range<usize>,
        _: &mut Option<Range<usize>>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<String> {
        let encoded: Vec<_> = self.composition.encode_utf16().collect();
        Some(String::from_utf16_lossy(encoded.get(range)?))
    }

    fn selected_text_range(
        &mut self,
        _: bool,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<UTF16Selection> {
        let end = self.composition.encode_utf16().count();
        Some(UTF16Selection {
            range: end..end,
            reversed: false,
        })
    }

    fn marked_text_range(&self, _: &mut Window, _: &mut Context<Self>) -> Option<Range<usize>> {
        (!self.composition.is_empty()).then(|| 0..self.composition.encode_utf16().count())
    }

    fn unmark_text(&mut self, _: &mut Window, cx: &mut Context<Self>) {
        if !self.composition.is_empty() {
            self.composition.clear();
            cx.notify();
        }
    }

    fn replace_text_in_range(
        &mut self,
        _: Option<Range<usize>>,
        text: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.focus.is_focused(window) {
            self.unmark_text(window, cx);
            self.send_text(text.as_bytes().to_vec(), cx);
        }
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        _: Option<Range<usize>>,
        text: &str,
        _: Option<Range<usize>>,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.composition = text.replace(['\r', '\n'], "");
        cx.notify();
    }

    fn bounds_for_range(
        &mut self,
        _: Range<usize>,
        bounds: Bounds<Pixels>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        let metrics = self.metrics.as_ref()?;
        let cursor = self.model.renderable_content().cursor.point;
        metrics.screen_cell(bounds, cursor, self.model.grid().display_offset())
    }

    fn character_index_for_point(
        &mut self,
        _: Point<Pixels>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<usize> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alacritty_terminal::index::{Column, Line};

    #[test]
    fn codex_mode_query_replies_before_the_next_output() {
        let events = Events::default();
        let mut model = new_grid(GridSize { cols: 16, rows: 3 }, events.clone());
        let mut parser: Processor = Processor::new();
        parser.advance(&mut model, b"\x1b[?10");
        parser.advance(&mut model, b"07$pReady");
        assert!(
            matches!(&events.0.borrow()[..], [Event::PtyWrite(reply)] if reply == "\x1b[?1007;1$y")
        );
        assert_eq!(model.grid()[Line(0)][Column(0)].c, 'R');
    }

    #[test]
    fn alternate_screen_restores_primary_content() {
        let mut model = new_grid(GridSize { cols: 16, rows: 3 }, Events::default());
        let mut parser: Processor = Processor::new();
        parser.advance(&mut model, b"primary\x1b[?1049h");
        assert!(model.mode().contains(TermMode::ALT_SCREEN));
        assert_eq!(model.grid()[Line(0)][Column(0)].c, ' ');
        parser.advance(&mut model, b"alternate\x1b[?1049l");
        assert!(!model.mode().contains(TermMode::ALT_SCREEN));
        assert_eq!(model.grid()[Line(0)][Column(0)].c, 'p');
    }

    #[test]
    fn reply_quotes_each_line_without_terminal_padding() {
        for (selection, quoted) in [
            ("one line   ", "> one line\n\n"),
            ("\nfirst  \n\tsecond\t\n\n", "> first\n> \tsecond\n\n"),
            ("a\n\nb", "> a\n> \n> b\n\n"),
        ] {
            assert_eq!(quote_reply(selection), quoted, "{selection:?}");
        }
    }
}
