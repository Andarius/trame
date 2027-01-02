use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, Command},
    sync::{broadcast, mpsc},
};

mod acp;
pub use acp::{ACP_PRESETS, Preset};

use super::claude::{self, Frame, Launch};
use super::codex::{self, Msg};
use super::sandbox::{self, Sandbox};
use super::{images, pi};
use crate::imports::history::claude_items;

/// Events kept for a reconnecting client; an older cursor gets a snapshot instead.
const RING: usize = 512;
const BROADCAST_CAPACITY: usize = 1024;
/// Completed items kept in the snapshot; older ones stay in the provider's transcript.
const ITEMS: usize = 2000;
/// A longer stdout line is dropped and reported, not buffered; an agent may echo a prompt with all its images.
const MAX_LINE: usize = 32 << 20;
const STDERR_LINES: usize = 40;
const SEEN_COMMANDS: usize = 256;
const STDIN_QUEUE: usize = 64;
/// Messages a run holds for its next idle moment; more are refused.
const INBOX: usize = 20;
/// The most characters of an answer a report carries.
const ANSWER: usize = 32 << 10;
const MESSAGES_PER_MINUTE: usize = 30;
/// Permission modes a client may switch to; bypassing every check is left to the terminal.
const MODES: &[&str] = &["auto", "manual", "default", "acceptEdits", "plan"];

/// The agent CLI a run drives, each with its own protocol on stdio.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Provider {
    /// `claude -p` speaking stream-json, with control requests for decisions
    Claude,
    /// `codex app-server` speaking JSON-RPC
    Codex,
    Acp(&'static Preset),
    /// `pi --mode rpc`
    Pi,
}

impl Provider {
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "claude" => Some(Self::Claude),
            "codex" => Some(Self::Codex),
            "pi" => Some(Self::Pi),
            _ => ACP_PRESETS.iter().find(|p| p.name == name).map(Self::Acp),
        }
    }

    /// Every name `parse` takes.
    pub(crate) fn names() -> impl Iterator<Item = &'static str> {
        let presets = ACP_PRESETS.iter().map(Self::Acp);
        [Self::Claude, Self::Codex, Self::Pi]
            .into_iter()
            .chain(presets)
            .map(Self::name)
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Acp(p) => p.name,
            Self::Pi => "pi",
        }
    }

    pub(crate) fn valid_session(self, id: &str) -> bool {
        match self {
            Self::Acp(_) => acp::valid_session(id),
            _ => uuid::Uuid::parse_str(id).is_ok(),
        }
    }

    /// The name shown to people.
    pub fn label(self) -> &'static str {
        match self {
            Self::Claude => "Claude",
            Self::Codex => "Codex",
            Self::Acp(p) => p.label,
            Self::Pi => "Pi",
        }
    }

    /// Whether a run can start in, and switch between, permission modes.
    pub fn modes(self) -> bool {
        self == Self::Claude
    }

    /// The installed CLI, or a stand-in for tests.
    pub(crate) fn bin(self) -> String {
        let (var, default) = match self {
            Self::Claude => ("TRAME_CLAUDE_BIN", "claude"),
            Self::Codex => ("TRAME_CODEX_BIN", "codex"),
            Self::Acp(p) => (p.env, p.bin),
            Self::Pi => ("TRAME_PI_BIN", "pi"),
        };
        std::env::var(var)
            .ok()
            .or_else(|| resolve(default))
            .unwrap_or_else(|| default.to_owned())
    }

    /// The shell command that resumes `session` in a terminal, on Claude's `account` when it isn't the default one.
    pub fn resume_command(self, session: &str, account: Option<&Path>) -> Option<String> {
        if session.is_empty() || session.chars().any(char::is_control) {
            return None;
        }
        let account = match self {
            Self::Claude if account.is_some() => crate::claude_accounts::env_prefix(account),
            Self::Claude => crate::claude_accounts::resume_prefix(session),
            _ => String::new(),
        };
        let session = crate::terminal::shq(session);
        Some(match self {
            Self::Claude => format!("{account}claude --resume {session}"),
            Self::Codex => format!("codex resume {session}"),
            Self::Acp(p) => format!("{} {session}", p.resume?),
            Self::Pi => format!("pi --session {session}"),
        })
    }
}

/// `name` as the user's login shell finds it. An app launched from the desktop (a macOS app, a
/// launchd job, an `AppImage`) gets a short PATH without `~/.local/bin`, where the agent CLIs install.
pub(super) fn resolve(name: &str) -> Option<String> {
    static FOUND: Mutex<Vec<(String, String)>> = Mutex::new(Vec::new());
    if let Some((_, path)) = FOUND.lock().unwrap().iter().find(|(n, _)| n == name) {
        return Some(path.clone());
    }
    let on_path = std::env::var_os("PATH")
        .is_some_and(|p| std::env::split_paths(&p).any(|dir| dir.join(name).is_file()));
    if on_path {
        return Some(name.to_owned());
    }
    // the shell's PATH, not `command -v`: that prints only the name when a function or alias wraps it
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into());
    let probe = std::process::Command::new(shell)
        .args([
            "-l",
            "-i",
            "-c",
            &format!("printf '\\n{PATH_MARK}%s\\n' \"$PATH\""),
        ])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn();
    let Ok(child) = probe else {
        return None;
    };
    // a slow shell profile must not hold a launch for long
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(child.wait_with_output());
    });
    let found = rx
        .recv_timeout(Duration::from_secs(5))
        .ok()
        .and_then(Result::ok)
        .and_then(|out| String::from_utf8(out.stdout).ok())
        .and_then(|out| in_shell_path(&out, name));
    if let Some(path) = &found {
        FOUND.lock().unwrap().push((name.to_owned(), path.clone()));
    }
    found
}

const PATH_MARK: &str = "TRAME_PATH=";

/// `name`'s file in the PATH a login shell printed after [`PATH_MARK`], past any profile output.
fn in_shell_path(out: &str, name: &str) -> Option<String> {
    let path = out.lines().rev().find_map(|l| l.strip_prefix(PATH_MARK))?;
    std::env::split_paths(path)
        .map(|dir| dir.join(name))
        .find(|p| p.is_absolute() && p.is_file())
        .map(|p| p.to_string_lossy().into_owned())
}

/// Identifies the operation when a JSON-RPC reply arrives.
enum Rpc {
    Initialize,
    Thread,
    Models,
    Turn,
    Other,
    Choice(&'static str, String),
}

/// One live agent run: its child, its reduced state and the clients following it.
pub struct Run {
    pub id: String,
    pub cwd: PathBuf,
    pub provider: Provider,
    inner: Mutex<Inner>,
    tx: broadcast::Sender<Value>,
}

struct Inner {
    epoch: String,
    seq: u64,
    ring: VecDeque<Value>,
    state: State,
    /// the latest command ids and their answers, `None` while one runs
    seen: VecDeque<(String, Option<Reply>)>,
    /// the attachment allowed to send commands, 0 for none; a newer writer takes it over
    writer: u64,
    /// the other machine that attachment is on, if any
    writer_on: Option<String>,
    next_lease: u64,
    /// lines for the child, made text only in `write_stdin`: a prompt's images are too long for that under the lock
    stdin: Option<mpsc::Sender<Value>>,
    child_pid: Option<i32>,
    requests: u64,
    stopping: bool,
    /// requests the CLI is blocked on, by request ID: what was asked, to build the answer
    pending: HashMap<String, Value>,
    /// our own control requests still waiting for the CLI's answer: the mode asked for
    modes: HashMap<String, String>,
    /// our `set_model` requests still waiting for the CLI's answer
    model_reqs: HashSet<String>,
    /// messages from outside waiting for an idle moment, and the secret hooks post them with
    inbox: VecDeque<(Option<String>, String)>,
    recent_messages: VecDeque<(Instant, String)>,
    relay_slots: usize,
    hook: String,
    /// this run takes the messages other machines' agents send over the agent relay
    relay: bool,
    /// the bot that started it, if any
    bot: Option<String>,
    /// The machine that started this run from afar.
    started_from: Option<String>,
    /// The move that brought this run here, so a repeated one finds it.
    handoff: Option<String>,
    /// Told to the agent with its next prompt, once; the transcript shows the prompt alone.
    note: Option<String>,
    /// Images uploaded for a prompt to come, kept through a restart.
    images: images::Held,
    /// when a run nobody started by hand last got work: its bot may stop it to make room
    spare_since: Option<Instant>,
    /// a person wrote to it or restarted it, so it is theirs to stop
    attended: bool,
    /// Outgoing JSON-RPC requests shared by Codex and ACP
    rpc: HashMap<u64, Rpc>,
    rpc_next: u64,
    codex_turn: Option<String>,
    /// whether this incarnation resumes its thread rather than starting one
    resuming: bool,
    patches: HashMap<String, String>,
    acp: acp::Stream,
    /// pi: the turn's model call failed
    turn_error: bool,
    /// set: the agent runs in this sandbox, behind `guard`'s proxy while it lives
    sandbox: Option<Sandbox>,
    guard: Option<sandbox::Guard>,
}

impl Inner {
    fn attend(&mut self) {
        self.attended = true;
        self.spare_since = None;
    }

    /// Open, idle, with nothing queued or on its way.
    fn spare(&self) -> Option<Instant> {
        let idle = self.stdin.is_some()
            && self.state.status == "ready"
            && self.pending.is_empty()
            && self.inbox.is_empty()
            && !self.relay
            && self.relay_slots == 0
            && self.state.moving.is_none();
        self.spare_since.filter(|_| idle)
    }
}

/// How far a run's move to another machine is; from `Sending` to `Starting` nothing may run it here.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    /// for the turn to end
    Waiting,
    Sending,
    Starting,
    Moved,
    /// that machine stopped answering: it may run there
    Unsure,
    Failed,
}

impl Phase {
    const ALL: [(Self, &'static str); 6] = [
        (Self::Waiting, "waiting"),
        (Self::Sending, "sending"),
        (Self::Starting, "starting"),
        (Self::Moved, "moved"),
        (Self::Unsure, "unsure"),
        (Self::Failed, "failed"),
    ];

    fn name(self) -> &'static str {
        Self::ALL
            .iter()
            .find(|(p, _)| *p == self)
            .map_or("", |(_, n)| n)
    }
}

/// What asking a waiting move to go came to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Leave {
    CalledOff,
    NotYet,
    /// it is on its way; `ran` tells whether the agent was running
    Gone {
        ran: bool,
    },
}

/// A run's move to the machine `to`, shown as `label`.
#[derive(Clone, Debug)]
pub struct Move {
    /// tells this move from one called off just before
    pub ticket: uuid::Uuid,
    pub to: String,
    pub label: String,
    pub phase: Phase,
    /// its package on the hub, once sent
    pub handoff: Option<String>,
    /// the run it became there
    pub run: Option<String>,
    pub error: Option<String>,
    /// what lets it in there when that machine asked for it; never shown nor saved
    pub grant: Option<String>,
}

impl Move {
    fn to_json(&self) -> Value {
        json!({"to":self.to,"label":self.label,"phase":self.phase.name(),"handoff":self.handoff,"runId":self.run,"error":self.error})
    }

    /// A saved move after a restart of Trame: one cut off before it reached the other machine never happened.
    fn restored(v: &Value) -> Option<Self> {
        let text = |k: &str| v[k].as_str().map(str::to_owned);
        let phase = match v["phase"].as_str()? {
            "moved" => Phase::Moved,
            "starting" | "unsure" => Phase::Unsure,
            _ => return None,
        };
        Some(Self {
            ticket: uuid::Uuid::new_v4(),
            to: text("to")?,
            label: text("label")?,
            phase,
            handoff: text("handoff"),
            run: text("runId"),
            error: text("error"),
            grant: None,
        })
    }
}

#[derive(Default)]
struct State {
    status: &'static str,
    provider: &'static str,
    cwd: String,
    session: String,
    model: Option<String>,
    mode: Option<String>,
    effort: Option<String>,
    /// Claude Code's config dir, for an account other than the default
    account: Option<PathBuf>,
    /// what the provider offers: `{value, label, description, efforts}`
    models: Vec<Value>,
    modes: Vec<Value>,
    commands: Vec<Value>,
    can_load: Option<bool>,
    terminal_resume: bool,
    agy_mode: crate::settings::AgyLaunchMode,
    pub(super) instructions: Option<String>,
    queued: u64,
    relay: bool,
    relay_error: Option<String>,
    turn: u64,
    outcome: Option<String>,
    /// the last thing that went wrong in this turn
    warning: Option<String>,
    items: VecDeque<Value>,
    dropped: u64,
    partial: String,
    error: Option<String>,
    stderr: VecDeque<String>,
    interactions: Vec<Value>,
    sandboxed: bool,
    moving: Option<Move>,
}

impl State {
    /// Why nothing may run here now: its work is on the way to another machine.
    fn moving_away(&self) -> Reply {
        match self.moving.as_ref().map(|m| m.phase) {
            Some(Phase::Sending | Phase::Starting) => Err("moving to another machine"),
            _ => Ok(()),
        }
    }

