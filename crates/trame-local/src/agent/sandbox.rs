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

/// What an agent needs in a sandbox: its folder in the home (kept per run), its login there, the
/// fields of that login it may see, and the hosts it calls.
struct Needs {
    state: &'static str,
    login: &'static str,
    copy: fn(&Value) -> Option<Value>,
    hosts: &'static [&'static str],
    env: &'static [(&'static str, &'static str)],
    not_logged_in: &'static str,
}

fn needs(provider: Provider) -> Result<Needs, &'static str> {
    match provider {
        Provider::Claude => Ok(Needs {
            state: ".claude",
            login: ".credentials.json",
            copy: claude_login,
            hosts: &[
                "api.anthropic.com",
                "*.anthropic.com",
                "claude.ai",
                "*.claude.ai",
                "*.claude.com",
            ],
            env: &[
                ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1"),
                ("DISABLE_AUTOUPDATER", "1"),
            ],
            not_logged_in: "Claude Code is not logged in with a Claude account on this machine",
        }),
        Provider::Codex => Ok(Needs {
            state: ".codex",
            login: "auth.json",
            copy: codex_login,
            hosts: &[
                "api.openai.com",
                "auth.openai.com",
                "chatgpt.com",
                "*.chatgpt.com",
            ],
            env: &[],
            not_logged_in: "Codex is not logged in with ChatGPT on this machine (an API key would be \
                 exposed in the sandbox)",
        }),
        Provider::Acp(_) | Provider::Pi => Err("Only Claude and Codex can run sandboxed, for now."),
    }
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

/// The host programs and paths a sandboxed run needs, found and checked.
struct Tools {
    bwrap: PathBuf,
    systemd_run: PathBuf,
    relay: PathBuf,
    program: PathBuf,
    home: PathBuf,
    cwd: PathBuf,
    writable: bool,
    needs: Needs,
}

/// What this machine needs to start `provider` sandboxed at all: the tools, the CLI, its login.
fn host(provider: Provider, program: &str) -> Result<Tools, &'static str> {
    if !cfg!(target_os = "linux") {
        return Err("sandboxed runs need Linux");
    }
    let needs = needs(provider)?;
    let bwrap = which("bwrap").ok_or("bubblewrap (bwrap) is not installed on this machine")?;
    let systemd_run = which("systemd-run").ok_or("systemd-run is not installed on this machine")?;
    let relay = relay_bin().ok_or("trame-sandbox-relay is missing next to Trame")?;
    let program = which(program)
        .and_then(|p| p.canonicalize().ok())
        .ok_or("the agent's CLI is not installed")?;
    let home = host_home().ok_or("HOME is not set")?;
    if !home.join(needs.state).join(needs.login).is_file() {
        return Err(needs.not_logged_in);
    }
    Ok(Tools {
        bwrap,
        systemd_run,
        relay,
        program,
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
    cwd: &Path,
) -> Result<Tools, &'static str> {
    let mut tools = host(provider, program)?;
    (tools.cwd, tools.writable) = folder(sandbox, cwd, &tools.home)?;
    Ok(tools)
}

/// Whether this machine can start `provider` sandboxed now, and if not, why.
pub(crate) fn ready(provider: Provider) -> Result<(), &'static str> {
    host(provider, &provider.bin()).map(|_| ())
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
    needs(provider)?;
    match (cwd, host_home()) {
        (Some(cwd), Some(home)) => chosen(root, cwd, &home).map(|_| ()),
        (Some(_), None) => Err("HOME is not set"),
        (None, _) => Ok(()),
    }
}

