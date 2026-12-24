//! Sandboxed bot runs (Linux): bubblewrap gives the agent a fresh home, its own state, its folder and
//! the system's programs, nothing else of this machine; a systemd scope caps its memory, processes and
//! CPU; its only way out is Trame's allow-list proxy. Anything missing refuses the run instead of
//! running it bare.

pub(crate) mod proxy;
pub(crate) mod swap;

use serde_json::{Map, Value, json};
use std::{
    ffi::OsString,
    io::Write,
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::process::Command;

use super::run::Provider;

/// The proxy's port on the sandbox's own loopback.
const PORT: u16 = 3128;
const RELAY: &str = "/run/trame/relay";
const SOCKET: &str = "/run/trame/proxy.sock";
/// The agent's CLI, mounted where nothing the agent writes can redirect the mount.
const AGENT: &str = "/run/trame/agent";
/// The programs of the bot's tools.
const BIN: &str = "/run/trame/bin";
/// pi's packages, and its program among them.
const PI_MODULES: &str = "/run/trame/pi/node_modules";
const PI_CLI: &str = "@earendil-works/pi-coding-agent/dist/bundle/cli.js";
/// pi's providers whose key goes out as `Authorization: Bearer`, the one header the proxy fills in;
/// the tool holding the key has the provider's name.
const PI_PROVIDERS: &[&str] = &["zai"];
/// The machine's certificate authorities, and the one made for the run.
const CA: &str = "/run/trame/ca.pem";
/// What programs read to find `CA`.
const CA_ENV: &[&str] = &[
    "SSL_CERT_FILE",
    "NODE_EXTRA_CA_CERTS",
    "REQUESTS_CA_BUNDLE",
    "CURL_CA_BUNDLE",
    "GIT_SSL_CAINFO",
];
const CA_BUNDLES: &[&str] = &[
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/ca-bundle.pem",
    "/etc/ssl/cert.pem",
];
const PATH: &str = "/usr/local/bin:/usr/bin:/bin";
const LIMITS: &[&str] = &[
    "MemoryMax=4G",
    "MemorySwapMax=0",
    "TasksMax=512",
    "CPUQuota=200%",
];
const TMP_BYTES: &str = "536870912";
const HOME_BYTES: &str = "268435456";
const FOLDER: &str = "a sandboxed bot works in its own workspace or in a project folder inside your \
     home: not your home itself, a hidden folder, or Trame's data";
const LINKED: &str = "the bot's folder goes through a symbolic link: choose its real path";
/// What a sandbox may see of the host's `/etc`: certificates, the loader's cache, the time zone.
const ETC: &[&str] = &[
    "/etc/ssl",
    "/etc/ca-certificates",
    "/etc/pki",
    "/etc/crypto-policies",
    "/etc/alternatives",
    "/etc/ld.so.cache",
    "/etc/ld.so.conf",
    "/etc/ld.so.conf.d",
    "/etc/nsswitch.conf",
    "/etc/localtime",
];

/// The bot a sandboxed run belongs to: every path it gets derives from Trame's data folder and IDs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Sandbox {
    pub root: PathBuf,
    pub bot: String,
}

impl Sandbox {
    /// The bot's own workspace: the one folder its runs may write to.
    fn workspace(&self) -> PathBuf {
        super::bots::workspace(&self.root, &self.bot)
    }

    /// What the agent of run `run` keeps between its restarts: its sessions and settings.
    fn state(&self, run: &str) -> PathBuf {
        self.root.join("bot-state").join(&self.bot).join(run)
    }
}

/// Why a run cannot start sandboxed; `tool` names the one to add when only its agent's key is missing.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Refusal {
    pub why: String,
    pub tool: Option<&'static str>,
}

impl From<&str> for Refusal {
    fn from(why: &str) -> Self {
        Self {
            why: why.to_owned(),
            tool: None,
        }
    }
}

impl From<Refusal> for String {
    fn from(refusal: Refusal) -> Self {
        refusal.why
    }
}

/// What an agent needs in a sandbox: its folder in the home (kept per run), its login there, its
/// variables, and the hosts it calls besides those of the bot's tools.
struct Needs {
    state: &'static str,
    login: Option<Login>,
    hosts: &'static [&'static str],
    env: Vec<(&'static str, String)>,
}

/// The login file mounted read-only in an agent's folder.
enum Login {
    /// The user's own, with only the fields `copy` keeps.
    Copied {
        file: &'static str,
        copy: fn(&Value) -> Option<Value>,
        not_logged_in: &'static str,
    },
    /// Made for the run around a tool's placeholder: the user's own is never read.
    Written { file: &'static str, content: Value },
}

impl Login {
    fn file(&self) -> &'static str {
        match self {
            Self::Copied { file, .. } | Self::Written { file, .. } => file,
        }
    }
}

/// Whether `provider` has a sandbox at all.
fn supported(provider: Provider) -> Result<(), &'static str> {
    match provider {
        Provider::Acp(p) if p.name != "vibe" => {
            Err("Only Claude, Codex, Vibe and pi can run sandboxed, for now.")
        }
        _ => Ok(()),
    }
}

/// What `provider` needs to run `model` for bot `bot`. Vibe and pi run on an API key, which is a tool
/// of the bot: the sandbox holds its placeholder only.
fn needs(
    provider: Provider,
    bot: &str,
    model: Option<&str>,
    home: &Path,
) -> Result<Needs, Refusal> {
    supported(provider)?;
    let key = |agent: &str, tool: &'static str| {
        super::tools::of_bot(bot)
            .into_iter()
            .find(|t| t.name == tool)
            .ok_or_else(|| match bot {
                // another machine's start has no bot to add a tool to
                super::REMOTE_BOT => Refusal {
                    why: format!(
                        "{agent} runs sandboxed only for a bot with an API key of its own"
                    ),
                    tool: None,
                },
                _ => Refusal {
                    why: format!(
                        "{agent} needs an API key to run sandboxed: add the {tool} tool and its \
                         token to this bot"
                    ),
                    tool: Some(tool),
                },
            })
    };
    match provider {
        Provider::Claude => Ok(Needs {
            state: ".claude",
            login: Some(Login::Copied {
                file: ".credentials.json",
                copy: claude_login,
                not_logged_in: "Claude Code is not logged in with a Claude account on this machine",
            }),
            hosts: &[
                "api.anthropic.com",
                "*.anthropic.com",
                "claude.ai",
                "*.claude.ai",
                "*.claude.com",
            ],
            env: vec![
                ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1".into()),
                ("DISABLE_AUTOUPDATER", "1".into()),
            ],
        }),
        Provider::Codex => Ok(Needs {
            state: ".codex",
            login: Some(Login::Copied {
                file: "auth.json",
                copy: codex_login,
                not_logged_in: "Codex is not logged in with ChatGPT on this machine (an API key \
                     would be exposed in the sandbox)",
            }),
            hosts: &[
                "api.openai.com",
                "auth.openai.com",
                "chatgpt.com",
                "*.chatgpt.com",
            ],
            env: vec![],
        }),
        Provider::Acp(_) => Ok(Needs {
            state: ".vibe",
            login: None,
            hosts: &[],
            env: vec![
                ("MISTRAL_API_KEY", key("Vibe", "vibe")?.placeholder()),
                ("VIBE_AUTH_MECHANISM", "api_key".into()),
                ("VIBE_ENABLE_TELEMETRY", "false".into()),
                ("VIBE_ENABLE_UPDATE_CHECKS", "false".into()),
                ("VIBE_ENABLE_CONNECTORS", "false".into()),
                ("VIBE_DISABLE_EXTERNAL_MONITORING", "1".into()),
            ],
        }),
        Provider::Pi => {
            let model = pi_model_in(home, model)
                .ok_or("pi has no default model on this machine: choose one for this bot")?;
            let asked = model.split('/').next().unwrap_or_default();
            let provider = *PI_PROVIDERS
                .iter()
                .find(|p| **p == asked)
                .ok_or_else(|| Refusal {
                    why: format!("pi's provider {asked} cannot run sandboxed yet"),
                    tool: None,
                })?;
            let key = key("pi", provider)?.placeholder();
            Ok(Needs {
                state: ".pi/agent",
                login: Some(Login::Written {
                    file: "auth.json",
                    content: json!({ provider: {"type": "api_key", "key": key} }),
                }),
                hosts: &[],
                env: vec![("PI_OFFLINE", "1".into())],
            })
        }
    }
}

