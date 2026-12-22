use super::Host;
use crate::{
    bridge::{Id, Kind},
    data_host,
    engine::Turn,
    terminal::{Terminal, TerminalCallbacks, transport::Update},
};
use futures_util::StreamExt;
use gpui::{App, Context, Entity, FocusHandle, Task, WeakEntity};
use serde_json::{Value, json};
use std::{cell::Cell, collections::HashMap, ffi::CStr, rc::Rc};

pub(super) type Mounted = HashMap<Id, Pane>;

// mouse reporting, focus reports and the cursor off: selection and scrolling work on a frozen screen
const FROZEN_MODES: &[u8] =
    b"\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l\x1b[?1015l\x1b[?1004l\x1b[?25l";

pub(super) struct Pane {
    term_id: Rc<str>,
    // the node showing it: a shell moved to another window keeps its pane under a new node
    node: Rc<Cell<Id>>,
    pub view: Entity<Terminal>,
    pub focus: FocusHandle,
    _listen: Task<()>,
}

#[derive(Clone)]
struct TerminalEvents {
    host: WeakEntity<Host>,
    id: Rc<Cell<Id>>,
    attachment: Rc<str>,
}

impl TerminalEvents {
    fn dispatch(&self, name: &'static CStr, payload: Value, cx: &mut App) {
        let Self {
            host,
            id,
            attachment,
        } = self.clone();
        cx.defer(move |cx| {
            let id = id.get();
            let _ = host.update(cx, |host, cx| {
                let mounted = host.terminals.get(&id);
                let requested = host
                    .engine
                    .tree()
                    .nodes
                    .get(&id)
                    .and_then(|node| node.props.terminal_id.as_deref());
                // Events deferred by a superseded pane belong to its original attachment.
                if mounted.is_some_and(|pane| Rc::ptr_eq(&pane.term_id, &attachment))
                    && requested == Some(&*attachment)
                {
                    host.turn(Turn::Event(id, name, &payload.to_string()), cx);
                }
            });
        });
    }
}

impl Pane {
    fn new(
        id: Id,
        term_id: &str,
        focus: FocusHandle,
        cx: &mut Context<Host>,
    ) -> Result<Self, String> {
        let (attachment, output) = data_host::terminal(term_id)?;
        let term_id = Rc::<str>::from(term_id);
        let node = Rc::new(Cell::new(id));
        let events = TerminalEvents {
            host: cx.weak_entity(),
            id: node.clone(),
            attachment: term_id.clone(),
        };
        let keyboard = attachment.input.clone();
        let callbacks = callbacks(
            &events,
            Box::new(move |bytes| {
                if let Some(input) = keyboard.borrow().as_ref() {
                    let _ = input.send(bytes);
                }
            }),
            Box::new(move |cols, rows| attachment.resize(cols, rows)),
        );
        let view = Terminal::new(cx, focus.clone(), callbacks);
        let weak_view = view.downgrade();
        let listen = cx.spawn(async move |_, cx| {
            let mut batches = Box::pin(output.ready_chunks(64));
            let mut pending = Vec::new();
            while let Some(batch) = batches.next().await {
                let result = weak_view.update(cx, |view, cx| {
                    for update in batch {
                        if !matches!(&update, Update::Bytes(_)) && !pending.is_empty() {
                            view.output(&pending, cx);
                            pending.clear();
                        }
                        match update {
                            Update::Bytes(output) => pending.extend_from_slice(&output.bytes),
                            Update::Reset { skipped } => {
                                view.reset(cx);
                                if skipped != 0 {
                                    events.dispatch(c"onReplayGap", json!({"bytes":skipped}), cx);
                                }
                            }
                            Update::Connection(state) => {
                                events.dispatch(c"onConnection", json!({"state":state}), cx);
                            }
                            Update::Exit(code) => {
                                events.dispatch(c"onExit", json!({"code":code}), cx);
                            }
                            Update::Sleep(sleep) => {
                                if sleep.is_some() {
                                    // the stopped agent's mouse modes and cursor: off on its frozen screen
                                    view.output(FROZEN_MODES, cx);
                                }
                                let since = sleep.and_then(|s| s.since);
                                events.dispatch(
                                    c"onSleep",
                                    json!({"asleep":sleep.is_some(),"since":since}),
                                    cx,
                                );
                            }
                        }
                    }
                    if !pending.is_empty() {
                        view.output(&pending, cx);
                        pending.clear();
                    }
                });
                if result.is_err() {
                    break;
                }
            }
        });
        Ok(Self {
            term_id,
            node,
            view,
            focus,
            _listen: listen,
        })
    }

