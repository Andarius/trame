use crate::routes::{Native, json_response};
use axum::{
    body::Body,
    http::{Request, StatusCode},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};

pub mod api;
#[path = "plugins/local.gen.rs"]
mod local_gen;
pub mod notebook;
pub mod process;
#[cfg(feature = "wasm-plugins")]
pub mod wasm;

use api::{Owned, Plugin, classify};

/// The WebAssembly packages of the running backend, and `(folder, error)` for those that failed.
#[cfg(feature = "wasm-plugins")]
#[derive(Default)]
struct WasmLoaded {
    plugins: Vec<&'static wasm::WasmPlugin>,
    failed: Vec<(String, String)>,
}

#[cfg(feature = "wasm-plugins")]
static WASM: std::sync::RwLock<WasmLoaded> = std::sync::RwLock::new(WasmLoaded {
    plugins: Vec::new(),
    failed: Vec::new(),
});

#[cfg(feature = "wasm-plugins")]
fn wasm_loaded() -> Vec<&'static wasm::WasmPlugin> {
    WASM.read().map(|w| w.plugins.clone()).unwrap_or_default()
}

#[cfg(feature = "wasm-plugins")]
fn wasm_plugins() -> impl Iterator<Item = &'static dyn Plugin> {
    wasm_loaded().into_iter().map(|p| p as &'static dyn Plugin)
}
#[cfg(not(feature = "wasm-plugins"))]
fn wasm_plugins() -> impl Iterator<Item = &'static dyn Plugin> {
    std::iter::empty()
}

fn compiled() -> impl Iterator<Item = &'static dyn Plugin> {
    let first_party: [&'static dyn Plugin; 1] = [&notebook::PLUGIN];
    first_party
        .into_iter()
        .chain(local_gen::LOCAL.iter().copied())
}

/// The packages of the running backend that run as their own process, and `(folder, error)` for
/// those that cannot.
#[derive(Default)]
struct Processes {
    plugins: Vec<&'static process::ProcessPlugin>,
    failed: Vec<(String, String)>,
}

static PROCESSES: std::sync::RwLock<Processes> = std::sync::RwLock::new(Processes {
    plugins: Vec::new(),
    failed: Vec::new(),
});

fn processes() -> Vec<&'static process::ProcessPlugin> {
    PROCESSES
        .read()
        .map(|p| p.plugins.clone())
        .unwrap_or_default()
}

/// Every plugin: first-party ones, the ones composed from plugins.local.json, then the installed
/// packages, `<root>/plugins/native` before `<root>/plugins/wasm`.
pub fn registry() -> impl Iterator<Item = &'static dyn Plugin> {
    compiled()
        .chain(processes().into_iter().map(|p| p as &'static dyn Plugin))
        .chain(wasm_plugins())
}

#[cfg(feature = "wasm-plugins")]
fn leak(s: String) -> &'static str {
    Box::leak(s.into_boxed_str())
}

/// Runs `fut` to completion from synchronous code on any thread: a multi-thread runtime's
/// worker, a blocking thread, a current-thread runtime (tests) or no runtime at all.
fn block_on<T: Send>(fut: impl Future<Output = T> + Send) -> T {
    use tokio::runtime::{Handle, RuntimeFlavor};
    match Handle::try_current() {
        Ok(h) if h.runtime_flavor() == RuntimeFlavor::MultiThread => {
            tokio::task::block_in_place(|| h.block_on(fut))
        }
        _ => std::thread::scope(|s| {
            s.spawn(|| {
                tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .expect("a runtime starts")
                    .block_on(fut)
            })
            .join()
            .expect("plugin call thread")
        }),
    }
}

fn load_process(
    folder: &std::path::Path,
    taken: &[&str],
) -> Result<&'static process::ProcessPlugin, String> {
    process::load(folder, taken).map_err(|e| format!("{e:#}"))
}