/// The model a sandboxed pi is told to use, as `provider/id`: `asked`, completed from the user's
/// default, which pi cannot read there.
pub(crate) fn pi_model(asked: Option<&str>) -> Option<String> {
    pi_model_in(&host_home()?, asked)
}

fn pi_model_in(home: &Path, asked: Option<&str>) -> Option<String> {
    if let Some(full) = asked.filter(|m| m.contains('/')) {
        return Some(full.to_owned());
    }
    let settings = std::fs::read(home.join(".pi/agent/settings.json")).ok()?;
    let settings: Value = serde_json::from_slice(&settings).ok()?;
    let provider = settings["defaultProvider"].as_str()?;
    let model = asked.or_else(|| settings["defaultModel"].as_str())?;
    Some(format!("{provider}/{model}"))
}

/// The fields of `object` named in `keys`.
fn pick(object: &Value, keys: &[&str]) -> Map<String, Value> {
    keys.iter()
        .filter_map(|k| object.get(*k).map(|v| ((*k).to_owned(), v.clone())))
        .collect()
}

/// Claude's subscription login, without its refresh token or the MCP servers' logins.
fn claude_login(login: &Value) -> Option<Value> {
    let oauth = &login["claudeAiOauth"];
    oauth["accessToken"].as_str()?;
    let kept = pick(
        oauth,
        &[
            "accessToken",
            "expiresAt",
            "scopes",
            "subscriptionType",
            "rateLimitTier",
        ],
    );
    Some(json!({ "claudeAiOauth": kept }))
}

/// Codex's `ChatGPT` login, without its refresh token or any API key.
fn codex_login(login: &Value) -> Option<Value> {
    let tokens = &login["tokens"];
    tokens["access_token"].as_str()?;
    let kept = pick(tokens, &["id_token", "access_token", "account_id"]);
    Some(json!({"OPENAI_API_KEY": null, "tokens": kept, "last_refresh": login["last_refresh"]}))
}

/// How an agent's program starts in a sandbox: the file mounted at `AGENT`, the arguments it takes
/// before the run's own, and the read-only files and folders it starts from, as (host, inside).
#[derive(Debug, PartialEq, Eq)]
struct Runtime {
    program: PathBuf,
    args: Vec<String>,
    mounts: Vec<(PathBuf, String)>,
}

/// The runtime of `provider`'s installed `program`, a real path; `data` is the user's data folder.
fn runtime(provider: Provider, program: PathBuf, data: &Path) -> Result<Runtime, &'static str> {
    match provider {
        Provider::Claude | Provider::Codex => Ok(Runtime {
            program,
            args: vec![],
            mounts: vec![],
        }),
        Provider::Acp(_) => {
            let mounts = venv(&program)
                .ok_or("Vibe is not installed with uv or pipx: its Python was not found")?;
            Ok(Runtime {
                program,
                args: vec![],
                mounts,
            })
        }
        Provider::Pi => {
            let modules = pi_modules(&program)
                .ok_or("pi's packages were not found: install pi with its installer or npm")?;
            Ok(Runtime {
                program: pi_node(data).ok_or("Node.js, which pi runs on, was not found")?,
                args: vec![format!("{PI_MODULES}/{PI_CLI}")],
                mounts: vec![(modules, PI_MODULES.to_owned())],
            })
        }
    }
}

/// The parts of the virtual environment `script` is in, and of its Python unless that is the
/// system's: programs and packages only, at the paths the script and `pyvenv.cfg` name.
fn venv(script: &Path) -> Option<Vec<(PathBuf, String)>> {
    let root = script.parent()?.parent()?;
    let config = std::fs::read_to_string(root.join("pyvenv.cfg")).ok()?;
    let bin = config.lines().find_map(|line| {
        let (key, value) = line.split_once('=')?;
        (key.trim() == "home").then(|| Path::new(value.trim()))
    })?;
    let python = bin.parent().filter(|_| bin.is_absolute())?;
    let mut parts = vec![root.join("pyvenv.cfg"), root.join("bin"), root.join("lib")];
    if python != Path::new("/") && !python.starts_with("/usr") {
        // a real Python: it holds its standard library
        let mut lib = std::fs::read_dir(python.join("lib")).ok()?.flatten();
        lib.find(|d| d.path().join("os.py").is_file())?;
        parts.extend([bin.to_path_buf(), python.join("lib")]);
    }
    parts
        .into_iter()
        .map(|part| Some((part.canonicalize().ok()?, part.to_str()?.to_owned())))
        .collect()
}

/// The `node_modules` holding pi: where its installer's launcher at `program` looks for it, or, from
/// npm, around `program` itself.
fn pi_modules(program: &Path) -> Option<PathBuf> {
    if program.ends_with(PI_CLI) {
        let depth = Path::new(PI_CLI).components().count();
        return program.ancestors().nth(depth).map(Path::to_path_buf);
    }
    let install = program.parent()?.parent()?.join("install");
    let version = std::fs::read_to_string(install.join("current-version")).ok()?;
    let version = version.lines().next().filter(|v| {
        !["", ".", ".."].contains(v)
            && v.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._+-".contains(&b))
    })?;
    let modules = install.join("releases").join(version).join("node_modules");
    modules.join(PI_CLI).is_file().then_some(modules)
}

/// The Node.js pi's launcher picks: its installer's own, else the user's.
fn pi_node(data: &Path) -> Option<PathBuf> {
    let own = data.join("pi-node/current/bin/node");
    let node = if own.is_file() {
        own
    } else {
        which(&super::run::resolve("node")?)?
    };
    node.canonicalize().ok()
}

/// The host programs and paths a sandboxed run needs, found and checked.
struct Tools {
    bwrap: PathBuf,
    systemd_run: PathBuf,
    relay: PathBuf,
    runtime: Runtime,
    home: PathBuf,
    cwd: PathBuf,
    writable: bool,
    needs: Needs,
}

