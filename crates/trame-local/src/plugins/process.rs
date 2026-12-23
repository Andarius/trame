// Runs the packages of <root>/plugins/native/<id>/ and proxies to them; docs: crates/trame-desktop/docs/PLUGINS.md
use super::{
    api::{self, CliCommand, CliFuture, CliReply, Native, RouteFuture},
    block_on,
};
use anyhow::{Context, Result, bail, ensure};
use axum::{
    body::Body,
    http::{HeaderMap, HeaderName, Request, StatusCode, header},
    response::Response,
};
use futures_util::{FutureExt as _, StreamExt as _};
use hyper_util::rt::TokioIo;
use serde_json::{Value, json};
use std::{
    os::fd::OwnedFd,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};
use tokio::{
    net::UnixStream,
    sync::{Notify, oneshot, watch},
    task::JoinHandle,
};
use trame_plugin::{
    CONTROL, ENV_HOST, ENV_ORIGIN, ENV_ROOT, ENV_SETTINGS, Manifest, PROTOCOL, valid_id,
};

mod db;

/// A process that has not answered by then is not a Trame plugin.
const READY_WITHIN: Duration = Duration::from_secs(10);
/// From asking a plugin to stop to killing it.
const STOP_WITHIN: Duration = Duration::from_secs(5);
/// A settings call; the user is waiting on a form.
const CALL_TIMEOUT: Duration = Duration::from_secs(10);
/// A process that served this long did not crash at start.
const STABLE: Duration = Duration::from_secs(10);
/// Quick crashes in a row after which requests are refused instead of queued.
const CRASH_LOOP: u32 = 3;
const BACKOFF_MAX: Duration = Duration::from_secs(30);

/// `default`, unless a test shortens it.
#[cfg_attr(
    not(debug_assertions),
    allow(unused_variables, reason = "only tests set it")
)]
fn limit(variable: &str, default: Duration) -> Duration {
    #[cfg(debug_assertions)]
    if let Some(ms) = std::env::var(variable).ok().and_then(|v| v.parse().ok()) {
        return Duration::from_millis(ms);
    }
    default
}

/// The installed packages' folder.
pub fn dir(root: &Path) -> PathBuf {
    root.join("plugins/native")
}

/// Every package loaded so far: loading one again reuses it, so a reload leaks nothing.
static LOADED: Mutex<Vec<&'static ProcessPlugin>> = Mutex::new(Vec::new());

pub struct ProcessPlugin {
    id: &'static str,
    manifest: &'static Manifest,
    commands: &'static [CliCommand],
    dir: PathBuf,
    live: Mutex<Option<Live>>,
    badge: Mutex<Option<u64>>,
    status: watch::Sender<Status>,
}

/// What happens to a request.
#[derive(Default)]
enum Status {
    /// It waits in the socket: the process is starting, or restarting.
    #[default]
    Starting,
    /// The process answers, since then.
    Ready(Instant),
    /// It is refused, for this reason, until the process answers.
    Refused(String),
}

/// How one life of the process ended.
enum End {
    /// It did not start, or never answered: requests have waited long enough.
    Unusable(String),
    /// It exited, after serving this long.
    Exited(String, Duration),
}

/// A started plugin: its supervisor and the socket requests go to.
struct Live {
    socket: Arc<Path>,
    stopping: Arc<Stopping>,
    supervisor: JoinHandle<()>,
    /// Closed once the supervisor returned.
    done: mpsc::Receiver<()>,
}

#[derive(Default)]
struct Stopping {
    asked: AtomicBool,
    wake: Notify,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// What a page mark means to the hierarchy, from the package's `mark-roles.json`.
fn mark_roles(dir: &Path) -> Result<Vec<crate::pages::MarkRule>> {
    let bytes = match std::fs::read(dir.join("mark-roles.json")) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.into()),
    };
    let rules: Vec<Value> = serde_json::from_slice(&bytes)?;
    rules
        .iter()
        .map(|r| {
            let text = |key: &str| {
                r[key]
                    .as_str()
                    .map(str::to_owned)
                    .with_context(|| format!("a mark role has no {key}"))
            };
            Ok(crate::pages::MarkRule {
                mark: text("mark")?,
                value: regex::Regex::new(&text("value")?)?,
                role: text("role")?,
            })
        })
        .collect()
}

