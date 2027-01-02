#![allow(
    unsafe_code,
    reason = "Unix process identity, permissions and PTY job control"
)]

mod brief;
mod forks;
mod idle;
mod mail;
mod osc7577;
mod resume;
mod screens;
mod topic;

pub use resume::helper_args;

use crate::routes::json_response;
use axum::{
    body::Body,
    extract::{
        FromRequest,
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
    },
    http::{Method, Request},
    response::{IntoResponse, Response},
};
use bytes::Bytes;
pub(crate) use mail::wake_agents;
use osc7577::Record;
use portable_pty::{CommandBuilder, MasterPty, PtySize, native_pty_system};
use resume::ResumeRecord;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    io::{Read, Write},
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};
use tokio::sync::{Notify, broadcast, oneshot};

/// Scrollback kept per terminal for re-attaching.
const RING: usize = 1 << 20;
pub const TOKEN_HEADER: &str = "x-trame-term";
/// Close codes the panel acts on: re-auth, gone, superseded by another attach, too slow (reconnect).
pub const CLOSE_AUTH: u16 = 4401;
pub const CLOSE_GONE: u16 = 4404;
pub const CLOSE_SUPERSEDED: u16 = 4000;
pub const CLOSE_LAGGED: u16 = 4002;
/// Trame is quitting: the shell ended with it, so its pane stays for the next launch.
pub const CLOSE_STOPPING: u16 = 4503;

/// The shell's exit; `code` is unknown when waiting on it failed.
#[derive(Clone, Copy)]
struct Exited {
    code: Option<u32>,
}

#[derive(Clone)]
enum Event {
    Data(u64, Bytes),
    Exit(Exited),
    /// The agent fell asleep.
    Sleep(Sleep),
    /// It woke; `Some`: panes drop the output before this offset (the shell's noise up to the agent's restart).
    Wake(Option<u64>),
}

/// Printed by the resume command right before the agent starts again: the end of what panes skip.
const RESUME_MARK: &[u8] = b"\x1b]7579;resumed\x07";
// a resume whose mark never shows: panes show the shell after this
const RESUME_MARK_WAIT: Duration = Duration::from_secs(10);

/// Where a suspended agent's screen ends in the output, and when it was suspended (`None`: restored at launch).
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
struct Sleep {
    at: u64,
    since: Option<u64>,
}

struct Buf {
    data: VecDeque<u8>,
    codex_startup: Option<resume::CodexStartup>,
    /// Byte offset just past the last output byte.
    end: u64,
    exit: Option<Exited>,
    /// Set while its agent sleeps: panes keep the screen up to `at` and hold back what follows.
    sleep: Option<Sleep>,
    /// Its resume command was typed: the agent wakes in panes at the [`RESUME_MARK`].
    waking: bool,
}

pub struct Term {
    id: String,
    title: String,
    cwd: String,
    /// The card this shell works for, so the card can list and show its terminals; relinkable.
    card: Mutex<Option<String>>,
    /// The project a shell without a card was opened for; reassignable from the sidebar.
    project: Mutex<Option<String>>,
    pid: Option<i32>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    // keystrokes go to a writer thread that owns the pty writer; dropping this sends EOF to the shell
    input: mpsc::Sender<Vec<u8>>,
    buf: Mutex<Buf>,
    tx: broadcast::Sender<Event>,
    kick: Mutex<Option<oneshot::Sender<()>>>,
    /// Live and sleeping programs registered for this terminal.
    resume: Mutex<ResumeState>,
    /// Opened to run a command or resume an agent: once that ends, the shell is a leftover.
    task: AtomicBool,
    /// Epoch seconds of its last output or keystroke.
    active: AtomicU64,
    typed: Mutex<mail::Typed>,
    /// The output offset its saved screen goes to, and when it was saved (epoch seconds).
    screen_saved: Mutex<(u64, u64)>,
    /// Temp marker created while Trame stops an agent, so a clean-exit SIGTERM handler keeps the shell open.
    keep_shell: PathBuf,
}

impl Drop for Term {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.keep_shell);
    }
}

#[derive(Default)]
struct ResumeState {
    asleep: Option<SavedAgent>,
    live: Option<LiveRecord>,
    handoff: Option<resume::Handoff>,
    suspending: bool,
    agy: Option<AgyFlags>,
    /// The restored conversation and its last activity before the relaunch (epoch ms).
    activity: Option<(String, u64)>,
}

struct LiveRecord {
    record: Record,
    started: String,
}

impl LiveRecord {
    fn alive(&self) -> bool {
        owner_start(self.record.pid).as_ref() == Some(&self.started)
    }
}

/// What a new attachment replays before streaming live output.
struct Attach {
    offset: u64,
    reset: bool,
    replay: Bytes,
    exit: Option<Exited>,
    sleep: Option<Sleep>,
    rx: broadcast::Receiver<Event>,
}

impl Term {
    fn push(&self, chunk: &[u8]) {
        self.active.store(idle::now(), Ordering::Relaxed);
        let mut buf = self.buf.lock().unwrap();
        if let Some(startup) = &mut buf.codex_startup
            && !startup.feed(chunk)
        {
            buf.codex_startup = None;
        }
        let offset = buf.end;
        buf.data.extend(chunk);
        let over = buf.data.len().saturating_sub(RING);
        buf.data.drain(..over);
        buf.end += chunk.len() as u64;
        let _ = self
            .tx
            .send(Event::Data(offset, Bytes::copy_from_slice(chunk)));
        if buf.waking
            && let Some(skip) = mark_end(&buf.data, buf.end, chunk.len())
        {
            buf.waking = false;
            buf.sleep = None;
            let _ = self.tx.send(Event::Wake(Some(skip)));
        }
    }

    /// Marks the end of the agent's screen, under the output lock so panes split the output exactly there.
    fn mark_asleep(&self, since: Option<u64>) {
        let mut buf = self.buf.lock().unwrap();
        let sleep = Sleep { at: buf.end, since };
        buf.sleep = Some(sleep);
        buf.waking = false;
        let _ = self.tx.send(Event::Sleep(sleep));
    }

    /// Puts the screen the agent had before the relaunch ahead of the new shell's output, which panes hold back.
    fn restore_screen(&self, screen: &[u8]) {
        let mut buf = self.buf.lock().unwrap();
        let printed = std::mem::take(&mut buf.data);
        buf.data.extend(screen);
        // the agent's modes, for the shell a failed resume shows
        buf.data.extend(PROGRAM_MODES_OFF);
        buf.data.extend(b"\x1b[?1049l");
        buf.data.extend(printed);
        buf.end = buf.data.len() as u64;
        let over = buf.data.len().saturating_sub(RING);
        buf.data.drain(..over);
        let at = screen.len() as u64;
        buf.sleep = Some(Sleep { at, since: None });
        *self.screen_saved.lock().unwrap() = (at, idle::now());
    }

    fn mark_awake(&self) {
        let mut buf = self.buf.lock().unwrap();
        buf.waking = false;
        if buf.sleep.take().is_some() {
            let _ = self.tx.send(Event::Wake(None));
        }
    }

    /// The resume command is typed: panes keep the frozen screen until the agent is back.
    fn mark_waking(&self) {
        let mut buf = self.buf.lock().unwrap();
        buf.waking = buf.sleep.is_some();
    }

    fn finish(&self, code: Option<u32>) {
        self.release_keep_shell();
        let mut buf = self.buf.lock().unwrap();
        buf.codex_startup = None;
        buf.exit = Some(Exited { code });
        let _ = self.tx.send(Event::Exit(Exited { code }));
    }

    fn keep_shell_open(&self) -> bool {
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&self.keep_shell)
        {
            Ok(_) => true,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                std::fs::symlink_metadata(&self.keep_shell).is_ok_and(|m| m.file_type().is_file())
            }
            Err(_) => false,
        }
    }

    fn release_keep_shell(&self) {
        let _ = std::fs::remove_file(&self.keep_shell);
    }

    fn keep_shell_arg(&self) -> String {
        crate::terminal::shq(&self.keep_shell.to_string_lossy())
    }

    fn exited(&self) -> bool {
        self.buf.lock().unwrap().exit.is_some()
    }

    /// The shell's current folder: it may have `cd`'d away from the one it started in.
    fn live_cwd(&self) -> Option<String> {
        self.pid.filter(|_| !self.exited()).and_then(process_cwd)
    }

    /// What runs in the foreground now (the shell itself when idle), for a Konsole-style pane title.
    fn foreground(&self) -> Option<String> {
        if self.exited() {
            return None;
        }
        let leader = self
            .master
            .lock()
            .unwrap()
            .process_group_leader()
            .or(self.pid)?;
        process_name(leader)
    }

    /// Its task is over: the shell is back in the foreground with no agent left to resume.
    fn task_done(&self) -> bool {
        self.task.load(Ordering::SeqCst)
            && self.resume.lock().unwrap().asleep.is_none()
            && self.pid.is_some()
            && self.master.lock().unwrap().process_group_leader() == self.pid
    }

    /// Snapshot and subscribe under one lock so no output falls between replay and live.
    fn attach(&self, from: Option<u64>) -> Attach {
        let buf = self.buf.lock().unwrap();
        let rx = self.tx.subscribe();
        let start = buf.end - buf.data.len() as u64;
        let (offset, reset) = match from {
            Some(from) if (start..=buf.end).contains(&from) => (from, false),
            _ => (start, true),
        };
        let skip = usize::try_from(offset - start).unwrap_or(usize::MAX);
        let replay = buf.data.iter().skip(skip).copied().collect::<Vec<u8>>();
        Attach {
            offset,
            reset,
            replay: replay.into(),
            exit: buf.exit,
            sleep: buf.sleep,
            rx,
        }
    }

    fn resize(&self, cols: u16, rows: u16) {
        if cols == 0 || rows == 0 {
            return;
        }
        let _ = self.master.lock().unwrap().resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        });
    }

    /// Queue input for the pty in order; never blocks the caller, even on a large paste.
    fn write(&self, data: &[u8]) {
        self.active.store(idle::now(), Ordering::Relaxed);
        let _ = self.input.send(data.to_vec());
    }

    /// How long since its last output or keystroke.
    fn quiet_for(&self) -> Duration {
        Duration::from_secs(idle::now().saturating_sub(self.active.load(Ordering::Relaxed)))
    }

    /// Signal the shell's group and the tty's foreground group (a job may run in its own).
    fn signal(&self, sig: libc::c_int) {
        let foreground = self.master.lock().unwrap().process_group_leader();
        for group in [self.pid, foreground].into_iter().flatten() {
            if group > 1 {
                unsafe { libc::kill(-group, sig) };
            }
        }
    }

    fn report(&self, pid: i32, record: Option<Record>) -> bool {
        let mut state = self.resume.lock().unwrap();
        if let Some(record) = record {
            // Each pty shell leads its own session; only its jobs may own a record.
            if self.pid == Some(pid) || self.pid != Some(unsafe { libc::getsid(pid) }) {
                return false;
            }
            let Some(started) = owner_start(pid) else {
                return false;
            };
            if state
                .live
                .as_ref()
                .is_some_and(|l| l.record == record && l.started == started)
            {
                return false;
            }
            self.buf.lock().unwrap().codex_startup = None;
            state.live = Some(LiveRecord { record, started });
            true
        } else {
            let cleared_live = state.live.take_if(|l| l.record.pid == pid);
            let cleared_asleep = state
                .asleep
                .take_if(|a| a.osc.as_ref().is_some_and(|osc| osc.record.pid == pid));
            if cleared_asleep.is_some() {
                self.mark_awake();
            }
            cleared_live.is_some() || cleared_asleep.is_some()
        }
    }

    /// The folder the agent in front signed for.
    fn signed_cwd(&self) -> Option<String> {
        self.foreground_record(&self.resume.lock().unwrap())?
            .cwd
            .clone()
    }

    fn foreground_record<'a>(&self, state: &'a ResumeState) -> Option<&'a Record> {
        let live = state.live.as_ref()?;
        let fg = self.master.lock().unwrap().process_group_leader()?;
        (unsafe { libc::getpgid(live.record.pid) } == fg && live.alive()).then_some(&live.record)
    }

    /// Takes the saved command once, including when its working directory disappeared.
    async fn wake(self: &Arc<Self>) -> bool {
        if self
            .resume
            .try_lock()
            .is_ok_and(|state| state.asleep.is_none())
        {
            return false;
        }
        let term = self.clone();
        let woke = crate::blocking::spawn(move || term.wake_blocking())
            .await
            .unwrap_or(false);
        if woke {
            let term = self.clone();
            tokio::spawn(async move {
                tokio::time::sleep(RESUME_MARK_WAIT).await;
                if term.buf.lock().unwrap().waking {
                    term.mark_awake();
                }
            });
        }
        woke
    }

    fn in_front(&self, pid: u32) -> bool {
        let front = self.master.lock().unwrap().process_group_leader();
        i32::try_from(pid).is_ok_and(|pid| front == Some(unsafe { libc::getpgid(pid) }))
    }

    fn shell_in_foreground(&self) -> bool {
        self.pid.is_some() && self.master.lock().unwrap().process_group_leader() == self.pid
    }

    fn wake_blocking(&self) -> bool {
        if self.exited() {
            return false;
        }
        let mut state = self.resume.lock().unwrap();
        let Some(agent) = state.asleep.take() else {
            return false;
        };
        let command = if let Some(osc) = &agent.osc {
            if !self.shell_in_foreground() {
                state.asleep = Some(agent);
                return false;
            }
            if let Ok((file, command)) = resume::handoff(osc) {
                state.handoff = Some(file);
                Some(command)
            } else {
                self.push(
                    b"\r\n\x1b[2m[trame] could not prepare the saved program for resume\x1b[0m\r\n",
                );
                None
            }
        } else {
            let root = SAVED_FILE
                .lock()
                .unwrap()
                .as_ref()
                .and_then(|p| p.parent().map(Path::to_path_buf));
            resume_command(&agent).map(|cmd| match (agent.agy, root.as_deref()) {
                (None, Some(r)) => crate::settings::agy_command(r, &cmd),
                _ => cmd,
            })
        };
        if let Some(flags) = agent.agy {
            state.agy = Some(flags);
        }
        state.activity = agent
            .updated_at
            .filter(|_| !agent.suspended)
            .map(|at| (agent.session.clone(), at));
        drop(state);
        if agent.osc.is_some() {
            save_now(false);
        }
        let Some(mut command) = command else {
            self.mark_awake();
            return true;
        };
        let keep = self.keep_shell_arg();
        self.buf.lock().unwrap().codex_startup =
            resume::CodexStartup::guard(&mut command, agent.osc.as_ref(), &keep);
        self.task.store(true, Ordering::SeqCst);
        self.mark_waking();
        // the mark, printed after the shell echoes the line: panes skip the exit notice, prompt and command
        self.write(
            format!(" rm -f {keep}; printf '\\033]7579;resumed\\007'; {command} && test ! -e {keep} && exit\r")
                .as_bytes(),
        );
        true
    }

    pub(crate) fn summary(&self) -> Value {
        json!({"id":self.id,"title":self.title,"cwd":self.cwd,"card":*self.card.lock().unwrap(),"project":*self.project.lock().unwrap(),"exited":self.exited()})
    }
}

struct Registry {
    token: String,
    terms: Mutex<HashMap<String, Arc<Term>>>,
}

fn registry() -> &'static Registry {
    static REGISTRY: OnceLock<Registry> = OnceLock::new();
    REGISTRY.get_or_init(|| Registry {
        token: uuid::Uuid::new_v4().simple().to_string(),
        terms: Mutex::new(HashMap::new()),
    })
}

/// The local capability token terminals and agent runs require.
pub fn token() -> &'static str {
    &registry().token
}

pub fn get(id: &str) -> Option<Arc<Term>> {
    registry().terms.lock().unwrap().get(id).cloned()
}

/// Start the user's login shell in `cwd`, running `command` first and keeping the shell afterwards.
pub fn spawn(
    id: Option<String>,
    cwd: &str,
    command: Option<&str>,
    title: &str,
    card: Option<String>,
    project: Option<String>,
) -> anyhow::Result<Arc<Term>> {
    let pair = native_pty_system().openpty(PtySize {
        rows: 24,
        cols: 80,
        pixel_width: 0,
        pixel_height: 0,
    })?;
    let mut random = [0; 40];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut random)?;
    let token = crate::assets::hex(&random[..24]);
    let keep_shell =
        std::env::temp_dir().join(format!("trame-keep-{}", crate::assets::hex(&random[24..])));
    // $SHELL, else the password database: a Finder-launched app may not have $SHELL
    let shell = CommandBuilder::new_default_prog().get_shell();
    let mut cmd = CommandBuilder::new(&shell);
    cmd.args(["-l", "-i"]);
    let mut codex_startup = None;
    if let Some(command) = command {
        cmd.arg("-c");
        let (script, startup) = shell_script(
            command,
            &crate::terminal::shq(&shell),
            &crate::terminal::shq(&keep_shell.to_string_lossy()),
        );
        codex_startup = startup;
        cmd.arg(script);
    }
    cmd.cwd(cwd);
    // launched from an agent session, Trame inherits its env: an agent started here would
    // ride that session's auth and settings instead of the user's own
    for (key, _) in std::env::vars_os() {
        if key.to_str().is_some_and(agent_host_var) {
            cmd.env_remove(&key);
        }
    }
    for (key, value) in crate::host_env::host_env() {
        match value {
            Some(value) => cmd.env(key, value),
            None => cmd.env_remove(key),
        }
    }
    // the desktop launcher's: a Trame build started from this shell is not the installed app
    cmd.env_remove("TRAME_DESKTOP_TRAME_DATA");
    cmd.env_remove("TRAME_DESKTOP_LAUNCHER");
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "trame");
    // Trame renders OSC 8 links; CLIs only emit them for terminals they recognize
    cmd.env("FORCE_HYPERLINK", "1");
    cmd.env_remove("OSC7577_TOKEN");
    cmd.env("OSC7577_TOKEN", &token);
    let mut child = pair.slave.spawn_command(cmd)?;
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader()?;
    let mut writer = pair.master.take_writer()?;
    let (input, keys) = mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        for data in keys {
            if writer
                .write_all(&data)
                .and_then(|()| writer.flush())
                .is_err()
            {
                break;
            }
        }
    });
    let (tx, _) = broadcast::channel(1024);
    let term = Arc::new(Term {
        id: id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
        title: title.to_owned(),
        cwd: cwd.to_owned(),
        card: Mutex::new(card),
        project: Mutex::new(project),
        pid: child.process_id().and_then(|p| i32::try_from(p).ok()),
        master: Mutex::new(pair.master),
        input,
        buf: Mutex::new(Buf {
            data: VecDeque::new(),
            codex_startup,
            end: 0,
            exit: None,
            sleep: None,
            waking: false,
        }),
        tx,
        kick: Mutex::new(None),
        resume: Mutex::new(ResumeState::default()),
        task: AtomicBool::new(command.is_some()),
        active: AtomicU64::new(idle::now()),
        typed: Mutex::default(),
        screen_saved: Mutex::new((0, 0)),
        keep_shell,
    });
    let (drained_tx, drained) = mpsc::channel::<()>();
    registry()
        .terms
        .lock()
        .unwrap()
        .insert(term.id.clone(), term.clone());
    let out = term.clone();
    std::thread::spawn(move || {
        let mut parser = osc7577::Parser::new(token);
        let mut chunk = vec![0u8; 1 << 16];
        while let Ok(n) = reader.read(&mut chunk) {
            if n == 0 {
                break;
            }
            let mut changed = false;
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default();
            parser.feed(&chunk[..n], now.as_secs(), |pid, record| {
                changed |= out.report(pid, record);
            });
            out.push(&chunk[..n]);
            if changed {
                RECORD_CHANGED.notify_one();
            }
        }
        let _ = drained_tx.send(());
    });
    let waiter = term.clone();
    std::thread::spawn(move || {
        let code = child.wait().ok().map(|s| s.exit_code());
        // flush the tail; a background job holding the tty open must not keep the exit back
        let _ = drained.recv_timeout(Duration::from_millis(500));
        waiter.finish(code);
    });
    Ok(term)
}

/// `/home/x/…` or `/Users/x/…` from another machine, rebased on this machine's home.
fn rehome(path: &Path, home: &Path) -> Option<PathBuf> {
    let mut parts = path.components();
    parts.next(); // the root
    let foreign = matches!(parts.next(), Some(c) if c.as_os_str() == "home" || c.as_os_str() == "Users")
        && parts.next().is_some();
    foreign.then(|| home.join(parts.as_path()))
}

/// The repo a worktree path belongs to (`…/repo/.claude/worktrees/x` → `…/repo`).
fn repo_root(asked: &str) -> &str {
    ["/.claude/worktrees/", "/.worktrees/"]
        .iter()
        .find_map(|marker| asked.find(marker).map(|i| &asked[..i]))
        .unwrap_or(asked)
}

/// A card's folder as it exists here: a folder the user mapped for it, as given, rebased on
/// this home when it came from another machine, else the git repo holding a deleted worktree.
fn resolve_cwd(asked: &str, home: &Path, folders: &[(String, String)]) -> Option<String> {
    let path = Path::new(asked);
    if !path.is_absolute() {
        return None;
    }
    if path.is_dir() {
        return Some(asked.to_owned());
    }
    let mapped = folders.iter().find_map(|(from, to)| {
        let rest = asked.strip_prefix(from.as_str())?;
        (rest.is_empty() || rest.starts_with('/')).then(|| PathBuf::from(format!("{to}{rest}")))
    });
    let candidates = mapped
        .into_iter()
        .chain(rehome(path, home))
        .chain([path.to_path_buf()]);
    for candidate in candidates {
        if candidate.is_dir() {
            return candidate.to_str().map(str::to_owned);
        }
        // nearest repo above, never the home directory or the filesystem root
        let repo = candidate
            .ancestors()
            .skip(1)
            .take_while(|a| *a != home && a.parent().is_some())
            .find(|a| a.join(".git").exists());
        if let Some(repo) = repo {
            return repo.to_str().map(str::to_owned);
        }
    }
    None
}

/// Folders the user picked for cards whose path doesn't exist here, per machine (not synced).
fn folders_file(root: &Path) -> PathBuf {
    root.join("term-folders.json")
}
fn load_folders(root: &Path) -> Vec<(String, String)> {
    let map: serde_json::Map<String, Value> = std::fs::read(folders_file(root))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    map.into_iter()
        .filter_map(|(from, to)| Some((from, to.as_str()?.to_owned())))
        .collect()
}
fn save_folder(root: &Path, from: &str, to: &str) -> std::io::Result<()> {
    let mut map: serde_json::Map<String, Value> = std::fs::read(folders_file(root))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    map.insert(from.to_owned(), json!(to));
    std::fs::write(folders_file(root), serde_json::to_vec_pretty(&map)?)
}

/// Variables an agent harness sets for its own children (Claude Code, Codex, Anthropic SDK).
pub(crate) fn agent_host_var(key: &str) -> bool {
    [
        "CLAUDE",
        "ANTHROPIC_",
        "CODEX_",
        "OPENAI_",
        "ANTIGRAVITY_",
        "TRAME_SLACK_",
        "TRAME_RELAY_TOKEN",
    ]
    .iter()
    .any(|prefix| key.starts_with(prefix))
}

/// Hang up the terminal, then force it after a grace period.
pub fn kill(id: &str) -> bool {
    let Some(term) = registry().terms.lock().unwrap().remove(id) else {
        return false;
    };
    term.signal(libc::SIGHUP);
    save_now(false);
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(2));
        if !term.exited() {
            term.signal(libc::SIGKILL);
        }
    });
    true
}

/// Stop every terminal before the server drains its connections, saving them first for the next launch.
pub fn shutdown() {
    STOPPED.store(true, Ordering::SeqCst);
    save_now(true);
    SAVED_FILE.lock().unwrap().take();
    let terms: Vec<_> = registry()
        .terms
        .lock()
        .unwrap()
        .drain()
        .map(|(_, t)| t)
        .collect();
    for term in &terms {
        term.signal(libc::SIGHUP);
    }
    let deadline = Instant::now() + Duration::from_secs(1);
    while Instant::now() < deadline && terms.iter().any(|t| !t.exited()) {
        std::thread::sleep(Duration::from_millis(25));
    }
    for term in terms.iter().filter(|t| !t.exited()) {
        term.signal(libc::SIGKILL);
    }
}

pub fn owns(path: &str) -> bool {
    path == "/api/term" || path.starts_with("/api/term/")
}

