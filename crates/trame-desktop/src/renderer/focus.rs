use super::{
    Host,
    input::{CaretTarget, Input},
    style::StyleState,
};
use crate::{
    bridge::{Command, Id, Kind, ROOT, Tree},
    engine::Turn,
};
use gpui::{
    ClipboardItem, Context, Entity, FocusHandle, KeyDownEvent, KeyUpEvent, Window, point, px,
};
use serde_json::json;
use std::collections::HashMap;

#[derive(Default)]
pub(super) struct Focus {
    pub handles: HashMap<Id, FocusHandle>,
    pub editors: HashMap<Id, Entity<Input>>,
    pub inputs: Vec<Id>,
    pub terminals: Vec<Id>,
    pub keyboard: bool,
    revision: Option<u64>,
}

// a window's focusables; a `<window>` inside it is a window of its own
fn focusables(tree: &Tree, root: Id, inputs: &mut Vec<Id>) -> Vec<(Id, i32)> {
    let mut pending = vec![root];
    let mut result = Vec::new();
    while let Some(id) = pending.pop() {
        let node = &tree.nodes[&id];
        if node.kind.is_input() {
            inputs.push(id);
        }
        if node.props.hidden() || node.kind == Kind::Window && id != root {
            continue;
        }
        let intrinsic = node.kind.is_input()
            || matches!(
                node.kind,
                Kind::Button | Kind::Webview | Kind::Terminal | Kind::Range | Kind::File
            );
        if !node.props.disabled && (intrinsic || node.props.tab_index.is_some()) {
            result.push((id, node.props.tab_index.unwrap_or(0)));
        }
        pending.extend(node.children.iter().rev());
    }
    result
}

fn tab_order(mut entries: Vec<(Id, i32)>) -> Vec<Id> {
    entries.retain(|(_, index)| *index >= 0);
    entries.sort_by_key(|(_, index)| (*index == 0, *index));
    entries.into_iter().map(|(id, _)| id).collect()
}

impl Focus {
    fn detect(&self, window: &Window) -> Option<Id> {
        self.handles
            .iter()
            .find_map(|(id, handle)| handle.is_focused(window).then_some(*id))
    }
}

impl Host {
    pub(super) fn prepare_focus(&mut self, root: Id, window: &mut Window, cx: &mut Context<Self>) {
        let tree = self.engine.tree();
        if self.focus.revision != Some(tree.focus_revision) {
            self.focus.revision = Some(tree.focus_revision);
            self.focus.inputs.clear();
            let mut handles = HashMap::new();
            let mut terminals = Vec::new();
            for (&surface_root, surface) in &mut self.surfaces {
                if !tree.nodes.contains_key(&surface_root) {
                    continue;
                }
                let entries = focusables(tree, surface_root, &mut self.focus.inputs);
                terminals.extend(
                    entries.iter().filter_map(|&(id, _)| {
                        (tree.nodes[&id].kind == Kind::Terminal).then_some(id)
                    }),
                );
                for &(id, _) in &entries {
                    let handle = self.focus.handles.remove(&id).unwrap_or_else(|| {
                        if tree.nodes[&id].props.auto_focus && surface.autofocus.is_none() {
                            surface.autofocus = Some(id);
                        }
                        self.terminals
                            .get(&id)
                            .map(|pane| pane.focus.clone())
                            .unwrap_or_else(|| cx.focus_handle())
                    });
                    handles.insert(id, handle);
                }
                surface.order = tab_order(entries);
            }
            self.focus.terminals = terminals;
            self.focus.handles = handles;
            self.focus
                .editors
                .retain(|id, _| tree.nodes.contains_key(id));
        }
        let Some(surface) = self.surfaces.get_mut(&root) else {
            return;
        };
        if let Some(handle) = surface
            .autofocus
            .take()
            .and_then(|id| self.focus.handles.get(&id))
        {
            window.focus(handle, cx);
        }
        if self.focus.detect(window).is_none() && !surface.focus_root.is_focused(window) {
            window.focus(&surface.focus_root, cx);
        }
        self.focus_changed(root, window, cx);
    }

