#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_precision_loss,
    reason = "pixel, cell and index values are small and in range"
)]
mod app;
mod document;
mod keys;
#[cfg(all(target_os = "linux", feature = "webview"))]
mod process;
mod scripts;

use crate::bridge::{Id, Props, Tree};
pub(crate) use app::AppInput;
use gpui::{App, RenderImage};
use serde_json::{Value, json};
use std::{collections::HashMap, ffi::CStr, io::Write, rc::Rc, sync::Arc, time::Instant};

type Token = u64;

// documents kept after their node goes away
const PARKED: usize = 3;

#[cfg(all(target_os = "linux", feature = "webview"))]
enum Command {
    Load {
        id: Token,
        html: Option<String>,
        src: Option<String>,
        kind: Option<String>,
        dark: bool,
        width: u32,
        height: u32,
    },
    App {
        id: Token,
        url: String,
        scope: String,
        dark: bool,
        width: u32,
        height: u32,
        scale: f32,
    },
    Resize {
        id: Token,
        width: u32,
        height: u32,
        scale: f32,
    },
    Remove(Token),
    Key {
        id: Token,
        key: String,
        shift: bool,
    },
    Click {
        id: Token,
        x: f32,
        y: f32,
    },
    Keystroke {
        id: Token,
        key: keys::Key,
        paste: Option<String>,
        seq: u64,
    },
    Text {
        id: Token,
        text: String,
        seq: u64,
    },
    Button {
        id: Token,
        press: bool,
        button: u8,
        x: f32,
        y: f32,
        mods: u8,
        seq: u64,
    },
    Motion {
        id: Token,
        x: f32,
        y: f32,
        mods: u8,
    },
    Scroll {
        id: Token,
        x: f32,
        y: f32,
        dx: f32,
        dy: f32,
        mods: u8,
        seq: u64,
    },
    Leave {
        id: Token,
        x: f32,
        y: f32,
    },
    Focus {
        id: Token,
        focused: bool,
    },
}

pub(crate) enum Event {
    Update(Token, Update),
    #[cfg(all(target_os = "linux", feature = "webview"))]
    Closed(String, bool),
}

pub(crate) enum Update {
    #[cfg(all(target_os = "linux", feature = "webview"))]
    Frame(Arc<RenderImage>),
    #[cfg(all(target_os = "linux", feature = "webview"))]
    Height(u32),
    #[cfg(all(target_os = "linux", feature = "webview"))]
    Message(Value),
    #[cfg(all(target_os = "linux", feature = "webview"))]
    Location(String),
    #[cfg(all(target_os = "linux", feature = "webview"))]
    Cursor(String),
    #[cfg(all(target_os = "linux", feature = "webview"))]
    Open(String),
    #[cfg(all(target_os = "linux", feature = "webview"))]
    Clipboard(String),
    /// The frame just sent answers input `seq`, `helper_ms` after the helper dispatched it.
    #[cfg(all(target_os = "linux", feature = "webview"))]
    Answered {
        seq: u64,
        helper_ms: f64,
        read: Instant,
    },
    Error(String),
}

type FirstPaint = Rc<std::cell::Cell<Option<Instant>>>;

struct View {
    token: Token,
    props: Rc<Props>,
    dark: bool,
    size: (u32, u32),
    scale: f32,
    height: u32,
    image: Option<Arc<RenderImage>>,
    first_paint: FirstPaint,
    app: Option<AppInput>,
    // its network scripts are still loading: nothing sent to the helper yet
    waiting: bool,
}

pub(crate) struct Views {
    nodes: HashMap<Id, View>,
    retired: Vec<Arc<RenderImage>>,
    // views whose node went away or changed: a node that later asks for the same document adopts one
    parked: Vec<View>,
    next: Token,
    #[cfg(all(target_os = "linux", feature = "webview"))]
    worker: Option<process::Worker>,
    // loopback plugin pages run in a helper of their own, with network access
    #[cfg(all(target_os = "linux", feature = "webview"))]
    app_worker: Option<process::Worker>,
    failure: Option<String>,
    app_failure: Option<String>,
    events: async_channel::Sender<Event>,
    browser_files: Vec<tempfile::NamedTempFile>,
    trace: bool,
}

impl View {
    fn same_content(&self, props: &Rc<Props>) -> bool {
        Rc::ptr_eq(props, &self.props)
            || (props.html == self.props.html
                && props.src == self.props.src
                && props.webview_kind == self.props.webview_kind
                && props.app_url == self.props.app_url)
    }
}