pub async fn serve(root: &Path, req: Request<Body>) -> Response {
    let path = req.uri().path().to_owned();
    let method = req.method().clone();
    if path == "/api/term/token" && method == Method::GET {
        // readable only same-origin (no CORS headers; proxy rejects cross-site fetches)
        let mut response = json_response(200, json!({"token":registry().token}));
        response
            .headers_mut()
            .insert("cache-control", "no-store".parse().unwrap());
        return response;
    }
    let parts: Vec<&str> = path.split('/').collect();
    if let ["", "api", "term", id, "ws"] = parts.as_slice() {
        // browsers can't set headers on a WebSocket: the token comes in the first frame
        let id = (*id).to_owned();
        return match WebSocketUpgrade::from_request(req, &()).await {
            Ok(upgrade) => upgrade.on_upgrade(move |ws| session(ws, id)),
            Err(e) => e.into_response(),
        };
    }
    let token = req
        .headers()
        .get(TOKEN_HEADER)
        .and_then(|v| v.to_str().ok());
    if token != Some(registry().token.as_str()) {
        return json_response(401, json!({"error":"terminal token required"}));
    }
    match (method, parts.as_slice()) {
        (Method::GET, ["", "api", "term", "agents"]) => {
            let agents = crate::blocking::spawn(installed_agents)
                .await
                .unwrap_or_default();
            json_response(200, Value::Array(agents))
        }
        (Method::GET, ["", "api", "term", "running"]) => {
            let running = running_in_shells().await;
            let map = running
                .into_iter()
                .map(|r| (r.session.id, Value::String(r.term)))
                .collect();
            json_response(200, Value::Object(map))
        }
        // the agent sessions running in Trame shells, with their name and state
        (Method::GET, ["", "api", "term", "sessions"]) => {
            json_response(200, json!(running_in_shells().await))
        }
        // who talks to whom over the local agent relay, matched to these shells' agents
        (Method::GET, ["", "api", "term", "relay"]) => json_response(200, relay_graph(root).await),
        // send a message still waiting for its answer on to another agent: `{message, to}`
        (Method::POST, ["", "api", "term", "relay", "forward"]) => {
            let bytes = axum::body::to_bytes(req.into_body(), 4096)
                .await
                .unwrap_or_default();
            let body = serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null);
            let (Some(id), Some(to)) = (body["message"].as_str(), body["to"].as_str()) else {
                return json_response(400, json!({"error":"expected {message, to}"}));
            };
            let graph = relay_graph(root).await;
            match crate::relay_graph::forward(root, &graph, id, to).await {
                Ok(()) => json_response(200, json!({"ok":true})),
                Err(e) => json_response(409, json!({"error":e})),
            }
        }
        // the background sessions `/fork` started, by the session they were forked from
        (Method::GET, ["", "api", "term", "forks"]) => {
            let root = root.to_owned();
            let forks = crate::blocking::spawn(move || forks::all(&root))
                .await
                .unwrap_or_default();
            json_response(200, json!(forks))
        }
        // stops a fork no shell is attached to
        (Method::DELETE, ["", "api", "term", "forks", job]) => {
            let (root, job) = (root.to_owned(), (*job).to_owned());
            let closed = crate::blocking::spawn(move || forks::close(&root, &job)).await;
            closed_response(closed.unwrap_or_else(|e| Err(e.into())).map(|()| true))
        }
        // the running and just-finished subagents of the Claude sessions in `?sessions=a,b`
        (Method::GET, ["", "api", "term", "subagents"]) => {
            let ids: Vec<String> =
                crate::sessions::query_param(req.uri().query().unwrap_or(""), "sessions")
                    .unwrap_or_default()
                    .split(',')
                    .filter(|id| !id.is_empty())
                    .map(str::to_owned)
                    .collect();
            let subs = crate::blocking::spawn(move || {
                crate::claude_accounts::dirs()
                    .iter()
                    .flat_map(|d| subagents(&d.join("projects"), &ids))
                    .collect::<Vec<_>>()
            })
            .await
            .unwrap_or_default();
            json_response(200, json!(subs))
        }
        // a subagent's prompt, models and progress, for its hover card
        (Method::GET, ["", "api", "term", "subagents", session, id]) => {
            let (session, id) = ((*session).to_owned(), (*id).to_owned());
            let detail = crate::blocking::spawn(move || {
                crate::claude_accounts::dirs()
                    .iter()
                    .find_map(|d| subagent_detail(&d.join("projects"), &session, &id))
            })
            .await
            .ok()
            .flatten();
            match detail {
                Some(d) => json_response(200, json!(d)),
                None => json_response(404, json!({"error":"no such subagent"})),
            }
        }
        // the sidebar's footer: plan usage from settings' `usageCommand`, this host, the hosts that sync with it
        (Method::GET, ["", "api", "term", "usage"]) => json_response(200, usage_bar(root).await),
        // the recent `/advices` runs, by the session that asked them
        (Method::GET, ["", "api", "term", "advices"]) => {
            let runs = crate::blocking::spawn(|| {
                let mut runs = advices_dir().map(|d| advice_runs(&d)).unwrap_or_default();
                let projects: Vec<_> = crate::claude_accounts::dirs()
                    .iter()
                    .map(|d| d.join("projects"))
                    .collect();
                link_subagents(&mut runs, &projects);
                runs
            })
            .await
            .unwrap_or_default();
            json_response(200, json!(runs))
        }
        // an image a shell printed the path of, for the hover preview
        (Method::GET, ["", "api", "term", "file"]) => {
            let path = crate::sessions::query_param(req.uri().query().unwrap_or(""), "path");
            let home = std::env::var_os("HOME").map(PathBuf::from);
            let found =
                crate::blocking::spawn(move || preview_image(path.as_deref()?, home.as_deref()))
                    .await
                    .ok()
                    .flatten();
            match found {
                Some(Ok((mime, bytes))) => (
                    axum::http::StatusCode::OK,
                    [
                        ("content-type", mime),
                        ("x-content-type-options", "nosniff"),
                        ("cache-control", "no-store"),
                    ],
                    bytes,
                )
                    .into_response(),
                Some(Err(error)) => json_response(400, json!({"error":error})),
                None => json_response(404, json!({"error":"no such image"})),
            }
        }
        (Method::GET, ["", "api", "term", "theme"]) => {
            let theme = crate::blocking::spawn(terminal_look).await.ok().flatten();
            json_response(200, theme.unwrap_or(Value::Null))
        }
        (Method::GET, ["", "api", "term"]) => {
            let terms = registry().terms.lock().unwrap();
            let mut list: Vec<_> = terms.values().map(|t| t.summary()).collect();
            list.sort_by(|a, b| a["title"].as_str().cmp(&b["title"].as_str()));
            json_response(200, Value::Array(list))
        }
        (Method::POST, ["", "api", "term"]) => {
            let Ok(bytes) = axum::body::to_bytes(req.into_body(), 64 * 1024).await else {
                return json_response(400, json!({"error":"body unavailable"}));
            };
            let body = serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null);
            create(root, &body).await
        }
        // pick a local folder for a card path that doesn't exist here, and remember it
        (Method::POST, ["", "api", "term", "folders"]) => {
            let Ok(bytes) = axum::body::to_bytes(req.into_body(), 64 * 1024).await else {
                return json_response(400, json!({"error":"body unavailable"}));
            };
            let body = serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null);
            let Some(from) = body["from"]
                .as_str()
                .filter(|f| f.starts_with('/'))
                .map(str::to_owned)
            else {
                return json_response(400, json!({"error":"from must be an absolute path"}));
            };
            let root = root.to_path_buf();
            let picked = crate::blocking::spawn(move || {
                let picked = crate::platform::pick_folder(&format!("Folder for {from}"), None);
                if let Some(to) = picked.as_str() {
                    let to = to.trim_end_matches('/');
                    save_folder(&root, &from, to)?;
                    return Ok::<_, std::io::Error>(json!({"from":from,"to":to}));
                }
                Ok(picked)
            })
            .await;
            match picked {
                Ok(Ok(value)) => json_response(200, value),
                _ => json_response(500, json!({"error":"could not save the folder"})),
            }
        }
        // which of these folders are git worktrees (their `.git` is a file, not a directory), and which are gone
        (Method::POST, ["", "api", "term", "worktrees"]) => {
            let Ok(bytes) = axum::body::to_bytes(req.into_body(), 256 * 1024).await else {
                return json_response(400, json!({"error":"body unavailable"}));
            };
            let body = serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null);
            let paths: Vec<String> = body["paths"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|p| {
                            p.as_str().filter(|p| p.starts_with('/')).map(str::to_owned)
                        })
                        .take(500)
                        .collect()
                })
                .unwrap_or_default();
            let (found, missing) = crate::blocking::spawn(move || {
                let (gone, here): (Vec<_>, Vec<_>) =
                    paths.into_iter().partition(|p| !Path::new(p).is_dir());
                let found = here
                    .into_iter()
                    .filter(|p| Path::new(p).join(".git").is_file())
                    .collect::<Vec<_>>();
                (found, gone)
            })
            .await
            .unwrap_or_default();
            json_response(200, json!({"worktrees":found,"missing":missing}))
        }
        // the name of the repo each folder belongs to; a worktree, even deleted, names its main checkout
        (Method::POST, ["", "api", "term", "repos"]) => {
            let Ok(bytes) = axum::body::to_bytes(req.into_body(), 256 * 1024).await else {
                return json_response(400, json!({"error":"body unavailable"}));
            };
            let body = serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null);
            let paths: Vec<String> = body["paths"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|p| p.as_str().filter(|p| p.starts_with('/')).map(str::to_owned))
                .take(500)
                .collect();
            let home = std::env::var("HOME").unwrap_or_default();
            let repos = crate::blocking::spawn(move || {
                paths
                    .into_iter()
                    .filter_map(|p| {
                        let repo = crate::repos::main_checkout(Path::new(&p), Path::new(&home))?;
                        Some((p, json!(repo.file_name()?.to_str()?)))
                    })
                    .collect::<serde_json::Map<_, _>>()
            })
            .await
            .unwrap_or_default();
            json_response(200, json!({ "repos": repos }))
        }
        // a Claude session running in a terminal outside Trame: stop it there, resume it in a Trame shell
        (Method::POST, ["", "api", "term", "move-in"]) => {
            let Ok(bytes) = axum::body::to_bytes(req.into_body(), 64 * 1024).await else {
                return json_response(400, json!({"error":"body unavailable"}));
            };
            let body = serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null);
            let Some(id) = body["session"]
                .as_str()
                .filter(|s| crate::routes::valid_uuid(s))
                .map(str::to_owned)
            else {
                return json_response(400, json!({"error":"session must be a Claude session id"}));
            };
            let shells: Vec<u32> = {
                let terms = registry().terms.lock().unwrap();
                terms
                    .values()
                    .filter(|t| !t.exited())
                    .filter_map(|t| u32::try_from(t.pid?).ok())
                    .collect()
            };
            let lookup = id.clone();
            let found = crate::blocking::spawn(move || {
                let files = claude_session_files();
                find_outside(
                    &files,
                    &lookup,
                    &crate::diagnostics::processes(),
                    &shells,
                    proc_start,
                )
            })
            .await
            .unwrap_or(Err("not_running"));
            let outside = match found {
                Ok(o) => o,
                Err("in_trame") => {
                    return json_response(
                        409,
                        json!({"error":"this session already runs in a Trame shell","code":"in_trame"}),
                    );
                }
                Err(code) => {
                    return json_response(
                        404,
                        json!({"error":"this session isn't running in another terminal","code":code}),
                    );
                }
            };
            if outside.busy && body["force"] != true {
                return json_response(
                    409,
                    json!({"error":"it is in the middle of a turn","code":"busy"}),
                );
            }
            let pid = outside.pid;
            if !crate::blocking::spawn(move || stop_process(pid))
                .await
                .unwrap_or(false)
            {
                return json_response(
                    500,
                    json!({"error":"it didn't exit in the other terminal","code":"still_running"}),
                );
            }
            let open = json!({
                "cwd": outside.cwd,
                "command": format!("{}claude --resume {id}", crate::claude_accounts::resume_prefix(&id)),
                "card": body["card"],
                "title": body["title"],
            });
            create(root, &open).await
        }
        // choose any folder to open a shell in: the path, `{cancelled}` or `{error}`
        (Method::POST, ["", "api", "term", "pick"]) => {
            let Ok(bytes) = axum::body::to_bytes(req.into_body(), 64 * 1024).await else {
                return json_response(400, json!({"error":"body unavailable"}));
            };
            let body = serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null);
            let start = body["start"].as_str().map(str::to_owned);
            let picked = crate::blocking::spawn(move || {
                crate::platform::pick_folder("Open a terminal in", start.as_deref())
            })
            .await
            .unwrap_or_else(|_| json!({"error":"folder dialog failed"}));
            json_response(200, picked)
        }
        (Method::GET, ["", "api", "term", id, "now"]) => {
            let term = registry().terms.lock().unwrap().get(*id).cloned();
            let Some(term) = term else {
                return json_response(404, json!({"error":"not found"}));
            };
            let now = crate::blocking::spawn(move || {
                let cwd = term.live_cwd().unwrap_or_else(|| term.cwd.clone());
                json!({"cwd":cwd,"process":term.foreground()})
            })
            .await
            .unwrap_or_else(|_| json!({"cwd":null,"process":null}));
            json_response(200, now)
        }
        // link a running shell to a card (`{"card":null}` unlinks), or move it to a project; a key left out is kept
        (Method::PATCH, ["", "api", "term", id]) => {
            let Ok(bytes) = axum::body::to_bytes(req.into_body(), 64 * 1024).await else {
                return json_response(400, json!({"error":"body unavailable"}));
            };
            let body = serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null);
            let Some(term) = registry().terms.lock().unwrap().get(*id).cloned() else {
                return json_response(404, json!({"error":"not found"}));
            };
            match relink(&term, &body) {
                Ok(()) => json_response(200, term.summary()),
                Err(e) => json_response(400, json!({"error":e})),
            }
        }
        // stop the agent's current turn: the Esc key it reads as an interrupt
        // type the relay notice into this terminal's agent, on the user's click only
        (Method::POST, ["", "api", "term", id, "relay-deliver"]) => {
            let Some(term) = get(id) else {
                return json_response(404, json!({"error":"not found"}));
            };
            let graph = relay_graph(root).await;
            let Some((line, count)) = crate::relay_graph::notice(&graph, id) else {
                return json_response(
                    409,
                    json!({"error":"no unread relay message for this agent"}),
                );
            };
            mail::type_notice(&term, &line).await;
            json_response(200, json!({"delivered": count}))
        }
        (Method::POST, ["", "api", "term", id, "interrupt"]) => {
            let Some(term) = registry().terms.lock().unwrap().get(*id).cloned() else {
                return json_response(404, json!({"error":"not found"}));
            };
            term.write(b"\x1b");
            json_response(200, json!({"ok":true}))
        }
        // stop an idle agent to free its memory; the tab sleeps and resumes the same conversation
        (Method::POST, ["", "api", "term", id, "suspend"]) => {
            let Some(term) = get(id) else {
                return json_response(404, json!({"error":"not found"}));
            };
            match crate::blocking::spawn(move || suspend(&term, None, None)).await {
                Ok(Ok(())) => json_response(200, json!({"ok":true})),
                Ok(Err(e)) => json_response(409, json!({"error":e})),
                Err(_) => json_response(500, json!({"error":"suspend failed"})),
            }
        }
        // stop the agent, even mid-turn, and start it again on the same conversation; Gemini may pick other flags
        (Method::POST, ["", "api", "term", id, "restart"]) => {
            let Some(term) = get(id) else {
                return json_response(404, json!({"error":"not found"}));
            };
            let Ok(bytes) = axum::body::to_bytes(req.into_body(), 64 * 1024).await else {
                return json_response(400, json!({"error":"body unavailable"}));
            };
            let agy = if bytes.iter().all(u8::is_ascii_whitespace) {
                None
            } else {
                let Ok(flags) = serde_json::from_slice::<AgyFlags>(&bytes) else {
                    return json_response(
                        400,
                        json!({"error":"expected no body, or {sandbox, mode?, skipPermissions?}"}),
                    );
                };
                Some(flags)
            };
            let stopping = term.clone();
            match crate::blocking::spawn(move || suspend(&stopping, Some(Restart { agy }), None))
                .await
            {
                Ok(Ok(())) => {}
                Ok(Err(e)) => return json_response(409, json!({"error":e})),
                Err(_) => return json_response(500, json!({"error":"restart failed"})),
            }
            if !term.wake().await {
                let error = if term.exited() {
                    "the shell exited before the agent could restart"
                } else {
                    "stopped, but another job is in the foreground: choose Resume"
                };
                return json_response(409, json!({"error":error}));
            }
            json_response(200, json!({"ok":true}))
        }
        // have the idle agent write a handoff document, and wait for it: what another agent starts from
        (Method::POST, ["", "api", "term", id, "handoff"]) => match brief::write(id).await {
            Ok(handoff) => json_response(200, handoff),
            Err(error) => json_response(409, json!({"error":error})),
        },
        // end the agent with its own exit command, once idle: the one that handed its work off
        (Method::POST, ["", "api", "term", id, "exit"]) => match brief::exit(id).await {
            Ok(()) => json_response(200, json!({"ok":true})),
            Err(error) => json_response(409, json!({"error":error})),
        },
        (Method::POST, ["", "api", "term", id, "resume"]) => {
            let Some(term) = get(id) else {
                return json_response(404, json!({"error":"not found"}));
            };
            if !term.wake().await && term.resume.lock().unwrap().asleep.is_some() {
                return json_response(409, json!({"error":"another job is in the foreground"}));
            }
            json_response(200, json!({"ok":true}))
        }
        (Method::DELETE, ["", "api", "term", id]) => closed_response(close_shell(root, id).await),
        _ => json_response(404, json!({"error":"not found"})),
    }
}

/// Ends shell `id`, false when there is none; the background session attached in it stops too, or it would run on.
async fn close_shell(root: &Path, id: &str) -> anyhow::Result<bool> {
    let job = running_in_shells()
        .await
        .into_iter()
        .find(|r| r.term == id)
        .and_then(|r| r.session.job);
    let (root, id) = (root.to_owned(), id.to_owned());
    crate::blocking::spawn(move || {
        let found = kill(&id);
        job.map_or(Ok(()), |job| forks::close(&root, &job))?;
        Ok(found)
    })
    .await?
}

fn closed_response(closed: anyhow::Result<bool>) -> Response {
    match closed {
        Ok(found) => json_response(if found { 200 } else { 404 }, json!({"ok":found})),
        Err(e) => json_response(502, json!({"error":format!("{e:#}")})),
    }
}

/// A restart: the agent stops in any state and wakes on its session, Gemini with `agy` flags when given.
#[derive(Clone, Copy)]
struct Restart {
    agy: Option<AgyFlags>,
}

/// Stops the idle agent in `term` and leaves the tab asleep on its session, or stops it to wake again on `restart`;
/// `idle`: only after that long without activity, and with nothing it started still running.
fn suspend(
    term: &Term,
    restart: Option<Restart>,
    idle: Option<Duration>,
) -> Result<(), &'static str> {
    let shell = term
        .pid
        .and_then(|pid| u32::try_from(pid).ok())
        .ok_or("the shell has exited")?;
    let dirs = crate::claude_accounts::dirs();
    let agy = agy_dir();
    let codex = codex_sessions_dir();
    let codex_names = codex_thread_names(codex.as_deref());
    let vibe = vibe_sessions_dir();
    let pi = pi_agent_dir();
    let all = crate::diagnostics::processes();
    let mut running = running_agents(
        &all,
        &[(term.id.clone(), shell)],
        |p| claude_session(&dirs, p.pid).or_else(|| claude_attached(&dirs, p)),
        |pid, arg_id| agy_live_session(agy.as_deref(), pid, arg_id),
        |p, parent| codex_live_session(codex.as_deref(), p, parent),
        |id| codex_names.get(id).cloned(),
        |p, run, children| vibe_live_session(vibe.as_deref(), p, run, children),
        |p, all| pi_live_session(pi.as_deref(), p, all),
    );
    // a working Codex refuses, as a working Claude does
    codex_turns(&mut running, codex.as_deref());
    let mut state = term.resume.lock().unwrap();
    if state.suspending || state.asleep.is_some() {
        return Err("already suspended");
    }
    let osc = term.foreground_record(&state);
    let (pid, mut agent, known) =
        active_agent(term, osc, state.agy, &running).ok_or("no agent to suspend in this shell")?;
    if restart.is_some() && known.is_some_and(|r| r.session.job.is_some()) {
        return Err(
            "a background session keeps running when its shell exits: restart it with claude respawn",
        );
    }
    if let Some(flags) = restart.and_then(|r| r.agy) {
        if agent.kind != "agy" || agent.osc.is_some() {
            return Err("only Gemini restarts with other flags");
        }
        agent.agy = Some(flags);
    } else if restart.is_none()
        && known.is_some_and(|r| r.session.busy || r.session.waiting.is_some())
    {
        return Err("the agent is working or waiting on you");
    }
    if let Some(after) = idle {
        // Claude's last status change counts as activity too
        let changed = known.and_then(|r| r.session.updated_at).map(|ms| ms / 1000);
        let quiet = term.quiet_for().min(Duration::from_secs(
            idle::now().saturating_sub(changed.unwrap_or(0)),
        ));
        if quiet < after || idle::left_running(&all, pid) {
            return Err("the agent is not idle");
        }
    }
    if !term.keep_shell_open() {
        return Err("could not keep the shell open");
    }
    state.suspending = true;
    drop(state);
    // the screen as the agent left it: its exit output and the shell prompt are held back in panes
    if restart.is_none() {
        term.mark_asleep(Some(idle::now()));
    }
    let stopped = stop_process(pid);
    let mut state = term.resume.lock().unwrap();
    state.suspending = false;
    let failed = |e| {
        term.mark_awake();
        Err(e)
    };
    if !stopped {
        term.release_keep_shell();
        return failed("the agent did not stop");
    }
    if term.exited() {
        term.release_keep_shell();
        return failed("the shell has exited");
    }
    if let Some(osc) = &mut agent.osc {
        let Some(latest) = state.live.take_if(|l| l.record.pid == osc.record.pid) else {
            return failed("the program withdrew its resume record");
        };
        osc.record = latest.record;
    }
    if let Some(flags) = restart.and_then(|r| r.agy) {
        state.agy = Some(flags);
    }
    agent.suspended = restart.is_none();
    state.asleep = Some(agent);
    drop(state);
    // a suspended agent's pane says so over its frozen screen
    let note: &[u8] = match restart {
        Some(Restart { agy: Some(_) }) => {
            b"\r\n\x1b[2m[trame] restarting Gemini with the flags picked\x1b[0m\r\n"
        }
        Some(Restart { agy: None }) => b"\r\n\x1b[2m[trame] restarting the agent\x1b[0m\r\n",
        None => b"",
    };
    // the stopped program can't undo its mouse and key modes: left on, mouse moves type reports into the shell
    term.push(&[PROGRAM_MODES_OFF, note].concat());
    save_now(false);
    Ok(())
}

/// Sets the `card` and `project` a PATCH names, keeping the other; nothing changes when either is invalid.
fn relink(term: &Term, body: &Value) -> Result<(), &'static str> {
    let card = body
        .get("card")
        .map(card_id)
        .transpose()
        .map_err(|()| "card must be a card id")?;
    let project = body
        .get("project")
        .map(card_id)
        .transpose()
        .map_err(|()| "project must be a project id")?;
    if let Some(card) = card {
        *term.card.lock().unwrap() = card;
    }
    if let Some(project) = project {
        *term.project.lock().unwrap() = project;
    }
    Ok(())
}

/// A request's `card` or `project`: null for none, else its id.
fn card_id(value: &Value) -> Result<Option<String>, ()> {
    match value {
        Value::Null => Ok(None),
        card => card
            .as_str()
            .filter(|c| crate::routes::valid_uuid(c))
            .map(|c| Some(c.to_owned()))
            .ok_or(()),
    }
}

/// A subagent an agent session spawned, from Claude Code's `<session>/subagents/agent-<id>.meta.json` (an internal format).
#[derive(Debug, PartialEq, serde::Serialize)]
struct Subagent {
    session: String,
    id: String,
    kind: Option<String>, // its agent type, e.g. Explore, general-purpose
    description: Option<String>,
    model: Option<String>,
    done: bool,
    started_at: Option<u64>, // epoch ms of its transcript's first entry
    updated_at: Option<u64>, // epoch ms of its transcript's last write
}

// a finished subagent stays listed this long; one silent this long without finishing is taken as dead
const SUBAGENT_RECENT: std::time::Duration = std::time::Duration::from_mins(10);
const SUBAGENT_STALE: std::time::Duration = std::time::Duration::from_mins(30);

/// The model a subagent was asked to run on; a fork's `inherit` names none.
fn asked_model(meta: &Value) -> Option<String> {
    let model = meta["model"].as_str().filter(|m| *m != "inherit")?;
    Some(model.to_owned())
}

fn subagents(projects: &Path, sessions: &[String]) -> Vec<Subagent> {
    let roots: Vec<PathBuf> = std::fs::read_dir(projects)
        .into_iter()
        .flatten()
        .flatten()
        .map(|p| p.path())
        .collect();
    let mut out = Vec::new();
    for session in sessions {
        let Some(dir) = roots
            .iter()
            .map(|r| r.join(session).join("subagents"))
            .find(|d| d.is_dir())
        else {
            continue;
        };
        for f in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            let name = f.file_name();
            let Some(id) = name.to_str().and_then(|n| n.strip_suffix(".meta.json")) else {
                continue;
            };
            let Some(meta) = std::fs::read(f.path())
                .ok()
                .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            else {
                continue;
            };
            let done = meta["finished"] == true;
            let written = std::fs::metadata(dir.join(format!("{id}.jsonl")))
                .and_then(|m| m.modified())
                .unwrap_or(std::time::UNIX_EPOCH);
            let quiet = written.elapsed().unwrap_or_default();
            if quiet
                > if done {
                    SUBAGENT_RECENT
                } else {
                    SUBAGENT_STALE
                }
            {
                continue;
            }
            let text = |k: &str| meta[k].as_str().map(str::to_owned);
            out.push(Subagent {
                session: session.clone(),
                id: id.trim_start_matches("agent-").to_owned(),
                kind: text("agentType"),
                description: text("description"),
                model: asked_model(&meta),
                done,
                started_at: first_timestamp(&dir.join(format!("{id}.jsonl"))),
                updated_at: written
                    .duration_since(std::time::UNIX_EPOCH)
                    .ok()
                    .and_then(|t| u64::try_from(t.as_millis()).ok()),
            });
        }
    }
    out
}

/// What a subagent was asked and has done so far, from its meta file and transcript, for its hover card.
#[derive(Debug, Default, PartialEq, serde::Serialize)]
struct SubagentDetail {
    prompt: Option<String>,
    model: Option<String>,    // as asked, e.g. sonnet
    resolved: Option<String>, // as run, e.g. claude-sonnet-5-5
    effort: Option<String>,
    background: bool,
    depth: Option<u64>,
    tools: Vec<(String, u64)>, // calls by tool, most first
    now: Option<String>,       // the call it waits on, while it runs
    context: Option<u64>,      // tokens in its latest request
    output: u64,               // tokens it wrote
}

// a subagent's prompt is cut to this many characters
const SUBAGENT_PROMPT_MAX: usize = 4000;

/// The details of subagent `id` of session `session`; `None` when it is not on disk.
fn subagent_detail(projects: &Path, session: &str, id: &str) -> Option<SubagentDetail> {
    use std::io::BufRead;
    let safe = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
    if !safe(session) || !safe(id) {
        return None;
    }
    let dir = std::fs::read_dir(projects)
        .ok()?
        .flatten()
        .map(|p| p.path().join(session).join("subagents"))
        .find(|d| d.is_dir())?;
    let meta: Value =
        serde_json::from_slice(&std::fs::read(dir.join(format!("agent-{id}.meta.json"))).ok()?)
            .ok()?;
    let text = |k: &str| meta[k].as_str().map(str::to_owned);
    let mut d = SubagentDetail {
        model: asked_model(&meta),
        effort: text("effort"),
        background: meta["requestShape"] == "background",
        depth: meta["spawnDepth"].as_u64(),
        ..SubagentDetail::default()
    };
    let mut tools: Vec<(String, u64)> = Vec::new();
    let file = std::fs::File::open(dir.join(format!("agent-{id}.jsonl"))).ok()?;
    for line in std::io::BufReader::new(file).lines().map_while(Result::ok) {
        let Ok(entry) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let msg = &entry["message"];
        if entry["type"] == "user" {
            if d.prompt.is_none() {
                let content = &msg["content"];
                let prompt = content.as_str().map(str::to_owned).or_else(|| {
                    content.as_array().map(|parts| {
                        parts
                            .iter()
                            .filter_map(|p| p["text"].as_str())
                            .collect::<Vec<_>>()
                            .join("\n")
                    })
                });
                d.prompt = prompt.map(|p| p.chars().take(SUBAGENT_PROMPT_MAX).collect());
            } else {
                d.now = None; // a tool's result came back
            }
            continue;
        }
        if entry["type"] != "assistant" {
            continue;
        }
        if let Some(m) = msg["model"].as_str().filter(|m| !m.starts_with('<')) {
            d.resolved = Some(m.to_owned());
        }
        let usage = &msg["usage"];
        d.output += usage["output_tokens"].as_u64().unwrap_or(0);
        if let Some(context) = usage_context(usage) {
            d.context = Some(context);
        }
        for part in msg["content"].as_array().into_iter().flatten() {
            if part["type"] != "tool_use" {
                continue;
            }
            let name = part["name"].as_str().unwrap_or("tool");
            match tools.iter_mut().find(|(n, _)| n == name) {
                Some((_, n)) => *n += 1,
                None => tools.push((name.to_owned(), 1)),
            }
            d.now = Some(tool_call(name, &part["input"]));
        }
    }
    if meta["finished"] == true {
        d.now = None;
    }
    tools.sort_by_key(|t| std::cmp::Reverse(t.1));
    d.tools = tools;
    Some(d)
}

/// `Grep("audit_event", src/reports)`: a tool call with its main argument, for a glance.
fn tool_call(name: &str, input: &Value) -> String {
    let arg = |k: &str| input[k].as_str().filter(|v| !v.is_empty());
    let main = [
        "command",
        "pattern",
        "file_path",
        "path",
        "url",
        "query",
        "description",
        "prompt",
    ]
    .iter()
    .find_map(|k| arg(k));
    let Some(main) = main else {
        return name.to_owned();
    };
    let main: String = main
        .lines()
        .next()
        .unwrap_or_default()
        .chars()
        .take(120)
        .collect();
    match arg("path").filter(|_| arg("pattern").is_some()) {
        Some(path) => format!("{name}(\"{main}\", {path})"),
        None => format!("{name}({main})"),
    }
}

/// The `timestamp` of a transcript's first entry, in epoch ms.
fn first_timestamp(path: &Path) -> Option<u64> {
    use std::io::BufRead;
    // a fork's transcript opens with an entry that has none
    let at = std::io::BufReader::new(std::fs::File::open(path).ok()?)
        .lines()
        .take(3)
        .find_map(|line| {
            let entry: Value = serde_json::from_str(&line.ok()?).ok()?;
            chrono::DateTime::parse_from_rfc3339(entry["timestamp"].as_str()?).ok()
        })?;
    u64::try_from(at.timestamp_millis()).ok()
}

/// Where the `/advices` runner keeps its runs.
fn advices_dir() -> Option<PathBuf> {
    if let Some(d) = std::env::var_os("ADVICES_RUNS_DIR") {
        return Some(PathBuf::from(d));
    }
    let data = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .or_else(|| Some(PathBuf::from(std::env::var_os("HOME")?).join(".local/share")))?;
    Some(data.join("advices/runs"))
}

/// An `/advices` run: other LLMs asked for a second opinion by an agent session.
#[derive(Debug, PartialEq, serde::Serialize)]
struct Advice {
    run: String,
    session: String,
    /// the subagent of `session` that asked, when one did
    subagent: Option<String>,
    question: String, // without the standard no-tools preamble
    advisors: Vec<Advisor>,
    done: bool,
    dir: String,
    asked_at: Option<u64>, // epoch ms
    context_bytes: Option<u64>,
    prompt_bytes: Option<u64>,
}

#[derive(Debug, PartialEq, serde::Serialize)]
struct Advisor {
    name: String,
    status: String, // running, ok, failed, pending
    model: Option<String>,
    effort: Option<String>,
    seconds: Option<u64>,
    exit_code: Option<i64>,
}

// an advices question is cut to this many characters
const QUESTION_MAX: usize = 2000;

/// The question without the preamble the advices skill puts first (`Do not use any tools (…): …. `).
fn strip_preamble(q: &str) -> &str {
    let q = q.trim();
    if !q.starts_with("Do not use any tools") {
        return q;
    }
    q.find(". ")
        .or_else(|| q.find(".\n"))
        .map_or(q, |end| q[end + 1..].trim_start())
}

/// An advisor's `raw/<name>.meta` once it has answered: `<exit code> <seconds> <effort> [model]`.
fn advisor_meta(path: &Path, name: String) -> Advisor {
    let meta = std::fs::read_to_string(path).unwrap_or_default();
    let mut f = meta.split_whitespace();
    let exit_code = f.next().and_then(|v| v.parse::<i64>().ok());
    let seconds = f.next().and_then(|v| v.parse().ok());
    let effort = f.next().filter(|e| *e != "default").map(str::to_owned);
    let model = f.next().map(str::to_owned);
    Advisor {
        name,
        status: match exit_code {
            None => "running",
            Some(0) => "ok",
            Some(_) => "failed",
        }
        .into(),
        model,
        effort,
        seconds,
        exit_code,
    }
}

const USAGE_TTL: Duration = Duration::from_mins(5);
const USAGE_TIMEOUT: Duration = Duration::from_secs(20);

/// `{usage, host, hosts}`; the usage command's output is kept for [`USAGE_TTL`].
async fn usage_bar(root: &Path) -> Value {
    static LAST: Mutex<Option<(Instant, Value)>> = Mutex::new(None);
    let cached = LAST
        .lock()
        .unwrap()
        .clone()
        .filter(|(at, _)| at.elapsed() < USAGE_TTL);
    let usage = if let Some((_, v)) = cached {
        v
    } else {
        let command = crate::settings::read(&crate::settings_file(root))["usageCommand"]
            .as_str()
            .map(str::trim)
            .filter(|c| !c.is_empty())
            .map(str::to_owned);
        let v = match command {
            Some(c) => run_usage(&c).await,
            None => json!([]),
        };
        *LAST.lock().unwrap() = Some((Instant::now(), v.clone()));
        v
    };
    let host = crate::startup::node_id().unwrap_or_default();
    let root = root.to_path_buf();
    let mut hosts = crate::blocking::spawn(move || synced_hosts(&root))
        .await
        .unwrap_or_default();
    hosts.retain(|h| h != &host);
    json!({"usage":usage,"host":host,"hosts":hosts})
}

/// `[{tool, name, used, resets_at}]` from a command printing that JSON (e.g. `choub usage --json`); `[]` on failure.
async fn run_usage(command: &str) -> Value {
    let run = tokio::process::Command::new("sh")
        .args(["-c", command])
        .kill_on_drop(true)
        .output();
    let Ok(Ok(out)) = tokio::time::timeout(USAGE_TIMEOUT, run).await else {
        return json!([]);
    };
    let rows = serde_json::from_slice::<Value>(&out.stdout).unwrap_or_default();
    usage_rows(&rows)
}

fn usage_rows(rows: &Value) -> Value {
    let rows = rows.as_array().map(Vec::as_slice).unwrap_or_default();
    json!(
        rows.iter()
            .filter(|r| r["tool"].is_string() && r["used"].is_number())
            .map(|r| json!({"tool":r["tool"],"name":r["name"],"used":r["used"],"resets_at":r["resets_at"]}))
            .collect::<Vec<_>>()
    )
}