    fn capabilities(&self) -> Value {
        let claude = self.provider == "claude";
        json!({"modes": claude || !self.modes.is_empty(), "effortRestarts": claude,
            "resume":if self.session.is_empty() { Some(true) } else { self.can_load }, "resumeInTerminal":self.terminal_resume && !self.session.is_empty()})
    }

    fn to_json(&self) -> Value {
        json!({
            "status": self.status,
            "provider": self.provider,
            "capabilities": self.capabilities(),
            "cwd": self.cwd,
            "sessionId": self.session,
            "model": self.model,
            "mode": self.mode,
            "effort": self.effort,
            "account": self.account,
            "models": self.models,
            "commands": self.commands,
            "modes": if self.provider == "claude" { None } else { Some(&self.modes) },
            "queued": self.queued,
            "relay": self.relay,
            "relayError": self.relay_error,
            "turn": self.turn,
            "outcome": self.outcome,
            "items": self.items,
            "droppedItems": self.dropped,
            "partial": self.partial,
            "error": self.error,
            "interactions": self.interactions,
            "sandboxed": self.sandboxed,
            "move": self.moving.as_ref().map(Move::to_json),
        })
    }

    /// Whether the agent lists the model it runs on as one that takes no images: it would leave them out unsaid.
    fn reads_text_only(&self) -> bool {
        let runs_on = |m: &&Value| m["value"].as_str() == self.model.as_deref();
        let listed = self.models.iter().find(runs_on);
        listed.is_some_and(|m| m["images"] == false)
    }
}

/// What a client gets on attach: either the missed events or a snapshot, then live updates.
pub struct Attached {
    pub lease: u64,
    /// who holds the lease now, and the other machine it is on, if any
    pub writer: u64,
    pub writer_on: Option<String>,
    pub first: Vec<Value>,
    pub rx: broadcast::Receiver<Value>,
}

/// Whether a new attachment takes the run's writer lease.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Claim {
    Watch,
    IfFree,
    Take,
}

/// A command's outcome, sent back as `{type:"reply"}`.
pub type Reply = Result<(), &'static str>;

impl Run {
    /// Start a run in `cwd`: a fresh conversation, or `resume` an existing one by its provider ID,
    /// showing `history` (its transcript's latest items) above what this run adds.
    pub fn start(
        id: String,
        cwd: PathBuf,
        provider: Provider,
        resume: Option<String>,
        launch: Launch,
        hook: Option<String>,
        history: Vec<Value>,
        sandbox: Option<Sandbox>,
    ) -> std::io::Result<Arc<Self>> {
        let resumed = resume.is_some();
        let run = Self::new(id, cwd, provider, resume, launch, hook, history);
        run.set_sandbox(sandbox);
        run.spawn(resumed)?;
        Ok(run)
    }

    /// A run with no child yet: restored after a restart, it waits for the user to resume it.
    pub fn new(
        id: String,
        cwd: PathBuf,
        provider: Provider,
        resume: Option<String>,
        launch: Launch,
        hook: Option<String>,
        history: Vec<Value>,
    ) -> Arc<Self> {
        let (tx, _) = broadcast::channel(BROADCAST_CAPACITY);
        let shown = cwd.display().to_string();
        let session = resume.unwrap_or_else(|| match provider {
            Provider::Acp(_) => String::new(),
            _ => uuid::Uuid::new_v4().to_string(),
        });
        let mut items: VecDeque<Value> = history.into();
        let dropped = items.len().saturating_sub(ITEMS);
        items.drain(..dropped);
        Arc::new(Self {
            id,
            cwd,
            provider,
            tx,
            inner: Mutex::new(Inner {
                epoch: String::new(),
                seq: 0,
                ring: VecDeque::new(),
                state: State {
                    status: "stopped",
                    provider: provider.name(),
                    terminal_resume: match provider {
                        Provider::Acp(p) => p.has_terminal(),
                        _ => true,
                    },
                    cwd: shown,
                    session,
                    mode: launch.mode,
                    model: launch.model,
                    effort: launch.effort,
                    account: launch.account,
                    agy_mode: launch.agy_mode,
                    instructions: launch.instructions,
                    items,
                    ..State::default()
                },
                seen: VecDeque::new(),
                writer: 0,
                writer_on: None,
                next_lease: 1,
                stdin: None,
                child_pid: None,
                requests: 0,
                stopping: false,
                pending: HashMap::new(),
                modes: HashMap::new(),
                model_reqs: HashSet::new(),
                inbox: VecDeque::new(),
                recent_messages: VecDeque::new(),
                relay_slots: 0,
                hook: hook.unwrap_or_else(|| uuid::Uuid::new_v4().simple().to_string()),
                relay: false,
                bot: None,
                started_from: None,
                handoff: None,
                note: None,
                images: images::Held::default(),
                spare_since: None,
                attended: false,
                rpc: HashMap::new(),
                rpc_next: 0,
                codex_turn: None,
                resuming: false,
                patches: HashMap::new(),
                acp: acp::Stream::default(),
                turn_error: false,
                sandbox: None,
                guard: None,
            }),
        })
    }

    /// Whether the agent runs in a sandbox.
    pub fn sandboxed(&self) -> bool {
        self.inner.lock().unwrap().sandbox.is_some()
    }

    /// Run the agent in `sandbox` from its next start on; `None` runs it bare.
    pub fn set_sandbox(&self, sandbox: Option<Sandbox>) {
        let mut inner = self.inner.lock().unwrap();
        inner.state.sandboxed = sandbox.is_some();
        inner.sandbox = sandbox;
    }

