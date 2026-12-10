use super::Host;
use crate::{
    bridge::{Id, Props},
    engine::Turn,
};
use gpui::{
    AnyElement, Context, CursorStyle, DispatchPhase, Div, Modifiers, MouseButton, MouseExitEvent,
    MouseMoveEvent, MouseUpEvent, Pixels, Point, Stateful, Window, canvas, div, prelude::*, px,
    rgb,
};
use serde_json::json;
use std::ffi::CStr;

#[derive(Default)]
pub(super) struct DragState {
    source: Option<Id>,
    target: Option<Id>,
    candidate: Option<Id>,
    dropped_on: Option<Id>,
}

type DragEvent = (Id, &'static CStr, Option<Id>);

impl DragState {
    fn start(source: Id) -> Self {
        Self {
            source: Some(source),
            ..Self::default()
        }
    }

    fn transition(&mut self, target: Option<Id>) -> [Option<DragEvent>; 2] {
        let previous = std::mem::replace(&mut self.target, target);
        if previous == target {
            return [None, None];
        }
        [
            previous.map(|id| (id, c"onDragLeave", target)),
            target.map(|id| (id, c"onDragEnter", previous)),
        ]
    }

    fn move_to(&mut self, target: Option<Id>) -> [Option<DragEvent>; 3] {
        let [leave, enter] = self.transition(target);
        [leave, enter, target.map(|id| (id, c"onDragOver", None))]
    }

    fn finish(&mut self, drop_target: Option<Id>) -> [Option<DragEvent>; 4] {
        let Some(source) = self.source else {
            return [None; 4];
        };
        let [leave, enter] = self.transition(drop_target);
        *self = Self::default();
        [
            leave,
            enter,
            drop_target.map(|id| (id, c"onDrop", None)),
            Some((source, c"onDragEnd", drop_target)),
        ]
    }
}

#[derive(Clone, Copy)]
struct DragSource(Id);

#[derive(Clone, Copy)]
struct Pointer {
    position: Point<Pixels>,
    modifiers: Modifiers,
    // released outside the window (a drag out of it)
    outside: bool,
}

impl Pointer {
    fn in_window(window: &Window) -> Self {
        Self::at(window.mouse_position(), window.modifiers(), window)
    }

    fn at(position: Point<Pixels>, modifiers: Modifiers, window: &Window) -> Self {
        let size = window.viewport_size();
        let outside = position.x < px(0.)
            || position.y < px(0.)
            || position.x > size.width
            || position.y > size.height;
        Self {
            position,
            modifiers,
            outside,
        }
    }
}

pub(super) fn attach(
    id: Id,
    mut element: Stateful<Div>,
    props: &Props,
    preview_text: String,
    cx: &Context<Host>,
) -> Stateful<Div> {
    if props.draggable {
        let label = props
            .drag_preview
            .clone()
            .filter(|label| !label.is_empty())
            .unwrap_or(preview_text);
        let label = gpui::SharedString::from(if label.is_empty() {
            "Dragging item".into()
        } else {
            label
        });
        let host = cx.weak_entity();
        element = element.cursor(CursorStyle::OpenHand).on_drag(
            DragSource(id),
            move |source, offset, window, cx| {
                let pointer = Pointer::in_window(window);
                let _ = host.update(cx, |host, cx| {
                    host.drag = DragState::start(source.0);
                    send(host, source.0, source.0, c"onDragStart", None, pointer, cx);
                });
                cx.new(|_| DragPreview {
                    label: label.clone(),
                    offset,
                })
            },
        );
    }
    if props.on_drag_enter || props.on_drag_over || props.on_drag_leave || props.on_drop {
        element = element.on_mouse_move(cx.listener(move |host, _: &MouseMoveEvent, _, cx| {
            if cx.has_active_drag() && host.drag.source.is_some() {
                host.drag.candidate.get_or_insert(id);
            }
        }));
    }
    if props.on_drop {
        element = element.on_drop(cx.listener(move |host, source: &DragSource, _, _| {
            if host.drag.source == Some(source.0) {
                host.drag.dropped_on = Some(id);
            }
        }));
    }
    element
}

pub(super) fn events(cx: &Context<Host>) -> AnyElement {
    let host = cx.weak_entity();
    canvas(
        |_, _, _| (),
        move |_, (), window, _| {
            let moving = host.clone();
            window.on_mouse_event(move |event: &MouseMoveEvent, phase, window, cx| {
                if phase == DispatchPhase::Capture && cx.has_active_drag() {
                    let pointer = Pointer::at(event.position, event.modifiers, window);
                    let pressed = event.pressed_button == Some(MouseButton::Left);
                    let moving = moving.clone();
                    window.defer(cx, move |window, cx| {
                        let _ = moving.update(cx, |host, cx| {
                            if !pressed {
                                cancel_at(host, pointer, window, cx);
                                return;
                            }
                            if let Some(source) = host.drag.source {
                                let target = host
                                    .drag
                                    .candidate
                                    .take()
                                    .filter(|id| host.engine.tree().nodes.contains_key(id));
                                let events = host.drag.move_to(target);
                                send_events(host, source, events, pointer, cx);
                            }
                        });
                    });
                }
            });

            let leaving = host.clone();
            window.on_mouse_event(move |event: &MouseExitEvent, phase, window, cx| {
                if phase == DispatchPhase::Capture && cx.has_active_drag() {
                    let pointer = Pointer::at(event.position, event.modifiers, window);
                    let pressed = event.pressed_button == Some(MouseButton::Left);
                    let leaving = leaving.clone();
                    window.defer(cx, move |window, cx| {
                        let _ = leaving.update(cx, |host, cx| {
                            if !pressed {
                                cancel_at(host, pointer, window, cx);
                                return;
                            }
                            if let Some(source) = host.drag.source {
                                let events = host.drag.transition(None);
                                send_events(host, source, events, pointer, cx);
                            }
                        });
                    });
                }
            });

            window.on_mouse_event(move |event: &MouseUpEvent, phase, window, cx| {
                if phase == DispatchPhase::Capture && cx.has_active_drag() {
                    let pointer = Pointer::at(event.position, event.modifiers, window);
                    let primary = event.button == MouseButton::Left;
                    let host = host.clone();
                    window.defer(cx, move |_, cx| {
                        let _ = host.update(cx, |host, cx| {
                            let drop_target = host.drag.dropped_on.take().filter(|_| primary);
                            finish(host, drop_target, pointer, cx);
                        });
                    });
                }
            });
        },
    )
    .absolute()
    .size_0()
    .into_any_element()
}

pub(super) fn cancel(host: &mut Host, window: &mut Window, cx: &mut Context<Host>) -> bool {
    cancel_at(host, Pointer::in_window(window), window, cx)
}

fn cancel_at(
    host: &mut Host,
    pointer: Pointer,
    window: &mut Window,
    cx: &mut Context<Host>,
) -> bool {
    if host.drag.source.is_none() {
        return false;
    }
    cx.stop_active_drag(window);
    finish(host, None, pointer, cx);
    true
}

fn finish(host: &mut Host, drop_target: Option<Id>, pointer: Pointer, cx: &mut Context<Host>) {
    let Some(source) = host.drag.source else {
        return;
    };
    let drop_target = drop_target.filter(|id| host.engine.tree().nodes.contains_key(id));
    let events = host.drag.finish(drop_target);
    send_events(host, source, events, pointer, cx);
}

fn send_events<const N: usize>(
    host: &mut Host,
    source: Id,
    events: [Option<DragEvent>; N],
    pointer: Pointer,
    cx: &mut Context<Host>,
) {
    for (id, name, related) in events.into_iter().flatten() {
        send(host, id, source, name, related, pointer, cx);
    }
}

fn send(
    host: &mut Host,
    id: Id,
    source: Id,
    event: &'static CStr,
    related: Option<Id>,
    pointer: Pointer,
    cx: &mut Context<Host>,
) {
    let props = host.engine.tree().nodes.get(&id).map(|node| &node.props);
    let enabled = match event.to_bytes() {
        b"onDragEnter" => props.is_some_and(|props| props.on_drag_enter),
        b"onDragOver" => props.is_some_and(|props| props.on_drag_over),
        b"onDragLeave" => props.is_some_and(|props| props.on_drag_leave),
        b"onDrop" => props.is_some_and(|props| props.on_drop),
        _ => true,
    };
    if !enabled {
        return;
    }

    let payload = json!({
        "sourceId": source,
        "relatedTargetId": related,
        "clientX": f32::from(pointer.position.x),
        "clientY": f32::from(pointer.position.y),
        "button": 0,
        "altKey": pointer.modifiers.alt,
        "shiftKey": pointer.modifiers.shift,
        "metaKey": pointer.modifiers.platform,
        "ctrlKey": pointer.modifiers.control,
        "outside": pointer.outside,
    });
    host.turn(Turn::Event(id, event, &payload.to_string()), cx);
}

struct DragPreview {
    label: gpui::SharedString,
    offset: Point<Pixels>,
}

impl Render for DragPreview {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
            .pt(self.offset.y + px(12.))
            .pl(self.offset.x + px(12.))
            .child(
                div()
                    .max_w(px(200.))
                    .rounded_md()
                    .px_3()
                    .py_2()
                    .bg(rgb(0x0022_2837))
                    .text_color(rgb(0x00ff_ffff))
                    .text_size(px(13.))
                    .truncate()
                    .child(self.label.clone()),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drag_events_follow_target_changes_and_end_once() {
        let source = 1;
        let left = 2;
        let right = 3;
        let mut drag = DragState::start(source);

        assert_eq!(
            drag.move_to(Some(left)),
            [
                None,
                Some((left, c"onDragEnter", None)),
                Some((left, c"onDragOver", None)),
            ]
        );
        assert_eq!(
            drag.move_to(Some(left)),
            [None, None, Some((left, c"onDragOver", None))]
        );
        assert_eq!(
            drag.move_to(Some(right)),
            [
                Some((left, c"onDragLeave", Some(right))),
                Some((right, c"onDragEnter", Some(left))),
                Some((right, c"onDragOver", None)),
            ]
        );
        assert_eq!(
            drag.finish(Some(right)),
            [
                None,
                None,
                Some((right, c"onDrop", None)),
                Some((source, c"onDragEnd", Some(right))),
            ]
        );
        assert_eq!(drag.finish(None), [None; 4]);

        drag = DragState::start(source);
        drag.move_to(Some(left));
        assert_eq!(
            drag.finish(None),
            [
                Some((left, c"onDragLeave", None)),
                None,
                None,
                Some((source, c"onDragEnd", None)),
            ]
        );
        assert_eq!(drag.finish(Some(right)), [None; 4]);
    }
}