/// Reads the installed packages at each backend start, like [`load_wasm`]; `start_all` runs them.
pub fn load_processes(root: &std::path::Path) {
    let mut loaded = Processes::default();
    let taken: Vec<_> = compiled().map(api::Plugin::id).collect();
    for folder in process::folders(root) {
        let name = folder.file_name().unwrap_or_default().to_string_lossy();
        match load_process(&folder, &taken) {
            Ok(p) => loaded.plugins.push(p),
            Err(e) => {
                eprintln!("plugin {name}: {e}");
                loaded.failed.push((name.into_owned(), e));
            }
        }
    }
    if let Ok(mut p) = PROCESSES.write() {
        *p = loaded;
    }
}

/// `POST /api/plugins/<id>/reload`: runs the package now installed at `<root>/plugins/native/<id>`
/// in place of the one running and answers once it serves, or stops it once its folder is gone.
async fn reload(state: &Native, id: &str) -> Response {
    static ONE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _one = ONE.lock().await;
    let folder = process::folders(&state.root)
        .into_iter()
        .find(|f| f.file_name().is_some_and(|n| n == id));
    let running = processes().into_iter().find(|p| api::Plugin::id(*p) == id);
    let listed = PROCESSES
        .read()
        .is_ok_and(|p| p.failed.iter().any(|(name, _)| name == id));
    if folder.is_none() && running.is_none() && !listed {
        return json_response(404, json!({"error": "no such package"}));
    }
    let taken: Vec<_> = compiled()
        .chain(wasm_plugins())
        .map(api::Plugin::id)
        .collect();
    // checked first: a broken package leaves the running one alone
    let next = match folder.map(|f| load_process(&f, &taken)).transpose() {
        Ok(next) => next,
        Err(error) => return json_response(400, json!({"error": error})),
    };
    if let Some(old) = running {
        let _ = crate::blocking::spawn(move || api::Plugin::stop(old)).await;
    }
    if let Some(next) = next {
        api::Plugin::start(next, state.plugin());
    }
    if let Ok(mut p) = PROCESSES.write() {
        p.plugins.retain(|p| api::Plugin::id(*p) != id);
        p.plugins.extend(next);
        p.failed.retain(|(name, _)| name != id);
    }
    let Some(next) = next else {
        return json_response(200, json!({"removed": id}));
    };
    match next.started().await {
        Ok(()) => json_response(200, process_manifest(next, &state.settings)),
        Err(error) => json_response(502, json!({"error": error})),
    }
}

fn process_manifest(p: &'static process::ProcessPlugin, settings: &std::path::Path) -> Value {
    with_extra(api::manifest(p, settings), p.extra_manifest())
}

fn with_extra(mut manifest: Value, extra: Value) -> Value {
    if let (Some(m), Value::Object(extra)) = (manifest.as_object_mut(), extra) {
        m.extend(extra);
    }
    manifest
}

fn failed_manifest((id, error): (String, String)) -> Value {
    json!({"id": id, "label": id, "glyph": "!", "description": "", "enabled": false,
           "badge": null, "error": error})
}

/// Compiles the installed WebAssembly packages at each backend start (the desktop restarts the
/// backend on a workspace switch; the previous run's packages are left leaked).
#[cfg_attr(
    not(feature = "wasm-plugins"),
    allow(clippy::unused_async, reason = "nothing to load without the runtime")
)]
pub async fn load_wasm(root: &std::path::Path) {
    #[cfg(feature = "wasm-plugins")]
    {
        let taken: Vec<_> = compiled()
            .map(api::Plugin::id)
            .chain(processes().into_iter().map(api::Plugin::id))
            .collect();
        let (loaded, failed) = wasm::load_all(root, &taken).await;
        let plugins = loaded
            .into_iter()
            .map(|p| &*Box::leak(Box::new(p)))
            .collect();
        if let Ok(mut w) = WASM.write() {
            *w = WasmLoaded { plugins, failed };
        }
    }
    #[cfg(not(feature = "wasm-plugins"))]
    let _ = root;
}

fn find(id: &str) -> Option<&'static dyn Plugin> {
    registry().find(|p| p.id() == id)
}

pub use trame_plugin::encode;

/// The composed plugins' frontend bundle, installed by `just plugins-install`.
pub fn web_dir(root: &std::path::Path) -> std::path::PathBuf {
    root.join("plugins/web")
}

