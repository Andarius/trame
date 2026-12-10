#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_precision_loss,
    clippy::cast_sign_loss,
    reason = "pixel, cell and index values are small and in range"
)]
use super::Host;
use crate::{
    bridge::{Id, Props, Tree},
    engine::Turn,
};
use gpui::{
    AnyElement, App, Bounds, Context, Div, Element, ElementId, GlobalElementId, InspectorElementId,
    IntoElement, LayoutId, Overflow, Pixels, Point, Size, Stateful, Window, canvas, div, point,
    prelude::*, px, size,
};
use serde_json::json;
use std::{cell::Cell, collections::HashMap, ops::Range, rc::Rc, time::Instant};

const OVERSCAN: usize = 6;
const VIRTUAL_MIN_ROWS: usize = 64;

pub(super) struct ScrollState {
    containers: HashMap<Id, ScrollContainer>,
    commands: Vec<ScrollCommand>,
    profile: Option<Rc<ScrollProfile>>,
}

impl Default for ScrollState {
    fn default() -> Self {
        Self {
            containers: HashMap::new(),
            commands: Vec::new(),
            profile: std::env::var_os("TRAME_DESKTOP_TRACE_SCROLL_FRAMES")
                .is_some()
                .then(Rc::default),
        }
    }
}

#[derive(Default)]
struct ScrollProfile {
    input: Cell<Option<Instant>>,
    previous_paint: Cell<Option<Instant>>,
}

#[derive(Clone, Default)]
struct ScrollContainer {
    handle: gpui::ScrollHandle,
    reported: Rc<Cell<Point<Pixels>>>,
    horizontal: bool,
    vertical: bool,
    row_height: Option<Pixels>,
}

enum ScrollCommand {
    To(Id, Option<Pixels>, Option<Pixels>),
    IntoView(Id),
}

impl ScrollState {
    pub(super) fn retain(&mut self, tree: &Tree) {
        self.containers.retain(|id, _| tree.nodes.contains_key(id));
    }

    pub(super) fn offset(&self, id: Id) -> Option<Point<Pixels>> {
        self.containers
            .get(&id)
            .map(|entry| dom_offset(entry.handle.offset()))
    }

    /// Scrolls a laid-out container now, so the next wheel event reads its new offset; queues others.
    pub(super) fn queue_to(&mut self, id: Id, left: Option<f32>, top: Option<f32>) -> bool {
        let left = left.filter(|value| value.is_finite()).map(px);
        let top = top.filter(|value| value.is_finite()).map(px);
        if let Some(entry) = self.containers.get(&id)
            && entry.handle.bounds().size.width > Pixels::ZERO
            && self.commands.is_empty()
        {
            let old = entry.handle.offset();
            return entry.set_offset(point(
                left.map_or(old.x, |left| -left),
                top.map_or(old.y, |top| -top),
            ));
        }
        self.commands.push(ScrollCommand::To(id, left, top));
        false
    }

    pub(super) fn queue_into_view(&mut self, id: Id) {
        self.commands.push(ScrollCommand::IntoView(id));
    }

