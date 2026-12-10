// A `contain-strict` or `contain-content` box's children render in a GPUI view of their own. GPUI
// reuses a view's layout and paint from the last frame while it is clean, so a change elsewhere in
// the window no longer lays out every element. A strict box's size must not depend on its children
// (CSS size containment): the cached view is laid out at the box's size without them. A content
// box is as high as its children were when the view last rendered, and renders again when they
// change.
use super::{Host, Inherited, layers::BoundsMap, style::Contain};
use crate::bridge::{Id, Tree};
use gpui::{
    AnyElement, AnyView, App, AppContext, Bounds, Context, Element, ElementId, Entity,
    GlobalElementId, InspectorElementId, IntoElement, LayoutId, Pixels, Render, StyleRefinement,
    Styled, WeakEntity, Window, div, px,
};
use std::{cell::Cell, collections::HashMap, rc::Rc};

/// The view that renders one region's children.
pub(super) struct Region {
    host: WeakEntity<Host>,
    node: Id,
}

impl Render for Region {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let node = self.node;
        match self.host.upgrade() {
            Some(host) => host
                .update(cx, |host, cx| host.render_region(node, window, cx))
                .into_any_element(),
            None => div().into_any_element(),
        }
    }
}

pub(super) struct Entry {
    view: Entity<Region>,
    dirty: bool,
    /// Its content changed, so a content box's height is not known until it renders.
    data: bool,
    /// What the box's last render passed down, and the box's flex container style.
    pub inherited: Inherited,
    pub container: StyleRefinement,
    pub kind: Contain,
    /// A content box's last rendered children height, and the height its cached view stood for.
    height: Rc<Cell<f32>>,
    used: Rc<Cell<f32>>,
    /// Painted bounds of the nodes inside, kept while GPUI reuses the region.
    pub bounds: BoundsMap,
    /// Regions this one emitted in its last render.
    pub children: Vec<Id>,
}

#[derive(Default)]
pub(super) struct Regions {
    entries: HashMap<Id, Entry>,
    invalidated: Vec<gpui::EntityId>,
    // strict regions that rendered inline this frame, to render once more cached while idle
    recache: Vec<Id>,
}

pub(super) fn contain_of(tree: &Tree, id: Id) -> Option<Contain> {
    let class = tree.nodes.get(&id)?.props.class_name.as_deref()?;
    class
        .split_ascii_whitespace()
        .rev()
        .find_map(|c| match c {
            "contain-strict" => Some(Contain::Strict),
            "contain-content" => Some(Contain::Content),
            "contain-none" => Some(Contain::None),
            _ => None,
        })
        .filter(|c| *c != Contain::None)
}

/// Whether a child is positioned against the box itself, so it stays outside the region's view.
pub(super) fn is_floating(tree: &Tree, id: Id) -> bool {
    tree.nodes
        .get(&id)
        .and_then(|node| node.props.class_name.as_deref())
        .is_some_and(|class| {
            class
                .split_ascii_whitespace()
                .any(|c| c == "absolute" || c == "fixed")
        })
}

impl Regions {
    /// After a commit: views for new regions, and every region holding a touched node is dirty.
    pub(super) fn committed(&mut self, tree: &Tree, touched: &[Id], cx: &mut Context<Host>) {
        self.entries.retain(|id, _| tree.nodes.contains_key(id));
        for &id in touched {
            if let Some(kind) = contain_of(tree, id)
                && !self.entries.contains_key(&id)
            {
                let host = cx.weak_entity();
                self.entries.insert(
                    id,
                    Entry {
                        view: cx.new(|_| Region { host, node: id }),
                        dirty: true,
                        data: true,
                        inherited: Inherited::default(),
                        container: StyleRefinement::default(),
                        kind,
                        height: Rc::default(),
                        used: Rc::default(),
                        bounds: BoundsMap::default(),
                        children: Vec::new(),
                    },
                );
            }
            self.mark(tree, id);
            self.mark_data(tree, id);
        }
    }

    fn mark_data(&mut self, tree: &Tree, id: Id) {
        let mut current = Some(id);
        while let Some(id) = current {
            if let Some(entry) = self.entries.get_mut(&id) {
                entry.data = true;
            }
            current = tree.nodes.get(&id).and_then(|node| node.parent);
        }
    }

    /// Cached views that must render again in the frame being built; draining them.
    pub(super) fn take_invalidated(&mut self) -> Vec<gpui::EntityId> {
        std::mem::take(&mut self.invalidated)
    }

    pub(super) fn take_recache(&mut self) -> Vec<Id> {
        std::mem::take(&mut self.recache)
    }

