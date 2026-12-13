use gpui::{
    AnyElement, App, Element, ElementId, EntityId, GlobalElementId, InspectorElementId,
    IntoElement, LayoutId, Window, WindowId,
};
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    sync::LazyLock,
    time::{Duration, Instant},
};

// Spinners and pulses redraw at this rate: a frame each would redraw the whole window ~60/s.
const TICK: Duration = Duration::from_millis(100);

static START: LazyLock<Instant> = LazyLock::new(Instant::now);

thread_local! {
    // views to notify at each window's next tick
    static PENDING: RefCell<HashMap<WindowId, HashSet<EntityId>>> = RefCell::default();
}

/// Time since the first animation, the clock spinners and pulses share.
pub(super) fn elapsed() -> Duration {
    START.elapsed()
}

/// Redraw the view being painted at the window's next tick; call it during layout, prepaint or paint.
pub(super) fn request(window: &mut Window, cx: &mut App) {
    let view = window.current_view();
    let id = window.window_handle().window_id();
    let first = PENDING.with_borrow_mut(|pending| {
        let views = pending.entry(id).or_default();
        let first = views.is_empty();
        views.insert(view);
        first
    });
    if !first {
        return;
    }
    window
        .spawn(cx, async move |cx| {
            cx.background_executor().timer(TICK).await;
            let views = PENDING
                .with_borrow_mut(|pending| pending.remove(&id))
                .unwrap_or_default();
            cx.update(|_, cx| views.into_iter().for_each(|view| cx.notify(view)))
                .ok();
        })
        .detach();
}

/// Tailwind's pulse: opacity .5 and back every 2 s, here between .5 and 1.
pub(super) fn pulse_opacity() -> f32 {
    let t = elapsed().as_secs_f32() / 2.0;
    0.75 + 0.25 * (t * std::f32::consts::TAU).cos()
}

/// Wraps an element so its view redraws at the next tick.
pub(super) struct Ticking(pub(super) AnyElement);

impl IntoElement for Ticking {
    type Element = Self;

    fn into_element(self) -> Self {
        self
    }
}

impl Element for Ticking {
    type RequestLayoutState = ();
    type PrepaintState = ();

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, ()) {
        request(window, cx);
        (self.0.request_layout(window, cx), ())
    }

    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        _: gpui::Bounds<gpui::Pixels>,
        &mut (): &mut (),
        window: &mut Window,
        cx: &mut App,
    ) {
        self.0.prepaint(window, cx);
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        _: gpui::Bounds<gpui::Pixels>,
        &mut (): &mut (),
        &mut (): &mut (),
        window: &mut Window,
        cx: &mut App,
    ) {
        self.0.paint(window, cx);
    }
}