/// The other devices that shared usage through the hub, from the insights cache.
fn synced_hosts(root: &Path) -> Vec<String> {
    #[derive(serde::Deserialize)]
    struct Row {
        node_id: String,
    }
    #[derive(serde::Deserialize)]
    struct Cache {
        #[serde(default)]
        usage: Vec<Row>,
    }
    let Ok(bytes) = std::fs::read(root.join("stats-cache.json")) else {
        return vec![];
    };
    let mut hosts: Vec<String> = serde_json::from_slice::<Cache>(&bytes)
        .map(|c| c.usage.into_iter().map(|r| r.node_id).collect())
        .unwrap_or_default();
    hosts.sort();
    hosts.dedup();
    hosts
}

const ADVICE_RECENT: std::time::Duration = std::time::Duration::from_hours(12);

/// The runs of the last 12h that recorded their asking session (`session.txt`); the manifest only lands once they finish.
/// Fills in the subagent behind each run, kept once found or once the run is old enough to have none.
fn link_subagents(runs: &mut [Advice], projects: &[PathBuf]) {
    static LINKS: std::sync::LazyLock<Mutex<HashMap<String, Option<String>>>> =
        std::sync::LazyLock::new(Default::default);
    let mut links = LINKS.lock().unwrap();
    links.retain(|run, _| runs.iter().any(|a| a.run == *run));
    for a in runs {
        if let Some(known) = links.get(&a.run) {
            a.subagent.clone_from(known);
            continue;
        }
        a.subagent = projects.iter().find_map(|p| asking_subagent(p, a));
        let settled = a
            .asked_at
            .is_some_and(|at| at + LAUNCH_WINDOW_MS < idle::now() * 1000);
        if a.subagent.is_some() || settled {
            links.insert(a.run.clone(), a.subagent.clone());
        }
    }
}

/// How long before its run starts the runner may have been launched, in ms.
const LAUNCH_WINDOW_MS: u64 = 60_000;

/// The subagent whose transcript launches the runner with this run's question right before the run starts. The
/// runner itself only knows the main session.
fn asking_subagent(projects: &Path, a: &Advice) -> Option<String> {
    use std::io::BufRead;
    let asked = a.asked_at?;
    // the question may be put together from pieces: one full line of it is enough
    let lines: Vec<&str> = a.question.lines().map(str::trim).collect();
    let full = lines.iter().filter(|l| l.len() >= 30).copied();
    let wanted: Vec<&str> = match full.collect::<Vec<_>>() {
        full if full.is_empty() => vec![a.question.trim()],
        full => full,
    };
    let launched = |line: &str| {
        let entry = serde_json::from_str::<Value>(line).ok()?;
        let at = chrono::DateTime::parse_from_rfc3339(entry["timestamp"].as_str()?).ok()?;
        let at = u64::try_from(at.timestamp_millis()).ok()?;
        // the run's own time has whole seconds on some file systems
        let near = at <= asked + 1_000 && asked <= at + LAUNCH_WINDOW_MS;
        let asks = entry["message"]["content"].as_array()?.iter().any(|c| {
            let command = c["input"]["command"].as_str().unwrap_or("");
            command.contains("advices.sh")
                && wanted.iter().any(|l| !l.is_empty() && command.contains(l))
        });
        (near && asks).then_some(())
    };
    let dir = std::fs::read_dir(projects)
        .ok()?
        .flatten()
        .map(|p| p.path().join(&a.session).join("subagents"))
        .find(|d| d.is_dir())?;
    std::fs::read_dir(dir).ok()?.flatten().find_map(|f| {
        let name = f.file_name();
        let id = name
            .to_str()?
            .strip_prefix("agent-")?
            .strip_suffix(".jsonl")?;
        let written = f.metadata().ok()?.modified().ok()?;
        let written = written
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?
            .as_millis();
        // its last line may be the launch: it writes nothing while it waits for the answers
        if written + u128::from(LAUNCH_WINDOW_MS) < u128::from(asked) {
            return None;
        }
        std::io::BufReader::new(std::fs::File::open(f.path()).ok()?)
            .lines()
            .map_while(Result::ok)
            .filter(|l| l.contains("advices.sh") && l.contains("\"tool_use\""))
            .find_map(|l| launched(&l))
            .map(|()| id.to_owned())
    })
}

fn advice_runs(runs: &Path) -> Vec<Advice> {
    let Ok(dirs) = std::fs::read_dir(runs) else {
        return Vec::new();
    };
    dirs.flatten()
        .filter_map(|d| {
            let dir = d.path();
            let asked = std::fs::metadata(dir.join("session.txt"))
                .ok()?
                .modified()
                .ok()?;
            if asked.elapsed().ok()? > ADVICE_RECENT {
                return None;
            }
            let session = std::fs::read_to_string(dir.join("session.txt"))
                .ok()?
                .trim()
                .to_owned();
            let question = std::fs::read_to_string(dir.join("question.md")).unwrap_or_default();
            let manifest: Option<Value> = std::fs::read(dir.join("manifest.json"))
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok());
            let advisors = if let Some(m) = &manifest {
                m["advisors"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|a| {
                        let text =
                            |k: &str| a[k].as_str().filter(|v| !v.is_empty()).map(str::to_owned);
                        Some(Advisor {
                            name: a["name"].as_str()?.to_owned(),
                            status: a["status"].as_str().unwrap_or("ok").to_owned(),
                            model: text("model"),
                            effort: text("effort").filter(|e| e != "default"),
                            seconds: a["seconds"].as_u64(),
                            exit_code: a["exit_code"].as_i64(),
                        })
                    })
                    .collect()
            } else {
                let mut names: Vec<String> = std::fs::read_dir(dir.join("raw"))
                    .into_iter()
                    .flatten()
                    .flatten()
                    .filter_map(|f| {
                        f.file_name()
                            .to_str()?
                            .strip_suffix(".log")
                            .filter(|n| !n.ends_with(".runner")) // a runner's own log, not an advisor
                            .map(str::to_owned)
                    })
                    .collect();
                names.sort();
                // an advisor that answered wrote its meta before the run's manifest
                names
                    .into_iter()
                    .map(|name| advisor_meta(&dir.join("raw").join(format!("{name}.meta")), name))
                    .collect()
            };
            Some(Advice {
                run: d.file_name().into_string().ok()?,
                session,
                subagent: None,
                question: strip_preamble(&question)
                    .chars()
                    .take(QUESTION_MAX)
                    .collect(),
                advisors,
                done: manifest.is_some(),
                dir: dir.to_string_lossy().into_owned(),
                asked_at: asked
                    .duration_since(std::time::UNIX_EPOCH)
                    .ok()
                    .and_then(|t| u64::try_from(t.as_millis()).ok()),
                context_bytes: std::fs::metadata(dir.join("context.md"))
                    .ok()
                    .map(|m| m.len()),
                prompt_bytes: std::fs::metadata(dir.join("prompt.md"))
                    .ok()
                    .map(|m| m.len()),
            })
        })
        .collect()
}

/// An agent's transcript and, for Claude, its `/rename` name and busy / waiting state.
#[derive(Debug, Default, PartialEq, serde::Serialize)]
struct AgentSession {
    id: String,
    name: Option<String>,
    named: bool, // the name is the user's or the conversation's, not derived from the folder
    busy: bool,
    waiting: Option<String>, // what it waits on you for ("input needed", a permission), when it does
    started_at: Option<u64>, // epoch ms, Claude only
    updated_at: Option<u64>, // epoch ms of its last status change, Claude only
    done: bool,              // idle, and its last reply ended with "Follow-ups: none"
    follow_ups: Option<Vec<String>>, // idle: the items of its last reply's follow-ups list
    /// the items its reply before listed and the last one no longer does: done, or dropped
    #[serde(skip_serializing_if = "Vec::is_empty")]
    follow_ups_done: Vec<String>,
    /// the model of its latest reply, Claude only
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    /// the config dir of the Claude account it runs on, when not the default
    #[serde(skip_serializing_if = "Option::is_none")]
    account: Option<String>,
    /// tokens its latest reply was written with (prompt, cached or not), Claude only
    #[serde(skip_serializing_if = "Option::is_none")]
    context: Option<u64>,
    /// the background job a `claude attach` shows: the daemon runs it, the shell only shows it
    #[serde(skip_serializing_if = "Option::is_none")]
    job: Option<String>,
}

#[derive(Debug, PartialEq, serde::Serialize)]
struct Running {
    term: String,
    #[serde(skip)]
    pid: u32,
    agent: &'static str,
    #[serde(flatten)]
    session: AgentSession,
    /// A Codex conversation told from when and where it started: enough to show, not to move it.
    #[serde(skip)]
    guessed: bool,
    /// The start of its first prompt, when it has no title.
    #[serde(skip_serializing_if = "Option::is_none")]
    topic: Option<String>,
    /// Restored but not resumed yet: it starts when its shell is first shown.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    asleep: bool,
    /// Asleep because the user suspended it.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    suspended: bool,
    /// Resident memory of the agent and the processes below it, in bytes; what suspending frees.
    #[serde(skip_serializing_if = "Option::is_none")]
    rss: Option<u64>,
    /// Headless agents it started (`codex exec`), listed under it.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    workers: Vec<Worker>,
}

/// A headless agent run started by another agent, such as `codex exec` from a Claude script.
#[derive(Debug, PartialEq, serde::Serialize)]
struct Worker {
    pid: u32,
    agent: &'static str,
    model: Option<String>,
    cwd: Option<String>,
    effort: Option<String>,
    sandbox: Option<String>, // e.g. workspace-write, read-only; "none" when bypassed
    flags: Vec<String>, // its options after `exec`, each with its value: `--sandbox workspace-write`
    prompt: Option<String>,
    started_at: Option<u64>, // epoch ms
    rss: u64,
}

// a worker's prompt is cut to this many characters
const WORKER_PROMPT_MAX: usize = 2000;

/// `codex exec …` (not its sandbox helpers), run directly or through node: a worker with the model and options it was given.
fn codex_worker(p: &crate::diagnostics::Process) -> Option<Worker> {
    exec_args(&p.name, &p.args)?;
    // the listing keeps a few arguments; the prompt and flags need the whole command line
    let full: Vec<String> = std::fs::read(format!("/proc/{}/cmdline", p.pid))
        .map(|raw| {
            String::from_utf8_lossy(&raw)
                .split('\0')
                .filter(|a| !a.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let whole = full
        .split_first()
        .and_then(|(exe, args)| exec_args(exe.rsplit('/').next().unwrap_or(exe), args))
        .or_else(|| exec_args(&p.name, &p.args))?;
    let cwd = std::fs::read_link(format!("/proc/{}/cwd", p.pid))
        .ok()
        .map(|c| c.to_string_lossy().into_owned());
    Some(Worker {
        pid: p.pid,
        cwd,
        started_at: p.started_at,
        rss: p.rss,
        ..codex_options(whole)
    })
}

/// A direct Codex invocation or its launcher script, excluding a shell's `-c` command.
fn codex_args<'a>(name: &str, args: &'a [String]) -> Option<&'a [String]> {
    if args
        .first()
        .is_some_and(|a| a.rsplit('/').next() == Some("codex"))
    {
        return Some(&args[1..]);
    }
    (name.rsplit('/').next() == Some("codex")).then_some(args)
}

fn exec_args<'a>(name: &str, args: &'a [String]) -> Option<&'a [String]> {
    let rest = codex_args(name, args)?;
    rest.first().filter(|a| *a == "exec")?;
    Some(&rest[1..])
}

/// A worker's model, effort, sandbox and prompt from its `codex exec` arguments.
fn codex_options(args: &[String]) -> Worker {
    // the options taking a value; the first other non-option argument is the prompt
    const VALUED: &[&str] = &[
        "-m",
        "--model",
        "-c",
        "--config",
        "-s",
        "--sandbox",
        "-C",
        "--cd",
        "-p",
        "--profile",
        "-i",
        "--image",
        "--color",
        "-o",
        "--output-last-message",
        "--output-schema",
        "--add-dir",
        "--local-provider",
    ];
    let unquote = |v: &str| v.trim_matches(|c| c == '"' || c == '\'').to_owned();
    let mut w = Worker {
        pid: 0,
        agent: "codex",
        model: None,
        cwd: None,
        effort: None,
        sandbox: None,
        flags: Vec::new(),
        prompt: None,
        started_at: None,
        rss: 0,
    };
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        let value = args.get(i + 1).filter(|_| VALUED.contains(&a.as_str()));
        match (a.as_str(), value) {
            ("-m" | "--model", Some(v)) => w.model = Some(v.clone()),
            ("-s" | "--sandbox", Some(v)) => w.sandbox = Some(v.clone()),
            ("-c" | "--config", Some(v)) => {
                if let Some(e) = v.strip_prefix("model_reasoning_effort=") {
                    w.effort = Some(unquote(e));
                }
            }
            ("--full-auto", _) => w.sandbox = w.sandbox.take().or(Some("workspace-write".into())),
            ("--dangerously-bypass-approvals-and-sandbox" | "--yolo", _) => {
                w.sandbox = Some("none".into());
            }
            _ => {}
        }
        if value.is_some() {
            w.flags.push(format!("{a} {}", args[i + 1]));
            i += 2;
            continue;
        }
        if w.prompt.is_none() && !a.starts_with('-') {
            w.prompt = Some(a.chars().take(WORKER_PROMPT_MAX).collect());
        } else {
            w.flags.push(a.clone());
        }
        i += 1;
    }
    w
}

/// Claude sessions alive now anywhere on this machine (a terminal, the background daemon), by transcript id:
/// `{"kind": "bg" | "interactive" | …, "job": <jobId for `claude attach`>}`.
pub(crate) fn live_claude_sessions() -> HashMap<String, Value> {
    claude_session_files()
        .into_iter()
        .filter(claude_runs)
        .filter_map(|f| {
            let id = f["sessionId"].as_str()?.to_owned();
            Some((id, json!({"kind": f["kind"], "job": f["jobId"]})))
        })
        .collect()
}

/// Whether the process of a Claude session file is there; signal 0 only checks that it exists.
fn claude_runs(file: &Value) -> bool {
    let pid = file["pid"].as_i64().and_then(|p| i32::try_from(p).ok());
    pid.is_some_and(|p| p > 0 && unsafe { libc::kill(p, 0) } == 0)
}

fn claude_session_files() -> Vec<Value> {
    crate::claude_accounts::dirs()
        .iter()
        .flat_map(|d| std::fs::read_dir(d.join("sessions")).into_iter().flatten())
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
        .filter_map(|e| serde_json::from_slice::<Value>(&std::fs::read(e.path()).ok()?).ok())
        .collect()
}

/// The process start time in clock ticks, as Claude records it in `procStart` (Linux only).
fn proc_start(pid: u32) -> Option<String> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // the command name can hold spaces: fields count from its closing paren
    let rest = &stat[stat.rfind(')')? + 2..];
    rest.split(' ').nth(19).map(str::to_owned)
}

#[cfg(target_os = "linux")]
fn owner_start(pid: i32) -> Option<String> {
    proc_start(u32::try_from(pid).ok()?)
}

#[cfg(target_os = "macos")]
fn owner_start(pid: i32) -> Option<String> {
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::uninit();
    let size = i32::try_from(std::mem::size_of_val(&info)).ok()?;
    let read = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            size,
        )
    };
    (read == size).then(|| {
        let info = unsafe { info.assume_init() };
        format!("{}:{}", info.pbi_start_tvsec, info.pbi_start_tvusec)
    })
}

#[derive(Debug, PartialEq)]
struct Outside {
    pid: u32,
    cwd: Option<String>,
    busy: bool,
}

/// The interactive Claude process holding session `id` in a terminal that isn't one of Trame's `shells`.
fn find_outside(
    files: &[Value],
    id: &str,
    all: &[crate::diagnostics::Process],
    shells: &[u32],
    started: impl Fn(u32) -> Option<String>,
) -> Result<Outside, &'static str> {
    let file = files
        .iter()
        .find(|f| f["sessionId"] == id && f["kind"] == "interactive" && f["entrypoint"] == "cli")
        .ok_or("not_running")?;
    let pid = file["pid"]
        .as_u64()
        .and_then(|p| u32::try_from(p).ok())
        .ok_or("not_running")?;
    let process = all.iter().find(|p| p.pid == pid).ok_or("not_running")?;
    // the pid is still that Claude, not a later process that reused it
    let same = match (file["procStart"].as_str(), started(pid)) {
        (Some(recorded), Some(now)) => recorded == now,
        _ => process.args.iter().any(|a| a.contains("claude")),
    };
    if !same {
        return Err("not_running");
    }
    let mut up = process.ppid;
    for _ in 0..64 {
        if shells.contains(&up) {
            return Err("in_trame");
        }
        match all.iter().find(|p| p.pid == up) {
            Some(p) if p.ppid != up => up = p.ppid,
            _ => break,
        }
    }
    Ok(Outside {
        pid,
        cwd: file["cwd"].as_str().map(str::to_owned),
        busy: file["status"] == "busy",
    })
}

/// Turns off mouse reporting, focus events and kitty key flags, and shows the cursor.
const PROGRAM_MODES_OFF: &[u8] =
    b"\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l\x1b[?1015l\x1b[?1004l\x1b[<99u\x1b[?25h";

/// SIGTERM, then wait up to 5 s for the process to go.
fn stop_process(pid: u32) -> bool {
    let Ok(pid) = i32::try_from(pid) else {
        return false;
    };
    if pid <= 1 || unsafe { libc::kill(pid, libc::SIGTERM) } != 0 {
        return false;
    }
    for _ in 0..50 {
        std::thread::sleep(Duration::from_millis(100));
        if unsafe { libc::kill(pid, 0) } != 0 {
            return true;
        }
    }
    false
}

/// The session of Claude process `pid`, from whichever account's `sessions/<pid>.json` names it.
fn claude_session(dirs: &[PathBuf], pid: u32) -> Option<AgentSession> {
    let (at, raw) = dirs.iter().enumerate().find_map(|(at, d)| {
        let raw = std::fs::read(d.join("sessions").join(format!("{pid}.json"))).ok()?;
        Some((at, raw))
    })?;
    let file: Value = serde_json::from_slice(&raw).ok()?;
    if file["pid"].as_u64() != Some(u64::from(pid)) {
        return None;
    }
    claude_session_at(dirs, at, &file)
}

/// The background session a `claude attach <job>` process shows, from the daemon's session file for that job.
fn claude_attached(dirs: &[PathBuf], p: &crate::diagnostics::Process) -> Option<AgentSession> {
    let job = claude_attach_job(p)?;
    let (at, file) = dirs.iter().enumerate().find_map(|(at, d)| {
        std::fs::read_dir(d.join("sessions"))
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
            .filter_map(|e| serde_json::from_slice::<Value>(&std::fs::read(e.path()).ok()?).ok())
            .find(|f| f["kind"] == "bg" && f["jobId"] == job)
            .map(|f| (at, f))
    })?;
    let mut session = claude_session_at(dirs, at, &file)?;
    session.job = Some(job.to_owned());
    Some(session)
}

/// The job id of a `claude [flags] attach <job>` process.
fn claude_attach_job(p: &crate::diagnostics::Process) -> Option<&str> {
    if p.name != "claude" {
        return None;
    }
    let at = p.args.iter().position(|a| a == "attach")?;
    let job = p.args.get(at + 1)?;
    valid_job(job).then_some(job.as_str())
}

fn valid_job(job: &str) -> bool {
    job.starts_with(|c: char| c.is_ascii_alphanumeric())
        && job.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// The session `file` of account `dirs[at]` names, with its model, context and follow-ups from the transcript.
fn claude_session_at(dirs: &[PathBuf], at: usize, file: &Value) -> Option<AgentSession> {
    let dir = dirs[at].as_path();
    let mut session = parse_claude_session(file)?;
    session.account = account_at(dirs, at);
    let tail = transcript_tail(dir, &session.id, 64 * 1024);
    session.model = tail.as_deref().and_then(last_model);
    session.context = tail.as_deref().and_then(last_context);
    // mid-turn, the follow-ups the turn works on stay listed
    let idle = !session.busy && session.waiting.is_none();
    (session.follow_ups, session.follow_ups_done) = reply_follow_ups(dir, &session.id, !idle);
    session.done = idle && session.follow_ups.as_ref().is_some_and(Vec::is_empty);
    Some(session)
}

/// The config dir `dirs[at]`, unless it is the default account's (listed first).
fn account_at(dirs: &[PathBuf], at: usize) -> Option<String> {
    (at > 0).then(|| dirs[at].to_string_lossy().into_owned())
}

/// The GitHub PRs Claude session `id` opened or linked, newest first, scanned incrementally from its transcript.
pub(crate) fn claude_pr_links(id: &str, max: usize) -> Vec<String> {
    use std::io::{BufRead, Seek, SeekFrom};
    static SEEN: std::sync::LazyLock<Mutex<HashMap<PathBuf, (u64, crate::forge::SessionPrScan)>>> =
        std::sync::LazyLock::new(Default::default);
    let Some(path) = crate::claude_accounts::dirs()
        .iter()
        .find_map(|dir| transcript_path(dir, id))
    else {
        return Vec::new();
    };
    let Ok(mut file) = std::fs::File::open(&path) else {
        return Vec::new();
    };
    let Ok(len) = file.metadata().map(|m| m.len()) else {
        return Vec::new();
    };
    let mut seen = SEEN.lock().unwrap();
    let (read, scan) = seen.entry(path).or_default();
    if len < *read {
        (*read, *scan) = Default::default();
    }
    if *read < len && file.seek(SeekFrom::Start(*read)).is_ok() {
        let mut reader = std::io::BufReader::new(file);
        let mut line = Vec::new();
        loop {
            line.clear();
            let Ok(n) = reader.read_until(b'\n', &mut line) else {
                break;
            };
            // a line still being written is read again whole next time
            if n == 0 || line.last() != Some(&b'\n') {
                break;
            }
            *read += n as u64;
            scan.line(&line);
        }
    }
    scan.urls(max)
}

fn transcript_tail(dir: &Path, id: &str, bytes: u64) -> Option<String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = std::fs::File::open(transcript_path(dir, id)?).ok()?;
    let len = file.metadata().ok()?.len();
    file.seek(SeekFrom::Start(len.saturating_sub(bytes))).ok()?;
    let mut tail = Vec::new();
    file.read_to_end(&mut tail).ok()?;
    Some(String::from_utf8_lossy(&tail).into_owned())
}

/// Session `id`'s transcript, in whichever project folder holds it.
fn transcript_path(dir: &Path, id: &str) -> Option<PathBuf> {
    let name = format!("{id}.jsonl");
    std::fs::read_dir(dir.join("projects"))
        .ok()?
        .flatten()
        .map(|p| p.path().join(&name))
        .find(|p| p.is_file())
}

/// The model of the session's latest reply (`claude-opus-5-5`, …).
/// The tokens a request sent (its prompt, cached or not): how full the context window was.
fn usage_context(usage: &Value) -> Option<u64> {
    let tokens = [
        "input_tokens",
        "cache_read_input_tokens",
        "cache_creation_input_tokens",
    ]
    .iter()
    .filter_map(|k| usage[*k].as_u64())
    .sum::<u64>();
    (tokens > 0).then_some(tokens)
}

/// The context its latest reply was written with, from a transcript's tail.
fn last_context(tail: &str) -> Option<u64> {
    tail.lines().rev().find_map(|line| {
        let entry: Value = serde_json::from_str(line).ok()?;
        (entry["type"] == "assistant").then(|| usage_context(&entry["message"]["usage"]))?
    })
}

fn last_model(tail: &str) -> Option<String> {
    tail.lines().rev().find_map(|line| {
        let entry: Value = serde_json::from_str(line).ok()?;
        let model = entry["message"]["model"].as_str()?;
        // Claude Code's own notices carry `<synthetic>`
        (entry["type"] == "assistant" && !model.starts_with('<')).then(|| model.to_owned())
    })
}

/// The follow-ups of the latest reply (see `reply_text`), and those the reply before it listed that it no longer does.
fn reply_follow_ups(dir: &Path, id: &str, mid_turn: bool) -> (Option<Vec<String>>, Vec<String>) {
    // a long turn's tool output can push its prompt, and the reply before it, far back
    let Some(tail) = transcript_tail(dir, id, 2 << 20) else {
        return (None, Vec::new());
    };
    follow_up_changes(
        (0..2).map(|back| reply_text(&tail, mid_turn, back).and_then(|text| follow_ups(&text))),
    )
}

fn follow_up_changes(
    mut lists: impl Iterator<Item = Option<Vec<String>>>,
) -> (Option<Vec<String>>, Vec<String>) {
    let Some(Some(now)) = lists.next() else {
        return (None, Vec::new());
    };
    let done = lists
        .next()
        .flatten()
        .unwrap_or_default()
        .into_iter()
        .filter(|item| !now.iter().any(|n| same_item(n, item)))
        .collect();
    (Some(now), done)
}

/// The same follow-up in two replies: case, backticks, spacing and a closing period aside.
fn same_item(a: &str, b: &str) -> bool {
    let norm = |s: &str| {
        s.replace('`', "")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .trim_end_matches('.')
            .to_lowercase()
    };
    norm(a) == norm(b)
}

/// The latest reply's text; `mid_turn`, the reply that ended the previous turn, before the prompt being worked on.
/// `back` replies further back: 1 is the reply that ended the turn before.
fn reply_text(tail: &str, mid_turn: bool, back: usize) -> Option<String> {
    let mut prompted = !mid_turn;
    let mut back = back;
    tail.lines().rev().find_map(|line| {
        // a tool's result is neither a prompt nor a reply, and the bulk of a turn: not parsed
        if line.contains(r#""type":"tool_result""#) {
            return None;
        }
        let entry: Value = serde_json::from_str(line).ok()?;
        let content = &entry["message"]["content"];
        if entry["type"] == "user" {
            // a typed prompt, not Claude Code's own note
            prompted |= entry["isMeta"] != true
                && (content.is_string()
                    || content
                        .as_array()
                        .is_some_and(|c| c.iter().any(|c| c["type"] == "text")));
            return None;
        }
        if !prompted || entry["type"] != "assistant" {
            return None;
        }
        let text = content.as_array()?.iter().rev().find_map(|c| {
            (c["type"] == "text").then(|| c["text"].as_str().map(str::to_owned))?
        })?;
        if back == 0 {
            return Some(text);
        }
        // the reply that ended this turn: go on past the prompt that started it
        back -= 1;
        prompted = false;
        None
    })
}

/// The items of the reply's last "Follow-ups…:" list: empty for "none", `None` without such a list.
fn follow_ups(text: &str) -> Option<Vec<String>> {
    static HEADING: OnceLock<regex::Regex> = OnceLock::new();
    let heading =
        HEADING.get_or_init(|| regex::Regex::new(r"(?i)follow[- ]?ups?[^:\n]{0,40}:").unwrap());
    let rest = &text[heading.find_iter(text).last()?.end()..];
    let first =
        rest.trim_start_matches(|c: char| c.is_whitespace() || matches!(c, '-' | '*' | '_'));
    if first.to_lowercase().starts_with("none") {
        return Some(Vec::new());
    }
    let (inline, lines) = rest.split_once('\n').unwrap_or((rest, ""));
    // the top-level items of the list right under the heading, or the one written on the heading's line
    let items: Vec<String> = lines
        .lines()
        .skip_while(|l| l.trim().is_empty())
        .take_while(|l| !l.trim().is_empty())
        .filter_map(|l| {
            let t = l.trim_start();
            if l.len() - t.len() >= 2 {
                return None;
            }
            let item = t
                .strip_prefix("- ")
                .or_else(|| t.strip_prefix("* "))
                .or_else(|| {
                    t.split_once(". ")
                        .filter(|(n, _)| n.parse::<u32>().is_ok())
                        .map(|(_, r)| r)
                })?;
            let item = item.strip_prefix("[ ] ").unwrap_or(item).trim();
            (!item.is_empty()).then(|| item.to_owned())
        })
        .collect();
    if items.is_empty() && !inline.trim().is_empty() {
        return Some(vec![inline.trim().to_owned()]);
    }
    Some(items)
}

fn parse_claude_session(file: &Value) -> Option<AgentSession> {
    let waiting = (file["status"] == "waiting").then(|| {
        file["waitingFor"]
            .as_str()
            .unwrap_or("input needed")
            .to_owned()
    });
    Some(AgentSession {
        id: file["sessionId"].as_str()?.to_owned(),
        name: file["name"].as_str().map(str::to_owned),
        named: matches!(file["nameSource"].as_str(), Some("user" | "auto")),
        busy: file["status"] == "busy",
        waiting,
        started_at: file["startedAt"].as_u64(),
        updated_at: file["updatedAt"].as_u64(),
        done: false,
        follow_ups: None,
        follow_ups_done: Vec::new(),
        model: None,
        account: None,
        context: None,
        job: None,
    })
}

/// An agent conversation running in a Trame shell, as a handoff to the agent view needs it.
pub(crate) struct ShellAgent {
    pub agent: &'static str,
    /// its conversation, when it is known for sure
    pub id: Option<String>,
    pub cwd: Option<String>,
    pub pid: u32,
    /// neither working on a turn nor waiting on the user; None when nothing tells
    pub idle: Option<bool>,
    /// it holds the conversation that was asked for
    pub same: bool,
    /// it has the keyboard, not stopped or behind another program
    pub front: bool,
    /// the shell holds text the user typed and did not send
    pub draft: bool,
    /// another terminal holds the same conversation, even one that isn't Trame's for Claude
    pub twice: bool,
    /// Claude Code's config dir, for an account other than the default
    pub account: Option<PathBuf>,
}