impl ProcessPlugin {
    /// Checks one package folder; the folder name must be the manifest's id.
    fn load(dir: PathBuf) -> Result<&'static Self> {
        let raw: Value = serde_json::from_slice(&std::fs::read(dir.join("plugin.json"))?)
            .context("bad plugin.json")?;
        // before the rest: another protocol's manifest may not even parse
        match raw["protocol"].as_u64() {
            Some(p) if p == u64::from(PROTOCOL) => {}
            Some(p) if p > u64::from(PROTOCOL) => bail!("needs a newer Trame"),
            Some(_) => bail!("built for an older Trame: update the plugin"),
            None => bail!("plugin.json has no protocol"),
        }
        let m: Manifest = serde_json::from_value(raw).context("bad plugin.json")?;
        ensure!(
            dir.file_name().is_some_and(|n| n == m.id.as_str()),
            "manifest id {:?} is not the folder name",
            m.id
        );
        ensure!(valid_id(&m.id), "{:?} is not a valid plugin id", m.id);
        ensure!(
            dir.join("plugin").is_file(),
            "the package has no plugin executable"
        );
        crate::pages::add_mark_roles(mark_roles(&dir).context("bad mark-roles.json")?);
        let mut loaded = lock(&LOADED);
        if let Some(known) = loaded.iter().find(|p| p.dir == dir && *p.manifest == m) {
            return Ok(known);
        }
        let manifest: &'static Manifest = Box::leak(Box::new(m));
        let commands: Vec<_> = manifest
            .commands
            .iter()
            .map(|c| CliCommand {
                name: &c.name,
                usage: &c.usage,
                summary: &c.summary,
            })
            .collect();
        let plugin: &'static Self = Box::leak(Box::new(Self {
            id: &manifest.id,
            manifest,
            commands: Box::leak(commands.into_boxed_slice()),
            dir,
            live: Mutex::default(),
            badge: Mutex::default(),
            status: watch::Sender::default(),
        }));
        loaded.push(plugin);
        Ok(plugin)
    }

    /// `plugin.<ext>` of the package, if it ships that part of a frontend.
    pub fn web_file(&self, ext: &str) -> Option<PathBuf> {
        Some(self.dir.join(format!("plugin.{ext}"))).filter(|p| p.is_file())
    }

    /// What the plugins page shows besides the shared manifest fields.
    pub fn extra_manifest(&self) -> Value {
        let mut extra = json!({"web": self.web_file("js").is_some(), "process": true});
        if let Status::Refused(why) = &*self.status.borrow() {
            extra["error"] = json!(why);
        }
        extra
    }

    /// Resolves once requests are refused.
    async fn refused(&self) -> String {
        let mut status = self.status.subscribe();
        let refused = status.wait_for(|s| matches!(s, Status::Refused(_))).await;
        match refused.as_deref() {
            Ok(Status::Refused(why)) => why.clone(),
            _ => "not running".into(),
        }
    }

    /// Waits for a started process to answer, or for the reason it does not.
    pub async fn started(&self) -> Result<(), String> {
        let mut status = self.status.subscribe();
        let settled = status.wait_for(|s| !matches!(s, Status::Starting)).await;
        match settled.as_deref() {
            Ok(Status::Refused(why)) => Err(why.clone()),
            _ => Ok(()),
        }
    }

    fn launch(&'static self, native: Native) -> Result<Live> {
        // beside PostgreSQL's socket, in a folder only this user can open
        let folder = native.root.join("socket");
        let socket: Arc<Path> = folder.join(socket_name('p', self.id)).into();
        let host = folder.join(socket_name('h', self.id));
        for path in [&*socket, &host] {
            if let Err(e) = std::fs::remove_file(path) {
                ensure!(e.kind() == std::io::ErrorKind::NotFound, e);
            }
        }
        // kept open for the plugin's whole life: requests queue while it restarts
        let requests = std::os::unix::net::UnixListener::bind(&*socket)?;
        let sessions = tokio::net::UnixListener::bind(&host)?;
        let stopping = Arc::<Stopping>::default();
        self.status.send_replace(Status::Starting);
        let (finished, done) = mpsc::channel();
        let supervisor = tokio::spawn({
            let (socket, stopping) = (socket.clone(), stopping.clone());
            async move {
                let _finished: mpsc::Sender<()> = finished;
                tokio::select! {
                    () = accept(self.id, &native, sessions) => {}
                    () = self.supervise(&native, &host, &socket, &requests, &stopping) => {}
                }
                self.status
                    .send_replace(Status::Refused("not running".into()));
            }
        });
        Ok(Live {
            socket,
            stopping,
            supervisor,
            done,
        })
    }

    /// Keeps the process running until asked to stop.
    async fn supervise(
        &self,
        native: &Native,
        host: &Path,
        socket: &Path,
        requests: &std::os::unix::net::UnixListener,
        stopping: &Stopping,
    ) {
        let mut quick = 0;
        while !stopping.asked.load(Ordering::SeqCst) {
            let end = self.run(native, host, socket, requests, stopping).await;
            *lock(&self.badge) = None;
            if stopping.asked.load(Ordering::SeqCst) {
                break;
            }
            let (why, refuse) = match end {
                End::Unusable(why) => {
                    quick = CRASH_LOOP.max(quick + 1);
                    (why, true)
                }
                End::Exited(why, served) => {
                    quick = if served < STABLE { quick + 1 } else { 1 };
                    (why, quick >= CRASH_LOOP)
                }
            };
            eprintln!("plugin {}: {why}", self.id);
            self.status.send_modify(|status| {
                if refuse {
                    *status = Status::Refused(why);
                } else if matches!(status, Status::Ready(_)) {
                    *status = Status::Starting;
                }
            });
            tokio::select! {
                () = tokio::time::sleep(backoff(quick)) => {}
                () = stopping.wake.notified() => {}
            }
        }
    }

    /// One life of the process.
    async fn run(
        &self,
        native: &Native,
        host: &Path,
        socket: &Path,
        requests: &std::os::unix::net::UnixListener,
        stopping: &Stopping,
    ) -> End {
        let mut child = match self.spawn(native, host, requests) {
            Ok(child) => child,
            Err(e) => return End::Unusable(format!("cannot start: {e:#}")),
        };
        let pid = child.id().unwrap_or_default();
        let exited = exited(pid).shared();
        let mut hung = false;
        let mut why = None;
        tokio::select! {
            _ = exited.clone() => {}
            // its lease ended with the stream, so it stops by itself
            lost = self.watch(socket) => why = lost.err().map(|e| format!("{e:#}")),
            waited = self.unanswered() => {
                hung = true;
                why = Some(format!("did not answer within {waited:?}"));
            }
            () = stopping.wake.notified() => {
                let asked = call(socket, "stop", &Value::Null);
                let _ = tokio::time::timeout(STOP_WITHIN, asked).await;
            }
        }
        if !hung {
            let _ = tokio::time::timeout(STOP_WITHIN, exited).await;
        }
        // before `wait` reaps the process: until then its group's id cannot be another's
        kill_group(pid);
        let status = match child.wait().await {
            Ok(status) => status.to_string(),
            Err(e) => e.to_string(),
        };
        let served = match &*self.status.borrow() {
            Status::Ready(since) => since.elapsed(),
            _ => Duration::ZERO,
        };
        match why {
            Some(why) if hung => End::Unusable(why),
            Some(why) => End::Exited(format!("{status} ({why})"), served),
            None => End::Exited(status, served),
        }
    }

    fn spawn(
        &self,
        native: &Native,
        host: &Path,
        requests: &std::os::unix::net::UnixListener,
    ) -> Result<tokio::process::Child> {
        let mut command = tokio::process::Command::new(self.dir.join("plugin"));
        for (key, value) in crate::host_env::host_env() {
            match value {
                Some(value) => command.env(key, value),
                None => command.env_remove(key),
            };
        }
        Ok(command
            .env(ENV_HOST, host)
            .env(ENV_ROOT, &native.root)
            .env(ENV_ORIGIN, &native.origin)
            .env(ENV_SETTINGS, &native.settings)
            .stdin(OwnedFd::from(requests.try_clone()?))
            // its own group: a crash takes what it was running along
            .process_group(0)
            .kill_on_drop(true)
            .spawn()?)
    }

    /// Resolves, with the time it had, once a process that should answer by now does not.
    async fn unanswered(&self) -> Duration {
        let within = limit("TRAME_PLUGIN_READY_MS", READY_WITHIN);
        let mut status = self.status.subscribe();
        let answers = status.wait_for(|s| matches!(s, Status::Ready(_)));
        if tokio::time::timeout(within, answers).await.is_ok() {
            std::future::pending::<()>().await;
        }
        within
    }

    /// Follows the process's `events` until they end: the first says it answers, each has its badge.
    async fn watch(&self, socket: &Path) -> Result<()> {
        let events = send(socket, control("events", &Value::Null)?).await?;
        let mut chunks = events.into_body().into_data_stream();
        let mut lines = Vec::new();
        while let Some(chunk) = chunks.next().await {
            lines.extend_from_slice(&chunk?);
            while let Some(end) = lines.iter().position(|b| *b == b'\n') {
                let event: Value = serde_json::from_slice(&lines[..end]).unwrap_or(Value::Null);
                lines.drain(..=end);
                *lock(&self.badge) = event["badge"].as_u64();
                self.status.send_if_modified(|status| {
                    let first = !matches!(status, Status::Ready(_));
                    if first {
                        *status = Status::Ready(Instant::now());
                    }
                    first
                });
            }
        }
        Ok(())
    }

    fn socket(&self) -> Result<Arc<Path>> {
        lock(&self.live)
            .as_ref()
            .map(|live| live.socket.clone())
            .context("not running")
    }

    /// One of the trait's own calls, given up once requests are refused.
    async fn call(&self, name: &str, body: &Value) -> Result<Value> {
        tokio::select! {
            biased;
            why = self.refused() => bail!("{why}"),
            answer = async { call(&self.socket()?, name, body).await } => answer,
        }
    }

    /// One of the trait's synchronous methods, answered by the process.
    fn ask(&self, name: &str, body: &Value) -> Result<Value> {
        block_on(async {
            tokio::time::timeout(CALL_TIMEOUT, self.call(name, body))
                .await
                .map_err(|_| anyhow::anyhow!("no answer in {}s", CALL_TIMEOUT.as_secs()))?
        })
    }
}

