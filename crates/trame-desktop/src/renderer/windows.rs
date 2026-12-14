// Each `<window>` element opens an OS window that renders its subtree of the same React tree.
use super::{Host, layers::BoundsMap};
use crate::{
    bridge::{Id, ROOT},
    engine::Turn,
};
use gpui::{
    App, AppContext, Bounds, Context, FocusHandle, IntoElement, Pixels, Render, Size, Subscription,
    TitlebarOptions, WeakEntity, Window, WindowBounds, WindowHandle, WindowOptions, div, px, size,
};
use serde_json::Value;

/// What one window needs of its own: focus, tab order and painted bounds.
pub(super) struct Surface {
    pub focus_root: FocusHandle,
    pub bounds: BoundsMap,
    pub current: Option<Id>,
    pub order: Vec<Id>,
    pub autofocus: Option<Id>,
    pub observers: Vec<Subscription>,
    /// The `contain-strict` regions the last render emitted outside any region.
    pub regions: Vec<Id>,
    // None: the main window
    window: Option<Opened>,
    title: String,
}

enum Opened {
    Opening,
    Open(WindowHandle<WindowView>),
}

impl Surface {
    /// The main window, or a `<window>` whose OS window is open.
    pub(super) fn is_open(&self) -> bool {
        !matches!(self.window, Some(Opened::Opening))
    }

    fn handle(&self) -> Option<WindowHandle<WindowView>> {
        match self.window {
            Some(Opened::Open(handle)) => Some(handle),
            _ => None,
        }
    }

    pub(super) fn new(cx: &mut Context<Host>) -> Self {
        Self {
            focus_root: cx.focus_handle(),
            bounds: std::rc::Rc::default(),
            current: None,
            order: Vec::new(),
            autofocus: None,
            observers: Vec::new(),
            regions: Vec::new(),
            window: None,
            title: String::new(),
        }
    }
}

/// The root view of a `<window>` element's OS window.
pub(super) struct WindowView {
    host: WeakEntity<Host>,
    node: Id,
    _host_changes: Option<Subscription>,
}

impl Render for WindowView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let node = self.node;
        if let Some(host) = self.host.upgrade() {
            host.update(cx, |host, cx| host.render_surface(node, window, cx))
                .into_any_element()
        } else {
            window.remove_window();
            div().into_any_element()
        }
    }
}

fn title_of(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(title)) => title.clone(),
        _ => "Trame".into(),
    }
}

#[allow(
    clippy::needless_pass_by_value,
    reason = "moved into the window closure"
)]
fn open(host: WeakEntity<Host>, node: Id, title: String, size: Size<Pixels>, cx: &mut App) {
    let bounds = Bounds::centered(None, size, cx);
    let options = WindowOptions {
        app_id: Some(
            std::env::var("TRAME_DESKTOP_APP_ID").unwrap_or_else(|_| "trame-desktop".into()),
        ),
        titlebar: Some(TitlebarOptions {
            title: Some(title.clone().into()),
            ..Default::default()
        }),
        window_bounds: Some(WindowBounds::Windowed(bounds)),
        ..Default::default()
    };
    let view_host = host.clone();
    let opened = cx.open_window(options, move |window, cx| {
        let host = view_host;
        // also sets _NET_WM_NAME, so the window manager shows a UTF-8 title
        window.set_window_title(&title);
        let closing = host.clone();
        // the element closes the window: React gets onClose and unmounts it, or keeps it open
        window.on_window_should_close(cx, move |_, cx| {
            closing
                .update(cx, |host, cx| host.close_requested(node, cx))
                .unwrap_or(true)
        });
        let entity = host.upgrade();
        cx.new(|cx| WindowView {
            host: host.clone(),
            node,
            _host_changes: entity.map(|host| cx.observe(&host, |_, _, cx| cx.notify())),
        })
    });
    // the window opens on a later turn; a surface unmounted meanwhile closes it
    cx.spawn(async move |cx| match opened.await {
        Ok(handle) => cx.update(|cx| {
            let _ = host.update(cx, |host, cx| match host.surfaces.get_mut(&node) {
                Some(surface) => {
                    surface.window = Some(Opened::Open(handle));
                    cx.notify();
                }
                None => close(handle, cx),
            });
        }),
        Err(error) => eprintln!("Open window: {error}"),
    })
    .detach();
}

fn close(handle: WindowHandle<WindowView>, cx: &mut App) {
    cx.defer(move |cx| {
        let _ = handle.update(cx, |_, window, _| window.remove_window());
    });
}

impl Host {
    /// Opens, retitles and closes OS windows to match the mounted `<window>` elements.
    pub(super) fn sync_windows(&mut self, cx: &mut Context<Self>) {
        let tree = self.engine.tree();
        let gone: Vec<Id> = self
            .surfaces
            .keys()
            .copied()
            .filter(|id| *id != ROOT && !tree.windows.contains(id))
            .collect();
        for id in gone {
            if let Some(handle) = self.surfaces.remove(&id).and_then(|s| s.handle()) {
                close(handle, cx);
            }
        }
        for &id in &tree.windows {
            let props = &tree.nodes[&id].props;
            let title = title_of(props.title.as_ref());
            if let Some(surface) = self.surfaces.get_mut(&id) {
                if surface.title != title {
                    surface.title.clone_from(&title);
                    if let Some(handle) = surface.handle() {
                        cx.defer(move |cx| {
                            let _ =
                                handle.update(cx, |_, window, _| window.set_window_title(&title));
                        });
                    }
                }
                continue;
            }
            let mut surface = Surface::new(cx);
            surface.title.clone_from(&title);
            surface.window = Some(Opened::Opening);
            self.surfaces.insert(id, surface);
            let size = size(
                px(props.width.unwrap_or(900.)),
                px(props.height.unwrap_or(560.)),
            );
            let host = cx.weak_entity();
            cx.defer(move |cx| open(host, id, title, size, cx));
        }
    }

    /// The OS asks to close a `<window>`: it closes when React unmounts the element.
    fn close_requested(&mut self, node: Id, cx: &mut Context<Self>) -> bool {
        let tree = self.engine.tree();
        if self.error.is_some() || !tree.windows.contains(&node) {
            return true;
        }
        if tree.nodes[&node].props.on_close {
            self.turn(Turn::Event(node, c"onClose", "{}"), cx);
        }
        !self.engine.tree().windows.contains(&node)
    }

    /// Raises the window `id` renders in.
    pub(super) fn activate(&self, id: Id, cx: &mut Context<Self>) {
        let root = self.engine.tree().window_of(id);
        if let Some(handle) = self.surfaces.get(&root).and_then(Surface::handle) {
            cx.defer(move |cx| {
                let _ = handle.update(cx, |_, window, _| window.activate_window());
            });
        }
    }

    /// Closes every `<window>`'s OS window, for the main window closing.
    pub(crate) fn close_windows(&mut self, cx: &mut Context<Self>) {
        for surface in self.surfaces.values_mut() {
            if let Some(handle) = surface.handle() {
                surface.window = None;
                close(handle, cx);
            }
        }
    }
}
