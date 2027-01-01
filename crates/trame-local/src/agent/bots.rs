//! Bots: named agent setups (provider, folder, mode) that Slack, a hook or the app start runs from.
//! Sharing publishes a restricted definition. The bot row and its credentials stay local.

use anyhow::Result;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    os::unix::fs::DirBuilderExt,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use super::run::{Provider, Run, valid_choice};
use super::sandbox::Sandbox;
use super::{MODES, claude::Launch};
use crate::db::Db;

/// Live runs a bot may have at once; a trigger beyond it is refused, not queued.
pub(super) const MAX_LIVE: usize = 4;
static STARTING: Mutex<()> = Mutex::new(());
const MAX_BOTS: i64 = 64;
const COLUMNS: &str =
    "id, name, provider, cwd, mode, model, effort, slack, hook, role, face, hue, sandbox, project_id, instructions,
    agent_defaults,
    exists (select 1 from agent_bot_images i where i.bot_id = agent_bots.id) as has_image,
    (select json_build_object('botUser', s.bot_user_id, 'botName', s.bot_user_name,
                              'teamName', s.team_name)
       from agent_bot_slack s where s.bot_id = agent_bots.id) as slack_app";
/// Largest system prompt a bot may keep.
pub(super) const MAX_INSTRUCTIONS: usize = 32 << 10;
const INSTRUCTION_FILES: &[&str] = &["CLAUDE.md", "AGENTS.md", "GEMINI.md"];
/// A style letter (flat face, sprite, chip, blot) and a variant.
pub(super) const FACES: &[&str] = &[
    "f1", "f2", "f3", "f4", "s1", "s2", "s3", "s4", "c1", "c2", "c3", "c4", "b1", "b2", "b3", "b4",
];
/// Largest avatar an upload may be.
pub(crate) const MAX_IMAGE: usize = 256 << 10;

/// The model and effort an agent starts a bot's runs on; None leaves the choice to the agent.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Defaults {
    pub model: Option<String>,
    pub effort: Option<String>,
}

impl Defaults {
    fn is_empty(&self) -> bool {
        self.model.is_none() && self.effort.is_none()
    }

    fn json(&self) -> Value {
        json!({"model":self.model,"effort":self.effort})
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Bot {
    pub id: String,
    pub name: String,
    pub provider: Provider,
    /// None: runs use its own workspace
    pub cwd: Option<PathBuf>,
    pub mode: Option<String>,
    /// its own agent's
    pub model: Option<String>,
    pub effort: Option<String>,
    /// the other agents' model and effort, by agent name
    pub others: BTreeMap<&'static str, Defaults>,
    /// offered to Slack mentions
    pub slack: bool,
    /// its runs start sandboxed, or not at all
    pub sandbox: bool,
    /// the secret a hook presents to start a run
    pub hook: String,
    pub role: Option<String>,
    pub face: Option<String>,
    pub hue: Option<i64>,
    /// the project page it works for
    pub project: Option<String>,
    /// appended to the agent's built-in system prompt on every run
    pub instructions: Option<String>,
    pub has_image: bool,
    /// its own Slack app, `{botUser, teamName}`, when it has one
    pub slack_app: Option<Value>,
}

/// A bot's runs now: still running, mid-turn, and waiting on a person.
#[derive(Clone, Copy, Default)]
pub(crate) struct Load {
    pub live: usize,
    pub working: usize,
    pub waiting: usize,
}

impl Bot {
    /// What the app shows; the hook secret only through its own route.
    pub(crate) fn summary(&self, root: &Path, load: Load) -> Value {
        let refused = super::sandbox::ready(self.provider, &self.id, self.model.as_deref()).err();
        json!({
            "id":self.id,"name":self.name,"provider":self.provider.name(),"cwd":self.cwd,
            "workspace":workspace(root, &self.id),
            "mode":self.mode,"model":self.model,"effort":self.effort,"slack":self.slack,"sandbox":self.sandbox,
            "agentDefaults":defaults_json(&self.all_defaults()),
            // why its runs could not start sandboxed on this machine, asked for or not
            "sandboxProblem":refused.as_ref().map(|r| &r.why),
            // the tool to add when that is all it lacks
            "sandboxTool":refused.as_ref().and_then(|r| r.tool),
            "live":load.live,"working":load.working,"waiting":load.waiting,
            "role":self.role,"face":self.face,"hue":self.hue.unwrap_or_else(|| name_hue(&self.name)),
            "project":self.project,"instructions":self.instructions,
            "instructionFiles":instruction_files(root, &self.id, self.cwd.as_deref()),
            "hasImage":self.has_image,
            "slackApp":self.slack_app.as_ref().map(|a| json!({
                "connected":true,"botUser":a["botUser"],"botName":a["botName"],"teamName":a["teamName"],
            })),
        })
    }

    fn from_row(r: &Value, root: &Path) -> Option<Self> {
        let text = |k: &str| r[k].as_str().map(str::to_owned);
        let id = text("id")?;
        let name = text("name")?;
        let hook = crate::secrets::bot_hook(root, &name, &id)
            .or_else(|| text("hook").filter(|h| !h.is_empty()))
            .unwrap_or_default();
        Some(Self {
            id,
            name,
            provider: provider(r["provider"].as_str()?)?,
            cwd: Some(r["cwd"].as_str()?)
                .filter(|c| !c.is_empty())
                .map(PathBuf::from),
            mode: text("mode"),
            model: text("model"),
            effort: text("effort"),
            others: stored_defaults(&r["agent_defaults"]),
            slack: r["slack"] == true,
            sandbox: r["sandbox"] == true,
            hook,
            role: text("role"),
            face: text("face"),
            hue: r["hue"].as_i64(),
            project: text("project_id"),
            instructions: text("instructions").filter(|s| !s.trim().is_empty()),
            has_image: r["has_image"] == true,
            slack_app: Some(r["slack_app"].clone()).filter(Value::is_object),
        })
    }

    pub(crate) fn launch(&self) -> Launch {
        Launch {
            mode: self.mode.clone(),
            model: self.model.clone(),
            effort: self.effort.clone(),
            instructions: self.instructions.clone(),
            ..Launch::default()
        }
    }

    /// The other agents' model and effort as a bundle carries them: `{agent: {model, effort}}`.
    pub(crate) fn others_json(&self) -> Value {
        defaults_json(&self.others)
    }

    /// Every agent with a model or an effort set, the bot's own included.
    fn all_defaults(&self) -> BTreeMap<&'static str, Defaults> {
        let mut all = self.others.clone();
        let own = Defaults {
            model: self.model.clone(),
            effort: self.effort.clone(),
        };
        all.remove(self.provider.name());
        if !own.is_empty() {
            all.insert(self.provider.name(), own);
        }
        all
    }
}

/// `{agent: {model, effort}}` as stored; unknown agents and empty entries are left out.
fn stored_defaults(value: &Value) -> BTreeMap<&'static str, Defaults> {
    let text = |v: &Value| v.as_str().map(str::to_owned).filter(|s| valid_choice(s));
    value
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(agent, d)| {
            let defaults = Defaults {
                model: text(&d["model"]),
                effort: text(&d["effort"]),
            };
            Some((provider(agent)?.name(), defaults)).filter(|(_, d)| !d.is_empty())
        })
        .collect()
}

