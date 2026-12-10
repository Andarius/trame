//! A dock shell in a window of its own: the web app opens `/?popout=<id>` (term/TermPopout.tsx).
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent};

/// `popouts.json`: the ids of the open windows, reopened at the next launch.
static SAVED: OnceLock<PathBuf> = OnceLock::new();
/// Set once the app is going: windows destroyed from then on stay saved.
static QUITTING: AtomicBool = AtomicBool::new(false);

/// Where the open windows are kept, under the data root.
pub(crate) fn init(root: &Path) {
    let _ = SAVED.set(root.join("popouts.json"));
}

/// The app is going (quit, SIGTERM, an update's restart): its windows close but reopen next launch.
pub(crate) fn quitting() {
    QUITTING.store(true, Ordering::SeqCst);
}

fn load(path: &Path) -> Vec<String> {
    std::fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice::<Vec<String>>(&b).ok())
        .unwrap_or_default()
        .into_iter()
        .filter(|id| valid(id))
        .collect()
}

fn store(change: impl FnOnce(&mut Vec<String>)) {
    let Some(path) = SAVED.get() else { return };
    let mut ids = load(path);
    let before = ids.clone();
    change(&mut ids);
    if ids == before {
        return;
    }
    let tmp = path.with_extension("json.tmp");
    let written = std::fs::write(&tmp, serde_json::to_vec(&ids).unwrap_or_default())
        .and_then(|()| std::fs::rename(&tmp, path));
    if let Err(error) = written {
        eprintln!("could not save the open terminal windows: {error}");
    }
}

/// Reopens the windows open when the app last quit, once the backend serves `port`.
pub(crate) fn reopen(
    app: &AppHandle,
    port: u16,
    data: &Path,
    allowed: impl Fn(&Url, u16) -> bool + Copy + Send + 'static,
) {
    let Some(path) = SAVED.get() else { return };
    for id in load(path) {
        let Ok(url) = format!("http://127.0.0.1:{port}/?popout={id}").parse() else {
            continue;
        };
        open(app, &id, url, data.to_owned(), move |u| allowed(u, port));
    }
}

fn valid(id: &str) -> bool {
    !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// The shell id a `window.open` from the app asks a window for, when the URL is one.
pub(crate) fn requested(url: &Url, port: u16) -> Option<String> {
    if url.scheme() != "http" || url.host_str() != Some("127.0.0.1") || url.port() != Some(port) {
        return None;
    }
    let id = url
        .query_pairs()
        .find(|(k, _)| k == "popout")?
        .1
        .into_owned();
    // it becomes part of a window label
    valid(&id).then_some(id)
}

/// Raises the shell's window, or opens it; closing it gives the shell back to the main window's dock.
pub(crate) fn open(
    app: &AppHandle,
    id: &str,
    url: Url,
    data: PathBuf,
    allowed: impl Fn(&Url) -> bool + Send + 'static,
) {
    let label = format!("term-{id}");
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.unminimize();
        let _ = window.set_focus();
        return;
    }
    let closing = app.clone();
    let close_label = label.clone();
    let built = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(url))
        .data_directory(data)
        .title("Terminal")
        .inner_size(900.0, 560.0)
        .on_document_title_changed(|window, title| {
            let _ = window.set_title(&title);
        })
        .on_navigation(move |url| {
            // TermPopout's way to close: WebKitGTK's window.close() would leave an empty window
            if url.query().is_some_and(|q| q.starts_with("popout-close")) {
                if let Some(window) = closing.get_webview_window(&close_label) {
                    let _ = window.close();
                }
                return false;
            }
            allowed(url)
        })
        .build();
    let window = match built {
        Ok(window) => window,
        Err(error) => return eprintln!("could not open a terminal window: {error}"),
    };
    store(|ids| {
        if !ids.iter().any(|x| x == id) {
            ids.push(id.to_owned());
        }
    });
    let (app, id) = (app.clone(), id.to_owned());
    let dropped = window.clone();
    window.on_window_event(move |event| {
        crate::file_drop::forward(&dropped, event);
        if !matches!(event, WindowEvent::Destroyed) {
            return;
        }
        if !QUITTING.load(Ordering::SeqCst) {
            store(|ids| ids.retain(|x| *x != id));
        }
        // the dock takes the shell back; the page may not have said so itself
        if let Some(main) = app.get_webview_window("main") {
            let message = serde_json::json!({ "close": id });
            let _ = main.eval(format!(
                "new BroadcastChannel('trame:term-popout').postMessage({message})"
            ));
        }
    });
}

/// Closes every terminal window, before the main one goes; they reopen at the next launch.
pub(crate) fn close_all(app: &AppHandle) {
    quitting();
    for (label, window) in app.webview_windows() {
        if label.starts_with("term-") {
            let _ = window.destroy();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{load, requested};

    #[test]
    fn load_keeps_only_ids_fit_for_a_window_label() {
        let dir = std::env::temp_dir().join(format!("trame-popouts-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("popouts.json");
        std::fs::write(&path, r#"["g-0199-ab","0199","a/b",""]"#).unwrap();
        assert_eq!(load(&path), ["g-0199-ab", "0199"]);
        std::fs::write(&path, "not json").unwrap();
        assert_eq!(load(&path), Vec::<String>::new());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn requested_takes_only_app_popout_urls() {
        let at = |u: &str| requested(&u.parse().unwrap(), 4100);
        assert_eq!(
            at("http://127.0.0.1:4100/?popout=0199-ab"),
            Some("0199-ab".into())
        );
        assert_eq!(at("http://127.0.0.1:4101/?popout=0199"), None);
        assert_eq!(at("https://example.com/?popout=0199"), None);
        assert_eq!(at("http://127.0.0.1:4100/?popout=a/b"), None);
        assert_eq!(at("http://127.0.0.1:4100/?page=1"), None);
    }
}