    /// `id` and its ancestors' regions render again next frame.
    pub(super) fn mark(&mut self, tree: &Tree, id: Id) {
        let mut current = Some(id);
        while let Some(id) = current {
            if let Some(entry) = self.entries.get_mut(&id) {
                entry.dirty = true;
            }
            current = tree.nodes.get(&id).and_then(|node| node.parent);
        }
    }

    pub(super) fn mark_all(&mut self) {
        for entry in self.entries.values_mut() {
            entry.dirty = true;
        }
    }

    pub(super) fn has(&self, id: Id) -> bool {
        self.entries.contains_key(&id)
    }

    pub(super) fn get(&self, id: Id) -> Option<&Entry> {
        self.entries.get(&id)
    }

    pub(super) fn get_mut(&mut self, id: Id) -> Option<&mut Entry> {
        self.entries.get_mut(&id)
    }

    /// The element for a region's children: its cached view unless it must render again.
    pub(super) fn element(
        &mut self,
        id: Id,
        inherited: Inherited,
        container: StyleRefinement,
    ) -> AnyView {
        let entry = self.entries.get_mut(&id).expect("a region entry");
        let content = entry.kind == Contain::Content;
        let height = entry.height.get();
        // what the cached view cannot see changed, or a content box has no height yet
        let stale = entry.inherited != inherited
            || entry.container != container
            || (content && (height <= 0. || entry.data));
        if (stale || entry.dirty) && crate::perf::enabled() {
            let why = if stale { "inline" } else { "dirty" };
            crate::perf::mark(format_args!("region node={id} why={why}"));
        }
        let dirty = entry.dirty;
        entry.dirty = false;
        entry.data = false;
        entry.inherited = inherited;
        let view = AnyView::from(entry.view.clone());
        if stale {
            if !content {
                self.recache.push(id);
            }
            entry.container = container;
            // an uncached view renders inline now; the next frame caches it again
            entry.used.set(0.);
            return view;
        }
        if dirty {
            self.invalidated.push(entry.view.entity_id());
        }
        if content {
            entry.used.set(height);
            view.cached(container.w_full().h(px(height)).flex_shrink_0())
        } else {
            view.cached(container.size_full())
        }
    }

    /// The bounds maps of `roots` and the regions they emitted, recursively.
    pub(super) fn visible_bounds(&self, roots: &[Id]) -> Vec<BoundsMap> {
        let mut out = Vec::new();
        let mut stack = roots.to_vec();
        while let Some(id) = stack.pop() {
            if let Some(entry) = self.entries.get(&id) {
                out.push(entry.bounds.clone());
                stack.extend(&entry.children);
            }
        }
        out
    }

    pub(super) fn clear(&mut self) {
        self.entries.clear();
    }
}

/// The flex container part of a box's style, which its region's root takes on.
pub(super) fn container(style: &StyleRefinement) -> StyleRefinement {
    StyleRefinement {
        display: style.display,
        flex_direction: style.flex_direction,
        flex_wrap: style.flex_wrap,
        align_items: style.align_items,
        align_content: style.align_content,
        justify_content: style.justify_content,
        gap: style.gap.clone(),
        ..Default::default()
    }
}

/// Records a content region's height after it renders, and asks for a render when a cached
/// view's remembered height no longer fits.
pub(super) struct Probe {
    pub child: AnyElement,
    pub node: Id,
    pub height: Rc<Cell<f32>>,
    pub used: Rc<Cell<f32>>,
    pub host: WeakEntity<Host>,
}

impl IntoElement for Probe {
    type Element = Self;

    fn into_element(self) -> Self::Element {
        self
    }
}

impl Element for Probe {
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
        self.child.prepaint(window, cx);
        let height = f32::from(bounds.size.height);
        self.height.set(height);
        let used = self.used.replace(0.);
        if used > 0. && (used - height).abs() > 0.5 {
            let (host, node) = (self.host.clone(), self.node);
            cx.defer(move |cx| {
                let _ = host.update(cx, |host, cx| {
                    host.regions.mark(host.engine.tree(), node);
                    cx.notify();
                });
            });
        }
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
        self.child.paint(window, cx);
    }
}

impl Regions {
    /// The probe that records a content region's height, around its rendered `child`.
    pub(super) fn probe(&self, node: Id, child: AnyElement, host: WeakEntity<Host>) -> AnyElement {
        let Some(entry) = self
            .entries
            .get(&node)
            .filter(|e| e.kind == Contain::Content)
        else {
            return child;
        };
        Probe {
            child,
            node,
            height: entry.height.clone(),
            used: entry.used.clone(),
            host,
        }
        .into_any_element()
    }
}