fn backoff(quick: u32) -> Duration {
    match quick {
        // a first crash restarts at once
        0 | 1 => Duration::ZERO,
        n => Duration::from_millis(250 << n.min(8)).min(BACKOFF_MAX),
    }
}

/// Resolves once `pid`, a child of ours, ended. It stays a zombie, which keeps its id taken.
#[allow(unsafe_code, reason = "libc::waitid on a child we started")]
fn exited(pid: u32) -> oneshot::Receiver<()> {
    let (tell, told) = oneshot::channel();
    let wait = move || {
        loop {
            // SAFETY: an all-zero siginfo_t is valid, and waitid only writes to it
            let failed = unsafe {
                let mut info: libc::siginfo_t = std::mem::zeroed();
                let options = libc::WEXITED | libc::WNOWAIT;
                libc::waitid(libc::P_PID, pid, &raw mut info, options) != 0
            };
            let interrupted =
                std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted;
            if !(failed && interrupted) {
                break;
            }
        }
        let _ = tell.send(());
    };
    // without a thread, the receiver resolves at once and the process is restarted
    let _ = std::thread::Builder::new()
        .name("plugin-wait".into())
        .spawn(wait);
    told
}

/// Ends the process and what it left running in its group, a `kubectl` in flight for instance.
#[allow(unsafe_code, reason = "libc::killpg on the group we created")]
fn kill_group(pid: u32) {
    if let Some(pid) = i32::try_from(pid).ok().filter(|p| *p > 1) {
        // SAFETY: a plain syscall; an ended group is ESRCH
        unsafe {
            libc::killpg(pid, libc::SIGKILL);
        }
    }
}

