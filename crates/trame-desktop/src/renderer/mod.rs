#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "pixel, cell and index values are small and in range"
)]
pub(crate) mod canvas;
mod clipboard;
mod drag;
mod files;
mod find;
mod focus;
mod input;
mod io_turn;
mod layers;
pub(crate) mod media;
mod range;
mod regions;
mod scroll;
mod style;
mod terminals;
mod tick;
pub(crate) mod window_icon;
mod windows;

use crate::{
    bridge::{Id, Kind, ROOT, Tree},
    engine::{Engine, Turn},
    fonts,
};
use focus::Focus;
use gpui::{
    AnyElement, Context, Modifiers, MouseButton, NavigationDirection, Pixels, Point, Size, Task,
    Window, div, prelude::*, px, rgb,
};
pub(crate) use io_turn::listen_for_links;
use serde_json::json;
use std::{
    collections::{HashMap, HashSet},
    ffi::CStr,
};
pub(crate) use style::ink_and_block;
use style::{StyleResolver, Tracking};
use windows::Surface;

pub(crate) struct Host {
    engine: Engine,
    styles: StyleResolver,
    webviews: crate::webview::Views,
    hovered: HashSet<Id>,
    active: HashSet<Id>,
    click_claimed: bool,
    surfaces: HashMap<Id, Surface>,
    started: std::time::Instant,
    trace_xtest: bool,
    last_snapshot: Option<(u64, String)>,
    last_dark: Option<bool>,
    // the window last said to be active (`Some(None)`: none of the app's); None: not said yet
    #[allow(
        clippy::option_option,
        reason = "`Some(None)` is none of the app's windows"
    )]
    active_window: Option<Option<Id>>,
    focus: Focus,
    terminals: terminals::Mounted,
    scroll: scroll::ScrollState,
    regions: regions::Regions,
    find: find::Find,
    // elements the regions built since the last frame mark, for `TRAME_DESKTOP_TRACE_PERF`
    region_built: std::rc::Rc<std::cell::Cell<(usize, usize)>>,
    drag: drag::DragState,
    range: range::RangeState,
    timer: Option<Task<()>>,
    io: Task<()>,
    reload: bool,
    error: Option<String>,
}

impl Host {
    pub(crate) fn new(
        engine: Engine,
        io: async_channel::Receiver<String>,
        cx: &mut Context<Self>,
    ) -> Self {
        let (webviews, events) = crate::webview::Views::new();
        cx.spawn(async move |host, app| {
            while let Ok(event) = events.recv().await {
                if host
                    .update(app, |host: &mut Self, cx| {
                        // a new frame or height repaints the webviews' regions
                        for id in host.webviews.ids() {
                            host.regions.mark(host.engine.tree(), id);
                        }
                        for (id, name, payload) in host.webviews.update(event, cx) {
                            if host.engine.tree().nodes.contains_key(&id) {
                                host.turn(Turn::Event(id, name, &payload.to_string()), cx);
                            }
                        }
                        cx.notify();
                    })
                    .is_err()
                {
                    break;
                }
            }
        })
        .detach();
        let mut host = Self {
            webviews,
            engine,
            styles: StyleResolver::default(),
            hovered: HashSet::new(),
            active: HashSet::default(),
            click_claimed: false,
            surfaces: HashMap::from([(ROOT, Surface::new(cx))]),
            started: std::time::Instant::now(),
            last_snapshot: None,
            last_dark: None,
            active_window: None,
            trace_xtest: std::env::var_os("TRAME_DESKTOP_TRACE_XTEST").is_some(),
            terminals: HashMap::default(),
            focus: Focus::default(),
            scroll: scroll::ScrollState::default(),
            regions: regions::Regions::default(),
            find: find::Find::default(),
            region_built: std::rc::Rc::default(),
            drag: drag::DragState::default(),
            range: range::RangeState::default(),
            timer: None,
            io: io_turn::listen_for_io(io, cx),
            reload: false,
            error: None,
        };
        host.turn(Turn::Checkpoint, cx);
        host
    }

    /// A fresh engine renders the UI again; the backend and its shells live on, and terminals reattach.
    fn reload(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let io = match crate::data_host::reconnect() {
            Ok(io) => io,
            Err(error) => return eprintln!("Reload: {error}"),
        };
        // stop the old engine's replies before the new one sends its first request
        self.io = io_turn::listen_for_io(io, cx);
        let engine = match Engine::open(false) {
            Ok(engine) => engine,
            Err(error) => {
                eprintln!("Reload: {error}");
                self.error = Some(error);
                return cx.notify();
            }
        };
        self.close_windows(cx);
        self.surfaces.retain(|id, _| *id == ROOT);
        if let Some(surface) = self.surfaces.get_mut(&ROOT) {
            surface.bounds.borrow_mut().clear();
            surface.current = None;
            surface.order.clear();
            surface.autofocus = None;
            window.focus(&surface.focus_root, cx);
        }
        self.webviews.retain(&Tree::default());
        self.terminals.clear();
        self.hovered.clear();
        self.active.clear();
        self.focus = Focus::default();
        self.scroll = scroll::ScrollState::default();
        self.regions.clear();
        self.drag = drag::DragState::default();
        self.range = range::RangeState::default();
        self.timer = None;
        self.error = None;
        self.last_snapshot = None;
        self.last_dark = None;
        self.active_window = None;
        self.engine = engine;
        self.turn(Turn::Checkpoint, cx);
        cx.notify();
    }

