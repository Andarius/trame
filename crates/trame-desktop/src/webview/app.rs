// Input for app pages: the keyboard, pointer, wheel, IME and focus an iframe would get.
use super::keys;
use gpui::{
    App, Bounds, CursorStyle, DispatchPhase, FocusHandle, Hitbox, InputHandler, Modifiers,
    MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, Pixels, Point, ScrollDelta,
    ScrollEvent, UTF16Selection, Window, px, size,
};
use std::{
    cell::{Cell, RefCell},
    collections::VecDeque,
    ops::Range,
    rc::Rc,
    time::Instant,
};

// WebKit scrolls about this many pixels per GDK smooth-scroll unit, like a wheel notch.
const PIXELS_PER_STEP: f32 = 54.;

/// The plugin prefix an app URL may navigate under: Trame's own backend, `/api/plugins/<id>/`.
pub(super) fn scope(url: &str, base: Option<&str>) -> Option<String> {
    let url = url::Url::parse(url).ok()?;
    let base = url::Url::parse(base?).ok()?;
    if url.origin() != base.origin()
        || url.scheme() != "http"
        || url.host_str() != Some("127.0.0.1")
        || !url.username().is_empty()
    {
        return None;
    }
    let mut segments = url.path_segments()?;
    let (api, plugins, plugin) = (segments.next()?, segments.next()?, segments.next()?);
    let valid = api == "api"
        && plugins == "plugins"
        && !plugin.is_empty()
        && plugin
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    valid.then(|| {
        format!(
            "{}/api/plugins/{plugin}/",
            base.origin().ascii_serialization()
        )
    })
}

#[derive(Clone)]
pub(crate) struct AppInput(Rc<State>);

/// When an input was sent, its answering frame read from the helper and handed to the window.
#[derive(Clone, Copy)]
struct Answer {
    sent: Instant,
    read: Instant,
    received: Instant,
    helper_ms: f64,
}

struct State {
    #[cfg(all(target_os = "linux", feature = "webview"))]
    tx: Option<std::sync::mpsc::Sender<super::Command>>,
    #[cfg_attr(not(all(target_os = "linux", feature = "webview")), allow(dead_code))]
    token: u64,
    focused: Cell<bool>,
    hovered: Cell<bool>,
    buttons: Cell<u8>,
    cursor: Cell<CursorStyle>,
    seq: Cell<u64>,
    sent: RefCell<VecDeque<(u64, Instant)>>,
    answered: Cell<Option<Answer>>,
    trace: bool,
}

fn button_number(button: MouseButton) -> Option<u8> {
    match button {
        MouseButton::Left => Some(1),
        MouseButton::Middle => Some(2),
        MouseButton::Right => Some(3),
        MouseButton::Navigate(_) => None,
    }
}

fn mask(button: u8) -> u8 {
    1 << (button - 1)
}

impl AppInput {
    #[cfg(all(target_os = "linux", feature = "webview"))]
    pub(super) fn new(
        tx: std::sync::mpsc::Sender<super::Command>,
        token: u64,
        trace: bool,
    ) -> Self {
        Self::with(Some(tx), token, trace)
    }

    /// A page without a helper: input goes nowhere.
    pub(super) fn detached() -> Self {
        #[cfg(all(target_os = "linux", feature = "webview"))]
        return Self::with(None, 0, false);
        #[cfg(not(all(target_os = "linux", feature = "webview")))]
        Self(Rc::new(State::new(0, false)))
    }

    #[cfg(all(target_os = "linux", feature = "webview"))]
    fn with(tx: Option<std::sync::mpsc::Sender<super::Command>>, token: u64, trace: bool) -> Self {
        let mut state = State::new(token, trace);
        state.tx = tx;
        Self(Rc::new(state))
    }

    #[cfg(all(target_os = "linux", feature = "webview"))]
    fn send(&self, command: super::Command) {
        if let Some(tx) = &self.0.tx {
            let _ = tx.send(command);
        }
    }