/// The agent of the shell `term`: the one with conversation `session`, else the one with the keyboard.
pub(crate) async fn agent_in_shell(term: &str, session: Option<&str>) -> Option<ShellAgent> {
    let shell = get(term)?;
    let (mut here, others): (Vec<Running>, Vec<Running>) = running_in_shells()
        .await
        .into_iter()
        .filter(|r| !r.asleep)
        .partition(|r| r.term == term);
    here.retain(|r| {
        // a job's daemon would keep writing to the conversation
        matches!(r.agent, "claude" | "codex" | "agy") && r.session.job.is_none()
    });
    let same = |r: &Running| session.is_none_or(|s| r.session.id == s);
    let at = here
        .iter()
        .position(|r| session.is_some() && same(r))
        .or_else(|| here.iter().position(|r| shell.in_front(r.pid)))
        .unwrap_or(0);
    let r = (at < here.len()).then(|| here.swap_remove(at))?;
    let cwd = i32::try_from(r.pid)
        .ok()
        .and_then(process_cwd)
        .or_else(|| shell.signed_cwd())
        .or_else(|| shell.live_cwd());
    let known = !r.guessed && (r.agent == "claude" || crate::routes::valid_uuid(&r.session.id));
    // without its rollout a working Codex looks idle
    let tells = r.agent != "codex"
        || codex_sessions_dir().is_some_and(|d| codex_markers(&d, &r.session.id).is_some());
    let twice = known
        && (here
            .iter()
            .chain(&others)
            .any(|o| !o.guessed && o.session.id == r.session.id)
            || r.agent == "claude"
                && claude_session_files().iter().any(|f| {
                    f["sessionId"] == r.session.id.as_str() && f["pid"] != r.pid && claude_runs(f)
                }));
    Some(ShellAgent {
        agent: r.agent,
        cwd,
        pid: r.pid,
        idle: tells.then_some(!r.session.busy && r.session.waiting.is_none()),
        same: same(&r),
        front: shell.in_front(r.pid),
        draft: shell.typed.lock().unwrap().draft(),
        twice,
        account: r.session.account.map(PathBuf::from),
        id: known.then_some(r.session.id),
    })
}

/// The agent kind of a live or asleep Trame shell running session `id`, when archiveable.
pub(crate) async fn session_agent_kind(id: &str) -> Option<&'static str> {
    running_in_shells()
        .await
        .into_iter()
        .find(|r| r.session.id == id && matches!(r.agent, "claude" | "codex" | "agy" | "vibe"))
        .map(|r| r.agent)
}

/// Closes Trame shells for session `id`: asleep or another session immediately, the caller's own once idle.
pub(crate) async fn close_session(root: &Path, id: &str, is_self: bool) -> (usize, usize) {
    let matches: Vec<(String, bool)> = running_in_shells()
        .await
        .into_iter()
        .filter(|r| r.session.id == id)
        .map(|r| (r.term, r.asleep))
        .collect();
    let (mut closed, mut deferred) = (0, 0);
    for (term, asleep) in matches {
        if asleep || !is_self {
            // a fork that did not stop has still lost its shell
            if close_shell(root, &term).await.unwrap_or(true) {
                closed += 1;
            }
        } else {
            deferred += 1;
            let root = root.to_owned();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_secs(1)).await;
                let mut idle_ticks = 0u8;
                for _ in 0..300 {
                    let Some(r) = running_in_shells()
                        .await
                        .into_iter()
                        .find(|r| r.term == term)
                    else {
                        return;
                    };
                    if r.asleep {
                        let _ = close_shell(&root, &term).await;
                        return;
                    }
                    if !r.session.busy && r.session.waiting.is_none() {
                        idle_ticks += 1;
                        if idle_ticks >= 2 {
                            let _ = close_shell(&root, &term).await;
                            return;
                        }
                    } else {
                        idle_ticks = 0;
                    }
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }
            });
        }
    }
    (closed, deferred)
}

/// A shell's `-c` script for `command`, then an interactive shell; an agent's clean exit (`/exit`) ends the
/// shell and so its tab instead, while its crash or Trame stopping it (suspend, restart) keeps the shell.
fn shell_script(command: &str, shell: &str, keep: &str) -> (String, Option<resume::CodexStartup>) {
    if runs_agent(command) {
        let mut command = command.to_owned();
        let startup = resume::CodexStartup::guard(&mut command, None, keep);
        (
            format!("{command} && test ! -e {keep} || exec {shell} -l -i"),
            startup,
        )
    } else {
        (format!("{command} ; exec {shell} -l -i"), None)
    }
}

/// Whether `command`'s last step starts an agent CLI, after any `VAR=value` prefixes.
fn runs_agent(command: &str) -> bool {
    let last = command.rsplit("&&").next().unwrap_or(command);
    let program = last.split_whitespace().find(|w| !w.contains('='));
    matches!(
        program.map(|p| p.rsplit('/').next().unwrap_or(p)),
        Some("claude" | "codex" | "agy" | "vibe")
    )
}

impl Term {
    /// Types `command` at this shell's prompt in `cwd`, or runs it in a new shell there when this one has closed,
    /// runs something else or is in another folder.
    pub(crate) fn type_or_reopen(&self, cwd: &str, command: &str) -> anyhow::Result<()> {
        if !self.exited() && self.shell_in_foreground() && self.live_cwd().as_deref() == Some(cwd) {
            self.write(format!("{command}\r").as_bytes());
            return Ok(());
        }
        let card = self.card.lock().unwrap().clone();
        spawn(
            None,
            cwd,
            Some(command),
            &self.title,
            card,
            self.project.lock().unwrap().clone(),
        )
        .map(|_| ())
    }
}

/// The agent relay's graph, matched to the agents in these shells.
async fn relay_graph(root: &Path) -> Value {
    relay_graph_of(root, &running_in_shells().await).await
}

async fn relay_graph_of(root: &Path, running: &[Running]) -> Value {
    let shells: Vec<_> = running
        .iter()
        .map(|r| crate::relay_graph::Shell {
            term: &r.term,
            pid: r.pid,
            agent: r.agent,
            session: &r.session.id,
        })
        .collect();
    crate::relay_graph::graph(root, &shells).await
}

/// Type `data` into shell `term`, as its keyboard would.
pub(crate) fn type_into(term: &str, data: &[u8]) -> bool {
    get(term)
        .map(|t| {
            t.typed.lock().unwrap().feed(data);
            t.write(data);
        })
        .is_some()
}

/// This device's running agents with their shell's title, card and project, for the other devices.
pub(crate) async fn fleet_snapshot() -> Vec<Value> {
    running_in_shells()
        .await
        .into_iter()
        .filter_map(|r| {
            let t = get(&r.term)?;
            let mut v = serde_json::to_value(&r).ok()?;
            // what was typed stays on this device
            v.as_object_mut()?.remove("topic");
            v["title"] = json!(t.title);
            v["card"] = json!(*t.card.lock().unwrap());
            v["project"] = json!(*t.project.lock().unwrap());
            Some(v)
        })
        .collect()
}

async fn running_in_shells() -> Vec<Running> {
    let terms: Vec<_> = registry()
        .terms
        .lock()
        .unwrap()
        .values()
        .filter(|t| !t.exited())
        .cloned()
        .collect();
    crate::blocking::spawn(move || {
        let shells: Vec<_> = terms
            .iter()
            .filter_map(|t| Some((t.id.clone(), u32::try_from(t.pid?).ok()?)))
            .collect();
        let dirs = crate::claude_accounts::dirs();
        let agy = agy_dir();
        let codex = codex_sessions_dir();
        let codex_names = codex_thread_names(codex.as_deref());
        let vibe = vibe_sessions_dir();
        let pi = pi_agent_dir();
        let mut running = running_agents(
            &crate::diagnostics::processes(),
            &shells,
            |p| claude_session(&dirs, p.pid).or_else(|| claude_attached(&dirs, p)),
            |pid, arg_id| agy_live_session(agy.as_deref(), pid, arg_id),
            |p, parent| codex_live_session(codex.as_deref(), p, parent),
            |id| codex_names.get(id).cloned(),
            |p, run, children| vibe_live_session(vibe.as_deref(), p, run, children),
            |p, all| pi_live_session(pi.as_deref(), p, all),
        );
        keep_activity(&mut running, &terms);
        for term in &terms {
            let state = term.resume.lock().unwrap();
            let item = if let Some(agent) = &state.asleep {
                let Some(mut item) = asleep_agent(&term.id, agent) else {
                    continue;
                };
                if item.agent == "claude" {
                    asleep_details(&dirs, &mut item.session);
                }
                item
            } else if let Some(osc) = term.foreground_record(&state) {
                let Some((pid, agent, known)) = active_agent(term, Some(osc), state.agy, &running)
                else {
                    continue;
                };
                if let Some(known) = known {
                    let owner = known.pid;
                    if known.agent == "codex"
                        && let Some(id) = codex_resume_id(osc)
                        && let Some(item) = running.iter_mut().find(|r| r.pid == owner)
                    {
                        item.guessed = false;
                        if item.session.id != id {
                            item.session.name = codex_names.get(id).cloned();
                            item.session.named = item.session.name.is_some();
                            id.clone_into(&mut item.session.id);
                        }
                    }
                    continue;
                }
                let Some(mut item) = asleep_agent(&term.id, &agent) else {
                    continue;
                };
                item.asleep = false;
                item.pid = pid;
                item
            } else {
                continue;
            };
            running.push(item);
        }
        codex_turns(&mut running, codex.as_deref());
        topic::name_untitled(&mut running);
        for term in terms {
            if running.iter().any(|r| r.term == term.id && r.session.busy) {
                term.typed.lock().unwrap().turn();
            }
        }
        // the shells come from a hash map: agents with no activity time would change places at each launch
        running.sort_by(|a, b| a.term.cmp(&b.term));
        running
    })
    .await
    .unwrap_or_default()
}

/// Claude reports a status change this soon after it starts, before any turn.
const LAUNCH_MS: u64 = 10_000;

/// Resuming a restored agent isn't activity: until its first turn it keeps the time it had before the relaunch.
fn keep_activity(running: &mut [Running], terms: &[Arc<Term>]) {
    for r in running.iter_mut().filter(|r| r.agent == "claude") {
        if let Some(term) = terms.iter().find(|t| t.id == r.term)
            && let Some((session, at)) = &term.resume.lock().unwrap().activity
            && *session == r.session.id
            && untouched(&r.session)
        {
            r.session.updated_at = Some(*at);
        }
    }
}

fn untouched(session: &AgentSession) -> bool {
    !session.busy
        && session.waiting.is_none()
        && session
            .updated_at
            .zip(session.started_at)
            .is_some_and(|(at, started)| at.saturating_sub(started) < LAUNCH_MS)
}

/// When a saved agent last did something, for one saved without it (epoch ms). Claude touches its transcript as it
/// quits, so its last message tells.
fn last_activity(agent: &SavedAgent) -> Option<u64> {
    match agent.kind.as_str() {
        "claude" => crate::claude_accounts::dirs()
            .iter()
            .find_map(|d| last_message_at(&transcript_tail(d, &agent.session, 256 * 1024)?)),
        "agy" => agy_live_session(agy_dir().as_deref(), 0, Some(&agent.session)).updated_at,
        _ => None,
    }
}

fn last_message_at(tail: &str) -> Option<u64> {
    tail.lines().rev().find_map(|line| {
        let entry: Value = serde_json::from_str(line).ok()?;
        if entry["type"] != "user" && entry["type"] != "assistant" {
            return None;
        }
        let at = chrono::DateTime::parse_from_rfc3339(entry["timestamp"].as_str()?).ok()?;
        u64::try_from(at.timestamp_millis()).ok()
    })
}

/// What an asleep Claude agent's transcript still tells: its model, follow-ups and last activity.
fn asleep_details(dirs: &[PathBuf], session: &mut AgentSession) {
    let Some(at) = dirs
        .iter()
        .position(|d| transcript_path(d, &session.id).is_some())
    else {
        return;
    };
    let dir = &dirs[at];
    session.account = account_at(dirs, at);
    let tail = transcript_tail(dir, &session.id, 64 * 1024);
    session.model = tail.as_deref().and_then(last_model);
    session.context = tail.as_deref().and_then(last_context);
    (session.follow_ups, session.follow_ups_done) = reply_follow_ups(dir, &session.id, false);
    session.done = session.follow_ups.as_ref().is_some_and(Vec::is_empty);
    session.updated_at = session.updated_at.or_else(|| {
        let written = transcript_path(dir, &session.id)?
            .metadata()
            .ok()?
            .modified()
            .ok()?;
        let since = written.duration_since(std::time::UNIX_EPOCH).ok()?;
        u64::try_from(since.as_millis()).ok()
    });
}

/// A restored agent waiting for its shell to be shown, listed like a running one.
fn asleep_agent(term: &str, agent: &SavedAgent) -> Option<Running> {
    let kind = if let Some(osc) = &agent.osc {
        osc.record.program()?
    } else {
        match agent.kind.as_str() {
            "claude" => "claude",
            "codex" => "codex",
            "agy" => "agy",
            "vibe" => "vibe",
            _ => return None,
        }
    };
    Some(Running {
        term: term.to_owned(),
        pid: 0,
        agent: kind,
        session: AgentSession {
            id: agent
                .osc
                .as_ref()
                .and_then(|osc| codex_resume_id(&osc.record))
                .unwrap_or(&agent.session)
                .to_owned(),
            name: agent.name.clone(),
            named: agent.named,
            busy: false,
            waiting: None,
            started_at: None,
            // a suspended agent counts from its suspension
            updated_at: agent.updated_at.filter(|_| !agent.suspended),
            done: false,
            follow_ups: None,
            follow_ups_done: Vec::new(),
            model: None,
            account: None,
            context: None,
            job: agent.job.clone(),
        },
        guessed: false,
        topic: None,
        asleep: true,
        suspended: agent.suspended,
        rss: None,
        workers: Vec::new(),
    })
}

/// Antigravity CLI's data dir (`~/.gemini/antigravity-cli`), where `brain/` and `annotations/` live.
fn agy_dir() -> Option<PathBuf> {
    std::env::var_os("TRACKER_AGY_DIR")
        .map(PathBuf::from)
        .or_else(|| Some(PathBuf::from(std::env::var_os("HOME")?).join(".gemini/antigravity-cli")))
}

fn agy_transcript(dir: &Path, id: &str) -> PathBuf {
    dir.join("brain")
        .join(id)
        .join(".system_generated/logs/transcript.jsonl")
}

fn is_agy_process(p: &crate::diagnostics::Process) -> bool {
    let exe = p.name.rsplit('/').next().unwrap_or(&p.name);
    let argv0 = p.args.first().and_then(|a| a.rsplit('/').next());
    (exe == "agy" || argv0 == Some("agy")) && !p.args.iter().any(|a| a == "--hub")
}

/// Conversation UUID passed on an `agy` command line (`--conversation`, `--resume`, `-r`).
fn agy_arg_id(p: &crate::diagnostics::Process) -> Option<&str> {
    let mut iter = p.args.iter();
    while let Some(arg) = iter.next() {
        for flag in ["--conversation=", "--resume=", "-r="] {
            if let Some(id) = arg
                .strip_prefix(flag)
                .filter(|s| crate::routes::valid_uuid(s))
            {
                return Some(id);
            }
        }
        if matches!(arg.as_str(), "--conversation" | "--resume" | "-r") {
            if let Some(id) = iter.next().filter(|s| crate::routes::valid_uuid(s)) {
                return Some(id.as_str());
            }
        }
    }
    None
}

/// Conversation UUID from an open Antigravity lock/db path (`presence/<uuid>.lock`, `conversations/<uuid>.db`).
fn agy_id_from_path(path: &str) -> Option<&str> {
    for (dir, suffix) in [("/presence/", ".lock"), ("/conversations/", ".db")] {
        if let Some((_, rest)) = path.rsplit_once(dir) {
            if let Some(id) = rest.strip_suffix(suffix) {
                if crate::routes::valid_uuid(id) {
                    return Some(id);
                }
            }
        }
    }
    None
}

/// Conversation UUID held open by a running `agy` process (for fresh sessions started without `--resume`).
fn agy_open_id(pid: u32) -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        for entry in std::fs::read_dir(format!("/proc/{pid}/fd")).ok()?.flatten() {
            if let Ok(target) = std::fs::read_link(entry.path()) {
                if let Some(id) = target.to_str().and_then(agy_id_from_path) {
                    return Some(id.to_owned());
                }
            }
        }
        None
    }
    #[cfg(not(target_os = "linux"))]
    {
        let out = std::process::Command::new("/usr/sbin/lsof")
            .args(["-Fn", "-p", &pid.to_string()])
            .stderr(std::process::Stdio::null())
            .output()
            .ok()?;
        let text = String::from_utf8(out.stdout).ok()?;
        text.lines()
            .filter_map(|l| l.strip_prefix('n'))
            .find_map(agy_id_from_path)
            .map(str::to_owned)
    }
}

fn agy_live_session(dir: Option<&Path>, pid: u32, arg_id: Option<&str>) -> AgentSession {
    let Some(id) = arg_id.map(str::to_owned).or_else(|| agy_open_id(pid)) else {
        // agy opens its conversation db/lock only after the first prompt
        return AgentSession {
            id: format!("agy-{pid}"),
            name: None,
            named: false,
            busy: false,
            waiting: None,
            started_at: None,
            updated_at: None,
            done: false,
            follow_ups: None,
            follow_ups_done: Vec::new(),
            model: None,
            account: None,
            context: None,
            job: None,
        };
    };
    let name = dir.and_then(|d| crate::imports::agy_annotation_title(d, &id));
    let named = name.is_some();
    let tr_path = dir.map(|d| agy_transcript(d, &id));
    let updated_at = tr_path
        .as_deref()
        .and_then(|p| p.metadata().ok()?.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .and_then(|d| u64::try_from(d.as_millis()).ok());
    let tail = tr_path
        .as_deref()
        .and_then(|p| crate::imports::transcript::read_tail(p, 65_536).ok());
    let (busy, waiting) = tail
        .as_deref()
        .map(crate::imports::transcript::agy_live_state)
        .unwrap_or((false, None));
    let model = tail.as_deref().and_then(|t| {
        t.lines()
            .rev()
            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
            .find_map(|e| {
                (e["type"] == "PLANNER_RESPONSE")
                    .then(|| e["model"].as_str().map(str::to_owned))
                    .flatten()
            })
    });
    AgentSession {
        id,
        name,
        named,
        busy,
        waiting,
        started_at: None,
        updated_at,
        done: false,
        follow_ups: None,
        follow_ups_done: Vec::new(),
        model,
        account: None,
        context: None,
        job: None,
    }
}

/// A signed resume record names the current conversation, even after an in-place `/fork`.
fn codex_resume_id(record: &Record) -> Option<&str> {
    let [_, action, id, ..] = record.argv.as_slice() else {
        return None;
    };
    (record.program()? == "codex" && action == "resume" && crate::routes::valid_uuid(id))
        .then_some(id)
}

/// The folder of Codex conversation `id`'s rollout: the day its `UUIDv7` was made, however late it goes on.
pub(crate) fn codex_day(id: &str) -> Option<String> {
    let (seconds, _) = uuid::Uuid::parse_str(id).ok()?.get_timestamp()?.to_unix();
    let at = chrono::DateTime::from_timestamp(i64::try_from(seconds).ok()?, 0)?;
    let day = at.with_timezone(&chrono::Local).format("%Y/%m/%d");
    Some(day.to_string())
}

/// The day's folder narrows the lookup, including for resumed sessions.
fn codex_rollout(sessions: &Path, id: &str) -> Option<PathBuf> {
    let day = codex_day(id)?;
    let suffix = format!("-{id}.jsonl");
    let entry = std::fs::read_dir(sessions.join(day))
        .ok()?
        .flatten()
        .find(|e| e.file_name().to_string_lossy().ends_with(&suffix))?;
    Some(entry.path())
}

/// A rollout's turn markers, kept per file and read on from where the last poll stopped.
#[derive(Default)]
struct CodexMarkers {
    read: u64,
    completed: std::collections::VecDeque<String>, // the last two `task_complete` lines
    latest: Option<String>,                        // the last turn marker of any kind
    asked: Vec<CodexQuestion>,                     // questions not answered yet
}

/// A question Codex asked you; a sync one is answered by its call's output, an async one by a reply naming it.
struct CodexQuestion {
    call: String,
    text: String,
    sync: bool,
}

impl CodexMarkers {
    /// Takes in one whole rollout line.
    fn line(&mut self, line: &[u8]) {
        self.questions(line);
        let started = has_bytes(line, b"\"task_started\"");
        let complete = has_bytes(line, b"\"task_complete\"");
        if !started && !complete && !has_bytes(line, b"\"turn_aborted\"") {
            return;
        }
        let text = String::from_utf8_lossy(line).trim_end().to_owned();
        if !started {
            // a question left unanswered ends with its turn
            self.asked.clear();
        }
        if complete {
            if self.completed.len() == 2 {
                self.completed.pop_front();
            }
            self.completed.push_back(text.clone());
        }
        self.latest = Some(text);
    }

    /// Tracks the questions a rollout line asks or answers.
    fn questions(&mut self, line: &[u8]) {
        let asks = has_bytes(line, b"request_user_input");
        let answers = !self.asked.is_empty()
            && (has_bytes(line, b"\"function_call_output\"")
                || has_bytes(line, b"send_user_message_question_reply"));
        if !asks && !answers {
            return;
        }
        let Ok(event) = serde_json::from_slice::<Value>(line) else {
            return;
        };
        let p = &event["payload"];
        match p["type"].as_str() {
            Some("function_call") => {
                let sync = p["name"] == "request_user_input";
                let Some(call) = p["call_id"].as_str() else {
                    return;
                };
                if !sync && p["name"] != "request_user_input_async" {
                    return;
                }
                let args: Value = p["arguments"]
                    .as_str()
                    .and_then(|a| serde_json::from_str(a).ok())
                    .unwrap_or_default();
                let q = &args["questions"][0];
                let text = q["title"]
                    .as_str()
                    .or_else(|| q["question"].as_str())
                    .map_or_else(
                        || "input needed".to_owned(),
                        |t| t.chars().take(120).collect(),
                    );
                self.asked.push(CodexQuestion {
                    call: call.to_owned(),
                    text,
                    sync,
                });
            }
            Some("function_call_output") => {
                self.asked
                    .retain(|q| !(q.sync && p["call_id"] == q.call.as_str()));
            }
            Some("message") if p["role"] == "user" => {
                let text = p["content"].to_string();
                if text.contains("send_user_message_question_reply") {
                    self.asked.retain(|q| !text.contains(q.call.as_str()));
                }
            }
            _ => {}
        }
    }
}

/// Session `id`'s last turn marker after its last two completed turns, one JSON line each (a turn can write
/// megabytes, so a fixed-size tail would lose them mid-turn), and the question it waits on you for.
fn codex_markers(sessions: &Path, id: &str) -> Option<(String, Option<String>)> {
    use std::io::{BufRead, Seek, SeekFrom};
    static SEEN: std::sync::LazyLock<Mutex<HashMap<PathBuf, CodexMarkers>>> =
        std::sync::LazyLock::new(Default::default);
    let path = codex_rollout(sessions, id)?;
    let mut file = std::fs::File::open(&path).ok()?;
    let len = file.metadata().ok()?.len();
    let mut seen = SEEN.lock().unwrap();
    let markers = seen.entry(path).or_default();
    if len < markers.read {
        *markers = CodexMarkers::default();
    }
    file.seek(SeekFrom::Start(markers.read)).ok()?;
    let mut reader = std::io::BufReader::new(file);
    let mut line = Vec::new();
    loop {
        line.clear();
        let n = reader.read_until(b'\n', &mut line).ok()?;
        // a line still being written is read again whole next time
        if n == 0 || line.last() != Some(&b'\n') {
            break;
        }
        markers.read += n as u64;
        markers.line(&line);
    }
    let mut lines: Vec<&str> = markers.completed.iter().map(String::as_str).collect();
    if let Some(latest) = markers.latest.as_deref().filter(|l| !lines.contains(l)) {
        lines.push(latest);
    }
    let waiting = markers.asked.last().map(|q| q.text.clone());
    Some((lines.join("\n"), waiting))
}

fn has_bytes(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

/// Each Codex run's busy state and follow-ups, from its rollout.
fn codex_turns(running: &mut [Running], sessions: Option<&Path>) {
    let Some(sessions) = sessions else { return };
    for item in running.iter_mut().filter(|r| r.agent == "codex") {
        if let Some((tail, waiting)) = codex_markers(sessions, &item.session.id) {
            codex_follow_ups(&tail, &mut item.session, item.asleep);
            if !item.asleep && waiting.is_some() {
                (item.session.busy, item.session.done) = (false, false);
                item.session.waiting = waiting;
            }
        }
    }
}

/// Only finished turns contribute follow-ups, even while the next turn is running.
fn codex_follow_ups(tail: &str, session: &mut AgentSession, asleep: bool) {
    let mut replies = tail
        .lines()
        .rev()
        .filter_map(|line| {
            if !line.contains("\"task_complete\"")
                && !line.contains("\"task_started\"")
                && !line.contains("\"turn_aborted\"")
            {
                return None;
            }
            let mut event: Value = serde_json::from_str(line).ok()?;
            (event["type"] == "event_msg").then(|| event["payload"].take())
        })
        .peekable();
    session.busy = !asleep && replies.peek().is_some_and(|p| p["type"] == "task_started");
    let completed = replies.filter(|p| p["type"] == "task_complete");
    (session.follow_ups, session.follow_ups_done) =
        follow_up_changes(completed.map(|p| follow_ups(p["last_agent_message"].as_str()?)));
    session.done = !session.busy && session.follow_ups.as_ref().is_some_and(Vec::is_empty);
}

/// A fork starts a new session whose metadata names the original.
enum CodexRun<'a> {
    Resume(&'a str),
    New { forked_from: Option<&'a str> },
}

/// The interactive Codex run `p` is, if any; not Codex's other commands.
fn codex_command(p: &crate::diagnostics::Process) -> Option<CodexRun<'_>> {
    const OTHERS: [&str; 16] = [
        "exec",
        "e",
        "review",
        "login",
        "logout",
        "mcp",
        "mcp-server",
        "app-server",
        "completion",
        "sandbox",
        "debug",
        "apply",
        "a",
        "cloud",
        "features",
        "help",
    ];
    let args = codex_args(&p.name, &p.args)?;
    match args.first().map(String::as_str) {
        Some("resume") => args.get(1).map(|id| CodexRun::Resume(id)),
        Some(sub) if OTHERS.contains(&sub) => None,
        sub => Some(CodexRun::New {
            forked_from: args
                .get(1)
                .filter(|id| sub == Some("fork") && crate::routes::valid_uuid(id))
                .map(String::as_str),
        }),
    }
}

/// The top-level Codex session a `codex` started in `cwd` within a minute after `started_at` (epoch ms), from
/// the `rollout-<local time>-<id>.jsonl` files under `sessions`; the earliest, as a later one is another run's.
fn codex_started_session(
    sessions: &Path,
    started_at: u64,
    cwd: &Path,
    forked_from: Option<&str>,
) -> Option<String> {
    use chrono::{Local, NaiveDateTime, TimeZone};
    let start = i64::try_from(started_at).ok()?;
    let at = |ms: i64| Local.timestamp_millis_opt(ms).single();
    let days: std::collections::BTreeSet<String> = [start - 5_000, start + 60_000]
        .into_iter()
        .filter_map(at)
        .map(|t| t.format("%Y/%m/%d").to_string())
        .collect();
    let mut found: Vec<(i64, PathBuf)> = days
        .iter()
        .filter_map(|day| std::fs::read_dir(sessions.join(day)).ok())
        .flatten()
        .filter_map(|entry| {
            let path = entry.ok()?.path();
            let name = path.file_name()?.to_str()?;
            let stamp = name.strip_prefix("rollout-")?.get(..19)?;
            let local = NaiveDateTime::parse_from_str(stamp, "%Y-%m-%dT%H-%M-%S").ok()?;
            let ms = Local
                .from_local_datetime(&local)
                .single()?
                .timestamp_millis();
            // file names keep whole seconds
            (start - 1_000..=start + 60_000)
                .contains(&ms)
                .then_some((ms, path))
        })
        .collect();
    found.sort();
    found.into_iter().find_map(|(_, path)| {
        let mut first = String::new();
        std::io::BufRead::read_line(
            &mut std::io::BufReader::new(std::fs::File::open(&path).ok()?),
            &mut first,
        )
        .ok()?;
        let meta: Value = serde_json::from_str(&first).ok()?;
        let payload = &meta["payload"];
        // a sub-agent's or reviewer's session names its source as an object
        // a fork is pinned by its parent and start; it may keep the parent's folder
        (payload["source"].is_string()
            && forked_from.map_or_else(
                || payload["cwd"].as_str().map(Path::new) == Some(cwd),
                |parent| payload["forked_from_id"] == parent,
            ))
        .then(|| payload["id"].as_str().map(str::to_owned))
        .flatten()
    })
}

/// [`codex_started_session`] for a running `codex`, in the folder of the shell that started it; found ids are kept.
fn codex_live_session(
    sessions: Option<&Path>,
    p: &crate::diagnostics::Process,
    forked_from: Option<&str>,
) -> Option<String> {
    static FOUND: std::sync::LazyLock<Mutex<HashMap<(u32, u64), String>>> =
        std::sync::LazyLock::new(Default::default);
    let started = p.started_at?;
    if let Some(id) = FOUND.lock().unwrap().get(&(p.pid, started)) {
        return Some(id.clone());
    }
    // Codex makes itself unreadable, so its folder is the shell's it started in
    let cwd = [p.pid, p.ppid]
        .into_iter()
        .find_map(|pid| std::fs::read_link(format!("/proc/{pid}/cwd")).ok())?;
    let id = codex_started_session(sessions?, started, &cwd, forked_from)?;
    let mut found = FOUND.lock().unwrap();
    found.retain(|(pid, _), _| std::path::Path::new(&format!("/proc/{pid}")).exists());
    found.insert((p.pid, started), id.clone());
    Some(id)
}

/// Each Codex session's name (`/rename`), from `session_index.jsonl` beside `sessions`: its last line for an id wins.
fn codex_thread_names(sessions: Option<&Path>) -> HashMap<String, String> {
    let Some(index) = sessions
        .and_then(Path::parent)
        .map(|home| home.join("session_index.jsonl"))
    else {
        return HashMap::new();
    };
    std::fs::read_to_string(index)
        .unwrap_or_default()
        .lines()
        .filter_map(|line| {
            let entry: Value = serde_json::from_str(line).ok()?;
            let name = trame_core::trim(entry["thread_name"].as_str()?);
            Some((entry["id"].as_str()?.to_owned(), name.to_owned()))
        })
        .filter(|(_, name)| !name.is_empty())
        .collect()
}

fn codex_home() -> Option<PathBuf> {
    std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .or_else(|| Some(PathBuf::from(std::env::var_os("HOME")?).join(".codex")))
}

fn codex_sessions_dir() -> Option<PathBuf> {
    Some(codex_home()?.join("sessions"))
}

/// Pi's agent folder: `$PI_CODING_AGENT_DIR`, else `~/.pi/agent`.
fn pi_agent_dir() -> Option<PathBuf> {
    std::env::var_os("PI_CODING_AGENT_DIR")
        .map(PathBuf::from)
        .or_else(|| Some(PathBuf::from(std::env::var_os("HOME")?).join(".pi/agent")))
}

fn is_pi_process(p: &crate::diagnostics::Process) -> bool {
    let base = |a: &str| a.rsplit('/').next().unwrap_or(a).to_owned();
    // Linux shows pi's process title; macOS's ps shows `node …/.bin/pi` or `node …/dist/cli.js`
    base(&p.name) == "pi"
        || p.args.first().is_some_and(|a| base(a) == "pi")
        || (base(&p.name) == "node"
            && p.args
                .iter()
                .take(2)
                .any(|a| base(a) == "pi" || a.ends_with("pi-coding-agent/dist/cli.js")))
}

/// Where pi keeps the sessions it runs in `cwd`.
fn pi_session_dir(agent_dir: &Path, cwd: &Path) -> PathBuf {
    let cwd = cwd.to_string_lossy();
    let cwd = cwd
        .strip_prefix('/')
        .unwrap_or(&cwd)
        .replace(['/', '\\', ':'], "-");
    agent_dir.join("sessions").join(format!("--{cwd}--"))
}

/// A pi session file, named `<creation time>_<id>.jsonl`.
#[derive(Debug, PartialEq)]
struct PiFile {
    created: u64,
    modified: u64,
    id: String,
    path: PathBuf,
}

fn pi_files(dir: &Path) -> Vec<PiFile> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter_map(|e| {
            let path = e.path();
            if path.extension().is_none_or(|x| x != "jsonl") {
                return None;
            }
            let (stamp, id) = path.file_stem()?.to_str()?.rsplit_once('_')?;
            let created =
                chrono::NaiveDateTime::parse_from_str(stamp, "%Y-%m-%dT%H-%M-%S-%3fZ").ok()?;
            let modified = e.metadata().ok()?.modified().ok()?;
            Some(PiFile {
                created: u64::try_from(created.and_utc().timestamp_millis()).ok()?,
                modified: u64::try_from(
                    modified
                        .duration_since(std::time::UNIX_EPOCH)
                        .ok()?
                        .as_millis(),
                )
                .ok()?,
                id: id.to_owned(),
                path: path.clone(),
            })
        })
        .collect()
}

// process start times are rounded to the second (macOS) or the clock tick
const PI_START_SLACK: u64 = 2_000;

/// The file a pi started at `start` writes: the one its `--session` names; else the newest it created, before
/// `next` (the next pi started in the same folder) did; else, for a resumed session, the older one it writes since.
fn pi_pick<'a>(
    files: &'a [PiFile],
    start: u64,
    next: Option<u64>,
    session: Option<&str>,
) -> Option<&'a PiFile> {
    if let Some(arg) = session {
        return files.iter().find(|f| {
            f.id.starts_with(arg) || f.path.ends_with(arg) || f.path.to_str() == Some(arg)
        });
    }
    let from = start.saturating_sub(PI_START_SLACK);
    let until = next.map_or(u64::MAX, |n| n.saturating_sub(PI_START_SLACK));
    files
        .iter()
        .filter(|f| (from..until).contains(&f.created))
        .max_by_key(|f| f.created)
        .or_else(|| {
            files
                .iter()
                .filter(|f| f.created < from && f.modified >= from)
                .max_by_key(|f| f.modified)
        })
}

