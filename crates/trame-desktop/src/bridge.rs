use serde::{
    Deserialize, Deserializer,
    de::{Error, IgnoredAny, SeqAccess, Visitor},
};
use serde_json::Value;
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    fmt,
    rc::Rc,
};

pub(crate) type Id = u64;
pub(crate) const ROOT: Id = 0;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Kind {
    Div,
    Span,
    Button,
    Input,
    Textarea,
    RichText,
    Range,
    File,
    Terminal,
    Img,
    Svg,
    Canvas,
    Webview,
    Portal,
    Window,
    #[serde(rename = "#text")]
    Text,
}

impl Kind {
    pub(crate) fn is_input(self) -> bool {
        matches!(self, Self::Input | Self::Textarea | Self::RichText)
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EditorSpan {
    pub start: usize,
    pub end: usize,
    pub color: Option<String>,
    pub background_color: Option<String>,
    #[serde(default)]
    pub bold: bool,
    #[serde(default)]
    pub italic: bool,
    #[serde(default)]
    pub strike: bool,
    #[serde(default)]
    pub underline: bool,
    #[serde(default)]
    pub mono: bool,
    pub chip: Option<String>,
}

#[derive(Default, Debug, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Props {
    pub id: Option<String>,
    pub title: Option<Value>,
    pub class_name: Option<String>,
    pub system_theme: bool,
    pub role: Option<String>,
    pub ui_scale: Option<f32>,
    pub style: Option<Value>,
    #[serde(rename = "type")]
    pub input_type: Option<String>,
    pub value: Option<String>,
    pub default_value: Option<String>,
    pub min: Option<Value>,
    pub max: Option<Value>,
    pub step: Option<Value>,
    pub accept: Option<String>,
    pub multiple: bool,
    pub placeholder: Option<String>,
    pub spans: Vec<EditorSpan>,
    // further carets and selections of a code editor, as UTF-16 offsets
    pub extra_selections: Vec<(usize, usize)>,
    pub disabled: bool,
    pub auto_focus: bool,
    pub terminal_id: Option<String>,
    // a read-only terminal showing this ANSI text instead of a shell
    pub replay: Option<String>,
    pub visible: Option<bool>,
    pub font_size: Option<f32>,
    pub glyph_hinting: Option<String>,
    pub glyph_contrast: bool,
    pub key_bindings: Option<String>,
    // a link opens on a plain click even while a program takes the mouse
    pub click_links: bool,
    pub theme: Option<Value>,
    pub tab_index: Option<i32>,
    pub measure: bool,
    pub on_scroll: bool,
    // find in this box: the text sought, which match is current, and whether it hears the count
    pub find_query: Option<String>,
    pub find_current: Option<usize>,
    pub on_find: bool,
    pub virtual_row_height: Option<f32>,
    pub draggable: bool,
    pub drag_preview: Option<String>,
    pub on_drag_start: bool,
    pub on_drag_over: bool,
    pub on_drag_enter: bool,
    pub on_drag_leave: bool,
    pub on_drop: bool,
    pub on_drag_end: bool,
    pub on_context_menu: bool,
    pub html: Option<String>,
    pub native_html: Option<String>,
    pub webview_kind: Option<String>,
    pub webview_height: Option<Value>,
    pub app_url: Option<String>,
    pub src: Option<String>,
    pub alt: Option<String>,
    pub width: Option<f32>,
    pub height: Option<f32>,
    pub icon: Option<crate::renderer::media::SvgIcon>,
    pub badge: Option<crate::renderer::window_icon::Badge>,
    pub draw: Vec<crate::renderer::canvas::Shape>,
    pub on_click: bool,
    pub on_double_click: bool,
    pub on_mouse_down: bool,
    pub on_mouse_down_capture: bool,
    pub on_mouse_up: bool,
    pub on_mouse_enter: bool,
    pub on_mouse_leave: bool,
    pub on_mouse_move: bool,
    pub on_wheel: bool,
    pub on_key_up: bool,
    pub on_paste: bool,
    pub on_close: bool,
    pub on_selection: bool,
}

impl Props {
    pub(crate) fn hidden(&self) -> bool {
        self.style
            .as_ref()
            .and_then(|s| s.get("display"))
            .and_then(Value::as_str)
            == Some("none")
            || self
                .class_name
                .as_deref()
                .is_some_and(|s| s.split_ascii_whitespace().any(|c| c == "hidden"))
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "name", rename_all = "camelCase")]
pub(crate) enum Command {
    Focus,
    Blur,
    SetSelectionRange {
        start: usize,
        end: usize,
        direction: Option<SelectionDirection>,
    },
    SetCaretAtPoint {
        x: f32,
        y: f32,
    },
    SetCaretOnLine {
        x: f32,
        edge: LineEdge,
    },
    OpenBrowser {
        url: String,
    },
    ScrollTo {
        left: Option<f32>,
        top: Option<f32>,
    },
    ScrollIntoView,
    TerminalReconnect,
    TerminalPreference {
        key: String,
        value: String,
    },
    ClipboardRead {
        request: u64,
    },
    ClipboardWrite {
        request: u64,
        text: String,
    },
    Click,
    #[serde(rename_all = "camelCase")]
    ResizeImage {
        request: u64,
        data: String,
        max_side: u32,
        #[serde(rename = "type")]
        mime: String,
        quality: Option<f32>,
    },
    /// Rasterizes an image or SVG to a square PNG and asks where to save it.
    #[serde(rename_all = "camelCase")]
    SaveImage {
        request: u64,
        data: String,
        #[serde(rename = "type")]
        mime: String,
        size: u32,
        file_name: String,
    },
    /// Asks where to save raw UTF-8 text (e.g. an exported config JSON) and writes it.
    #[serde(rename_all = "camelCase")]
    SaveFile {
        request: u64,
        data: String,
        file_name: String,
    },
    Activate,
    /// Recreates the JS engine and re-renders; the backend and the shells stay up.
    Reload,
    TerminalSelection {
        reply: bool,
    },
    /// Pastes the clipboard into a terminal, as Ctrl+Shift+V does.
    TerminalPaste,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum SelectionDirection {
    None,
    Forward,
    Backward,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum LineEdge {
    First,
    Last,
}

enum Op {
    Command(Id, Command),
    PreventDefault,
    Create(Id, Kind),
    Append(Id, Id),
    Insert(Id, Id, Id),
    Remove(Id, Id),
    SetProps(Id, Rc<Props>),
    SetText(Id, String),
}

impl<'de> Deserialize<'de> for Op {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct Row;
        impl<'de> Visitor<'de> for Row {
            type Value = Op;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("an array starting with a renderer opcode")
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Op, A::Error> {
                fn arg<'de, T: Deserialize<'de>, A: SeqAccess<'de>>(
                    seq: &mut A,
                ) -> Result<T, A::Error> {
                    seq.next_element()?
                        .ok_or_else(|| A::Error::custom("missing op argument"))
                }
                let name: &str = arg(&mut seq)?;
                let id = arg(&mut seq)?;
                let op = match name {
                    "command" => Op::Command(id, arg(&mut seq)?),
                    "preventDefault" => Op::PreventDefault,
                    "create" => Op::Create(id, arg(&mut seq)?),
                    "append" => Op::Append(id, arg(&mut seq)?),
                    "insert" => Op::Insert(id, arg(&mut seq)?, arg(&mut seq)?),
                    "remove" => Op::Remove(id, arg(&mut seq)?),
                    "setProps" => Op::SetProps(id, Rc::new(arg(&mut seq)?)),
                    "setText" => Op::SetText(id, arg(&mut seq)?),
                    _ => return Err(A::Error::custom(format!("unknown op {name}"))),
                };
                if seq.next_element::<IgnoredAny>()?.is_some() {
                    return Err(A::Error::custom(format!("extra argument for {name}")));
                }
                Ok(op)
            }
        }
        d.deserialize_seq(Row)
    }
}

#[derive(Clone, Debug)]
pub(crate) struct Node {
    pub kind: Kind,
    pub(crate) parent: Option<Id>,
    pub children: Vec<Id>,
    pub props: Rc<Props>,
    pub text: String,
}
impl Node {
    fn new(kind: Kind) -> Self {
        Self {
            kind,
            parent: None,
            children: Vec::new(),
            props: Rc::default(),
            text: String::new(),
        }
    }
}

pub(crate) struct Tree {
    pub nodes: HashMap<Id, Node>,
    pub windows: BTreeSet<Id>,
    pub revision: u64,
    pub focus_revision: u64,
    /// Ops applied so far, for `TRAME_DESKTOP_TRACE_PERF`.
    pub ops: usize,
    /// Nodes whose props, text or children changed since the host last took them.
    pub touched: std::cell::RefCell<Vec<Id>>,
    pub commands: std::cell::RefCell<Vec<(Id, Command)>>,
    pub prevented: std::cell::Cell<bool>,
}

impl Default for Tree {
    fn default() -> Self {
        Self {
            nodes: HashMap::from([(ROOT, Node::new(Kind::Div))]),
            windows: BTreeSet::new(),
            revision: 0,
            focus_revision: 0,
            ops: 0,
            touched: std::cell::RefCell::default(),
            commands: std::cell::RefCell::default(),
            prevented: std::cell::Cell::default(),
        }
    }
}

// Stage touched nodes so a malformed commit leaves the mounted tree intact.
struct Batch<'a> {
    tree: &'a mut Tree,
    edits: HashMap<Id, Node>,
    detached: HashSet<Id>,
}