fn defaults_json(defaults: &BTreeMap<&'static str, Defaults>) -> Value {
    Value::Object(
        defaults
            .iter()
            .map(|(agent, d)| ((*agent).to_owned(), d.json()))
            .collect(),
    )
}

/// A bot's name is how Slack and the relay address it: `[a-z0-9-]`, up to 32, starting alphanumeric.
pub(crate) fn valid_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    let first = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    name.len() <= 32 && bytes.next().is_some_and(first) && bytes.all(|c| first(c) || c == b'-')
}

/// A hue for a bot that has none: a stable hash of its name, 0–359.
pub(crate) fn name_hue(name: &str) -> i64 {
    // FNV-1a, stable across builds and platforms
    let hash = name.bytes().fold(0x811c_9dc5_u32, |h, b| {
        (h ^ u32::from(b)).wrapping_mul(0x0100_0193)
    });
    i64::from(hash % 360)
}

pub(crate) fn valid_id(id: &str) -> bool {
    uuid::Uuid::parse_str(id).is_ok()
}

/// Existing disk instruction files (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`) in the bot's working folder.
fn instruction_files(root: &Path, id: &str, cwd: Option<&Path>) -> Vec<Value> {
    let dir = match cwd {
        Some(c) => c.to_path_buf(),
        None => workspace(root, id),
    };
    INSTRUCTION_FILES
        .iter()
        .filter_map(|name| {
            let meta = std::fs::metadata(dir.join(name)).ok()?;
            meta.is_file()
                .then(|| json!({"name": name, "bytes": meta.len()}))
        })
        .collect()
}

/// Where the runs of bot `id` work when it has no folder.
pub(crate) fn workspace(root: &Path, id: &str) -> PathBuf {
    root.join("bots").join(id)
}

pub(super) fn new_secret() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

pub(crate) fn list(db: &mut Db) -> Result<Vec<Bot>> {
    let root = db.root_path()?.to_path_buf();
    let rows = db.query(
        &format!("select {COLUMNS} from agent_bots order by name"),
        &[],
    )?;
    Ok(rows
        .iter()
        .filter_map(|r| Bot::from_row(r, &root))
        .collect())
}

pub(crate) fn get(db: &mut Db, id: &str) -> Result<Option<Bot>> {
    if !valid_id(id) {
        return Ok(None);
    }
    let root = db.root_path()?.to_path_buf();
    let rows = db.query(
        &format!("select {COLUMNS} from agent_bots where id = $1::uuid"),
        &[json!(id)],
    )?;
    Ok(rows.first().and_then(|r| Bot::from_row(r, &root)))
}

/// Why a create or update was refused: the user's mistake, or the database's.
#[derive(Debug)]
pub(crate) enum Refused {
    Missing,
    Invalid(String),
    Db(anyhow::Error),
}

impl From<anyhow::Error> for Refused {
    fn from(e: anyhow::Error) -> Self {
        Self::Db(e)
    }
}

