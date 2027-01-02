//! A sandboxed bot's tools (`gh`, `sentry`, `gcx`) and its agent's API key (`vibe`, `zai`): the
//! sandbox holds a placeholder, and the proxy puts the real token in on requests to the tool's hosts
//! only.

use anyhow::Result;
use serde_json::{Map, Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
};

use super::bots::{self, Refused};
use crate::db::Db;

mod gcx;

/// One tool of a bot; its token never enters the sandbox.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Tool {
    pub name: String,
    /// Exact names the token is sent to, port 443.
    pub hosts: Vec<String>,
    /// Variables set to the placeholder in the sandbox.
    pub env: Vec<String>,
    /// Plain variables set in the sandbox.
    pub set: Vec<(String, String)>,
    /// A program of this machine the sandbox may run.
    pub program: Option<PathBuf>,
    pub secret: String,
}

impl Tool {
    /// What the sandbox holds in place of the token.
    pub(crate) fn placeholder(&self) -> String {
        // no tool's placeholder is part of another's: names hold no `_`
        format!("trame_secret_{}_", self.name)
    }
}

impl std::fmt::Debug for Tool {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Tool")
            .field("name", &self.name)
            .field("hosts", &self.hosts)
            .finish_non_exhaustive()
    }
}

static TOOLS: LazyLock<Mutex<HashMap<String, Vec<Tool>>>> = LazyLock::new(Mutex::default);

/// The tools of bot `bot` that have their token, as last loaded or saved.
pub(crate) fn of_bot(bot: &str) -> Vec<Tool> {
    let mut tools = TOOLS.lock().unwrap().get(bot).cloned().unwrap_or_default();
    if super::sharing::state(bot).is_some() {
        tools.retain(|t| issue(t).is_none());
    } else {
        tools.retain(|t| !t.secret.is_empty());
    }
    tools
}

const MAX_BLOCKED: usize = 32;
/// hosts with how often each was refused, oldest first
type Refusals = Vec<(String, u32)>;
/// What each bot's sandbox refused: kept until Trame stops.
static BLOCKED: LazyLock<Mutex<HashMap<String, Refusals>>> = LazyLock::new(Mutex::default);

/// Note that the sandbox of bot `bot` refused `target` (`host:port`).
pub(crate) fn blocked(bot: &str, target: &str) {
    let host = target
        .rsplit_once(':')
        .map_or(target, |(h, _)| h)
        .to_ascii_lowercase();
    if !valid_host(&host) {
        return;
    }
    let mut all = BLOCKED.lock().unwrap();
    let list = all.entry(bot.to_owned()).or_default();
    if let Some((_, n)) = list.iter_mut().find(|(h, _)| *h == host) {
        *n = n.saturating_add(1);
        return;
    }
    if list.len() >= MAX_BLOCKED {
        list.remove(0);
    }
    list.push((host, 1));
}

/// The hosts bot `bot`'s sandbox refused, as `[{host, count}]`, without those a tool now has.
pub(crate) fn blocked_view(bot: &str) -> Value {
    let taken: Vec<String> = TOOLS
        .lock()
        .unwrap()
        .get(bot)
        .map(|tools| tools.iter().flat_map(|t| t.hosts.clone()).collect())
        .unwrap_or_default();
    let list = BLOCKED
        .lock()
        .unwrap()
        .get(bot)
        .cloned()
        .unwrap_or_default();
    list.iter()
        .filter(|(h, _)| !taken.contains(h))
        .map(|(host, count)| json!({"host":host,"count":count}))
        .collect()
}

/// Replace what is known of bot `bot`'s tools.
pub(crate) fn remember(bot: &str, tools: Vec<Tool>) {
    TOOLS.lock().unwrap().insert(bot.to_owned(), tools);
}

