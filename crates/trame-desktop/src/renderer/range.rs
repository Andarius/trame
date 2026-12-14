#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_possible_wrap,
    reason = "pixel, cell and index values are small and in range"
)]
use super::{
    Host, pointer_payload,
    style::{StyleResolver, StyleState},
};
use crate::{
    bridge::{Id, Props},
    engine::Turn,
};
use gpui::{
    AnyElement, Context, DispatchPhase, Div, MouseButton, MouseDownEvent, MouseMoveEvent,
    MouseUpEvent, Pixels, Point, Size, Stateful, canvas, div, prelude::*, px, relative,
};
use serde_json::{Value, json};
use std::{cell::Cell, rc::Rc};

// The browser thumb's size and look when no `[&::-webkit-slider-thumb]:` class sets one.
const DEFAULT_THUMB: &str = "h-4 w-4 rounded-full border border-chipline bg-panel";

/// The range being dragged and its thumb width, shared with the window listeners.
#[derive(Clone, Default)]
pub(super) struct RangeState(Rc<Cell<Option<(Id, Pixels)>>>);

/// An `<input type="range">`'s bounds and value, as HTML sanitizes them.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Spec {
    min: f64,
    max: f64,
    step: Option<f64>,
    value: f64,
}

impl Spec {
    pub(super) fn new(props: &Props) -> Self {
        let number = |value: &Option<Value>| {
            let value = value.as_ref()?;
            value
                .as_f64()
                .or_else(|| value.as_str()?.trim().parse().ok())
                .filter(|n: &f64| n.is_finite())
        };
        let min = number(&props.min).unwrap_or(0.0);
        let max = number(&props.max).unwrap_or(100.0).max(min);
        let step = match &props.step {
            Some(Value::String(any)) if any.eq_ignore_ascii_case("any") => None,
            step => Some(number(step).filter(|s| *s > 0.0).unwrap_or(1.0)),
        };
        let mut spec = Self {
            min,
            max,
            step,
            value: min,
        };
        let value = props
            .value
            .as_deref()
            .or(props.default_value.as_deref())
            .and_then(|v| v.trim().parse::<f64>().ok())
            .filter(|v| v.is_finite());
        spec.value = spec.sanitize(value.unwrap_or(min + (max - min) / 2.0));
        spec
    }

    /// Clamps to the bounds and snaps to the step grid that starts at `min`.
    fn sanitize(&self, value: f64) -> f64 {
        let value = value.clamp(self.min, self.max);
        let Some(step) = self.step else {
            return value;
        };
        let steps = ((value - self.min) / step).round();
        let top = ((self.max - self.min) / step).floor();
        self.round(self.min + steps.min(top) * step)
    }

    // Rounds away float noise to the step's and min's decimals.
    fn round(&self, value: f64) -> f64 {
        let decimals = |n: f64| format!("{n}").split_once('.').map_or(0, |(_, d)| d.len());
        let places = decimals(self.step.unwrap_or(0.0))
            .max(decimals(self.min))
            .min(12);
        let scale = 10f64.powi(places as i32);
        (value * scale).round() / scale
    }

    pub(super) fn fraction(&self) -> f32 {
        if self.max > self.min {
            ((self.value - self.min) / (self.max - self.min)) as f32
        } else {
            0.0
        }
    }

    fn at_fraction(&self, fraction: f32) -> f64 {
        self.sanitize(self.min + f64::from(fraction.clamp(0.0, 1.0)) * (self.max - self.min))
    }

    /// The value a key moves to, as browsers step a focused range.
    pub(super) fn key(&self, key: &str) -> Option<f64> {
        let step = self.step.unwrap_or((self.max - self.min) / 100.0);
        let page = step.max((self.max - self.min) / 10.0);
        Some(self.sanitize(match key {
            "ArrowRight" | "ArrowUp" => self.value + step,
            "ArrowLeft" | "ArrowDown" => self.value - step,
            "PageUp" => self.value + page,
            "PageDown" => self.value - page,
            "Home" => self.min,
            "End" => self.max,
            _ => return None,
        }))
    }
}

/// Adds the thumb and the press handlers to a range's track.
pub(super) fn attach(
    id: Id,
    mut el: Stateful<Div>,
    props: &Props,
    styles: &mut StyleResolver,
    dark: bool,
    pointer: bool,
    viewport: Size<Pixels>,
    cx: &Context<Host>,
) -> Stateful<Div> {
    let spec = Spec::new(props);
    let thumb = styles
        .thumb(props.class_name.as_deref(), dark)
        .unwrap_or_else(|| {
            let state = StyleState {
                dark,
                disabled: props.disabled,
                ..Default::default()
            };
            styles.resolve(Some(DEFAULT_THUMB), None, state)
        });
    let rem = 16.0 * styles.scale.unwrap_or(1.0);
    let [width, height] = thumb.fixed_size(rem).map(|size| px(size.unwrap_or(rem)));
    let fraction = spec.fraction();
    // The thumb's center travels from half its width to the track's end minus half its width.
    let mut knob = thumb
        .apply(div(), viewport)
        .absolute()
        .w(width)
        .h(height)
        .left(relative(fraction))
        .ml(-width * fraction)
        .top(relative(0.5))
        .mt(-height / 2.0);
    if pointer {
        el = el.on_mouse_down(
            MouseButton::Left,
            cx.listener(move |host, e: &MouseDownEvent, window, cx| {
                host.range_press(id, e.position, width, window, cx);
            }),
        );
        knob = knob.on_mouse_down(
            MouseButton::Left,
            cx.listener(move |host, e: &MouseDownEvent, window, cx| {
                host.range_press(id, e.position, width, window, cx);
                cx.stop_propagation();
            }),
        );
    }
    el.child(knob)
}