/// Create (`id` None) or update a bot from the app's
/// `{name, provider, cwd, mode, model, effort, agentDefaults, slack, sandbox, role, face, hue}`;
/// an update keeps the fields the body leaves out. `model` and `effort` are its agent's;
/// `agentDefaults` is `{agent: {model, effort}}` for any agent, and each agent keeps its own
/// when the bot's agent changes.
/// `root` is Trame's data folder, which a sandboxed bot may not work in.
pub(crate) fn upsert(
    db: &mut Db,
    root: &Path,
    id: Option<&str>,
    body: &Value,
) -> Result<Bot, Refused> {
    let invalid = |m: &str| Refused::Invalid(m.to_owned());
    let current = match id {
        Some(id) => Some(get(db, id)?.ok_or(Refused::Missing)?),
        None => None,
    };
    let field = |k: &str| body.get(k).filter(|v| !v.is_null());
    let name = match field("name") {
        Some(v) => v.as_str().filter(|n| valid_name(n)).ok_or_else(|| {
            invalid("a name is lowercase letters, digits and dashes, up to 32 characters")
        })?,
        None => current
            .as_ref()
            .map(|b| b.name.as_str())
            .ok_or_else(|| invalid("a name is required"))?,
    }
    .to_owned();
    let provider = match field("provider") {
        Some(v) => v
            .as_str()
            .and_then(provider)
            .ok_or_else(|| invalid("unknown provider"))?,
        None => current.as_ref().map_or(Provider::Claude, |b| b.provider),
    };
    // null or "" means its own workspace
    let cwd = match body.get("cwd") {
        None => current.as_ref().and_then(|b| b.cwd.clone()),
        Some(Value::Null) => None,
        Some(Value::String(s)) if s.is_empty() => None,
        Some(v) => Some(PathBuf::from(v.as_str().unwrap_or_default())),
    };
    if cwd
        .as_ref()
        .is_some_and(|c| !c.is_absolute() || !c.is_dir())
    {
        return Err(invalid("the folder must be an existing absolute directory"));
    }
    // `""` or null clears an optional choice
    let choice_in =
        |from: &Value, k: &str, kept: Option<&String>| -> Result<Option<String>, Refused> {
            match from.get(k) {
                None => Ok(kept.cloned()),
                Some(Value::Null) => Ok(None),
                Some(Value::String(s)) if s.is_empty() => Ok(None),
                Some(Value::String(s)) if valid_choice(s) => Ok(Some(s.clone())),
                Some(_) => Err(Refused::Invalid(format!("invalid {k}"))),
            }
        };
    let choice = |k: &str, kept: Option<&String>| choice_in(body, k, kept);
    let mut mode = choice("mode", current.as_ref().and_then(|b| b.mode.as_ref()))?;
    if !provider.modes() {
        mode = None;
    } else if mode.as_deref().is_some_and(|m| !MODES.contains(&m)) {
        return Err(invalid("unknown permission mode"));
    } else if mode.is_none() && current.is_none() {
        mode = Some("auto".into());
    }
    let mut defaults = current.as_ref().map(Bot::all_defaults).unwrap_or_default();
    if let Some(given) = field("agentDefaults") {
        let given = given
            .as_object()
            .ok_or_else(|| invalid("agentDefaults is an object keyed by agent"))?;
        for (agent, entry) in given {
            let agent =
                Provider::parse(agent).ok_or_else(|| invalid("unknown agent in agentDefaults"))?;
            let kept = defaults.entry(agent.name()).or_default();
            kept.model = choice_in(entry, "model", kept.model.as_ref())?;
            kept.effort = choice_in(entry, "effort", kept.effort.as_ref())?;
        }
    }
    // the columns hold the bot's own agent's, whichever agent that now is
    let own = defaults.remove(provider.name()).unwrap_or_default();
    let model = choice("model", own.model.as_ref())?;
    let effort = choice("effort", own.effort.as_ref())?;
    defaults.retain(|_, d| !d.is_empty());
    let slack = field("slack").map_or(current.as_ref().is_some_and(|b| b.slack), |v| v == true);
    let sandbox = match field("sandbox") {
        None => current.as_ref().is_some_and(|b| b.sandbox),
        Some(v) => v
            .as_bool()
            .ok_or_else(|| invalid("sandbox is true or false"))?,
    };
    if sandbox {
        super::sandbox::fits(root, provider, cwd.as_deref()).map_err(invalid)?;
    }
    let role = match body.get("role") {
        None => current.as_ref().and_then(|b| b.role.clone()),
        Some(Value::Null) => None,
        Some(Value::String(s)) if !s.contains(['\n', '\r']) && s.trim().chars().count() <= 120 => {
            Some(s.trim().to_owned()).filter(|s| !s.is_empty())
        }
        Some(_) => return Err(invalid("a role is one line, up to 120 characters")),
    };
    let face = match body.get("face") {
        None => current.as_ref().and_then(|b| b.face.clone()),
        Some(Value::Null) => None,
        Some(Value::String(s)) if FACES.contains(&s.as_str()) => Some(s.clone()),
        Some(_) => return Err(invalid("a face is f, s, c or b followed by 1 to 4")),
    };
    let hue = match body.get("hue") {
        None => current.as_ref().and_then(|b| b.hue),
        Some(Value::Null) => None,
        Some(v) => Some(
            v.as_i64()
                .filter(|h| (0..360).contains(h))
                .ok_or_else(|| invalid("a hue is a whole number from 0 to 359"))?,
        ),
    };
    let project = match body.get("project") {
        None => current.as_ref().and_then(|b| b.project.clone()),
        Some(Value::Null) => None,
        Some(Value::String(s)) if s.is_empty() => None,
        Some(Value::String(s)) if valid_id(s) => {
            let found = db.query(
                "select 1 from pages where id = $1::uuid and kind = 'project' and not deleted",
                &[json!(s)],
            )?;
            if found.is_empty() {
                return Err(invalid("no such project"));
            }
            Some(s.clone())
        }
        Some(_) => return Err(invalid("a project is a project page id")),
    };
    let instructions = match body.get("instructions") {
        None => current.as_ref().and_then(|b| b.instructions.clone()),
        Some(Value::Null) => None,
        Some(Value::String(s)) if s.trim().is_empty() => None,
        Some(Value::String(s)) if s.len() <= MAX_INSTRUCTIONS => Some(s.clone()),
        Some(Value::String(_)) => {
            return Err(invalid("instructions can be at most 32 KiB"));
        }
        Some(_) => return Err(invalid("instructions must be text")),
    };
    let taken = db.query(
        "select 1 from agent_bots where name = $1 and id::text is distinct from $2",
        &[json!(name), json!(current.as_ref().map(|b| &b.id))],
    )?;
    if !taken.is_empty() {
        return Err(Refused::Invalid(format!("a bot is already named {name}")));
    }
    let values = [
        json!(name),
        json!(provider.name()),
        json!(cwd.unwrap_or_default()),
        json!(mode),
        json!(model),
        json!(effort),
        json!(slack),
        json!(role),
        json!(face),
        json!(hue),
        json!(sandbox),
        json!(project),
        json!(instructions),
        json!(defaults_json(&defaults).to_string()),
    ];
    let rows = if let Some(bot) = &current {
        let rows = db.query(
            &format!(
                "update agent_bots set name = $1, provider = $2, cwd = $3, mode = $4, model = $5,
                        effort = $6, slack = $7, role = $8, face = $9, hue = $10::int, sandbox = $11,
                        project_id = $12::uuid, instructions = $13, agent_defaults = $14::jsonb
                  where id = $15::uuid returning {COLUMNS}"
            ),
            &[values.as_slice(), &[json!(bot.id)]].concat(),
        )?;
        if bot.name != name {
            crate::secrets::rename_bot(root, &bot.name, &name)?;
        }
        rows
    } else {
        let count = db.query("select count(*) as n from agent_bots", &[])?;
        if count
            .first()
            .and_then(|r| r["n"].as_i64())
            .unwrap_or_default()
            >= MAX_BOTS
        {
            return Err(invalid("too many bots"));
        }
        let rows = db.query(
            &format!(
                "insert into agent_bots (name, provider, cwd, mode, model, effort, slack, role, face, hue, sandbox,
                                         project_id, instructions, agent_defaults, hook)
                     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::int, $11, $12::uuid, $13, $14::jsonb, '')
                  returning {COLUMNS}"
            ),
            &values,
        )?;
        if let Some(id) = rows.first().and_then(|r| r["id"].as_str())
            && crate::secrets::bot_hook(root, &name, id).is_none()
        {
            crate::secrets::set_bot_hook(root, &name, id, &new_secret())?;
        }
        rows
    };
    rows.first()
        .and_then(|r| Bot::from_row(r, root))
        .ok_or(Refused::Missing)
}