pub(crate) fn mark_roles() -> Vec<crate::pages::MarkRule> {
    local_gen::MARK_ROLES
        .iter()
        .filter_map(|(mark, value, role)| {
            Some(crate::pages::MarkRule {
                mark: (*mark).to_owned(),
                value: regex::Regex::new(value).ok()?,
                role: (*role).to_owned(),
            })
        })
        .collect()
}

/// Starts the plugin tasks.
pub fn start_all(native: &Native) -> Vec<tokio::task::JoinHandle<()>> {
    registry()
        .filter_map(|p| p.start(native.plugin()))
        .collect()
}

/// Trame is exiting.
pub fn stop_all() {
    for p in registry() {
        p.stop();
    }
}

/// A package's own `plugin.<ext>` (`<id>.js` / `<id>.css`), served apart from the composed bundle
/// so one broken package cannot take the others down.
fn package_web_file(name: &str) -> Option<(std::path::PathBuf, &'static str)> {
    let (id, ext) = name.rsplit_once('.')?;
    let content_type = match ext {
        "js" => "text/javascript",
        "css" => "text/css",
        _ => return None,
    };
    if let Some(p) = processes().into_iter().find(|p| api::Plugin::id(*p) == id) {
        return Some((p.web_file(ext)?, content_type));
    }
    #[cfg(feature = "wasm-plugins")]
    if let Some(p) = wasm_loaded()
        .into_iter()
        .find(|p| api::Plugin::id(*p) == id)
    {
        return Some((p.web_file(ext)?, content_type));
    }
    None
}

async fn send_file(path: &std::path::Path, content_type: &'static str) -> Response {
    match tokio::fs::read(path).await {
        Ok(bytes) => (
            StatusCode::OK,
            [
                ("content-type", content_type),
                ("cache-control", "no-store"),
            ],
            bytes,
        )
            .into_response(),
        Err(_) => json_response(404, json!({"error":"not installed"})),
    }
}

// the composed plugins' frontend bundle, installed by `just plugins-install`
async fn web_file(root: &std::path::Path, name: &str) -> Response {
    let content_type = match name {
        "plugins.js" => "text/javascript",
        "plugins.css" => "text/css",
        _ => return json_response(404, json!({"error":"not found"})),
    };
    send_file(&web_dir(root).join(name), content_type).await
}

pub fn owns(_method: &str, path: &str) -> bool {
    path == "/api/plugins" || path.starts_with("/api/plugins/")
}

/// `GET /api/plugins` entries: every plugin, then the packages that failed to load (with their
/// `error`, so the plugins page can say why one is missing).
pub fn manifest_list(settings: &std::path::Path) -> Vec<Value> {
    let mut list: Vec<Value> = compiled().map(|p| api::manifest(p, settings)).collect();
    list.extend(
        processes()
            .into_iter()
            .map(|p| process_manifest(p, settings)),
    );
    #[cfg(feature = "wasm-plugins")]
    list.extend(
        wasm_loaded()
            .into_iter()
            .map(|p| with_extra(api::manifest(p, settings), p.extra_manifest())),
    );
    let failed = PROCESSES
        .read()
        .map(|p| p.failed.clone())
        .unwrap_or_default();
    list.extend(failed.into_iter().map(failed_manifest));
    #[cfg(feature = "wasm-plugins")]
    {
        let failed = WASM.read().map(|w| w.failed.clone()).unwrap_or_default();
        list.extend(failed.into_iter().map(failed_manifest));
    }
    list
}

fn manifests(state: &Native) -> Response {
    json_response(200, Value::Array(manifest_list(&state.settings)))
}

async fn json_body(req: Request<Body>) -> Option<Value> {
    let bytes = axum::body::to_bytes(req.into_body(), 1 << 20).await.ok()?;
    Some(serde_json::from_slice::<Value>(&bytes).unwrap_or_else(|_| json!({})))
}