    /// The next input sequence number; the helper echoes it with the frame that answers it.
    fn next_seq(&self) -> u64 {
        let seq = self.0.seq.get() + 1;
        self.0.seq.set(seq);
        let mut sent = self.0.sent.borrow_mut();
        if sent.len() == 64 {
            sent.pop_front();
        }
        sent.push_back((seq, Instant::now()));
        seq
    }

    pub(crate) fn keystroke(&self, keystroke: &gpui::Keystroke, paste: Option<String>) {
        let Some(key) = keys::key(keystroke) else {
            return;
        };
        #[cfg(all(target_os = "linux", feature = "webview"))]
        self.send(super::Command::Keystroke {
            id: self.0.token,
            key,
            paste,
            seq: self.next_seq(),
        });
        #[cfg(not(all(target_os = "linux", feature = "webview")))]
        let _ = (key, paste, self.next_seq());
    }

    fn text(&self, text: &str) {
        #[cfg(all(target_os = "linux", feature = "webview"))]
        self.send(super::Command::Text {
            id: self.0.token,
            text: text.into(),
            seq: self.next_seq(),
        });
        #[cfg(not(all(target_os = "linux", feature = "webview")))]
        let _ = (self, text);
    }

    fn button(&self, press: bool, button: u8, at: Point<Pixels>, modifiers: Modifiers) {
        let buttons = self.0.buttons.get();
        self.0.buttons.set(if press {
            buttons | mask(button)
        } else {
            buttons & !mask(button)
        });
        #[cfg(all(target_os = "linux", feature = "webview"))]
        self.send(super::Command::Button {
            id: self.0.token,
            press,
            button,
            x: at.x.into(),
            y: at.y.into(),
            mods: keys::modifiers(modifiers),
            seq: self.next_seq(),
        });
        #[cfg(not(all(target_os = "linux", feature = "webview")))]
        let _ = (at, modifiers);
    }

    fn motion(&self, at: Point<Pixels>, modifiers: Modifiers) {
        #[cfg(all(target_os = "linux", feature = "webview"))]
        self.send(super::Command::Motion {
            id: self.0.token,
            x: at.x.into(),
            y: at.y.into(),
            mods: keys::modifiers(modifiers),
        });
        #[cfg(not(all(target_os = "linux", feature = "webview")))]
        let _ = (self, at, modifiers);
    }

    fn leave(&self, at: Point<Pixels>) {
        #[cfg(all(target_os = "linux", feature = "webview"))]
        self.send(super::Command::Leave {
            id: self.0.token,
            x: at.x.into(),
            y: at.y.into(),
        });
        #[cfg(not(all(target_os = "linux", feature = "webview")))]
        let _ = (self, at);
    }

    fn scroll(&self, at: Point<Pixels>, delta: ScrollDelta, modifiers: Modifiers) {
        // GPUI's lines are a third of a wheel notch; WebKit's smooth units are whole notches
        let (dx, dy) = match delta {
            ScrollDelta::Lines(p) => (-p.x / 3., -p.y / 3.),
            ScrollDelta::Pixels(p) => (
                -f32::from(p.x) / PIXELS_PER_STEP,
                -f32::from(p.y) / PIXELS_PER_STEP,
            ),
        };
        #[cfg(all(target_os = "linux", feature = "webview"))]
        self.send(super::Command::Scroll {
            id: self.0.token,
            x: at.x.into(),
            y: at.y.into(),
            dx,
            dy,
            mods: keys::modifiers(modifiers),
            seq: self.next_seq(),
        });
        #[cfg(not(all(target_os = "linux", feature = "webview")))]
        let _ = (self, at, dx, dy, modifiers);
    }

    fn set_focused(&self, focused: bool) {
        if self.0.focused.replace(focused) != focused {
            #[cfg(all(target_os = "linux", feature = "webview"))]
            self.send(super::Command::Focus {
                id: self.0.token,
                focused,
            });
        }
    }