pub(crate) fn remove(db: &mut Db, id: &str) -> Result<bool> {
    if !valid_id(id) {
        return Ok(false);
    }
    let root = db.root_path()?.to_path_buf();
    let rows = db.query(
        "delete from agent_bots where id = $1::uuid returning name",
        &[json!(id)],
    )?;
    if let Some(name) = rows.first().and_then(|r| r["name"].as_str()) {
        crate::secrets::remove_bot(&root, name, id)?;
    }
    Ok(!rows.is_empty())
}

/// A new hook secret; the old one stops working at once.
pub(crate) fn rotate_hook(db: &mut Db, id: &str) -> Result<Option<String>> {
    if !valid_id(id) {
        return Ok(None);
    }
    let root = db.root_path()?.to_path_buf();
    let rows = db.query(
        "update agent_bots set hook = '' where id = $1::uuid returning name",
        &[json!(id)],
    )?;
    let Some(name) = rows.first().and_then(|r| r["name"].as_str()) else {
        return Ok(None);
    };
    let secret = new_secret();
    crate::secrets::set_bot_hook(&root, name, id, &secret)?;
    Ok(Some(secret))
}

pub(crate) fn offered_to_slack(db: &mut Db) -> Result<Vec<Bot>> {
    Ok(list(db)?.into_iter().filter(|b| b.slack).collect())
}

/// What a message asked its run to be, beyond the task.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Asked {
    pub agent: Option<Provider>,
    pub model: Option<String>,
    pub effort: Option<String>,
}

impl Asked {
    /// Take the inside of a `[key=value …]` tag, unless a pair is unknown, invalid or already given.
    fn take(&mut self, tag: &str) -> bool {
        let mut parts = tag.split('=');
        let (Some(mut key), mut asked) = (parts.next(), self.clone()) else {
            return false;
        };
        let mut pairs = 0;
        while let Some(part) = parts.next() {
            // between two `=` stand a value, then the next key
            let (value, next) = if parts.clone().next().is_some() {
                let Some(split) = part.trim().rsplit_once(char::is_whitespace) else {
                    return false;
                };
                split
            } else {
                (part, "")
            };
            if !asked.set(key.trim(), value.trim()) {
                return false;
            }
            (key, pairs) = (next, pairs + 1);
        }
        if pairs > 0 {
            *self = asked;
        }
        pairs > 0
    }

    fn set(&mut self, key: &str, value: &str) -> bool {
        let choice = || Some(value.to_owned()).filter(|v| valid_choice(v));
        match key.to_ascii_lowercase().as_str() {
            "agent" | "provider" if self.agent.is_none() => {
                self.agent = provider(&value.to_ascii_lowercase());
                self.agent.is_some()
            }
            "model" if self.model.is_none() => {
                self.model = choice();
                self.model.is_some()
            }
            "effort" if self.effort.is_none() => {
                self.effort = choice();
                self.effort.is_some()
            }
            _ => false,
        }
    }
}

/// A mention routed to a bot: its name, the task and what it asked for.
pub(crate) type Routed = (String, String, Asked);

/// Whether `task` asks how to use the bot.
pub(crate) fn wants_help(task: &str) -> bool {
    let task = task.trim();
    task == "?" || task.eq_ignore_ascii_case("help")
}

/// The reply to `help`.
pub(crate) fn usage() -> String {
    let agents: Vec<_> = Provider::names().collect();
    format!(
        "Mention me with a task.\n\
         In my thread, a reply without a mention reaches me when it answers me (bots with their own app).\n\
         `[agent=name model=name effort=level]` picks the agent ({}), its model and its effort; \
         any of the three, anywhere in the message.\n\
         `with codex: your task` works too.",
        agents.join(", ")
    )
}

pub(crate) fn provider(name: &str) -> Option<Provider> {
    Provider::parse(name)
}