/// Whether `provider` can start in `sandbox` in `cwd` now, and if not, why.
pub(crate) fn check(sandbox: &Sandbox, provider: Provider, cwd: &Path) -> Result<(), &'static str> {
    tools(sandbox, provider, &provider.bin(), cwd).map(|_| ())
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
    cwd: &Path,
    run: &str,
    on_deny: proxy::OnDeny,
) -> Result<(Command, Guard), &'static str> {
    let id = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-');
    if !id(&sandbox.bot) || !id(run) {
        return Err("could not prepare the sandbox: the run has no valid bot");
    }
    let tools = tools(sandbox, provider, program, cwd)?;
    let failed = |_| "could not prepare the sandbox";
    let state = sandbox.state(run);
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&state)
        .map_err(failed)?;
    // the login is mounted over this name: a link the agent left there would move the mount
    let target = state.join(tools.needs.login);
    match std::fs::symlink_metadata(&target) {
        Ok(m) if m.is_dir() => std::fs::remove_dir_all(&target).map_err(failed)?,
        Ok(m) if !m.is_file() => std::fs::remove_file(&target).map_err(failed)?,
        _ => {}
    }
    let dir = runtime_dir().ok_or("could not prepare the sandbox: no private runtime folder")?;
    // a fresh name per start: a run restarting never touches its last start's files
    let tag = format!("{run}-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let file = |suffix: &str| dir.join(format!("{tag}.{suffix}"));
    let socket = file("sock");
    let login = file("login");
    let mut files = vec![socket.clone(), login.clone()];
    // only the login's short-lived token goes in: no refresh token that could rotate, and so
    // revoke, the user's own login; no other service's secrets kept in the same file
    let copy = std::fs::read(tools.home.join(tools.needs.state).join(tools.needs.login))
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|v| (tools.needs.copy)(&v))
        .ok_or(tools.needs.not_logged_in)?;
    private_file(&login, copy.to_string().as_bytes()).map_err(failed)?;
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
    let path = if mounts.len() > 1 {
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
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned())),
    );
    // a tool's variable never replaces one the sandbox sets itself
    for (key, value) in tool_env {
        if !env.iter().any(|(k, _)| *k == key) {
            env.push((key, value));
        }
    }
    let agent_state = tools.home.join(tools.needs.state);
    let plan = Plan {
        home: &tools.home,
        state: (&state, &agent_state),
        login: (&login, &agent_state.join(tools.needs.login)),
        cwd: &tools.cwd,
        writable: tools.writable,
        program: &tools.program,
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
    state: (&'a Path, &'a Path),
    login: (&'a Path, &'a Path),
    cwd: &'a Path,
    writable: bool,
    program: &'a Path,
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
    push(&[&"--bind", &plan.state.0, &plan.state.1]);
    push(&[&"--ro-bind", &plan.login.0, &plan.login.1]);
    push(&[&"--ro-bind", &plan.program, &AGENT]);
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
    a.extend(plan.args.iter().map(OsString::from));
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
    use std::sync::Arc;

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
            (Provider::parse("agy").unwrap(), false),
            (Provider::Pi, false),
        ] {
            assert_eq!(
                fits(Path::new("/data"), provider, None).is_ok(),
                ok,
                "{provider:?}"
            );
        }
    }

    #[test]
    fn bwrap_args_write_only_the_state_and_the_workspace() {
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
            let cwd = Path::new("/data/bots/b");
            let args = bwrap_args(
                &Plan {
                    home: Path::new("/home/u"),
                    state: (
                        Path::new("/data/bot-state/b/r"),
                        Path::new("/home/u/.claude"),
                    ),
                    login: (
                        Path::new("/run/user/1/trame-sandbox/r.login"),
                        Path::new("/home/u/.claude/.credentials.json"),
                    ),
                    cwd,
                    writable,
                    program: Path::new("/home/u/.local/share/claude/versions/9"),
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
            let args: Vec<&str> = args.iter().map(|a| a.to_str().unwrap()).collect();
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
        use crate::agent::tools::{Tool, remember};
        let base =
            std::env::temp_dir().join(format!("trame-sandbox-{}", uuid::Uuid::new_v4().simple()));
        let sandbox = Sandbox {
            root: base.clone(),
            bot: "0b0c".into(),
        };
        let work = sandbox.workspace();
        std::fs::create_dir_all(&work).unwrap();
        let tool = |name: &str, host: &str, env: &str, secret: &str| Tool {
            name: name.into(),
            hosts: vec![host.into()],
            env: vec![env.into()],
            set: vec![],
            program: None,
            secret: secret.into(),
        };
        remember(
            "0b0c",
            vec![
                tool("echo", "httpbin.org", "ECHO_TOKEN", "the-real-token"),
                tool("gh", "api.github.com", "GH_TOKEN", "ghp_not-a-real-token"),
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
}