/// What this machine needs to start `provider` on `model` sandboxed for bot `bot` at all: the tools,
/// the CLI, its login or key.
fn host(
    provider: Provider,
    program: &str,
    bot: &str,
    model: Option<&str>,
) -> Result<Tools, Refusal> {
    if !cfg!(target_os = "linux") {
        return Err("sandboxed runs need Linux".into());
    }
    supported(provider)?;
    let bwrap = which("bwrap").ok_or("bubblewrap (bwrap) is not installed on this machine")?;
    let systemd_run = which("systemd-run").ok_or("systemd-run is not installed on this machine")?;
    let relay = relay_bin().ok_or("trame-sandbox-relay is missing next to Trame")?;
    let program = which(program)
        .and_then(|p| p.canonicalize().ok())
        .ok_or("the agent's CLI is not installed")?;
    let home = host_home().ok_or("HOME is not set")?;
    let data = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or_else(|| home.join(".local/share"));
    let runtime = runtime(provider, program, &data)?;
    let needs = needs(provider, bot, model, &home)?;
    if let Some(Login::Copied {
        file,
        not_logged_in,
        ..
    }) = &needs.login
        && !home.join(needs.state).join(file).is_file()
    {
        return Err((*not_logged_in).into());
    }
    Ok(Tools {
        bwrap,
        systemd_run,
        relay,
        runtime,
        cwd: home.clone(),
        home,
        writable: false,
        needs,
    })
}

fn tools(
    sandbox: &Sandbox,
    provider: Provider,
    program: &str,
    model: Option<&str>,
    cwd: &Path,
) -> Result<Tools, Refusal> {
    let mut tools = host(provider, program, &sandbox.bot, model)?;
    (tools.cwd, tools.writable) = folder(sandbox, cwd, &tools.home)?;
    Ok(tools)
}

/// Whether this machine can start `provider` on `model` sandboxed for bot `bot` now, and if not, why.
pub(crate) fn ready(provider: Provider, bot: &str, model: Option<&str>) -> Result<(), Refusal> {
    host(provider, &provider.bin(), bot, model).map(|_| ())
}

pub(crate) fn host_home() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|h| h.is_absolute())
        .and_then(|h| h.canonicalize().ok())
}

/// Where a sandboxed run works and whether it may write there: its bot's workspace, writable, or a
/// project folder inside the home, read-only, so nothing it writes there runs later outside.
fn folder(sandbox: &Sandbox, cwd: &Path, home: &Path) -> Result<(PathBuf, bool), &'static str> {
    let real = cwd
        .canonicalize()
        .map_err(|_| "the run's folder no longer exists")?;
    if sandbox.workspace().canonicalize().ok().as_ref() == Some(&real) {
        return Ok((real, true));
    }
    chosen(&sandbox.root, cwd, home).map(|real| (real, false))
}

/// A folder the user chose for a sandboxed bot, refused unless it is a real project folder.
pub(crate) fn chosen(root: &Path, cwd: &Path, home: &Path) -> Result<PathBuf, &'static str> {
    let real = cwd
        .canonicalize()
        .map_err(|_| "the run's folder no longer exists")?;
    if real != cwd {
        return Err(LINKED);
    }
    let root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    let inside = real.strip_prefix(home).map_err(|_| FOLDER)?;
    let hidden = inside
        .components()
        .next()
        .is_none_or(|c| c.as_os_str().to_string_lossy().starts_with('.'));
    if hidden || real.starts_with(&root) || root.starts_with(&real) {
        return Err(FOLDER);
    }
    Ok(real)
}

/// Whether a bot running `provider` in `cwd` (its own workspace when None) may be sandboxed at all;
/// `root` is Trame's data folder.
pub(crate) fn fits(
    root: &Path,
    provider: Provider,
    cwd: Option<&Path>,
) -> Result<(), &'static str> {
    supported(provider)?;
    match (cwd, host_home()) {
        (Some(cwd), Some(home)) => chosen(root, cwd, &home).map(|_| ()),
        (Some(_), None) => Err("HOME is not set"),
        (None, _) => Ok(()),
    }
}

/// Whether `provider` can start on `model` in `sandbox` in `cwd` now, and if not, why.
pub(crate) fn check(
    sandbox: &Sandbox,
    provider: Provider,
    model: Option<&str>,
    cwd: &Path,
) -> Result<(), Refusal> {
    tools(sandbox, provider, &provider.bin(), model, cwd).map(|_| ())
}

/// Stops a run's proxy and removes its files once the run has ended.
pub(crate) struct Guard {
    task: tokio::task::JoinHandle<()>,
    files: Vec<PathBuf>,
}

impl Drop for Guard {
    fn drop(&mut self) {
        self.task.abort();
        for file in &self.files {
            let _ = std::fs::remove_file(file);
        }
    }
}