impl Views {
    pub(crate) fn new() -> (Self, async_channel::Receiver<Event>) {
        let (events, rx) = async_channel::bounded(16);
        let disabled = std::env::var_os("TRAME_DESKTOP_DISABLE_WEBVIEW").is_some()
            || !cfg!(all(target_os = "linux", feature = "webview"));
        (
            Self {
                nodes: HashMap::default(),
                retired: Vec::new(),
                parked: Vec::new(),
                next: 0,
                #[cfg(all(target_os = "linux", feature = "webview"))]
                worker: None,
                #[cfg(all(target_os = "linux", feature = "webview"))]
                app_worker: None,
                events,
                failure: disabled.then(|| "Embedded webview unavailable".into()),
                app_failure: disabled.then(|| "Embedded webview unavailable".into()),
                browser_files: Vec::new(),
                trace: std::env::var_os("TRAME_DESKTOP_TRACE_XTEST").is_some(),
            },
            rx,
        )
    }

    /// The nodes that show a webview.
    pub(crate) fn ids(&self) -> Vec<Id> {
        self.nodes.keys().copied().collect()
    }

    pub(crate) fn height(&self, id: Id, props: &Props) -> f32 {
        props
            .webview_height
            .as_ref()
            .and_then(Value::as_f64)
            .map(|height| height.clamp(1., 4096.) as f32)
            .unwrap_or_else(|| self.nodes.get(&id).map_or(96., |view| view.height as f32))
    }

    pub(crate) fn image(&self, id: Id) -> Option<(Arc<RenderImage>, FirstPaint)> {
        let view = self.nodes.get(&id)?;
        Some((view.image.clone()?, view.first_paint.clone()))
    }

    pub(crate) fn release_images(&mut self, window: &mut gpui::Window) {
        for image in self.retired.drain(..) {
            let _ = window.drop_image(image);
        }
    }

    fn discard(&mut self, view: View) {
        #[cfg(all(target_os = "linux", feature = "webview"))]
        if let Some(worker) = self.worker_for(view.app.is_some()) {
            worker.send(Command::Remove(view.token));
        }
        if let Some(image) = view.image {
            self.retired.push(image);
        }
    }

    // Keeps a rendered document for the next node that asks for it, the least recent one going first.
    fn park(&mut self, id: Id) {
        let Some(view) = self.nodes.remove(&id) else {
            return;
        };
        // a page's HTML block (its data bridge in native_html) starts afresh, as in v0.38
        let document = view.props.native_html.is_none() && view.props.html.is_some();
        if view.app.is_some() || view.waiting || !document {
            return self.discard(view);
        }
        self.parked.push(view);
        if self.parked.len() > PARKED {
            let oldest = self.parked.remove(0);
            self.discard(oldest);
        }
    }

    pub(crate) fn retain(&mut self, tree: &Tree) {
        let gone: Vec<_> = self
            .nodes
            .iter()
            .filter(|(id, view)| {
                !tree
                    .nodes
                    .get(id)
                    .is_some_and(|node| view.same_content(&node.props))
            })
            .map(|(&id, _)| id)
            .collect();
        for id in gone {
            self.park(id);
        }
    }

    #[cfg(all(target_os = "linux", feature = "webview"))]
    fn worker_for(&self, app: bool) -> Option<&process::Worker> {
        if app {
            self.app_worker.as_ref()
        } else {
            self.worker.as_ref()
        }
    }