    fn focus_changed(&mut self, root: Id, window: &Window, cx: &mut Context<Self>) {
        let next = self.focus.detect(window);
        let Some(surface) = self.surfaces.get_mut(&root) else {
            return;
        };
        if next == surface.current {
            return;
        }
        let previous = std::mem::replace(&mut surface.current, next);
        if self.trace_xtest {
            // the focused element's id or title, for the headless capture scripts
            let props = next
                .and_then(|id| self.engine.tree().nodes.get(&id))
                .map(|node| &node.props);
            let name = props.and_then(|props| {
                props
                    .id
                    .as_deref()
                    .or_else(|| props.title.as_ref()?.as_str())
            });
            eprintln!("trame_focus={}", name.unwrap_or(""));
        }
        // a region is rebuilt only for an input (its editor joins at a build) or a node styled by focus
        for id in [previous, next].into_iter().flatten() {
            let Some(node) = self.engine.tree().nodes.get(&id) else {
                continue;
            };
            let style = self.styles.resolve(
                node.props.class_name.as_deref(),
                node.props.style.as_ref(),
                StyleState::default(),
            );
            if node.kind.is_input() || style.reacts_to_focus(self.focus.keyboard) {
                self.regions.mark(self.engine.tree(), id);
            }
        }
        if let Some(id) = previous {
            self.turn(Turn::Event(id, c"onBlur", "{}"), cx);
        }
        if let Some(id) = next {
            self.turn(Turn::Event(id, c"onFocus", "{}"), cx);
        }
        cx.notify();
    }

    pub(super) fn commands(&mut self, root: Id, window: &mut Window, cx: &mut Context<Self>) {
        let commands = self.engine.tree().commands.take();
        let mut elsewhere = Vec::new();
        for (id, command) in commands {
            // focus and caret commands run in the window that shows their node
            let tree = self.engine.tree();
            let windowed = matches!(
                command,
                Command::Focus
                    | Command::Blur
                    | Command::SetSelectionRange { .. }
                    | Command::SetCaretAtPoint { .. }
                    | Command::SetCaretOnLine { .. }
                    | Command::TerminalSelection { .. }
                    | Command::TerminalPaste
            );
            let owner = tree.window_of(id);
            if windowed && tree.nodes.contains_key(&id) && owner != root {
                if self
                    .surfaces
                    .get(&owner)
                    .is_some_and(super::windows::Surface::is_open)
                {
                    elsewhere.push((id, command));
                }
                continue;
            }
            match command {
                Command::OpenBrowser { url } => {
                    if let Err(e) = self.webviews.open_browser(&url, cx) {
                        eprintln!("Could not open webview preview: {e}");
                    }
                }
                Command::Focus => {
                    if let Some(handle) = self.focus.handles.get(&id) {
                        window.focus(handle, cx);
                    }
                }
                Command::Blur => {
                    if self
                        .focus
                        .handles
                        .get(&id)
                        .is_some_and(|h| h.is_focused(window))
                        && let Some(surface) = self.surfaces.get(&root)
                    {
                        window.focus(&surface.focus_root, cx);
                    }
                }
                Command::Activate => self.activate(id, cx),
                Command::Reload => self.reload = true,
                Command::TerminalSelection { reply } => {
                    if let Some(pane) = self.terminals.get(&id) {
                        pane.view
                            .update(cx, |view, cx| view.act_on_selection(reply, cx));
                        window.focus(&pane.focus, cx);
                    }
                }
                Command::TerminalPaste => {
                    if let Some(pane) = self.terminals.get(&id) {
                        pane.view
                            .update(cx, crate::terminal::Terminal::paste_clipboard);
                        window.focus(&pane.focus, cx);
                    }
                }
                Command::SetSelectionRange {
                    start,
                    end,
                    direction,
                } => {
                    if let Some(editor) = self.focus.editors.get(&id) {
                        editor.update(cx, |editor, cx| {
                            editor.set_selection_range(start..end, direction, window, cx);
                        });
                    }
                }
                Command::SetCaretAtPoint { x, y } => {
                    if let Some(editor) = self.focus.editors.get(&id) {
                        editor.update(cx, |editor, cx| {
                            editor.set_caret(CaretTarget::Point(point(px(x), px(y))), window, cx);
                        });
                    }
                }
                Command::SetCaretOnLine { x, edge } => {
                    if let Some(editor) = self.focus.editors.get(&id) {
                        editor.update(cx, |editor, cx| {
                            editor.set_caret(CaretTarget::Line(px(x), edge), window, cx);
                        });
                    }
                }
                Command::ScrollTo { left, top } => {
                    if self.scroll.queue_to(id, left, top) {
                        self.regions.mark(self.engine.tree(), id);
                        cx.notify();
                    }
                }
                Command::ScrollIntoView => self.scroll.queue_into_view(id),
                Command::TerminalReconnect => {
                    self.terminals.remove(&id);
                }
                Command::TerminalPreference { key, value } => {
                    crate::data_host::set_terminal_preference(key, value);
                }
                Command::ClipboardRead { request } => {
                    let text = cx
                        .read_from_clipboard()
                        .and_then(|c| c.text())
                        .unwrap_or_default();
                    self.turn(
                        Turn::Event(
                            ROOT,
                            c"hostClipboard",
                            &json!({ "request": request, "text": text }).to_string(),
                        ),
                        cx,
                    );
                }
                Command::Click => match self.engine.tree().nodes.get(&id).map(|n| n.kind) {
                    Some(Kind::File) => self.pick_files(id, cx),
                    Some(_) => self.turn(Turn::Event(id, c"onClick", "{}"), cx),
                    None => {}
                },
                Command::ResizeImage {
                    request,
                    data,
                    max_side,
                    mime,
                    quality,
                } => self.resize_image(request, data, max_side, mime, quality, cx),
                Command::SaveImage {
                    request,
                    data,
                    mime,
                    size,
                    file_name,
                } => self.save_image(request, data, mime, size, file_name, cx),
                Command::SaveFile {
                    request,
                    data,
                    file_name,
                } => self.save_file(request, data, file_name, cx),
                Command::ClipboardWrite { request, text } => {
                    cx.write_to_clipboard(ClipboardItem::new_string(text));
                    self.turn(
                        Turn::Event(
                            ROOT,
                            c"hostClipboard",
                            &json!({ "request": request, "text": "" }).to_string(),
                        ),
                        cx,
                    );
                }
            }
        }
        if std::mem::take(&mut self.reload) {
            return self.reload(window, cx);
        }
        if !elsewhere.is_empty() {
            self.engine.tree().commands.borrow_mut().extend(elsewhere);
            cx.notify();
        }
        self.focus_changed(root, window, cx);
    }