    /// Maps the CSS cursor the page reports.
    #[cfg_attr(not(all(target_os = "linux", feature = "webview")), allow(dead_code))]
    pub(super) fn set_cursor(&self, css: &str) {
        let keyword = css.rsplit(',').next().unwrap_or(css).trim();
        self.0.cursor.set(match keyword {
            "text" => CursorStyle::IBeam,
            "vertical-text" => CursorStyle::IBeamCursorForVerticalLayout,
            "pointer" => CursorStyle::PointingHand,
            "crosshair" => CursorStyle::Crosshair,
            "grab" => CursorStyle::OpenHand,
            "grabbing" | "move" => CursorStyle::ClosedHand,
            "col-resize" => CursorStyle::ResizeColumn,
            "row-resize" => CursorStyle::ResizeRow,
            "ew-resize" | "e-resize" | "w-resize" => CursorStyle::ResizeLeftRight,
            "ns-resize" | "n-resize" | "s-resize" => CursorStyle::ResizeUpDown,
            "nwse-resize" => CursorStyle::ResizeUpLeftDownRight,
            "nesw-resize" => CursorStyle::ResizeUpRightDownLeft,
            "not-allowed" | "no-drop" => CursorStyle::OperationNotAllowed,
            _ => CursorStyle::Arrow,
        });
    }

    /// The helper's frame for input `seq` arrived; traced when it is painted.
    #[cfg_attr(not(all(target_os = "linux", feature = "webview")), allow(dead_code))]
    pub(super) fn answered(&self, seq: u64, helper_ms: f64, read: Instant) {
        let sent = self.0.sent.borrow();
        if let Some(&(_, sent)) = sent.iter().find(|(s, _)| *s == seq) {
            self.0.answered.set(Some(Answer {
                sent,
                read,
                received: Instant::now(),
                helper_ms,
            }));
        }
    }

    /// Registers this page's pointer, wheel, IME, focus and cursor handling for the frame.
    pub(crate) fn paint(
        &self,
        bounds: Bounds<Pixels>,
        hitbox: &Hitbox,
        focus: Option<&FocusHandle>,
        window: &mut Window,
        cx: &mut App,
    ) {
        if let Some(a) = self.0.answered.take()
            && self.0.trace
        {
            let ms = |from: Instant, to: Instant| (to - from).as_secs_f64() * 1000.;
            let now = Instant::now();
            // helper: its dispatch to capture; pipe: both transfers; queue: to the main thread; paint: to this paint
            eprintln!(
                "webview_input_latency_ms={:.1} helper_ms={:.1} pipe_ms={:.1} queue_ms={:.1} paint_ms={:.1}",
                ms(a.sent, now),
                a.helper_ms,
                ms(a.sent, a.read) - a.helper_ms,
                ms(a.read, a.received),
                ms(a.received, now),
            );
        }
        let focused = focus.is_some_and(|f| f.is_focused(window));
        self.set_focused(focused);
        window.set_cursor_style(self.0.cursor.get(), hitbox);
        if let (true, Some(focus)) = (focused, focus) {
            window.handle_input(
                focus,
                Ime {
                    input: self.clone(),
                    bounds,
                },
                cx,
            );
        }
        let origin = bounds.origin;
        let (input, area, focus) = (self.clone(), hitbox.clone(), focus.cloned());
        window.on_mouse_event(move |e: &MouseDownEvent, phase, window, cx| {
            let inside = area.is_hovered(window);
            if phase == DispatchPhase::Capture {
                // a press elsewhere takes the keyboard back, as when leaving an iframe
                if !inside && focus.as_ref().is_some_and(|f| f.is_focused(window)) {
                    window.blur(cx);
                }
                return;
            }
            let Some(button) = button_number(e.button).filter(|_| inside) else {
                return;
            };
            if let Some(focus) = &focus {
                window.focus(focus, cx);
            }
            input.button(true, button, e.position - origin, e.modifiers);
            cx.stop_propagation();
        });
        let input = self.clone();
        window.on_mouse_event(move |e: &MouseUpEvent, phase, _, cx| {
            if let (DispatchPhase::Bubble, Some(button)) = (phase, button_number(e.button))
                && input.0.buttons.get() & mask(button) != 0
            {
                input.button(false, button, e.position - origin, e.modifiers);
                cx.stop_propagation();
            }
        });
        let (input, area) = (self.clone(), hitbox.clone());
        window.on_mouse_event(move |e: &MouseMoveEvent, phase, window, _| {
            if phase != DispatchPhase::Bubble {
                return;
            }
            // a release outside the window never arrived
            if e.pressed_button.is_none() && input.0.buttons.get() != 0 {
                for button in 1..=3 {
                    if input.0.buttons.get() & mask(button) != 0 {
                        input.button(false, button, e.position - origin, e.modifiers);
                    }
                }
            }
            let inside = area.is_hovered(window) || input.0.buttons.get() != 0;
            if inside {
                input.motion(e.position - origin, e.modifiers);
            } else if input.0.hovered.get() {
                input.leave(e.position - origin);
            }
            input.0.hovered.set(inside);
        });
        let (input, area) = (self.clone(), hitbox.clone());
        window.on_mouse_event(move |e: &ScrollEvent, phase, window, cx| {
            if phase == DispatchPhase::Bubble && area.is_hovered(window) {
                input.scroll(e.position - origin, e.delta, e.modifiers);
                cx.stop_propagation();
            }
        });
    }
}

