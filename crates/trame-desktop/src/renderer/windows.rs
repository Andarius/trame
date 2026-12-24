// Each `<window>` element opens an OS window that renders its subtree of the same React tree.
use super::{
    Host,
    layers::BoundsMap,
    window_icon::{self, Badge},
};
use crate::{
    bridge::{Id, ROOT},
    engine::Turn,
};
use gpui::{
    App, AppContext, Bounds, Context, FocusHandle, IntoElement, Pixels, Render, Size, Subscription,
    TitlebarOptions, WeakEntity, Window, WindowBounds, WindowHandle, WindowOptions, div, px, size,
};
use serde_json::Value;
use std::{collections::HashMap, time::Duration};

/// Windows opened this soon after the start are the last session's.
const RESTORING: Duration = Duration::from_secs(10);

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
    badge: Option<Badge>,
    // among the windows with this badge
    nth: usize,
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
            badge: None,
            nth: 0,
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

/// Opens the window under `app_id`, made for `shown`: the badge can change meanwhile.
fn open(
    host: WeakEntity<Host>,
    node: Id,
    size: Size<Pixels>,
    app_id: String,
    shown: Option<Badge>,
    cx: &mut App,
) {
    let Some(title) = host.upgrade().and_then(|host| {
        let surface = host.read(cx).surfaces.get(&node)?;
        Some(surface.title.clone())
    }) else {
        return; // unmounted meanwhile
    };
    let bounds = Bounds::centered(None, size, cx);
    let options = WindowOptions {
        app_id: Some(app_id),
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
                    if surface.badge != shown {
                        host.badge_window(node, cx);
                    }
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

/// The first number no other window with this badge has.
fn nth(surfaces: &HashMap<Id, Surface>, node: Id, badge: Option<&Badge>) -> usize {
    let id = |badge: Option<&Badge>| badge.map(|badge| badge.id.clone());
    let taken: Vec<usize> = surfaces
        .iter()
        .filter(|(other, surface)| **other != node && id(surface.badge.as_ref()) == id(badge))
        .map(|(_, surface)| surface.nth)
        .collect();
    (1..=taken.len())
        .find(|n| !taken.contains(n))
        .unwrap_or(taken.len() + 1)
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
        let restoring = self.started.elapsed() < RESTORING;
        let mut rebadged = Vec::new();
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
                if surface.badge != props.badge {
                    surface.badge.clone_from(&props.badge);
                    rebadged.push(id);
                }
                continue;
            }
            let mut surface = Surface::new(cx);
            surface.title.clone_from(&title);
            surface.badge.clone_from(&props.badge);
            surface.window = Some(Opened::Opening);
            surface.nth = nth(&self.surfaces, id, props.badge.as_ref());
            let badge = props.badge.clone();
            let app_id = window_icon::identity(badge.clone(), surface.nth, restoring, cx);
            self.surfaces.insert(id, surface);
            let size = size(
                px(props.width.unwrap_or(900.)),
                px(props.height.unwrap_or(560.)),
            );
            let host = cx.weak_entity();
            cx.spawn(async move |_, cx| {
                let app_id = app_id.await;
                cx.update(|cx| open(host, id, size, app_id, badge, cx));
            })
            .detach();
        }
        for id in rebadged {
            self.badge_window(id, cx);
        }
    }

    /// Shows the badge of the `<window>` on its taskbar icon.
    fn badge_window(&mut self, node: Id, cx: &mut Context<Self>) {
        let Some((handle, badge)) = self
            .surfaces
            .get(&node)
            .and_then(|surface| Some((surface.handle()?, surface.badge.clone())))
        else {
            return; // done once it is open
        };
        let nth = nth(&self.surfaces, node, badge.as_ref());
        if let Some(surface) = self.surfaces.get_mut(&node) {
            surface.nth = nth;
        }
        let made = window_icon::identity(badge.clone(), nth, false, cx);
        cx.spawn(async move |host, cx| {
            let app_id = made.await;
            cx.update(|cx| {
                let current = host.upgrade().is_some_and(|host| {
                    let surface = host.read(cx).surfaces.get(&node);
                    surface.is_some_and(|s| s.badge == badge && s.nth == nth)
                });
                if current {
                    let _ = handle.update(cx, |_, window, _| window.set_app_id(&app_id));
                }
            });
        })
        .detach();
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