    /// Sends `onKeyUp` to the focused element when it listens for it.
    pub(super) fn key_up(
        &mut self,
        event: &KeyUpEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(id) = self.focus.detect(window) else {
            return;
        };
        if self
            .engine
            .tree()
            .nodes
            .get(&id)
            .is_some_and(|n| n.props.on_key_up)
        {
            let k = &event.keystroke;
            let m = &k.modifiers;
            let payload = json!({"key": dom_key(k), "code": physical_code(&k.key), "ctrlKey": m.control, "shiftKey": m.shift, "altKey": m.alt, "metaKey": m.platform});
            self.turn(Turn::Event(id, c"onKeyUp", &payload.to_string()), cx);
        }
    }

    pub(super) fn key_down(
        &mut self,
        root: Id,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let k = &event.keystroke;
        let m = &k.modifiers;
        let id = self.focus.detect(window).unwrap_or(root);
        // a focused app page gets every key, as an iframe does
        if self.webviews.app(id).is_some() {
            self.webviews.keystroke(id, k, cx);
            window.prevent_default();
            cx.stop_propagation();
            return;
        }
        let key = dom_key(k);
        let mut payload = json!({"key":key, "code":physical_code(&k.key), "ctrlKey":m.control, "shiftKey":m.shift, "altKey":m.alt, "metaKey":m.platform, "repeat":event.is_held});
        if let Some(editor) = self.focus.editors.get(&id) {
            editor.read(cx).add_selection_payload(&mut payload);
        }
        self.engine.tree().prevented.set(false);
        self.turn(Turn::Event(id, c"onKeyDown", &payload.to_string()), cx);
        let mut handled = self.engine.tree().prevented.replace(false);
        if !handled && let Some(terminal) = self.terminals.get(&id) {
            handled = terminal
                .view
                .update(cx, |view, cx| view.key_down(event, window, cx));
        }
        if !handled && key == "Tab" && !m.control && !m.alt && !m.platform {
            let order = self
                .surfaces
                .get(&root)
                .map(|s| s.order.clone())
                .unwrap_or_default();
            if !order.is_empty() {
                let index = order.iter().position(|&n| n == id);
                let next = if m.shift {
                    index.unwrap_or(0).checked_sub(1).unwrap_or(order.len() - 1)
                } else {
                    index.map_or(0, |i| (i + 1) % order.len())
                };
                let target = order[next];
                self.focus.keyboard = true;
                window.focus(&self.focus.handles[&target], cx);
                self.scroll.queue_into_view(target);
                self.focus_changed(root, window, cx);
                cx.notify();
            }
            handled = true;
        }
        if !handled && !m.control && !m.alt && !m.platform {
            handled = self.webviews.key(id, key, m.shift);
        }
        if !handled && key == "Escape" {
            handled = super::drag::cancel(self, window, cx);
        }
        if !handled
            && self
                .engine
                .tree()
                .nodes
                .get(&id)
                .is_some_and(|n| !n.props.disabled)
            && let Some(editor) = self.focus.editors.get(&id)
        {
            handled = editor.update(cx, |editor, cx| editor.key_down(event, window, cx));
        }
        if !handled
            && let Some(node) = self.engine.tree().nodes.get(&id)
            && !node.props.disabled
        {
            if node.kind == Kind::Range {
                let spec = super::range::Spec::new(&node.props);
                if let Some(value) = spec.key(key) {
                    self.range_set(id, spec, value, cx);
                    handled = true;
                }
            } else if node.kind == Kind::File && matches!(key, "Enter" | " ") {
                self.pick_files(id, cx);
                handled = true;
            }
        }
        if !handled
            && matches!(key, "Enter" | " ")
            && self
                .engine
                .tree()
                .nodes
                .get(&id)
                .is_some_and(|n| n.kind == Kind::Button && !n.props.disabled)
        {
            self.turn(Turn::Event(id, c"onClick", "{}"), cx);
            handled = true;
        }
        if handled {
            window.prevent_default();
            cx.stop_propagation();
        }
    }
}