    /// A read-only terminal for a `replay` text: no shell behind it, so keys go nowhere.
    fn replay(id: Id, term_id: &str, focus: FocusHandle, cx: &mut Context<Host>) -> Self {
        let term_id = Rc::<str>::from(term_id);
        let node = Rc::new(Cell::new(id));
        let events = TerminalEvents {
            host: cx.weak_entity(),
            id: node.clone(),
            attachment: term_id.clone(),
        };
        let callbacks = callbacks(&events, Box::new(|_| {}), Box::new(|_, _| {}));
        Self {
            term_id,
            node,
            view: Terminal::new(cx, focus.clone(), callbacks),
            focus,
            _listen: Task::ready(()),
        }
    }
}

// what a terminal tells React: its title, links clicked and hovered, and selections
fn callbacks(
    events: &TerminalEvents,
    input: Box<dyn Fn(Vec<u8>)>,
    resize: Box<dyn Fn(u16, u16)>,
) -> TerminalCallbacks {
    let title = events.clone();
    let link = events.clone();
    let image = events.clone();
    let hover = events.clone();
    let selection = events.clone();
    TerminalCallbacks {
        input,
        resize,
        title: Box::new(move |value, cx| title.dispatch(c"onTitle", json!({"title":value}), cx)),
        link: Box::new(move |url, cx| link.dispatch(c"onLink", json!({"url":url}), cx)),
        image: Box::new(move |path, cx| image.dispatch(c"onImage", json!({"path":path}), cx)),
        hover: Box::new(move |link, cx| {
            let payload = link.map_or(
                json!({}),
                |l| json!({"url": l.url, "image": l.image, "x": l.x, "y": l.y}),
            );
            hover.dispatch(c"onLinkHover", payload, cx);
        }),
        selection: Box::new(move |end, cx| {
            let payload = end.map_or(json!({}), |e| json!({"x": e.x, "y": e.y, "paste": e.paste}));
            selection.dispatch(c"onSelection", payload, cx);
        }),
    }
}

impl Host {
    pub(super) fn sync_terminals(&mut self, dark: bool, cx: &mut Context<Self>) {
        let tree = self.engine.tree();
        // a shell unmounted and mounted again in one commit (another window, another dock) keeps its pane
        let mut moving: HashMap<Rc<str>, Pane> = HashMap::new();
        for id in self.terminals.keys().copied().collect::<Vec<_>>() {
            let shown = tree
                .nodes
                .get(&id)
                .and_then(|n| n.props.terminal_id.as_deref());
            if shown != Some(self.terminals[&id].term_id.as_ref()) {
                let pane = self.terminals.remove(&id).expect("listed pane");
                moving.insert(pane.term_id.clone(), pane);
            }
        }
        if !moving.is_empty() {
            for (&id, node) in &tree.nodes {
                if node.kind == Kind::Terminal
                    && !self.terminals.contains_key(&id)
                    && let Some(pane) = node
                        .props
                        .terminal_id
                        .as_deref()
                        .and_then(|t| moving.remove(t))
                {
                    pane.node.set(id);
                    if let Some(handle) = self.focus.handles.get_mut(&id) {
                        *handle = pane.focus.clone();
                    }
                    self.terminals.insert(id, pane);
                }
            }
        }
        for id in self.focus.terminals.clone() {
            let node = &tree.nodes[&id];
            debug_assert_eq!(node.kind, Kind::Terminal);
            let Some(term_id) = node.props.terminal_id.as_deref() else {
                continue;
            };
            if !self.terminals.contains_key(&id) {
                let Some(focus) = self.focus.handles.get(&id).cloned() else {
                    continue;
                };
                if node.props.visible == Some(false) {
                    continue;
                }
                let pane = match node.props.replay {
                    Some(_) => Ok(Pane::replay(id, term_id, focus, cx)),
                    None => Pane::new(id, term_id, focus, cx),
                };
                match pane {
                    Ok(pane) => {
                        self.terminals.insert(id, pane);
                    }
                    Err(error) => {
                        eprintln!("Open terminal: {error}");
                        continue;
                    }
                }
            }
            self.terminals[&id].view.update(cx, |view, cx| {
                view.set_key_bindings(node.props.key_bindings.as_deref());
                view.set_click_links(node.props.click_links);
                view.configure(
                    node.props.font_size.unwrap_or(13.),
                    node.props.glyph_hinting.as_deref(),
                    node.props.glyph_contrast,
                    node.props.theme.as_ref(),
                    dark,
                    cx,
                );
                if let Some(text) = node.props.replay.as_deref() {
                    view.show_replay(text, cx);
                }
            });
        }
    }
}