/// The session `--session` or `--session-id` names on a pi command line.
fn pi_session_arg(p: &crate::diagnostics::Process) -> Option<&str> {
    let mut args = p.args.iter();
    while let Some(a) = args.next() {
        if a == "--session" || a == "--session-id" {
            return args.next().map(String::as_str);
        }
        if let Some(v) = a
            .strip_prefix("--session=")
            .or_else(|| a.strip_prefix("--session-id="))
        {
            return Some(v);
        }
    }
    None
}

/// A running pi's session, from its folder's session files (pi writes one at the first prompt).
fn pi_live_session(
    agent_dir: Option<&Path>,
    p: &crate::diagnostics::Process,
    all: &[crate::diagnostics::Process],
) -> AgentSession {
    let fallback = || AgentSession {
        id: format!("pi-{}", p.pid),
        ..AgentSession::default()
    };
    let cwd_of = |pid: u32| i32::try_from(pid).ok().and_then(process_cwd);
    let (Some(agent_dir), Some(cwd), Some(start)) = (agent_dir, cwd_of(p.pid), p.started_at) else {
        return fallback();
    };
    let next = all
        .iter()
        .filter(|o| o.pid != p.pid && is_pi_process(o))
        .filter_map(|o| o.started_at.filter(|&s| s > start).map(|s| (s, o.pid)))
        .filter(|&(_, pid)| cwd_of(pid).as_deref() == Some(cwd.as_str()))
        .map(|(s, _)| s)
        .min();
    let files = pi_files(&pi_session_dir(agent_dir, Path::new(&cwd)));
    let Some(file) = pi_pick(&files, start, next, pi_session_arg(p)) else {
        return fallback();
    };
    let tail = crate::imports::transcript::read_tail(&file.path, 256 * 1024).unwrap_or_default();
    let (busy, model, name) = pi_state(&tail);
    AgentSession {
        id: file.id.clone(),
        named: name.is_some(),
        name,
        busy,
        updated_at: Some(file.modified),
        model,
        ..AgentSession::default()
    }
}

/// Busy, model and `/name` from a pi session's tail: it appends each message once it ends, so a turn is open while the last
/// one is the user's, a tool result or a reply stopped for a tool.
fn pi_state(tail: &str) -> (bool, Option<String>, Option<String>) {
    let (mut busy, mut model, mut name) = (None, None, None);
    for entry in tail
        .lines()
        .rev()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
    {
        let message = &entry["message"];
        match entry["type"].as_str() {
            Some("message") => {
                if busy.is_none() {
                    busy = Some(match message["role"].as_str() {
                        Some("user" | "toolResult") => true,
                        Some("assistant") => {
                            matches!(
                                message["stopReason"].as_str(),
                                Some("toolUse" | "pending" | "deferred")
                            )
                        }
                        _ => false,
                    });
                }
                if model.is_none() && message["role"] == "assistant" {
                    model = message["model"].as_str().map(str::to_owned);
                }
            }
            Some("model_change") if model.is_none() => {
                model = entry["modelId"].as_str().map(str::to_owned);
            }
            Some("session_info") if name.is_none() => {
                name = entry["name"]
                    .as_str()
                    .filter(|n| !n.is_empty())
                    .map(str::to_owned);
            }
            _ => {}
        }
        if busy.is_some() && model.is_some() && name.is_some() {
            break;
        }
    }
    (busy.unwrap_or(false), model, name)
}

/// Vibe's session folder: `$VIBE_HOME/logs/session`, else `~/.vibe/logs/session`.
fn vibe_sessions_dir() -> Option<PathBuf> {
    std::env::var_os("VIBE_HOME")
        .map(PathBuf::from)
        .or_else(|| Some(PathBuf::from(std::env::var_os("HOME")?).join(".vibe")))
        .map(|home| home.join("logs").join("session"))
}

fn vibe_args<'a>(name: &str, args: &'a [String]) -> Option<&'a [String]> {
    if args
        .first()
        .is_some_and(|a| a.rsplit('/').next() == Some("vibe"))
    {
        return Some(&args[1..]);
    }
    (name.rsplit('/').next() == Some("vibe")).then_some(args)
}

/// The interactive Vibe run `p` is, if any: the session id it was given (`--resume`, `--session-id`), else one
/// to find; not its headless (`-p`) runs or its other commands.
#[derive(Clone, Copy)]
struct VibeRun<'a> {
    id: Option<&'a str>,
    /// `--workdir <dir>`: the folder the session records, when not the shell's.
    workdir: Option<&'a str>,
}

fn vibe_command(p: &crate::diagnostics::Process) -> Option<VibeRun<'_>> {
    const SUBS: [&str; 5] = ["mcp", "config", "logout", "update", "help"];
    const OFF: [&str; 6] = [
        "-p",
        "--prompt",
        "--prompt-file",
        "--setup",
        "-v",
        "--version",
    ];
    let args = vibe_args(&p.name, &p.args)?;
    if args.first().is_some_and(|a| SUBS.contains(&a.as_str())) {
        return None;
    }
    let mut run = VibeRun {
        id: None,
        workdir: None,
    };
    let mut iter = args.iter().peekable();
    while let Some(arg) = iter.next() {
        let flag = arg.as_str();
        if OFF.contains(&flag) {
            return None;
        }
        if let Some(id) = flag
            .strip_prefix("--resume=")
            .or_else(|| flag.strip_prefix("--session-id="))
            .filter(|s| crate::routes::valid_uuid(s))
        {
            run.id = Some(id);
            continue;
        }
        if let Some(dir) = flag.strip_prefix("--workdir=") {
            run.workdir = Some(dir);
            continue;
        }
        match flag {
            // a bare `--resume` opens the picker: the session is found once one is chosen
            "--resume" | "--session-id" => {
                run.id = iter
                    .next_if(|s| crate::routes::valid_uuid(s))
                    .map(String::as_str);
            }
            "--workdir" => run.workdir = Some(iter.next()?),
            _ => {}
        }
    }
    Some(run)
}

/// The top-level Vibe session a `vibe` started in `cwd` within a minute after `started_at` (epoch ms), from
/// the `session_<local time>-<id>` folders under `~/.vibe/logs/session`; the earliest, as a later one is another run's.
fn vibe_started_session(sessions: &Path, started_at: u64, cwd: &Path) -> Option<String> {
    use chrono::NaiveDateTime;
    let start = i64::try_from(started_at).ok()?;
    let mut found: Vec<(i64, PathBuf)> = std::fs::read_dir(sessions)
        .ok()?
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            let stamp = path
                .file_name()?
                .to_str()?
                .strip_prefix("session_")?
                .get(..15)?;
            // in UTC, as the session's `start_time`
            let ms = NaiveDateTime::parse_from_str(stamp, "%Y%m%d_%H%M%S")
                .ok()?
                .and_utc()
                .timestamp_millis();
            // folder names keep whole seconds
            (start - 1_000..=start + 60_000)
                .contains(&ms)
                .then_some((ms, path))
        })
        .collect();
    found.sort();
    found.into_iter().find_map(|(_, path)| {
        let meta: Value =
            serde_json::from_slice(&std::fs::read(path.join("meta.json")).ok()?).ok()?;
        // a subagent's session names its parent; the folder's uuid ends its name
        (meta["parent_session_id"].is_null()
            && meta["origin_directory"]
                .as_str()
                .is_some_and(|dir| Path::new(dir) == cwd))
        .then(|| meta["session_id"].as_str().map(str::to_owned))
        .flatten()
    })
}

/// A Vibe session's title from its folder's `meta.json`, read live so a rename shows; its folder's name
/// ends with the first group of the session's uuid.
fn vibe_session_title(sessions: Option<&Path>, id: &str) -> Option<String> {
    let sessions = sessions?;
    let suffix = format!("_{}", id.get(..8)?);
    // Vibe 3.2 keeps each session in `unified/<id>`; older ones in `session_<time>_<id8>`
    let unified = crate::routes::valid_uuid(id).then(|| sessions.join("unified").join(id));
    unified
        .into_iter()
        .chain(
            std::fs::read_dir(sessions)
                .into_iter()
                .flatten()
                .flatten()
                .map(|entry| entry.path())
                .filter(|path| {
                    path.file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.starts_with("session_") && n.ends_with(&suffix))
                }),
        )
        .find_map(|path| {
            let meta: Value =
                serde_json::from_slice(&std::fs::read(path.join("meta.json")).ok()?).ok()?;
            (meta["session_id"].as_str() == Some(id))
                .then(|| meta["title"].as_str())
                .flatten()
                .map(trame_core::trim)
                .filter(|t| !t.is_empty())
                .map(str::to_owned)
        })
}

/// The Vibe session a running `vibe` is on: the id its command line names, else the one its folder names
/// (kept per process, as Vibe does not take the id on its command line); its title read live each time.
/// The session Vibe 3.2 holds open for one of `pids` (its app-server child): `active/<id>.lock.json` names both.
fn vibe_locked_session(sessions: &Path, pids: &[u32]) -> Option<String> {
    std::fs::read_dir(sessions.join("active"))
        .ok()?
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().ends_with(".lock.json"))
        .find_map(|e| {
            let lock: Value = serde_json::from_slice(&std::fs::read(e.path()).ok()?).ok()?;
            let pid = u32::try_from(lock["process_id"].as_u64()?).ok()?;
            lock["session_id"]
                .as_str()
                .filter(|id| pids.contains(&pid) && crate::routes::valid_uuid(id))
                .map(str::to_owned)
        })
}

fn vibe_live_session(
    sessions: Option<&Path>,
    p: &crate::diagnostics::Process,
    run: VibeRun<'_>,
    children: &[u32],
) -> AgentSession {
    static FOUND: std::sync::LazyLock<Mutex<HashMap<(u32, u64), String>>> =
        std::sync::LazyLock::new(Default::default);
    let mut pids = vec![p.pid];
    pids.extend_from_slice(children);
    let id = run
        .id
        .map(str::to_owned)
        .or_else(|| vibe_locked_session(sessions?, &pids))
        .or_else(|| {
            let started = p.started_at?;
            if let Some(id) = FOUND.lock().unwrap().get(&(p.pid, started)) {
                return Some(id.clone());
            }
            let cwd = run.workdir.map(PathBuf::from).or_else(|| {
                [p.pid, p.ppid]
                    .into_iter()
                    .find_map(|pid| std::fs::read_link(format!("/proc/{pid}/cwd")).ok())
            })?;
            let id = vibe_started_session(sessions?, started, &cwd)?;
            let mut found = FOUND.lock().unwrap();
            found.retain(|(pid, _), _| std::path::Path::new(&format!("/proc/{pid}")).exists());
            found.insert((p.pid, started), id.clone());
            Some(id)
        })
        .unwrap_or_else(|| format!("vibe-{}", p.pid));
    let name = vibe_session_title(sessions, &id);
    AgentSession {
        id,
        named: name.is_some(),
        name,
        ..AgentSession::default()
    }
}

/// The Claude (by `session_of`), Codex (`codex_of` for a new one), `agy`, Vibe (`vibe_of`) and pi (`pi_of`) runs under each
/// shell; not what an agent started itself (Claude runs a `/fork` in a daemon below it): those are listed as its forks.
fn running_agents(
    all: &[crate::diagnostics::Process],
    shells: &[(String, u32)],
    session_of: impl Fn(&crate::diagnostics::Process) -> Option<AgentSession>,
    agy_of: impl Fn(u32, Option<&str>) -> AgentSession,
    codex_of: impl Fn(&crate::diagnostics::Process, Option<&str>) -> Option<String>,
    codex_name: impl Fn(&str) -> Option<String>,
    vibe_of: impl Fn(&crate::diagnostics::Process, VibeRun<'_>, &[u32]) -> AgentSession,
    pi_of: impl Fn(&crate::diagnostics::Process, &[crate::diagnostics::Process]) -> AgentSession,
) -> Vec<Running> {
    let mut out: Vec<Running> = Vec::new();
    for (term, pid) in shells {
        // the tree lists parents first: an agent's descendants belong to it, its `codex exec` runs listed as workers
        let mut below_agent: HashMap<u32, usize> = HashMap::new();
        for p in crate::diagnostics::tree(all, *pid) {
            if let Some(&owner) = below_agent.get(&p.ppid) {
                below_agent.insert(p.pid, owner);
                *out[owner].rss.get_or_insert(0) += p.rss;
                if let Some(w) = codex_worker(&p) {
                    out[owner].workers.push(w);
                }
                continue;
            }
            let codex = || {
                let id = match codex_command(&p)? {
                    CodexRun::Resume(id) => id.to_owned(),
                    // its session file names it; Codex hides its open files, so it is matched by start and folder
                    CodexRun::New { forked_from } => {
                        codex_of(&p, forked_from).unwrap_or_else(|| format!("codex-{}", p.pid))
                    }
                };
                let name = codex_name(&id);
                Some(AgentSession {
                    id,
                    named: name.is_some(),
                    name,
                    ..AgentSession::default()
                })
            };
            let agy = || is_agy_process(&p).then(|| agy_of(p.pid, agy_arg_id(&p)));
            let vibe = || {
                let run = vibe_command(&p)?;
                let children: Vec<u32> = all
                    .iter()
                    .filter(|c| c.ppid == p.pid)
                    .map(|c| c.pid)
                    .collect();
                Some(("vibe", vibe_of(&p, run, &children)))
            };
            let pi = || is_pi_process(&p).then(|| ("pi", pi_of(&p, all)));
            let found = session_of(&p)
                .map(|s| ("claude", s))
                .or_else(|| codex().map(|s| ("codex", s)))
                .or_else(|| agy().map(|s| ("agy", s)))
                .or_else(vibe)
                .or_else(pi);
            if let Some((agent, session)) = found {
                below_agent.insert(p.pid, out.len());
                out.push(Running {
                    term: term.clone(),
                    pid: p.pid,
                    agent,
                    session,
                    guessed: agent == "codex"
                        && !matches!(codex_command(&p), Some(CodexRun::Resume(id)) if crate::routes::valid_uuid(id)),
                    topic: None,
                    asleep: false,
                    suspended: false,
                    rss: Some(p.rss),
                    workers: Vec::new(),
                });
            }
        }
    }
    out
}

// Saved shells: reopened at the next launch, the agent in each resumed (a kill -9 included)

static RECORD_CHANGED: Notify = Notify::const_new();
const SAVE_EVERY: Duration = Duration::from_secs(10);
// set while a workspace saves its shells (never the demo's), cleared once Trame stops it
static SAVED_FILE: Mutex<Option<PathBuf>> = Mutex::new(None);
static STOPPED: AtomicBool = AtomicBool::new(false);
// the last JSON written, so an unchanged snapshot is not rewritten
static WRITTEN: Mutex<Option<String>> = Mutex::new(None);

fn saved_file(root: &Path) -> PathBuf {
    root.join("terms.json")
}

/// A shell as it is reopened: its id (the dock's saved splits use it), folder, labels and agent.
#[derive(Debug, PartialEq, serde::Serialize, serde::Deserialize)]
struct Saved {
    id: String,
    title: String,
    /// The agent's folder when one runs (Claude finds a transcript by folder), else the shell's.
    cwd: String,
    card: Option<String>,
    project: Option<String>,
    agent: Option<SavedAgent>,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
struct SavedAgent {
    kind: String,
    session: String,
    /// Its name while it ran, to label it before it resumes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(default)]
    named: bool,
    /// Stopped by the user to free memory, rather than restored at launch.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    suspended: bool,
    /// Its last activity while it ran (epoch ms): stopping it touches its transcript.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    updated_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    osc: Option<ResumeRecord>,
    /// Gemini's flags picked at a restart, in place of the settings' default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    agy: Option<AgyFlags>,
    /// The background job a `claude attach` showed: it attaches again, a second `--resume` would write beside the daemon.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    job: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgyFlags {
    sandbox: bool,
    #[serde(default)]
    skip_permissions: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mode: Option<crate::settings::AgyLaunchMode>,
}

impl AgyFlags {
    fn effective_mode(self) -> crate::settings::AgyLaunchMode {
        self.mode.unwrap_or(if self.skip_permissions {
            crate::settings::AgyLaunchMode::Skip
        } else {
            crate::settings::AgyLaunchMode::Default
        })
    }

    fn args(self) -> String {
        let mut out = String::new();
        if self.sandbox {
            out.push_str("--sandbox ");
        }
        match self.effective_mode() {
            crate::settings::AgyLaunchMode::Default => {}
            crate::settings::AgyLaunchMode::Auto => out.push_str("--mode auto "),
            crate::settings::AgyLaunchMode::Skip => out.push_str("--dangerously-skip-permissions "),
        }
        out
    }
}

fn active_agent<'a>(
    term: &Term,
    osc: Option<&Record>,
    agy: Option<AgyFlags>,
    running: &'a [Running],
) -> Option<(u32, SavedAgent, Option<&'a Running>)> {
    let group = osc.map(|record| unsafe { libc::getpgid(record.pid) });
    let known = running.iter().find(|r| {
        r.term == term.id
            && group.is_none_or(|group| {
                group > 0
                    && i32::try_from(r.pid).is_ok_and(|pid| unsafe { libc::getpgid(pid) == group })
            })
    });
    let (pid, kind) = match osc {
        Some(record) => (u32::try_from(record.pid).ok()?, record.program()?),
        None => (known?.pid, known?.agent),
    };
    let saved = SavedAgent {
        kind: kind.to_owned(),
        session: osc
            .and_then(codex_resume_id)
            .or_else(|| known.map(|r| r.session.id.as_str()))
            .unwrap_or(&term.id)
            .to_owned(),
        name: known.and_then(|r| r.session.name.clone()),
        named: known.is_some_and(|r| r.session.named),
        suspended: false,
        updated_at: known.and_then(|r| r.session.updated_at),
        osc: osc.map(ResumeRecord::capture),
        agy: (kind == "agy").then_some(agy).flatten(),
        job: known.and_then(|r| r.session.job.clone()),
    };
    if saved.osc.is_none() && resume_command(&saved).is_none() {
        return None;
    }
    Some((pid, saved, known))
}

/// What the live shells would reopen as.
fn snapshot() -> Vec<Saved> {
    let terms: Vec<Arc<Term>> = registry()
        .terms
        .lock()
        .unwrap()
        .values()
        .filter(|t| !t.exited())
        .cloned()
        .collect();
    let shells: Vec<(String, u32)> = terms
        .iter()
        .filter_map(|t| Some((t.id.clone(), u32::try_from(t.pid?).ok()?)))
        .collect();
    let dirs = crate::claude_accounts::dirs();
    let agy = agy_dir();
    let codex = codex_sessions_dir();
    let codex_names = codex_thread_names(codex.as_deref());
    let vibe = vibe_sessions_dir();
    let pi = pi_agent_dir();
    let mut running = running_agents(
        &crate::diagnostics::processes(),
        &shells,
        |p| claude_session(&dirs, p.pid).or_else(|| claude_attached(&dirs, p)),
        |pid, arg_id| agy_live_session(agy.as_deref(), pid, arg_id),
        |p, parent| codex_live_session(codex.as_deref(), p, parent),
        |id| codex_names.get(id).cloned(),
        |p, run, children| vibe_live_session(vibe.as_deref(), p, run, children),
        |p, all| pi_live_session(pi.as_deref(), p, all),
    );
    keep_activity(&mut running, &terms);
    terms
        .iter()
        .filter_map(|t| {
            let state = t.resume.lock().unwrap();
            let osc = state
                .live
                .as_ref()
                .filter(|l| state.suspending || l.alive())
                .map(|l| &l.record);
            let active = active_agent(t, osc, state.agy, &running);
            let agent = state
                .asleep
                .clone()
                .or_else(|| active.as_ref().map(|(_, agent, _)| agent.clone()));
            drop(state);
            if agent.is_none() && t.task_done() {
                return None;
            }
            let cwd = active
                .filter(|(_, agent, _)| agent.osc.is_none())
                .and_then(|(pid, _, _)| process_cwd(i32::try_from(pid).ok()?))
                .or_else(|| t.live_cwd())
                .unwrap_or_else(|| t.cwd.clone());
            Some(Saved {
                id: t.id.clone(),
                title: t.title.clone(),
                cwd,
                card: t.card.lock().unwrap().clone(),
                project: t.project.lock().unwrap().clone(),
                agent,
            })
        })
        .collect()
}

/// Writes the snapshot; after shutdown began only its own final write (`last`) goes through.
fn save_now(last: bool) {
    let Some(path) = SAVED_FILE.lock().unwrap().clone() else {
        return;
    };
    let mut written = WRITTEN
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if STOPPED.load(Ordering::SeqCst) && !last {
        return;
    }
    let shells = snapshot();
    if let Some(root) = path.parent() {
        screens::save(root, &shells, last);
    }
    let Ok(text) = serde_json::to_string(&shells) else {
        return;
    };
    if written.as_deref() == Some(text.as_str()) {
        return;
    }
    if screens::write_private(&path, text.as_bytes()).is_ok() {
        *written = Some(text);
    }
}

/// Keeps `terms.json` in step with the live shells, so even a killed Trame reopens them.
pub async fn keep_saved(root: PathBuf) {
    *SAVED_FILE.lock().unwrap() = Some(saved_file(&root));
    *WRITTEN
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
    STOPPED.store(false, Ordering::SeqCst);
    let mut last_save = Instant::now();
    let mut last_idle = Instant::now();
    loop {
        let changed = tokio::select! {
            () = RECORD_CHANGED.notified() => true,
            () = tokio::time::sleep(Duration::from_secs(1)) => false,
        };
        if STOPPED.load(Ordering::SeqCst) {
            return;
        }
        let periodic = last_save.elapsed() >= SAVE_EVERY;
        if crate::blocking::spawn(move || {
            let terms: Vec<_> = registry().terms.lock().unwrap().values().cloned().collect();
            let mut dirty = changed || periodic;
            for term in terms {
                let mut state = term.resume.lock().unwrap();
                if !state.suspending {
                    dirty |= state.live.take_if(|l| !l.alive()).is_some();
                }
            }
            if dirty {
                save_now(false);
            }
            dirty
        })
        .await
        .unwrap_or(false)
        {
            last_save = Instant::now();
        }
        if last_idle.elapsed() >= idle::EVERY {
            last_idle = Instant::now();
            let root = root.clone();
            let _ = crate::blocking::spawn(move || idle::suspend_idle(&root)).await;
        }
    }
}

/// The command that resumes a saved agent session, for a session id that is a UUID.
fn resume_command(agent: &SavedAgent) -> Option<String> {
    let id = agent.session.as_str();
    if !crate::routes::valid_uuid(id) {
        return None;
    }
    match agent.kind.as_str() {
        "claude" => {
            let account = crate::claude_accounts::resume_prefix(id);
            match agent.job.as_deref() {
                // also starts a job that stopped, after a reboot
                Some(job) => valid_job(job).then(|| format!("{account}claude attach {job}")),
                None => Some(format!("{account}claude --resume {id}")),
            }
        }
        "codex" => Some(format!("codex resume {id}")),
        "vibe" => Some(format!("vibe --resume {id}")),
        "agy" => Some(format!(
            "agy {}--resume {id}",
            agent.agy.map(AgyFlags::args).unwrap_or_default()
        )),
        _ => None,
    }
}

/// A shell to reopen: (id, folder, agent to resume, title, card, project).
type Reopen = (
    Option<String>,
    String,
    Option<SavedAgent>,
    String,
    Option<String>,
    Option<String>,
);

/// What to reopen from the saved shells: folders resolved here, ids and agent sessions validated.
/// `limit` is for awake shells only, so it never drops an agent: those come back asleep.
/// A conversation saved in several tabs reopens once, in the tab used last.
fn reopen_plan(
    mut saved: Vec<Saved>,
    home: &Path,
    folders: &[(String, String)],
    limit: usize,
) -> Vec<Reopen> {
    let uuid = |v: Option<String>| v.filter(|v| crate::routes::valid_uuid(v));
    let mut awake = 0;
    let mut open = std::collections::HashSet::new();
    saved.sort_by_key(|s| std::cmp::Reverse(s.agent.as_ref().and_then(|a| a.updated_at)));
    saved
        .into_iter()
        .filter_map(|s| {
            let agent = s.agent.filter(|a| {
                a.osc
                    .as_ref()
                    .map_or_else(|| resume_command(a).is_some(), |osc| osc.record.valid())
            });
            let cwd = resolve_cwd(&s.cwd, home, folders).or_else(|| {
                let osc = agent.as_ref()?.osc.as_ref()?;
                osc.record
                    .cwd
                    .as_deref()
                    .map(Path::new)
                    .filter(|path| path.is_dir())
                    .or_else(|| home.is_dir().then_some(home))
                    .and_then(Path::to_str)
                    .map(str::to_owned)
            })?;
            if let Some(a) = &agent {
                if !open.insert((a.kind.clone(), a.session.clone())) {
                    return None;
                }
            } else {
                awake += 1;
                if awake > limit {
                    return None;
                }
            }
            Some((
                uuid(Some(s.id)),
                cwd,
                agent,
                trame_core::trim(&s.title).to_owned(),
                uuid(s.card),
                uuid(s.project),
            ))
        })
        .collect()
}

/// Reopens the shells `terms.json` saved; each agent resumes once its shell is first shown.
pub fn restore(root: &Path) -> usize {
    let Ok(file) = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(saved_file(root))
    else {
        return 0;
    };
    if file
        .set_permissions(std::fs::Permissions::from_mode(0o600))
        .is_err()
    {
        return 0;
    }
    let saved: Vec<Saved> =
        serde_json::from_reader(std::io::BufReader::new(file)).unwrap_or_default();
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_default();
    reopen_plan(saved, &home, &load_folders(root), terminal_limit(root))
        .into_iter()
        .filter_map(|(id, cwd, agent, title, card, project)| {
            let t = spawn(id, &cwd, None, &title, card, project).ok()?;
            let mut state = t.resume.lock().unwrap();
            state.agy = agent.as_ref().and_then(|a| a.agy);
            if agent.is_some() {
                t.restore_screen(&screens::read(root, &t.id));
            }
            state.asleep = agent.map(|mut a| {
                a.updated_at = a.updated_at.or_else(|| last_activity(&a));
                a
            });
            Some(())
        })
        .count()
}

const PREVIEW_MAX: u64 = 20 << 20;

/// An image file's type and bytes, for an absolute or `~/` path; never another kind of file.
fn preview_image(
    path: &str,
    home: Option<&Path>,
) -> Option<Result<(&'static str, Vec<u8>), &'static str>> {
    let path = match path.strip_prefix("~/") {
        Some(rest) => home?.join(rest),
        None => PathBuf::from(path),
    };
    if !path.is_absolute() {
        return Some(Err("absolute path required"));
    }
    // the extension of the file read, not of a symlink pointing at it
    let real = std::fs::canonicalize(&path).ok()?;
    let Some(mime) = crate::platform::image_mime(&real.to_string_lossy()) else {
        return Some(Err("not an image"));
    };
    let meta = std::fs::metadata(&real).ok()?;
    if !meta.is_file() {
        return None;
    }
    if meta.len() > PREVIEW_MAX {
        return Some(Err("image too large"));
    }
    Some(
        std::fs::read(&real)
            .map(|b| (mime, b))
            .map_err(|_| "unreadable"),
    )
}

/// The most awake shells at once, from Settings; suspended and not-yet-resumed tabs don't count.
fn terminal_limit(root: &Path) -> usize {
    crate::settings::terminal_limit(
        &crate::settings::read(&crate::settings_file(root))["terminalLimit"],
    )
}

/// The conversation (or Claude background job) `command` continues; a fork starts its own, and a prompt after the id
/// still has to run.
fn resumed(command: &str) -> Option<&str> {
    let mut words = command.split_whitespace().rev();
    let id = words.next()?;
    matches!(words.next()?, "--resume" | "resume" | "attach").then_some(id)
}

/// Conversations just resumed, with their shell: the agent takes a moment to be listed, and a double click must not
/// start it twice.
static RESUMING: tokio::sync::Mutex<Vec<(String, String, Instant)>> =
    tokio::sync::Mutex::const_new(Vec::new());
const RESUMING_FOR: Duration = Duration::from_secs(15);

/// The shell where a conversation is already open: two agents on one would both write to it.
async fn already_open(id: &str, resuming: &[(String, String, Instant)]) -> Option<Arc<Term>> {
    let just_resumed = resuming
        .iter()
        .find(|(session, _, at)| session == id && at.elapsed() < RESUMING_FOR)
        .and_then(|(_, term, _)| get(term))
        .filter(|t| !t.exited());
    if just_resumed.is_some() {
        return just_resumed;
    }
    let r = running_in_shells()
        .await
        .into_iter()
        .find(|r| r.session.id == id || r.session.job.as_deref() == Some(id))?;
    let term = get(&r.term)?;
    if r.asleep {
        term.wake().await;
    }
    Some(term)
}

async fn create(root: &Path, body: &Value) -> Response {
    let Some(id) = body["command"].as_str().and_then(resumed) else {
        return create_shell(root, body).await.0;
    };
    let mut resuming = RESUMING.lock().await;
    resuming.retain(|(_, _, at)| at.elapsed() < RESUMING_FOR);
    let open = already_open(id, &resuming).await;
    let (response, term) = match &open {
        Some(term) => {
            let mut summary = term.summary();
            summary["open"] = json!(true);
            (json_response(200, summary), Some(term.id.clone()))
        }
        None => create_shell(root, body).await,
    };
    if let Some(term) = term {
        resuming.push((id.to_owned(), term, Instant::now()));
    }
    response
}

/// A new shell, and its id once it started.
async fn create_shell(root: &Path, body: &Value) -> (Response, Option<String>) {
    // no cwd: the home directory
    let home = std::env::var("HOME").unwrap_or_default();
    let asked = match &body["cwd"] {
        Value::Null => home.as_str(),
        cwd => cwd.as_str().unwrap_or(""),
    };
    let Some(cwd) = resolve_cwd(asked, Path::new(&home), &load_folders(root)) else {
        // the panel offers to pick a folder, clone the repo there, or use home
        let repo = repo_root(asked);
        let suggested = rehome(Path::new(repo), Path::new(&home))
            .and_then(|p| p.to_str().map(str::to_owned))
            .unwrap_or_else(|| repo.to_owned());
        let missing = json!({"error":format!("no folder for this card on this machine ({asked})"),
            "code":"missing_cwd","asked":asked,"repo":repo,"suggested":suggested});
        return (json_response(400, missing), None);
    };
    let limit = terminal_limit(root);
    let terms: Vec<_> = registry().terms.lock().unwrap().values().cloned().collect();
    if terms
        .iter()
        .filter(|t| t.resume.lock().unwrap().asleep.is_none())
        .count()
        >= limit
    {
        let full = json!({"error":format!("{limit} terminals awake, the most allowed: close or suspend one, or raise the limit in Settings › Terminals"),
            "code":"terminal_limit","limit":limit});
        return (json_response(409, full), None);
    }
    let command = body["command"]
        .as_str()
        .filter(|c| !c.trim().is_empty())
        .map(|c| crate::settings::agy_command(root, c));
    let title = body["title"]
        .as_str()
        .map(trame_core::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            Path::new(&cwd)
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| cwd.clone())
        });
    let Ok(card) = card_id(&body["card"]) else {
        return (
            json_response(400, json!({"error":"card must be a card id"})),
            None,
        );
    };
    let project = match &body["project"] {
        Value::Null => None,
        project => match project.as_str().filter(|p| crate::routes::valid_uuid(p)) {
            Some(project) => Some(project.to_owned()),
            None => {
                return (
                    json_response(400, json!({"error":"project must be a project id"})),
                    None,
                );
            }
        },
    };
    let spawned = crate::blocking::spawn(move || {
        spawn(None, &cwd, command.as_deref(), &title, card, project)
            .map(|t| (t.summary(), t.id.clone()))
    })
    .await;
    match spawned {
        Ok(Ok((summary, id))) => (json_response(200, summary), Some(id)),
        Ok(Err(e)) => (json_response(500, json!({"error":e.to_string()})), None),
        Err(_) => (json_response(500, json!({"error":"spawn failed"})), None),
    }
}