impl Tree {
    pub(crate) fn parent(&self, id: Id) -> Option<Id> {
        self.nodes.get(&id)?.parent
    }

    /// The `window` node `id` shows in, else the main window's root.
    pub(crate) fn window_of(&self, mut id: Id) -> Id {
        while let Some(node) = self.nodes.get(&id) {
            if node.kind == Kind::Window {
                return id;
            }
            match node.parent {
                Some(parent) => id = parent,
                None => break,
            }
        }
        ROOT
    }

    pub(crate) fn commit(&mut self, bytes: &[u8]) -> Result<(), String> {
        let ops: Vec<Op> = serde_json::from_slice(bytes).map_err(|e| e.to_string())?;
        self.ops += ops.len();
        let mut batch = Batch {
            tree: self,
            edits: HashMap::new(),
            detached: HashSet::new(),
        };
        let mut commands = Vec::new();
        let mut prevented = false;
        let mut focus_changed = false;
        let mut windows = Vec::new();
        // React also flushes empty commits whose layout effects need a fresh frame.
        let mut tree_commit = ops.is_empty();
        let mut touched = Vec::new();
        for (index, op) in ops.into_iter().enumerate() {
            match op {
                Op::SetProps(id, _) | Op::SetText(id, _) | Op::Remove(id, _) => touched.push(id),
                Op::Append(parent, child) | Op::Insert(parent, child, _) => {
                    touched.extend([parent, child]);
                }
                _ => {}
            }
            match op {
                Op::Command(id, command) => {
                    commands.push((id, command));
                    continue;
                }
                Op::PreventDefault => {
                    prevented = true;
                    continue;
                }
                Op::SetProps(id, ref props) => {
                    let old = &batch.node(id)?.props;
                    focus_changed |= old.disabled != props.disabled
                        || old.tab_index != props.tab_index
                        || old.hidden() != props.hidden();
                }
                Op::SetText(..) => {}
                Op::Create(id, Kind::Window) => {
                    windows.push(id);
                    focus_changed = true;
                }
                _ => focus_changed = true,
            }
            tree_commit = true;
            batch
                .apply(op)
                .map_err(|e| format!("renderer op {index}: {e}"))?;
        }
        if focus_changed {
            batch.tree.focus_revision += 1;
        }
        batch.tree.nodes.extend(batch.edits);
        batch.tree.windows.extend(windows);
        let mut garbage: Vec<_> = batch.detached.into_iter().collect();
        while let Some(id) = garbage.pop() {
            if let Some(node) = batch.tree.nodes.remove(&id) {
                if node.kind == Kind::Window {
                    batch.tree.windows.remove(&id);
                }
                garbage.extend(node.children);
            }
        }
        batch.tree.commands.get_mut().extend(commands);
        batch.tree.touched.get_mut().extend(touched);
        if prevented {
            batch.tree.prevented.set(true);
        }
        if tree_commit {
            batch.tree.revision += 1;
        }
        Ok(())
    }
}