    pub(super) fn configure(
        &mut self,
        id: Id,
        mut element: Stateful<Div>,
        props: &Props,
        children: &[Id],
        viewport_height: Pixels,
        pointer_enabled: bool,
        cx: &Context<Host>,
    ) -> (Stateful<Div>, ScrollFrame) {
        let style = element.style();
        let horizontal = style.overflow.x == Some(Overflow::Scroll);
        let vertical = style.overflow.y == Some(Overflow::Scroll);
        if !horizontal && !vertical {
            self.containers.remove(&id);
            return (element, ScrollFrame::default());
        }

        let row_height = props
            .virtual_row_height
            .filter(|height| {
                vertical
                    && height.is_finite()
                    && *height >= 1.0
                    && *height * (children.len() as f32) < 16_000_000.0
            })
            .map(px);
        let entry = self.containers.entry(id).or_default();
        entry.horizontal = horizontal;
        entry.vertical = vertical;
        entry.row_height = row_height;
        entry.set_offset(entry.handle.offset());

        // Consume wheel input at the first ancestor that moves.
        if horizontal {
            style.overflow.x = Some(Overflow::Hidden);
        }
        if vertical {
            style.overflow.y = Some(Overflow::Hidden);
        }
        let entry = entry.clone();
        element = element.track_scroll(&entry.handle);
        let profile = self.profile.clone();
        let wheel = entry.clone();
        let listener = props.on_scroll.then(|| cx.weak_entity());
        let host = cx.weak_entity();
        element = element.on_scroll_wheel(move |event, window, cx| {
            if !pointer_enabled {
                return;
            }
            let delta = event.delta.pixel_delta(window.line_height());
            let delta = if event.modifiers.shift && delta.x == Pixels::ZERO && horizontal {
                point(delta.y, Pixels::ZERO)
            } else {
                delta
            };
            if wheel.set_offset(wheel.handle.offset() + delta) {
                if let Some(profile) = &profile {
                    profile.input.set(Some(Instant::now()));
                }
                if let Some(listener) = &listener {
                    // Mount the destination rows before the next paint, including large wheel jumps.
                    wheel.reported.set(wheel.handle.offset());
                    let _ = listener.update(cx, |host, cx| wheel.report(id, host, cx));
                }
                // only the scroller's region lays out again
                let _ = host.update(cx, |host, cx| {
                    host.regions.mark(host.engine.tree(), id);
                    cx.notify();
                });
                cx.stop_propagation();
            }
        });

        let virtual_rows = row_height.map(|height| {
            let measured = entry.handle.bounds().size.height;
            let viewport = if measured > Pixels::ZERO {
                measured
            } else {
                viewport_height
            };
            let total = children.len();
            VirtualRows {
                range: row_range(entry.handle.offset().y, viewport, height, total),
                height,
                total,
            }
        });
        (
            element,
            ScrollFrame {
                id,
                entry: Some(entry),
                on_scroll: props.on_scroll,
                virtual_rows,
            },
        )
    }

    pub(super) fn after_frame(&self, cx: &Context<Host>, started: Instant) -> Option<AnyElement> {
        let has_commands = !self.commands.is_empty();
        let profile = self.profile.clone();
        if !has_commands && profile.is_none() {
            return None;
        }
        let host = cx.weak_entity();
        Some(
            canvas(
                |_, _, _| (),
                move |_, (), _, cx| {
                    if let Some(profile) = profile
                        && let Some(input) = profile.input.take()
                    {
                        let painted = Instant::now();
                        let frame_interval = profile.previous_paint.replace(Some(painted))
                            .map_or(0, |previous| painted.duration_since(previous).as_micros());
                        eprintln!(
                            "trame_scroll_frame_us={} input_to_paint_us={} frame_interval_us={frame_interval}",
                            painted.duration_since(started).as_micros(),
                            painted.duration_since(input).as_micros(),
                        );
                    }
                    if has_commands {
                        cx.defer(move |cx| {
                            let _ = host.update(cx, |host, cx| {
                                let bounds = host.all_bounds();
                                let moved = host.scroll.apply(host.engine.tree(), &bounds);
                                for id in &moved {
                                    host.regions.mark(host.engine.tree(), *id);
                                }
                                if !moved.is_empty() {
                                    cx.notify();
                                }
                            });
                        });
                    }
                },
            )
            .absolute()
            .size_0()
            .into_any_element(),
        )
    }

    /// Runs the queued scroll commands; returns the containers that moved.
    fn apply(&mut self, tree: &Tree, bounds: &HashMap<Id, Bounds<Pixels>>) -> Vec<Id> {
        let painted_offsets: HashMap<_, _> = self
            .containers
            .iter()
            .map(|(&id, entry)| (id, entry.handle.offset()))
            .collect();
        let mut changed = false;
        for command in std::mem::take(&mut self.commands) {
            match command {
                ScrollCommand::To(id, left, top) => {
                    if let Some(entry) = self.containers.get(&id) {
                        let old = entry.handle.offset();
                        changed |= entry.set_offset(point(
                            left.map_or(old.x, |left| -left),
                            top.map_or(old.y, |top| -top),
                        ));
                    }
                }
                ScrollCommand::IntoView(id) => {
                    changed |= self.reveal(tree, bounds, &painted_offsets, id);
                }
            }
        }
        if !changed {
            return Vec::new();
        }
        self.containers
            .iter()
            .filter(|(id, entry)| painted_offsets.get(id) != Some(&entry.handle.offset()))
            .map(|(&id, _)| id)
            .collect()
    }