/// Serves the plugin's database sessions, a thread each: they hold connections and the gate.
async fn accept(id: &'static str, native: &Native, sessions: tokio::net::UnixListener) {
    loop {
        let io = match sessions.accept().await {
            Ok((io, _)) => io,
            Err(e) => {
                eprintln!("plugin {id}: database socket: {e}");
                tokio::time::sleep(Duration::from_secs(1)).await;
                continue;
            }
        };
        let native = native.clone();
        let serve = move || {
            let io = io.into_std()?;
            io.set_nonblocking(false)?;
            db::serve(id, &native, io)
        };
        let spawned = std::thread::Builder::new()
            .name(format!("plugin-{id}"))
            .spawn(move || {
                if let Err(e) = serve() {
                    eprintln!("plugin {id}: database session: {e:#}");
                }
            });
        if let Err(e) = spawned {
            eprintln!("plugin {id}: database session: {e}");
        }
    }
}

fn control(name: &str, body: &Value) -> Result<Request<Body>> {
    Ok(Request::post(format!("{CONTROL}{name}"))
        .header(header::HOST, "plugin")
        .body(Body::from(body.to_string()))?)
}

async fn call(socket: &Path, name: &str, body: &Value) -> Result<Value> {
    let res = send(socket, control(name, body)?).await?;
    let status = res.status();
    let bytes = axum::body::to_bytes(res.into_body(), 32 << 20).await?;
    ensure!(
        status.is_success(),
        "{name}: {status} {}",
        String::from_utf8_lossy(&bytes)
    );
    Ok(serde_json::from_slice(&bytes)?)
}