    fn turn(&mut self, turn: Turn<'_>, cx: &mut Context<Self>) {
        if self.error.is_some() {
            return;
        }
        if self.trace_xtest
            && let Turn::Event(id, name, payload) = &turn
            && name.to_bytes() != b"hostLayout"
            && !(name.to_bytes() == b"__trameIoEvent" && payload.contains("/api/term/token"))
        {
            eprintln!("trame_event={} {} {payload}", id, name.to_string_lossy());
        }
        self.timer.take();
        let revision = self.engine.tree().revision;
        let checkpoint = matches!(turn, Turn::Checkpoint);
        let perf = crate::perf::enabled().then(|| {
            let (name, size) = match &turn {
                Turn::Event(id, name, payload) => {
                    (name.to_str().unwrap_or("?"), (*id, payload.len()))
                }
                Turn::Timer => ("timer", (0, 0)),
                Turn::Checkpoint => ("checkpoint", (0, 0)),
            };
            (std::time::Instant::now(), name, size)
        });
        let result = self.engine.turn(turn);
        if let Some((started, name, (node, input))) = perf {
            let total = started.elapsed();
            let commits = self.engine.take_commits();
            let (heap, live) = self.engine.heap().unwrap_or_default();
            crate::perf::mark(format_args!(
                "turn ev={name} node={node} in={input} ms={:.2} commit_ms={:.2} commits={} ops={} out={} js_heap_mb={:.1} js_live_mb={:.1}",
                total.as_secs_f64() * 1000.,
                commits.apply.as_secs_f64() * 1000.,
                commits.count,
                commits.ops,
                commits.bytes,
                heap / 1_048_576.,
                live / 1_048_576.,
            ));
        }
        match result {
            Ok(delay) => {
                if revision != self.engine.tree().revision {
                    let touched = self.engine.tree().touched.take();
                    self.regions.committed(self.engine.tree(), &touched, cx);
                    self.find_committed(cx);
                    self.hovered
                        .retain(|id| self.engine.tree().nodes.contains_key(id));
                    self.active
                        .retain(|id| self.engine.tree().nodes.contains_key(id));
                    self.scroll.retain(self.engine.tree());
                    self.webviews.retain(self.engine.tree());
                    self.sync_windows(cx);
                    cx.notify();
                }
                if !self.engine.tree().commands.borrow().is_empty() {
                    cx.notify();
                }
                if let Some(delay) = delay {
                    let timer = cx.background_executor().timer(delay);
                    self.timer = Some(cx.spawn(async move |host, app| {
                        timer.await;
                        let _ = host.update(app, |host, cx| {
                            if let Some(task) = host.timer.take() {
                                task.detach();
                            }
                            host.turn(Turn::Timer, cx);
                        });
                    }));
                }
            }
            Err(error) => {
                eprintln!("Hermes: {error}");
                // as a browser logs a throwing handler and carries on; nothing rendered yet is fatal
                let rendered = self.engine.tree().nodes.len() > 1;
                if rendered && !checkpoint {
                    // the throw skipped the microtask drain and the timer reschedule
                    self.turn(Turn::Checkpoint, cx);
                } else {
                    self.error = Some(error);
                }
                cx.notify();
            }
        }
    }

    fn pointer(
        &mut self,
        id: Id,
        name: &'static CStr,
        position: Point<Pixels>,
        button: Option<MouseButton>,
        modifiers: Modifiers,
        cx: &mut Context<Self>,
    ) {
        if !self.engine.tree().nodes.contains_key(&id) {
            return;
        }
        let payload = pointer_payload(position, button, modifiers);
        self.turn(Turn::Event(id, name, &payload.to_string()), cx);
    }
}

fn has_ancestor_prop(
    tree: &Tree,
    mut id: Id,
    pred: impl Fn(&crate::bridge::Props) -> bool,
) -> bool {
    while let Some(node) = tree.nodes.get(&id) {
        if !node.props.disabled && pred(&node.props) {
            return true;
        }
        if matches!(node.kind, Kind::Portal | Kind::Window) {
            break;
        }
        let Some(parent) = node.parent else {
            break;
        };
        id = parent;
    }
    false
}

fn pointer_payload(
    position: Point<Pixels>,
    button: Option<MouseButton>,
    modifiers: Modifiers,
) -> serde_json::Value {
    let button = button.map(|b| match b {
        MouseButton::Left => 0,
        MouseButton::Middle => 1,
        MouseButton::Right => 2,
        MouseButton::Navigate(NavigationDirection::Back) => 3,
        MouseButton::Navigate(NavigationDirection::Forward) => 4,
    });
    json!({
        "clientX": f32::from(position.x), "clientY": f32::from(position.y), "button": button,
        "altKey": modifiers.alt, "shiftKey": modifiers.shift, "metaKey": modifiers.platform,
        "ctrlKey": modifiers.control,
    })
}

#[derive(Clone, Copy, Default, PartialEq)]
struct Inherited {
    tracking: Option<Tracking>,
    color: Option<gpui::Hsla>,
    whitespace: Option<style::Whitespace>,
    transform: Option<style::TextTransform>,
    groups: u64,
    dark: bool,
    ignore_pointer: bool,
    no_select: bool,
    scroller: Option<Id>,
    divider: Option<(Id, style::Divider)>,
    in_overlay: bool,
    grayscale: bool,
    overflow_wrap: style::Wrap,
    // under line-clamp: the renderer's own text draws the clamp's ellipsis
    clamped: bool,
    // the parent is a column that stretches its children (not inherited further)
    column_stretch: bool,
    // the computed font size, for `em` sizes below
    font_size: Option<Pixels>,
    // the find box this text is under
    find: Option<find::Key>,
}

struct Frame<'a> {
    tree: &'a Tree,
    webviews: &'a crate::webview::Views,
    webview_trace: bool,
    styles: &'a mut StyleResolver,
    hovered: &'a HashSet<Id>,
    viewport: Size<Pixels>,
    bounds: &'a layers::BoundsMap,
    focus: &'a Focus,
    current: Option<Id>,
    terminals: &'a terminals::Mounted,
    active: &'a HashSet<Id>,
    scroll: &'a mut scroll::ScrollState,
    built: usize,
    // elements built under a `display: none` box, and how many such boxes enclose the current one
    hidden: usize,
    hidden_depth: usize,
    regions: &'a mut regions::Regions,
    find: &'a find::Find,
    // the regions this frame emitted, and the window map a region frame falls back to
    emitted: Vec<Id>,
    outer: Option<layers::BoundsMap>,
}