pub async fn serve(state: Native, req: Request<Body>) -> Response {
    let path = req.uri().path().to_owned();
    if let Some(name) = path.strip_prefix("/api/plugins/web/wasm/") {
        return match package_web_file(name) {
            Some((file, content_type)) => send_file(&file, content_type).await,
            None => json_response(404, json!({"error":"not found"})),
        };
    }
    if let Some(name) = path.strip_prefix("/api/plugins/web/") {
        return web_file(&state.root, name).await;
    }
    if path == "/api/plugins" {
        return manifests(&state);
    }
    let rest = path.strip_prefix("/api/plugins/").unwrap_or("");
    let (id, sub) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    if sub == "/reload" && req.method() == "POST" {
        return reload(&state, id).await;
    }
    let Some(plugin) = find(id) else {
        return json_response(404, json!({"error":"unknown plugin"}));
    };
    let slice = crate::settings::plugin(&state.settings, plugin.id());
    let method = req.method().as_str().to_owned();
    match classify(plugin, sub, &method, slice["enabled"] == true) {
        Owned::Enable => {
            let Some(body) = json_body(req).await else {
                return json_response(400, json!({"error":"body unavailable"}));
            };
            let enabled = body["enabled"] == true;
            if let Err(e) = crate::settings::save_plugin(
                &state.settings,
                plugin.id(),
                &json!({"enabled": enabled}),
            ) {
                return json_response(500, json!({"error": e.to_string()}));
            }
            if enabled {
                plugin.on_enabled(&state.plugin());
            }
            json_response(200, json!({"enabled": enabled}))
        }
        Owned::Settings => {
            if method == "POST" {
                let Some(body) = json_body(req).await else {
                    return json_response(400, json!({"error":"body unavailable"}));
                };
                let patch = plugin.sanitize(&body, &slice);
                if let Err(e) = crate::settings::save_plugin(&state.settings, plugin.id(), &patch) {
                    return json_response(500, json!({"error": e.to_string()}));
                }
            }
            let slice = crate::settings::plugin(&state.settings, plugin.id());
            let mut view = plugin.settings_view(&slice);
            view["enabled"] = json!(slice["enabled"] == true);
            json_response(200, view)
        }
        Owned::Gated => json_response(403, json!({"error":"plugin disabled"})),
        Owned::Cli => {
            let Some(body) = json_body(req).await else {
                return json_response(400, json!({"error":"body unavailable"}));
            };
            match api::cli_call(plugin, &body) {
                Ok((name, args)) => {
                    let reply = Box::pin(plugin.command(state.plugin(), name, args)).await;
                    json_response(
                        200,
                        json!({"code": reply.code, "text": reply.text, "json": reply.json}),
                    )
                }
                Err(error) => json_response(400, json!({"error": error})),
            }
        }
        // boxed: the proxying plugins' futures would otherwise bloat every plugin request
        Owned::Route => Box::pin(plugin.route(state.plugin(), sub.to_owned(), req)).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn block_on_runs_from_any_thread_or_runtime() {
        let work = || {
            block_on(async {
                tokio::task::yield_now().await;
                7
            })
        };
        assert_eq!(work(), 7, "no runtime");
        for runtime in [
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap(),
            tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .unwrap(),
        ] {
            assert_eq!(
                runtime.block_on(async { work() }),
                7,
                "{:?}",
                runtime.handle().runtime_flavor()
            );
        }
    }

    #[tokio::test]
    async fn plugin_web_serves_only_the_bundle_files() {
        let root = crate::scratch_root(
            &crate::workspace().join(format!(".scratch/plugin-web-{}", uuid::Uuid::new_v4())),
        )
        .unwrap();
        let web = web_dir(&root);
        std::fs::create_dir_all(&web).unwrap();
        std::fs::write(web.join("plugins.js"), "js").unwrap();
        std::fs::write(web.join("other.js"), "js").unwrap();
        std::fs::write(root.join("settings.json"), "{}").unwrap();
        for (name, status) in [
            ("plugins.js", 200),
            ("plugins.css", 404),
            ("other.js", 404),
            ("../../settings.json", 404),
        ] {
            assert_eq!(
                web_file(&root, name).await.status().as_u16(),
                status,
                "{name}"
            );
        }
        std::fs::remove_dir_all(root).unwrap();
    }
}