/// One request on its own connection, so none is ever a stale one from before a restart.
async fn send(socket: &Path, req: Request<Body>) -> Result<Response> {
    let io = TokioIo::new(UnixStream::connect(socket).await?);
    let (mut requests, connection) = hyper::client::conn::http1::handshake(io).await?;
    tokio::spawn(connection.with_upgrades());
    Ok(requests.send_request(req).await?.map(Body::new))
}

// they describe one connection, and each side has its own
const HOP: [HeaderName; 4] = [
    header::CONNECTION,
    header::TE,
    header::TRAILER,
    header::TRANSFER_ENCODING,
];

fn strip_hop(headers: &mut HeaderMap) {
    for name in HOP {
        headers.remove(name);
    }
}

/// The plugin's answer to `req`, unchanged: bodies stream both ways and an upgrade is spliced.
async fn proxy(socket: &Path, mut req: Request<Body>) -> Result<Response> {
    // the plugin's server takes an origin-form target, whatever the client sent
    let target = req
        .uri()
        .path_and_query()
        .map_or("/", |target| target.as_str());
    *req.uri_mut() = target.parse()?;
    let upgrade = req.headers().contains_key(header::UPGRADE);
    let client = upgrade.then(|| hyper::upgrade::on(&mut req));
    if !upgrade {
        strip_hop(req.headers_mut());
    }
    let mut res = send(socket, req).await?;
    match client {
        Some(client) if res.status() == StatusCode::SWITCHING_PROTOCOLS => {
            let plugin = hyper::upgrade::on(&mut res);
            tokio::spawn(async move {
                if let (Ok(client), Ok(plugin)) = tokio::join!(client, plugin) {
                    let (mut client, mut plugin) = (TokioIo::new(client), TokioIo::new(plugin));
                    // either side leaving ends the other
                    let _ = tokio::io::copy_bidirectional(&mut client, &mut plugin).await;
                }
            });
        }
        _ => strip_hop(res.headers_mut()),
    }
    Ok(res)
}

fn pair(p: Option<&(String, String)>) -> Option<(&str, &str)> {
    p.map(|(a, b)| (a.as_str(), b.as_str()))
}

impl api::Plugin for ProcessPlugin {
    fn id(&self) -> &'static str {
        self.id
    }
    fn label(&self) -> &'static str {
        &self.manifest.label
    }
    fn glyph(&self) -> &'static str {
        &self.manifest.glyph
    }
    fn description(&self) -> &'static str {
        &self.manifest.description
    }
    fn version(&self) -> Option<(&'static str, &'static str)> {
        pair(self.manifest.version.as_ref())
    }
    fn page_icon(&self) -> Option<(&'static str, &'static str)> {
        pair(self.manifest.page_icon.as_ref())
    }
    fn card_faces(&self) -> Option<&'static str> {
        self.manifest.card_faces.as_deref()
    }
    fn badge(&self, _slice: &Value) -> Option<u64> {
        *lock(&self.badge)
    }
    fn ungated(&self, sub: &str) -> bool {
        self.ask("ungated", &json!(sub))
            .is_ok_and(|open| open == true)
    }
    fn sanitize(&self, raw: &Value, current: &Value) -> Value {
        // nothing is saved when the plugin fails: the slice keeps its current values
        self.ask("sanitize", &json!({"raw": raw, "current": current}))
            .unwrap_or_else(|e| {
                eprintln!("plugin {} sanitize: {e:#}", self.id);
                json!({})
            })
    }
    fn settings_view(&self, slice: &Value) -> Value {
        // never the slice itself: only the plugin knows its secrets
        self.ask("settings-view", slice)
            .ok()
            .filter(Value::is_object)
            .unwrap_or_else(|| json!({"error": format!("{} is not running", self.manifest.label)}))
    }
    fn route(&'static self, _native: Native, _sub: String, req: Request<Body>) -> RouteFuture {
        Box::pin(async move {
            let (status, error) = tokio::select! {
                biased;
                why = self.refused() => (503, why),
                answer = async { proxy(&self.socket()?, req).await } => match answer {
                    Ok(answer) => return answer,
                    Err(e) => (502, format!("plugin {}: {e:#}", self.id)),
                },
            };
            api::json_response(status, json!({"error": error}))
        })
    }
    fn start(&'static self, native: Native) -> Option<JoinHandle<()>> {
        match self.launch(native) {
            Ok(live) => *lock(&self.live) = Some(live),
            Err(e) => {
                eprintln!("plugin {}: {e:#}", self.id);
                self.status
                    .send_replace(Status::Refused(format!("cannot start: {e:#}")));
            }
        }
        // `stop` ends the supervisor; an aborted one would skip the plugin's own stop
        None
    }
    fn commands(&self) -> &'static [CliCommand] {
        self.commands
    }
    fn command(&'static self, _native: Native, name: String, args: Vec<String>) -> CliFuture {
        Box::pin(async move {
            let run = async {
                let reply = self
                    .call("command", &json!({"name": name, "args": args}))
                    .await?;
                anyhow::Ok(serde_json::from_value(reply)?)
            };
            run.await
                .unwrap_or_else(|e| CliReply::fail(format!("{e:#}")))
        })
    }
    fn on_enabled(&'static self, _native: &Native) {
        tokio::spawn(async move {
            if let Err(e) = self.call("enabled", &Value::Null).await {
                eprintln!("plugin {} enabled: {e:#}", self.id);
            }
        });
    }
    /// Blocks until the process ended.
    fn stop(&'static self) {
        let Some(live) = lock(&self.live).take() else {
            return;
        };
        live.stopping.asked.store(true, Ordering::SeqCst);
        live.stopping.wake.notify_one();
        // the supervisor kills a process that does not stop in time
        let ended = live.done.recv_timeout(STOP_WITHIN * 3);
        if ended == Err(mpsc::RecvTimeoutError::Timeout) {
            live.supervisor.abort();
        }
    }
}