impl Frame<'_> {
    fn render_children(
        &mut self,
        ids: &[Id],
        inherited: Inherited,
        cx: &Context<Host>,
    ) -> Vec<AnyElement> {
        let mut children = Vec::with_capacity(ids.len());
        let mut ids = ids.iter().copied().peekable();
        while let Some(id) = ids.next() {
            let node = &self.tree.nodes[&id];
            if node.kind == Kind::Text {
                let mut value = node.text.clone();
                while let Some(next) = ids.next_if(|id| self.tree.nodes[id].kind == Kind::Text) {
                    value.push_str(&self.tree.nodes[&next].text);
                }
                if let Some(space) = inherited.whitespace {
                    value = space.normalize(value);
                }
                if let Some(transform) = inherited.transform {
                    value = transform.apply(value);
                }
                let found = inherited
                    .find
                    .map(|key| self.find.highlights(key, id, &value))
                    .unwrap_or_default();
                let text = if found.is_empty()
                    || !style::plain_text(
                        inherited.tracking,
                        inherited.overflow_wrap,
                        inherited.clamped,
                    ) {
                    style::text(
                        value.into(),
                        inherited.tracking,
                        inherited.overflow_wrap,
                        inherited.clamped,
                    )
                } else {
                    find::text(value.into(), found)
                };
                children.push((0, text));
            } else if node.kind != Kind::Window {
                children.push(self.element(id, inherited, cx));
            }
        }
        layers::stack(children)
    }

    fn element(&mut self, id: Id, inherited: Inherited, cx: &Context<Host>) -> (i32, AnyElement) {
        self.built += 1;
        self.hidden += usize::from(self.hidden_depth > 0);
        let node = &self.tree.nodes[&id];
        let props = &node.props;
        let style = self.styles.resolve(
            props.class_name.as_deref(),
            props.style.as_ref(),
            style::StyleState {
                hovered: self.hovered.contains(&id),
                active: self.active.contains(&id),
                focused: self.current == Some(id),
                focus_visible: self.current == Some(id) && self.focus.keyboard,
                disabled: props.disabled,
                groups: inherited.groups,
                dark: inherited.dark
                    || props
                        .class_name
                        .as_deref()
                        .is_some_and(|s| s.split_whitespace().any(|c| c == "dark")),
            },
        );
        let mut el = div().id(("host", id));
        let editor = node.kind.is_input();
        let media = matches!(node.kind, Kind::Img | Kind::Svg);
        if editor {
            el = el.flex().flex_col();
        }
        if media {
            if let Some(width) = props
                .width
                .or_else(|| props.icon.as_ref().map(media::SvgIcon::size))
            {
                el = el.w(px(width));
            }
            if let Some(height) = props
                .height
                .or_else(|| props.icon.as_ref().map(media::SvgIcon::size))
            {
                el = el.h(px(height));
            }
        }
        if node.kind == Kind::Portal {
            el = el.absolute().inset_0().size_full();
        }
        let pointer =
            style.pointer_events().unwrap_or(!inherited.ignore_pointer) && !props.disabled;
        if pointer
            && (node
                .parent
                .is_some_and(|p| self.tree.nodes[&p].kind == Kind::Portal)
                || props.role.as_deref() == Some("dialog")
                || inherited.in_overlay && inherited.ignore_pointer)
        {
            el = el.occlude();
        }
        if pointer && let Some(handle) = self.focus.handles.get(&id) {
            el = el.track_focus(handle);
        }
        if pointer && node.kind == Kind::Button {
            el = el.cursor_pointer();
        }
        el = style.apply(el, self.viewport);
        if inherited.column_stretch && style.fits_width() {
            el.style().align_self = Some(gpui::AlignSelf::FlexStart);
        }
        let scale = self.styles.scale.unwrap_or(1.);
        let font_size = style.font_size(
            inherited.font_size.unwrap_or(px(14. * scale)),
            px(16. * scale),
        );
        if style.has_em_font()
            && let Some(size) = font_size
        {
            el = el.text_size(size);
        }
        if let Some((first, divider)) = inherited.divider
            && id != first
        {
            divider.apply(
                &mut el,
                inherited.color.unwrap_or_else(|| rgb(0x001c_1f26).into()),
            );
        }
        if pointer && (props.on_click || props.on_double_click) {
            el = el.on_click(cx.listener(move |host, event: &gpui::ClickEvent, _, cx| {
                // deliver only the topmost hitbox; JS bubbles through DOM ancestors, not siblings
                if host.click_claimed {
                    return;
                }
                host.click_claimed = true;
                let button = match event {
                    gpui::ClickEvent::Mouse(event) => Some(event.up.button),
                    // a tap is a primary click, as in a browser
                    gpui::ClickEvent::Touch(_) => Some(MouseButton::Left),
                    gpui::ClickEvent::Keyboard(_) => None,
                };
                let position = event.position();
                let modifiers = event.modifiers();
                let count = event.click_count();
                // GPUI synthesizes clicks inside mouseup dispatch; deliver mouseup first.
                let entity = cx.weak_entity();
                cx.defer(move |cx| {
                    let _ = entity.update(cx, |host, cx| {
                        host.click_claimed = false;
                        if !host.engine.tree().nodes.contains_key(&id) {
                            return;
                        }
                        let mut payload = pointer_payload(position, button, modifiers);
                        payload["detail"] = json!(count);
                        let payload = payload.to_string();
                        if has_ancestor_prop(host.engine.tree(), id, |p| p.on_click) {
                            host.turn(Turn::Event(id, c"onClick", &payload), cx);
                        }
                        if count == 2
                            && has_ancestor_prop(host.engine.tree(), id, |p| p.on_double_click)
                        {
                            host.turn(Turn::Event(id, c"onDoubleClick", &payload), cx);
                        }
                    });
                });
            }));
        }
        if pointer && props.on_mouse_down_capture {
            el = el.capture_any_mouse_down(cx.listener(
                move |host, e: &gpui::MouseDownEvent, window, cx| {
                    host.engine.tree().prevented.set(false);
                    host.pointer(
                        id,
                        c"onMouseDownCapture",
                        e.position,
                        Some(e.button),
                        e.modifiers,
                        cx,
                    );
                    if host.engine.tree().prevented.replace(false) {
                        window.prevent_default();
                    }
                },
            ));
        }
        if pointer && props.on_wheel {
            el = el.on_scroll(cx.listener(move |host, e: &gpui::ScrollEvent, _, cx| {
                let delta = e.delta.pixel_delta(px(24.));
                let mut payload = json!({
                    "clientX": f32::from(e.position.x), "clientY": f32::from(e.position.y),
                    "deltaX": -f32::from(delta.x), "deltaY": -f32::from(delta.y),
                });
                // A scroller's handler may add to its current offsets (`scrollLeft += deltaY`).
                if let Some(offset) = host.scroll.offset(id) {
                    payload["scrollLeft"] = json!(f32::from(offset.x));
                    payload["scrollTop"] = json!(f32::from(offset.y));
                }
                host.turn(Turn::Event(id, c"onWheel", &payload.to_string()), cx);
                cx.stop_propagation();
            }));
        }
        if pointer && props.on_mouse_down {
            el = el.on_any_mouse_down(cx.listener(
                move |host, e: &gpui::MouseDownEvent, window, cx| {
                    host.engine.tree().prevented.set(false);
                    host.pointer(
                        id,
                        c"onMouseDown",
                        e.position,
                        Some(e.button),
                        e.modifiers,
                        cx,
                    );
                    if host.engine.tree().prevented.replace(false) {
                        window.prevent_default();
                    }
                },
            ));
        }
        if pointer && props.on_mouse_up {
            el.interactivity().on_any_mouse_up(cx.listener(
                move |host, e: &gpui::MouseUpEvent, _, cx| {
                    host.pointer(
                        id,
                        c"onMouseUp",
                        e.position,
                        Some(e.button),
                        e.modifiers,
                        cx,
                    );
                },
            ));
        }
        if pointer && props.on_mouse_move {
            el = el.on_mouse_move(cx.listener(move |host, e: &gpui::MouseMoveEvent, _, cx| {
                host.pointer(
                    id,
                    c"onMouseMove",
                    e.position,
                    e.pressed_button,
                    e.modifiers,
                    cx,
                );
            }));
        }
        if pointer && props.on_context_menu {
            el = el.on_mouse_down(
                MouseButton::Right,
                cx.listener(move |host, e: &gpui::MouseDownEvent, _, cx| {
                    host.pointer(
                        id,
                        c"onContextMenu",
                        e.position,
                        Some(e.button),
                        e.modifiers,
                        cx,
                    );
                    cx.stop_propagation();
                }),
            );
        }
        if pointer && style.has_active() {
            el = el.on_mouse_down(
                MouseButton::Left,
                cx.listener(move |h, _, _, cx| {
                    h.active.insert(id);
                    h.regions.mark(h.engine.tree(), id);
                    cx.notify();
                }),
            );
        }
        let hover_style = style.has_hover() || style.is_group();
        let (enter, leave) = (props.on_mouse_enter, props.on_mouse_leave);
        if pointer && (enter || leave || hover_style || self.hovered.contains(&id)) {
            el = el.on_hover(cx.listener(move |host, inside: &bool, window, cx| {
                if hover_style || !inside {
                    let changed = if *inside {
                        host.hovered.insert(id)
                    } else {
                        host.hovered.remove(&id)
                    };
                    if changed {
                        host.regions.mark(host.engine.tree(), id);
                        cx.notify();
                    }
                }
                if *inside && enter || !inside && leave {
                    let name = if *inside {
                        c"onMouseEnter"
                    } else {
                        c"onMouseLeave"
                    };
                    let (at, modifiers) = (window.mouse_position(), window.modifiers());
                    if *inside {
                        // as in a browser: what the pointer left hears it first
                        cx.defer_in(window, move |host, _, cx| {
                            host.pointer(id, name, at, None, modifiers, cx);
                        });
                    } else {
                        host.pointer(id, name, at, None, modifiers, cx);
                    }
                }
            }));
        }
        if pointer {
            el = drag::attach(id, el, props, String::new(), cx);
        }
        let scrolls = style.scroll_axes();
        let children_style = Inherited {
            tracking: style.tracking().or(inherited.tracking),
            color: style.color().or(inherited.color),
            whitespace: style.whitespace().or(inherited.whitespace),
            transform: style.transform().or(inherited.transform),
            groups: inherited.groups
                | if self.hovered.contains(&id) {
                    style.groups()
                } else {
                    0
                },
            dark: inherited.dark
                || props
                    .class_name
                    .as_deref()
                    .is_some_and(|s| s.split_whitespace().any(|c| c == "dark")),
            ignore_pointer: !pointer,
            no_select: !style.selectable().unwrap_or(!inherited.no_select),
            in_overlay: node.kind == Kind::Portal || inherited.in_overlay,
            grayscale: style.grayscale().unwrap_or(inherited.grayscale),
            overflow_wrap: style.overflow_wrap().unwrap_or(inherited.overflow_wrap),
            clamped: style.clamped().unwrap_or(inherited.clamped),
            column_stretch: style.stretches_children(),
            font_size: font_size.or(inherited.font_size),
            find: self.find.key(id).or(inherited.find),
            divider: node.children.first().map(|id| (*id, style.divider())),
            scroller: if scrolls.1 {
                Some(id)
            } else {
                inherited.scroller
            },
        };
        let (mut el, list) = self.scroll.configure(
            id,
            el,
            props,
            &node.children,
            self.viewport.height,
            pointer,
            cx,
        );
        if node.kind == Kind::Range {
            el = range::attach(
                id,
                el,
                props,
                self.styles,
                children_style.dark,
                pointer,
                self.viewport,
                cx,
            );
        }
        if node.kind == Kind::File {
            if pointer {
                el = el.on_click(cx.listener(move |host, _, _, cx| host.pick_files(id, cx)));
            }
            if node.children.is_empty() {
                el = el.child("Choose file…");
            }
        }
        if let Some(gradient) = style.gradient(
            children_style
                .color
                .unwrap_or_else(|| rgb(0x001c_1f26).into()),
        ) {
            let radii = el.style().corner_radii.clone();
            el = el.child(style::gradient_layer(gradient, radii));
        }
        let ids = list.ids(&node.children);
        let hides = style.hides();
        self.hidden_depth += usize::from(hides);
        if self.regions.has(id) && style.contained().is_some() && scrolls == (false, false) {
            self.emitted.push(id);
            let container = regions::container(el.style());
            el = el.child(self.regions.element(id, children_style, container));
            let floating: Vec<Id> = node
                .children
                .iter()
                .copied()
                .filter(|child| regions::is_floating(self.tree, *child))
                .collect();
            el = el.children(self.render_children(&floating, children_style, cx));
        } else {
            let children = if list.virtualized() {
                ids.iter()
                    .flat_map(|child| {
                        self.render_children(std::slice::from_ref(child), children_style, cx)
                    })
                    .collect()
            } else {
                self.render_children(ids, children_style, cx)
            };
            el = el.children(list.finish(children));
        }
        self.hidden_depth -= usize::from(hides);
        if let Some(editor) = self.focus.editors.get(&id) {
            if pointer {
                let click = editor.clone();
                el = el.cursor(gpui::CursorStyle::IBeam).on_mouse_down(
                    MouseButton::Left,
                    move |e, w, cx| {
                        click.update(cx, |input, cx| {
                            input.mouse_down(e, !children_style.no_select, w, cx);
                        });
                    },
                );
                if node.kind != Kind::Input {
                    let scroll = editor.clone();
                    el = el.on_scroll(move |e, w, cx| {
                        scroll.update(cx, |input, cx| input.scroll_wheel(e, w, cx));
                    });
                }
            }
            el = el.child(editor.clone());
        }
        if let Some(terminal) = self.terminals.get(&id) {
            let view = terminal.view.clone();
            el = el
                .on_drop(move |paths: &gpui::ExternalPaths, window, cx| {
                    view.update(cx, |view, cx| view.drop_paths(paths.paths(), window, cx));
                })
                .child(
                    gpui::div()
                        .relative()
                        .size_full()
                        .child(
                            gpui::AnyView::from(terminal.view.clone())
                                .cached(gpui::StyleRefinement::default().size_full()),
                        )
                        .child(
                            gpui::div()
                                .absolute()
                                .top_0()
                                .left_0()
                                .size_full()
                                .child(terminal.view.read(cx).caret()),
                        ),
                );
        }
        let animation = style.animation();
        if media {
            let fit = style.object_fit();
            let spin = animation == Some(style::Animation::Spin);
            let image = if let Some(icon) = props.icon.as_ref() {
                media::icon(
                    icon,
                    children_style
                        .color
                        .unwrap_or_else(|| rgb(0x001c_1f26).into()),
                    gpui::ObjectFit::Contain,
                    children_style.dark,
                    spin,
                )
            } else {
                media::image(props.src.as_deref(), props.alt.as_deref(), fit)
            }
            .grayscale(children_style.grayscale);
            // Image clipping uses the image element's own corner radii.
            let mut image = image;
            if props.width.is_some() || style.has_width() {
                image = image.w_full();
            }
            if props.height.is_some() || style.has_height() {
                image = image.h_full();
            }
            image.style().corner_radii = el.style().corner_radii.clone();
            image.style().max_size = el.style().max_size.clone();
            el = el.child(image);
        }
        if node.kind == Kind::Canvas {
            el = el.child(canvas::element(props.clone(), children_style.dark));
        }
        if node.kind == Kind::Webview {
            let dark = children_style.dark;
            let height = self.webviews.height(id, props);
            let image = self.webviews.image(id);
            // an app page fills its box and takes input like an iframe
            let app = props.app_url.is_some();
            let input = self.webviews.app(id);
            let focus = self.focus.handles.get(&id).cloned();
            let props = props.clone();
            let host = cx.weak_entity();
            let hit_bounds = std::rc::Rc::new(std::cell::Cell::new(gpui::Bounds::default()));
            let canvas_bounds = hit_bounds.clone();
            let trace = self.webview_trace;
            let surface = gpui::canvas(
                move |bounds, window, cx| {
                    canvas_bounds.set(bounds);
                    let host = host.clone();
                    let props = props.clone();
                    let width = f32::from(bounds.size.width).round() as u32;
                    let height = f32::from(bounds.size.height).round() as u32;
                    let scale = window.scale_factor();
                    if width > 0 && height > 0 {
                        window.defer(cx, move |_, cx| {
                            let _ = host.update(cx, |host, cx| {
                                if host
                                    .engine
                                    .tree()
                                    .nodes
                                    .get(&id)
                                    .is_some_and(|n| std::rc::Rc::ptr_eq(&n.props, &props))
                                {
                                    host.webviews
                                        .layout(id, &props, dark, width, height, scale, cx);
                                }
                            });
                        });
                    }
                    app.then(|| window.insert_hitbox(bounds, gpui::HitboxBehavior::Normal))
                },
                move |bounds, hitbox, window, cx| {
                    if let Some((image, first)) = &image
                        && window.content_mask().bounds.intersects(&bounds)
                        && window
                            .paint_image(
                                bounds,
                                bounds,
                                gpui::Corners::default(),
                                image.clone(),
                                0,
                                false,
                            )
                            .is_ok()
                        && let Some(start) = first.take()
                    {
                        let ms = start.elapsed().as_secs_f64() * 1000.;
                        if trace {
                            eprintln!("webview_first_paint_ms={ms:.1} node={id}");
                        }
                        if crate::perf::enabled() {
                            crate::perf::mark(format_args!(
                                "webview_first_paint node={id} ms={ms:.1}"
                            ));
                        }
                    }
                    if let (Some(hitbox), Some(input)) = (hitbox, input) {
                        input.paint(bounds, &hitbox, focus.as_ref(), window, cx);
                    }
                },
            )
            .size_full();
            el = if app {
                el.overflow_hidden().child(surface)
            } else {
                el.h(px(height))
                    .flex_shrink_0()
                    .overflow_hidden()
                    .child(surface)
            };
            if pointer && !app {
                el = el.on_click(
                    cx.listener(move |host, event: &gpui::ClickEvent, window, cx| {
                        let rect = hit_bounds.get();
                        if let gpui::ClickEvent::Mouse(mouse) = event
                            && mouse.up.button == MouseButton::Left
                            && rect.contains(&event.position())
                        {
                            if let Some(handle) = host.focus.handles.get(&id) {
                                window.focus(handle, cx);
                            }
                            let p = event.position() - rect.origin;
                            host.webviews.click(id, p.x.into(), p.y.into());
                        }
                    }),
                );
            }
        }
        let sticky = inherited.scroller.zip(style.sticky_top(self.viewport));
        let border = if sticky.is_none() {
            layers::BorderRule::take(el.style())
        } else {
            None
        };
        let el = if animation == Some(style::Animation::Pulse) {
            tick::Ticking(el.opacity(tick::pulse_opacity()).into_any_element()).into_any_element()
        } else {
            el.into_any_element()
        };
        let element = layers::Measured {
            border,
            node: id,
            bounds: self.bounds.clone(),
            outer: self.outer.clone(),
            sticky,
            child: list.element(el, cx),
        }
        .into_any_element();
        let layer = if sticky.is_some() {
            style.z_index().max(1)
        } else {
            style.z_index()
        };
        if node.kind == Kind::Portal {
            (
                layer,
                gpui::deferred(element).with_priority(1).into_any_element(),
            )
        } else {
            (layer, element)
        }
    }
}