pub(super) const MAX_TOOLS: usize = 8;
const MAX_HOSTS: usize = 8;
const MAX_ENV: usize = 8;
const MAX_VARS: usize = 16;
const MAX_VALUE: usize = 512;
const MAX_SECRET: usize = 4096;
/// Variables the sandbox relies on; `LD_`, `TRAME_` and `PYTHON` prefixes are refused too.
const RESERVED: &[&str] = &[
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "TERM",
    "TMPDIR",
    "NODE_OPTIONS",
    "NODE_USE_ENV_PROXY",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "REQUESTS_CA_BUNDLE",
    "CURL_CA_BUNDLE",
    "GIT_SSL_CAINFO",
    "BASH_ENV",
    "ENV",
];
const PROXY_VARS: &[&str] = &["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY"];
/// one write at a time, so the cache follows the table
static WRITING: Mutex<()> = Mutex::new(());

/// What a known tool gets for the fields a new one leaves out.
struct Preset {
    hosts: &'static [&'static str],
    env: &'static [&'static str],
    /// variable set to `https://<first host>`
    server: Option<&'static str>,
    program: Option<&'static str>,
    /// the agent whose API key this is: it comes with no program
    agent: Option<&'static str>,
    /// plain variables
    vars: &'static [(&'static str, &'static str)],
    /// Trame can create its token
    mint: bool,
}

const PRESETS: &[&str] = &["gh", "sentry", "gcx", "vibe", "zai"];

/// The known tools, as `[{name, hosts, env, server, program, installed, agent, mint}]`; may start a shell.
pub(crate) fn presets() -> Value {
    PRESETS
        .iter()
        .filter_map(|name| Some((name, preset(name)?)))
        .map(|(name, p)| {
            let program = match p.agent {
                Some(_) => None,
                None => installed(p.program.unwrap_or(name)),
            };
            json!({"name":name,"hosts":p.hosts,"env":p.env,"server":p.server,"program":program,
                   "installed":program.is_some() || p.agent.is_some(),"agent":p.agent,"mint":p.mint})
        })
        .collect()
}

fn preset(name: &str) -> Option<Preset> {
    let (hosts, env, server, program): (&[&str], &[&str], _, _) = match name {
        "gh" => (&["api.github.com", "github.com"], &["GH_TOKEN"], None, None),
        "vibe" => (
            &["api.mistral.ai", "chat.mistral.ai"],
            &["MISTRAL_API_KEY"],
            None,
            None,
        ),
        "zai" => (&["api.z.ai"], &[], None, None),
        "sentry" => (
            &["sentry.io", "us.sentry.io", "de.sentry.io"],
            &["SENTRY_AUTH_TOKEN"],
            None,
            Some("sentry"),
        ),
        "gcx" => (&[], &["GRAFANA_TOKEN"], Some("GRAFANA_SERVER"), Some("gcx")),
        _ => return None,
    };
    Some(Preset {
        hosts,
        env,
        server,
        program,
        agent: match name {
            "vibe" => Some("vibe"),
            "zai" => Some("pi"),
            _ => None,
        },
        // their usage reports, which the sandbox refuses anyway
        vars: match name {
            "gh" => &[("GH_TELEMETRY", "false")],
            "gcx" => &[("GCX_TELEMETRY", "disabled")],
            _ => &[],
        },
        mint: name == "gcx",
    })
}

/// `name` on PATH or in the system folders, else where the agents' CLIs are looked for.
fn installed(name: &str) -> Option<PathBuf> {
    super::sandbox::which(name).or_else(|| {
        let bare = !name.contains('/');
        bare.then(|| super::run::resolve(name))
            .flatten()
            .map(PathBuf::from)
    })
}