/// Never longer than PostgreSQL's own socket name, so it fits wherever that one does.
fn socket_name(kind: char, id: &str) -> String {
    let mut hash = std::hash::DefaultHasher::new();
    std::hash::Hash::hash(id, &mut hash);
    format!("{kind}{:012x}", std::hash::Hasher::finish(&hash) >> 16)
}

/// The package in `folder`, or why it cannot run.
pub fn load(folder: &Path, taken: &[&str]) -> Result<&'static ProcessPlugin> {
    let name = folder.file_name().unwrap_or_default().to_string_lossy();
    // the folder is the id
    ensure!(
        !taken.contains(&&*name),
        "id already taken by a built-in plugin"
    );
    ProcessPlugin::load(folder.to_owned())
}

/// The package folders under [`dir`].
pub fn folders(root: &Path) -> Vec<PathBuf> {
    let mut folders: Vec<_> = std::fs::read_dir(dir(root))
        .into_iter()
        .flatten()
        .filter_map(|e| Some(e.ok()?.path()))
        .filter(|p| p.join("plugin.json").is_file())
        .collect();
    folders.sort();
    folders
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unchanged_package_loads_as_the_same_plugin() {
        let root = crate::scratch_root(
            &crate::workspace().join(format!(".scratch/plugin-load-{}", uuid::Uuid::new_v4())),
        )
        .unwrap();
        let dir = dir(&root).join("hello");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("plugin"), "").unwrap();
        let load_version = |version: &str| {
            let manifest = json!({"protocol": PROTOCOL, "id": "hello", "label": "Hello", "glyph": "h",
                "description": "", "version": [version, "owner/hello"]});
            std::fs::write(dir.join("plugin.json"), manifest.to_string()).unwrap();
            load(&dir, &[]).unwrap()
        };
        let first = load_version("1.0.0");
        assert!(std::ptr::eq(first, load_version("1.0.0")));
        let updated = load_version("1.1.0");
        std::fs::remove_dir_all(&root).unwrap();
        assert!(!std::ptr::eq(first, updated));
        assert_eq!(
            api::Plugin::version(updated),
            Some(("1.1.0", "owner/hello"))
        );
    }

    #[test]
    fn socket_names_fit_beside_postgresqls_whatever_the_id() {
        let names: Vec<_> = ["k8s", "k8s2", &"long-id".repeat(40)]
            .iter()
            .flat_map(|id| [socket_name('p', id), socket_name('h', id)])
            .collect();
        for name in &names {
            assert!(name.len() <= ".s.PGSQL.5432".len(), "{name}");
        }
        let distinct: std::collections::HashSet<_> = names.iter().collect();
        assert_eq!(distinct.len(), names.len());
    }
}