impl Render for Host {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.webviews.release_images(window);
        self.render_surface(ROOT, window, cx)
    }
}

impl Host {
    /// The element tree of one window: the main one (`root` is ROOT) or a `<window>` element's.
    pub(super) fn render_surface(
        &mut self,
        root: Id,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let base = div()
            .size_full()
            .font_family(fonts::SANS)
            .text_size(px(14.))
            .text_color(rgb(0x001c_1f26));
        if let Some(error) = &self.error {
            return base.child(error.clone());
        }
        let Some(surface) = self.surfaces.get_mut(&root) else {
            return base;
        };
        if surface.observers.is_empty() {
            surface.observers = vec![
                cx.observe_window_appearance(window, |host, _, cx| {
                    host.regions.mark_all();
                    cx.notify();
                }),
                cx.observe_window_activation(window, |host, _, cx| {
                    host.regions.mark_all();
                    cx.notify();
                }),
            ];
        }
        let started = std::time::Instant::now();
        self.prepare_focus(root, window, cx);
        let tree = self.engine.tree();
        let theme_root = tree.nodes[&root]
            .children
            .iter()
            .map(|id| &tree.nodes[id])
            .find(|n| n.kind != Kind::Portal && n.kind != Kind::Window);
        let scale = theme_root
            .and_then(|n| n.props.ui_scale)
            .unwrap_or(1.)
            .clamp(0.9, 1.5);
        if self.styles.scale != Some(scale) {
            self.regions.mark_all();
        }
        self.styles.scale = Some(scale);
        window.set_rem_size(px(16. * scale));
        // CSS preflight sets line-height: 1.5; GPUI would otherwise use 1.618.
        let base = base
            .text_size(px(14. * scale))
            .line_height(gpui::relative(1.5));
        let dark = theme_root.is_some_and(|n| {
            (n.props.system_theme
                && matches!(
                    window.appearance(),
                    gpui::WindowAppearance::Dark | gpui::WindowAppearance::VibrantDark
                ))
                || n.props
                    .class_name
                    .as_deref()
                    .is_some_and(|s| s.split_ascii_whitespace().any(|c| c == "dark"))
        });
        let base = if let Some(color) = theme_root.and_then(|node| {
            self.styles
                .resolve(
                    node.props.class_name.as_deref(),
                    node.props.style.as_ref(),
                    style::StyleState {
                        dark,
                        ..Default::default()
                    },
                )
                .color()
        }) {
            base.text_color(color)
        } else {
            base
        };
        let revision = tree.revision;
        self.sync_inputs(dark, cx);
        self.commands(root, window, cx);
        if revision != self.engine.tree().revision {
            self.sync_inputs(dark, cx);
        }
        self.sync_terminals(dark, cx);
        let Some(surface) = self.surfaces.get(&root) else {
            return base;
        };
        let tree = self.engine.tree();
        if !tree.nodes.contains_key(&root) {
            return base;
        }

        let revision = tree.revision;
        surface.bounds.borrow_mut().clear();
        let scroll_frame = self.scroll.after_frame(cx, started);
        let mut frame = Frame {
            tree,
            webviews: &self.webviews,
            webview_trace: self.trace_xtest,
            styles: &mut self.styles,
            hovered: &self.hovered,
            active: &self.active,
            viewport: window.viewport_size(),
            bounds: &surface.bounds,
            focus: &self.focus,
            current: surface.current,
            terminals: &self.terminals,
            scroll: &mut self.scroll,
            built: 0,
            hidden: 0,
            hidden_depth: 0,
            regions: &mut self.regions,
            find: &self.find,
            emitted: Vec::new(),
            outer: None,
        };
        let children = frame.render_children(
            &tree.nodes[&root].children,
            Inherited {
                dark,
                ..Default::default()
            },
            cx,
        );
        let perf = crate::perf::enabled().then(|| (started, started.elapsed(), frame.built));
        let emitted = std::mem::take(&mut frame.emitted);
        for view in self.regions.take_invalidated() {
            window.invalidate_cached_view(view);
        }
        self.recache_regions(window, cx);
        if let Some(surface) = self.surfaces.get_mut(&root) {
            surface.regions = emitted;
        }
        let Some(surface) = self.surfaces.get(&root) else {
            return base;
        };
        let region_built = self.region_built.clone();
        // first child: its prepaint follows the window's layout, its paint the prepaint
        let phases = std::rc::Rc::new(std::cell::Cell::new((started, started)));
        let first_phase = phases.clone();
        let phase_start = perf.map(|_| {
            gpui::canvas(
                move |_, _, _| first_phase.set((std::time::Instant::now(), first_phase.get().1)),
                {
                    let phases = phases.clone();
                    move |_, (), _, _| phases.set((phases.get().0, std::time::Instant::now()))
                },
            )
            .absolute()
            .size_0()
        });
        let root_focus = surface.focus_root.clone();
        let host = cx.weak_entity();
        let theme = (root == ROOT).then_some(dark);
        let active = window.is_window_active();
        let publish = gpui::canvas(
            |_, _, _| (),
            move |_, (), window, cx| {
                if let Some((started, build, nodes)) = perf {
                    let ms = |d: std::time::Duration| d.as_secs_f64() * 1000.;
                    let (prepainting, painting) = phases.get();
                    let (regions, region_nodes) = region_built.take();
                    crate::perf::mark(format_args!(
                        "frame root={root} rev={revision} nodes={} regions={regions} build_ms={:.2} layout_ms={:.2} prepaint_ms={:.2} total_ms={:.2}",
                        nodes + region_nodes,
                        ms(build),
                        ms(prepainting.saturating_duration_since(started)) - ms(build),
                        ms(painting.saturating_duration_since(prepainting)),
                        ms(started.elapsed()),
                    ));
                }
                window.defer(cx, move |_, cx| {
                    let _ = host.update(cx, |view, cx| {
                        view.publish_layout(revision, theme, cx);
                        view.publish_active(root, active, cx);
                    });
                });
            },
        )
        .absolute()
        .size_0();
        base.track_focus(&root_focus)
            .capture_key_down(
                cx.listener(move |host, event, window, cx| host.key_down(root, event, window, cx)),
            )
            .on_key_up(cx.listener(Self::key_up))
            .capture_any_mouse_down(cx.listener(|host, _, _, cx| {
                if host.focus.keyboard {
                    host.focus.keyboard = false;
                    for current in host.surfaces.values().filter_map(|s| s.current) {
                        host.regions.mark(host.engine.tree(), current);
                    }
                    cx.notify();
                }
            }))
            .capture_any_mouse_up(cx.listener(|host, _, _, cx| {
                if !host.active.is_empty() {
                    for id in host.active.drain() {
                        host.regions.mark(host.engine.tree(), id);
                    }
                    cx.notify();
                }
            }))
            .children(phase_start)
            .children(children)
            .child(drag::events(cx))
            .child(range::events(&self.range, cx))
            .children(scroll_frame)
            .child(publish)
    }

