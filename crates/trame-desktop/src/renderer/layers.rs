use super::style::Edge;
use gpui::{
    AnyElement, App, Bounds, Element, ElementId, GlobalElementId, InspectorElementId, IntoElement,
    LayoutId, Pixels, Window,
};
use std::{cell::RefCell, rc::Rc};

// Each slot lays out its DOM-order child and visits the z-order child for hit testing and paint.
struct PaintSlot {
    layout: Rc<RefCell<AnyElement>>,
    paint: Rc<RefCell<AnyElement>>,
}

pub(super) fn stack(children: Vec<(i32, AnyElement)>) -> Vec<AnyElement> {
    if children.is_sorted_by_key(|(z, _)| *z) {
        return children.into_iter().map(|(_, child)| child).collect();
    }
    let mut order: Vec<_> = children
        .iter()
        .enumerate()
        .map(|(i, (z, _))| (*z, i))
        .collect();
    order.sort_unstable();
    let elements: Vec<_> = children
        .into_iter()
        .map(|(_, child)| Rc::new(RefCell::new(child)))
        .collect();
    elements
        .iter()
        .zip(order)
        .map(|(layout, (_, draw_index))| {
            PaintSlot {
                layout: layout.clone(),
                paint: elements[draw_index].clone(),
            }
            .into_any_element()
        })
        .collect()
}

impl IntoElement for PaintSlot {
    type Element = Self;
    fn into_element(self) -> Self {
        self
    }
}

impl Element for PaintSlot {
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
        (self.layout.borrow_mut().request_layout(window, cx), ())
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
        self.paint.borrow_mut().prepaint(window, cx);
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
        self.paint.borrow_mut().paint(window, cx);
    }
}

use crate::bridge::Id;
use std::collections::HashMap;

pub(super) type BoundsMap = Rc<RefCell<HashMap<Id, Bounds<Pixels>>>>;

// A masked panel-sized quad for each border edge is costly on software GPUs.
pub(super) struct BorderRule {
    edge: Edge,
    width: gpui::AbsoluteLength,
    color: gpui::Hsla,
}

impl BorderRule {
    pub(super) fn take(style: &mut gpui::StyleRefinement) -> Option<Self> {
        if style.corner_radii != gpui::CornersRefinement::default()
            || style.opacity.is_some()
            || style.visibility.is_some()
            || style.display == Some(gpui::Display::None)
            || style.border_style.unwrap_or_default() != gpui::BorderStyle::Solid
        {
            return None;
        }
        let widths = &style.border_widths;
        let (edge, width) = match (widths.top, widths.right, widths.bottom, widths.left) {
            (Some(w), None, None, None) => (Edge::Top, w),
            (None, Some(w), None, None) => (Edge::Right, w),
            (None, None, Some(w), None) => (Edge::Bottom, w),
            (None, None, None, Some(w)) => (Edge::Left, w),
            _ => return None,
        };
        Some(Self {
            edge,
            width,
            color: style.border_color.take()?,
        })
    }

    fn paint(&self, bounds: Bounds<Pixels>, window: &mut Window, cx: &mut App) {
        let width = self.width.to_pixels(window.rem_size());
        let mut rule = bounds;
        match self.edge {
            Edge::Top | Edge::Bottom => {
                rule.size.height = width.min(bounds.size.height);
                if self.edge == Edge::Bottom {
                    rule.origin.y = bounds.bottom() - rule.size.height;
                }
            }
            Edge::Left | Edge::Right => {
                rule.size.width = width.min(bounds.size.width);
                if self.edge == Edge::Right {
                    rule.origin.x = bounds.right() - rule.size.width;
                }
            }
        }
        let aligned = [
            bounds.left(),
            bounds.top(),
            bounds.right(),
            bounds.bottom(),
            width,
        ]
        .into_iter()
        .all(|p| (f32::from(p) * window.scale_factor()).fract() == 0.);
        if aligned && width * 2. <= bounds.size.width.min(bounds.size.height) {
            window.paint_quad(gpui::fill(rule, self.color));
        } else {
            // Let GPUI antialias fractional and overlapping edges.
            let mut style = gpui::Style {
                border_color: Some(self.color),
                ..Default::default()
            };
            match self.edge {
                Edge::Top => style.border_widths.top = self.width,
                Edge::Right => style.border_widths.right = self.width,
                Edge::Bottom => style.border_widths.bottom = self.width,
                Edge::Left => style.border_widths.left = self.width,
            }
            style.paint(bounds, window, cx, |_, _| {});
        }
    }
}

pub(super) struct Measured {
    pub border: Option<BorderRule>,
    pub node: Id,
    pub bounds: BoundsMap,
    // a region's enclosing window map, where a sticky node's scroller may be
    pub outer: Option<BoundsMap>,
    pub sticky: Option<(Id, gpui::Length)>,
    pub child: AnyElement,
}

impl IntoElement for Measured {
    type Element = Self;
    fn into_element(self) -> Self {
        self
    }
}

impl Element for Measured {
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
        (self.child.request_layout(window, cx), ())
    }
    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        (): &mut (),
        window: &mut Window,
        cx: &mut App,
    ) {
        let mut placed = bounds;
        let port = self.sticky.and_then(|(ancestor, _)| {
            let own = self.bounds.borrow().get(&ancestor).copied();
            own.or_else(|| self.outer.as_ref()?.borrow().get(&ancestor).copied())
        });
        if let Some((_, gpui::Length::Definite(top))) = self.sticky
            && let Some(port) = port
        {
            placed.origin.y = placed
                .origin
                .y
                .max(port.origin.y + top.to_pixels(port.size.height.into(), window.rem_size()));
        }
        self.bounds.borrow_mut().insert(self.node, placed);
        window.with_element_offset(placed.origin - bounds.origin, |window| {
            self.child.prepaint(window, cx)
        });
    }
    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        (): &mut (),
        (): &mut (),
        window: &mut Window,
        cx: &mut App,
    ) {
        self.child.paint(window, cx);
        if let Some(border) = &self.border {
            border.paint(bounds, window, cx);
        }
    }
}