/// Window-wide move and release listeners while a thumb is dragged, as the range captures the pointer.
pub(super) fn events(state: &RangeState, cx: &Context<Host>) -> AnyElement {
    let host = cx.weak_entity();
    let state = state.0.clone();
    canvas(
        |_, _, _| (),
        move |_, (), window, _| {
            let (moving, dragging) = (host.clone(), state.clone());
            window.on_mouse_event(move |e: &MouseMoveEvent, phase, window, cx| {
                if phase != DispatchPhase::Capture || dragging.get().is_none() {
                    return;
                }
                let (position, pressed) = (e.position, e.pressed_button == Some(MouseButton::Left));
                let moving = moving.clone();
                window.defer(cx, move |_, cx| {
                    let _ = moving.update(cx, |host, cx| {
                        if pressed {
                            host.range_pointer(position, cx);
                        } else {
                            host.range_release(position, cx);
                        }
                    });
                });
            });
            let releasing = host.clone();
            window.on_mouse_event(move |e: &MouseUpEvent, phase, window, cx| {
                if phase != DispatchPhase::Capture
                    || e.button != MouseButton::Left
                    || state.get().is_none()
                {
                    return;
                }
                let position = e.position;
                let releasing = releasing.clone();
                window.defer(cx, move |_, cx| {
                    let _ = releasing.update(cx, |host, cx| host.range_release(position, cx));
                });
            });
        },
    )
    .absolute()
    .size_0()
    .into_any_element()
}

impl Host {
    fn range_press(
        &mut self,
        id: Id,
        position: Point<Pixels>,
        thumb: Pixels,
        window: &mut gpui::Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(handle) = self.focus.handles.get(&id) {
            window.focus(handle, cx);
        }
        self.range.0.set(Some((id, thumb)));
        self.range_pointer(position, cx);
        cx.notify();
    }

    fn range_pointer(&mut self, position: Point<Pixels>, cx: &mut Context<Self>) {
        let Some((id, thumb)) = self.range.0.get() else {
            return;
        };
        let bounds = self.node_bounds(id);
        let (Some(node), Some(bounds)) = (self.engine.tree().nodes.get(&id), bounds) else {
            self.range.0.set(None);
            return;
        };
        let travel = (bounds.size.width - thumb).max(px(1.0));
        let fraction = (position.x - bounds.left() - thumb / 2.0) / travel;
        let spec = Spec::new(&node.props);
        let value = spec.at_fraction(fraction);
        self.range_set(id, spec, value, cx);
    }

    fn range_release(&mut self, position: Point<Pixels>, cx: &mut Context<Self>) {
        let Some((id, _)) = self.range.0.take() else {
            return;
        };
        cx.notify();
        let outside = !self
            .node_bounds(id)
            .is_some_and(|bounds| bounds.contains(&position));
        // Inside, the element's own listener already delivered the release.
        if outside
            && self
                .engine
                .tree()
                .nodes
                .get(&id)
                .is_some_and(|node| node.props.on_mouse_up)
        {
            let payload = pointer_payload(
                position,
                Some(MouseButton::Left),
                gpui::Modifiers::default(),
            );
            self.turn(Turn::Event(id, c"onMouseUp", &payload.to_string()), cx);
        }
    }

    /// Sends `onChange` with the new value, as `event.target.value`, when it differs.
    pub(super) fn range_set(&mut self, id: Id, spec: Spec, value: f64, cx: &mut Context<Self>) {
        #[allow(clippy::float_cmp, reason = "exact: any change is sent")]
        let unchanged = value == spec.value;
        if unchanged {
            return;
        }
        let payload = json!({ "target": { "value": format!("{value}") } });
        self.turn(Turn::Event(id, c"onChange", &payload.to_string()), cx);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(props: Value) -> Spec {
        Spec::new(&serde_json::from_value(props).unwrap())
    }

    #[test]
    fn sanitizes_like_an_html_range() {
        let hue = spec(json!({"min": 0, "max": 359, "value": "180"}));
        assert_eq!(hue.fraction(), 180.0 / 359.0);
        assert_eq!(hue.at_fraction(0.5), 180.0);
        assert_eq!(hue.at_fraction(2.0), 359.0);
        assert_eq!(hue.key("ArrowLeft"), Some(179.0));
        assert_eq!(hue.key("PageUp"), Some(216.0));
        assert_eq!(hue.key("End"), Some(359.0));
        assert_eq!(hue.key("a"), None);

        let fine = spec(json!({"min": "0.1", "max": 1, "step": "0.2", "value": "0.62"}));
        assert_eq!(fine.value, 0.7);
        assert_eq!(fine.at_fraction(1.0), 0.9);
        assert_eq!(fine.key("ArrowRight"), Some(0.9));

        assert_eq!(spec(json!({})).value, 50.0);
        assert_eq!(spec(json!({"min": 5, "max": 1, "value": "9"})).value, 5.0);
        assert_eq!(spec(json!({"step": "any", "value": "3.25"})).value, 3.25);
    }
}