impl State {
    fn new(token: u64, trace: bool) -> Self {
        Self {
            #[cfg(all(target_os = "linux", feature = "webview"))]
            tx: None,
            token,
            focused: Cell::new(false),
            hovered: Cell::new(false),
            buttons: Cell::new(0),
            cursor: Cell::new(CursorStyle::Arrow),
            seq: Cell::new(0),
            sent: RefCell::default(),
            answered: Cell::new(None),
            trace,
        }
    }
}

/// IME commits reach the page as inserted text; preedit stays in the input method's window.
struct Ime {
    input: AppInput,
    bounds: Bounds<Pixels>,
}

impl InputHandler for Ime {
    fn selected_text_range(
        &mut self,
        _: bool,
        _: &mut Window,
        _: &mut App,
    ) -> Option<UTF16Selection> {
        Some(UTF16Selection {
            range: 0..0,
            reversed: false,
        })
    }

    fn marked_text_range(&mut self, _: &mut Window, _: &mut App) -> Option<Range<usize>> {
        None
    }

    fn text_for_range(
        &mut self,
        _: Range<usize>,
        _: &mut Option<Range<usize>>,
        _: &mut Window,
        _: &mut App,
    ) -> Option<String> {
        None
    }

    fn replace_text_in_range(
        &mut self,
        _: Option<Range<usize>>,
        text: &str,
        _: &mut Window,
        _: &mut App,
    ) {
        if !text.is_empty() {
            self.input.text(text);
        }
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        _: Option<Range<usize>>,
        _: &str,
        _: Option<Range<usize>>,
        _: &mut Window,
        _: &mut App,
    ) {
    }

    fn unmark_text(&mut self, _: &mut Window, _: &mut App) {}

    fn bounds_for_range(
        &mut self,
        _: Range<usize>,
        _: &mut Window,
        _: &mut App,
    ) -> Option<Bounds<Pixels>> {
        Some(Bounds::new(self.bounds.origin, size(px(1.), px(18.))))
    }

    fn character_index_for_point(
        &mut self,
        _: Point<Pixels>,
        _: &mut Window,
        _: &mut App,
    ) -> Option<usize> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn app_pages_stay_under_their_plugin_on_the_bound_backend() {
        let base = Some("http://127.0.0.1:4100");
        let cases = [
            (
                "http://127.0.0.1:4100/api/plugins/notebook/j/lab/workspaces/trame/tree/a.ipynb",
                Some("http://127.0.0.1:4100/api/plugins/notebook/"),
            ),
            ("http://127.0.0.1:4101/api/plugins/notebook/j/lab", None),
            ("http://localhost:4100/api/plugins/notebook/j/lab", None),
            ("http://127.0.0.1:4100/api/board", None),
            ("http://127.0.0.1:4100/api/plugins/../board", None),
            ("http://user@127.0.0.1:4100/api/plugins/notebook/j", None),
            ("https://example.com/api/plugins/notebook/j", None),
        ];
        for (url, expected) in cases {
            assert_eq!(scope(url, base).as_deref(), expected, "{url}");
        }
        assert_eq!(
            scope("http://127.0.0.1:4100/api/plugins/notebook/j", None),
            None
        );
    }
}
