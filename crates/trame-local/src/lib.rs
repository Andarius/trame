#![allow(
    clippy::print_stdout,
    clippy::print_stderr,
    reason = "CLI output is the product; stderr is the app log"
)]

pub mod agent;
pub use agent::shared_bots;
pub mod artifact_fetch;
pub mod artifact_links;
pub mod artifacts;
pub mod assets;
pub mod blocking;
pub mod claude_accounts;
pub mod cli;
pub mod comments;
pub mod config_io;
pub mod db;
pub mod demo;
pub mod diagnostics;
pub mod files;
pub mod fleet;
pub mod forge;
pub mod host_env;
pub mod imports;
pub use trame_core::json;
pub mod local;
mod managed_relay;
pub mod notify;
pub mod open;
pub mod pages;
pub mod perf;
pub mod pg;
pub mod platform;
pub mod plugin_updates;
pub mod plugins;
pub mod project_agents;
pub mod proxy;
pub mod pty;
mod relay_graph;
pub mod remote;
pub mod repos;
pub mod routes;
pub mod rules;
pub mod runtime;
pub mod secrets;
pub mod sessions;
pub mod settings;
pub mod share;
pub mod startup;
pub mod stats;
pub mod sync;
pub mod terminal;
pub mod token;
pub mod udb;
pub mod update;
pub mod view_usage;
pub mod web;
pub mod whats_new;

use anyhow::{Context, Result, bail, ensure};
use std::{
    fs,
    io::Write,
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::sync::oneshot;
static EXE: std::sync::LazyLock<Option<PathBuf>> =
    std::sync::LazyLock::new(|| std::env::current_exe().ok());

/// This binary's path as it was at launch: after an update swaps the install, it names the new build.
pub fn exe() -> std::io::Result<PathBuf> {
    EXE.clone()
        .ok_or_else(|| std::io::Error::other("this binary's path is unknown"))
}

/// Record [`exe`] now, before an update can move the running file; call first thing in `main`.
pub fn pin_exe() {
    std::sync::LazyLock::force(&EXE);
}

/// Cap glibc malloc arenas so each blocking thread does not keep its own peak heap; call before spawning threads.
/// Call before any thread is spawned.
#[allow(unsafe_code, reason = "glibc mallopt")]
pub fn tune_allocator() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    // SAFETY: mallopt only sets an allocator tunable; no threads exist yet
    unsafe {
        libc::mallopt(libc::M_ARENA_MAX, 2);
    }
}

pub fn workspace() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .unwrap_or_else(|_| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../.."))
}

/// Require scratch confinement for debug runtimes and explicitly isolated releases.
pub fn isolated_mode() -> bool {
    cfg!(debug_assertions) || std::env::var("TRAME_ISOLATED").as_deref() == Ok("1")
}

pub fn scratch_path(path: &Path) -> Result<PathBuf> {
    let scratch = workspace().join(".scratch").canonicalize()?;
    if path
        .components()
        .any(|part| part == std::path::Component::ParentDir)
    {
        bail!("parent traversal is forbidden");
    }
    let mut ancestor = path.to_path_buf();
    let mut suffix = Vec::new();
    while !ancestor.exists() {
        suffix.push(
            ancestor
                .file_name()
                .context("missing path ancestor")?
                .to_os_string(),
        );
        if !ancestor.pop() {
            bail!("missing path ancestor");
        }
    }
    let mut root = ancestor.canonicalize()?;
    for name in suffix.iter().rev() {
        root.push(name);
    }
    if !root.starts_with(&scratch) || root == scratch {
        bail!("slice requires an isolated .scratch directory");
    }
    Ok(root)
}

pub fn scratch_root(path: &Path) -> Result<PathBuf> {
    let root = scratch_path(path)?;
    if root.join("PG_VERSION").exists() {
        bail!("expected an app directory, not a database directory");
    }
    fs::create_dir_all(&root)?;
    fs::set_permissions(&root, fs::Permissions::from_mode(0o700))?;
    Ok(root)
}