/// The Slack bot name a mention is for and its task: `name: task` or `name with codex: task` names
/// one, else the only one offered. A prefix that is no offered bot's name stays part of the task.
/// An `[agent=… model=… effort=…]` tag counts wherever it stands.
pub(crate) fn route(offered: &[String], text: &str) -> Result<Routed, String> {
    let (text, mut asked) = tagged(text);
    let (name, agent, task) = addressed(&text);
    if let Some(bot) = name.and_then(|n| offered.iter().find(|b| *b == n)) {
        asked.agent = asked.agent.or(agent);
        return Ok((bot.clone(), task.to_owned(), asked));
    }
    let mut names: Vec<&str> = offered.iter().map(String::as_str).collect();
    names.sort_unstable();
    match offered {
        [] => Err("No bot is offered to Slack.".into()),
        [bot] => Ok((bot.clone(), text.trim().to_owned(), asked)),
        _ => Err(format!(
            "Start with a bot's name, as in `{}: your task`. Bots here: {}.",
            names[0],
            names.join(", ")
        )),
    }
}

/// The task and options of a mention of bot `name`'s own app: tags count anywhere,
/// `with <agent>: task` (or `name with <agent>: task`) picks the agent; a plain `name: task`
/// drops the name.
pub(crate) fn own_task(name: &str, text: &str) -> (String, Asked) {
    let (text, mut asked) = tagged(text);
    if let (Some(n), agent, task) = addressed(&text)
        && n == name
    {
        asked.agent = asked.agent.or(agent);
        return (task.to_owned(), asked);
    }
    if let Some((head, task)) = text.split_once(':')
        && !task.trim().is_empty()
        && let ["with", agent] = head.split_whitespace().collect::<Vec<_>>().as_slice()
        && let Some(agent) = provider(agent)
    {
        asked.agent = asked.agent.or(Some(agent));
        return (task.trim().to_owned(), asked);
    }
    (text.trim().to_owned(), asked)
}

/// `text` without its `[agent=… model=… effort=…]` tags (any of the three, `provider` for `agent`),
/// and what they ask; a tag with anything else in it stays in the text.
pub(crate) fn tagged(text: &str) -> (String, Asked) {
    let mut asked = Asked::default();
    let mut text = text.to_owned();
    let mut from = 0;
    while let Some(open) = text[from..].find('[').map(|at| from + at) {
        match closing(&text[open..]).map(|at| open + at) {
            Some(close) if asked.take(&text[open + 1..close]) => {
                let head = text[..open].trim();
                from = head.len();
                let joined = format!("{head} {}", text[close + 1..].trim());
                joined.trim().clone_into(&mut text);
            }
            _ => from = open + 1,
        }
    }
    (text, asked)
}

/// Where the `]` closing the `[` that starts `text` is; a model may hold its own, as in `opus[1m]`.
fn closing(text: &str) -> Option<usize> {
    let mut depth = 0_usize;
    for (at, c) in text.char_indices() {
        match c {
            '[' => depth += 1,
            ']' if depth == 1 => return Some(at),
            ']' => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    None
}

/// Split `name: task` or `name with <agent>: task` when `name` could be a bot; otherwise the whole
/// text is the task.
pub(super) fn addressed(text: &str) -> (Option<&str>, Option<Provider>, &str) {
    let whole = (None, None, text.trim());
    let Some((head, rest)) = text.split_once(':') else {
        return whole;
    };
    if rest.trim().is_empty() {
        return whole;
    }
    let (name, agent) = match head.split_whitespace().collect::<Vec<_>>().as_slice() {
        [name] => (*name, None),
        [name, "with", agent] => match provider(agent) {
            Some(agent) => (*name, Some(agent)),
            None => return whole,
        },
        _ => return whole,
    };
    if valid_name(name) {
        (Some(name), agent, rest.trim())
    } else {
        whole
    }
}

/// What a start asks of a bot beyond its defaults: another folder, agent, model, effort or mode.
#[derive(Default)]
pub(crate) struct Overrides {
    pub cwd: Option<PathBuf>,
    pub provider: Option<Provider>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub mode: Option<String>,
}

/// Where bot runs work: the chosen folder, the bot's own, else its workspace under `root` (made 0700).
fn folder(bot: &Bot, root: &Path, chosen: Option<PathBuf>) -> Result<PathBuf, &'static str> {
    if let Some(cwd) = chosen.or_else(|| bot.cwd.clone()) {
        return if cwd.is_dir() {
            Ok(cwd)
        } else {
            Err("the bot's folder no longer exists")
        };
    }
    let dir = workspace(root, &bot.id);
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)
        .map_err(|_| "could not create the bot's workspace")?;
    Ok(dir)
}