const FUNCTION_KEYS: [&str; 24] = [
    "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12", "F13", "F14", "F15",
    "F16", "F17", "F18", "F19", "F20", "F21", "F22", "F23", "F24",
];

fn function_key(name: &str) -> Option<&'static str> {
    FUNCTION_KEYS
        .into_iter()
        .find(|key| key.eq_ignore_ascii_case(name))
}

/// The DOM `key` of a keystroke.
fn dom_key(k: &gpui::Keystroke) -> &str {
    match k.key.as_str() {
        "tab" | "iso_left_tab" => "Tab",
        "enter" | "return" => "Enter",
        "escape" => "Escape",
        "backspace" => "Backspace",
        "delete" => "Delete",
        "space" => " ",
        "left" => "ArrowLeft",
        "right" => "ArrowRight",
        "up" => "ArrowUp",
        "down" => "ArrowDown",
        "home" => "Home",
        "end" => "End",
        "pageup" => "PageUp",
        "pagedown" => "PageDown",
        other => function_key(other).unwrap_or_else(|| {
            k.key_char
                .as_deref()
                .filter(|s| !s.chars().any(char::is_control))
                .unwrap_or(other)
        }),
    }
}

/// The DOM `code` of a GPUI key name, so shortcuts match the physical key under any layout.
fn physical_code(name: &str) -> String {
    let mut chars = name.chars();
    match (chars.next(), chars.next()) {
        (Some(c), None) if c.is_ascii_alphabetic() => format!("Key{}", c.to_ascii_uppercase()),
        (Some(c), None) if c.is_ascii_digit() => format!("Digit{c}"),
        (Some(c), None) => match c {
            '\\' => "Backslash",
            '`' => "Backquote",
            '=' => "Equal",
            '-' => "Minus",
            '[' => "BracketLeft",
            ']' => "BracketRight",
            ';' => "Semicolon",
            '\'' => "Quote",
            ',' => "Comma",
            '.' => "Period",
            '/' => "Slash",
            _ => "",
        }
        .into(),
        _ => match name {
            "space" => "Space".into(),
            "tab" | "iso_left_tab" => "Tab".into(),
            "enter" | "return" => "Enter".into(),
            "escape" => "Escape".into(),
            "backspace" => "Backspace".into(),
            "delete" => "Delete".into(),
            "left" => "ArrowLeft".into(),
            "right" => "ArrowRight".into(),
            "up" => "ArrowUp".into(),
            "down" => "ArrowDown".into(),
            "pageup" => "PageUp".into(),
            "pagedown" => "PageDown".into(),
            other => function_key(other).unwrap_or_default().into(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn physical_codes_follow_the_key_not_its_text() {
        let codes = ["p", "9", "\\", "left", "f5", "pagedown", "space", "dead"].map(physical_code);
        assert_eq!(
            codes,
            [
                "KeyP",
                "Digit9",
                "Backslash",
                "ArrowLeft",
                "F5",
                "PageDown",
                "Space",
                ""
            ]
        );
    }
    #[test]
    fn dom_keys_name_function_keys_and_keep_typed_text() {
        for (key, text, want) in [
            ("f1", None, "F1"),
            ("f12", None, "F12"),
            ("f", Some("f"), "f"),
            ("é", Some("é"), "é"),
            ("escape", None, "Escape"),
        ] {
            let stroke = gpui::Keystroke {
                key: key.into(),
                key_char: text.map(Into::into),
                ..Default::default()
            };
            assert_eq!(dom_key(&stroke), want);
        }
    }
    #[test]
    fn tab_sequence_uses_positive_indices_then_document_order_and_skips_disabled() {
        let mut tree = Tree::default();
        tree.commit(br#"[["create",1,"button"],["create",2,"input"],["setProps",2,{"disabled":true}],["create",3,"div"],["setProps",3,{"tabIndex":-1}],["create",4,"button"],["setProps",4,{"tabIndex":2}],["create",5,"div"],["setProps",5,{"tabIndex":1}],["append",0,1],["append",0,2],["append",0,3],["append",0,4],["append",0,5]]"#).unwrap();
        assert_eq!(
            tab_order(focusables(&tree, ROOT, &mut Vec::new())),
            [5, 4, 1]
        );
    }
}