#[allow(unsafe_code, reason = "libc::kill liveness probe")]
#[allow(
    clippy::cast_possible_truncation,
    reason = "values fit by construction (timestamps, ids, pids, JS-number parity)"
)]
fn refuse_live_port(path: &Path) -> Result<()> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    let owner: serde_json::Value = serde_json::from_slice(&bytes)
        .context("existing port file is invalid; inspect it before starting")?;
    let pid = owner["pid"]
        .as_i64()
        .filter(|pid| *pid > 0 && *pid <= i64::from(i32::MAX))
        .context("existing port file has no valid PID; inspect it before starting")?
        as libc::pid_t;
    let result = unsafe { libc::kill(pid, 0) };
    let error = std::io::Error::last_os_error();
    if result == 0 || error.raw_os_error() == Some(libc::EPERM) {
        bail!("another Trame process owns the port file (pid {pid}); stop it before starting");
    }
    if error.raw_os_error() != Some(libc::ESRCH) {
        return Err(error.into());
    }
    Ok(())
}

/// The settings file of a data root (`TRACKER_SETTINGS_FILE` overrides it).
pub fn settings_file(root: &Path) -> PathBuf {
    demo::env_path("TRACKER_SETTINGS_FILE").unwrap_or_else(|| root.join("settings.json"))
}

#[derive(Clone)]
pub struct Config {
    pub root: PathBuf,
    pub pg_bin: PathBuf,
    pub port: u16,
    pub web_dir: PathBuf,
    pub desktop: bool,
    /// The demo workspace: offline, seeded from its bundle, every file under `root`.
    pub demo: bool,
    /// Asks the desktop supervisor to restart on another root (set by the desktop app).
    pub switch: Option<tokio::sync::mpsc::UnboundedSender<demo::Switch>>,
    /// Bound once by the supervisor so a restart never frees the port.
    pub listener: Option<std::sync::Arc<std::net::TcpListener>>,
    /// Receives POST /api/open queries for the window (set by the desktop app).
    pub open: Option<tokio::sync::mpsc::UnboundedSender<String>>,
}
impl Config {
    pub fn from_env() -> Result<Self> {
        let root = std::env::var_os("TRAME_LOCAL_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                if isolated_mode() {
                    return workspace().join(".scratch/dev-local");
                }
                std::env::var_os("XDG_DATA_HOME")
                    .map(PathBuf::from)
                    .unwrap_or_else(|| {
                        PathBuf::from(std::env::var_os("HOME").unwrap_or_default())
                            .join(".local/share")
                    })
                    .join("trame")
            });
        let pg_bin = std::env::var_os("TRAME_PG_BIN")
            .map(PathBuf::from)
            .unwrap_or_else(|| workspace().join(".scratch/stage0/pg18/usr/lib/postgresql/18/bin"));
        let port: u16 = std::env::var("TRACKER_PORT")
            .unwrap_or_else(|_| "0".into())
            .parse()?;
        if isolated_mode() && [8787, 5181].contains(&port) {
            bail!("reserved live-app port");
        }
        let web_dir = std::env::var_os("TRAME_WEB_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| workspace().join("app/web/dist"));
        let desktop = std::env::var("TRACKER_DESKTOP").as_deref() == Ok("1");
        // the demo workspace of this data dir, as the desktop app runs it
        let demo = std::env::var("TRAME_DEMO").as_deref() == Ok("1");
        Ok(Self {
            root: if demo { demo::root(&root) } else { root },
            pg_bin,
            port,
            web_dir,
            desktop,
            demo,
            switch: None,
            listener: None,
            open: None,
        })
    }
}