/// `program args` wrapped to run sandboxed in `cwd`, with the guard of its proxy.
pub(crate) fn command(
    sandbox: &Sandbox,
    provider: Provider,
    program: &str,
    args: &[String],
    model: Option<&str>,
    cwd: &Path,
    run: &str,
    on_deny: proxy::OnDeny,
) -> Result<(Command, Guard), Refusal> {
    let id = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-');
    if !id(&sandbox.bot) || !id(run) {
        return Err("could not prepare the sandbox: the run has no valid bot".into());
    }
    let tools = tools(sandbox, provider, program, model, cwd)?;
    let failed = |_| "could not prepare the sandbox";
    let state = sandbox.state(run);
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&state)
        .map_err(failed)?;
    // the login is mounted over this name: a link the agent left there would move the mount
    if let Some(login) = &tools.needs.login {
        let target = state.join(login.file());
        match std::fs::symlink_metadata(&target) {
            Ok(m) if m.is_dir() => std::fs::remove_dir_all(&target).map_err(failed)?,
            Ok(m) if !m.is_file() => std::fs::remove_file(&target).map_err(failed)?,
            _ => {}
        }
    }
    let dir = runtime_dir().ok_or("could not prepare the sandbox: no private runtime folder")?;
    // a fresh name per start: a run restarting never touches its last start's files
    let tag = format!("{run}-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let file = |suffix: &str| dir.join(format!("{tag}.{suffix}"));
    let socket = file("sock");
    let login = file("login");
    let mut files = vec![socket.clone(), login.clone()];
    let agent_state = tools.home.join(tools.needs.state);
    let mut login_at = None;
    if let Some(needed) = &tools.needs.login {
        let content = match needed {
            // only the login's short-lived token goes in: no refresh token that could rotate, and so
            // revoke, the user's own login; no other service's secrets kept in the same file
            Login::Copied {
                file,
                copy,
                not_logged_in,
            } => std::fs::read(agent_state.join(file))
                .ok()
                .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
                .and_then(|v| copy(&v))
                .ok_or(*not_logged_in)?,
            Login::Written { content, .. } => content.clone(),
        };
        private_file(&login, content.to_string().as_bytes()).map_err(failed)?;
        login_at = Some(agent_state.join(needed.file()));
    }
    let user = std::env::var("USER")
        .ok()
        .filter(|u| {
            u.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        })
        .unwrap_or_else(|| "agent".into());
    let (uid, gid) = ids();
    let etc = [
        (
            "passwd",
            format!("{user}:x:{uid}:{gid}::{}:/bin/bash\n", tools.home.display()),
        ),
        ("group", format!("{user}:x:{gid}:\n")),
        ("hosts", "127.0.0.1 localhost\n::1 localhost\n".to_owned()),
    ];
    let mut etc_files = Vec::new();
    for (name, content) in &etc {
        let path = file(name);
        files.push(path.clone());
        private_file(&path, content.as_bytes()).map_err(failed)?;
        etc_files.push((path, format!("/etc/{name}")));
    }
    let mut hosts: Vec<(String, u16)> = tools
        .needs
        .hosts
        .iter()
        .map(|h| ((*h).to_owned(), 443))
        .collect();
    // the bot's tools: their hosts, their programs, and the authority that lets the proxy read them
    let bot_tools = super::tools::of_bot(&sandbox.bot);
    let mut mounts = Vec::new();
    let mut tool_env = Vec::new();
    let swaps = if bot_tools.is_empty() {
        None
    } else {
        let (swaps, authority) = swap::Swaps::new(&bot_tools)
            .map_err(|_| "could not prepare the sandbox: no certificate authority")?;
        let mut bundle = CA_BUNDLES
            .iter()
            .find_map(|path| std::fs::read(path).ok())
            .ok_or("could not prepare the sandbox: this machine has no certificate bundle")?;
        bundle.extend_from_slice(b"\n");
        bundle.extend_from_slice(authority.as_bytes());
        let ca = file("ca");
        files.push(ca.clone());
        private_file(&ca, &bundle).map_err(failed)?;
        mounts.push((ca, CA.to_owned()));
        tool_env.extend(CA_ENV.iter().map(|k| ((*k).to_owned(), CA.to_owned())));
        for tool in &bot_tools {
            hosts.extend(tool.hosts.iter().map(|h| (h.clone(), 443)));
            tool_env.extend(tool.env.iter().map(|k| (k.clone(), tool.placeholder())));
            tool_env.extend(tool.set.iter().cloned());
            if let Some(program) = &tool.program {
                mounts.push(tool_program(program)?);
            }
        }
        Some(Arc::new(swaps))
    };
    let task = proxy::serve(&socket, proxy::Allow(hosts), swaps, on_deny).map_err(failed)?;
    let guard = Guard { task, files };
    let lang = std::env::var("LANG")
        .ok()
        .filter(|l| {
            l.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.@-".contains(&b))
        })
        .unwrap_or_else(|| "C.UTF-8".into());
    let path = if bot_tools.iter().any(|t| t.program.is_some()) {
        format!("{BIN}:{PATH}")
    } else {
        PATH.to_owned()
    };
    let mut env = vec![
        ("PATH".to_owned(), path),
        ("HOME".into(), tools.home.display().to_string()),
        ("USER".into(), user.clone()),
        ("LOGNAME".into(), user),
        ("SHELL".into(), "/bin/bash".into()),
        ("LANG".into(), lang),
        ("TERM".into(), "dumb".into()),
        ("TMPDIR".into(), "/tmp".into()),
        ("NODE_USE_ENV_PROXY".into(), "1".into()),
        ("TRAME_AGENT_RUN".into(), run.to_owned()),
        ("TRAME_SANDBOX".into(), "1".into()),
    ];
    for key in ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"] {
        env.push((key.into(), format!("http://127.0.0.1:{PORT}")));
    }
    for key in ["NO_PROXY", "no_proxy"] {
        env.push((key.into(), "localhost,127.0.0.1,::1".into()));
    }
    env.extend(
        tools
            .needs
            .env
            .iter()
            .map(|(k, v)| ((*k).to_owned(), v.clone())),
    );
    // a tool's variable never replaces one the sandbox sets itself
    for (key, value) in tool_env {
        if !env.iter().any(|(k, _)| *k == key) {
            env.push((key, value));
        }
    }
    let plan = Plan {
        home: &tools.home,
        runtime: &tools.runtime,
        state: (&state, &agent_state),
        login: login_at.as_deref().map(|at| (login.as_path(), at)),
        cwd: &tools.cwd,
        writable: tools.writable,
        relay: &tools.relay,
        socket: &socket,
        files: &etc_files,
        mounts: &mounts,
        env: &env,
        args,
    };
    let mut cmd = Command::new(&tools.systemd_run);
    cmd.args(["--user", "--scope", "--quiet", "--collect"]);
    for limit in LIMITS {
        cmd.args(["-p", limit]);
    }
    cmd.arg("--")
        .arg(&tools.bwrap)
        .args(bwrap_args(&plan, &system_dirs()));
    no_inherited_fds(&mut cmd);
    Ok((cmd, guard))
}

/// Mark every descriptor past stdio close-on-exec in the child, so none leaks into the sandbox.
#[cfg(target_os = "linux")]
#[allow(unsafe_code, reason = "close_range in the forked child, before exec")]
fn no_inherited_fds(cmd: &mut Command) {
    let flags = libc::CLOSE_RANGE_CLOEXEC;
    unsafe {
        cmd.pre_exec(move || {
            libc::syscall(libc::SYS_close_range, 3u32, u32::MAX, flags);
            Ok(())
        });
    }
}

#[cfg(not(target_os = "linux"))]
fn no_inherited_fds(_: &mut Command) {}

/// Everything `bwrap_args` lays out, all paths already resolved on the host; pairs are (host, inside).
struct Plan<'a> {
    home: &'a Path,
    runtime: &'a Runtime,
    state: (&'a Path, &'a Path),
    login: Option<(&'a Path, &'a Path)>,
    cwd: &'a Path,
    writable: bool,
    relay: &'a Path,
    socket: &'a Path,
    files: &'a [(PathBuf, String)],
    /// Read-only files under `/run/trame`.
    mounts: &'a [(PathBuf, String)],
    env: &'a [(String, String)],
    args: &'a [String],
}

/// bubblewrap's arguments: a new namespace of every kind, an empty root with the system read-only,
/// a fresh home holding the agent's state and login, the run's folder, then the relay starting the
/// agent. Every mount point lies in a tmpfs made here, or is a plain file checked just before.
fn bwrap_args(plan: &Plan<'_>, system: &[OsString]) -> Vec<OsString> {
    let mut a: Vec<OsString> = Vec::new();
    let mut push = |items: &[&dyn AsRef<std::ffi::OsStr>]| {
        a.extend(items.iter().map(|i| i.as_ref().to_owned()));
    };
    push(&[
        &"--unshare-all",
        &"--unshare-user",
        &"--disable-userns",
        &"--die-with-parent",
        &"--new-session",
        &"--clearenv",
    ]);
    push(&[&"--ro-bind", &"/usr", &"/usr"]);
    for item in system {
        push(&[item]);
    }
    for etc in ETC {
        push(&[&"--ro-bind-try", etc, etc]);
    }
    for (path, dest) in plan.files {
        push(&[&"--ro-bind", path, dest]);
    }
    push(&[&"--proc", &"/proc", &"--dev", &"/dev"]);
    push(&[
        &"--size", &TMP_BYTES, &"--tmpfs", &"/tmp", &"--tmpfs", &"/run",
    ]);
    push(&[&"--size", &HOME_BYTES, &"--tmpfs", &plan.home]);
    // before anything the agent writes, so nothing it wrote can redirect them
    for (path, dest) in &plan.runtime.mounts {
        push(&[&"--ro-bind", path, dest]);
    }
    push(&[&"--bind", &plan.state.0, &plan.state.1]);
    if let Some((login, at)) = &plan.login {
        push(&[&"--ro-bind", login, at]);
    }
    push(&[&"--ro-bind", &plan.runtime.program, &AGENT]);
    push(&[
        &"--ro-bind",
        &plan.relay,
        &RELAY,
        &"--ro-bind",
        &plan.socket,
        &SOCKET,
    ]);
    for (path, dest) in plan.mounts {
        push(&[&"--ro-bind", path, dest]);
    }
    let bind = if plan.writable { "--bind" } else { "--ro-bind" };
    push(&[&bind, &plan.cwd, &plan.cwd]);
    push(&[&"--remount-ro", &"/", &"--chdir", &plan.cwd]);
    for (key, value) in plan.env {
        push(&[&"--setenv", key, value]);
    }
    let port = PORT.to_string();
    push(&[&RELAY, &port, &SOCKET, &"--", &AGENT]);
    a.extend(
        plan.runtime
            .args
            .iter()
            .chain(plan.args)
            .map(OsString::from),
    );
    a
}