    /// A node's painted bounds, in whichever window it is drawn.
    fn node_bounds(&self, id: Id) -> Option<gpui::Bounds<Pixels>> {
        self.surfaces
            .keys()
            .flat_map(|&root| self.surface_bounds(root))
            .find_map(|map| map.borrow().get(&id).copied())
    }

    /// Every window's painted node bounds.
    fn all_bounds(&self) -> HashMap<Id, gpui::Bounds<Pixels>> {
        let mut all = HashMap::new();
        for &root in self.surfaces.keys() {
            for map in self.surface_bounds(root) {
                all.extend(map.borrow().iter().map(|(id, b)| (*id, *b)));
            }
        }
        all
    }

    /// A window's bounds maps: its own and those of the regions it shows.
    fn surface_bounds(&self, root: Id) -> Vec<layers::BoundsMap> {
        let Some(surface) = self.surfaces.get(&root) else {
            return Vec::new();
        };
        let mut maps = vec![surface.bounds.clone()];
        maps.extend(self.regions.visible_bounds(&surface.regions));
        maps
    }

    /// Regions that rendered inline render again cached on the next frame, so the frame after
    /// an input does not pay for it.
    fn recache_regions(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let stale = self.regions.take_recache();
        if stale.is_empty() {
            return;
        }
        cx.on_next_frame(window, move |host, _, cx| {
            for id in stale {
                host.regions.mark(host.engine.tree(), id);
            }
            cx.notify();
        });
    }