/// Start a fresh run for `bot` and hand it `text` from `from`; `sender` keys the inbox rate limit.
/// `root` holds the workspaces of bots without a folder.
pub(crate) fn start(
    bot: &Bot,
    root: &Path,
    from: &str,
    text: &str,
    sender: &str,
    overrides: Overrides,
) -> Result<Arc<Run>, String> {
    super::sharing::allow_start(bot)?;
    if text.trim().is_empty() || text.len() > 64 << 10 {
        return Err("text required, up to 64 KiB".into());
    }
    let cwd = folder(bot, root, overrides.cwd)?;
    let provider = overrides.provider.unwrap_or(bot.provider);
    // each agent starts on the model and effort the bot keeps for it; its instructions always follow
    let mut launch = if provider == bot.provider {
        bot.launch()
    } else {
        let defaults = bot.others.get(provider.name()).cloned().unwrap_or_default();
        Launch {
            mode: Some("auto".into()),
            model: defaults.model,
            effort: defaults.effort,
            instructions: bot.instructions.clone(),
            ..Launch::default()
        }
    };
    launch.model = overrides.model.or(launch.model);
    launch.effort = overrides.effort.or(launch.effort);
    if !provider.modes() {
        launch.mode = None;
    } else if overrides.mode.is_some() {
        launch.mode = overrides.mode;
    }
    // a sandboxed bot refuses to start bare: the reason reaches whoever asked
    let sandbox = if bot.sandbox {
        let sandbox = Sandbox {
            root: root.to_path_buf(),
            bot: bot.id.clone(),
        };
        super::sandbox::check(&sandbox, provider, launch.model.as_deref(), &cwd)?;
        Some(sandbox)
    } else {
        None
    };
    // one start at a time, so two cannot take the same room
    let _starting = STARTING.lock().unwrap();
    let full = "this bot already has as many runs as it may";
    if !super::bot_room(&bot.id, MAX_LIVE) {
        return Err(full.into());
    }
    let run = super::launch_run(cwd.clone(), provider, None, launch, Vec::new(), sandbox)
        .map_err(|_| "could not start the agent")?;
    run.set_bot(Some(&bot.id));
    if !super::bot_trim(&bot.id, MAX_LIVE) {
        run.stop();
        return Err(full.into());
    }
    run.deliver(from, text, Some(sender))?;
    super::save();
    let summary: String = text.trim().chars().take(200).collect();
    super::record(
        "insert into agent_bot_runs (run_id, bot_id, source, requester, summary, cwd, provider)
         select $1, id, $3, $4, $5, $6, $7 from agent_bots where id = $2::uuid
         on conflict (run_id) do nothing",
        vec![
            json!(run.id),
            json!(bot.id),
            json!(sender),
            json!(from),
            json!(summary),
            json!(cwd),
            json!(provider.name()),
        ],
    );
    if let Ok(runtime) = tokio::runtime::Handle::try_current() {
        let run = run.clone();
        let unattended = matches!(sender, "hook" | "schedule" | "slack");
        runtime.spawn(async move {
            let outcome = super::runner::first_turn(&run).await;
            if unattended {
                run.set_spare();
            }
            super::record(
                "update agent_bot_runs set ended_at = now(), outcome = $2
                  where run_id = $1 and outcome is null",
                vec![json!(run.id), json!(outcome)],
            );
        });
    }
    Ok(run)
}

/// Something that reached a bot, and what the bot did with it.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Event<'a> {
    /// slack | webhook | hook | schedule | app
    pub source: &'a str,
    /// a webhook's: github | gitlab | generic
    pub provider: Option<&'a str>,
    /// where it came from: a channel, a webhook, a schedule
    pub origin: &'a str,
    pub sender: &'a str,
    pub said: &'a str,
    /// started | ignored | rejected | duplicate | skipped
    pub decision: &'a str,
    /// why it started nothing
    pub reason: Option<&'a str>,
    /// what its run got less of
    pub warning: Option<&'a str>,
    pub run: Option<&'a str>,
}

impl<'a> Event<'a> {
    /// What `start` made of it: its run, or why none started.
    pub(crate) fn outcome(self, started: &'a Result<Arc<Run>, String>) -> Self {
        match started {
            Ok(run) => Self {
                decision: "started",
                run: Some(&run.id),
                ..self
            },
            Err(reason) => Self {
                decision: "skipped",
                reason: Some(reason),
                warning: None,
                ..self
            },
        }
    }
}

/// Keep `event` in bot `id`'s incoming log, which holds its latest 500.
pub(crate) fn log(id: &str, event: Event) {
    let said: String = event.said.trim().chars().take(200).collect();
    super::record(
        "insert into agent_bot_events
            (bot_id, source, origin, sender, said, decision, reason, warning, run_id, provider)
         select id, $2, $3, $4, $5, $6, $7, $8, $9, $10 from agent_bots where id::text = $1",
        vec![
            json!(id),
            json!(event.source),
            json!(event.origin),
            json!(event.sender),
            json!(said),
            json!(event.decision),
            json!(event.reason),
            json!(event.warning),
            json!(event.run),
            json!(event.provider),
        ],
    );
    super::record(
        "delete from agent_bot_events
          where bot_id::text = $1
            and id not in (
              select id from agent_bot_events where bot_id::text = $1
               order by received_at desc, id desc limit 500
            )",
        vec![json!(id)],
    );
}

/// Bot `id`'s latest `limit` incoming events, newest first, each with the run it started.
pub(crate) fn incoming(db: &mut Db, id: &str, limit: i64) -> Result<Vec<Value>> {
    db.query(
        r#"select e.id::text as id, e.source, e.provider, e.origin, e.sender, e.said, e.decision, e.reason,
                  e.warning, e.received_at as "receivedAt", e.run_id as "runId",
                  r.started_at as "startedAt", r.ended_at as "endedAt", r.outcome
             from agent_bot_events e
             left join agent_bot_runs r on r.run_id = e.run_id
            where e.bot_id = $1::uuid
            order by e.received_at desc, e.id desc limit $2::int"#,
        &[json!(id), json!(limit)],
    )
}

/// Bot `id`'s latest `limit` runs, newest first, as the bot page lists them.
pub(crate) fn history(db: &mut Db, id: &str, limit: i64) -> Result<Vec<Value>> {
    db.query(
        r#"select run_id as id, source, summary, requester, started_at as "startedAt",
                  ended_at as "endedAt", outcome, cwd, provider as agent
             from agent_bot_runs where bot_id = $1::uuid
            order by started_at desc, run_id desc limit $2::int"#,
        &[json!(id), json!(limit)],
    )
}

/// When each bot's latest run started, by bot id; bots that never ran are absent.
pub(crate) fn last_runs(db: &mut Db) -> Result<HashMap<String, Value>> {
    let rows = db.query(
        "select bot_id::text as bot, max(started_at) as last from agent_bot_runs group by bot_id",
        &[],
    )?;
    Ok(rows
        .into_iter()
        .filter_map(|r| Some((r["bot"].as_str()?.to_owned(), r["last"].clone())))
        .collect())
}