impl Batch<'_> {
    fn node(&self, id: Id) -> Result<&Node, String> {
        self.edits
            .get(&id)
            .or_else(|| self.tree.nodes.get(&id))
            .ok_or_else(|| format!("unknown node {id}"))
    }
    fn edit(&mut self, id: Id) -> Result<&mut Node, String> {
        use std::collections::hash_map::Entry;
        Ok(match self.edits.entry(id) {
            Entry::Occupied(entry) => entry.into_mut(),
            Entry::Vacant(entry) => entry.insert(
                self.tree
                    .nodes
                    .get(&id)
                    .ok_or_else(|| format!("unknown node {id}"))?
                    .clone(),
            ),
        })
    }
    fn attach(&mut self, parent: Id, child: Id, before: Option<Id>) -> Result<(), String> {
        if self.node(parent)?.kind == Kind::Text || child == ROOT {
            return Err("invalid attachment".into());
        }
        if let Some(before) = before {
            if self.node(before)?.parent != Some(parent) {
                return Err("invalid insertion sibling".into());
            }
            if before == child {
                return Ok(());
            }
        }
        let mut ancestor = Some(parent);
        while let Some(id) = ancestor {
            if id == child {
                return Err("attachment cycle".into());
            }
            ancestor = self.node(id)?.parent;
        }
        if let Some(old) = self.node(child)?.parent {
            self.edit(old)?.children.retain(|id| *id != child);
        }
        let siblings = &mut self.edit(parent)?.children;
        if let Some(before) = before {
            let slot = siblings
                .iter()
                .position(|id| *id == before)
                .ok_or("missing insertion sibling")?;
            siblings.insert(slot, child);
        } else {
            siblings.push(child);
        }
        self.edit(child)?.parent = Some(parent);
        self.detached.remove(&child);
        Ok(())
    }
    fn apply(&mut self, op: Op) -> Result<(), String> {
        match op {
            Op::Command(..) | Op::PreventDefault => unreachable!("commands are staged separately"),
            Op::Create(id, kind) => {
                if self.node(id).is_ok() || id > (1 << 53) - 1 {
                    return Err(format!("invalid or duplicate id {id}"));
                }
                self.edits.insert(id, Node::new(kind));
                self.detached.insert(id);
            }
            Op::Append(parent, child) => self.attach(parent, child, None)?,
            Op::Insert(parent, child, before) => self.attach(parent, child, Some(before))?,
            Op::Remove(parent, child) => {
                if self.node(child)?.parent != Some(parent) {
                    return Err("remove from wrong parent".into());
                }
                self.edit(parent)?.children.retain(|id| *id != child);
                self.edit(child)?.parent = None;
                self.detached.insert(child);
            }
            Op::SetProps(id, props) => {
                if props.style.as_ref().is_some_and(|s| !s.is_object()) {
                    return Err("style must be an object".into());
                }
                self.edit(id)?.props = props;
            }
            Op::SetText(id, value) => {
                let node = self.edit(id)?;
                if node.kind != Kind::Text {
                    return Err("setText requires a text node".into());
                }
                node.text = value;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const MOUNT: &[u8] = br##"[["create",1,"div"],["create",2,"#text"],["setText",2,"one"],["append",1,2],["append",0,1]]"##;

    #[test]
    fn reorder_move_and_collect() {
        let mut tree = Tree::default();
        tree.commit(MOUNT).unwrap();
        tree.commit(br#"[["create",3,"button"],["setProps",3,{"className":"flex","onClick":true}],["insert",0,3,1],["append",3,2],["remove",0,1]]"#).unwrap();
        assert_eq!(tree.nodes[&0].children, [3]);
        assert_eq!(tree.nodes[&3].children, [2]);
        assert!(tree.nodes[&3].props.on_click);
        assert_eq!(tree.nodes[&2].text, "one");
        assert!(!tree.nodes.contains_key(&1));
        tree.commit(br#"[["remove",0,3],["append",0,3]]"#).unwrap();
        tree.commit(br#"[["remove",0,3]]"#).unwrap();
        assert_eq!(tree.nodes.len(), 1);
    }

    #[test]
    fn windows_follow_their_mounted_nodes() {
        let mut tree = Tree::default();
        tree.commit(br#"[["create",1,"div"],["create",2,"window"],["create",3,"button"],["append",2,3],["append",1,2],["append",0,1]]"#).unwrap();
        assert_eq!(tree.windows.iter().copied().collect::<Vec<_>>(), [2]);
        assert_eq!(
            [tree.window_of(3), tree.window_of(2), tree.window_of(1)],
            [2, 2, ROOT]
        );
        // a failed commit opens no window
        assert!(
            tree.commit(br#"[["create",4,"window"],["append",99,4]]"#)
                .is_err()
        );
        assert!(!tree.windows.contains(&4));
        tree.commit(br#"[["remove",0,1]]"#).unwrap();
        assert!(tree.windows.is_empty());
    }

    #[test]
    fn bad_commit_preserves_mounted_tree() {
        for invalid in [
            r#"["setText",2,5]"#,
            r#"["append",2,1]"#,
            r#"["append",1,1]"#,
            r#"["remove",0,2]"#,
            r#"["insert",0,1,2]"#,
            r#"["setText",1,"x"]"#,
            r#"["create",1,"button"]"#,
            r#"["create",3,"iframe"]"#,
            r#"["append",0,99]"#,
            r#"["remove",0]"#,
            r#"["append",0,2,3]"#,
            r#"["unknown",1]"#,
            r#"["create",1.5,"span"]"#,
        ] {
            let mut tree = Tree::default();
            tree.commit(MOUNT).unwrap();
            let ops = format!(r#"[["setText",2,"changed"],{invalid}]"#);
            assert!(tree.commit(ops.as_bytes()).is_err(), "{invalid}");
            assert_eq!(tree.revision, 1);
            assert_eq!(tree.nodes[&2].text, "one");
            assert_eq!(tree.nodes[&1].children, [2]);
        }
    }
}