    /// A region's children, as its view renders them when GPUI cannot reuse the last frame's.
    /// Renumber find matches; tell each find box its count and scroll its current match into view.
    fn find_committed(&mut self, cx: &mut Context<Self>) {
        let effects = self.find.committed(self.engine.tree());
        for id in effects.scroll {
            self.scroll.queue_into_view(id);
        }
        for (id, count) in effects.counts {
            let host = cx.entity().downgrade();
            cx.defer(move |cx| {
                let payload = json!({ "count": count }).to_string();
                host.update(cx, |host, cx| {
                    host.turn(Turn::Event(id, c"onFind", &payload), cx);
                })
                .ok();
            });
        }
    }

    fn render_region(
        &mut self,
        node: Id,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> gpui::AnyElement {
        let tree = self.engine.tree();
        let (Some(entry), Some(children)) = (
            self.regions.get(node),
            tree.nodes.get(&node).map(|n| &n.children),
        ) else {
            return div().into_any_element();
        };
        let region_started = std::time::Instant::now();
        let (inherited, bounds) = (entry.inherited, entry.bounds.clone());
        let content = entry.kind == style::Contain::Content;
        let mut root_style = if content {
            entry.container.clone().w_full()
        } else {
            entry.container.clone().size_full()
        };
        bounds.borrow_mut().clear();
        let surface = self.surface_of(node);
        let (outer, current) = self
            .surfaces
            .get(&surface)
            .map_or((None, None), |s| (Some(s.bounds.clone()), s.current));
        let mut frame = Frame {
            tree,
            webviews: &self.webviews,
            webview_trace: self.trace_xtest,
            styles: &mut self.styles,
            hovered: &self.hovered,
            active: &self.active,
            viewport: window.viewport_size(),
            bounds: &bounds,
            focus: &self.focus,
            current,
            terminals: &self.terminals,
            scroll: &mut self.scroll,
            built: 0,
            hidden: 0,
            hidden_depth: 0,
            regions: &mut self.regions,
            find: &self.find,
            emitted: Vec::new(),
            outer,
        };
        let flow: Vec<Id> = children
            .iter()
            .copied()
            .filter(|child| !regions::is_floating(tree, *child))
            .collect();
        let children = frame.render_children(&flow, inherited, cx);
        let (built, hidden, emitted) = (
            frame.built,
            frame.hidden,
            std::mem::take(&mut frame.emitted),
        );
        for view in self.regions.take_invalidated() {
            window.invalidate_cached_view(view);
        }
        self.recache_regions(window, cx);
        if let Some(entry) = self.regions.get_mut(node) {
            entry.children = emitted;
        }
        if crate::perf::enabled() {
            crate::perf::mark(format_args!(
                "region-render node={node} nodes={built} hidden={hidden} build_ms={:.2}",
                region_started.elapsed().as_secs_f64() * 1000.
            ));
        }
        let (count, nodes) = self.region_built.get();
        self.region_built.set((count + 1, nodes + built));
        let mut root = div();
        std::mem::swap(root.style(), &mut root_style);
        let root = root.children(children).into_any_element();
        self.regions.probe(node, root, cx.weak_entity())
    }

    /// The window a node is drawn in.
    fn surface_of(&self, node: Id) -> Id {
        let tree = self.engine.tree();
        let mut current = Some(node);
        while let Some(id) = current {
            if id != ROOT && self.surfaces.contains_key(&id) {
                return id;
            }
            current = tree.nodes.get(&id).and_then(|n| n.parent);
        }
        ROOT
    }
}

impl Host {
    fn sync_inputs(&mut self, dark: bool, cx: &mut Context<Self>) {
        for &id in &self.focus.inputs {
            let Some(node) = self.engine.tree().nodes.get(&id) else {
                continue;
            };
            let focus = self.focus.handles.get(&id).cloned();
            let host = cx.weak_entity();
            let editor = self.focus.editors.entry(id).or_insert_with(|| {
                let handle = focus.clone().unwrap_or_else(|| cx.focus_handle());
                cx.new(|_| {
                    input::Input::new(handle, node.kind, move |name, data, app| {
                        let _ = host.update(app, |host, cx| {
                            // a removed box is told how its paste ended, so nothing waits for it
                            if name == c"hostPaste" || host.engine.tree().nodes.contains_key(&id) {
                                host.turn(Turn::Event(id, name, &data.to_string()), cx);
                                if name == c"onChange" {
                                    cx.notify();
                                }
                            }
                        });
                    })
                })
            });
            let props = &node.props;
            let placeholder = self.styles.placeholder(props.class_name.as_deref(), dark);
            editor.update(cx, |editor, _| {
                if let Some(focus) = focus {
                    editor.set_focus(focus);
                }
                editor.sync(props, dark, placeholder);
            });
        }
    }