async fn close(ws: &mut WebSocket, code: u16, reason: &'static str) {
    let _ = ws
        .send(Message::Close(Some(CloseFrame {
            code,
            reason: reason.into(),
        })))
        .await;
}

/// The output offset just past the [`RESUME_MARK`] when the last `fresh` bytes of `data` (ending at `end`) complete it.
fn mark_end(data: &VecDeque<u8>, end: u64, fresh: usize) -> Option<u64> {
    let window = (fresh + RESUME_MARK.len() - 1).min(data.len());
    let tail: Vec<u8> = data.range(data.len() - window..).copied().collect();
    let at = tail
        .windows(RESUME_MARK.len())
        .position(|w| w == RESUME_MARK)?;
    Some(end - (tail.len() - at - RESUME_MARK.len()) as u64)
}

/// Input to a suspended agent's tab: Enter resumes it and the rest is dropped, mouse reports and scroll keys from
/// its frozen screen included; another job in the foreground still gets it all. `Some`: what to write to the shell.
async fn asleep_input<'a>(term: &Arc<Term>, data: &'a [u8]) -> Option<&'a [u8]> {
    if term.resume.lock().unwrap().asleep.is_none() || !term.shell_in_foreground() {
        return Some(data);
    }
    if !sleep_key(data) {
        return None;
    }
    // another job holds the foreground: the key goes to it
    (!term.wake().await).then_some(data)
}

/// Enter, the one key that wakes a suspended agent.
fn sleep_key(data: &[u8]) -> bool {
    data == b"\r" || data == b"\n" || data == b"\r\n"
}

async fn send_json(ws: &mut WebSocket, value: &Value) -> bool {
    ws.send(Message::Text(value.to_string().into()))
        .await
        .is_ok()
}

/// The shell ended: `{type:"exit"}` closes its pane, unless Trame hung it up on its way out.
async fn ended(ws: &mut WebSocket, code: Option<u32>) {
    if STOPPED.load(Ordering::SeqCst) {
        return close(ws, CLOSE_STOPPING, "trame stopping").await;
    }
    send_json(ws, &json!({"type":"exit","code":code})).await;
    close(ws, 1000, "exited").await;
}

/// One attachment: `{type:"auth",token,from?,cols,rows}` first, then binary input and
/// `{type:"resize"}` frames in; `{type:"attach"}`, binary output and `{type:"exit"}` out.
async fn session(mut ws: WebSocket, id: String) {
    let first = tokio::time::timeout(Duration::from_secs(5), ws.recv()).await;
    let auth = match first {
        Ok(Some(Ok(Message::Text(text)))) => serde_json::from_str::<Value>(&text).ok(),
        _ => None,
    };
    let Some(auth) = auth.filter(|a| a["type"] == "auth" && a["token"] == registry().token) else {
        return close(&mut ws, CLOSE_AUTH, "unauthorized").await;
    };
    let Some(term) = get(&id) else {
        return close(&mut ws, CLOSE_GONE, "no such terminal").await;
    };
    let dim = |key: &str| {
        auth[key]
            .as_u64()
            .and_then(|v| u16::try_from(v).ok())
            .unwrap_or(0)
    };
    term.resize(dim("cols"), dim("rows"));
    let (kick_tx, mut kicked) = oneshot::channel();
    if let Some(previous) = term.kick.lock().unwrap().replace(kick_tx) {
        let _ = previous.send(());
    }
    let Attach {
        offset,
        reset,
        replay,
        exit,
        sleep,
        mut rx,
    } = term.attach(auth["from"].as_u64());
    let mut pos = offset + replay.len() as u64;
    if !send_json(
        &mut ws,
        &json!({"type":"attach","offset":offset,"reset":reset,"sleep":sleep}),
    )
    .await
        || ws.send(Message::Binary(replay)).await.is_err()
    {
        return;
    }
    if let Some(Exited { code }) = exit {
        return ended(&mut ws, code).await;
    }
    loop {
        tokio::select! {
            _ = &mut kicked => return close(&mut ws, CLOSE_SUPERSEDED, "superseded").await,
            event = rx.recv() => match event {
                Ok(Event::Data(at, bytes)) => {
                    let end = at + bytes.len() as u64;
                    if end <= pos {
                        continue;
                    }
                    let fresh = bytes.slice(usize::try_from(pos.saturating_sub(at)).unwrap_or(0)..);
                    pos = end;
                    if ws.send(Message::Binary(fresh)).await.is_err() {
                        return;
                    }
                }
                Ok(Event::Exit(Exited { code })) => return ended(&mut ws, code).await,
                Ok(Event::Sleep(sleep)) => {
                    if !send_json(&mut ws, &json!({"type":"sleep","sleep":sleep})).await {
                        return;
                    }
                }
                Ok(Event::Wake(skip)) => {
                    if !send_json(&mut ws, &json!({"type":"sleep","sleep":null,"skip":skip})).await {
                        return;
                    }
                }
                // the client re-attaches from its offset and catches up from the ring
                Err(broadcast::error::RecvError::Lagged(_)) => return close(&mut ws, CLOSE_LAGGED, "lagged").await,
                Err(broadcast::error::RecvError::Closed) => return,
            },
            message = ws.recv() => match message {
                Some(Ok(Message::Binary(data))) => {
                    if let Some(data) = asleep_input(&term, &data).await {
                        term.typed.lock().unwrap().feed(data);
                        term.write(data);
                    }
                }
                Some(Ok(Message::Text(text))) => {
                    let msg = serde_json::from_str::<Value>(&text).unwrap_or(Value::Null);
                    if msg["type"] == "resize" {
                        let dim = |key: &str| msg[key].as_u64().and_then(|v| u16::try_from(v).ok()).unwrap_or(0);
                        term.resize(dim("cols"), dim("rows"));
                    }
                }
                Some(Ok(Message::Close(_)) | Err(_)) | None => return,
                Some(Ok(_)) => {}
            },
        }
    }
}

#[cfg(target_os = "linux")]
fn process_cwd(pid: i32) -> Option<String> {
    std::fs::read_link(format!("/proc/{pid}/cwd"))
        .ok()?
        .into_os_string()
        .into_string()
        .ok()
}

#[cfg(target_os = "linux")]
fn process_name(pid: i32) -> Option<String> {
    let comm = std::fs::read_to_string(format!("/proc/{pid}/comm")).ok()?;
    Some(comm.trim().to_owned()).filter(|c| !c.is_empty())
}

#[cfg(not(target_os = "linux"))]
fn process_name(pid: i32) -> Option<String> {
    let out = std::process::Command::new("/bin/ps")
        .args(["-o", "comm=", "-p", &pid.to_string()])
        .output()
        .ok()?;
    let comm = String::from_utf8(out.stdout).ok()?;
    let name = comm.trim().rsplit('/').next()?.trim_start_matches('-');
    Some(name.to_owned()).filter(|n| !n.is_empty())
}

#[cfg(not(target_os = "linux"))]
fn process_cwd(pid: i32) -> Option<String> {
    let out = std::process::Command::new("/usr/sbin/lsof")
        .args(["-a", "-d", "cwd", "-Fn", "-p", &pid.to_string()])
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    String::from_utf8(out.stdout)
        .ok()?
        .lines()
        .find_map(|l| l.strip_prefix('n'))
        .map(str::to_owned)
}

/// Agent CLIs the launcher offers, as (command, label).
const AGENTS: [(&str, &str); 3] = [("claude", "Claude Code"), ("codex", "Codex"), ("pi", "Pi")];

/// The agents on the user's login-shell PATH (a GUI app's own PATH misses ~/.local/bin, nvm, …).
pub(crate) fn installed_agents() -> Vec<Value> {
    let shell = CommandBuilder::new_default_prog().get_shell();
    let presets = crate::agent::run::ACP_PRESETS;
    let names = AGENTS
        .iter()
        .map(|(c, _)| *c)
        .chain(presets.iter().flat_map(|p| [p.name, p.bin]))
        .collect::<Vec<_>>()
        .join(" ");
    let script =
        format!("for c in {names}; do command -v \"$c\" >/dev/null 2>&1 && echo \"@@$c\"; done");
    let mut probe = std::process::Command::new(&shell);
    for (key, value) in crate::host_env::host_env() {
        match value {
            Some(value) => probe.env(key, value),
            None => probe.env_remove(key),
        };
    }
    let Ok(mut child) = probe
        .args(["-l", "-i", "-c", &script])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
    else {
        return Vec::new();
    };
    // a slow or stuck shell profile must not hang the menu
    let deadline = Instant::now() + Duration::from_secs(8);
    while matches!(child.try_wait(), Ok(None)) {
        if Instant::now() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Vec::new();
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let mut out = String::new();
    if let Some(mut stdout) = child.stdout.take() {
        let _ = stdout.read_to_string(&mut out);
    }
    let found: Vec<&str> = out
        .lines()
        .filter_map(|l| l.trim().strip_prefix("@@"))
        .collect();
    let accounts = crate::claude_accounts::all();
    AGENTS
        .iter()
        .filter(|(c, _)| found.contains(c))
        .flat_map(|&(c, label)| match c {
            "claude" if accounts.len() > 1 => accounts.iter().map(|a| claude_entry(a, label)).collect(),
            _ => vec![json!({"command":c,"label":label})],
        })
        .chain(presets.iter().filter_map(|p|{
            let terminal = found.contains(&p.name);
            let acp = found.contains(&p.bin) && crate::agent::enabled();
            (terminal || acp).then(|| json!({"command":p.name,"label":p.label,"agentProvider":acp.then_some(p.name),"agentOnly":!terminal}))
        }))
        .collect()
}

/// The launcher's entry for Claude Code on account `a`; the web names a non-default one from its `account`.
fn claude_entry(a: &crate::claude_accounts::Account, label: &str) -> Value {
    let dir = a.config_dir();
    json!({
        "command": format!("{}claude", crate::claude_accounts::env_prefix(dir)),
        "label": label,
        "agentProvider": "claude",
        "account": dir,
    })
}

const ANSI: [&str; 16] = [
    "black",
    "red",
    "green",
    "yellow",
    "blue",
    "magenta",
    "cyan",
    "white",
    "brightBlack",
    "brightRed",
    "brightGreen",
    "brightYellow",
    "brightBlue",
    "brightMagenta",
    "brightCyan",
    "brightWhite",
];

/// Ghostty's font, and its colors when its config picks some, so the panel looks like the user's terminal.
fn ghostty_theme() -> Option<Value> {
    let app = "/Applications/Ghostty.app/Contents/MacOS/ghostty";
    let bin = if Path::new(app).exists() {
        app
    } else {
        "ghostty"
    };
    let show = |args: &[&str]| {
        let out = std::process::Command::new(bin)
            .args(args)
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .output()
            .ok()
            .filter(|o| o.status.success())?;
        Some(String::from_utf8_lossy(&out.stdout).into_owned())
    };
    let mut look = parse_ghostty(&show(&["+show-config", "--changes-only=false"])?)?;
    // Ghostty's default colors are not the user's pick: the panel keeps Trame's own
    if !show(&["+show-config"]).is_some_and(|changed| sets_colors(&changed)) {
        look["theme"] = Value::Null;
    }
    Some(look)
}

/// Ghostty's font and colors, with Konsole's colors (Linux) when Ghostty picks none.
fn terminal_look() -> Option<Value> {
    let look = ghostty_theme();
    if !cfg!(target_os = "linux") || look.as_ref().is_some_and(|l| !l["theme"].is_null()) {
        return look;
    }
    let Some(colors) = konsole_colors() else {
        return look;
    };
    let mut look = look.unwrap_or_else(|| json!({"fontFamily": null, "fontSize": null}));
    look["source"] = json!("konsole");
    look["theme"] = colors;
    Some(look)
}

/// Konsole's colors from the XDG config and data folders, when Konsole is set up.
fn konsole_colors() -> Option<Value> {
    let env = |key| std::env::var_os(key).filter(|v| !v.is_empty());
    let home = env("HOME").map(PathBuf::from);
    let config = env("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| Some(home.as_ref()?.join(".config")))?;
    let mut data: Vec<_> = env("XDG_DATA_HOME")
        .map(PathBuf::from)
        .or_else(|| Some(home.as_ref()?.join(".local/share")))
        .into_iter()
        .collect();
    let shared = env("XDG_DATA_DIRS").unwrap_or_else(|| "/usr/local/share:/usr/share".into());
    data.extend(std::env::split_paths(&shared));
    konsole_colors_in(&config, &data)
}

/// The default profile's color scheme (Breeze when it names none), or None without a `konsolerc`.
fn konsole_colors_in(config: &Path, data: &[PathBuf]) -> Option<Value> {
    let rc = std::fs::read_to_string(config.join("konsolerc")).ok()?;
    let read = |name: &str| {
        data.iter()
            .find_map(|dir| std::fs::read_to_string(dir.join("konsole").join(name)).ok())
    };
    let scheme = ini_value(&rc, "Desktop Entry", "DefaultProfile")
        .and_then(read)
        .and_then(|profile| ini_value(&profile, "Appearance", "ColorScheme").map(str::to_owned))
        .unwrap_or_else(|| "Breeze".to_owned());
    match read(&format!("{scheme}.colorscheme")) {
        Some(text) => parse_konsole_scheme(&text),
        None => (scheme == "Breeze").then(konsole_breeze),
    }
}

/// Konsole's default scheme, which Konsole builds in rather than installs (its 26.08 Breeze.colorscheme).
fn konsole_breeze() -> Value {
    json!({
        "background": "#232627", "foreground": "#fcfcfc",
        "black": "#232627", "red": "#ed1515", "green": "#11d116", "yellow": "#f67400",
        "blue": "#1d99f3", "magenta": "#9b59b6", "cyan": "#1abc9c", "white": "#fcfcfc",
        "brightBlack": "#7f8c8d", "brightRed": "#c0392b", "brightGreen": "#1cdc9a", "brightYellow": "#fdbc4b",
        "brightBlue": "#3daee9", "brightMagenta": "#8e44ad", "brightCyan": "#16a085", "brightWhite": "#ffffff",
    })
}

/// A key's value in one section of an INI file (Konsole's config and profiles).
fn ini_value<'a>(text: &'a str, section: &str, key: &str) -> Option<&'a str> {
    let mut current = "";
    text.lines().map(str::trim).find_map(|line| {
        if let Some(name) = line.strip_prefix('[').and_then(|l| l.strip_suffix(']')) {
            current = name;
            return None;
        }
        let (k, v) = line.split_once('=')?;
        (current == section && k.trim() == key).then(|| v.trim())
    })
}

/// Map a Konsole `.colorscheme` (`Color=r,g,b` per section) to an xterm.js theme.
fn parse_konsole_scheme(text: &str) -> Option<Value> {
    let mut theme = serde_json::Map::new();
    let mut section = "";
    for line in text.lines().map(str::trim) {
        if let Some(name) = line.strip_prefix('[').and_then(|l| l.strip_suffix(']')) {
            section = name;
            continue;
        }
        let Some(value) = line.strip_prefix("Color=") else {
            continue;
        };
        let name = match section {
            "Background" => "background",
            "Foreground" => "foreground",
            // Color0..7 and their Intense (bright) variants; Faint ones have no xterm slot
            other => {
                let Some(rest) = other.strip_prefix("Color") else {
                    continue;
                };
                let (index, bright) = rest.strip_suffix("Intense").map_or((rest, 0), |i| (i, 8));
                match index.parse::<usize>() {
                    Ok(i) if i < 8 => ANSI[i + bright],
                    _ => continue,
                }
            }
        };
        let rgb: Option<Vec<u8>> = value.split(',').map(|c| c.trim().parse().ok()).collect();
        if let Some([r, g, b]) = rgb.as_deref() {
            theme.insert(name.to_owned(), json!(format!("#{r:02x}{g:02x}{b:02x}")));
        }
    }
    (theme.contains_key("background") && theme.contains_key("foreground"))
        .then_some(Value::Object(theme))
}

/// Whether a Ghostty config (changed keys only) picks any color.
fn sets_colors(config: &str) -> bool {
    config
        .lines()
        .filter_map(|line| line.split_once(" = "))
        .any(|(key, value)| {
            !value.trim().is_empty()
                && matches!(
                    key.trim(),
                    "theme" | "background" | "foreground" | "palette"
                )
        })
}

/// `#rrggbb` from Ghostty's `#rrggbb` or bare `rrggbb`; named colors are skipped.
fn hex(value: &str) -> Option<String> {
    let v = value.trim().trim_start_matches('#');
    (v.len() == 6 && v.bytes().all(|b| b.is_ascii_hexdigit())).then(|| format!("#{v}"))
}

/// Map `ghostty +show-config` output to an xterm.js theme plus font.
fn parse_ghostty(config: &str) -> Option<Value> {
    let mut theme = serde_json::Map::new();
    let mut font_family = None;
    let mut font_size = None;
    for line in config.lines() {
        let Some((key, value)) = line.split_once(" = ") else {
            continue;
        };
        let value = value.trim();
        let mut color = |name: &str| {
            if let Some(c) = hex(value) {
                theme.insert(name.to_owned(), json!(c));
            }
        };
        match key.trim() {
            // the first family is the primary font; later ones are fallbacks
            "font-family" if font_family.is_none() && !value.is_empty() => {
                font_family = Some(value.trim_matches('"').to_owned());
            }
            "font-size" => font_size = value.parse::<f64>().ok(),
            "background" => color("background"),
            "foreground" => color("foreground"),
            "cursor-color" => color("cursor"),
            "cursor-text" => color("cursorAccent"),
            "selection-background" => color("selectionBackground"),
            "selection-foreground" => color("selectionForeground"),
            "palette" => {
                if let Some((index, c)) = value.split_once('=') {
                    let name = index.trim().parse::<usize>().ok().and_then(|i| ANSI.get(i));
                    if let (Some(name), Some(c)) = (name, hex(c)) {
                        theme.insert((*name).to_owned(), json!(c));
                    }
                }
            }
            _ => {}
        }
    }
    let (Some(bg), Some(fg)) = (
        theme.get("background").cloned(),
        theme.get("foreground").cloned(),
    ) else {
        return None;
    };
    // Ghostty's default selection swaps foreground and background
    theme.entry("selectionBackground").or_insert(fg);
    theme.entry("selectionForeground").or_insert(bg);
    Some(json!({"source":"ghostty","fontFamily":font_family,"fontSize":font_size,"theme":theme}))
}

#[cfg(test)]
mod tests {
    use super::{
        AgentSession, AgyFlags, Outside, Saved, SavedAgent, advice_runs, agy_id_from_path, card_id,
        claude_attached, claude_session, codex_options, find_outside, follow_ups,
        konsole_colors_in, last_context, last_model, parse_claude_session, parse_ghostty,
        preview_image, process_cwd, process_name, reopen_plan, reply_follow_ups, reply_text,
        repo_root, resolve_cwd, resume_command, running_agents, sets_colors, strip_preamble,
        subagent_detail, subagents, usage_rows, vibe_live_session,
    };
    use crate::diagnostics::Process;
    use serde_json::{Value, json};
    use std::{fs, path::Path};

    #[test]
    fn a_claude_session_names_its_account_unless_it_is_the_default() {
        let root =
            std::env::temp_dir().join(format!("trame-accounts-{}", uuid::Uuid::new_v4().simple()));
        let dirs = [root.join(".claude"), root.join(".claude-l")];
        for (dir, pid) in [(&dirs[0], 41), (&dirs[1], 42)] {
            fs::create_dir_all(dir.join("sessions")).unwrap();
            let file = json!({"pid": pid, "sessionId": format!("s-{pid}"), "status": "busy"});
            fs::write(dir.join(format!("sessions/{pid}.json")), file.to_string()).unwrap();
        }
        let account = |pid| claude_session(&dirs, pid).map(|s| s.account);
        assert_eq!(account(41), Some(None));
        assert_eq!(
            account(42),
            Some(Some(dirs[1].to_string_lossy().into_owned()))
        );
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn claude_attach_shows_the_background_session_of_its_job() {
        let root =
            std::env::temp_dir().join(format!("trame-attach-{}", uuid::Uuid::new_v4().simple()));
        let dirs = [root.join(".claude"), root.join(".claude-l")];
        fs::create_dir_all(dirs[0].join("sessions")).unwrap();
        fs::create_dir_all(dirs[1].join("sessions")).unwrap();
        // the attaching shell's own session, and the daemon's for each job
        let files = [
            (
                &dirs[0],
                30,
                json!({"pid": 30, "kind": "interactive", "sessionId": "s-parent", "jobId": "7fb29671"}),
            ),
            (
                &dirs[1],
                31,
                json!({"pid": 31, "kind": "bg", "sessionId": "s-fork", "jobId": "7fb29671", "status": "waiting"}),
            ),
        ];
        for (dir, pid, file) in files {
            fs::write(dir.join(format!("sessions/{pid}.json")), file.to_string()).unwrap();
        }
        let attached = |name: &str, args: &[&str]| {
            claude_attached(&dirs, &proc(40, 1, name, args))
                .map(|s| (s.id, s.waiting, s.account, s.job))
        };
        assert_eq!(
            attached("claude", &["--settings", "/x.json", "attach", "7fb29671"]),
            Some((
                "s-fork".to_owned(),
                Some("input needed".to_owned()),
                Some(dirs[1].to_string_lossy().into_owned()),
                Some("7fb29671".to_owned())
            ))
        );
        assert_eq!(attached("claude", &["attach", "0000ffff"]), None);
        assert_eq!(attached("git", &["attach", "7fb29671"]), None);
        fs::remove_dir_all(&root).unwrap();
    }

    fn proc(pid: u32, ppid: u32, name: &str, args: &[&str]) -> Process {
        Process {
            pid,
            ppid,
            name: name.to_owned(),
            args: args.iter().map(|a| (*a).to_owned()).collect(),
            cpu_seconds: 0.0,
            rss: u64::from(pid) * 1000, // distinct per process, so sums show what was counted
            swap: None,
            threads: None,
            fds: None,
            sockets: None,
            started_at: None,
        }
    }

    #[test]
    fn running_advice_lists_advisors_not_runner_logs() {
        let runs =
            std::env::temp_dir().join(format!("trame-advices-{}", uuid::Uuid::new_v4().simple()));
        let raw = runs.join("run1/raw");
        fs::create_dir_all(&raw).unwrap();
        fs::write(runs.join("run1/session.txt"), "s1").unwrap();
        for f in [
            "codex.log",
            "vibe.log",
            "vibe.runner.log",
            "vibe.err",
            "glm.log",
        ] {
            fs::write(raw.join(f), "").unwrap();
        }
        // answered before the run's manifest lands
        fs::write(raw.join("codex.meta"), "0 48 high gpt-5.6-sol\n").unwrap();
        fs::write(raw.join("glm.meta"), "1 9 default\n").unwrap();
        let advisors: Vec<Value> = advice_runs(&runs)[0]
            .advisors
            .iter()
            .map(|a| json!([a.name, a.status, a.model, a.effort, a.seconds]))
            .collect();
        fs::remove_dir_all(&runs).unwrap();
        assert_eq!(
            advisors,
            [
                json!(["codex", "ok", "gpt-5.6-sol", "high", 48]),
                json!(["glm", "failed", null, null, 9]),
                json!(["vibe", "running", null, null, null]),
            ]
        );
    }

    #[test]
    fn an_advice_run_belongs_to_the_subagent_that_launched_it() {
        let root =
            std::env::temp_dir().join(format!("trame-asking-{}", uuid::Uuid::new_v4().simple()));
        let run = root.join("runs/run1");
        let subagents = root.join("projects/-repo/s1/subagents");
        for d in [&run, &subagents] {
            fs::create_dir_all(d).unwrap();
        }
        let question = "Review the sidebar's grouping code for regressions.\nBe brief.";
        fs::write(run.join("question.md"), question).unwrap();
        fs::write(run.join("session.txt"), "s1").unwrap();
        let launch = |command: &str, ago: i64| {
            let at = chrono::Utc::now() - chrono::Duration::seconds(ago);
            json!({"type":"assistant","timestamp":at.to_rfc3339(),"message":{"content":[
                {"type":"tool_use","name":"Bash","input":{"command":command}}]}})
            .to_string()
        };
        let ask = format!(
            "Q=\"$(cat <<'Q'\n{question}\nQ\n)\"\n~/skills/advices/scripts/advices.sh \"$Q\""
        );
        let write = |id: &str, line: String| {
            fs::write(subagents.join(format!("agent-{id}.jsonl")), line).unwrap();
        };
        write(
            "other",
            launch("advices.sh 'Another question asked at that very time'", 2),
        );
        write("before", launch(&ask, 600));
        write("reader", launch("cat runs/run1/question.md", 1));
        let asker =
            || super::asking_subagent(&root.join("projects"), &advice_runs(&root.join("runs"))[0]);
        assert_eq!(asker(), None, "the main agent asked");
        write("asker", launch(&ask, 3));
        let waiting = fs::File::options()
            .write(true)
            .open(subagents.join("agent-asker.jsonl"))
            .unwrap();
        waiting
            .set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(3))
            .unwrap();
        assert_eq!(asker().as_deref(), Some("asker"));
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn advice_question_drops_the_no_tools_preamble() {
        for (question, shown) in [
            (
                "Do not use any tools (no file reads, no commands): all is in the context. Is it safe?\n",
                "Is it safe?",
            ),
            ("Do not use any tools.\nIs it safe?", "Is it safe?"),
            (
                "Is it safe? Do not use any tools.",
                "Is it safe? Do not use any tools.",
            ),
        ] {
            assert_eq!(strip_preamble(question), shown, "{question}");
        }
    }

    #[test]
    fn codex_worker_options_come_from_its_command_line() {
        for (args, expected) in [
            (
                &[
                    "-m",
                    "gpt-5.6-sol",
                    "-c",
                    "model_reasoning_effort=\"high\"",
                    "--sandbox",
                    "workspace-write",
                    "--json",
                    "Port the fixtures",
                ][..],
                json!([
                    "gpt-5.6-sol",
                    "high",
                    "workspace-write",
                    "Port the fixtures",
                    [
                        "-m gpt-5.6-sol",
                        "-c model_reasoning_effort=\"high\"",
                        "--sandbox workspace-write",
                        "--json"
                    ]
                ]),
            ),
            (
                &["--full-auto", "-C", "/repo", "-"][..], // the prompt on stdin
                json!([
                    null,
                    null,
                    "workspace-write",
                    null,
                    ["--full-auto", "-C /repo", "-"]
                ]),
            ),
            (
                &["--yolo", "fix it", "--json"][..],
                json!([null, null, "none", "fix it", ["--yolo", "--json"]]),
            ),
        ] {
            let args: Vec<String> = args.iter().map(|a| (*a).to_owned()).collect();
            let w = codex_options(&args);
            assert_eq!(
                json!([w.model, w.effort, w.sandbox, w.prompt, w.flags]),
                expected,
                "{args:?}"
            );
        }
    }

    #[test]
    fn subagent_detail_reads_its_meta_and_transcript() {
        let projects =
            std::env::temp_dir().join(format!("trame-subagents-{}", uuid::Uuid::new_v4().simple()));
        let dir = projects.join("-repo/s1/subagents");
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("agent-a1.meta.json"),
            json!({"agentType":"Explore","model":"sonnet","effort":"high","requestShape":"background","spawnDepth":1}).to_string(),
        )
        .unwrap();
        let call = |name: &str, input: Value, usage: Value| {
            json!({"type":"assistant","message":{"model":"claude-sonnet-5-5","usage":usage,
                "content":[{"type":"tool_use","name":name,"input":input}]}})
            .to_string()
        };
        let lines = [
            json!({"type":"user","message":{"content":"Find the audit writers."}}).to_string(),
            call(
                "Read",
                json!({"file_path":"src/a.rs"}),
                json!({"input_tokens":10,"cache_read_input_tokens":90,"output_tokens":5}),
            ),
            json!({"type":"user","message":{"content":[{"type":"tool_result"}]}}).to_string(),
            call(
                "Read",
                json!({"file_path":"src/b.rs"}),
                json!({"output_tokens":5}),
            ),
            json!({"type":"user","message":{"content":[{"type":"tool_result"}]}}).to_string(),
            call(
                "Grep",
                json!({"pattern":"audit_event","path":"src/reports"}),
                json!({"input_tokens":200,"output_tokens":7}),
            ),
        ];
        fs::write(dir.join("agent-a1.jsonl"), lines.join("\n")).unwrap();
        let d = subagent_detail(&projects, "s1", "a1").unwrap();
        let outside = subagent_detail(&projects, "../s1", "a1");
        // a fork the agent started: no model asked, and no time on its transcript's first entry
        fs::write(
            dir.join("agent-f1.meta.json"),
            json!({"agentType":"fork","isFork":true,"model":"inherit","description":"Check the export"}).to_string(),
        )
        .unwrap();
        fs::write(
            dir.join("agent-f1.jsonl"),
            "{\"type\":\"fork-context-ref\"}\n{\"type\":\"assistant\",\"timestamp\":\"2026-12-22T15:00:00.000Z\"}\n",
        )
        .unwrap();
        let listed = subagents(&projects, &["s1".to_owned()]);
        fs::remove_dir_all(&projects).unwrap();
        assert_eq!(
            json!(d),
            json!({"prompt":"Find the audit writers.","model":"sonnet","resolved":"claude-sonnet-5-5","effort":"high",
                   "background":true,"depth":1,"tools":[["Read",2],["Grep",1]],
                   "now":"Grep(\"audit_event\", src/reports)","context":200,"output":17})
        );
        assert_eq!(outside, None);
        let fork = listed.iter().find(|a| a.id == "f1").unwrap();
        assert_eq!(
            json!([fork.kind, fork.model, fork.started_at]),
            json!(["fork", null, 1_797_951_600_000_u64])
        );
    }