/// A tool's program and where the sandbox finds it: the real file, under its own name.
fn tool_program(program: &Path) -> Result<(PathBuf, String), &'static str> {
    let missing = "a tool's program is missing on this machine";
    let name = program
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| {
            n.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        })
        .ok_or(missing)?;
    let real = program
        .canonicalize()
        .ok()
        .filter(|p| p.is_file())
        .ok_or(missing)?;
    Ok((real, format!("{BIN}/{name}")))
}

/// `/bin`, `/lib` and the like: links into `/usr` on most systems, real folders on some.
fn system_dirs() -> Vec<OsString> {
    let mut out = Vec::new();
    for dir in ["/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32"] {
        let Ok(meta) = std::fs::symlink_metadata(dir) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            if let Ok(target) = std::fs::read_link(dir) {
                out.extend(["--symlink".into(), target.into_os_string(), dir.into()]);
            }
        } else if meta.is_dir() {
            out.extend(["--ro-bind".into(), dir.into(), dir.into()]);
        }
    }
    out
}

/// A new file only this user can read, replacing any earlier one without following a link.
fn private_file(path: &Path, content: &[u8]) -> std::io::Result<()> {
    let _ = std::fs::remove_file(path);
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)?
        .write_all(content)
}

/// This user's private runtime folder for the sandboxes' sockets and files, refused unless it is.
#[allow(
    clippy::verbose_bit_mask,
    reason = "a permission mask reads clearer than trailing zeros"
)]
pub(super) fn runtime_dir() -> Option<PathBuf> {
    let (uid, _) = ids();
    let base = std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .map_or_else(
            || std::env::temp_dir().join(format!("trame-sandbox-{uid}")),
            |p| p.join("trame-sandbox"),
        );
    let _ = std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&base);
    let meta = std::fs::symlink_metadata(&base).ok()?;
    (meta.is_dir() && meta.uid() == uid && meta.mode() & 0o077 == 0).then_some(base)
}

#[allow(unsafe_code, reason = "getuid and getgid cannot fail")]
fn ids() -> (u32, u32) {
    unsafe { (libc::getuid(), libc::getgid()) }
}

/// `name` on PATH (or the usual system folders), or `name` itself when it is a path.
pub(crate) fn which(name: &str) -> Option<PathBuf> {
    if name.contains('/') {
        return Path::new(name).is_file().then(|| name.into());
    }
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&path)
        .chain(["/usr/local/bin", "/usr/bin", "/bin"].map(PathBuf::from))
        .map(|dir| dir.join(name))
        .find(|p| p.is_file())
}