    fn reveal(
        &self,
        tree: &Tree,
        bounds: &HashMap<Id, Bounds<Pixels>>,
        painted_offsets: &HashMap<Id, Point<Pixels>>,
        id: Id,
    ) -> bool {
        let mut ancestors = Vec::new();
        let mut shift = Point::default();
        let mut child = id;
        while let Some(parent) = tree.parent(child) {
            if let Some(entry) = self.containers.get(&parent) {
                let delta = entry.handle.offset() - painted_offsets[&parent];
                ancestors.push((parent, child, entry, delta));
                shift += delta;
            }
            child = parent;
        }

        let mut changed = false;
        let mut target = bounds.get(&id).map(|item| translated(*item, shift));
        for (parent, child, entry, delta) in ancestors {
            let inner_shift = shift;
            shift -= delta;
            let item = target.or_else(|| {
                entry
                    .virtual_item_bounds(&tree.nodes[&parent].children, child)
                    .map(|item| translated(item, shift))
                    .or_else(|| {
                        bounds
                            .get(&child)
                            .map(|item| translated(*item, inner_shift))
                    })
            });
            let Some(item) = item else { continue };
            let viewport = translated(entry.handle.bounds(), shift);
            let old = entry.handle.offset();
            let delta = point(
                reveal(item.left(), item.right(), viewport.left(), viewport.right()),
                reveal(item.top(), item.bottom(), viewport.top(), viewport.bottom()),
            );
            changed |= entry.set_offset(old + delta);
            target = Some(translated(item, entry.handle.offset() - old));
        }
        changed
    }
}

impl ScrollContainer {
    fn report(&self, id: Id, host: &mut Host, cx: &mut Context<Host>) {
        if !host
            .engine
            .tree()
            .nodes
            .get(&id)
            .is_some_and(|node| node.props.on_scroll)
        {
            return;
        }
        let offset = dom_offset(self.handle.offset());
        let Size { width, height } = self.handle.bounds().size;
        let max = self.handle.max_offset();
        let payload = json!({
            "scrollLeft": f32::from(offset.x),
            "scrollTop": f32::from(offset.y),
            "clientWidth": f32::from(width),
            "clientHeight": f32::from(height),
            "scrollWidth": f32::from(width + max.width),
            "scrollHeight": f32::from(height + max.height),
        });
        host.turn(Turn::Event(id, c"onScroll", &payload.to_string()), cx);
    }

    fn set_offset(&self, wanted: Point<Pixels>) -> bool {
        let limit = self.handle.max_offset();
        let x = if self.horizontal {
            wanted.x.clamp(-limit.width, Pixels::ZERO)
        } else {
            Pixels::ZERO
        };
        let y = if self.vertical {
            wanted.y.clamp(-limit.height, Pixels::ZERO)
        } else {
            Pixels::ZERO
        };
        let offset = point(x, y);
        if offset == self.handle.offset() {
            return false;
        }
        self.handle.set_offset(offset);
        true
    }

    fn virtual_item_bounds(&self, children: &[Id], child: Id) -> Option<Bounds<Pixels>> {
        let height = self.row_height?;
        let content = self.handle.bounds_for_item(0)?;
        let index = children.iter().position(|id| *id == child)?;
        Some(Bounds::new(
            content.origin + self.handle.offset() + point(Pixels::ZERO, height * index as f32),
            size(content.size.width, height),
        ))
    }
}

fn dom_offset(offset: Point<Pixels>) -> Point<Pixels> {
    point(Pixels::ZERO - offset.x, Pixels::ZERO - offset.y)
}

fn translated(mut bounds: Bounds<Pixels>, offset: Point<Pixels>) -> Bounds<Pixels> {
    bounds.origin += offset;
    bounds
}

fn reveal(start: Pixels, end: Pixels, viewport_start: Pixels, viewport_end: Pixels) -> Pixels {
    if (start < viewport_start && end > viewport_end)
        || (start >= viewport_start && end <= viewport_end)
    {
        return Pixels::ZERO;
    }
    let align_start = viewport_start - start;
    let align_end = viewport_end - end;
    if align_start.abs() <= align_end.abs() {
        align_start
    } else {
        align_end
    }
}

struct VirtualRows {
    range: Range<usize>,
    height: Pixels,
    total: usize,
}

fn row_range(offset: Pixels, viewport: Pixels, height: Pixels, total: usize) -> Range<usize> {
    if total < VIRTUAL_MIN_ROWS {
        return 0..total;
    }
    let height = f32::from(height);
    let viewport = f32::from(viewport).max(height);
    let top = f32::from(-offset).clamp(0.0, (height * total as f32 - viewport).max(0.0));
    let first = (top / height).floor() as usize;
    let last = ((top + viewport) / height).ceil() as usize;
    first.saturating_sub(OVERSCAN)..last.saturating_add(OVERSCAN).min(total)
}