/// Per bot (every bot, or only `bot`): run counts over the last `days` local dates, each day
/// zero-filled, oldest first. Dates follow the database's time zone.
pub(crate) fn stats(db: &mut Db, bot: Option<&str>, days: i64) -> Result<Vec<Value>> {
    let params = [json!(days), json!(bot)];
    let totals = db.query(
        "select b.id::text as bot, count(r.run_id) as runs,
                  count(r.run_id) filter (where r.outcome = 'success') as success,
                  count(r.run_id) filter (where r.outcome = 'error') as error,
                  count(r.run_id) filter (where r.outcome = 'interrupted') as interrupted,
                  count(r.run_id) filter (where r.source = 'slack') as slack,
                  count(r.run_id) filter (where r.source = 'hook') as hook,
                  count(r.run_id) filter (where r.source = 'app') as app,
                  count(r.run_id) filter (where r.source = 'relay') as relay,
                  count(r.run_id) filter (where r.source = 'schedule') as schedule,
                  round(percentile_cont(0.5) within group
                        (order by extract(epoch from r.ended_at - r.started_at)::float8)
                        filter (where r.ended_at is not null))::bigint as median,
                  (select max(l.started_at) from agent_bot_runs l where l.bot_id = b.id) as last
             from agent_bots b
             left join agent_bot_runs r
               on r.bot_id = b.id and r.started_at >= (current_date - ($1::int - 1))::timestamptz
            where $2::uuid is null or b.id = $2::uuid
            group by b.id order by b.name",
        &params,
    )?;
    let daily = db.query(
        "select b.id::text as bot, d::date::text as day, count(r.run_id) as runs,
                count(r.run_id) filter (where r.outcome = 'error') as failed
           from agent_bots b
          cross join generate_series(current_date - ($1::int - 1), current_date, interval '1 day') d
           left join agent_bot_runs r on r.bot_id = b.id and r.started_at::date = d::date
          where $2::uuid is null or b.id = $2::uuid
          group by b.id, d order by d",
        &params,
    )?;
    Ok(totals
        .iter()
        .map(|t| {
            let n = |k: &str| t[k].as_i64().unwrap_or_default();
            let days: Vec<Value> = daily
                .iter()
                .filter(|d| d["bot"] == t["bot"])
                .map(|d| json!({"day":d["day"],"runs":d["runs"],"failed":d["failed"]}))
                .collect();
            json!({
                "bot":t["bot"],"runs":n("runs"),"success":n("success"),"error":n("error"),
                "interrupted":n("interrupted"),"medianSeconds":t["median"],"daily":days,
                "sources":{"slack":n("slack"),"hook":n("hook"),"app":n("app"),"relay":n("relay"),"schedule":n("schedule")},
                "lastStartedAt":t["last"],
            })
        })
        .collect())
}

/// The image type `bytes` hold, when it is one a prompt may carry; an avatar takes all but GIF.
pub(crate) fn image_type(bytes: &[u8]) -> Option<&'static str> {
    match bytes {
        [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, ..] => Some("image/png"),
        [0xff, 0xd8, 0xff, ..] => Some("image/jpeg"),
        [
            b'R',
            b'I',
            b'F',
            b'F',
            _,
            _,
            _,
            _,
            b'W',
            b'E',
            b'B',
            b'P',
            ..,
        ] => Some("image/webp"),
        [b'G', b'I', b'F', b'8', b'7' | b'9', b'a', ..] => Some("image/gif"),
        _ => None,
    }
}

/// Store bot `id`'s avatar; false when there is no such bot.
pub(crate) fn set_image(db: &mut Db, id: &str, kind: &str, bytes: &[u8]) -> Result<bool> {
    if !valid_id(id) {
        return Ok(false);
    }
    let rows = db.query(
        "insert into agent_bot_images (bot_id, content_type, bytes)
         select id, $2, decode($3, 'base64') from agent_bots where id = $1::uuid
         on conflict (bot_id) do update set content_type = excluded.content_type, bytes = excluded.bytes
         returning bot_id",
        &[json!(id), json!(kind), json!(STANDARD.encode(bytes))],
    )?;
    Ok(!rows.is_empty())
}

/// Bot `id`'s avatar and its content type.
pub(crate) fn image(db: &mut Db, id: &str) -> Result<Option<(String, Vec<u8>)>> {
    if !valid_id(id) {
        return Ok(None);
    }
    let rows = db.query(
        "select content_type, translate(encode(bytes, 'base64'), E'\n', '') as data
           from agent_bot_images where bot_id = $1::uuid",
        &[json!(id)],
    )?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let kind = row["content_type"].as_str().unwrap_or_default().to_owned();
    Ok(Some((
        kind,
        STANDARD.decode(row["data"].as_str().unwrap_or_default())?,
    )))
}