/// The relay shipped next to Trame's binary (or a test's), unless `TRAME_SANDBOX_RELAY` names one.
fn relay_bin() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("TRAME_SANDBOX_RELAY") {
        return Some(PathBuf::from(path)).filter(|p| p.is_file());
    }
    let exe = crate::exe().ok()?;
    exe.ancestors()
        .skip(1)
        .take(2)
        .map(|dir| dir.join("trame-sandbox-relay"))
        .find(|p| p.is_file())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::run::Run;
    use crate::agent::tools::{Tool, remember};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    const VIBE_HOSTS: &[&str] = &["api.mistral.ai", "chat.mistral.ai"];

    fn vibe() -> Provider {
        Provider::parse("vibe").unwrap()
    }

    fn tool(name: &str, hosts: &[&str], env: &[&str], secret: &str) -> Tool {
        let owned = |list: &[&str]| list.iter().map(|s| (*s).to_owned()).collect();
        Tool {
            name: name.into(),
            hosts: owned(hosts),
            env: owned(env),
            set: vec![],
            program: None,
            secret: secret.into(),
        }
    }

    fn temp(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("trame-{name}-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        dir.canonicalize().unwrap()
    }

    #[test]
    fn logins_keep_only_the_short_lived_token() {
        let claude = json!({
            "claudeAiOauth": {"accessToken": "a", "refreshToken": "r", "expiresAt": 1, "scopes": ["s"]},
            "mcpOAuth": {"server": {"accessToken": "m", "clientId": "c"}},
        });
        assert_eq!(
            claude_login(&claude),
            Some(json!({"claudeAiOauth": {"accessToken": "a", "expiresAt": 1, "scopes": ["s"]}}))
        );
        let codex = json!({
            "OPENAI_API_KEY": "sk-key",
            "tokens": {"access_token": "a", "refresh_token": "r", "id_token": "i", "account_id": "x"},
            "last_refresh": "t",
        });
        assert_eq!(
            codex_login(&codex),
            Some(json!({
                "OPENAI_API_KEY": null,
                "tokens": {"access_token": "a", "id_token": "i", "account_id": "x"},
                "last_refresh": "t",
            }))
        );
        // an API key alone, or no subscription login, is refused
        assert_eq!(
            codex_login(&json!({"OPENAI_API_KEY": "sk-key", "tokens": null})),
            None
        );
        assert_eq!(claude_login(&json!({"mcpOAuth": {}})), None);
    }

    #[test]
    fn chosen_folders_are_real_project_folders_inside_the_home() {
        let base =
            std::env::temp_dir().join(format!("trame-chosen-{}", uuid::Uuid::new_v4().simple()));
        let (home, root) = (base.join("home"), base.join("home/.local/share/trame"));
        for dir in [
            "home/Projects/app",
            "home/.ssh",
            "home/.local/share/trame/bots/b",
            "elsewhere",
        ] {
            std::fs::create_dir_all(base.join(dir)).unwrap();
        }
        std::os::unix::fs::symlink(base.join("home/.ssh"), base.join("home/Projects/link"))
            .unwrap();
        let home = home.canonicalize().unwrap();
        let real = |p: &str| base.canonicalize().unwrap().join(p);
        for (cwd, want) in [
            ("home/Projects/app", Ok(())),
            ("home", Err(FOLDER)),
            ("", Err(FOLDER)),
            ("home/.ssh", Err(FOLDER)),
            ("home/.local/share/trame/bots/b", Err(FOLDER)),
            ("elsewhere", Err(FOLDER)),
            ("home/Projects/link", Err(LINKED)),
        ] {
            assert_eq!(chosen(&root, &real(cwd), &home).map(|_| ()), want, "{cwd}");
        }
        // a checkout holding Trame's data is refused too
        assert_eq!(
            chosen(
                &real("home/Projects/app/.data"),
                &real("home/Projects/app"),
                &home
            )
            .map(|_| ()),
            Err(FOLDER)
        );
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn fits_refuses_unsupported_agents() {
        for (provider, ok) in [
            (Provider::Claude, true),
            (Provider::Codex, true),
            (vibe(), true),
            (Provider::Pi, true),
            (Provider::parse("agy").unwrap(), false),
        ] {
            assert_eq!(
                fits(Path::new("/data"), provider, None).is_ok(),
                ok,
                "{provider:?}"
            );
        }
    }

    #[test]
    fn vibe_and_pi_run_on_a_key_their_bot_has_as_a_tool() {
        let home = temp("needs");
        std::fs::create_dir_all(home.join(".pi/agent")).unwrap();
        std::fs::write(
            home.join(".pi/agent/settings.json"),
            r#"{"defaultProvider":"zai","defaultModel":"glm-5"}"#,
        )
        .unwrap();
        let bot = "0b0d";
        let lacks = |agent: &str, tool: &'static str| {
            let why = format!(
                "{agent} needs an API key to run sandboxed: add the {tool} tool and its token to \
                 this bot"
            );
            Err((why, Some(tool)))
        };
        let zai = || Ok(json!({"zai": {"type": "api_key", "key": "trame_secret_zai_"}}));
        for (token, provider, model, want) in [
            ("", vibe(), None, lacks("Vibe", "vibe")),
            ("", Provider::Pi, None, lacks("pi", "zai")),
            ("s3cret", vibe(), None, Ok(json!("trame_secret_vibe_"))),
            ("s3cret", Provider::Pi, None, zai()),
            ("s3cret", Provider::Pi, Some("zai/glm-5"), zai()),
            (
                "s3cret",
                Provider::Pi,
                Some("anthropic/claude"),
                Err((
                    "pi's provider anthropic cannot run sandboxed yet".to_owned(),
                    None,
                )),
            ),
        ] {
            remember(
                bot,
                vec![tool("vibe", &[], &[], token), tool("zai", &[], &[], token)],
            );
            // what the agent finds its key in: a login file, or a variable
            let got = needs(provider, bot, model, &home)
                .map(|n| match n.login {
                    Some(Login::Written { content, .. }) => content,
                    _ => json!(
                        n.env
                            .iter()
                            .find(|(k, _)| *k == "MISTRAL_API_KEY")
                            .unwrap()
                            .1
                    ),
                })
                .map_err(|r| (r.why, r.tool));
            assert_eq!(got, want, "{provider:?} {model:?} {token:?}");
        }
        for (asked, want) in [
            (None, Some("zai/glm-5")),
            (Some("glm-4"), Some("zai/glm-4")),
            (Some("openai/gpt"), Some("openai/gpt")),
        ] {
            assert_eq!(pi_model_in(&home, asked).as_deref(), want, "{asked:?}");
        }
        assert_eq!(pi_model_in(Path::new("/nowhere"), Some("glm-4")), None);
        std::fs::remove_dir_all(&home).unwrap();
    }

    /// The arguments of a run of `runtime` with `-p`, in the bot's own workspace or read-only.
    fn args_of(runtime: &Runtime, state: &str, login: Option<&str>, writable: bool) -> Vec<String> {
        let state = Path::new(state);
        let login = login.map(|file| state.join(file));
        let args = bwrap_args(
            &Plan {
                home: Path::new("/home/u"),
                runtime,
                state: (Path::new("/data/bot-state/b/r"), state),
                login: login
                    .as_deref()
                    .map(|at| (Path::new("/run/user/1/trame-sandbox/r.login"), at)),
                cwd: Path::new("/data/bots/b"),
                writable,
                relay: Path::new("/opt/trame/trame-sandbox-relay"),
                socket: Path::new("/run/user/1/trame-sandbox/r.sock"),
                files: &[(
                    PathBuf::from("/run/user/1/trame-sandbox/r.passwd"),
                    "/etc/passwd".into(),
                )],
                mounts: &[(
                    PathBuf::from("/home/u/.local/bin/gcx"),
                    format!("{BIN}/gcx"),
                )],
                env: &[("HOME".into(), "/home/u".into())],
                args: &["-p".into()],
            },
            &["--symlink".into(), "usr/bin".into(), "/bin".into()],
        );
        args.into_iter().map(|a| a.into_string().unwrap()).collect()
    }

    #[test]
    fn vibe_and_pi_bring_their_runtime_read_only() {
        let home = temp("runtime");
        let data = home.join(".local/share");
        let file = |path: &str, content: &str| {
            let path = home.join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, content).unwrap();
            path
        };
        // uv names a Python by its minor version: a link to the installed one
        let python = data.join("uv/python/cpython-3.14");
        let venv = data.join("uv/tools/mistral-vibe");
        file(
            ".local/share/uv/python/cpython-3.14.9/lib/python3.14/os.py",
            "",
        );
        file(".local/share/uv/python/cpython-3.14.9/bin/python3.14", "");
        std::os::unix::fs::symlink("cpython-3.14.9", &python).unwrap();
        file(
            ".local/share/uv/tools/mistral-vibe/pyvenv.cfg",
            &format!("home = {}/bin\nuv = 0.13.6\n", python.display()),
        );
        file(
            ".local/share/uv/tools/mistral-vibe/lib/python3.14/site.py",
            "",
        );
        file(".local/share/uv/tools/mistral-vibe/uv-receipt.toml", "");
        let acp = file(".local/share/uv/tools/mistral-vibe/bin/vibe-acp", "");
        file(".local/share/pi-node/current/bin/node", "");
        let launcher = file(".pi/agent/bin/pi", "");
        file(".pi/agent/install/current-version", "1.7.0\n");
        file(
            &format!(".pi/agent/install/releases/1.7.0/node_modules/{PI_CLI}"),
            "",
        );
        let npm = file(&format!(".npm/lib/node_modules/{PI_CLI}"), "");

        let shown = |path: PathBuf| path.to_str().unwrap().to_owned();
        let same = |path: PathBuf| (shown(path.clone()), shown(path));
        let real = data.join("uv/python/cpython-3.14.9");
        let modules = |path: &str| vec![(shown(home.join(path)), PI_MODULES.to_owned())];
        let cli = format!("{PI_MODULES}/{PI_CLI}");
        for (provider, program, state, mounts, tail) in [
            (
                vibe(),
                acp,
                ".vibe",
                vec![
                    same(venv.join("pyvenv.cfg")),
                    same(venv.join("bin")),
                    same(venv.join("lib")),
                    (shown(real.join("bin")), shown(python.join("bin"))),
                    (shown(real.join("lib")), shown(python.join("lib"))),
                ],
                vec![AGENT, "-p"],
            ),
            (
                Provider::Pi,
                launcher,
                ".pi/agent",
                modules(".pi/agent/install/releases/1.7.0/node_modules"),
                vec![AGENT, &cli, "-p"],
            ),
            (
                Provider::Pi,
                npm,
                ".pi/agent",
                modules(".npm/lib/node_modules"),
                vec![AGENT, &cli, "-p"],
            ),
        ] {
            let runtime = runtime(provider, program, &data).unwrap();
            let args = args_of(&runtime, &format!("/home/u/{state}"), None, true);
            // mounted into the fresh home, before the folder the agent writes to
            let from = args.iter().position(|a| a == "/home/u").unwrap() + 1;
            let to = args.iter().position(|a| a == "--bind").unwrap();
            let binds: Vec<(String, String)> = args[from..to]
                .chunks(3)
                .map(|w| {
                    assert_eq!(w[0], "--ro-bind");
                    (w[1].clone(), w[2].clone())
                })
                .collect();
            assert_eq!(binds, mounts, "{provider:?}");
            assert_eq!(args[args.len() - tail.len()..], tail, "{provider:?}");
        }
        for (provider, stray) in [
            (vibe(), ".local/bin/vibe-acp"),
            (Provider::Pi, ".local/bin/pi"),
        ] {
            let stray = file(stray, "");
            assert!(runtime(provider, stray, &data).is_err(), "{provider:?}");
        }
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn bwrap_args_write_only_the_state_and_the_workspace() {
        let claude = Runtime {
            program: PathBuf::from("/home/u/.local/share/claude/versions/9"),
            args: vec![],
            mounts: vec![],
        };
        for (writable, want) in [
            (
                true,
                vec![
                    ("/data/bot-state/b/r", "/home/u/.claude"),
                    ("/data/bots/b", "/data/bots/b"),
                ],
            ),
            (false, vec![("/data/bot-state/b/r", "/home/u/.claude")]),
        ] {
            let login = Some(".credentials.json");
            let args = args_of(&claude, "/home/u/.claude", login, writable);
            let args: Vec<&str> = args.iter().map(String::as_str).collect();
            for flag in [
                "--unshare-all",
                "--disable-userns",
                "--die-with-parent",
                "--clearenv",
            ] {
                assert!(args.contains(&flag), "{flag}");
            }
            let binds: Vec<(&str, &str)> = args
                .windows(3)
                .filter(|w| w[0] == "--bind")
                .map(|w| (w[1], w[2]))
                .collect();
            assert_eq!(binds, want);
            // the home is a fresh tmpfs before anything is mounted inside it
            let home = args
                .windows(2)
                .position(|w| w == ["--tmpfs", "/home/u"])
                .unwrap();
            let state = args
                .iter()
                .position(|a| *a == "/data/bot-state/b/r")
                .unwrap();
            assert!(home < state);
            let usr = args.iter().position(|a| *a == "/usr").unwrap();
            assert_eq!(&args[usr + 2..usr + 5], ["--symlink", "usr/bin", "/bin"]);
            assert_eq!(
                args[args.len() - 6..],
                [RELAY, "3128", SOCKET, "--", AGENT, "-p"]
            );
        }
    }

    /// `cargo test -p trame-local --lib sandbox::tests::live -- --ignored`, on a machine with
    /// bubblewrap, a user systemd, the relay built (`TRAME_SANDBOX_RELAY` if not next to the test),
    /// Claude Code logged in and the network.
    #[tokio::test]
    #[ignore = "runs the real sandbox, the network and one Claude Code prompt"]
    async fn live_sandbox_holds_and_runs_claude() {
        let base =
            std::env::temp_dir().join(format!("trame-sandbox-{}", uuid::Uuid::new_v4().simple()));
        let sandbox = Sandbox {
            root: base.clone(),
            bot: "0b0b".into(),
        };
        let work = sandbox.workspace();
        std::fs::create_dir_all(&work).unwrap();
        let denied = Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = denied.clone();
        let on_deny: proxy::OnDeny = Arc::new(move |target: &str, reason: &str| {
            seen.lock().unwrap().push(format!("{target}: {reason}"));
        });
        let run = |program: &str, args: &[&str]| {
            let args: Vec<String> = args.iter().map(|a| (*a).to_owned()).collect();
            command(
                &sandbox,
                Provider::Claude,
                program,
                &args,
                None,
                &work,
                "1a2b",
                on_deny.clone(),
            )
            .unwrap()
        };
        let probes = "ls ~/Projects > /dev/null 2>&1 && echo home-visible
            ls /proc | grep -c '^[0-9]' | awk '$1 > 20 {print \"host-processes\"}'
            printenv FAKE_SECRET
            touch /etc/x 2> /dev/null && echo etc-writable
            unshare -U true 2> /dev/null && echo nested-userns
            echo inside > in-folder.txt && echo folder-writable
            test -s ~/.claude/.credentials.json && echo login
            grep -qi 'refresh\\|mcpOAuth' ~/.claude/.credentials.json && echo secrets-leaked
            curl -s -m 10 -o /dev/null -w 'anthropic %{http_code}\n' https://api.anthropic.com/
            curl -s -m 10 -o /dev/null -w 'github %{http_code}\n' https://github.com/
            curl -s -m 10 -o /dev/null -w 'fronted %{http_code}\n' --connect-to github.com:443:api.anthropic.com:443 https://github.com/
            curl -s -m 3 --noproxy '*' -o /dev/null https://1.1.1.1 && echo direct";
        // set for the launcher only: it must not reach the sandbox
        let (mut cmd, guard) = run("/bin/bash", &["-c", probes]);
        let out = cmd.env("FAKE_SECRET", "leaked").output().await.unwrap();
        drop(guard);
        let said = String::from_utf8_lossy(&out.stdout).into_owned();
        let lines: Vec<&str> = said.lines().collect();
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert_eq!(lines[..2], ["folder-writable", "login"], "{said}\n{stderr}");
        assert!(
            lines[2].starts_with("anthropic ") && lines[2] != "anthropic 000",
            "{said}"
        );
        assert_eq!(lines[3..], ["github 000", "fronted 000"], "{said}");
        assert!(work.join("in-folder.txt").is_file());
        let denied = denied.lock().unwrap().clone();
        assert_eq!(denied.len(), 2, "{denied:?}");
        assert_eq!(denied[0], "github.com:443: not on the allow-list");
        assert!(denied[1].contains("server name"), "{denied:?}");

        let (mut cmd, guard) = run(
            &Provider::Claude.bin(),
            &["-p", "Reply with the single word: ok"],
        );
        let out = cmd.output().await.unwrap();
        drop(guard);
        let said = String::from_utf8_lossy(&out.stdout).to_lowercase();
        assert_eq!(
            said.trim().trim_end_matches('.'),
            "ok",
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        assert!(
            sandbox.state("1a2b").join("projects").is_dir(),
            "the session stays in the run's state"
        );
        std::fs::remove_dir_all(&base).unwrap();
    }
    /// As `live_sandbox_holds_and_runs_claude`, without the prompt; `gh` is tried when installed.
    #[tokio::test]
    #[ignore = "runs the real sandbox and the network"]
    async fn live_sandbox_swaps_a_tools_token() {
        let base =
            std::env::temp_dir().join(format!("trame-sandbox-{}", uuid::Uuid::new_v4().simple()));
        let sandbox = Sandbox {
            root: base.clone(),
            bot: "0b0c".into(),
        };
        let work = sandbox.workspace();
        std::fs::create_dir_all(&work).unwrap();
        let (echo, gh) = ("the-real-token", "ghp_not-a-real-token");
        remember(
            "0b0c",
            vec![
                tool("echo", &["httpbin.org"], &["ECHO_TOKEN"], echo),
                tool("gh", &["api.github.com"], &["GH_TOKEN"], gh),
            ],
        );
        let denied = Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = denied.clone();
        let on_deny: proxy::OnDeny = Arc::new(move |target: &str, reason: &str| {
            seen.lock().unwrap().push(format!("{target}: {reason}"));
        });
        // httpbin answers with the headers it got: the token only where the proxy put it
        let probes = "printenv ECHO_TOKEN
            curl -s -m 20 -H \"Authorization: Bearer $ECHO_TOKEN\" https://httpbin.org/headers | grep -o 'Bearer [^\"]*'
            curl -s -m 20 -H \"X-Probe: $ECHO_TOKEN\" https://httpbin.org/headers | grep -o 'trame_secret_echo_'
            command -v gh > /dev/null && { gh api user 2>&1 | grep -o 'HTTP 401' || echo gh-failed; }
            env | grep -c 'real-token'";
        let args = ["-c".to_owned(), probes.to_owned()];
        let (mut cmd, guard) = command(
            &sandbox,
            Provider::Claude,
            "/bin/bash",
            &args,
            None,
            &work,
            "1a2c",
            on_deny,
        )
        .unwrap();
        let out = cmd.output().await.unwrap();
        drop(guard);
        let said = String::from_utf8_lossy(&out.stdout).into_owned();
        let mut lines: Vec<&str> = said.lines().collect();
        lines.retain(|l| *l != "HTTP 401");
        assert_eq!(
            lines,
            [
                "trame_secret_echo_",
                "Bearer the-real-token",
                "trame_secret_echo_",
                "0"
            ],
            "{said}\n{}\n{:?}",
            String::from_utf8_lossy(&out.stderr),
            denied.lock().unwrap()
        );
        std::fs::remove_dir_all(&base).unwrap();
    }

    /// One turn of the installed `provider`, run by Trame in the real sandbox behind its real proxy,
    /// with a stand-in for every host and a made-up key held by the bot's tool `key`: the key
    /// reaches the stand-in, and `holds` prints the placeholder the sandbox has instead.
    async fn answers_on_a_key_it_never_sees(
        provider: Provider,
        bot: &str,
        model: Option<&str>,
        key: Tool,
        holds: &str,
        home: &[&str],
    ) {
        const ANSWER: &str = "the stand-in answers";
        let base = temp("sandbox");
        let sandbox = Sandbox {
            root: base.clone(),
            bot: bot.into(),
        };
        let work = sandbox.workspace();
        std::fs::create_dir_all(&work).unwrap();
        let bearer = format!("Bearer {}", key.secret);
        remember(bot, vec![key]);
        let asked = Arc::new(Mutex::new(Vec::new()));
        let seen = asked.clone();
        let stand_in = swap::tests::stand_in(move |parts, body| {
            let authorization = parts.headers.get("authorization");
            let authorization = authorization.map(|v| v.to_str().unwrap().to_owned());
            let host = parts.headers["host"].to_str().unwrap();
            let host = host.split(':').next().unwrap().to_owned();
            let path = parts.uri.path().to_owned();
            let turn = path.ends_with("/chat/completions");
            seen.lock().unwrap().push((host, path, authorization));
            assert!(!body.contains("made-up"), "{body}");
            if !turn {
                let missing = axum::http::Response::builder().status(404);
                return missing.body("{}".into()).unwrap();
            }
            let chunk = |delta: Value, end: Value| {
                let chunk = json!({
                    "id": "c1", "object": "chat.completion.chunk", "created": 1, "model": "m",
                    "choices": [{"index": 0, "delta": delta, "finish_reason": end}],
                    "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
                });
                format!("data: {chunk}\n\n")
            };
            let said = json!({"role": "assistant", "content": ANSWER});
            let stream = chunk(said, Value::Null) + &chunk(json!({}), json!("stop"));
            axum::http::Response::builder()
                .header("content-type", "text/event-stream")
                .body((stream + "data: [DONE]\n\n").into())
                .unwrap()
        })
        .await;
        swap::tests::STAND_IN.set(Some(stand_in));
        let launch = crate::agent::claude::Launch {
            model: model.map(str::to_owned),
            ..Default::default()
        };
        let run = Run::start(
            "1a2d".into(),
            work.clone(),
            provider,
            None,
            launch,
            None,
            vec![],
            Some(sandbox.clone()),
        )
        .unwrap();
        run.started(Duration::from_secs(60)).await.unwrap();
        run.deliver("test", "Say something.", Some("test")).unwrap();
        for _ in 0..600 {
            tokio::time::sleep(Duration::from_millis(100)).await;
            if run.idle() {
                break;
            }
        }
        let shown = run.snapshot().to_string();
        assert!(run.stop_and_wait(Duration::from_secs(10)).await);
        let asked = asked.lock().unwrap().clone();
        assert!(shown.contains(ANSWER), "{shown}\n{asked:?}");
        assert!(!shown.contains("sandbox blocked"), "{shown}");
        assert!(
            asked
                .iter()
                .any(|(_, path, _)| path.ends_with("/chat/completions"))
        );
        for (host, path, authorization) in &asked {
            assert_eq!(authorization.as_ref(), Some(&bearer), "{host}{path}");
        }

        // the same sandbox again, on what the agent left there, with a shell in its place
        let on_deny: proxy::OnDeny = Arc::new(|_: &str, _: &str| {});
        let program = provider.bin();
        let (cmd, guard) = command(
            &sandbox,
            provider,
            &program,
            &[],
            model,
            &work,
            "1a2d",
            on_deny,
        )
        .unwrap();
        let mut args: Vec<_> = cmd.as_std().get_args().map(OsString::from).collect();
        assert!(!args.iter().any(|a| a.to_string_lossy().contains("made-up")));
        let agent = args.iter().rposition(|a| *a == *AGENT).unwrap();
        args.truncate(agent);
        let probes = format!(
            "ls -A ~
             env | grep made-up
             grep -rls made-up ~ /run/trame /etc /tmp --exclude-dir=uv --exclude-dir=node_modules
             {holds}"
        );
        args.extend(["/bin/bash".into(), "-c".into(), probes.into()]);
        let out = Command::new(cmd.as_std().get_program())
            .args(args)
            .output()
            .await
            .unwrap();
        drop(guard);
        let said = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert_eq!(said.lines().collect::<Vec<_>>(), home, "{stderr}");
        // Vibe leaves folders without the right to write
        let _ = std::process::Command::new("chmod")
            .args(["-R", "u+w"])
            .arg(&base)
            .status();
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[tokio::test]
    #[ignore = "runs the real sandbox and the installed Vibe, without the network"]
    async fn live_sandbox_runs_vibe_on_a_placeholder() {
        let key = tool(
            "vibe",
            VIBE_HOSTS,
            &["MISTRAL_API_KEY"],
            "made-up-mistral-key",
        );
        let holds = "printenv MISTRAL_API_KEY";
        let home = [".local", ".vibe", "trame_secret_vibe_"];
        answers_on_a_key_it_never_sees(vibe(), "0b0e", None, key, holds, &home).await;
    }

    #[tokio::test]
    #[ignore = "runs the real sandbox and the installed pi, without the network"]
    async fn live_sandbox_runs_pi_on_a_placeholder() {
        let key = tool("zai", &["api.z.ai"], &[], "made-up-zai-key");
        let model = Some("zai/glm-5.4");
        let holds = "cat ~/.pi/agent/auth.json";
        let home = [
            ".pi",
            r#"{"zai":{"type":"api_key","key":"trame_secret_zai_"}}"#,
        ];
        answers_on_a_key_it_never_sees(Provider::Pi, "0b0f", model, key, holds, &home).await;
    }
}