    /// Tells React which of the app's windows has the keyboard (`hostActive`), when that changed.
    fn publish_active(&mut self, root: Id, active: bool, cx: &mut Context<Self>) {
        let next = match self.active_window {
            _ if active => Some(root),
            // another window has it, or none does already
            Some(Some(current)) if current != root => return,
            Some(None) => return,
            _ => None,
        };
        if self.active_window == Some(next) {
            return;
        }
        self.active_window = Some(next);
        let payload = json!({ "window": next }).to_string();
        self.turn(Turn::Event(ROOT, c"hostActive", &payload), cx);
    }

    fn publish_layout(&mut self, revision: u64, dark: Option<bool>, cx: &mut Context<Self>) {
        if self.engine.tree().revision != revision {
            return;
        }
        if let Some(dark) = dark
            && self.last_dark != Some(dark)
        {
            self.last_dark = Some(dark);
            let payload = if dark { "\"dark\"" } else { "\"light\"" };
            self.turn(Turn::Event(ROOT, c"hostTheme", payload), cx);
            if self.engine.tree().revision != revision {
                return;
            }
        }
        if self.trace_xtest {
            self.trace_bounds();
        }
        let mut rects = Vec::new();
        let all: std::collections::BTreeMap<_, _> = self.all_bounds().into_iter().collect();
        for (&id, rect) in &all {
            if self
                .engine
                .tree()
                .nodes
                .get(&id)
                .is_some_and(|n| n.props.measure)
            {
                let offset = self.scroll.offset(id).unwrap_or_default();
                rects.push(json!([
                    id,
                    f32::from(rect.origin.x),
                    f32::from(rect.origin.y),
                    f32::from(rect.size.width),
                    f32::from(rect.size.height),
                    f32::from(offset.x),
                    f32::from(offset.y)
                ]));
            }
        }
        let snapshot = serde_json::to_string(&rects).unwrap();
        if self
            .last_snapshot
            .as_ref()
            .is_some_and(|(rev, old)| *rev == revision && *old == snapshot)
        {
            return;
        }
        self.turn(Turn::Event(ROOT, c"hostLayout", &snapshot), cx);
        self.last_snapshot = Some((revision, snapshot));
    }
}

impl Host {
    /// Named node bounds per window, for the headless capture scripts.
    fn trace_bounds(&self) {
        for &root in self.surfaces.keys() {
            let maps = self.surface_bounds(root);
            let borrowed: Vec<_> = maps.iter().map(|map| map.borrow()).collect();
            let named: std::collections::BTreeMap<_, _> = borrowed
                .iter()
                .flat_map(|bounds| bounds.iter())
                .filter_map(|(id, rect)| {
                    let props = &self.engine.tree().nodes.get(id)?.props;
                    let name = props
                        .id
                        .as_deref()
                        .or_else(|| props.title.as_ref()?.as_str())?;
                    Some((
                        name,
                        [
                            f32::from(rect.origin.x),
                            f32::from(rect.origin.y),
                            f32::from(rect.size.width),
                            f32::from(rect.size.height),
                        ],
                    ))
                })
                .collect();
            let named = serde_json::to_string(&named).unwrap();
            if root == ROOT {
                eprintln!("trame_bounds={named}");
            } else if let Some(title) = self
                .engine
                .tree()
                .nodes
                .get(&root)
                .and_then(|n| n.props.title.as_ref())
            {
                eprintln!(
                    "trame_window_bounds={}\t{named}",
                    title.as_str().unwrap_or_default()
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::has_ancestor_prop;
    use crate::bridge::Tree;

    #[test]
    fn ancestor_prop_walks_dom_and_stops_at_portal() {
        let mut tree = Tree::default();
        tree.commit(
            br#"[
                ["create",1,"div"],["setProps",1,{"onClick":true,"onDoubleClick":true}],["append",0,1],
                ["create",2,"button"],["setProps",2,{"onClick":true}],["append",1,2],
                ["create",3,"div"],["setProps",3,{"onClick":true,"disabled":true}],["append",0,3],
                ["create",4,"button"],["append",3,4],
                ["create",5,"portal"],["append",1,5],
                ["create",6,"button"],["append",5,6]
            ]"#,
        )
        .unwrap();
        assert!(has_ancestor_prop(&tree, 2, |p| p.on_click));
        assert!(has_ancestor_prop(&tree, 2, |p| p.on_double_click));
        assert!(!has_ancestor_prop(&tree, 4, |p| p.on_click));
        assert!(!has_ancestor_prop(&tree, 6, |p| p.on_click));
    }
}
