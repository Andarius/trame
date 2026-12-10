#![allow(
    clippy::print_stdout,
    clippy::print_stderr,
    reason = "CLI output is the product; stderr is the app log"
)]

mod activation;
mod backend;
mod bridge;
mod data_host;
mod engine;
mod fonts;
mod force;
mod host_url;
mod io;
mod perf;
mod remote;
mod renderer;
mod terminal;
mod webview;

use engine::Engine;
use gpui::{App, Application, Bounds, WindowBounds, WindowOptions, prelude::*, px, size};

fn main() -> anyhow::Result<()> {
    trame_local::tune_allocator();
    if let Some(result) = trame_local::pg::supervisor_args() {
        return result;
    }
    if std::env::args().any(|arg| arg == "--self-test") {
        Engine::self_test().map_err(anyhow::Error::msg)?;
        println!("Hermes reconciler and timer self-test passed");
        return Ok(());
    }
    let initial = std::env::args()
        .nth(1)
        .map(|arg| activation::link(&arg).map(str::to_owned))
        .transpose()?;
    let (mut config, main) = backend::Backend::configuration()?;
    if let Some(url) = &initial
        && activation::Activation::forward(&main, url)?
    {
        return Ok(());
    }
    // POST /api/open (`tramecli open`, a run's "open in Trame") shows its view in the window
    let (open, opened) = tokio::sync::mpsc::unbounded_channel();
    config.open = Some(open);
    let mut backend = backend::Backend::start(config, main.clone())?;
    remote::init(backend.runtime.handle().clone());
    let links = activation::Activation::listen(&main, &backend.runtime, initial, opened)?;
    let (connection, events) = data_host::DataHost::attach(&backend).map_err(anyhow::Error::msg)?;
    let engine = Engine::open(false).map_err(anyhow::Error::msg)?;
    let termination = backend.termination()?;
    Application::new().run(move |cx: &mut App| {
        fonts::register(cx.text_system()).expect("register bundled fonts");
        terminal::fallback::warm_up();
        gpui::set_char_fallback(terminal::fallback::interface_family);
        cx.spawn(async move |cx| {
            if termination.await.is_ok() {
                let _ = cx.update(|cx| cx.quit());
            }
        })
        .detach();
        let (title, width, height) = match std::env::var("TRAME_DESKTOP_SCREEN").as_deref() {
            Ok("webview") => ("Trame Gallery", 1440., 900.),
            Ok("gallery") if std::env::var_os("TRAME_DESKTOP_WIDE_GALLERY").is_some() => {
                ("Trame Gallery", 1440., 900.)
            }
            Ok("gallery" | "kit" | "kit-dark") => ("Trame Gallery", 900., 560.),
            Ok("probe") => ("Trame Data Probe", 900., 560.),
            _ => {
                // captures of narrow panes ask for a smaller window
                let (w, h) = std::env::var("TRAME_DESKTOP_WINDOW_SIZE")
                    .ok()
                    .and_then(|v| {
                        v.split_once('x')
                            .map(|(w, h)| (w.parse().ok(), h.parse().ok()))
                    })
                    .and_then(|(w, h)| w.zip(h))
                    .unwrap_or((1440., 900.));
                ("Trame", w, h)
            }
        };
        // a test copy gets its own title and, through its app id's .desktop file, its own icon
        let title = std::env::var("TRAME_DESKTOP_TITLE").unwrap_or_else(|_| title.into());
        let app_id =
            std::env::var("TRAME_DESKTOP_APP_ID").unwrap_or_else(|_| "trame-desktop".into());
        let bounds = Bounds::centered(None, size(px(width), px(height)), cx);
        cx.open_window(
            WindowOptions {
                app_id: Some(app_id),
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                ..Default::default()
            },
            move |window, cx| {
                window.set_window_title(&title);
                let handle = window.window_handle();
                let host = cx.new(move |cx| {
                    renderer::listen_for_links(links, handle, cx);
                    renderer::Host::new(engine, events, cx)
                });
                // the windows React opened close with the main one
                let windows = host.downgrade();
                window.on_window_should_close(cx, move |_, cx| {
                    let _ = windows.update(cx, renderer::Host::close_windows);
                    true
                });
                host
            },
        )
        .expect("open Trame window");
        // The Linux platform exits its event loop when the last window drops.
        #[cfg(not(target_os = "linux"))]
        cx.on_window_closed(|cx| {
            if cx.windows().is_empty() {
                cx.quit();
            }
        })
        .detach();
        cx.activate(true);
    });
    drop(connection);
    backend.shutdown()
}