    #[test]
    fn a_new_codex_is_matched_to_the_session_it_started() {
        use chrono::{Local, TimeZone};
        let dir =
            std::env::temp_dir().join(format!("trame-codex-{}", uuid::Uuid::new_v4().simple()));
        let start = Local.with_ymd_and_hms(2026, 12, 16, 10, 54, 49).unwrap();
        let day = dir.join(start.format("%Y/%m/%d").to_string());
        fs::create_dir_all(&day).unwrap();
        let cwd = Path::new("/w/sre-config");
        let rollout = |secs: i64, id: &str, source: Value, cwd: &str, parent: Option<&str>| {
            let at = start + chrono::Duration::seconds(secs);
            let meta = json!({"type":"session_meta","payload":{"id":id,"cwd":cwd,"source":source,"forked_from_id":parent}});
            fs::write(
                day.join(format!(
                    "rollout-{}-{id}.jsonl",
                    at.format("%Y-%m-%dT%H-%M-%S")
                )),
                format!("{meta}\n"),
            )
            .unwrap();
        };
        let started = u64::try_from(start.timestamp_millis()).unwrap();
        rollout(-30, "before", json!("cli"), "/w/sre-config", None);
        rollout(
            1,
            "reviewer",
            json!({"subagent":{"other":"guardian"}}),
            "/w/sre-config",
            None,
        );
        rollout(2, "elsewhere", json!("cli"), "/w/other", None);
        assert_eq!(super::codex_started_session(&dir, started, cwd, None), None);
        rollout(3, "mine", json!("cli"), "/w/sre-config", None);
        rollout(8, "unrelated", json!("cli"), "/w/sre-config", Some("other"));
        assert_eq!(
            super::codex_started_session(&dir, started, cwd, Some("mine")),
            None
        );
        // a fork matches by parent, even in another folder
        rollout(9, "later", json!("cli"), "/w/sre-config-wt", Some("mine"));
        assert_eq!(
            super::codex_started_session(&dir, started, cwd, Some("mine")).as_deref(),
            Some("later")
        );
        assert_eq!(
            super::codex_started_session(&dir, started, cwd, None).as_deref(),
            Some("mine")
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_rollout_that_arrived_days_later_is_found_by_its_id() {
        let id = "019ec628-759e-7000-a630-818b24e182d0";
        let dir = std::env::temp_dir().join(format!("trame-codex-{}", uuid::Uuid::new_v4()));
        let name = format!("rollout-2026-06-14T10-00-00-{id}.jsonl");
        let placed = crate::imports::codex_place(&dir, id, &name);
        fs::create_dir_all(placed.parent().unwrap()).unwrap();
        fs::write(&placed, "").unwrap();
        let found = super::codex_rollout(&dir, id);
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(found, Some(placed));
    }

    #[test]
    fn codex_follow_ups_use_the_last_completed_turn_in_this_rollout() {
        let id = "019ec628-759e-7000-a630-818b24e182d0";
        let dir = std::env::temp_dir().join(format!("trame-codex-{}", uuid::Uuid::new_v4()));
        let date = chrono::DateTime::from_timestamp_millis(0x019e_c628_759e)
            .unwrap()
            .with_timezone(&chrono::Local);
        let day = dir.join(date.format("%Y/%m/%d").to_string());
        fs::create_dir_all(&day).unwrap();
        let event = |payload: Value| json!({"type":"event_msg","payload":payload}).to_string();
        let complete =
            |reply: &str| event(json!({"type":"task_complete","last_agent_message":reply}));
        // a turn writing more than any tail would hold still reads as running, its earlier turns kept
        let output = event(json!({"type":"exec_command_end","stdout":"x".repeat(1 << 20)}));
        let rollout = day.join(format!(
            "rollout-{}-{id}.jsonl",
            date.format("%Y-%m-%dT%H-%M-%S")
        ));
        let lines = [
            complete("Follow-ups:\n- Check the docs\n- Test it"),
            complete("Follow-ups:\n- Test it"),
            event(json!({"type":"task_started"})),
            event(json!({"type":"agent_message","message":"Follow-ups: none"})),
            output,
        ];
        fs::write(&rollout, lines.join("\n") + "\n").unwrap();
        let mut session = AgentSession::default();
        super::codex_follow_ups(
            &super::codex_markers(&dir, id).unwrap().0,
            &mut session,
            false,
        );
        assert!(session.busy);
        assert_eq!(session.follow_ups, Some(vec!["Test it".to_owned()]));
        assert_eq!(session.follow_ups_done, ["Check the docs"]);
        // the next poll reads only what was appended, a half-written line once it is whole
        let done = complete("Follow-ups: none");
        let (head, rest) = done.split_at(10);
        let append = |text: &str| {
            use std::io::Write;
            fs::OpenOptions::new()
                .append(true)
                .open(&rollout)
                .unwrap()
                .write_all(text.as_bytes())
                .unwrap();
        };
        append(head);
        super::codex_follow_ups(
            &super::codex_markers(&dir, id).unwrap().0,
            &mut session,
            false,
        );
        assert!(session.busy);
        append(&format!("{rest}\n"));
        super::codex_follow_ups(
            &super::codex_markers(&dir, id).unwrap().0,
            &mut session,
            false,
        );
        fs::remove_dir_all(&dir).unwrap();
        assert!(!session.busy && session.done);
        assert_eq!(session.follow_ups_done, ["Test it"]);
    }

    #[test]
    fn a_codex_question_waits_until_it_is_answered() {
        let item = |payload: Value| json!({"type":"response_item","payload":payload});
        let ask = |name: &str| {
            let args =
                json!({"questions":[{"title":"Merge after CI?","options":["Merge","Leave open"]}]});
            item(
                json!({"type":"function_call","name":name,"call_id":"call_7","arguments":args.to_string()}),
            )
        };
        let ack = item(
            json!({"type":"function_call_output","call_id":"call_7","output":"{\"accepted\":true}"}),
        );
        let reply = item(
            json!({"type":"message","role":"user","content":[{"type":"input_text",
            "text":"<send_user_message_question_reply>\n[{\"answer\":\"Merge\",\"questionItemId\":\"[\\\"request_user_input_async\\\",\\\"call_7\\\"]\"}]"}]}),
        );
        let ended = json!({"type":"event_msg","payload":{"type":"task_complete"}});
        let other = item(
            json!({"type":"function_call","name":"shell","call_id":"call_8","arguments":"{}"}),
        );
        for (events, waiting) in [
            // an async question's output is only an ack: your reply names its call
            (
                vec![ask("request_user_input_async"), ack.clone()],
                Some("Merge after CI?"),
            ),
            (
                vec![ask("request_user_input_async"), ack.clone(), reply],
                None,
            ),
            (vec![ask("request_user_input"), ack], None),
            (vec![ask("request_user_input")], Some("Merge after CI?")),
            (vec![other], None),
            // unanswered when its turn ends
            (vec![ask("request_user_input_async"), ended], None),
        ] {
            let mut markers = super::CodexMarkers::default();
            for e in &events {
                markers.line((e.to_string() + "\n").as_bytes());
            }
            assert_eq!(
                markers.asked.last().map(|q| q.text.as_str()),
                waiting,
                "{events:?}"
            );
        }
    }

    #[test]
    fn a_vibe_run_finds_the_session_its_app_server_locks() {
        let id = "985c566e-1fd1-555b-2580-79ae6754e608";
        let dir = std::env::temp_dir().join(format!("trame-vibe-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("active")).unwrap();
        fs::create_dir_all(dir.join("unified").join(id)).unwrap();
        fs::write(
            dir.join("active").join(format!("{id}.lock.json")),
            json!({"process_id": 122, "session_id": id}).to_string(),
        )
        .unwrap();
        fs::write(
            dir.join("unified").join(id).join("meta.json"),
            json!({"session_id": id, "title": " Checkout redesign "}).to_string(),
        )
        .unwrap();
        let vibe = proc(121, 120, "vibe", &[]);
        let run = super::vibe_command(&vibe).unwrap();
        let mine = vibe_live_session(Some(&dir), &vibe, run, &[122]);
        let other = vibe_live_session(Some(&dir), &vibe, run, &[123]);
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(
            (mine.id.as_str(), mine.name.as_deref()),
            (id, Some("Checkout redesign"))
        );
        assert_eq!(other.id, "vibe-121");
    }

    #[test]
    fn agents_running_in_shells_map_to_their_terminal() {
        let parent = "019ec628-759e-7000-a630-818b24e182d0";
        let all = [
            proc(10, 1, "zsh", &[]),
            proc(11, 10, "claude", &["--resume", "c-1"]),
            // its `/fork`: a daemon below it runs the forked session
            proc(
                12,
                11,
                "claude",
                &["daemon", "run", "--origin", "transient"],
            ),
            proc(13, 12, "2.1.332", &["bg-spare"]),
            // a script it ran started headless Codex workers
            proc(14, 11, "zsh", &["-c", "run-worker.sh"]),
            proc(15, 14, "codex", &["exec", "-m", "gpt-6.2-astra", "-c"]),
            proc(16, 15, "codex-linux-sandbox", &["--sandbox-policy-cwd"]),
            proc(20, 1, "zsh", &["-l", "-i", "-c", "codex"]),
            proc(
                21,
                20,
                "node",
                &["/usr/lib/node_modules/codex", "resume", "x-2"],
            ),
            proc(30, 1, "zsh", &[]),
            proc(31, 30, "git", &["resume", "nope"]),
            proc(40, 1, "claude", &[]), // outside any Trame shell
            proc(50, 1, "zsh", &[]),
            proc(
                51,
                50,
                "agy",
                &["--conversation=74a67752-48a8-4e2b-a787-19ad98d013a8"],
            ),
            proc(52, 50, "agy", &["--hub", "--hub-port=1234"]),
            proc(60, 1, "zsh", &[]),
            proc(61, 60, "agy", &["agy"]),
            proc(70, 1, "zsh", &[]),
            proc(71, 70, "agy", &["agy"]),
            // a new Codex session, found by its session file, or not yet; its daemon is no agent
            proc(80, 1, "zsh", &[]),
            proc(81, 80, "codex", &[]),
            proc(90, 1, "zsh", &[]),
            proc(91, 90, "node", &["/usr/bin/codex", "-m", "gpt-6"]),
            proc(92, 90, "codex", &["app-server", "daemon"]),
            proc(100, 1, "zsh", &["-l", "-i", "-c", "codex"]),
            proc(101, 100, "codex", &["fork", parent, "--", "Follow up"]),
            // a resumed Vibe run, a fresh one not yet written, and a headless one (no agent)
            proc(110, 1, "zsh", &[]),
            proc(
                111,
                110,
                "vibe",
                &["--resume", "9f34c311-f1f9-2f7c-d376-e46025e035fc"],
            ),
            proc(120, 1, "zsh", &[]),
            proc(121, 120, "vibe", &["--resume"]),
            proc(130, 1, "zsh", &[]),
            proc(131, 130, "vibe", &["-p", "check"]),
            // pi runs under node with its title set to "pi"
            proc(140, 1, "zsh", &[]),
            proc(141, 140, "node", &["pi"]),
        ];
        let agy_id = "74a67752-48a8-4e2b-a787-19ad98d013a8";
        let agy_fresh = "3420149f-3b9f-48a4-9c71-8cba238b26bc";
        let shells = [
            ("t1".into(), 10),
            ("t2".into(), 20),
            ("t3".into(), 30),
            ("t4".into(), 50),
            ("t5".into(), 60),
            ("t6".into(), 70),
            ("t7".into(), 80),
            ("t8".into(), 90),
            ("t9".into(), 100),
            ("t10".into(), 110),
            ("t11".into(), 120),
            ("t12".into(), 130),
            ("t13".into(), 140),
        ];
        let claude = |id: &str| AgentSession {
            id: id.into(),
            name: Some("test".into()),
            named: true,
            busy: true,
            waiting: None,
            started_at: Some(1),
            updated_at: Some(2),
            done: false,
            follow_ups: None,
            follow_ups_done: Vec::new(),
            model: None,
            account: None,
            context: None,
            job: None,
        };
        let session = |p: &Process| match p.pid {
            11 => Some(claude("c-1")),
            13 => Some(claude("c-fork")),
            40 => Some(claude("c-out")),
            _ => None,
        };
        let agy = |pid, arg_id: Option<&str>| {
            let id = arg_id
                .map(str::to_owned)
                .or_else(|| (pid == 61).then(|| agy_fresh.to_owned()))
                .unwrap_or_else(|| format!("agy-{pid}"));
            AgentSession {
                id,
                name: None,
                named: false,
                busy: false,
                waiting: None,
                started_at: None,
                updated_at: None,
                done: false,
                follow_ups: None,
                follow_ups_done: Vec::new(),
                model: None,
                account: None,
                context: None,
                job: None,
            }
        };
        assert_eq!(
            json!(running_agents(
                &all,
                &shells,
                session,
                agy,
                |p, from| match (p.pid, from) {
                    (81, None) => Some("x-new".to_owned()),
                    (101, Some(id)) if id == parent => Some("x-child".to_owned()),
                    _ => None,
                },
                |id| (id == "x-new").then(|| "compliance-review".to_owned()),
                |p, run, children| vibe_live_session(None, p, run, children),
                |p, all| super::pi_live_session(None, p, all)
            )),
            json!([
                {"term":"t1","agent":"claude","id":"c-1","name":"test","named":true,"busy":true,"waiting":null,"started_at":1,"updated_at":2,"done":false,"follow_ups":null,
                 // the agent and every process below it: its fork daemon, scripts and workers (pids 11 to 16)
                 "rss":81000,
                 "workers":[{"pid":15,"agent":"codex","model":"gpt-6.2-astra","cwd":null,"effort":null,"sandbox":null,
                             "flags":["-m gpt-6.2-astra","-c"],"prompt":null,"started_at":null,"rss":15000}]},
                {"term":"t2","agent":"codex","id":"x-2","name":null,"named":false,"busy":false,"waiting":null,"started_at":null,"updated_at":null,"done":false,"follow_ups":null,"rss":21000},
                {"term":"t4","agent":"agy","id":agy_id,"name":null,"named":false,"busy":false,"waiting":null,"started_at":null,"updated_at":null,"done":false,"follow_ups":null,"rss":51000},
                {"term":"t5","agent":"agy","id":agy_fresh,"name":null,"named":false,"busy":false,"waiting":null,"started_at":null,"updated_at":null,"done":false,"follow_ups":null,"rss":61000},
                {"term":"t6","agent":"agy","id":"agy-71","name":null,"named":false,"busy":false,"waiting":null,"started_at":null,"updated_at":null,"done":false,"follow_ups":null,"rss":71000},
                {"term":"t7","agent":"codex","id":"x-new","name":"compliance-review","named":true,"busy":false,"waiting":null,"started_at":null,"updated_at":null,"done":false,"follow_ups":null,"rss":81000},
                {"term":"t8","agent":"codex","id":"codex-91","name":null,"named":false,"busy":false,"waiting":null,"started_at":null,"updated_at":null,"done":false,"follow_ups":null,"rss":91000},
                {"term":"t9","agent":"codex","id":"x-child","name":null,"named":false,"busy":false,"waiting":null,"started_at":null,"updated_at":null,"done":false,"follow_ups":null,"rss":101_000},
                // a resumed Vibe run keeps the id its command line names; a fresh one is found by its folder
                // once written, and a headless run is no agent
                {"term":"t10","agent":"vibe","id":"9f34c311-f1f9-2f7c-d376-e46025e035fc","name":null,"named":false,"busy":false,"waiting":null,"started_at":null,"updated_at":null,"done":false,"follow_ups":null,"rss":111_000},
                {"term":"t11","agent":"vibe","id":"vibe-121","name":null,"named":false,"busy":false,"waiting":null,"started_at":null,"updated_at":null,"done":false,"follow_ups":null,"rss":121_000},
                {"term":"t13","agent":"pi","id":"pi-141","name":null,"named":false,"busy":false,"waiting":null,"started_at":null,"updated_at":null,"done":false,"follow_ups":null,"rss":141_000},
            ])
        );
        // pi's state comes from its session's last message
        let line = |v: Value| v.to_string();
        let start = [
            line(json!({"type":"session","id":"s"})),
            line(json!({"type":"model_change","modelId":"glm-5.3"})),
            line(json!({"type":"session_info","name":"triage"})),
        ];
        for (last, busy, model) in [
            (json!({"role":"user","content":[]}), true, "glm-5.3"),
            (
                json!({"role":"assistant","stopReason":"toolUse","model":"glm-5.4"}),
                true,
                "glm-5.4",
            ),
            (json!({"role":"toolResult","content":[]}), true, "glm-5.3"),
            (
                json!({"role":"assistant","stopReason":"stop","model":"glm-5.4"}),
                false,
                "glm-5.4",
            ),
            (
                json!({"role":"assistant","stopReason":"aborted","model":"glm-5.4"}),
                false,
                "glm-5.4",
            ),
        ] {
            let tail = [
                &start[..],
                &[line(json!({"type":"message","message":last}))],
            ]
            .concat()
            .join("\n");
            assert_eq!(
                super::pi_state(&tail),
                (busy, Some(model.to_owned()), Some("triage".to_owned())),
                "{last}"
            );
        }
        assert_eq!(
            super::pi_session_dir(Path::new("/a"), Path::new("/home/u/Projects/x")),
            Path::new("/a/sessions/--home-u-Projects-x--")
        );
        // pi's session file: its own new one, not the next pi's in the folder; a resumed one; the one --session names
        let file = |created: u64, modified: u64, id: &str| super::PiFile {
            created,
            modified,
            id: id.into(),
            path: std::path::PathBuf::from(format!("/s/{created}_{id}.jsonl")),
        };
        let files = [
            file(1_000_000, 1_100_000, "first"),
            file(1_060_500, 1_100_000, "second"),
            file(500_000, 1_150_000, "resumed"),
            file(400_000, 450_000, "old"),
        ];
        let pick =
            |start, next, arg| super::pi_pick(&files, start, next, arg).map(|f| f.id.as_str());
        for (start, next, arg, want) in [
            (999_500, Some(1_060_000), None, Some("first")),
            (1_060_000, None, None, Some("second")),
            // a /new later in the same run is its newest
            (999_500, None, None, Some("second")),
            (1_140_000, None, None, Some("resumed")),
            (1_300_000, None, None, None),
            (1_300_000, None, Some("old"), Some("old")),
        ] {
            assert_eq!(
                pick(start, next, arg),
                want,
                "start {start} next {next:?} {arg:?}"
            );
        }
        // agy_live_session still reports a fresh agy process before any conversation file exists
        let fresh = super::agy_live_session(None, 999_999, None);
        assert_eq!(fresh.id, "agy-999999");
        assert_eq!(
            agy_id_from_path(&format!(
                "/u/.gemini/antigravity-cli/presence/{agy_id}.lock"
            )),
            Some(agy_id)
        );
        assert_eq!(
            agy_id_from_path(&format!(
                "/u/.gemini/antigravity-cli/conversations/{agy_id}.db"
            )),
            Some(agy_id)
        );
        assert_eq!(agy_id_from_path("/u/presence/not-a-uuid.lock"), None);
    }

    #[test]
    fn last_model_is_the_latest_real_reply() {
        let line =
            |kind: &str, model: &str| json!({"type":kind,"message":{"model":model}}).to_string();
        let tail = [
            line("assistant", "claude-sonnet-5-5"),
            line("assistant", "claude-opus-5-5"),
            line("assistant", "<synthetic>"),
            line("user", "x"),
            "{\"partial".to_owned(), // a line cut by the tail read
        ]
        .join("\n");
        assert_eq!(last_model(&tail).as_deref(), Some("claude-opus-5-5"));
        assert_eq!(last_model(""), None);
    }

    #[test]
    fn last_context_is_the_latest_replys_whole_prompt() {
        let reply =
            |usage: Value| json!({"type":"assistant","message":{"usage":usage}}).to_string();
        let tail = [
            reply(json!({"input_tokens":5,"cache_read_input_tokens":1000,"output_tokens":9})),
            reply(json!({"input_tokens":12,"cache_read_input_tokens":18000,"cache_creation_input_tokens":900})),
            json!({"type":"user","message":{"content":"next"}}).to_string(),
        ]
        .join("\n");
        assert_eq!(last_context(&tail), Some(18_912));
        assert_eq!(last_context(&reply(json!({}))), None);
    }

    #[test]
    fn move_in_finds_only_the_same_claude_outside_trame() {
        let id = "6f0a2c1e-0000-4000-8000-0000000000aa";
        let all = [
            proc(10, 1, "konsole", &[]),
            proc(11, 10, "zsh", &[]),
            proc(
                12,
                11,
                "2.1.328",
                &["/home/u/.local/share/claude/versions/2.1.328"],
            ),
            proc(20, 1, "zsh", &[]), // a Trame shell
            proc(
                21,
                20,
                "2.1.328",
                &["/home/u/.local/share/claude/versions/2.1.328"],
            ),
        ];
        let file = |pid: u32, extra: Value| {
            let mut f = json!({"pid":pid,"sessionId":id,"kind":"interactive","entrypoint":"cli",
                               "procStart":"500","cwd":"/repo","status":"idle"});
            f.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            f
        };
        let started = |_| Some("500".to_owned());
        let found = |f: Value| find_outside(&[f], id, &all, &[20], started);
        assert_eq!(
            found(file(12, json!({"status":"busy"}))),
            Ok(Outside {
                pid: 12,
                cwd: Some("/repo".into()),
                busy: true
            })
        );
        for (f, err) in [
            (file(21, json!({})), "in_trame"),
            (file(12, json!({"procStart":"499"})), "not_running"), // pid reused by another process
            (file(13, json!({})), "not_running"),
            (file(12, json!({"kind":"bg"})), "not_running"),
            (file(12, json!({"entrypoint":"sdk-cli"})), "not_running"),
            (file(12, json!({"sessionId":"other"})), "not_running"),
        ] {
            assert_eq!(found(f.clone()), Err(err), "{f}");
        }
    }

    #[test]
    fn a_relaunch_shows_the_screen_each_agent_left() {
        use std::os::unix::fs::PermissionsExt as _;
        let root =
            std::env::temp_dir().join(format!("trame-screens-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&root).unwrap();
        let session = "b4a1e2c3-5d6e-4f70-8a9b-0c1d2e3f4a5b";
        let agents = ["claude", "codex", "agy", "vibe", "pi"];
        let shells: Vec<_> = agents
            .iter()
            .map(|kind| {
                let mut agent = json!({"kind": kind, "session": session});
                if matches!(*kind, "codex" | "pi") {
                    agent["osc"] = json!({"argv": [kind, session], "cwd": "/", "pid": 7});
                }
                let term = super::spawn(None, "/", None, kind, None, None).unwrap();
                term.push(format!("{kind}'s last answer").as_bytes());
                // its exit notice and the shell prompt come after the frozen screen
                term.mark_asleep(Some(1));
                term.push(b"exit notice");
                Saved {
                    id: term.id.clone(),
                    title: (*kind).into(),
                    cwd: "/".into(),
                    card: None,
                    project: None,
                    agent: serde_json::from_value(agent).unwrap(),
                }
            })
            .collect();
        let relaunch = || {
            for shell in &shells {
                super::kill(&shell.id);
            }
            fs::write(
                super::saved_file(&root),
                serde_json::to_vec(&shells).unwrap(),
            )
            .unwrap();
            assert_eq!(super::restore(&root), agents.len());
        };
        super::screens::save(&root, &shells, true);
        // twice: a tab left asleep keeps its screen over the next launch too
        for _ in 0..2 {
            relaunch();
            for (shell, kind) in shells.iter().zip(agents) {
                let shown = super::get(&shell.id).unwrap().attach(None);
                let at = usize::try_from(shown.sleep.unwrap().at).unwrap();
                let screen = String::from_utf8_lossy(&shown.replay[..at]).into_owned();
                assert!(
                    screen.ends_with(&format!("{kind}'s last answer")),
                    "{screen}"
                );
                assert!(shown.replay[at..].starts_with(super::PROGRAM_MODES_OFF));
            }
            super::screens::save(&root, &shells, true);
        }
        let folder = root.join("term-screens");
        let file = folder.join(format!("{}.out", shells[0].id));
        let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!((mode(&folder), mode(&file)), (0o700, 0o600));
        // an agent that ended, or a closed tab, leaves nothing behind
        super::screens::save(&root, &shells[1..], true);
        assert!(!file.exists());
        assert_eq!(fs::read_dir(&folder).unwrap().count(), agents.len() - 1);
        for shell in &shells {
            super::kill(&shell.id);
        }
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn mark_end_finds_the_resume_mark_even_split_across_reads() {
        let mark = String::from_utf8_lossy(super::RESUME_MARK).into_owned();
        // (output so far, bytes just read, expected offset past the mark)
        for (data, fresh, want) in [
            (format!("prompt{mark}agent"), 15, Some(21)),
            (format!("prompt{mark}"), 3, Some(21)),
            (format!("prompt{mark}"), 17, Some(21)),
            ("prompt \\033]7579;resumed".to_owned(), 10, None),
            (format!("{mark}old"), 3, None),
        ] {
            let bytes: std::collections::VecDeque<u8> = data.bytes().collect();
            let end = 100 + bytes.len() as u64;
            let got = super::mark_end(&bytes, end, fresh).map(|at| at - 100);
            assert_eq!(got, want, "{data:?} with {fresh} fresh");
        }
    }

    #[test]
    fn relink_keeps_what_the_patch_leaves_out() {
        let (card, project) = (
            "0b9c7c43-5d5f-4a51-9d0e-5c1b2a3d4e5f",
            "7f0e1c2d-3b4a-4c5d-8e9f-0a1b2c3d4e5f",
        );
        let t = super::spawn(None, "/", None, "t", Some(card.into()), None).unwrap();
        let ids = |t: &super::Term| {
            (
                t.card.lock().unwrap().clone(),
                t.project.lock().unwrap().clone(),
            )
        };
        for (body, ok, want) in [
            (
                json!({"project": project}),
                true,
                (Some(card), Some(project)),
            ),
            (json!({"card": null}), true, (None, Some(project))),
            (
                json!({"card": card, "project": "../x"}),
                false,
                (None, Some(project)),
            ),
            (json!({"project": null}), true, (None, None)),
        ] {
            assert_eq!(super::relink(&t, &body).is_ok(), ok, "{body}");
            assert_eq!(
                ids(&t),
                (want.0.map(Into::into), want.1.map(Into::into)),
                "{body}"
            );
        }
        t.signal(libc::SIGKILL);
    }

    #[test]
    fn card_id_accepts_only_null_or_a_uuid() {
        let id = "0b9c7c43-5d5f-4a51-9d0e-5c1b2a3d4e5f";
        for (value, expected) in [
            (Value::Null, Ok(None)),
            (json!(id), Ok(Some(id.to_owned()))),
            (json!(""), Err(())),
            (json!("../etc"), Err(())),
            (json!(42), Err(())),
        ] {
            assert_eq!(card_id(&value), expected, "{value}");
        }
    }

    #[test]
    fn usage_rows_keep_the_tool_windows() {
        for (out, want) in [
            (
                json!([{"tool":"codex","name":"weekly","used":7.0,"resets_at":1,"extra":true}]),
                json!([{"tool":"codex","name":"weekly","used":7.0,"resets_at":1}]),
            ),
            (
                json!([{"tool":"claude","used":"50"}, {"name":"weekly","used":3}]),
                json!([]),
            ),
            (json!({"error":"offline"}), json!([])),
        ] {
            assert_eq!(usage_rows(&out), want);
        }
    }

    #[test]
    fn reply_text_mid_turn_is_the_previous_turns_reply() {
        let line = |v: Value| v.to_string();
        let said = |t: &str| {
            line(json!({"type":"assistant","message":{"content":[{"type":"text","text":t}]}}))
        };
        let tail = [
            said("Follow-ups:\n- push"),
            line(json!({"type":"user","message":{"content":"start the follow-ups"}})),
            line(json!({"type":"user","isMeta":true,"message":{"content":"<system note>"}})),
            said("Starting."),
            line(json!({"type":"user","message":{"content":[{"type":"tool_result","content":"ok"}]}})),
        ]
        .join("\n");
        assert_eq!(reply_text(&tail, false, 0).as_deref(), Some("Starting."));
        assert_eq!(
            reply_text(&tail, true, 0).as_deref(),
            Some("Follow-ups:\n- push")
        );
        assert_eq!(
            reply_text(&tail, false, 1).as_deref(),
            Some("Follow-ups:\n- push")
        );
        assert_eq!(reply_text(&tail, true, 1), None);
    }

    #[test]
    fn reply_follow_ups_lists_the_ones_the_last_reply_dropped() {
        let dir = std::env::temp_dir().join(format!(
            "trame-follow-ups-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let line = |v: Value| v.to_string();
        let said = |t: &str| {
            line(json!({"type":"assistant","message":{"content":[{"type":"text","text":t}]}}))
        };
        let asked = |t: &str| line(json!({"type":"user","message":{"content":t}}));
        let transcript = [
            said("Follow-ups:\n- Push `feat/x`.\n- tag v1\n- check CI"),
            asked("do the follow ups"),
            said("Working."),
            line(json!({"type":"user","message":{"content":[{"type":"tool_result","content":"ok"}]}})),
            said("Pushed and tagged.\n\nFollow-ups:\n- push feat/x\n- watch the release"),
        ]
        .join("\n");
        fs::create_dir_all(dir.join("projects/p")).unwrap();
        fs::write(dir.join("projects/p/s1.jsonl"), transcript).unwrap();
        // "Push `feat/x`." is still listed, reworded; "tag v1" and "check CI" are gone
        assert_eq!(
            reply_follow_ups(&dir, "s1", false),
            (
                Some(vec![
                    "push feat/x".to_owned(),
                    "watch the release".to_owned()
                ]),
                vec!["tag v1".to_owned(), "check CI".to_owned()]
            )
        );
        // mid-turn, the list on show is the earlier reply's, with nothing before it
        assert_eq!(reply_follow_ups(&dir, "s1", true).1, Vec::<String>::new());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn follow_ups_reads_the_last_list() {
        for (text, items) in [
            ("Done.\n\nFollow-ups: none.", Some(vec![])),
            ("Follow-ups (on the card): none", Some(vec![])),
            ("Follow-ups:\n- none", Some(vec![])),
            (
                "Follow-ups:\n- check #356 in the desktop app",
                Some(vec!["check #356 in the desktop app"]),
            ),
            (
                "Follow-ups:\n\n- one\n  - nested\n* [ ] two\n3. three\n\nBye.",
                Some(vec!["one", "two", "three"]),
            ),
            ("Follow-ups: push the branch", Some(vec!["push the branch"])),
            (
                "Follow-ups: none\n\nNext topic.\n\nFollow-ups:\n- push\n- tag",
                Some(vec!["push", "tag"]),
            ),
            ("All set, nothing left.", None),
        ] {
            let items = items.map(|v| v.into_iter().map(str::to_owned).collect::<Vec<_>>());
            assert_eq!(follow_ups(text), items, "{text}");
        }
    }

    #[test]
    fn a_claude_session_is_named_unless_its_name_comes_from_the_folder() {
        for (source, named) in [
            (json!("user"), true),
            (json!("auto"), true),
            (json!("derived"), false),
            (json!(null), false),
        ] {
            let file = json!({"sessionId":"s","status":"idle","name":"api-9d","nameSource":source});
            assert_eq!(parse_claude_session(&file).unwrap().named, named, "{file}");
        }
    }

    #[test]
    fn claude_session_states() {
        // Claude's own ~/.claude/sessions/<pid>.json shape
        for (file, busy, waiting) in [
            (json!({"sessionId":"s","status":"busy"}), true, None),
            (json!({"sessionId":"s","status":"idle"}), false, None),
            (
                json!({"sessionId":"s","status":"waiting","waitingFor":"permission"}),
                false,
                Some("permission"),
            ),
            (
                json!({"sessionId":"s","status":"waiting"}),
                false,
                Some("input needed"),
            ),
        ] {
            let s = parse_claude_session(&file).unwrap();
            assert_eq!((s.busy, s.waiting.as_deref()), (busy, waiting), "{file}");
        }
    }

    #[test]
    fn an_agent_that_exits_cleanly_ends_its_shell_and_a_failed_one_or_a_command_leaves_it() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!(
            "trame-agent-exit-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        let fake = dir.join("claude");
        fs::write(&fake, "#!/bin/sh\nexit \"$1\"\n").unwrap();
        fs::set_permissions(&fake, fs::Permissions::from_mode(0o755)).unwrap();
        let cwd = dir.to_string_lossy().into_owned();
        let agent = |code: u8| format!("cd {cwd} && PATH={cwd}:$PATH claude {code}");
        let clean = super::spawn(None, &cwd, Some(&agent(0)), "clean", None, None).unwrap();
        let failed = super::spawn(None, &cwd, Some(&agent(1)), "failed", None, None).unwrap();
        let command = super::spawn(None, &cwd, Some("true"), "command", None, None).unwrap();
        let plain = super::spawn(None, &cwd, None, "plain", None, None).unwrap();
        let within = |ok: &dyn Fn() -> bool| {
            (0..100).any(|_| {
                std::thread::sleep(std::time::Duration::from_millis(50));
                ok()
            })
        };
        assert!(within(&|| clean.exited()));
        assert!(within(&|| failed.task_done()));
        assert!(within(&|| command.task_done()));
        assert!(!failed.exited() && !command.exited());
        assert!(!plain.task_done());
        for t in [failed, command, plain] {
            t.signal(libc::SIGKILL);
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn only_a_plain_resume_is_already_open() {
        let id = "6f0a2c1e-0000-4000-8000-0000000000aa";
        for (command, want) in [
            (format!("claude --resume {id}"), Some(id)),
            (
                format!("cd '/a b' && CLAUDE_CONFIG_DIR=/c claude --resume {id}"),
                Some(id),
            ),
            (format!("codex resume {id}"), Some(id)),
            (format!("agy --sandbox --resume {id}"), Some(id)),
            ("claude attach 1a2b3c4d".to_owned(), Some("1a2b3c4d")),
            (format!("claude --resume {id} --fork-session"), None),
            (format!("claude --resume {id} 'go on'"), None),
            (format!("codex fork {id}"), None),
            ("claude".to_owned(), None),
        ] {
            assert_eq!(super::resumed(&command), want, "{command}");
        }
    }

    #[test]
    fn resuming_an_agent_is_not_activity() {
        let session = |status: &str, updated: u64| {
            let file =
                json!({"sessionId":"c-1","status":status,"startedAt":100_000,"updatedAt":updated});
            super::parse_claude_session(&file).unwrap()
        };
        for (status, updated, want) in [
            ("idle", 101_000, true),
            ("busy", 101_000, false),
            ("waiting", 101_000, false),
            ("idle", 160_000, false),
        ] {
            assert_eq!(
                super::untouched(&session(status, updated)),
                want,
                "{status} {updated}"
            );
        }
        // what Claude writes as it quits comes after the last message
        let tail = concat!(
            r#"{"type":"user","timestamp":"1970-01-01T00:00:01.000Z"}"#,
            "\n",
            r#"{"type":"assistant","timestamp":"1970-01-01T00:00:02.500Z"}"#,
            "\n",
            r#"{"type":"system","timestamp":"1970-01-01T00:01:00.000Z"}"#,
            "\n",
            r#"{"type":"cost-state"}"#,
            "\n",
        );
        assert_eq!(super::last_message_at(tail), Some(2_500));
    }

    #[test]
    fn saved_shells_reopen_with_their_agent_resumed() {
        let dir =
            std::env::temp_dir().join(format!("trame-reopen-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&dir).unwrap();
        let cwd = dir.to_string_lossy().into_owned();
        let (t1, s1, card) = (
            "6f0a2c1e-0000-4000-8000-000000000001",
            "6f0a2c1e-0000-4000-8000-0000000000aa",
            "6f0a2c1e-0000-4000-8000-0000000000cc",
        );
        let child = "019ec628-759e-7000-a630-818b24e182d0";
        let fork: SavedAgent = serde_json::from_value(json!({
            "kind":"codex","session":s1,
            "osc":{"pid":23,"argv":["/usr/bin/codex","resume",child]}
        }))
        .unwrap();
        assert_eq!(super::asleep_agent(t1, &fork).unwrap().session.id, child);
        // a suspended Vibe stays listed, with its Resume action
        let vibe: SavedAgent = serde_json::from_value(json!({"kind":"vibe","session":s1})).unwrap();
        assert_eq!(super::asleep_agent(t1, &vibe).unwrap().agent, "vibe");
        // an agent back from a relaunch keeps its last activity; a suspended one counts from its suspension
        for (suspended, want) in [(false, Some(5)), (true, None)] {
            let agent = json!({"kind":"claude","session":s1,"updated_at":5,"suspended":suspended});
            let agent: SavedAgent = serde_json::from_value(agent).unwrap();
            let shown = super::asleep_agent(t1, &agent).unwrap();
            assert_eq!(shown.session.updated_at, want);
        }
        let saved = |id: &str, cwd: &str, agent: Option<(&str, &str)>, card: Option<&str>| Saved {
            id: id.into(),
            title: " api ".into(),
            cwd: cwd.into(),
            card: card.map(Into::into),
            project: None,
            agent: agent.map(|(kind, session)| SavedAgent {
                kind: kind.into(),
                session: session.into(),
                name: None,
                named: false,
                suspended: false,
                updated_at: None,
                osc: None,
                agy: None,
                job: None,
            }),
        };
        let plan = reopen_plan(
            vec![
                saved(t1, &cwd, Some(("claude", s1)), Some(card)),
                saved("not-a-uuid", &cwd, Some(("codex", s1)), Some("bad")),
                saved(t1, &cwd, Some(("agy", s1)), None),
                saved(t1, &cwd, Some(("claude", "x; rm -rf ~")), None),
                saved(t1, &cwd, Some(("gemini", s1)), None),
                saved(t1, "/no/such/folder/anywhere", None, None),
            ],
            Path::new("/nonexistent-home"),
            &[],
            32,
        );
        let agent = |kind: &str| {
            Some(SavedAgent {
                kind: kind.into(),
                session: s1.into(),
                name: None,
                named: false,
                suspended: false,
                updated_at: None,
                osc: None,
                agy: None,
                job: None,
            })
        };
        let shell = |id: Option<&str>, agent: Option<SavedAgent>, card: Option<&str>| {
            (
                id.map(Into::into),
                cwd.clone(),
                agent,
                "api".to_owned(),
                card.map(Into::into),
                None,
            )
        };
        assert_eq!(
            plan,
            vec![
                shell(Some(t1), agent("claude"), Some(card)),
                shell(None, agent("codex"), None),
                shell(Some(t1), agent("agy"), None),
                shell(Some(t1), None, None),
                shell(Some(t1), None, None),
            ]
        );
        // a conversation saved in two tabs reopens in the one used last
        let twice = [(t1, None), (s1, Some(5)), (card, Some(3))].map(|(id, at)| {
            let mut tab = saved(id, &cwd, Some(("claude", s1)), None);
            tab.agent.as_mut().unwrap().updated_at = at;
            tab
        });
        let plan = reopen_plan(twice.into(), Path::new("/nonexistent-home"), &[], 32);
        let ids: Vec<_> = plan.iter().map(|p| p.0.as_deref()).collect();
        assert_eq!(ids, [Some(s1)]);
        // past the limit, every agent still comes back; only plain shells are cut
        let kinds = ["claude", "codex", "agy", "vibe"];
        let sessions: Vec<_> = (0..40).map(|_| uuid::Uuid::new_v4().to_string()).collect();
        let many = (0..40).map(|i| {
            let agent = kinds.get(i % 5).map(|k| (*k, sessions[i].as_str()));
            saved(t1, &cwd, agent, None)
        });
        let plan = reopen_plan(many.collect(), Path::new("/nonexistent-home"), &[], 4);
        let (agents, shells): (Vec<_>, Vec<_>) = plan.iter().partition(|p| p.2.is_some());
        assert_eq!((agents.len(), shells.len()), (32, 4));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn preview_serves_only_image_files() {
        let root =
            std::env::temp_dir().join(format!("trame-preview-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(root.join("shot.png")).unwrap();
        fs::write(root.join("a.png"), b"png").unwrap();
        fs::write(root.join("secret.txt"), b"key").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("secret.txt"), root.join("disguised.png")).unwrap();
        let at = |p: &str| root.join(p).to_string_lossy().into_owned();
        for (path, expected) in [
            (at("a.png"), Some(Ok(("image/png", b"png".to_vec())))),
            (
                "~/a.png".to_owned(),
                Some(Ok(("image/png", b"png".to_vec()))),
            ),
            (at("secret.txt"), Some(Err("not an image"))),
            (at("disguised.png"), Some(Err("not an image"))),
            (at("shot.png"), None), // a directory named like an image
            (at("missing.png"), None),
            ("a.png".to_owned(), Some(Err("absolute path required"))),
        ] {
            assert_eq!(preview_image(&path, Some(&root)), expected, "{path}");
        }
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn ghostty_config_maps_to_xterm_theme() {
        for (config, expected) in [
            (
                "font-family = \nfont-size = 13\nbackground = #282c34\nforeground = #ffffff\n\
                 cursor-color = \npalette = 0=#1d1f21\npalette = 9=#d54e53\npalette = 16=#000000\n",
                json!({"source":"ghostty","fontFamily":null,"fontSize":13.0,"theme":{
                    "background":"#282c34","foreground":"#ffffff","black":"#1d1f21","brightRed":"#d54e53",
                    "selectionBackground":"#ffffff","selectionForeground":"#282c34"}}),
            ),
            (
                "font-family = \"Iosevka Term\"\nfont-family = Symbols Nerd Font\nfont-size = 14.5\n\
                 background = 1e1e2e\nforeground = #CDD6F4\ncursor-color = #f5e0dc\n\
                 selection-background = #585b70\nselection-foreground = cdd6f4\npalette = 2=green\n",
                json!({"source":"ghostty","fontFamily":"Iosevka Term","fontSize":14.5,"theme":{
                    "background":"#1e1e2e","foreground":"#CDD6F4","cursor":"#f5e0dc",
                    "selectionBackground":"#585b70","selectionForeground":"#cdd6f4"}}),
            ),
            ("font-size = 13\nforeground = #ffffff\n", Value::Null),
        ] {
            assert_eq!(
                parse_ghostty(config).unwrap_or(Value::Null),
                expected,
                "{config}"
            );
        }
    }

    #[test]
    fn konsole_colors_follow_the_default_profile() {
        let root =
            std::env::temp_dir().join(format!("trame-konsole-{}", uuid::Uuid::new_v4().simple()));
        let (config, data) = (root.join("config"), root.join("data"));
        fs::create_dir_all(data.join("konsole")).unwrap();
        fs::create_dir_all(&config).unwrap();
        fs::write(
            data.join("konsole/Mine.profile"),
            "[Appearance]\nColorScheme=Mine\nFont=Hack,13\n",
        )
        .unwrap();
        fs::write(
            data.join("konsole/Gone.profile"),
            "[Appearance]\nColorScheme=Gone\n",
        )
        .unwrap();
        fs::write(
            data.join("konsole/Mine.colorscheme"),
            "[Background]\nColor=0,43,54\n[Color1]\nColor=220,50,47\n[Color1Faint]\nColor=1,1,1\n\
             [Color1Intense]\nColor=203,75,22\n[Foreground]\nColor=131,148,150\n[General]\nDescription=Mine\n",
        )
        .unwrap();
        let rc = config.join("konsolerc");
        for (konsolerc, expected) in [
            (None, Value::Null),
            (
                Some("[General]\nShowMenuBarByDefault=false\n"),
                json!("#232627"),
            ),
            (
                Some("[Desktop Entry]\nDefaultProfile=Missing.profile\n"),
                json!("#232627"),
            ),
            (
                Some("[Desktop Entry]\nDefaultProfile=Gone.profile\n"),
                Value::Null,
            ),
            (
                Some("[Desktop Entry]\nDefaultProfile=Mine.profile\n"),
                json!({"background":"#002b36","foreground":"#839496","red":"#dc322f","brightRed":"#cb4b16"}),
            ),
        ] {
            match konsolerc {
                Some(text) => fs::write(&rc, text).unwrap(),
                None => drop(fs::remove_file(&rc)),
            }
            let colors =
                konsole_colors_in(&config, std::slice::from_ref(&data)).unwrap_or(Value::Null);
            // the built-in Breeze is checked by its background only
            let got = if expected.is_string() {
                colors["background"].clone()
            } else {
                colors
            };
            assert_eq!(got, expected, "{konsolerc:?}");
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn ghostty_colors_count_only_when_the_config_sets_them() {
        for (config, expected) in [
            ("command = /bin/zsh\nwindow-decoration = client\n", false),
            ("theme = \nfont-size = 14\n", false),
            ("font-size = 14\ntheme = catppuccin-mocha\n", true),
            ("palette = 2=#6bcc62\n", true),
        ] {
            assert_eq!(sets_colors(config), expected, "{config}");
        }
    }

    #[test]
    fn card_folders_resolve_across_machines_and_deleted_worktrees() {
        let root =
            std::env::temp_dir().join(format!("trame-cwd-{}", uuid::Uuid::new_v4().simple()));
        let home = root.join("Users/me");
        let repo = home.join("Projects/app");
        fs::create_dir_all(repo.join(".git")).unwrap();
        fs::create_dir_all(home.join("Projects/notes")).unwrap();
        let elsewhere = root.join("Volumes/work/sre");
        fs::create_dir_all(elsewhere.join(".git")).unwrap();
        let elsewhere_s = elsewhere.to_str().unwrap().to_owned();
        let folders = [(
            "/home/julien/Work/sre-config".to_owned(),
            elsewhere_s.clone(),
        )];
        let at = |p: &str| root.join(p).to_str().unwrap().to_owned();
        let repo_s = repo.to_str().unwrap().to_owned();
        for (asked, expected) in [
            (repo_s.clone(), Some(repo_s.clone())),
            ("/home/julien/Projects/app".to_owned(), Some(repo_s.clone())),
            (
                at("Users/me/Projects/app/.claude/worktrees/gone"),
                Some(repo_s.clone()),
            ),
            (
                "/home/julien/Projects/app/.claude/worktrees/gone".to_owned(),
                Some(repo_s.clone()),
            ),
            // a missing folder that sits in no repo never falls back to home or root
            (at("Users/me/Projects/notes/gone"), None),
            ("/home/julien/Projects/missing".to_owned(), None),
            ("relative/dir".to_owned(), None),
            // a folder the user picked wins, worktrees under it fall back to it
            (
                "/home/julien/Work/sre-config".to_owned(),
                Some(elsewhere_s.clone()),
            ),
            (
                "/home/julien/Work/sre-config/.claude/worktrees/sm-cleanup".to_owned(),
                Some(elsewhere_s.clone()),
            ),
            ("/home/julien/Work/sre-config-other".to_owned(), None),
        ] {
            assert_eq!(resolve_cwd(&asked, &home, &folders), expected, "{asked}");
        }
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn worktree_paths_name_their_repo() {
        for (asked, repo) in [
            (
                "/home/j/Work/sre-config/.claude/worktrees/sm-cleanup",
                "/home/j/Work/sre-config",
            ),
            ("/Users/j/app/.worktrees/x/y", "/Users/j/app"),
            ("/Users/j/app", "/Users/j/app"),
        ] {
            assert_eq!(repo_root(asked), repo, "{asked}");
        }
    }

    #[test]
    fn a_restarted_gemini_resumes_with_the_flags_picked() {
        use crate::settings::AgyLaunchMode;
        let id = "6f0a2c1e-0000-4000-8000-0000000000aa";
        for (flags, want) in [
            (
                AgyFlags {
                    sandbox: false,
                    skip_permissions: false,
                    mode: None,
                },
                format!("agy --resume {id}"),
            ),
            (
                AgyFlags {
                    sandbox: true,
                    skip_permissions: false,
                    mode: None,
                },
                format!("agy --sandbox --resume {id}"),
            ),
            (
                AgyFlags {
                    sandbox: true,
                    skip_permissions: false,
                    mode: Some(AgyLaunchMode::Auto),
                },
                format!("agy --sandbox --mode auto --resume {id}"),
            ),
            (
                AgyFlags {
                    sandbox: false,
                    skip_permissions: false,
                    mode: Some(AgyLaunchMode::Auto),
                },
                format!("agy --mode auto --resume {id}"),
            ),
            (
                AgyFlags {
                    sandbox: false,
                    skip_permissions: true,
                    mode: None,
                },
                format!("agy --dangerously-skip-permissions --resume {id}"),
            ),
            (
                AgyFlags {
                    sandbox: true,
                    skip_permissions: true,
                    mode: Some(AgyLaunchMode::Skip),
                },
                format!("agy --sandbox --dangerously-skip-permissions --resume {id}"),
            ),
        ] {
            let agent = SavedAgent {
                kind: "agy".into(),
                session: id.into(),
                name: None,
                named: false,
                suspended: false,
                updated_at: None,
                osc: None,
                agy: Some(flags),
                job: None,
            };
            assert_eq!(resume_command(&agent), Some(want));
        }
        // an attached background session attaches again, never a second `--resume` beside the daemon
        for (job, want) in [
            (Some("7fb29671"), Some("claude attach 7fb29671")),
            (Some("x; rm -rf ~"), None),
            (Some("--help"), None),
        ] {
            let agent: SavedAgent =
                serde_json::from_value(json!({"kind":"claude","session":id,"job":job})).unwrap();
            assert_eq!(resume_command(&agent).as_deref(), want);
            assert_eq!(
                super::asleep_agent("t1", &agent)
                    .unwrap()
                    .session
                    .job
                    .as_deref(),
                job
            );
        }
        let saved: SavedAgent = serde_json::from_value(json!({
            "kind":"agy","session":id,"agy":{"sandbox":true,"skipPermissions":false}
        }))
        .unwrap();
        assert_eq!(
            saved.agy,
            Some(AgyFlags {
                sandbox: true,
                skip_permissions: false,
                mode: None,
            })
        );
        let saved_auto: SavedAgent = serde_json::from_value(json!({
            "kind":"agy","session":id,"agy":{"sandbox":true,"mode":"auto"}
        }))
        .unwrap();
        assert_eq!(
            saved_auto.agy,
            Some(AgyFlags {
                sandbox: true,
                skip_permissions: false,
                mode: Some(AgyLaunchMode::Auto),
            })
        );
    }

    #[test]
    fn a_clean_sigterm_agent_keeps_its_shell_and_restarts() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!(
            "trame-agy-restart-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        let fake = dir.join("agy");
        let pid_file = dir.join("agy.pid");
        let runs_file = dir.join("agy.runs");
        let exit_flag = dir.join("agy.exit");
        // agy catches SIGTERM and exits 0; Trame's stop must still keep the shell open
        fs::write(
            &fake,
            "#!/bin/sh\n\
             child=\n\
             trap '[ -n \"$child\" ] && kill \"$child\" 2>/dev/null; exit 0' TERM\n\
             echo \"$*\" >> \"$0.runs\"\n\
             echo $$ > \"$0.pid\"\n\
             [ -f \"$0.exit\" ] && exit 0\n\
             sleep 30 & child=$!\n\
             wait \"$child\"\n",
        )
        .unwrap();
        fs::set_permissions(&fake, fs::Permissions::from_mode(0o755)).unwrap();
        let cwd = dir.to_string_lossy().into_owned();
        let id = "6f0a2c1e-0000-4000-8000-0000000000aa";
        let within = |ok: &dyn Fn() -> bool| {
            (0..100).any(|_| {
                std::thread::sleep(std::time::Duration::from_millis(50));
                ok()
            })
        };
        let read_pid = || {
            fs::read_to_string(&pid_file)
                .ok()
                .and_then(|s| s.trim().parse::<u32>().ok())
        };

        let term = super::spawn(
            None,
            &cwd,
            Some(&format!("cd {cwd} && {cwd}/agy --resume {id}")),
            "agy",
            None,
            None,
        )
        .unwrap();
        assert!(within(&|| read_pid().is_some()));
        let pid1 = read_pid().unwrap();
        let _ = fs::remove_file(&pid_file);

        // 1st stop (from spawn's -c script): SIGTERM -> exit 0 must keep the shell alive
        assert!(term.keep_shell_open());
        assert!(super::stop_process(pid1));
        assert!(within(&|| term.task_done()));
        assert!(!term.exited());

        // shadow real agy on PATH in this interactive shell, then wake with picked flags
        term.write(format!("PATH={cwd}:$PATH\r").as_bytes());
        let flags = AgyFlags {
            sandbox: true,
            skip_permissions: false,
            mode: Some(crate::settings::AgyLaunchMode::Auto),
        };
        term.resume.lock().unwrap().asleep = Some(SavedAgent {
            kind: "agy".into(),
            session: id.into(),
            name: None,
            named: false,
            suspended: false,
            updated_at: None,
            osc: None,
            agy: Some(flags),
            job: None,
        });
        assert!(term.wake_blocking());
        assert_eq!(term.resume.lock().unwrap().agy, Some(flags));
        assert!(within(&|| read_pid().is_some()));
        let pid2 = read_pid().unwrap();
        assert_ne!(pid2, pid1);
        assert!(!term.keep_shell.exists());
        let _ = fs::remove_file(&pid_file);

        // 2nd stop (from wake_blocking's command): SIGTERM -> exit 0 must still keep the shell alive
        assert!(term.keep_shell_open());
        assert!(super::stop_process(pid2));
        assert!(within(&|| term.task_done()));
        assert!(!term.exited());

        // clean exit without keep_shell_open (user /exit) still closes the shell
        fs::write(&exit_flag, b"").unwrap();
        term.resume.lock().unwrap().asleep = Some(SavedAgent {
            kind: "agy".into(),
            session: id.into(),
            name: None,
            named: false,
            suspended: false,
            updated_at: None,
            osc: None,
            agy: Some(flags),
            job: None,
        });
        assert!(term.wake_blocking());
        assert!(within(&|| term.exited()));
        assert!(!term.wake_blocking());

        let runs = fs::read_to_string(&runs_file).unwrap();
        let lines: Vec<&str> = runs.lines().collect();
        assert_eq!(
            lines,
            vec![
                format!("--resume {id}"),
                format!("--sandbox --mode auto --resume {id}"),
                format!("--sandbox --mode auto --resume {id}"),
            ]
        );
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_process_reports_its_live_folder_and_name() {
        let pid = i32::try_from(std::process::id()).unwrap();
        let here = std::env::current_dir().unwrap();
        assert_eq!(process_cwd(pid).map(std::path::PathBuf::from), Some(here));
        let exe = std::env::current_exe().unwrap();
        let name = process_name(pid).unwrap();
        // Linux truncates comm to 15 bytes
        assert!(
            exe.file_name()
                .unwrap()
                .to_str()
                .unwrap()
                .starts_with(&name),
            "{name}"
        );
    }
}