    /// Restart a stopped or failed run, resuming its conversation under a new epoch.
    pub fn restart(self: &Arc<Self>) -> Result<(), &'static str> {
        let resume = {
            let mut inner = self.inner.lock().unwrap();
            inner.state.moving_away()?;
            if inner.stdin.is_some() {
                return Err("still running");
            }
            inner.attend();
            // its last child may still hold its proxy and files until it is reaped
            if inner.child_pid.is_some() {
                return Err("still stopping");
            }
            if !inner.state.session.is_empty() && inner.state.can_load == Some(false) {
                return Err("the agent cannot reload this session");
            }
            !inner.state.session.is_empty()
        };
        self.spawn(resume).map_err(|_| "spawn failed")?;
        // it runs here again: where it had moved no longer matters
        if self.moving().is_some_and(|m| m.phase != Phase::Failed) {
            self.set_move(None);
        }
        Ok(())
    }

    pub fn moving(&self) -> Option<Move> {
        self.inner.lock().unwrap().state.moving.clone()
    }

    /// Whether it went, or may have gone, to another machine.
    pub fn away(&self) -> bool {
        self.moving()
            .is_some_and(|m| !matches!(m.phase, Phase::Waiting | Phase::Failed))
    }

    /// Whether its work is on the way to another machine.
    pub fn leaving(&self) -> bool {
        self.inner.lock().unwrap().state.moving_away().is_err()
    }

    pub fn set_move(&self, to: Option<Move>) {
        let mut inner = self.inner.lock().unwrap();
        self.show_move(&mut inner, to);
    }

    fn show_move(&self, inner: &mut Inner, to: Option<Move>) {
        let shown = to.as_ref().map(Move::to_json);
        inner.state.moving = to;
        self.emit(inner, "move.state", json!({"move":shown}));
    }

    /// Makes `to` this run's one move, in one step so two requests can't both start one.
    /// After an unsure end the same machine is asked again; until then no other may get the run.
    pub fn claim_move(&self, mut to: Move) -> Result<Move, String> {
        let mut inner = self.inner.lock().unwrap();
        if let Some(old) = &inner.state.moving {
            match old.phase {
                Phase::Failed => {}
                Phase::Waiting | Phase::Sending | Phase::Starting => {
                    return Err(format!("already moving to {}", old.label));
                }
                Phase::Unsure if old.to == to.to && old.handoff.is_some() => {
                    to.handoff.clone_from(&old.handoff);
                    to.phase = Phase::Starting;
                    // asked again from here: that machine still knows the grant it gave
                    if to.grant.is_none() {
                        to.grant.clone_from(&old.grant);
                    }
                }
                Phase::Unsure | Phase::Moved => {
                    // another machine that asked for it would take "here" for itself
                    let how = match to.grant {
                        Some(_) => "first resume it on the machine it left",
                        None => "resume it here first",
                    };
                    return Err(format!("it went to {}: {how}", old.label));
                }
            }
        }
        self.show_move(&mut inner, Some(to.clone()));
        Ok(to)
    }

    /// Takes the waiting move `ticket` to `Sending` once nothing runs or waits here.
    pub fn leave(&self, ticket: uuid::Uuid) -> Leave {
        let mut inner = self.inner.lock().unwrap();
        let waiting = |m: &Move| m.phase == Phase::Waiting && m.ticket == ticket;
        let Some(mut to) = inner.state.moving.clone().filter(waiting) else {
            return Leave::CalledOff;
        };
        let quiet = inner.pending.is_empty() && inner.inbox.is_empty() && inner.relay_slots == 0;
        if inner.stdin.is_some() && !(inner.state.status == "ready" && quiet) {
            return Leave::NotYet;
        }
        to.phase = Phase::Sending;
        self.show_move(&mut inner, Some(to));
        // a child still being reaped, say to change its effort, was running too
        Leave::Gone {
            ran: inner.stdin.is_some() || inner.child_pid.is_some(),
        }
    }

    /// Waits, up to `limit`, for a just started agent to take prompts.
    pub async fn started(&self, limit: Duration) -> Result<(), String> {
        let deadline = tokio::time::Instant::now() + limit;
        loop {
            {
                let inner = self.inner.lock().unwrap();
                match inner.state.status {
                    // a message can reach it before this looks: working is started too
                    "ready" | "busy" | "interrupting" => return Ok(()),
                    "failed" | "stopped" => {
                        return Err(inner
                            .state
                            .error
                            .clone()
                            .unwrap_or_else(|| "it stopped at once".into()));
                    }
                    _ => {}
                }
            }
            if tokio::time::Instant::now() > deadline {
                return Err("it did not get ready in time".into());
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    /// Told to the agent with its next prompt.
    pub fn set_note(&self, note: String) {
        self.inner.lock().unwrap().note = Some(note);
    }

    /// Sends `text`, typed on the machine `from`, now or once the agent is free.
    pub fn say(&self, from: &str, text: &str) {
        let mut inner = self.inner.lock().unwrap();
        inner.attend();
        if !text.trim().is_empty()
            && self
                .send_prompt(&mut inner, text, (&[], Value::Null), None)
                .is_err()
        {
            // the agent gets it as typed, not as a message from someone
            inner.inbox.push_back((None, text.to_owned()));
            self.emit(&mut inner, "inbox.queued", json!({"from":from,"text":text}));
        }
    }

    /// Keeps an image for the prompt that names the id it gets here.
    pub(crate) fn hold_image(self: &Arc<Self>, kind: &str, bytes: &[u8]) -> String {
        let data = STANDARD.encode(bytes);
        let block = match self.provider {
            Provider::Claude => claude::image(kind, &data),
            Provider::Codex => codex::image(kind, &data),
            // pi's are shaped as ACP's
            Provider::Acp(_) | Provider::Pi => acp::image(kind, &data),
        };
        let id = uuid::Uuid::new_v4().simple().to_string();
        self.inner.lock().unwrap().images.hold(id.clone(), block);
        // one nobody sends must not stay in memory until the next
        let run = Arc::downgrade(self);
        tokio::spawn(async move {
            tokio::time::sleep(images::KEEP).await;
            if let Some(run) = run.upgrade() {
                run.inner.lock().unwrap().images.expire();
            }
        });
        id
    }

    /// Lets go of an image whose sender gave up on it.
    pub(crate) fn drop_image(&self, id: &str) {
        self.inner.lock().unwrap().images.forget(id);
    }

    #[cfg(test)]
    pub(crate) fn held_images(&self) -> usize {
        self.inner.lock().unwrap().images.len()
    }

    pub fn started_from(&self) -> Option<String> {
        self.inner.lock().unwrap().started_from.clone()
    }

    pub fn handoff(&self) -> Option<String> {
        self.inner.lock().unwrap().handoff.clone()
    }

    pub fn set_handoff(&self, id: Option<&str>) {
        self.inner.lock().unwrap().handoff = id.map(str::to_owned);
    }

    /// The move a saved record holds, back after a restart of Trame.
    pub(super) fn restore_move(&self, saved: &Value) {
        self.inner.lock().unwrap().state.moving = Move::restored(saved);
    }

    /// How another machine starts this run the same way.
    pub fn launch(&self) -> Value {
        let inner = self.inner.lock().unwrap();
        json!({"mode":inner.state.mode,"model":inner.state.model,"effort":inner.state.effort})
    }

    fn spawn(self: &Arc<Self>, resume: bool) -> std::io::Result<()> {
        let sandbox = self.inner.lock().unwrap().sandbox.clone();
        let (session, mut launch) = {
            let inner = self.inner.lock().unwrap();
            inner.state.moving_away().map_err(std::io::Error::other)?;
            let st = &inner.state;
            let launch = Launch {
                mode: st.mode.clone(),
                model: st.model.clone(),
                effort: st.effort.clone(),
                account: st.account.clone(),
                agy_mode: st.agy_mode,
                instructions: st.instructions.clone(),
            };
            (st.session.clone(), launch)
        };
        if sandbox.is_some() && self.provider == Provider::Pi {
            launch.model = sandbox::pi_model(launch.model.as_deref());
        }
        let program = self.provider.bin();
        let args = match self.provider {
            Provider::Claude => claude::args(resume.then_some(session.as_str()), &session, &launch),
            Provider::Codex => vec!["app-server".into()],
            Provider::Acp(p) => {
                let mut args: Vec<String> = p.args.iter().map(|a| (*a).to_owned()).collect();
                if p.name == "agy" {
                    args.extend(launch.agy_mode.acp_args().iter().map(|a| (*a).to_owned()));
                }
                args
            }
            Provider::Pi => pi::args(&session, &launch),
        };
        let (mut cmd, guard) = match &sandbox {
            None => {
                let mut cmd = Command::new(&program);
                cmd.args(&args);
                (cmd, None)
            }
            Some(sandbox) => {
                let prepared = sandbox::command(
                    sandbox,
                    self.provider,
                    &program,
                    &args,
                    launch.model.as_deref(),
                    &self.cwd,
                    &self.id,
                    self.on_deny(),
                );
                match prepared {
                    Ok((cmd, guard)) => (cmd, Some(guard)),
                    // fail closed, and say why where the run is watched
                    Err(refusal) => {
                        let why = refusal.why;
                        self.publish("run.state", json!({"status":"failed","error":why}));
                        return Err(std::io::Error::other(why));
                    }
                }
            }
        };
        cmd.current_dir(&self.cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .process_group(0);
        for (key, _) in std::env::vars_os() {
            if key.to_str().is_some_and(crate::pty::agent_host_var) {
                cmd.env_remove(&key);
            }
        }
        for (key, value) in crate::host_env::host_env() {
            match value {
                Some(value) => cmd.env(key, value),
                None => cmd.env_remove(key),
            };
        }
        // lets the agent name itself when it messages another run (`tramecli agent send`)
        cmd.env("TRAME_AGENT_RUN", &self.id);
        // a sandbox brings its own config dir
        if let Some(dir) = launch.account.as_deref().filter(|_| sandbox.is_none()) {
            cmd.env("CLAUDE_CONFIG_DIR", dir);
        }
        let mut child = cmd.spawn()?;
        let (stdin_tx, stdin_rx) = mpsc::channel(STDIN_QUEUE);
        {
            let mut inner = self.inner.lock().unwrap();
            if inner.child_pid.is_some() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::AlreadyExists,
                    "agent is still running",
                ));
            }
            // a new incarnation: old cursors and commands cannot apply to it
            inner.epoch = uuid::Uuid::new_v4().simple().to_string();
            inner.seq = 0;
            inner.ring.clear();
            inner.stdin = Some(stdin_tx.clone());
            inner.child_pid = child.id().and_then(|p| i32::try_from(p).ok());
            inner.stopping = false;
            inner.state.status = "starting";
            inner.state.error = None;
            inner.state.partial.clear();
            inner.state.stderr.clear();
            inner.rpc.clear();
            inner.codex_turn = None;
            // a fresh Codex thread gets its id from Codex; resuming one keeps it
            inner.resuming = resume;
            inner.acp = acp::Stream::default();
            if matches!(self.provider, Provider::Acp(_)) {
                if resume {
                    inner.acp.previous =
                        Some((std::mem::take(&mut inner.state.items), inner.state.dropped));
                    inner.state.dropped = 0;
                }
                inner.acp.desired_mode.clone_from(&launch.mode);
                inner.acp.desired_model.clone_from(&launch.model);
                inner.acp.desired_effort.clone_from(&launch.effort);
                inner.state.commands.clear();
                inner.state.models.clear();
                inner.state.modes.clear();
                inner.state.mode = None;
                inner.state.model = None;
                inner.state.effort = None;
            }
            inner.turn_error = false;
            inner.guard = guard;
            let snapshot = snapshot(&inner);
            let _ = self.tx.send(snapshot);
        }
        let stdin = child.stdin.take().expect("piped stdin");
        let stdout = child.stdout.take().expect("piped stdout");
        let stderr = child.stderr.take().expect("piped stderr");
        let init = match self.provider {
            Provider::Claude => {
                let init = self.next_request();
                let _ = stdin_tx.try_send(claude::initialize(&init));
                init
            }
            Provider::Codex => {
                let id = self.rpc(Rpc::Initialize);
                let _ = stdin_tx.try_send(codex::request(id, "initialize", &codex::initialize()));
                String::new()
            }
            Provider::Acp(_) => {
                let id = self.rpc(Rpc::Initialize);
                let _ = stdin_tx.try_send(acp::initialize(id));
                String::new()
            }
            Provider::Pi => {
                let _ = stdin_tx.try_send(pi::command("get_state"));
                String::new()
            }
        };
        tokio::spawn(write_stdin(stdin, stdin_rx));
        let errors = tokio::spawn(read_stderr(self.clone(), stderr));
        tokio::spawn(self.clone().supervise(child, stdout, errors, init));
        Ok(())
    }

    /// Reports a request the sandbox's proxy refused as a note in the run's history, the first few.
    fn on_deny(self: &Arc<Self>) -> sandbox::proxy::OnDeny {
        const NOTES: usize = 20;
        let run = Arc::downgrade(self);
        let shown = std::sync::atomic::AtomicUsize::new(0);
        let bot = self
            .inner
            .lock()
            .unwrap()
            .sandbox
            .as_ref()
            .map(|s| s.bot.clone());
        Arc::new(move |target: &str, reason: &str| {
            if let Some(bot) = &bot {
                super::tools::blocked(bot, target);
            }
            let n = shown.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            if let Some(run) = run.upgrade().filter(|_| n <= NOTES) {
                let target: String = target.chars().take(200).collect();
                let text = if n == NOTES {
                    "sandbox blocked more requests: they are no longer shown".to_owned()
                } else {
                    format!("sandbox blocked {target}: {reason}")
                };
                run.publish(
                    "item.completed",
                    json!({"kind":"note","text":text,"ts":now()}),
                );
            }
        })
    }

    fn next_request(&self) -> String {
        let mut inner = self.inner.lock().unwrap();
        inner.requests += 1;
        format!("trame-{}", inner.requests)
    }

    /// Allocate and track an outgoing JSON-RPC request.
    fn rpc(&self, purpose: Rpc) -> u64 {
        let mut inner = self.inner.lock().unwrap();
        inner.rpc_next += 1;
        let id = inner.rpc_next;
        inner.rpc.insert(id, purpose);
        id
    }

    fn send(&self, line: &Value) -> bool {
        let stdin = self.inner.lock().unwrap().stdin.clone();
        stdin.is_some_and(|s| s.try_send(line.clone()).is_ok())
    }

    /// Apply an event to the state and hand it to every client, in one step under the lock.
    fn publish(&self, kind: &str, payload: Value) {
        let mut inner = self.inner.lock().unwrap();
        self.emit(&mut inner, kind, payload);
        if kind == "turn.finished" || (kind == "run.state" && inner.state.status == "ready") {
            self.pump(&mut inner);
        }
    }

    fn emit(&self, inner: &mut Inner, kind: &str, mut payload: Value) {
        if kind == "interaction.requested" {
            payload["since"] = chrono::Utc::now().timestamp_millis().into();
        }
        apply(&mut inner.state, kind, &payload);
        if kind == "run.info"
            && let Some(models) = payload["models"].as_array().filter(|m| !m.is_empty())
        {
            super::remember_models(self.provider, models, inner.sandbox.is_some());
        }
        if kind == "run.info" && matches!(self.provider, Provider::Acp(_)) {
            payload["capabilities"] = inner.state.capabilities();
        }
        inner.seq += 1;
        let mut event = json!({
            "type": "event", "v": 1, "runId": self.id, "epoch": inner.epoch, "seq": inner.seq,
            "turn": inner.state.turn, "kind": kind,
        });
        event["payload"] = payload;
        inner.ring.push_back(event.clone());
        if inner.ring.len() > RING {
            inner.ring.pop_front();
        }
        let _ = self.tx.send(event);
    }

    /// Start a turn with `text` and the held `images`, shown as `pictures`; `from` names who sent it when it came through the inbox.
    fn send_prompt(
        &self,
        inner: &mut Inner,
        text: &str,
        (images, pictures): (&[&str], Value),
        from: Option<&str>,
    ) -> Reply {
        inner.state.moving_away()?;
        if inner.state.status != "ready" || !inner.pending.is_empty() || inner.stopping {
            return Err("busy");
        }
        let stdin = inner.stdin.as_ref().ok_or("not running")?;
        let permit = stdin.try_reserve().map_err(|_| "input queue full")?;
        let takes = match self.provider {
            Provider::Acp(_) => inner.acp.images,
            _ => !inner.state.reads_text_only(),
        };
        if !images.is_empty() && !takes {
            return Err("this agent does not take images");
        }
        // the last thing that can refuse it: a refused prompt keeps its images
        let images = inner.images.take(images)?;
        let count = images.len();
        // the agent sees who wrote: a hook, another run, a relayed agent
        let said = match from {
            Some(from) => format!("Message from {from}:\n\n{text}"),
            None => text.to_owned(),
        };
        let said = match inner.note.take() {
            Some(note) => format!("{note}\n\n{said}"),
            None => said,
        };
        let line = match self.provider {
            Provider::Claude => claude::user_message(&said, images),
            Provider::Acp(_) => {
                inner.rpc_next += 1;
                inner.rpc.insert(inner.rpc_next, Rpc::Turn);
                let prompt_text = match inner.acp.pending_instructions.take() {
                    Some(extra) => {
                        format!("<bot-instructions>\n{extra}\n</bot-instructions>\n\n{said}")
                    }
                    None => said,
                };
                acp::prompt(inner.rpc_next, &inner.state.session, &prompt_text, images)
            }
            Provider::Codex => {
                inner.rpc_next += 1;
                let id = inner.rpc_next;
                inner.rpc.insert(id, Rpc::Turn);
                let params = json!({"threadId":inner.state.session,"model":inner.state.model,"effort":inner.state.effort});
                codex::turn(id, &params, &said, images)
            }
            Provider::Pi => {
                inner.turn_error = false;
                pi::prompt(&said, images)
            }
        };
        permit.send(line);
        if matches!(self.provider, Provider::Acp(_)) {
            self.acp_flush(inner);
        }
        if from.is_none() {
            inner.attend();
        } else if let Some(since) = &mut inner.spare_since {
            *since = Instant::now();
        }
        self.emit(inner, "turn.started", json!({}));
        // the transcript names the machine a prompt came from; the agent isn't told
        let shown = from.map(str::to_owned).or_else(|| inner.writer_on.clone());
        let mut item = json!({"kind":"user","text":text,"truncated":false,"ts":now(),"from":shown});
        if count > 0 {
            item["images"] = count.into();
        }
        if !pictures.is_null() {
            item["pictures"] = pictures;
        }
        self.emit(inner, "item.completed", item);
        Ok(())
    }

    /// Queue a message from outside (a hook, another run, the relay) for this run's next idle moment.
    pub fn deliver(
        &self,
        from: &str,
        text: &str,
        sender: Option<&str>,
    ) -> Result<usize, &'static str> {
        let mut inner = self.inner.lock().unwrap();
        // accepted here it would never be read: the sender must know
        let away = |m: &Move| !matches!(m.phase, Phase::Waiting | Phase::Failed);
        if inner.state.moving.as_ref().is_some_and(away) {
            return Err("this run went to another machine");
        }
        if sender.is_some() && inner.inbox.len() + inner.relay_slots >= INBOX {
            return Err("inbox full");
        }
        if sender.is_none() {
            if inner.relay_slots == 0 {
                return Err("no reserved relay slot");
            }
            inner.relay_slots -= 1;
        }
        if let Some(sender) = sender {
            let now = Instant::now();
            while inner
                .recent_messages
                .front()
                .is_some_and(|(t, _)| now.duration_since(*t) >= Duration::from_secs(60))
            {
                inner.recent_messages.pop_front();
            }
            if inner
                .recent_messages
                .iter()
                .filter(|(_, key)| key == sender)
                .count()
                >= MESSAGES_PER_MINUTE
            {
                return Err("sender rate limit");
            }
            inner.recent_messages.push_back((now, sender.to_owned()));
        }
        inner
            .inbox
            .push_back((Some(from.to_owned()), text.to_owned()));
        let queued = inner.inbox.len();
        self.emit(&mut inner, "inbox.queued", json!({"from":from,"text":text}));
        self.pump(&mut inner);
        Ok(queued)
    }

    fn pump(&self, inner: &mut Inner) {
        if let Some((from, text)) = inner.inbox.pop_front() {
            if self
                .send_prompt(inner, &text, (&[], Value::Null), from.as_deref())
                .is_ok()
            {
                self.emit(inner, "inbox.delivered", json!({"from":from}));
            } else {
                inner.inbox.push_front((from, text));
            }
        }
    }

    /// Take or give up the agent relay's incoming messages.
    pub fn set_relay(&self, on: bool) {
        self.inner.lock().unwrap().relay = on;
        self.publish("relay.state", json!({"on":on}));
    }

    pub fn set_bot(&self, bot: Option<&str>) {
        self.inner.lock().unwrap().bot = bot.map(str::to_owned);
    }

    pub fn set_started_from(&self, node: Option<&str>) {
        self.inner.lock().unwrap().started_from = node.map(str::to_owned);
    }

    pub fn bot(&self) -> Option<String> {
        self.inner.lock().unwrap().bot.clone()
    }

    /// Let its bot stop this run, once idle, when it needs the room; not once a person joined in.
    pub(super) fn set_spare(&self) {
        let mut inner = self.inner.lock().unwrap();
        if !inner.attended {
            inner.spare_since = Some(Instant::now());
        }
    }

    /// When this run was last given work, if it could make room now.
    pub(super) fn spare_since(&self) -> Option<Instant> {
        self.inner.lock().unwrap().spare()
    }

    /// Stop this run unless it got work or a person since it was picked.
    pub(super) fn stop_if_spare(&self) -> bool {
        let mut inner = self.inner.lock().unwrap();
        let spare = inner.spare().is_some();
        if spare {
            Self::stop_child(&mut inner);
        }
        spare
    }

    pub fn relay(&self) -> bool {
        self.inner.lock().unwrap().relay
    }

    /// Show why the relay can't be read, once per change.
    pub fn relay_error(&self, error: Option<&str>) {
        let changed = self.inner.lock().unwrap().state.relay_error.as_deref() != error;
        if changed {
            self.publish("relay.state", json!({"on":self.relay(),"error":error}));
        }
    }

    /// Reserve inbox slots before the relay marks its records read.
    pub fn reserve_relay_slots(&self) -> usize {
        let mut inner = self.inner.lock().unwrap();
        inner.relay_slots = if inner.stdin.is_some() && inner.relay {
            INBOX.saturating_sub(inner.inbox.len()).min(INBOX / 2)
        } else {
            0
        };
        inner.relay_slots
    }

    pub fn release_relay_slots(&self) {
        self.inner.lock().unwrap().relay_slots = 0;
    }

    /// The secret a hook presents to post into this run's inbox.
    pub fn hook_token(&self) -> String {
        self.inner.lock().unwrap().hook.clone()
    }

    fn status(&self, status: &'static str) {
        self.publish("run.state", json!({"status": status}));
    }

    /// Register a client: events after `after` in `epoch` when the ring still has them, else a snapshot.
    /// `on` names the other machine it is on, if any.
    pub fn attach(
        &self,
        epoch: Option<&str>,
        after: Option<u64>,
        claim: Claim,
        on: Option<&str>,
    ) -> Attached {
        let mut inner = self.inner.lock().unwrap();
        let rx = self.tx.subscribe();
        let writes = claim == Claim::Take || (claim == Claim::IfFree && inner.writer == 0);
        let lease = if writes {
            let lease = inner.next_lease;
            inner.next_lease += 1;
            inner.writer = lease;
            inner.writer_on = on.map(str::to_owned);
            let _ = self.tx.send(lease_frame(&inner));
            lease
        } else {
            0
        };
        let oldest = inner
            .ring
            .front()
            .map_or(inner.seq + 1, |e| e["seq"].as_u64().unwrap_or(0));
        let first = match (epoch, after) {
            (Some(e), Some(after))
                if e == inner.epoch && after >= oldest.saturating_sub(1) && after <= inner.seq =>
            {
                inner
                    .ring
                    .iter()
                    .filter(|e| e["seq"].as_u64().is_some_and(|s| s > after))
                    .cloned()
                    .collect()
            }
            _ => vec![snapshot(&inner)],
        };
        Attached {
            lease,
            writer: inner.writer,
            writer_on: inner.writer_on.clone(),
            first,
            rx,
        }
    }

    /// An attachment ended: its lease, if it still holds the run, is free again.
    pub fn release(&self, lease: u64) {
        let mut inner = self.inner.lock().unwrap();
        if lease != 0 && inner.writer == lease {
            inner.writer = 0;
            inner.writer_on = None;
            let _ = self.tx.send(lease_frame(&inner));
        }
    }

    /// Whether `lease` is the one allowed to send commands.
    pub fn writes(&self, lease: u64) -> bool {
        lease != 0 && self.inner.lock().unwrap().writer == lease
    }

    /// Replace an overrun subscription at the same watermark as its recovery snapshot.
    pub async fn next_event(&self, rx: &mut broadcast::Receiver<Value>) -> Option<Value> {
        match rx.recv().await {
            Ok(event) => Some(event),
            Err(broadcast::error::RecvError::Lagged(_)) => {
                let inner = self.inner.lock().unwrap();
                *rx = self.tx.subscribe();
                Some(snapshot(&inner))
            }
            Err(broadcast::error::RecvError::Closed) => None,
        }
    }

    /// The state now, for a client that fell behind the live stream.
    pub fn snapshot(&self) -> Value {
        snapshot(&self.inner.lock().unwrap())
    }

    /// Interrupt only the incarnation and turn named by an external Stop button.
    pub(super) fn interrupt_turn(&self, epoch: &str, turn: u64) -> Reply {
        let mut inner = self.inner.lock().unwrap();
        if inner.epoch != epoch || inner.state.turn != turn || inner.state.status != "busy" {
            return Err("this turn is no longer running");
        }
        self.interrupt_locked(&mut inner)
    }

    fn interrupt_locked(&self, inner: &mut Inner) -> Reply {
        let stdin = inner.stdin.clone().ok_or("not running")?;
        let send = |line| stdin.try_send(line).map_err(|_| "input queue full");
        match self.provider {
            Provider::Acp(_) => self.acp_interrupt(inner)?,
            Provider::Claude => {
                inner.requests += 1;
                send(claude::interrupt(&format!("trame-{}", inner.requests)))?;
            }
            Provider::Codex => {
                let turn = inner
                    .codex_turn
                    .as_ref()
                    .ok_or("the turn hasn't started yet")?;
                inner.rpc_next += 1;
                let id = inner.rpc_next;
                send(codex::request(
                    id,
                    "turn/interrupt",
                    &json!({"threadId":inner.state.session,"turnId":turn}),
                ))?;
                inner.rpc.insert(id, Rpc::Other);
            }
            Provider::Pi => {
                send(pi::command("abort"))?;
                // a cancelled turn's open requests are answered as cancelled
                let open: Vec<String> = inner.pending.drain().map(|(id, _)| id).collect();
                for id in open {
                    if let Some(stdin) = &inner.stdin {
                        let _ = stdin.try_send(pi::ui_response(&id, None));
                    }
                    self.emit(inner, "interaction.cancelled", json!({"requestId":id}));
                }
            }
        }
        self.emit(inner, "run.state", json!({"status":"interrupting"}));
        Ok(())
    }

    /// Check and run one client command; `lease` is the sender's writer lease.
    pub fn command(self: &Arc<Self>, lease: u64, cmd: &Value) -> Reply {
        let id = cmd["commandId"]
            .as_str()
            .ok_or("commandId required")?
            .to_owned();
        {
            let mut inner = self.inner.lock().unwrap();
            if lease == 0 || lease != inner.writer {
                return Err("not the writer");
            }
            // a retry after a lost answer gets that answer: a command never runs twice
            if let Some((_, reply)) = inner.seen.iter().find(|(seen, _)| *seen == id) {
                return reply.unwrap_or(Err("already running this command"));
            }
            if cmd["epoch"].as_str() != Some(inner.epoch.as_str()) {
                return Err("stale epoch");
            }
            inner.seen.push_back((id.clone(), None));
            if inner.seen.len() > SEEN_COMMANDS {
                inner.seen.pop_front();
            }
        }
        let reply = self.execute(cmd);
        let mut inner = self.inner.lock().unwrap();
        if let Some(entry) = inner.seen.iter_mut().rfind(|(seen, _)| *seen == id) {
            entry.1 = Some(reply);
        }
        reply
    }

    fn execute(self: &Arc<Self>, cmd: &Value) -> Reply {
        let text;
        {
            let mut inner = self.inner.lock().unwrap();
            if inner.stdin.is_none() {
                return Err("not running");
            }
            match (cmd["kind"].as_str(), inner.state.status) {
                (Some("prompt"), "ready") => {}
                (Some("prompt"), _) => return Err("busy"),
                (Some("interrupt"), "busy") => return self.interrupt_locked(&mut inner),
                (Some("interrupt"), _) => return Err("nothing to interrupt"),
                (Some("stop" | "answer"), _) => {}
                (Some("setMode" | "setModel"), "ready" | "busy") => {}
                (Some("setMode" | "setModel"), _) => return Err("not ready"),
                (Some("setEffort"), "ready") => {}
                (Some("setEffort"), _) => return Err("finish the turn first"),
                _ => return Err("unknown command"),
            }
            text = cmd["payload"]["text"]
                .as_str()
                .unwrap_or_default()
                .to_owned();
        }
        match cmd["kind"].as_str() {
            Some("prompt") => {
                let images = images::named(&cmd["payload"])?;
                let text = if text.trim().is_empty() { "" } else { &text };
                if text.is_empty() && images.is_empty() {
                    return Err("empty prompt");
                }
                let pictures = images::pictures(&cmd["payload"], images.len())?;
                let mut inner = self.inner.lock().unwrap();
                self.send_prompt(&mut inner, text, (&images, pictures), None)?;
            }
            Some("answer") => return self.answer(&cmd["payload"]),
            Some("setMode") => {
                let mode = cmd["payload"]["mode"].as_str().unwrap_or_default();
                match self.provider {
                    Provider::Claude => {}
                    Provider::Acp(_) => return self.acp_choice("mode", mode),
                    Provider::Codex => return Err("Codex has no permission modes to switch"),
                    Provider::Pi => return Err("this agent has no permission modes to switch"),
                }
                if !MODES.contains(&mode) {
                    return Err("unknown mode");
                }
                let id = self.next_request();
                self.inner
                    .lock()
                    .unwrap()
                    .modes
                    .insert(id.clone(), mode.to_owned());
                if !self.send(&claude::set_mode(&id, mode)) {
                    return Err("input queue full");
                }
            }
            Some("setModel") => {
                let model = cmd["payload"]["model"].as_str().unwrap_or_default();
                match self.provider {
                    Provider::Acp(_) => return self.acp_choice("model", model),
                    _ if !valid_choice(model) => return Err("unknown model"),
                    Provider::Claude => {
                        let id = self.next_request();
                        self.inner.lock().unwrap().model_reqs.insert(id.clone());
                        if !self.send(&claude::set_model(&id, model)) {
                            return Err("input queue full");
                        }
                    }
                    Provider::Codex => self.publish("run.info", json!({"model":model})),
                    Provider::Pi => {
                        let line = pi::set_model(model).ok_or("unknown model")?;
                        if !self.send(&line) {
                            return Err("input queue full");
                        }
                        self.publish("run.info", json!({"model":model}));
                    }
                }
            }
            Some("setEffort") => {
                let effort = cmd["payload"]["effort"].as_str().unwrap_or_default();
                if !valid_choice(effort) {
                    return Err("unknown effort");
                }
                match self.provider {
                    Provider::Acp(_) => return self.acp_choice("effort", effort),
                    Provider::Pi if !self.send(&pi::set_thinking(effort)) => {
                        return Err("input queue full");
                    }
                    _ => {}
                }
                self.publish("run.info", json!({"effort":effort}));
                // Claude takes effort only at launch: resume the same conversation with it
                if self.provider == Provider::Claude {
                    let run = self.clone();
                    tokio::spawn(async move {
                        if run.stop_and_wait(Duration::from_secs(6)).await {
                            let _ = run.spawn(true);
                        }
                    });
                }
            }
            _ => self.stop(),
        }
        Ok(())
    }

    /// Answer a request the CLI is blocked on, once; a withdrawn or answered request is refused.
    fn answer(&self, p: &Value) -> Reply {
        let id = p["requestId"].as_str().ok_or("requestId required")?;
        if matches!(self.provider, Provider::Acp(_)) {
            return self.acp_answer(id, &p["decision"]);
        }
        let request = self
            .inner
            .lock()
            .unwrap()
            .pending
            .remove(id)
            .ok_or("no such request")?;
        let input = &request["input"];
        let decision = p["decision"].as_str().unwrap_or_default();
        let message = p["message"].as_str().filter(|m| !m.trim().is_empty());
        match self.provider {
            Provider::Claude | Provider::Acp(_) => {}
            Provider::Codex => return self.answer_codex(id, request, decision, p),
            Provider::Pi => return self.answer_choice(id, request, decision),
        }
        let allow = |updated: &Value| json!({"behavior":"allow","updatedInput":updated});
        let deny = |text: &str| json!({"behavior":"deny","message":text});
        let response = match (request["kind"].as_str(), decision) {
            (Some("permission"), "allow") | (Some("plan"), "accept") => allow(input),
            (Some("question"), "answer") => {
                let Some(answers) = p["answers"]
                    .as_object()
                    .filter(|a| a.values().all(Value::is_string))
                else {
                    self.inner
                        .lock()
                        .unwrap()
                        .pending
                        .insert(id.to_owned(), request);
                    return Err("answers must map each question to text");
                };
                let mut updated = input.clone();
                updated["answers"] = Value::Object(answers.clone());
                allow(&updated)
            }
            (Some("plan"), "revise") => deny(&format!(
                "The user wants changes to the plan: {}",
                message.unwrap_or("keep planning")
            )),
            (_, "deny") => deny(message.unwrap_or("The user declined this.")),
            _ => {
                self.inner
                    .lock()
                    .unwrap()
                    .pending
                    .insert(id.to_owned(), request);
                return Err("unknown decision");
            }
        };
        if !self.send(&claude::respond(id, &response)) {
            return Err("input queue full");
        }
        self.publish(
            "interaction.resolved",
            json!({"requestId":id,"decision":decision}),
        );
        Ok(())
    }

    /// Codex's answers: `accept`/`decline` for approvals, answers keyed by question id.
    fn answer_codex(&self, id: &str, request: Value, decision: &str, p: &Value) -> Reply {
        let result = match (request["kind"].as_str(), decision) {
            (Some("permission"), "allow") => json!({"decision":"accept"}),
            (Some("permission"), "deny") => json!({"decision":"decline"}),
            (Some("question"), "answer" | "deny") => {
                let given = p["answers"].as_object().cloned().unwrap_or_default();
                let answers: serde_json::Map<String, Value> = request["input"]["questions"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|q| {
                        let text = given.get(q["question"].as_str()?)?.as_str()?;
                        Some((q["id"].as_str()?.to_owned(), json!({"answers":[text]})))
                    })
                    .collect();
                json!({"answers":answers})
            }
            _ => {
                self.inner
                    .lock()
                    .unwrap()
                    .pending
                    .insert(id.to_owned(), request);
                return Err("unknown decision");
            }
        };
        if !self.send(&codex::respond(&request["rpcId"], &result)) {
            return Err("input queue full");
        }
        self.publish(
            "interaction.resolved",
            json!({"requestId":id,"decision":decision}),
        );
        Ok(())
    }

    /// pi's answers: allow or deny, nothing else is asked.
    fn answer_choice(&self, id: &str, request: Value, decision: &str) -> Reply {
        let allow = match decision {
            "allow" => true,
            "deny" => false,
            _ => {
                self.inner
                    .lock()
                    .unwrap()
                    .pending
                    .insert(id.to_owned(), request);
                return Err("unknown decision");
            }
        };
        let line = pi::ui_response(id, Some(allow));
        if !self.send(&line) {
            self.inner
                .lock()
                .unwrap()
                .pending
                .insert(id.to_owned(), request);
            return Err("input queue full");
        }
        self.publish(
            "interaction.resolved",
            json!({"requestId":id,"decision":decision}),
        );
        Ok(())
    }

    /// End the child: close its input, then signal its process group if it lingers.
    pub fn stop(&self) {
        Self::stop_child(&mut self.inner.lock().unwrap());
    }

    fn stop_child(inner: &mut Inner) {
        inner.stopping = true;
        inner.stdin = None;
        if let Some(pid) = inner.child_pid {
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_secs(2)).await;
                signal_group(pid, libc::SIGTERM);
                tokio::time::sleep(Duration::from_secs(2)).await;
                signal_group(pid, libc::SIGKILL);
            });
        }
    }

    /// Kill the child's whole process group now, for app shutdown.
    pub fn kill(&self) {
        let mut inner = self.inner.lock().unwrap();
        inner.stopping = true;
        inner.stdin = None;
        if let Some(pid) = inner.child_pid {
            signal_group(pid, libc::SIGKILL);
        }
    }

    /// What survives a restart: enough to resume the conversation in its folder and mode.
    pub fn record(&self) -> Value {
        let inner = self.inner.lock().unwrap();
        json!({
            "id":self.id,"provider":self.provider.name(),"cwd":self.cwd,"sessionId":inner.state.session,
            "canLoad":inner.state.can_load,
            "mode":inner.state.mode,"model":inner.state.model,"effort":inner.state.effort,"account":inner.state.account,"hook":inner.hook,"relay":inner.relay,"bot":inner.bot,
            "sandbox":inner.sandbox.as_ref().map(|s| &s.bot),"startedFrom":inner.started_from,
            "handoff":inner.handoff,"move":inner.state.moving.as_ref().map(Move::to_json),
        })
    }

    pub(super) fn terminal_command(&self) -> Option<String> {
        let i = self.inner.lock().unwrap();
        i.state
            .terminal_resume
            .then(|| {
                self.provider
                    .resume_command(&i.state.session, i.state.account.as_deref())
            })
            .flatten()
    }

    /// Claude Code's config dir, for an account other than the default.
    pub fn account(&self) -> Option<PathBuf> {
        self.inner.lock().unwrap().state.account.clone()
    }

    pub(super) fn restore_can_load(&self, value: Option<bool>) {
        self.inner.lock().unwrap().state.can_load = value;
    }

    pub fn session(&self) -> String {
        self.inner.lock().unwrap().state.session.clone()
    }

    pub fn running(&self) -> bool {
        self.inner.lock().unwrap().stdin.is_some()
    }

    /// Ready for the next prompt with nothing pending: the only state a handoff may leave.
    pub fn idle(&self) -> bool {
        let inner = self.inner.lock().unwrap();
        inner.state.status == "ready" && inner.pending.is_empty()
    }

    /// Waiting on a person: a permission or a question is pending.
    pub fn asking(&self) -> bool {
        !self.inner.lock().unwrap().state.interactions.is_empty()
    }

    /// Stop the child and wait for it to be reaped, up to `limit`.
    pub async fn stop_and_wait(&self, limit: Duration) -> bool {
        self.stop();
        let deadline = tokio::time::Instant::now() + limit;
        while self.inner.lock().unwrap().child_pid.is_some() {
            if tokio::time::Instant::now() > deadline {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        true
    }

    /// This run in the fleet's agent shape: its folder's name only, never the path.
    pub fn fleet(&self) -> Value {
        let inner = self.inner.lock().unwrap();
        let folder = self.cwd.file_name().unwrap_or_default().to_string_lossy();
        let status = inner.state.status;
        json!({
            "id": self.id,
            "kind": "run",
            "agent": self.provider.name(),
            "title": folder,
            "busy": matches!(status, "busy" | "starting"),
            "asleep": status == "stopped",
            "waiting": (!inner.pending.is_empty()).then_some("waiting on you"),
        })
    }

    /// Where it stands and its answer to the last prompt, for whoever started it to read.
    pub fn report(&self) -> Value {
        let mut report = self.summary();
        let inner = self.inner.lock().unwrap();
        let last = |kind: &str| {
            let since = inner.state.items.iter().rev();
            since
                .take_while(|i| i["kind"] != "user")
                .filter(|i| i["kind"] == kind)
                .find_map(|i| i["text"].as_str().filter(|t| !t.trim().is_empty()))
        };
        let answer = last("assistant");
        // Codex and Pi warn of what failed, Gemini and Vibe note it, Claude Code answers with it
        let failed = (inner.state.outcome.as_deref() == Some("error"))
            .then(|| inner.state.warning.as_deref().or_else(|| last("note")))
            .map(|why| why.or(answer).unwrap_or("its last turn failed"));
        report["failed"] = json!(failed.map(|t| t.chars().take(ANSWER).collect::<String>()));
        report["answer"] = json!(answer.map(|t| t.chars().take(ANSWER).collect::<String>()));
        report["waiting"] = json!(!inner.pending.is_empty());
        report["queued"] = json!(inner.inbox.len());
        report
    }

    pub fn summary(&self) -> Value {
        let inner = self.inner.lock().unwrap();
        let state = &inner.state;
        // Keep tool inputs in the conversation, out of the list of runs.
        let waiting = state
            .interactions
            .first()
            .map(|request| json!({"kind":request["kind"],"since":request["since"]}));
        json!({
            "id":self.id, "provider":self.provider.name(), "cwd":self.cwd, "epoch":inner.epoch,
            "status":state.status, "sessionId":state.session, "bot":inner.bot, "account":state.account,
            "model":state.model, "waiting":waiting, "move":state.moving.as_ref().map(Move::to_json),
        })
    }

    async fn supervise(
        self: Arc<Self>,
        mut child: Child,
        stdout: tokio::process::ChildStdout,
        errors: tokio::task::JoinHandle<()>,
        init: String,
    ) {
        let mut reader = BufReader::new(stdout);
        let mut buf = Vec::new();
        let mut init_id = Some(init);
        loop {
            match next_line(&mut reader, &mut buf).await {
                Ok(None) | Err(_) => break,
                Ok(Some(false)) => {
                    self.publish("run.warning", json!({"text":"dropped an oversized frame"}));
                }
                Ok(Some(true)) => {
                    let line = String::from_utf8_lossy(&buf);
                    if line.trim().is_empty() {
                        continue;
                    }
                    let decoded = match self.provider {
                        Provider::Claude => {
                            claude::decode(&line).map(|f| self.frame(f, &mut init_id))
                        }
                        Provider::Acp(_) => codex::decode(&line).map(|m| self.acp_message(m)),
                        Provider::Codex => codex::decode(&line).map(|m| self.codex(m)),
                        Provider::Pi => pi::decode(&line).map(|e| self.pi(&e)),
                    };
                    if decoded.is_none() {
                        self.publish("run.warning", json!({"text":"skipped a malformed frame"}));
                    }
                }
            }
        }
        let code = child.wait().await.ok().and_then(|s| s.code());
        // the exit reason is usually the last thing on stderr
        let _ = tokio::time::timeout(Duration::from_secs(1), errors).await;
        let expired: Vec<String> = self
            .inner
            .lock()
            .unwrap()
            .pending
            .drain()
            .map(|(id, _)| id)
            .collect();
        for id in expired {
            self.publish(
                "interaction.cancelled",
                json!({"requestId":id,"reason":"exited"}),
            );
        }
        let mut inner = self.inner.lock().unwrap();
        inner.stdin = None;
        inner.child_pid = None;
        inner.guard = None;
        if let Some((items, dropped)) = inner.acp.previous.take() {
            inner.state.items = items;
            inner.state.dropped = dropped;
            inner.state.partial.clear();
            // Reconnecting clients must also see the history restored after a failed load.
            inner.ring.clear();
            inner.seq += 1;
            let _ = self.tx.send(snapshot(&inner));
        }
        let status = if inner.stopping {
            json!({"status":"stopped","code":code})
        } else {
            let error = inner.state.error.clone().unwrap_or_else(|| {
                if inner.state.stderr.is_empty() {
                    format!(
                        "the agent exited (code {})",
                        code.map_or("none".into(), |c| c.to_string())
                    )
                } else {
                    inner
                        .state
                        .stderr
                        .iter()
                        .cloned()
                        .collect::<Vec<_>>()
                        .join("\n")
                }
            });
            json!({"status":"failed","code":code,"error":error})
        };
        self.emit(&mut inner, "run.state", status);
    }

    fn frame(&self, frame: Frame, init_id: &mut Option<String>) {
        match frame {
            Frame::Init {
                session,
                model,
                mode,
            } => {
                // a resume must continue the same conversation, not fork a new one
                let expected = self.inner.lock().unwrap().state.session.clone();
                if session.as_deref().is_some_and(|got| got != expected) {
                    self.publish(
                        "run.warning",
                        json!({"text":format!("Claude reports session {} instead of {expected}", session.as_deref().unwrap_or_default())}),
                    );
                }
                self.publish(
                    "run.info",
                    json!({"sessionId":session,"model":model,"mode":mode}),
                );
            }
            Frame::Delta(text) => self.publish("item.delta", json!({"text":text})),
            Frame::Message(event) => {
                for mut item in claude_items(&event) {
                    // stream-json frames carry no time; the arrival time gives turns a duration
                    if item.get("ts").is_none() {
                        item["ts"] = now().into();
                    }
                    self.publish("item.completed", item);
                }
            }
            Frame::Result {
                error,
                subtype,
                cost,
            } => {
                let outcome = if self.inner.lock().unwrap().state.status == "interrupting" {
                    "interrupted"
                } else if error {
                    "error"
                } else {
                    "success"
                };
                self.publish(
                    "turn.finished",
                    json!({"outcome":outcome,"subtype":subtype,"cost":cost}),
                );
            }
            Frame::Request { id, subtype, body } if subtype == "can_use_tool" => {
                let kind = match body["tool_name"].as_str() {
                    Some("AskUserQuestion") => "question",
                    Some("ExitPlanMode") => "plan",
                    _ => "permission",
                };
                let request = json!({
                    "requestId": id, "kind": kind, "tool": body["tool_name"],
                    "toolUseId": body["tool_use_id"], "input": body["input"],
                });
                self.inner
                    .lock()
                    .unwrap()
                    .pending
                    .insert(id, request.clone());
                self.publish("interaction.requested", request);
            }
            Frame::Request { id, subtype, body } => {
                // a blocking request with no UI must fail, not leave the turn hanging
                self.send(&claude::refuse(
                    &id,
                    "Trame's agent view can't answer this request",
                ));
                self.publish(
                    "interaction.denied",
                    json!({"requestId":id,"subtype":subtype,"tool":body["tool_name"]}),
                );
            }
            Frame::Response { id, error, body } => {
                // taken out of the lock first: publish locks it again
                let (mode, model) = {
                    let mut inner = self.inner.lock().unwrap();
                    (inner.modes.remove(&id), inner.model_reqs.remove(&id))
                };
                if init_id.as_deref() == Some(id.as_str()) {
                    *init_id = None;
                    match error {
                        None => {
                            // the CLI says which mode it starts in and which models it offers
                            let models: Vec<Value> = body["models"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .map(|m| json!({
                                    "value": m["value"], "resolved": m["resolvedModel"], "label": m["displayName"], "description": m["description"],
                                    "efforts": m["supportedEffortLevels"],
                                }))
                                .collect();
                            // the CLI doesn't say its effort: it starts at the one its settings give
                            let (effort, account) = {
                                let st = &self.inner.lock().unwrap().state;
                                (st.effort.clone(), st.account.clone())
                            };
                            let effort = effort
                                .or_else(|| claude::default_effort(&self.cwd, account.as_deref()));
                            self.publish(
                                "run.info",
                                json!({"mode":body["current_permission_mode"],"models":models,"effort":effort}),
                            );
                            self.status("ready");
                        }
                        Some(e) => self.publish("run.state", json!({"status":"failed","error":e})),
                    }
                } else if let Some(mode) = mode.filter(|_| error.is_none()) {
                    self.publish("run.info", json!({"mode":mode}));
                } else if model && error.is_none() {
                    self.publish("run.info", json!({"model":body["model"]}));
                } else if let Some(e) = error {
                    self.publish("run.warning", json!({"text":e,"requestId":id}));
                }
            }
            Frame::Mode(mode) => self.publish("run.info", json!({"mode":mode})),
            Frame::Cancel(id) => {
                // withdrawn by the CLI: a late answer must not reach it
                if self.inner.lock().unwrap().pending.remove(&id).is_some() {
                    self.publish("interaction.cancelled", json!({"requestId":id}));
                }
            }
            Frame::Other(_) => {}
        }
    }
}

impl Run {
    /// Opens the Codex thread; `turns` lets a resumed one come with its turns.
    fn codex_thread(&self, turns: bool) {
        let (cwd, resume, instructions) = {
            let inner = self.inner.lock().unwrap();
            (
                inner.state.cwd.clone(),
                inner.resuming.then(|| inner.state.session.clone()),
                inner.state.instructions.clone(),
            )
        };
        let (method, mut params) = codex::thread(&cwd, resume.as_deref(), instructions.as_deref());
        if turns && let Some(params) = params.as_object_mut() {
            params.remove("excludeTurns");
        }
        self.send(&codex::request(self.rpc(Rpc::Thread), method, &params));
    }

    /// Codex runs but not the conversation: ends it, as nothing more will come.
    fn codex_failed(&self, error: &str) {
        let mut inner = self.inner.lock().unwrap();
        self.emit(
            &mut inner,
            "run.state",
            json!({"status":"failed","error":error}),
        );
        inner.stdin = None;
        if let Some(pid) = inner.child_pid {
            signal_group(pid, libc::SIGKILL);
        }
    }

    fn codex(&self, msg: Msg) {
        match msg {
            Msg::Response { id, result, error } => {
                let purpose = id
                    .as_u64()
                    .and_then(|id| self.inner.lock().unwrap().rpc.remove(&id));
                match (purpose, error) {
                    (Some(Rpc::Initialize), None) => {
                        self.send(&codex::notify("initialized"));
                        self.codex_thread(false);
                    }
                    // Codex before 0.152 leaves the turns out for experimental clients only
                    (Some(Rpc::Thread), Some(e)) if e.contains("excludeTurns") => {
                        self.codex_thread(true);
                    }
                    (Some(Rpc::Thread), None) => {
                        let thread = result["thread"]["id"]
                            .as_str()
                            .unwrap_or_default()
                            .to_owned();
                        let expected = self.session();
                        if self.inner.lock().unwrap().resuming && thread != expected {
                            return self.codex_failed(&format!(
                                "Codex opened the conversation {thread} instead of {expected}"
                            ));
                        }
                        // each turn names its model and effort: the ones asked for, else Codex's own
                        let (model, effort) = {
                            let state = &self.inner.lock().unwrap().state;
                            (state.model.clone(), state.effort.clone())
                        };
                        self.publish(
                            "run.info",
                            json!({
                                "sessionId": thread,
                                "model": model.map_or_else(|| result["model"].clone(), Value::from),
                                "effort": effort.map_or_else(|| result["reasoningEffort"].clone(), Value::from),
                            }),
                        );
                        self.status("ready");
                        // the models and efforts offered, for the pickers
                        self.send(&codex::request(
                            self.rpc(Rpc::Models),
                            "model/list",
                            &json!({}),
                        ));
                    }
                    (Some(Rpc::Models), None) => {
                        let models: Vec<Value> = result["data"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter(|m| m["hidden"] != true)
                            .map(|m| {
                                let efforts: Vec<Value> = m["supportedReasoningEfforts"]
                                    .as_array()
                                    .into_iter()
                                    .flatten()
                                    .map(|e| e["reasoningEffort"].clone())
                                    .collect();
                                json!({"value":m["model"],"label":m["displayName"],"description":m["description"],"efforts":efforts,"images":images::taken(&m["inputModalities"])})
                            })
                            .collect();
                        self.publish("run.info", json!({"models":models}));
                    }
                    (Some(Rpc::Initialize | Rpc::Thread), Some(e)) => self.codex_failed(&e),
                    (Some(Rpc::Turn), Some(e)) => {
                        self.publish("run.warning", json!({"text":e}));
                        self.publish(
                            "turn.finished",
                            json!({"outcome":"error","subtype":"rejected"}),
                        );
                    }
                    (Some(Rpc::Turn), None) => {
                        self.inner.lock().unwrap().codex_turn =
                            result["turn"]["id"].as_str().map(str::to_owned);
                    }
                    (_, Some(e)) => self.publish("run.warning", json!({"text":e})),
                    _ => {}
                }
            }
            Msg::Notification { method, params } => match method.as_str() {
                "item/agentMessage/delta" => {
                    self.publish("item.delta", json!({"text":params["delta"]}));
                }
                // a file change is shown in its approval before it completes
                "item/started" if params["item"]["type"] == "fileChange" => {
                    let id = params["item"]["id"].as_str().unwrap_or_default().to_owned();
                    let patch = codex::patch(&params["item"]["changes"]);
                    self.inner.lock().unwrap().patches.insert(id, patch);
                }
                "item/completed" => {
                    for mut item in codex::items(&params["item"]) {
                        item["ts"] = now().into();
                        self.publish("item.completed", item);
                    }
                }
                "turn/started" => {
                    self.inner.lock().unwrap().codex_turn =
                        params["turn"]["id"].as_str().map(str::to_owned);
                }
                "turn/completed" => {
                    self.inner.lock().unwrap().codex_turn = None;
                    let outcome = match params["turn"]["status"].as_str() {
                        Some("completed") => "success",
                        Some("interrupted") => "interrupted",
                        _ => "error",
                    };
                    self.publish(
                        "turn.finished",
                        json!({"outcome":outcome,"subtype":params["turn"]["status"]}),
                    );
                }
                "error" if params["willRetry"] != true => {
                    self.publish("run.warning", json!({"text":params["error"]["message"]}));
                }
                // answered elsewhere or withdrawn: a late answer must not reach Codex
                "serverRequest/resolved" => {
                    let id = request_key(&params["requestId"]);
                    if self.inner.lock().unwrap().pending.remove(&id).is_some() {
                        self.publish("interaction.cancelled", json!({"requestId":id}));
                    }
                }
                _ => {}
            },
            Msg::Request { id, method, params } => {
                let key = request_key(&id);
                let request = match method.as_str() {
                    "item/commandExecution/requestApproval" => Some(json!({
                        "kind": "permission", "tool": "Bash",
                        "input": {"command": params["command"], "cwd": params["cwd"], "description": params["reason"]},
                    })),
                    "item/fileChange/requestApproval" => {
                        let item = params["itemId"].as_str().unwrap_or_default();
                        let patch = self
                            .inner
                            .lock()
                            .unwrap()
                            .patches
                            .get(item)
                            .cloned()
                            .unwrap_or_default();
                        Some(
                            json!({"kind":"permission","tool":"apply_patch","input":{"input":patch,"description":params["reason"]}}),
                        )
                    }
                    "item/tool/requestUserInput" => {
                        let questions: Vec<Value> = params["questions"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .map(|q| {
                                json!({
                                    "id": q["id"], "question": q["question"], "header": q["header"], "multiSelect": false,
                                    "options": q["options"].as_array().map(|o| o.iter().map(|o| json!({"label":o["label"],"description":o["description"]})).collect::<Vec<_>>()),
                                })
                            })
                            .collect();
                        Some(
                            json!({"kind":"question","tool":"request_user_input","input":{"questions":questions}}),
                        )
                    }
                    _ => None,
                };
                if let Some(mut request) = request {
                    request["requestId"] = key.clone().into();
                    request["rpcId"] = id;
                    self.inner
                        .lock()
                        .unwrap()
                        .pending
                        .insert(key, request.clone());
                    self.publish("interaction.requested", request);
                } else {
                    // a blocking request with no UI must fail, not leave the turn hanging
                    self.send(&codex::refuse(
                        &id,
                        "Trame's agent view can't answer this request",
                    ));
                    self.publish(
                        "interaction.denied",
                        json!({"requestId":key,"subtype":method}),
                    );
                }
            }
        }
    }
}

impl Run {
    fn pi(&self, event: &Value) {
        let failed = || event["error"].as_str().unwrap_or("pi refused the command");
        match event["type"].as_str() {
            Some("response") => match (event["command"].as_str(), event["success"] == true) {
                (Some("get_state"), true) => {
                    let model = &event["data"]["model"];
                    // until the list comes, the one it runs on: a prompt may be faster
                    self.publish(
                        "run.info",
                        json!({"model":pi::model(model),"effort":event["data"]["thinkingLevel"],"models":pi::models(&json!({"models":[model]}))}),
                    );
                    self.status("ready");
                    self.send(&pi::command("get_available_models"));
                }
                (Some("get_state"), false) => {
                    self.publish("run.state", json!({"status":"failed","error":failed()}));
                }
                (Some("get_available_models"), true) => {
                    self.publish("run.info", json!({"models":pi::models(&event["data"])}));
                }
                (Some("prompt"), false) => {
                    self.publish("run.warning", json!({"text":failed()}));
                    self.publish(
                        "turn.finished",
                        json!({"outcome":"error","subtype":"rejected"}),
                    );
                }
                // an extension took the prompt: no agent turn follows
                (Some("prompt"), true) if event["data"]["disposition"] == "handled" => {
                    self.publish(
                        "turn.finished",
                        json!({"outcome":"success","subtype":"handled"}),
                    );
                }
                (_, false) => self.publish("run.warning", json!({"text":failed()})),
                _ => {}
            },
            Some("message_update") if event["assistantMessageEvent"]["type"] == "text_delta" => {
                self.publish(
                    "item.delta",
                    json!({"text":event["assistantMessageEvent"]["delta"]}),
                );
            }
            Some("message_end") if event["message"]["role"] == "assistant" => {
                let message = &event["message"];
                for mut item in pi::items(message) {
                    item["ts"] = now().into();
                    self.publish("item.completed", item);
                }
                let failed = message["stopReason"] == "error";
                // a retry that succeeds clears the failure
                self.inner.lock().unwrap().turn_error = failed;
                if failed {
                    let text = message["errorMessage"]
                        .as_str()
                        .unwrap_or("the model call failed");
                    self.publish("run.warning", json!({"text":text}));
                }
            }
            Some("tool_execution_end") => {
                let mut item = pi::result(event);
                item["ts"] = now().into();
                self.publish("item.completed", item);
            }
            Some("agent_settled") => {
                let (status, error) = {
                    let inner = self.inner.lock().unwrap();
                    (inner.state.status, inner.turn_error)
                };
                let outcome = match status {
                    "interrupting" => "interrupted",
                    "busy" if event["aborted"] == true => "interrupted",
                    "busy" if error => "error",
                    "busy" => "success",
                    _ => return,
                };
                self.publish("turn.finished", json!({"outcome":outcome}));
            }
            Some("extension_ui_request") => {
                let id = event["id"].as_str().unwrap_or_default().to_owned();
                match event["method"].as_str() {
                    Some("confirm") => {
                        let description = [event["title"].as_str(), event["message"].as_str()]
                            .into_iter()
                            .flatten()
                            .collect::<Vec<_>>()
                            .join("\n");
                        let request = json!({
                            "requestId": id, "kind": "permission", "tool": "confirm",
                            "input": {"description": description},
                        });
                        self.inner
                            .lock()
                            .unwrap()
                            .pending
                            .insert(id, request.clone());
                        self.publish("interaction.requested", request);
                    }
                    // dialogs with no UI here are cancelled, not left hanging
                    Some(method @ ("select" | "input" | "editor")) => {
                        self.send(&pi::ui_response(&id, None));
                        self.publish(
                            "interaction.denied",
                            json!({"requestId":id,"subtype":method}),
                        );
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }
}

/// A model or effort name as the CLIs spell them: `claude-opus-5-5`, `gpt-6.2`, `zai/glm-5.3`, `xhigh`.
pub(crate) fn valid_choice(v: &str) -> bool {
    !v.is_empty()
        && v.len() <= 80
        && v.chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_.:[]/".contains(c))
}

/// A JSON-RPC id as the string key clients answer by.
fn request_key(id: &Value) -> String {
    id.as_str().map_or_else(|| id.to_string(), str::to_owned)
}

fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn snapshot(inner: &Inner) -> Value {
    json!({"type":"snapshot","epoch":inner.epoch,"seq":inner.seq,"writer":inner.writer,"writerOn":inner.writer_on,"state":inner.state.to_json()})
}

fn lease_frame(inner: &Inner) -> Value {
    json!({"type":"lease","writer":inner.writer,"writerOn":inner.writer_on})
}

/// The reducer: what each event changes in the state a snapshot carries.
fn apply(state: &mut State, kind: &str, p: &Value) {
    match kind {
        "run.state" => {
            if let Some(status) = p["status"].as_str() {
                state.status = match status {
                    "ready" => "ready",
                    "busy" => "busy",
                    "interrupting" => "interrupting",
                    "stopped" => "stopped",
                    "failed" => "failed",
                    _ => "starting",
                };
            }
            if let Some(e) = p["error"].as_str() {
                state.error = Some(e.to_owned());
            }
        }
        "run.info" => {
            if let Some(s) = p["sessionId"].as_str() {
                s.clone_into(&mut state.session);
            }
            state.model = p["model"]
                .as_str()
                .map(str::to_owned)
                .or(state.model.take());
            state.mode = p["mode"].as_str().map(str::to_owned).or(state.mode.take());
            if let Some(e) = p["effort"].as_str() {
                state.effort = Some(e.to_owned());
            }
            if let Some(commands) = p["commands"].as_array() {
                commands.clone_into(&mut state.commands);
            }
            if let Some(modes) = p["modes"].as_array() {
                modes.clone_into(&mut state.modes);
            }
            if let Some(models) = p["models"].as_array() {
                models.clone_into(&mut state.models);
            }
        }
        "turn.started" => {
            state.turn += 1;
            state.outcome = None;
            state.warning = None;
            state.status = "busy";
            state.partial.clear();
        }
        "turn.finished" => {
            state.outcome = p["outcome"].as_str().map(str::to_owned);
            state.status = "ready";
            state.partial.clear();
        }
        "run.warning" => state.warning = p["text"].as_str().map(str::to_owned),
        "interaction.requested" => state.interactions.push(p.clone()),
        "inbox.queued" => state.queued += 1,
        "relay.state" => {
            state.relay = p["on"] == true;
            state.relay_error = p["error"].as_str().map(str::to_owned);
        }
        "inbox.delivered" => state.queued = state.queued.saturating_sub(1),
        "interaction.resolved" | "interaction.cancelled" => {
            state
                .interactions
                .retain(|i| i["requestId"] != p["requestId"]);
        }
        "item.delta" => state
            .partial
            .push_str(p["text"].as_str().unwrap_or_default()),
        "item.completed" => {
            if p["kind"] == "assistant" {
                state.partial.clear();
            }
            state.items.push_back(p.clone());
            if state.items.len() > ITEMS {
                state.items.pop_front();
                state.dropped += 1;
            }
        }
        _ => {}
    }
}

/// Read one newline-terminated line into `buf`: `Some(true)` for a line, `Some(false)` when it
/// exceeded `MAX_LINE` and was dropped, `None` at end of stream.
async fn next_line<R: AsyncBufRead + Unpin>(
    r: &mut R,
    buf: &mut Vec<u8>,
) -> std::io::Result<Option<bool>> {
    buf.clear();
    let mut over = false;
    loop {
        let chunk = r.fill_buf().await?;
        if chunk.is_empty() {
            return Ok((over || !buf.is_empty()).then_some(!over));
        }
        if let Some(i) = chunk.iter().position(|&b| b == b'\n') {
            if !over {
                buf.extend_from_slice(&chunk[..i]);
            }
            r.consume(i + 1);
            if buf.len() > MAX_LINE {
                buf.clear();
                over = true;
            }
            return Ok(Some(!over));
        }
        let n = chunk.len();
        if !over {
            buf.extend_from_slice(chunk);
            if buf.len() > MAX_LINE {
                over = true;
                buf.clear();
            }
        }
        r.consume(n);
    }
}

async fn write_stdin(mut stdin: tokio::process::ChildStdin, mut rx: mpsc::Receiver<Value>) {
    while let Some(line) = rx.recv().await {
        let line = line.to_string();
        if stdin.write_all(line.as_bytes()).await.is_err() || stdin.write_all(b"\n").await.is_err()
        {
            return;
        }
        if stdin.flush().await.is_err() {
            return;
        }
    }
    // every sender dropped: closing stdin tells the CLI to finish
}

async fn read_stderr(run: Arc<Run>, stderr: tokio::process::ChildStderr) {
    let mut lines = BufReader::new(stderr).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let mut inner = run.inner.lock().unwrap();
        inner.state.stderr.push_back(line);
        if inner.state.stderr.len() > STDERR_LINES {
            inner.state.stderr.pop_front();
        }
    }
}

#[allow(unsafe_code, reason = "libc::kill on the child's own process group")]
fn signal_group(pid: i32, sig: i32) {
    if pid > 1 {
        unsafe { libc::kill(-pid, sig) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn in_shell_path_finds_the_binary_behind_a_shell_function() {
        let dir =
            std::env::temp_dir().join(format!("trame-path-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("claude"), "").unwrap();
        let bin = dir.join("claude").to_string_lossy().into_owned();
        // a profile's greeting, then the PATH; `command -v claude` would have printed just "claude"
        let out = format!(
            "Welcome back\nclaude\n{PATH_MARK}/nowhere:{}:relative\n",
            dir.display()
        );
        assert_eq!(in_shell_path(&out, "claude"), Some(bin));
        assert_eq!(in_shell_path(&out, "codex"), None);
        assert_eq!(in_shell_path("claude\n", "claude"), None);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_report_says_why_the_last_turn_failed() {
        let said = |kind: &str, text: &str| ("item.completed", json!({"kind":kind,"text":text}));
        let warned = ("run.warning", json!({"text":"token expired"}));
        for (events, outcome, failed) in [
            (vec![warned.clone()], "error", json!("token expired")),
            (vec![said("note", "quota")], "error", json!("quota")),
            (
                vec![said("assistant", "Invalid API key")],
                "error",
                json!("Invalid API key"),
            ),
            (vec![], "error", json!("its last turn failed")),
            // a warning alone is no failure
            (
                vec![warned, said("assistant", "ok")],
                "success",
                Value::Null,
            ),
        ] {
            let run = Run::new(
                "test".into(),
                PathBuf::new(),
                Provider::Codex,
                None,
                Launch::default(),
                None,
                vec![],
            );
            run.publish("turn.started", json!({}));
            for (kind, payload) in events {
                run.publish(kind, payload);
            }
            run.publish("turn.finished", json!({"outcome":outcome}));
            assert_eq!(run.report()["failed"], failed);
            // the next turn starts afresh
            run.publish("turn.started", json!({}));
            assert_eq!(run.report()["failed"], Value::Null);
        }
    }

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n";
    const PNG_DATA: &str = "iVBORw0KGgo=";

    /// A run ready for a prompt from the lease returned, and what its agent would read.
    fn ready_run(provider: &str) -> (Arc<Run>, mpsc::Receiver<Value>, u64) {
        let run = Run::new(
            "test".into(),
            PathBuf::new(),
            Provider::parse(provider).unwrap(),
            Some("s".into()),
            Launch::default(),
            None,
            vec![],
        );
        let (stdin, reader) = mpsc::channel(STDIN_QUEUE);
        {
            let mut inner = run.inner.lock().unwrap();
            inner.stdin = Some(stdin);
            inner.acp.images = true;
        }
        run.status("ready");
        let lease = run.attach(None, None, Claim::Take, None).lease;
        (run, reader, lease)
    }

    fn prompt(run: &Arc<Run>, lease: u64, text: &str, images: Value) -> Reply {
        let mut cmd = json!({"commandId":uuid::Uuid::new_v4().to_string(),"epoch":"","kind":"prompt","payload":{"text":text}});
        cmd["payload"]["images"] = images;
        run.command(lease, &cmd)
    }

    #[tokio::test]
    async fn each_agent_gets_a_prompts_images_in_its_own_shape_and_nobody_else_sees_them() {
        type Line = fn(Value) -> Value;
        let acp_image = json!({"type":"image","mimeType":"image/png","data":PNG_DATA});
        let acp_line: Line = |c| json!({"jsonrpc":"2.0","id":1,"method":"session/prompt","params":{"sessionId":"s","prompt":c}});
        let claude_line: Line = |c| json!({"type":"user","message":{"role":"user","content":c},"parent_tool_use_id":null});
        let codex_line: Line = |c| json!({"id":1,"method":"turn/start","params":{"threadId":"s","model":null,"effort":null,"input":c}});
        let pi_line: Line = |c| json!({"id":"prompt","type":"prompt","images":c});
        let words = json!({"type":"text","text":"look"});
        for (agent, image, words, line) in [
            (
                "claude",
                json!({"type":"image","source":{"type":"base64","media_type":"image/png","data":PNG_DATA}}),
                Some(words.clone()),
                claude_line,
            ),
            (
                "codex",
                json!({"type":"image","url":format!("data:image/png;base64,{PNG_DATA}")}),
                Some(json!({"type":"text","text":"look","text_elements":[]})),
                codex_line,
            ),
            ("agy", acp_image.clone(), Some(words.clone()), acp_line),
            ("vibe", acp_image.clone(), Some(words), acp_line),
            // its text stands beside the images
            ("pi", acp_image, None, pi_line),
        ] {
            for (text, said) in [("look", "look"), (" ", "")] {
                let (run, mut sent, lease) = ready_run(agent);
                let id = run.hold_image("image/png", PNG);
                assert_eq!(prompt(&run, lease, text, json!([id])), Ok(()));
                let mut content = vec![image.clone()];
                content.extend(words.clone().filter(|_| !said.is_empty()));
                let mut want = line(content.into());
                if agent == "pi" {
                    want["message"] = said.into();
                }
                assert_eq!(sent.try_recv().unwrap(), want, "{agent} {text:?}");

                let inner = run.inner.lock().unwrap();
                let item = inner.state.items.back().unwrap();
                assert_eq!((&item["images"], &item["text"]), (&json!(1), &json!(said)));
                let events = json!(inner.ring);
                let state = snapshot(&inner);
                drop(inner);
                for shown in [events, state, run.record(), run.summary(), run.report()] {
                    let shown = shown.to_string();
                    assert!(!shown.contains(PNG_DATA) && !shown.contains(&id), "{shown}");
                }
            }
        }
    }

    #[tokio::test]
    async fn a_sent_image_is_shown_by_its_small_picture() {
        let (run, mut sent, lease) = ready_run("claude");
        let id = run.hold_image("image/png", PNG);
        let picture =
            json!({"name":"a.png","width":9,"height":12,"thumb":"data:image/png;base64,AAAA"});
        let ask = |pictures: Value| {
            let cmd = json!({"commandId":uuid::Uuid::new_v4().to_string(),"epoch":"","kind":"prompt","payload":{"text":"","images":[id],"pictures":pictures}});
            run.command(lease, &cmd)
        };
        let two = json!([picture, picture]);
        assert_eq!(ask(two), Err("a small picture of this message is not one"));
        assert!(sent.try_recv().is_err());
        assert_eq!(ask(json!([picture])), Ok(()), "the image was kept");
        assert!(!sent.try_recv().unwrap().to_string().contains("AAAA"));
        let item = run
            .inner
            .lock()
            .unwrap()
            .state
            .items
            .back()
            .unwrap()
            .clone();
        assert_eq!(
            (&item["images"], &item["pictures"]),
            (&json!(1), &json!([picture]))
        );
    }

    #[tokio::test]
    async fn a_refused_prompt_keeps_its_images_and_an_accepted_one_uses_them_up() {
        const GONE: &str = "an image of this message is no longer held: send it again";
        let (run, mut sent, lease) = ready_run("agy");
        let id = run.hold_image("image/png", PNG);
        let one = json!([id]);
        for (lease, status, takes, images, want) in [
            (0, "ready", true, &one, Err("not the writer")),
            (lease, "busy", true, &one, Err("busy")),
            (
                lease,
                "ready",
                false,
                &one,
                Err("this agent does not take images"),
            ),
            (lease, "ready", true, &json!([id, "made-up"]), Err(GONE)),
            (lease, "ready", true, &json!([1]), Err(GONE)),
            (
                lease,
                "ready",
                true,
                &json!(vec![&id; 7]),
                Err("a message takes up to 6 images"),
            ),
            (lease, "ready", true, &json!([]), Err("empty prompt")),
            (lease, "ready", true, &one, Ok(())),
            (lease, "ready", true, &one, Err(GONE)),
        ] {
            let rpc = run.rpc(Rpc::Initialize);
            run.acp_message(Msg::Response {
                id: rpc.into(),
                result: json!({"protocolVersion":1,"agentCapabilities":{"loadSession":true,"promptCapabilities":{"image":takes}}}),
                error: None,
            });
            assert_eq!(sent.try_recv().unwrap()["method"], "session/new");
            run.status(status);
            assert_eq!(prompt(&run, lease, "", images.clone()), want);
            assert_eq!(sent.try_recv().is_ok(), want.is_ok(), "{want:?}");
        }
    }

    #[tokio::test]
    async fn images_go_only_to_a_model_not_listed_as_text_only() {
        const REFUSED: Reply = Err("this agent does not take images");
        for (agent, model, want) in [
            ("pi", "p/text", REFUSED),
            ("pi", "p/sees", Ok(())),
            ("pi", "p/silent", Ok(())),
            ("pi", "p/unlisted", Ok(())),
            ("codex", "text", REFUSED),
            ("codex", "sees", Ok(())),
            ("codex", "silent", Ok(())),
        ] {
            let (run, mut sent, lease) = ready_run(agent);
            let id = run.hold_image("image/png", PNG);
            let switch = |model: &str| {
                let cmd = json!({"commandId":uuid::Uuid::new_v4().to_string(),"epoch":"","kind":"setModel","payload":{"model":model}});
                run.command(lease, &cmd)
            };
            if agent == "pi" {
                let text = json!({"provider":"p","id":"text","input":["text"]});
                let sees = json!({"provider":"p","id":"sees","input":["text","image"]});
                let answer = |command: &str, data: Value| json!({"type":"response","command":command,"success":true,"data":data});
                run.pi(&answer("get_state", json!({"model":text})));
                // before the list is there
                assert_eq!(prompt(&run, lease, "", json!([id])), REFUSED);
                let models = json!({"models":[text, sees, {"provider":"p","id":"silent"}]});
                run.pi(&answer("get_available_models", models));
            } else {
                run.codex(Msg::Response {
                    id: run.rpc(Rpc::Models).into(),
                    result: json!({"data":[
                        {"model":"text","inputModalities":["text"]},
                        {"model":"sees","inputModalities":["text","image"]},
                        {"model":"silent"},
                    ]}),
                    error: None,
                });
            }
            assert_eq!(switch(model), Ok(()));
            while sent.try_recv().is_ok() {}
            assert_eq!(
                prompt(&run, lease, "", json!([id])),
                want,
                "{agent} {model}"
            );
            assert_eq!(sent.try_recv().is_ok(), want.is_ok());
            if want == REFUSED {
                // words go through, and the image waits for a model that takes it
                assert_eq!(prompt(&run, lease, "look", json!([])), Ok(()));
                run.status("ready");
                assert_eq!(
                    switch(if agent == "pi" { "p/sees" } else { "sees" }),
                    Ok(())
                );
                assert_eq!(prompt(&run, lease, "", json!([id])), Ok(()));
            }
        }
    }

    #[test]
    fn a_codex_too_old_to_leave_its_turns_out_resumes_with_them() {
        let (run, mut sent, _) = ready_run("codex");
        run.inner.lock().unwrap().resuming = true;
        run.codex_thread(false);
        let first = sent.try_recv().unwrap();
        assert_eq!(first["params"]["excludeTurns"], true);
        run.codex(Msg::Response {
            id: first["id"].clone(),
            result: Value::Null,
            error: Some("thread/resume.excludeTurns requires experimentalApi capability".into()),
        });
        let again = sent.try_recv().unwrap();
        assert_eq!(again["method"], "thread/resume");
        assert_eq!(again["params"]["threadId"], "s");
        assert!(again["params"].get("excludeTurns").is_none());
        assert_eq!(run.inner.lock().unwrap().state.status, "ready");
    }

    #[test]
    fn inbox_preserves_claimed_slots_and_limits_each_sender() {
        let run = Run::new(
            "test".into(),
            PathBuf::new(),
            Provider::Claude,
            None,
            Launch::default(),
            None,
            vec![],
        );
        let (stdin, mut reader) = mpsc::channel(1);
        {
            let mut inner = run.inner.lock().unwrap();
            inner.stdin = Some(stdin);
            inner.relay = true;
        }
        let slots = run.reserve_relay_slots();
        for _ in 0..(INBOX - slots) {
            run.deliver("ci", "ping", Some("hook")).unwrap();
        }
        assert_eq!(run.deliver("ci", "extra", Some("hook")), Err("inbox full"));
        for _ in 0..slots {
            run.deliver("peer", "relay", None).unwrap();
        }
        run.release_relay_slots();
        run.status("ready");
        for _ in 0..INBOX {
            let _ = reader.try_recv().unwrap();
            run.publish("turn.finished", json!({"outcome":"success"}));
        }
        for _ in (INBOX - slots)..MESSAGES_PER_MINUTE {
            run.deliver("ci", "ping", Some("hook")).unwrap();
            let _ = reader.try_recv().unwrap();
            run.publish("turn.finished", json!({"outcome":"success"}));
        }
        assert_eq!(
            run.deliver("another label", "extra", Some("hook")),
            Err("sender rate limit")
        );
        assert!(run.deliver("local", "turn", Some("app")).is_ok());
        assert_eq!(
            run.interrupt_turn("old", 1),
            Err("this turn is no longer running")
        );
    }

    #[test]
    fn a_run_reports_its_models_while_the_runs_are_saved() {
        let run = Run::new(
            uuid::Uuid::new_v4().to_string(),
            PathBuf::new(),
            Provider::Codex,
            None,
            Launch::default(),
            None,
            vec![],
        );
        let (tx, _written) = std::sync::mpsc::channel();
        *super::super::WRITER.lock().unwrap() = Some(tx);
        super::super::runs()
            .lock()
            .unwrap()
            .insert(run.id.clone(), run.clone());
        let (done, reported) = std::sync::mpsc::channel();
        let reporting = run.clone();
        std::thread::spawn(move || {
            let mut inner = reporting.inner.lock().unwrap();
            let saving = std::thread::spawn(super::super::save);
            // it now waits for this run
            std::thread::sleep(Duration::from_millis(200));
            reporting.emit(&mut inner, "run.info", json!({"models":[{"id":"m"}]}));
            drop(inner);
            saving.join().unwrap();
            done.send(()).unwrap();
        });
        assert!(
            reported.recv_timeout(Duration::from_secs(10)).is_ok(),
            "each waits for the other"
        );
        *super::super::WRITER.lock().unwrap() = None;
        super::super::runs().lock().unwrap().remove(&run.id);
    }

    #[test]
    fn an_unsure_move_asked_again_takes_the_new_grant_and_shows_it_nowhere() {
        let run = Run::new(
            "test".into(),
            PathBuf::new(),
            Provider::Claude,
            None,
            Launch::default(),
            None,
            vec![],
        );
        run.restore_move(&json!({"to":"mac","label":"Mac","phase":"starting","handoff":"h1"}));
        let again = |to: &str| Move {
            ticket: uuid::Uuid::new_v4(),
            to: to.into(),
            label: to.into(),
            phase: Phase::Waiting,
            handoff: None,
            run: None,
            error: None,
            grant: Some("the-grant".into()),
        };
        assert!(run.claim_move(again("box")).is_err());
        let to = run.claim_move(again("mac")).unwrap();
        assert_eq!(
            (to.phase, to.handoff.as_deref(), to.grant.as_deref()),
            (Phase::Starting, Some("h1"), Some("the-grant"))
        );
        // asked again from this machine, which was given none: the one it had
        run.set_move(Some(Move {
            phase: Phase::Unsure,
            ..to
        }));
        let own = Move {
            grant: None,
            ..again("mac")
        };
        assert_eq!(
            run.claim_move(own).unwrap().grant.as_deref(),
            Some("the-grant")
        );
        // others watch the state, and the runs file outlives the grant
        let state = snapshot(&run.inner.lock().unwrap());
        for shown in [state, run.record(), run.summary()] {
            assert!(shown.to_string().contains("h1"));
            assert!(!shown.to_string().contains("the-grant"), "{shown}");
        }
    }

    #[test]
    fn a_lease_is_taken_only_when_free_or_claimed_outright() {
        let run = Run::new(
            "test".into(),
            PathBuf::new(),
            Provider::Claude,
            None,
            Launch::default(),
            None,
            vec![],
        );
        let attach = |claim, on| run.attach(None, None, claim, on).lease;
        assert_eq!(attach(Claim::Watch, None), 0);
        let mac = attach(Claim::IfFree, Some("mac"));
        assert!(run.writes(mac));
        assert_eq!(run.snapshot()["writerOn"], "mac");
        assert_eq!(attach(Claim::IfFree, Some("laptop")), 0);
        let window = attach(Claim::Take, None);
        assert!(run.writes(window) && !run.writes(mac));
        assert_eq!(run.snapshot()["writerOn"], Value::Null);
        // the one that lost it can't free it for the one that has it
        run.release(mac);
        assert!(run.writes(window));
        run.release(window);
        assert!(!run.writes(window) && !run.writes(0));
        assert!(run.writes(attach(Claim::IfFree, Some("laptop"))));
    }

    #[tokio::test]
    async fn lagging_writer_recovers_at_the_snapshot_watermark() {
        let run = Run::new(
            "test".into(),
            PathBuf::new(),
            Provider::Claude,
            None,
            Launch::default(),
            None,
            vec![],
        );
        let mut slow = run.attach(None, None, Claim::Take, None);
        let current = run.attach(None, None, Claim::Take, None);
        let count = BROADCAST_CAPACITY + 1;
        for _ in 0..count {
            run.publish("item.delta", json!({"text":"x"}));
        }
        run.publish(
            "interaction.requested",
            json!({"requestId":"pending","kind":"permission","input":{"path":"private"}}),
        );

        let recovered = run.next_event(&mut slow.rx).await.unwrap();
        assert_eq!(recovered["type"], "snapshot");
        assert_eq!(recovered["writer"], current.lease);
        assert_eq!(recovered["seq"], count + 1);
        assert_eq!(recovered["state"]["partial"], "x".repeat(count));
        assert_eq!(
            recovered["state"]["interactions"][0]["requestId"],
            "pending"
        );
        let since = &recovered["state"]["interactions"][0]["since"];
        assert!(since.is_i64());
        assert_eq!(
            run.summary()["waiting"],
            json!({"kind":"permission","since":since})
        );

        run.publish("interaction.resolved", json!({"requestId":"pending"}));
        assert!(run.summary()["waiting"].is_null());
        let next = run.next_event(&mut slow.rx).await.unwrap();
        assert_eq!(next["seq"], count + 2);
        assert_eq!(next["kind"], "interaction.resolved");
    }

    #[tokio::test]
    async fn next_line_splits_caps_and_keeps_a_last_unterminated_line() {
        let big = "x".repeat(MAX_LINE + 1);
        let input = format!("a\n{big}\nb\nc");
        let mut r = BufReader::with_capacity(8, input.as_bytes());
        let mut buf = Vec::new();
        let mut got = Vec::new();
        while let Some(ok) = next_line(&mut r, &mut buf).await.unwrap() {
            got.push((ok, String::from_utf8_lossy(&buf).into_owned()));
        }
        let want: Vec<(bool, String)> = vec![
            (true, "a".into()),
            (false, String::new()),
            (true, "b".into()),
            (true, "c".into()),
        ];
        assert_eq!(got, want);
    }
}