/// Remove bot `id`'s avatar; false when there is no such bot.
pub(crate) fn remove_image(db: &mut Db, id: &str) -> Result<bool> {
    if get(db, id)?.is_none() {
        return Ok(false);
    }
    db.query(
        "delete from agent_bot_images where bot_id = $1::uuid",
        &[json!(id)],
    )?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_task_names_its_bot_before_a_colon_or_not_at_all() {
        let codex = Some(Provider::Codex);
        let agy = Provider::parse("agy");
        let vibe = Provider::parse("vibe");
        for (text, want) in [
            ("trame: fix the test", (Some("trame"), None, "fix the test")),
            ("  web-2 :  deploy ", (Some("web-2"), None, "deploy")),
            ("fix this: it breaks", (None, None, "fix this: it breaks")),
            ("Trame: up", (None, None, "Trame: up")),
            ("trame:", (None, None, "trame:")),
            ("summarize the README", (None, None, "summarize the README")),
            ("trame with codex: fix", (Some("trame"), codex, "fix")),
            (
                " web  with  claude : go",
                (Some("web"), Some(Provider::Claude), "go"),
            ),
            ("trame with agy: fix", (Some("trame"), agy, "fix")),
            ("trame with vibe: fix", (Some("trame"), vibe, "fix")),
            (
                "trame with pi: fix",
                (Some("trame"), Some(Provider::Pi), "fix"),
            ),
            ("trame with gpt: fix", (None, None, "trame with gpt: fix")),
            (
                "trame using codex: fix",
                (None, None, "trame using codex: fix"),
            ),
            ("trame with codex:", (None, None, "trame with codex:")),
        ] {
            assert_eq!(addressed(text), want, "{text}");
        }
    }

    #[test]
    fn a_mention_reaches_the_named_bot_or_the_only_one() {
        let one = ["trame".to_owned()];
        let two = ["trame".to_owned(), "web".to_owned()];
        let routed = |offered: &[String], text| {
            route(offered, text).map(|(bot, task, asked)| (bot, task, asked.agent))
        };
        assert_eq!(
            routed(&two, "web: deploy"),
            Ok(("web".into(), "deploy".into(), None))
        );
        assert_eq!(
            routed(&two, "web with codex: deploy"),
            Ok(("web".into(), "deploy".into(), Some(Provider::Codex)))
        );
        assert_eq!(
            routed(&one, "note: keep this"),
            Ok(("trame".into(), "note: keep this".into(), None))
        );
        assert_eq!(
            routed(&two, "[agent=codex] web: deploy"),
            Ok(("web".into(), "deploy".into(), Some(Provider::Codex)))
        );
        assert_eq!(
            routed(&one, "deploy [agent=codex]"),
            Ok(("trame".into(), "deploy".into(), Some(Provider::Codex)))
        );
        assert!(
            routed(&two, "note: keep this")
                .unwrap_err()
                .contains("trame, web")
        );
        assert!(routed(&[], "hi").is_err());
    }

    #[test]
    fn a_bots_own_app_takes_the_whole_text_but_the_agent_it_names() {
        let codex = Some(Provider::Codex);
        let vibe = Provider::parse("vibe");
        assert!(vibe.is_some());
        for (text, want) in [
            ("fix the test", ("fix the test", None)),
            ("with codex: fix", ("fix", codex)),
            ("ada with codex: fix", ("fix", codex)),
            ("ada: fix", ("fix", None)),
            ("note: keep this", ("note: keep this", None)),
            ("with gpt: fix", ("with gpt: fix", None)),
            ("[agent=vibe] fix", ("fix", vibe)),
            (
                "fix [1] the test [ Provider = Vibe ]",
                ("fix [1] the test", vibe),
            ),
            (
                "look [agent=pi] at this",
                ("look at this", Some(Provider::Pi)),
            ),
            ("ada: [agent=codex] fix", ("fix", codex)),
            // the tag wins over the prefix
            ("with codex: [agent=vibe] fix", ("fix", vibe)),
            ("[agent=gpt] fix", ("[agent=gpt] fix", None)),
            ("[mode=vibe] fix [agent", ("[mode=vibe] fix [agent", None)),
        ] {
            let (task, asked) = own_task("ada", text);
            assert_eq!((task.as_str(), asked.agent), want, "{text}");
        }
        for (text, task, agent, model, effort) in [
            (
                "[agent=codex model=gpt-6.2 effort=high] fix",
                "fix",
                codex,
                Some("gpt-6.2"),
                Some("high"),
            ),
            (
                "fix [Model = opus[1m]  EFFORT=low]",
                "fix",
                None,
                Some("opus[1m]"),
                Some("low"),
            ),
            (
                "[agent=codex mode=plan] [model=a=b] [effort=low high] fix",
                "[agent=codex mode=plan] [model=a=b] [effort=low high] fix",
                None,
                None,
                None,
            ),
            ("[model=gpt-6.2] fix", "fix", None, Some("gpt-6.2"), None),
            ("fix [ Effort = high ]", "fix", None, None, Some("high")),
            (
                "[effort=xhigh] fix [agent=codex] it [model=zai/glm-5.3]",
                "fix it",
                codex,
                Some("zai/glm-5.3"),
                Some("xhigh"),
            ),
            (
                "ada with codex: [model=opus[1m]] fix",
                "fix",
                codex,
                Some("opus[1m]"),
                None,
            ),
            (
                "[model=a] [model=b] fix",
                "[model=b] fix",
                None,
                Some("a"),
                None,
            ),
            (
                "[model=no spaces] [effort=] fix",
                "[model=no spaces] [effort=] fix",
                None,
                None,
                None,
            ),
        ] {
            let want = Asked {
                agent,
                model: model.map(str::to_owned),
                effort: effort.map(str::to_owned),
            };
            assert_eq!(own_task("ada", text), (task.to_owned(), want), "{text}");
        }
    }

    #[test]
    fn a_bots_default_hue_is_a_stable_hash_of_its_name() {
        assert_eq!(name_hue("trame"), name_hue("trame"));
        assert_eq!((name_hue(""), name_hue("a")), (61, 340));
        assert!(
            ["ci", "web-2", "trame"]
                .iter()
                .all(|n| (0..360).contains(&name_hue(n)))
        );
    }

    #[test]
    fn names_are_slugs() {
        for (name, ok) in [
            ("trame", true),
            ("a-1", true),
            ("-a", false),
            ("A", false),
            ("", false),
            (&"a".repeat(33), false),
        ] {
            assert_eq!(valid_name(name), ok, "{name}");
        }
    }
}