pub async fn run(
    config: Config,
    ready: oneshot::Sender<u16>,
    stop: oneshot::Receiver<()>,
) -> Result<()> {
    demo::ACTIVE.store(config.demo, std::sync::atomic::Ordering::SeqCst);
    let (config, mut pg, settings, origin) = crate::blocking::spawn(move || -> Result<_> {
        if isolated_mode() {
            scratch_path(&config.root)?;
        }
        let legacy = std::env::var_os("TRACKER_DATA_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| config.root.join("pglite"));
        if isolated_mode() {
            scratch_path(&legacy)?;
        }
        let published =
            demo::env_path("TRACKER_PORT_FILE").unwrap_or_else(|| config.root.join("port.json"));
        if isolated_mode() {
            scratch_path(&published)?;
        }
        refuse_live_port(&published)?;
        // macOS leaves pglite/ untouched: a new cluster starts empty and the hub sync refills it
        ensure!(
            !cfg!(target_os = "linux")
                || config.demo
                || !legacy.join("PG_VERSION").is_file()
                || config.root.join("postgres").exists(),
            "legacy PGlite data at {} needs migrating: run Trame v0.19.x once, then upgrade",
            legacy.display()
        );
        pg::check_staging(&config.root)?;
        let pg = pg::Pg::start(&config.root, &config.pg_bin)?;
        let settings = settings_file(&config.root);
        if isolated_mode() {
            scratch_path(&settings)?;
        }
        let origin = startup::node_id()?;
        startup::initialize(&config.root, &origin, &settings)?;
        Ok((config, pg, settings, origin))
    })
    .await??;
    let listener = match &config.listener {
        Some(shared) => tokio::net::TcpListener::from_std(shared.try_clone()?)?,
        None => tokio::net::TcpListener::bind(("127.0.0.1", config.port)).await?,
    };
    let port = listener.local_addr()?.port();
    let published =
        demo::env_path("TRACKER_PORT_FILE").unwrap_or_else(|| config.root.join("port.json"));
    if isolated_mode() {
        scratch_path(&published)?;
    }
    refuse_live_port(&published)?;
    let parent = published.parent().context("port file parent")?;
    fs::create_dir_all(parent)?;
    // written aside and renamed in, so a reader never sees a half-written file
    let tmp = parent.join(format!(".port-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| -> Result<()> {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)?;
        write!(
            file,
            "{}",
            serde_json::json!({"port":port,"pid":std::process::id()})
        )?;
        fs::rename(&tmp, &published)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result?;
    let offline = config.demo
        || std::env::var("TRAME_OFFLINE").as_deref() == Ok("1")
        || scratch_path(&config.root).is_ok();
    let sync = sync::Sync::new(
        config.root.clone(),
        settings.clone(),
        origin.clone(),
        offline,
    );
    let background = tokio::spawn(sync.clone().background());
    let realtime = tokio::spawn(sync.clone().realtime());
    let fleet = tokio::spawn(sync.clone().fleet());
    diagnostics::start();
    let native = routes::Native {
        root: config.root.clone(),
        origin,
        settings,
        sync,
        port,
        desktop: config.desktop,
        web_dir: config.web_dir.clone(),
        demo: demo::Demo::new(config.demo, config.switch.clone()),
        open: config.open.clone(),
    };
    // demo due dates must not raise desktop notifications
    let notifier = (!config.demo).then(|| tokio::spawn(notify::background(native.clone())));
    let seeder = config
        .demo
        .then(|| tokio::spawn(demo::seed(native.clone())));
    let updater = (config.desktop && !offline)
        .then(|| tokio::spawn(update::background(settings_file(&config.root))));
    // isolated (dev/test) runs must never touch the user's agent settings
    if config.desktop && !isolated_mode() && !config.demo {
        drop(tokio::task::spawn_blocking(startup::install_agent_hooks));
    }
    plugins::load_processes(&native.root);
    plugins::load_wasm(&native.root).await;
    let plugin_tasks = plugins::start_all(&native);
    // the shells open when Trame last stopped, before the UI asks for them; agents resume when shown
    if !config.demo {
        let root = native.root.clone();
        let n = blocking::spawn(move || pty::restore(&root))
            .await
            .unwrap_or(0);
        if n > 0 {
            eprintln!("terminals: reopened {n}");
        }
    }
    // agent-view runs come back stopped: resumed only when the user asks
    if config.demo {
        agent::start_writer(&native);
    } else {
        let n = agent::restore(&native).await;
        if n > 0 {
            eprintln!("agent view: restored {n} runs");
        }
    }
    agent::sharing::init(&native).await?;
    let bot_sync = (!offline && agent::enabled())
        .then(|| tokio::spawn(agent::sharing::worker(native.clone())));
    let relay_bridge = (!config.demo && agent::enabled()).then(|| tokio::spawn(agent::bridge()));
    // a dev instance answers Slack only when asked to: its bots' own apps, on real workspaces
    let slack_live = std::env::var("TRAME_SLACK_LIVE").as_deref() == Ok("1");
    let slack_bridge =
        (((!offline && !isolated_mode()) || slack_live) && agent::enabled()).then(|| {
            let native = native.clone();
            tokio::spawn(async move { agent::connector::bridge(native).await })
        });
    let schedule_loop = agent::enabled().then(|| {
        let native = native.clone();
        tokio::spawn(async move { agent::schedule::runner(native).await })
    });
    let webhook_relay = (!offline && !isolated_mode() && agent::enabled()).then(|| {
        let native = native.clone();
        tokio::spawn(async move { agent::webhook::relay_poller(native).await })
    });
    // tests and demos name a stand-in; without one they must not open anything to the internet
    let own_funnel = !offline && !config.demo && !isolated_mode();
    let has_tailscale = own_funnel || std::env::var_os("TRAME_TAILSCALE_BIN").is_some();
    let webhook_funnel = (has_tailscale && agent::enabled()).then(|| {
        let native = native.clone();
        tokio::spawn(async move { agent::funnel::keeper(native).await })
    });
    let relay = std::sync::Arc::new(managed_relay::Service::new(
        native.settings.clone(),
        &native.root,
        config.demo,
    ));
    relay.start().await;
    let term_saver = (!config.demo).then(|| tokio::spawn(pty::keep_saved(native.root.clone())));
    let mail = (!config.demo).then(|| tokio::spawn(pty::wake_agents(native.root.clone())));
    let router = proxy::router(proxy::Proxy {
        port,
        native,
        relay: relay.clone(),
    });
    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let mut server = tokio::spawn(async move {
        use axum::serve::ListenerExt as _;
        // no Nagle: a terminal keystroke or echo must not wait for the previous segment's ack
        axum::serve(listener.tap_io(|tcp| drop(tcp.set_nodelay(true))), router)
            .with_graceful_shutdown(async {
                let _ = shutdown_rx.await;
            })
            .await
    });
    let _ = ready.send(port);
    tokio::pin!(stop);
    let mut server_done = false;
    let result = loop {
        tokio::select! {
            _ = &mut stop => break Ok(()),
            outcome = &mut server => { server_done = true; break outcome.context("HTTP server task failed").and_then(|r| r.context("HTTP server failed")); },
            () = tokio::time::sleep(Duration::from_millis(200)) => {
                if !pg.is_running().unwrap_or(false) {
                    break Err(anyhow::anyhow!("PostgreSQL exited or could not be monitored"));
                }
            }
        }
    };
    let _ = shutdown_tx.send(());
    // open terminals hold WebSocket connections the graceful shutdown would wait on
    let _ = blocking::spawn(pty::shutdown).await;
    for task in [
        bot_sync,
        slack_bridge,
        relay_bridge,
        schedule_loop,
        webhook_relay,
        webhook_funnel,
    ]
    .into_iter()
    .flatten()
    {
        task.abort();
        let _ = task.await;
    }
    agent::shutdown();
    relay.shutdown().await;
    let _ = blocking::spawn(plugins::stop_all).await;
    for task in plugin_tasks.into_iter().chain(
        [updater, notifier, seeder, term_saver, mail]
            .into_iter()
            .flatten(),
    ) {
        task.abort();
        let _ = task.await;
    }
    background.abort();
    realtime.abort();
    fleet.abort();
    let _ = background.await;
    let _ = realtime.await;
    if !server_done {
        let _ = server.await;
    }
    blocking::drain().await;
    crate::blocking::spawn(move || drop(pg)).await?;
    if fs::read(&published)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .is_some_and(|value| {
            value["pid"].as_u64() == Some(u64::from(std::process::id()))
                && value["port"].as_u64() == Some(u64::from(port))
        })
    {
        let _ = fs::remove_file(published);
    }
    result
}

/// Binds the port the webview had last launch when it's free: same origin, so its localStorage carries over.
fn bind_webview_port(main: &Config) -> Result<std::net::TcpListener> {
    let bind = |port: u16| std::net::TcpListener::bind(("127.0.0.1", port));
    if main.port != 0 {
        return Ok(bind(main.port)?);
    }
    let saved = main.root.join("webview-port");
    let listener = last_webview_port(&main.root)
        .and_then(|port| bind(port).ok())
        .map_or_else(|| bind(0), Ok)?;
    let _ = fs::write(&saved, listener.local_addr()?.port().to_string());
    Ok(listener)
}

/// The port saved by the previous launch.
fn last_webview_port(root: &Path) -> Option<u16> {
    fs::read_to_string(root.join("webview-port"))
        .ok()
        .and_then(|s| s.trim().parse().ok())
}

/// Runs the backend on `main` and restarts it on the demo root (or back) when a demo route
/// asks, always on the first bound port so the webview origin never changes.
pub async fn supervise(
    mut main: Config,
    ready: oneshot::Sender<u16>,
    mut stop: oneshot::Receiver<()>,
) -> Result<()> {
    let (switch_tx, mut switches) = tokio::sync::mpsc::unbounded_channel();
    main.switch = Some(switch_tx);
    let listener = bind_webview_port(&main)?;
    listener.set_nonblocking(true)?;
    main.listener = Some(std::sync::Arc::new(listener));
    let mut current = main.clone();
    let mut ready = Some(ready);
    // held while the demo runs, so no other instance claims the real root meanwhile
    let mut main_lock = None;
    loop {
        if !current.demo {
            main_lock = None;
        }
        let (bound_tx, bound_rx) = oneshot::channel();
        let (stop_tx, stop_rx) = oneshot::channel();
        let mut backend = tokio::spawn(run(current.clone(), bound_tx, stop_rx));
        let bound = tokio::select! {
            _ = &mut stop => {
                let _ = stop_tx.send(());
                return backend.await.context("backend task")?;
            }
            bound = bound_rx => bound,
        };
        let Ok(port) = bound else {
            let error = match backend.await.context("backend task")? {
                Ok(()) => anyhow::anyhow!("backend stopped before binding"),
                Err(error) => error,
            };
            if current.demo {
                eprintln!("demo workspace failed to start: {error:#}");
                current = main.clone();
                continue;
            }
            return Err(error);
        };
        if let Some(ready) = ready.take() {
            let _ = ready.send(port);
        }
        let next = tokio::select! {
            _ = &mut stop => {
                let _ = stop_tx.send(());
                return backend.await.context("backend task")?;
            }
            Some(next) = switches.recv() => {
                let _ = stop_tx.send(());
                backend.await.context("backend task")??;
                next
            }
            result = &mut backend => {
                let result = result.context("backend task")?;
                if !current.demo {
                    return result;
                }
                eprintln!("demo workspace stopped: {:#}", result.err().unwrap_or_else(|| anyhow::anyhow!("no error")));
                demo::Switch::Main
            }
        };
        current = match next {
            demo::Switch::Main => main.clone(),
            demo::Switch::Demo { reset } => {
                if main_lock.is_none() {
                    let root = main.root.clone();
                    main_lock = Some(
                        blocking::spawn(move || {
                            pg::lock_root_within(&root, Duration::from_secs(15))
                        })
                        .await??,
                    );
                }
                // a replay that stopped halfway would duplicate data on the next try
                if reset || !demo::seeded(&main.root) {
                    let root = main.root.clone();
                    blocking::spawn(move || demo::wipe(&root)).await??;
                }
                Config {
                    root: demo::root(&main.root),
                    demo: true,
                    ..main.clone()
                }
            }
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn isolation_refuses_escape_before_creating_files() {
        assert!(scratch_path(Path::new("/tmp/trame")).is_err());
        assert!(scratch_path(&workspace().join(".scratch")).is_err());
        assert!(scratch_path(&workspace().join(".scratch/../outside")).is_err());
        let path = workspace().join(format!(".scratch/path-test-{}", uuid::Uuid::new_v4()));
        assert_eq!(scratch_path(&path).unwrap(), path);
        assert!(!path.exists());
        let link = workspace().join(format!(".scratch/path-link-{}", uuid::Uuid::new_v4()));
        std::os::unix::fs::symlink("/tmp", &link).unwrap();
        assert!(scratch_path(&link.join("settings.json")).is_err());
        fs::remove_file(link).unwrap();
    }

    #[test]
    fn port_file_refuses_a_live_owner_and_invalid_ownership() {
        let root = scratch_root(
            &workspace().join(format!(".scratch/port-guard-{}", uuid::Uuid::new_v4())),
        )
        .unwrap();
        let port = root.join("port.json");
        fs::write(
            &port,
            serde_json::json!({"pid":std::process::id(),"port":12345}).to_string(),
        )
        .unwrap();
        assert!(
            refuse_live_port(&port)
                .unwrap_err()
                .to_string()
                .contains("another Trame process")
        );
        fs::write(&port, "{}").unwrap();
        assert!(refuse_live_port(&port).is_err());
        fs::write(
            &port,
            serde_json::json!({"pid":i32::MAX,"port":12345}).to_string(),
        )
        .unwrap();
        assert!(refuse_live_port(&port).is_ok());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn webview_port_is_the_saved_one() {
        let root = scratch_root(
            &workspace().join(format!(".scratch/webview-port-{}", uuid::Uuid::new_v4())),
        )
        .unwrap();
        assert_eq!(last_webview_port(&root), None);
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("webview-port"), "41000\n").unwrap();
        assert_eq!(last_webview_port(&root), Some(41000));
        fs::remove_dir_all(root).unwrap();
    }
}
