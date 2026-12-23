#![allow(
    clippy::print_stdout,
    clippy::print_stderr,
    reason = "CLI output is the product; stderr is the app log"
)]
//! The GPUI shell: renderer, Hermes engine and terminals, built apart from the backend.

mod activation;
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
mod script_cache;
mod terminal;
mod webview;

use engine::Engine;
use gpui::{App, Bounds, TextRenderingMode, WindowBounds, WindowOptions, prelude::*, px, size};
use std::path::{Path, PathBuf};

pub use activation::link;

/// The backend the shell talks to.
pub struct Backend<'a> {
    pub runtime: &'a tokio::runtime::Runtime,
    /// The workspace's main data dir, where the activation socket lives.
    pub main: &'a Path,
    pub base: &'a str,
    pub root: &'a Path,
    pub preferences: PathBuf,
}

/// Runs the Hermes reconciler and timer self-test.
pub fn self_test() -> Result<(), String> {
    Engine::self_test()
}

/// Hands `url` to a running Trame of the workspace `main`; false when none is running.
pub fn forward(main: &Path, url: &str) -> anyhow::Result<bool> {
    activation::Activation::forward(main, url)
}

/// Opens the main window and runs the event loop until it closes or `termination` resolves.
pub fn run(
    backend: &Backend<'_>,
    initial: Option<String>,
    opened: tokio::sync::mpsc::UnboundedReceiver<String>,
    termination: tokio::task::JoinHandle<()>,
) -> anyhow::Result<()> {
    remote::init(backend.runtime.handle().clone());
    let (send_link, links) =
        activation::Activation::listen(backend.main, backend.runtime, initial, opened)?;
    let (connection, events) = data_host::DataHost::attach(
        backend.runtime.handle(),
        backend.base,
        backend.root,
        backend.preferences.clone(),
    )
    .map_err(anyhow::Error::msg)?;
    let engine = Engine::open(false).map_err(anyhow::Error::msg)?;
    let application = gpui_platform::application();
    // macOS delivers trame:// links as Apple Events, not argv
    application.on_open_urls(move |urls| {
        for url in urls {
            if link(&url).is_ok() {
                let _ = send_link.try_send(url);
            }
        }
    });
    application.run(move |cx: &mut App| {
        // keeps the grayscale text of GPUI 0.2 (0.3 defaults to subpixel on Linux)
        cx.set_text_rendering_mode(TextRenderingMode::Grayscale);
        fonts::register(cx.text_system()).expect("register bundled fonts");
        terminal::fallback::warm_up();
        gpui::set_char_fallback(terminal::fallback::interface_family);
        terminal::follow_desktop_hinting(cx);
        cx.spawn(async move |cx| {
            if termination.await.is_ok() {
                cx.update(|cx| cx.quit());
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
        let opened = cx.open_window(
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
        );
        // the window opens on a later turn of the event loop
        cx.spawn(async move |_| opened.await.expect("open Trame window"))
            .detach();
        // The Linux platform exits its event loop when the last window drops.
        #[cfg(not(target_os = "linux"))]
        cx.on_window_closed(|cx, _| {
            if cx.windows().is_empty() {
                cx.quit();
            }
        })
        .detach();
        cx.activate(true);
    });
    drop(connection);
    Ok(())
}