    /// Lays out a view at `scale` device pixels per logical one (app pages render at it).
    #[allow(clippy::too_many_arguments)]
    #[allow(
        clippy::float_cmp,
        reason = "scale is compared to the value it was last set from"
    )]
    pub(crate) fn layout(
        &mut self,
        id: Id,
        props: &Rc<Props>,
        dark: bool,
        width: u32,
        height: u32,
        scale: f32,
        cx: &mut App,
    ) {
        if let Some(view) = self.nodes.get_mut(&id) {
            let ready = !view.waiting
                || props
                    .native_html
                    .as_ref()
                    .or(props.html.as_ref())
                    .is_none_or(|html| scripts::pending(html).is_empty());
            // an app page follows its own theme
            if ready
                && !view.waiting
                && view.same_content(props)
                && (dark == view.dark || view.app.is_some())
            {
                if view.size != (width, height) || view.scale != scale {
                    view.size = (width, height);
                    view.scale = scale;
                    #[cfg(all(target_os = "linux", feature = "webview"))]
                    if let Some(worker) = if view.app.is_some() {
                        &self.app_worker
                    } else {
                        &self.worker
                    } {
                        worker.send(Command::Resize {
                            id: view.token,
                            width,
                            height,
                            scale,
                        });
                    }
                }
                view.props = props.clone();
                return;
            }
            if !ready && view.same_content(props) && dark == view.dark {
                return;
            }
            self.park(id);
        }
        if props.app_url.is_none()
            && let Some(at) = self.parked.iter().position(|v| {
                v.same_content(props) && v.dark == dark && v.size.0 == width && v.scale == scale
            })
        {
            let mut view = self.parked.remove(at);
            view.props = props.clone();
            if view.image.is_some() {
                view.first_paint.set(Some(Instant::now()));
            }
            if crate::perf::enabled() {
                crate::perf::mark(format_args!(
                    "webview_adopt node={id} token={} image={}",
                    view.token,
                    view.image.is_some()
                ));
            }
            if self.trace
                && let Some(image) = &view.image
            {
                let size = image.size(0);
                eprintln!(
                    "webview_frame node={id} size={}x{}",
                    size.width.0, size.height.0
                );
            }
            self.nodes.insert(id, view);
            // the picture it already has is painted on the next frame
            cx.refresh_windows();
            return;
        }
        self.next += 1;
        let token = self.next;
        if let Some(url) = props.app_url.clone() {
            if self.trace {
                eprintln!("webview_load node={id} token={token}");
            }
            self.load_app(id, token, url, props, dark, (width, height), scale, cx);
            return;
        }
        self.nodes.insert(
            id,
            View {
                token,
                props: props.clone(),
                dark,
                size: (width, height),
                scale,
                height,
                image: None,
                first_paint: Rc::new(std::cell::Cell::new(Some(Instant::now()))),
                app: None,
                waiting: false,
            },
        );
        let html = props.native_html.as_ref().or(props.html.as_ref());
        let missing = html.map(|html| scripts::pending(html)).unwrap_or_default();
        if !missing.is_empty() {
            if let Some(view) = self.nodes.get_mut(&id) {
                view.waiting = true;
            }
            cx.spawn(async move |cx| {
                scripts::fetch(missing).await;
                cx.update(gpui::App::refresh_windows);
            })
            .detach();
            return;
        }
        // traced once the document is sent: waiting for its scripts is not a load
        if self.trace {
            eprintln!("webview_load node={id} token={token}");
        }
        #[cfg(all(target_os = "linux", feature = "webview"))]
        if self.failure.is_none() {
            if self.worker.is_none() {
                let started = Instant::now();
                match process::Worker::start(self.events.clone(), false) {
                    Ok(worker) => self.worker = Some(worker),
                    Err(e) => self.failure = Some(e.to_string()),
                }
                if crate::perf::enabled() {
                    let ms = started.elapsed().as_secs_f64() * 1000.;
                    crate::perf::mark(format_args!("webview_spawn ms={ms:.2}"));
                }
            }
            if let Some(worker) = &self.worker {
                let html = html.map(|html| scripts::inline(html).unwrap_or_else(|| html.clone()));
                if crate::perf::enabled() {
                    let length = html.as_ref().map_or(0, String::len);
                    crate::perf::mark(format_args!(
                        "webview_load node={id} token={token} html={length} size={width}x{height}"
                    ));
                }
                worker.send(Command::Load {
                    id: token,
                    html,
                    src: props.src.clone(),
                    kind: props.webview_kind.clone(),
                    dark,
                    width,
                    height,
                });
            }
        }
        if let Some(error) = self.failure.clone() {
            self.report(token, error, cx);
        }
    }

    // Do not block the UI on its own receiver when mounting a large page.
    fn report(&self, token: Token, error: String, cx: &App) {
        let tx = self.events.clone();
        let event = Event::Update(token, Update::Error(error));
        cx.background_executor()
            .spawn(async move {
                let _ = tx.send(event).await;
            })
            .detach();
    }

    #[allow(
        clippy::too_many_arguments,
        clippy::needless_pass_by_value,
        reason = "tokens and props are moved into the view"
    )]
    fn load_app(
        &mut self,
        id: Id,
        token: Token,
        url: String,
        props: &Rc<Props>,
        dark: bool,
        (width, height): (u32, u32),
        scale: f32,
        cx: &mut App,
    ) {
        #[cfg(all(target_os = "linux", feature = "webview"))]
        if self.app_failure.is_none() && self.app_worker.is_none() {
            match process::Worker::start(self.events.clone(), true) {
                Ok(worker) => self.app_worker = Some(worker),
                Err(e) => self.app_failure = Some(e.to_string()),
            }
        }
        let scope = app::scope(&url, crate::data_host::base_url().as_deref());
        #[cfg(all(target_os = "linux", feature = "webview"))]
        let input = self
            .app_worker
            .as_ref()
            .filter(|_| scope.is_some())
            .map_or_else(AppInput::detached, |worker| {
                AppInput::new(worker.sender(), token, self.trace)
            });
        #[cfg(not(all(target_os = "linux", feature = "webview")))]
        let input = AppInput::detached();
        #[cfg(all(target_os = "linux", feature = "webview"))]
        if let (Some(worker), Some(scope)) = (&self.app_worker, &scope) {
            worker.send(Command::App {
                id: token,
                url: url.clone(),
                scope: scope.clone(),
                dark,
                width,
                height,
                scale,
            });
        }
        let error = match (&self.app_failure, &scope) {
            (Some(error), _) => Some(error.clone()),
            (None, None) => Some("Only Trame's own plugin pages can be embedded".into()),
            _ => None,
        };
        self.nodes.insert(
            id,
            View {
                token,
                props: props.clone(),
                dark,
                size: (width, height),
                scale,
                height,
                image: None,
                first_paint: Rc::new(std::cell::Cell::new(Some(Instant::now()))),
                app: Some(input),
                waiting: false,
            },
        );
        if let Some(error) = error {
            self.report(token, error, cx);
        }
    }

    /// The input handle of an app page.
    pub(crate) fn app(&self, id: Id) -> Option<AppInput> {
        self.nodes.get(&id)?.app.clone()
    }

    /// Sends a keystroke to a focused app page, with the host clipboard for a paste.
    pub(crate) fn keystroke(&self, id: Id, keystroke: &gpui::Keystroke, cx: &App) {
        if let Some(input) = self.nodes.get(&id).and_then(|v| v.app.as_ref()) {
            let paste = keys::pastes(keystroke)
                .then(|| cx.read_from_clipboard().and_then(|item| item.text()))
                .flatten();
            input.keystroke(keystroke, paste);
        }
    }

    #[cfg(all(target_os = "linux", feature = "webview"))]
    fn preview(&self, id: Id) -> Option<&View> {
        self.nodes.get(&id).filter(|view| view.app.is_none())
    }

    pub(crate) fn click(&self, id: Id, x: f32, y: f32) {
        #[cfg(all(target_os = "linux", feature = "webview"))]
        if let (Some(worker), Some(view)) = (&self.worker, self.preview(id)) {
            worker.send(Command::Click {
                id: view.token,
                x,
                y,
            });
        }
        #[cfg(not(all(target_os = "linux", feature = "webview")))]
        let _ = (self, id, x, y);
    }

    pub(crate) fn key(&self, id: Id, key: &str, shift: bool) -> bool {
        #[cfg(all(target_os = "linux", feature = "webview"))]
        if let (Some(worker), Some(view)) = (&self.worker, self.preview(id)) {
            if key.chars().count() == 1
                || matches!(
                    key,
                    "ArrowLeft"
                        | "ArrowRight"
                        | "ArrowUp"
                        | "ArrowDown"
                        | "Backspace"
                        | "Delete"
                        | "Enter"
                        | "Home"
                        | "End"
                        | "Escape"
                )
            {
                worker.send(Command::Key {
                    id: view.token,
                    key: key.to_owned(),
                    shift,
                });
                return true;
            }
        }
        #[cfg(not(all(target_os = "linux", feature = "webview")))]
        let _ = (self, id, key, shift);
        false
    }

    pub(crate) fn update(&mut self, event: Event, cx: &mut App) -> Vec<(Id, &'static CStr, Value)> {
        #[cfg(not(all(target_os = "linux", feature = "webview")))]
        let _ = cx;
        let (token, update) = match event {
            Event::Update(token, update) => (token, update),
            #[cfg(all(target_os = "linux", feature = "webview"))]
            Event::Closed(reason, app) => {
                if app {
                    self.app_failure = Some(reason.clone());
                    self.app_worker = None;
                } else {
                    self.failure = Some(reason.clone());
                    self.worker = None;
                    self.parked.clear();
                }
                return self
                    .nodes
                    .iter()
                    .filter(|(_, view)| view.app.is_some() == app)
                    .map(|(id, _)| (*id, c"onUnavailable", json!({"reason":reason})))
                    .collect();
            }
        };
        let found = self.nodes.iter_mut().find(|(_, v)| v.token == token);
        let (id, view, parked) = match found {
            Some((&id, view)) => (id, view, false),
            None => match self.parked.iter_mut().find(|v| v.token == token) {
                Some(view) => (0, view, true),
                None => return vec![],
            },
        };
        #[cfg(not(all(target_os = "linux", feature = "webview")))]
        let _ = view;
        // a parked view only keeps its picture and height current
        #[cfg(all(target_os = "linux", feature = "webview"))]
        if parked && !matches!(update, Update::Frame(_) | Update::Height(_)) {
            return vec![];
        }
        #[cfg(not(all(target_os = "linux", feature = "webview")))]
        let _ = parked;
        match update {
            #[cfg(all(target_os = "linux", feature = "webview"))]
            Update::Frame(image) => {
                if crate::perf::enabled() {
                    let size = image.size(0);
                    crate::perf::mark(format_args!(
                        "webview_frame node={id} token={token} size={}x{} first={}",
                        size.width.0,
                        size.height.0,
                        view.image.is_none()
                    ));
                }
                if self.trace && view.image.is_none() {
                    let size = image.size(0);
                    eprintln!(
                        "webview_frame node={id} size={}x{}",
                        size.width.0, size.height.0
                    );
                }
                if let Some(old) = view.image.replace(image) {
                    cx.drop_image(old, None);
                }
                vec![]
            }
            #[cfg(all(target_os = "linux", feature = "webview"))]
            Update::Height(height) => {
                if crate::perf::enabled() {
                    crate::perf::mark(format_args!(
                        "webview_height node={id} token={token} height={height}"
                    ));
                }
                view.height = height;
                vec![]
            }
            #[cfg(all(target_os = "linux", feature = "webview"))]
            Update::Message(message) => {
                vec![(id, c"onMessage", json!({"message":message}))]
            }
            #[cfg(all(target_os = "linux", feature = "webview"))]
            Update::Location(url) => vec![(id, c"onLocation", json!({"url":url}))],
            #[cfg(all(target_os = "linux", feature = "webview"))]
            Update::Cursor(cursor) => {
                if let Some(input) = &view.app {
                    input.set_cursor(&cursor);
                }
                vec![]
            }
            #[cfg(all(target_os = "linux", feature = "webview"))]
            Update::Open(url) => {
                if url.starts_with("http://") || url.starts_with("https://") {
                    cx.open_url(&url);
                }
                vec![]
            }
            #[cfg(all(target_os = "linux", feature = "webview"))]
            Update::Clipboard(text) => {
                cx.write_to_clipboard(gpui::ClipboardItem::new_string(text));
                vec![]
            }
            #[cfg(all(target_os = "linux", feature = "webview"))]
            Update::Answered {
                seq,
                helper_ms,
                read,
            } => {
                if let Some(input) = &view.app {
                    input.answered(seq, helper_ms, read);
                }
                vec![]
            }
            Update::Error(reason) => vec![(id, c"onUnavailable", json!({"reason":reason}))],
        }
    }

    pub(crate) fn open_browser(&mut self, url: &str, cx: &App) -> anyhow::Result<()> {
        let parsed = url::Url::parse(url)?;
        match parsed.scheme() {
            "http" | "https" => cx.open_url(parsed.as_str()),
            "data" => {
                let html = document::decode_html(url)?;
                let mut file = tempfile::Builder::new()
                    .prefix("trame-preview-")
                    .suffix(".html")
                    .tempfile()?;
                let escaped = html
                    .replace('&', "&amp;")
                    .replace('"', "&quot;")
                    .replace('<', "&lt;")
                    .replace('>', "&gt;");
                write!(
                    file,
                    r#"<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src 'self' about:; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'"><title>Trame preview</title><style>body{{margin:0}}iframe{{border:0;width:100%;height:100vh}}</style><iframe sandbox srcdoc="{escaped}"></iframe>"#
                )?;
                let url = url::Url::from_file_path(file.path())
                    .map_err(|()| anyhow::anyhow!("Invalid preview path"))?;
                cx.open_url(url.as_str());
                self.browser_files.push(file);
            }
            _ => anyhow::bail!("Unsupported preview URL"),
        }
        Ok(())
    }
}