#[derive(Default)]
pub(super) struct ScrollFrame {
    id: Id,
    entry: Option<ScrollContainer>,
    on_scroll: bool,
    virtual_rows: Option<VirtualRows>,
}

impl ScrollFrame {
    pub(super) fn ids<'a>(&self, children: &'a [Id]) -> &'a [Id] {
        self.virtual_rows
            .as_ref()
            .map_or(children, |rows| &children[rows.range.clone()])
    }

    pub(super) fn virtualized(&self) -> bool {
        self.virtual_rows.is_some()
    }

    pub(super) fn finish(&self, children: Vec<AnyElement>) -> Vec<AnyElement> {
        let Some(rows) = &self.virtual_rows else {
            return children;
        };
        let spacer = |count: usize| div().flex_none().h(rows.height * count as f32);
        let column = div()
            .flex()
            .flex_col()
            .flex_none()
            .w_full()
            .child(spacer(rows.range.start))
            .children(children.into_iter().map(|element| {
                div()
                    .flex_none()
                    .h(rows.height)
                    .overflow_hidden()
                    .child(element)
            }))
            .child(spacer(rows.total - rows.range.end));
        vec![column.into_any_element()]
    }

    pub(super) fn element(self, element: AnyElement, cx: &Context<Host>) -> AnyElement {
        let Some(entry) = self.entry else {
            return element;
        };
        ScrollElement {
            element,
            id: self.id,
            entry,
            on_scroll: self.on_scroll,
            virtual_rows: self.virtual_rows,
            host: cx.weak_entity(),
        }
        .into_any_element()
    }
}

struct ScrollElement {
    element: AnyElement,
    id: Id,
    entry: ScrollContainer,
    on_scroll: bool,
    virtual_rows: Option<VirtualRows>,
    host: gpui::WeakEntity<Host>,
}

impl IntoElement for ScrollElement {
    type Element = Self;

    fn into_element(self) -> Self::Element {
        self
    }
}

impl Element for ScrollElement {
    type RequestLayoutState = ();
    type PrepaintState = ();

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static std::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, ()) {
        (self.element.request_layout(window, cx), ())
    }

    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        _: Bounds<Pixels>,
        (): &mut (),
        window: &mut Window,
        cx: &mut App,
    ) {
        self.element.prepaint(window, cx);
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        _: Bounds<Pixels>,
        (): &mut (),
        (): &mut (),
        window: &mut Window,
        cx: &mut App,
    ) {
        self.element.paint(window, cx);
        let entry = &self.entry;
        let offset = entry.handle.offset();
        let height = entry.handle.bounds().size.height;
        let rerender = self
            .virtual_rows
            .as_ref()
            .is_some_and(|rows| rows.range != row_range(offset.y, height, rows.height, rows.total));
        let changed = entry.reported.replace(offset) != offset;
        let emit = changed && self.on_scroll;
        if !emit && !rerender {
            return;
        }

        let host = self.host.clone();
        let id = self.id;
        let entry = entry.clone();
        cx.defer(move |cx| {
            let _ = host.update(cx, |host, cx| {
                if emit {
                    entry.report(id, host, cx);
                }
                if rerender {
                    host.regions.mark(host.engine.tree(), id);
                    cx.notify();
                }
            });
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn virtual_rows_follow_pixel_offsets_and_clamp_to_content() {
        for (top, viewport, count, expected) in [
            (0.0, 80.0, 2000, 0..10),
            (206.0, 80.0, 2000, 4..21),
            (100_000.0, 80.0, 2000, 1990..2000),
            (0.0, 80.0, 2, 0..2),
        ] {
            assert_eq!(row_range(px(-top), px(viewport), px(20.), count), expected);
        }
    }

    #[test]
    fn reveal_uses_the_nearest_edge_of_smaller_and_oversized_items() {
        for (start, end, expected) in [
            (5.0, 25.0, 0.0),
            (20.0, 40.0, -10.0),
            (-20.0, 10.0, 20.0),
            (-10.0, 50.0, 0.0),
            (15.0, 100.0, -15.0),
            (-50.0, 5.0, 25.0),
        ] {
            assert_eq!(reveal(px(start), px(end), px(0.), px(30.)), px(expected));
        }
    }
}