/// `[a-z0-9-]`, not starting or ending with a dash: a tool's name, or a host's label.
pub(super) fn valid_label(label: &str, max: usize) -> bool {
    (1..=max).contains(&label.len())
        && !label.starts_with('-')
        && !label.ends_with('-')
        && label
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// A DNS name of two labels or more; never an address.
fn valid_host(name: &str) -> bool {
    let labels: Vec<&str> = name.split('.').collect();
    name.len() <= 253
        && labels.len() >= 2
        && labels.iter().all(|l| valid_label(l, 63))
        && labels
            .last()
            .is_some_and(|l| !l.bytes().all(|b| b.is_ascii_digit()))
}

fn check_variable(name: &str) -> Result<(), String> {
    let reserved = RESERVED.contains(&name)
        || PROXY_VARS.iter().any(|p| p.eq_ignore_ascii_case(name))
        || ["LD_", "TRAME_", "PYTHON"]
            .iter()
            .any(|p| name.starts_with(p));
    if reserved {
        return Err(format!("{name} is reserved by the sandbox"));
    }
    let mut bytes = name.bytes();
    let first = |c: u8| c.is_ascii_uppercase() || c == b'_';
    if name.len() > 64
        || !bytes.next().is_some_and(first)
        || !bytes.all(|c| first(c) || c.is_ascii_digit())
    {
        return Err("a variable is A-Z, 0-9 and _, up to 64 characters".into());
    }
    Ok(())
}

/// A list of strings, without repeats.
fn strings(value: &Value, what: &str) -> Result<Vec<String>, String> {
    let refusal = || format!("{what} is a list of text");
    let mut list: Vec<String> = Vec::new();
    for item in value.as_array().ok_or_else(refusal)? {
        let item = item.as_str().ok_or_else(refusal)?.to_owned();
        if !list.contains(&item) {
            list.push(item);
        }
    }
    Ok(list)
}

fn variables(value: &Value) -> Result<Vec<(String, String)>, String> {
    let object = value
        .as_object()
        .ok_or("vars is an object of names and values")?;
    object
        .iter()
        .map(|(k, v)| {
            v.as_str()
                .filter(|v| v.chars().count() <= MAX_VALUE && !v.chars().any(char::is_control))
                .map(|v| (k.clone(), v.to_owned()))
                .ok_or_else(|| {
                    "a value is text up to 512 characters, without control characters".to_owned()
                })
        })
        .collect()
}

/// The absolute path of `asked`, a path or a name `lookup` finds.
fn resolve(asked: &str, lookup: impl Fn(&str) -> Option<PathBuf>) -> Result<PathBuf, String> {
    if asked.contains('/') && !Path::new(asked).is_absolute() {
        return Err("a program is an absolute path or a bare name".into());
    }
    let found = lookup(asked)
        .filter(|p| p.is_absolute() && p.is_file())
        .ok_or("no such program on this machine")?;
    let named = found.file_name().and_then(|n| n.to_str()).is_some_and(|n| {
        n.len() <= 64
            && n.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    });
    if !named || found.to_str().is_none() {
        return Err("a program's file name is letters, digits, . _ and -, up to 64".into());
    }
    Ok(found)
}

/// Tool `name` as `body` asks, over `current` or else its preset.
fn build(
    name: &str,
    body: &Value,
    current: Option<&Tool>,
    lookup: impl Fn(&str) -> Option<PathBuf>,
) -> Result<Tool, String> {
    if !valid_label(name, 32) {
        return Err("a tool name is a-z, 0-9 and inner dashes, up to 32 characters".into());
    }
    let field = |k: &str| body.get(k).filter(|v| !v.is_null());
    let known = preset(name);
    // a stored tool keeps its own fields
    let preset = known.as_ref().filter(|_| current.is_none());
    let owned = |list: &[&str]| list.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();

    let hosts = match field("hosts") {
        Some(v) => {
            let mut hosts: Vec<String> = strings(v, "hosts")?
                .iter()
                .map(|h| h.trim().to_ascii_lowercase())
                .collect();
            hosts.dedup();
            hosts
        }
        None => current.map_or_else(
            || preset.map_or_else(Vec::new, |p| owned(p.hosts)),
            |t| t.hosts.clone(),
        ),
    };
    if hosts.len() > MAX_HOSTS {
        return Err("at most 8 hosts".into());
    }
    if hosts.is_empty() && preset.is_some_and(|p| p.server.is_some()) {
        return Err(format!("{name} needs its host"));
    }
    if hosts.iter().any(|h| h.contains('*')) {
        return Err("a tool's host is an exact name, without *".into());
    }
    if let Some(bad) = hosts.iter().find(|h| !valid_host(h)) {
        return Err(format!("{bad:?} is not a host name"));
    }

    let env = match field("env") {
        Some(v) => strings(v, "env")?,
        None => current.map_or_else(
            || preset.map_or_else(Vec::new, |p| owned(p.env)),
            |t| t.env.clone(),
        ),
    };
    if env.len() > MAX_ENV {
        return Err("at most 8 token variables".into());
    }
    let server = |hosts: &[String]| {
        let var = known.as_ref().and_then(|p| p.server);
        var.zip(hosts.first())
            .map(|(var, host)| (var.to_owned(), format!("https://{host}")))
    };
    let mut set = match (field("vars"), current) {
        (Some(v), _) => variables(v)?,
        (None, Some(t)) => {
            // the one made from the first host follows it
            let made = server(&t.hosts);
            let kept = t.set.iter().filter(|v| made.as_ref() != Some(v));
            kept.cloned().collect()
        }
        (None, None) => Vec::new(),
    };
    let plain = known.iter().flat_map(|p| p.vars);
    let plain = plain.map(|(k, v)| ((*k).to_owned(), (*v).to_owned()));
    for var in plain.chain(server(&hosts)) {
        if !set.iter().any(|(k, _)| *k == var.0) {
            set.push(var);
        }
    }
    if set.len() > MAX_VARS {
        return Err("at most 16 plain variables".into());
    }
    for var in env.iter().chain(set.iter().map(|(k, _)| k)) {
        check_variable(var)?;
    }
    if set.iter().any(|(k, _)| env.contains(k)) {
        return Err("a variable holds the token or a plain value, not both".into());
    }

    let program = match field("program") {
        Some(v) => Some(resolve(v.as_str().ok_or("a program is text")?, &lookup)?),
        None => match (current, preset.map(|p| p.program)) {
            (Some(t), _) => t.program.clone(),
            (None, Some(Some(p))) => Some(
                resolve(p, &lookup).map_err(|_| format!("{p} is not installed on this machine"))?,
            ),
            // an agent's key runs no program
            (None, Some(None)) if preset.is_some_and(|p| p.agent.is_some()) => None,
            // the sandbox has what /usr holds
            (None, Some(None)) => resolve(name, &lookup)
                .ok()
                .filter(|p| p.canonicalize().is_ok_and(|p| !p.starts_with("/usr"))),
            (None, None) => None,
        },
    };

    let secret = match field("secret") {
        Some(v) => v
            .as_str()
            .filter(|s| {
                (1..=MAX_SECRET).contains(&s.chars().count())
                    && !s.chars().any(|c| c.is_whitespace() || c.is_control())
            })
            .ok_or("a token is 1 to 4096 characters, without spaces")?
            .to_owned(),
        None => current
            .map(|t| t.secret.clone())
            .filter(|s| !s.is_empty())
            .ok_or("this tool needs its token")?,
    };
    Ok(Tool {
        name: name.to_owned(),
        hosts,
        env,
        set,
        program,
        secret,
    })
}

/// What the app and the CLI see of a tool: never its token.
fn view(tool: &Tool) -> Value {
    json!({
        "name": tool.name,
        "hosts": tool.hosts,
        "env": tool.env,
        "vars": vars_object(tool),
        "program": tool.program,
        "placeholder": tool.placeholder(),
        "token": !tool.secret.is_empty(),
    })
}

fn vars_object(tool: &Tool) -> Value {
    Value::Object(
        tool.set
            .iter()
            .map(|(k, v)| (k.clone(), json!(v)))
            .collect::<Map<_, _>>(),
    )
}

/// A stored tool, with its token from `tokens` (its bot's, by tool).
fn from_row(r: &Value, tokens: &Value) -> Option<Tool> {
    let name = r["name"].as_str()?;
    Some(Tool {
        name: name.to_owned(),
        hosts: strings(&r["hosts"], "hosts").ok()?,
        env: strings(&r["env"], "env").ok()?,
        set: variables(&r["vars"]).ok()?,
        program: r["program"].as_str().map(PathBuf::from),
        secret: tokens[name].as_str().unwrap_or_default().to_owned(),
    })
}

const ROWS: &str = "select t.bot_id::text as bot_id, b.name as bot, t.name, t.hosts, t.env, t.vars,
            t.program
       from agent_bot_tools t join agent_bots b on b.id = t.bot_id";

fn stored(db: &mut Db, bot: &str) -> Result<Vec<Tool>> {
    let root = db.root_path()?.to_path_buf();
    let rows = db.query(
        &format!("{ROWS} where t.bot_id = $1::uuid order by t.name"),
        &[json!(bot)],
    )?;
    let name = rows.first().and_then(|r| r["bot"].as_str());
    let tokens = name.map_or(Value::Null, |n| crate::secrets::bot_tool_tokens(&root, n));
    Ok(rows.iter().filter_map(|r| from_row(r, &tokens)).collect())
}

/// The id and name of bot `id` as the database writes them, when there is such a bot.
fn known(db: &mut Db, id: &str) -> Result<Option<(String, String)>> {
    if !bots::valid_id(id) {
        return Ok(None);
    }
    let rows = db.query(
        "select id::text as id, name from agent_bots where id = $1::uuid",
        &[json!(id)],
    )?;
    let text = |key: &str| {
        rows.first()
            .and_then(|r| r[key].as_str().map(str::to_owned))
    };
    Ok(text("id").zip(text("name")))
}

/// Read every bot's tools into the cache.
pub(crate) fn load(db: &mut Db) -> Result<()> {
    let root = db.root_path()?.to_path_buf();
    let secrets = crate::secrets::read(&crate::secrets::file(&root));
    let rows = db.query(&format!("{ROWS} order by t.bot_id, t.name"), &[])?;
    let mut all: HashMap<&str, Vec<Tool>> = HashMap::new();
    for row in &rows {
        let key = crate::secrets::credential_key(&secrets, row["bot"].as_str().unwrap_or_default());
        let tokens = &secrets["bots"][key]["tools"];
        if let (Some(bot), Some(tool)) = (row["bot_id"].as_str(), from_row(row, tokens)) {
            all.entry(bot).or_default().push(tool);
        }
    }
    for (bot, tools) in all {
        remember(bot, tools);
    }
    Ok(())
}

fn issue(tool: &Tool) -> Option<String> {
    let name = &tool.name;
    if tool.secret.is_empty() {
        Some(format!("Missing {name} token"))
    } else if tool.hosts.is_empty() {
        Some(format!("Configure {name} hosts"))
    } else if tool.program.as_ref().is_some_and(|p| !p.is_file()) {
        Some(format!("Missing {name} program"))
    } else {
        None
    }
}

fn required(tools: &[Tool], expected: &Value) -> Option<String> {
    expected
        .as_array()?
        .iter()
        .filter_map(Value::as_str)
        .find_map(|name| match tools.iter().find(|t| t.name == name) {
            Some(tool) => issue(tool),
            None => Some(format!("Missing {name} token")),
        })
}

pub(super) fn problem(db: &mut Db, id: &str, expected: &Value) -> Result<Option<String>> {
    Ok(required(&stored(db, id)?, expected))
}

/// The views of bot `bot_id`'s tools.
pub(crate) fn list(db: &mut Db, bot_id: &str) -> Result<Vec<Value>, Refused> {
    let (bot, _) = known(db, bot_id)?.ok_or(Refused::Missing)?;
    let local = stored(db, &bot)?;
    let mut list = local
        .iter()
        .map(|t| {
            let mut row = view(t);
            if let Some(message) = issue(t) {
                row["problem"] = json!(message);
            }
            row
        })
        .collect::<Vec<_>>();
    if let Some(state) = super::sharing::state(&bot) {
        for name in state.definition["tools"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            if local.iter().all(|t| t.name != name) {
                list.push(json!({"name":name,"hosts":[],"env":[],"vars":{},"program":null,"token":false,"unconfigured":true,
                    "placeholder":format!("trame_secret_{name}_"),"problem":format!("Missing {name} token")}));
            }
        }
    }
    Ok(list)
}

/// Bot `bot_id`'s id and name, and its tool `name` as `body` would save it.
fn plan(
    db: &mut Db,
    bot_id: &str,
    name: &str,
    body: &Value,
) -> Result<(String, String, Tool), Refused> {
    let (bot, bot_name) = known(db, bot_id)?.ok_or(Refused::Missing)?;
    let tools = stored(db, &bot)?;
    let current = tools.iter().find(|t| t.name == name);
    if current.is_none() && tools.len() >= MAX_TOOLS {
        return Err(Refused::Invalid("a bot has at most 8 tools".into()));
    }
    let tool = build(name, body, current, installed).map_err(Refused::Invalid)?;
    Ok((bot, bot_name, tool))
}

/// Create or update tool `name` of bot `bot_id` from `{hosts?, env?, vars?, program?, secret?}`.
pub(crate) fn save(db: &mut Db, bot_id: &str, name: &str, body: &Value) -> Result<Value, Refused> {
    let _writing = WRITING.lock().unwrap();
    let (bot, bot_name, tool) = plan(db, bot_id, name, body)?;
    let root = db.root_path()?.to_path_buf();
    db.query(
        "insert into agent_bot_tools (bot_id, name, hosts, env, vars, program)
         values ($1::uuid, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6)
         on conflict (bot_id, name) do update set hosts = excluded.hosts, env = excluded.env,
           vars = excluded.vars, program = excluded.program",
        &[
            json!(bot),
            json!(tool.name),
            json!(json!(tool.hosts).to_string()),
            json!(json!(tool.env).to_string()),
            json!(vars_object(&tool).to_string()),
            json!(tool.program),
        ],
    )?;
    crate::secrets::set_bot_tool_token(&root, &bot_name, &tool.name, Some(&tool.secret))?;
    remember(&bot, stored(db, &bot)?);
    update_requirements(db, &bot)?;
    Ok(view(&tool))
}

/// Create a read-only token with the user's own login, then [`save`] tool `name` with it; `{hosts?}`.
pub(crate) fn mint(db: &mut Db, bot_id: &str, name: &str, body: &Value) -> Result<Value, Refused> {
    let invalid = Refused::Invalid;
    if !preset(name).is_some_and(|p| p.mint) {
        return Err(invalid(format!(
            "Trame cannot create a token for {name}: paste one"
        )));
    }
    let (bot, bot_name) = known(db, bot_id)?.ok_or(Refused::Missing)?;
    let current = stored(db, &bot)?.into_iter().find(|t| t.name == name);
    // the user's own program, never the one the tool names
    let program = resolve(name, installed)
        .map_err(|_| invalid(format!("{name} is not installed on this machine")))?;
    let stack = gcx::Stack::current(&program).map_err(invalid)?;

    // refused before Grafana makes anything
    let request = stack.tool(&body["hosts"], current.as_ref());
    let mut request = request.map_err(invalid)?;
    request["secret"] = json!("not-made-yet");
    let (_, _, planned) = plan(db, bot_id, name, &request)?;
    stack.check(&planned.hosts).map_err(invalid)?;

    let token = gcx::mint(&program, &bot_name).map_err(invalid)?;
    request["secret"] = json!(token.key);
    save(db, bot_id, name, &request).map_err(|refused| {
        let why = match refused {
            Refused::Missing => "the bot is gone".to_owned(),
            Refused::Invalid(why) => why,
            Refused::Db(e) => {
                eprintln!("bots: {e:#}");
                "the tool could not be saved".to_owned()
            }
        };
        invalid(why + &token.revoke(&program))
    })
}

/// Remove tool `name` of bot `bot_id`; false when it has none of that name.
pub(crate) fn remove(db: &mut Db, bot_id: &str, name: &str) -> Result<bool, Refused> {
    let _writing = WRITING.lock().unwrap();
    let (bot, bot_name) = known(db, bot_id)?.ok_or(Refused::Missing)?;
    let root = db.root_path()?.to_path_buf();
    let rows = db.query(
        "delete from agent_bot_tools where bot_id = $1::uuid and name = $2 returning name",
        &[json!(bot), json!(name)],
    )?;
    crate::secrets::set_bot_tool_token(&root, &bot_name, name, None)?;
    remember(&bot, stored(db, &bot)?);
    update_requirements(db, &bot)?;
    Ok(!rows.is_empty())
}

/// Only the source can change which tools every runner needs.
fn update_requirements(db: &mut Db, bot: &str) -> Result<()> {
    db.query("update agent_shared_bots set routing=jsonb_set(routing,'{tools}',
        (select coalesce(jsonb_agg(name order by name),'[]'::jsonb) from agent_bot_tools where bot_id=$1::uuid))
        where bot_id=$1::uuid and device=source_device",&[json!(bot)])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_tool_names_are_not_local_credentials() {
        let expected = json!(["api"]);
        let missing = Some("Missing api token".to_owned());
        assert_eq!(required(&[], &expected), missing);
        let mut tool = Tool {
            name: "api".into(),
            hosts: vec!["example.org".into()],
            env: vec![],
            set: vec![],
            program: None,
            secret: String::new(),
        };
        assert_eq!(required(std::slice::from_ref(&tool), &expected), missing);
        tool.secret = "local-only".into();
        assert_eq!(required(std::slice::from_ref(&tool), &expected), None);
        tool.program = Some("/no/such/program".into());
        assert_eq!(
            required(&[tool], &expected).as_deref(),
            Some("Missing api program")
        );
    }

    fn installed() -> (PathBuf, PathBuf) {
        let dir = crate::workspace()
            .join(".scratch")
            .join(format!("tools-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let program = dir.join("gcx");
        std::fs::write(&program, "").unwrap();
        (dir, program)
    }

    #[test]
    fn a_tool_is_checked_before_it_is_kept() {
        let (dir, program) = installed();
        let lookup = |name: &str| Some(PathBuf::from(name)).filter(|p| p.is_file());
        let ok = |name: &str, patch: Value| {
            let mut body = json!({"hosts":["a.example.com"],"env":["TOKEN"],"secret":"s3cret"});
            body.as_object_mut()
                .unwrap()
                .extend(patch.as_object().unwrap().clone());
            build(name, &body, None, lookup).is_ok()
        };
        let cases = [
            ("my-tool", json!({}), true),
            ("t", json!({"hosts":[" API.Example.COM "],"env":[]}), true),
            ("t", json!({"vars":{"REGION":"eu"},"program":program}), true),
            ("-t", json!({}), false),
            ("T", json!({}), false),
            ("t", json!({"hosts":[]}), true),
            ("t", json!({"hosts":["localhost"]}), false),
            ("t", json!({"hosts":["*.example.com"]}), false),
            ("t", json!({"hosts":["10.0.0.1"]}), false),
            ("t", json!({"hosts":["a.com:443"]}), false),
            ("t", json!({"hosts":["https://a.com"]}), false),
            ("t", json!({"hosts":["a-.com"]}), false),
            ("t", json!({"env":["lower"]}), false),
            ("t", json!({"env":["PATH"]}), false),
            ("t", json!({"env":["LD_PRELOAD"]}), false),
            ("t", json!({"vars":{"https_proxy":"x"}}), false),
            ("t", json!({"vars":{"A":"line\nbreak"}}), false),
            ("t", json!({"vars":{"TOKEN":"x"}}), false),
            ("t", json!({"program":"bin/gcx"}), false),
            ("t", json!({"program":dir}), false),
            ("t", json!({"secret":"two words"}), false),
            ("t", json!({"secret":null}), false),
        ];
        for (name, patch, want) in cases {
            assert_eq!(ok(name, patch.clone()), want, "{name} {patch}");
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_preset_fills_what_a_new_tool_leaves_out() {
        let (dir, program) = installed();
        let found = |name: &str| (name == "gcx").then(|| program.clone());
        let missing = |_: &str| None;
        let secret = json!({"secret":"s3cret"});

        let gh = build("gh", &secret, None, missing).unwrap();
        assert_eq!(gh.hosts, ["api.github.com", "github.com"]);
        assert_eq!((gh.env, gh.program), (vec!["GH_TOKEN".to_owned()], None));
        let vibe = build("vibe", &secret, None, missing).unwrap();
        assert_eq!(vibe.hosts, ["api.mistral.ai", "chat.mistral.ai"]);
        assert_eq!(vibe.env, ["MISTRAL_API_KEY"]);
        let zai = build("zai", &secret, None, missing).unwrap();
        assert_eq!((zai.hosts, zai.env), (vec!["api.z.ai".to_owned()], vec![]));
        // outside /usr, the sandbox must be given it, but an agent's key has no program
        for (name, want) in [("gh", Some(program.as_path())), ("vibe", None)] {
            let tool = build(name, &secret, None, |_| Some(program.clone())).unwrap();
            assert_eq!(tool.program.as_deref(), want, "{name}");
        }

        assert!(build("gcx", &secret, None, found).is_err(), "no host");
        let body = json!({"hosts":["acme.grafana.net"],"secret":"s3cret"});
        let gcx = build("gcx", &body, None, found).unwrap();
        let server = json!("https://acme.grafana.net");
        let vars = json!({"GCX_TELEMETRY":"disabled","GRAFANA_SERVER":server});
        assert_eq!(vars_object(&gcx), vars);
        assert_eq!(gcx.program.as_deref(), Some(program.as_path()));
        assert_eq!(
            build("gcx", &body, None, missing).unwrap_err(),
            "gcx is not installed on this machine"
        );
        // an update keeps the stored token and fields
        assert_eq!(
            build("gcx", &json!({}), Some(&gcx), missing).as_ref(),
            Ok(&gcx)
        );
        // whatever an update sends, the preset's variables stay, and the server follows the host
        for (update, id, server) in [
            (json!({"vars":{"GRAFANA_ORG_ID":"1"}}), json!("1"), server),
            (
                json!({"hosts":["b.grafana.net"]}),
                Value::Null,
                json!("https://b.grafana.net"),
            ),
            (
                json!({"vars":{"GRAFANA_SERVER":"https://acme.grafana.net/sub"}}),
                Value::Null,
                json!("https://acme.grafana.net/sub"),
            ),
        ] {
            let vars = vars_object(&build("gcx", &update, Some(&gcx), missing).unwrap());
            assert_eq!(
                (&vars["GRAFANA_ORG_ID"], &vars["GRAFANA_SERVER"]),
                (&id, &server),
                "{update}"
            );
            assert_eq!(vars["GCX_TELEMETRY"], "disabled", "{update}");
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn blocked_hosts_are_counted_until_a_tool_has_them() {
        let bot = "blocked-hosts-test";
        for target in [
            "API.example.com:443",
            "api.example.com:443",
            "cdn.example.com:443",
            "10.0.0.1:80",
            "localhost:1",
        ] {
            blocked(bot, target);
        }
        assert_eq!(
            blocked_view(bot),
            json!([{"host":"api.example.com","count":2},{"host":"cdn.example.com","count":1}])
        );
        let body = json!({"hosts":["api.example.com"],"secret":"s3cret"});
        remember(bot, vec![build("t", &body, None, |_| None).unwrap()]);
        assert_eq!(
            blocked_view(bot),
            json!([{"host":"cdn.example.com","count":1}])
        );
    }

    #[test]
    fn the_token_is_never_shown() {
        let body = json!({"secret":"s3cret-value"});
        let tool = build("gh", &body, None, |_| None).unwrap();
        for shown in [view(&tool).to_string(), format!("{tool:?}")] {
            assert!(!shown.contains("s3cret"), "{shown}");
        }
    }
}
