// Use the renderer's normal turn so commits invalidate the view and reschedule timers.
use super::{Host, Turn};
use gpui::{Context, Task};

// dropping the task stops delivery: a reloaded engine must not get the old one's replies
pub(super) fn listen_for_io(
    events: async_channel::Receiver<String>,
    cx: &mut Context<Host>,
) -> Task<()> {
    cx.spawn(async move |host, app| {
        while let Ok(event) = events.recv().await {
            if host
                .update(app, |host, cx| {
                    host.turn(Turn::Event(0, c"__trameIoEvent", &event), cx);
                })
                .is_err()
            {
                break;
            }
        }
    })
}

pub(crate) fn listen_for_links(
    links: async_channel::Receiver<String>,
    window: gpui::AnyWindowHandle,
    cx: &mut Context<Host>,
) {
    cx.spawn(async move |host, app| {
        while let Ok(url) = links.recv().await {
            // a window link raises the window it opens, not the main one
            if !url.starts_with("trame://window/") {
                let _ = window.update(app, |_, window, _| window.activate_window());
            }
            if host
                .update(app, |host, cx| {
                    let payload = serde_json::Value::String(url).to_string();
                    host.turn(Turn::Event(0, c"hostOpenLink", &payload), cx);
                })
                .is_err()
            {
                break;
            }
        }
    })
    .detach();
}
