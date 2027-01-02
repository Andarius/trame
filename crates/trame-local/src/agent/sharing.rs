//! A local bot only enters the shared scheduler after an explicit, durable switch.
mod dispatch;
mod store;
mod sync;

use super::{bots, sandbox, schedule, tools, with_db};
use crate::{
    db::Db,
    routes::{Native, json_response},
    settings,
};
use anyhow::{Context, Result, ensure};
use axum::response::Response;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    sync::{LazyLock, RwLock},
    time::Duration,
};

#[derive(Default, Clone)]
pub(super) struct State {
    pub id: String,
    pub device: String,
    pub revision: i64,
    now: i64,
    pub enabled: bool,
    pub online: bool,
    slack_ready: bool,
    pub definition: Value,
    pub binding: String,
    source: String,
    routing: Value,
    devices: Value,
    pub(super) conflict: bool,
    differences: Vec<Value>,
    pub(super) issue: Option<String>,
    unready: Option<String>,
}

impl State {
    /// Canceled here while the hub's confirmation is still missing.
    fn stopping(&self) -> bool {
        self.routing["stopping"] == true
    }
}

#[derive(Default)]
struct Registry {
    available: bool,
    device: String,
    error: Option<String>,
    bots: BTreeMap<String, State>,
}
static STATUS: LazyLock<RwLock<Registry>> = LazyLock::new(RwLock::default);
static UPDATE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub(super) fn state(id: &str) -> Option<State> {
    let canonical = uuid::Uuid::parse_str(id).ok()?.to_string();
    STATUS.read().unwrap().bots.get(&canonical).cloned()
}

/// Make `id` a shared bot whose hub is out of reach, or a local one again.
#[cfg(test)]
pub(super) fn lose_hub(id: &str, lost: bool) {
    STATUS.write().unwrap().bots.remove(id);
    if lost {
        publish(State {
            id: id.to_owned(),
            ..State::default()
        });
    }
}

fn publish(s: State) {
    STATUS.write().unwrap().bots.insert(s.id.clone(), s);
}

pub(crate) async fn init(native: &Native) -> Result<()> {
    let saved = with_db(native, store::all).await?;
    let mut r = Registry {
        device: native.origin.clone(),
        ..Registry::default()
    };
    for s in saved {
        r.bots.insert(s.id.clone(), s);
    }
    *STATUS.write().unwrap() = r;
    Ok(())
}

pub(super) fn allow_start(bot: &bots::Bot) -> Result<(), String> {
    let Some(s) = state(&bot.id) else {
        return Ok(());
    };
    if !s.enabled {
        return Err("this bot is disabled on this machine".into());
    }
    if s.conflict || s.issue.is_some() || !s.online || s.revision == 0 {
        return Err("shared bot is waiting for the hub or a conflict resolution".into());
    }
    if let Some(reason) = s.unready {
        return Err(reason);
    }
    if s.definition["provider"] != bot.provider.name()
        || s.definition["sandbox"] != bot.sandbox
        || s.definition["mode"] != json!(bot.mode)
        || s.definition["instructions"] != json!(bot.instructions)
    {
        return Err("this bot has changes waiting to sync".into());
    }
    Ok(())
}

fn readiness(db: &mut Db, s: &State) -> Result<Option<String>> {
    if !s.enabled {
        return Ok(Some("Disabled on this machine".into()));
    }
    if !s.online || s.conflict || s.issue.is_some() || s.revision == 0 {
        return Ok(Some("Waiting for sync".into()));
    }
    let b = bots::get(db, &s.id)?.context("missing bot")?;
    if b.cwd.as_ref().is_some_and(|p| !p.is_dir()) {
        return Ok(Some("Working folder unavailable".into()));
    }
    if let Some(reason) = tools::problem(db, &s.id, &s.definition["tools"])? {
        return Ok(Some(reason));
    }
    if b.sandbox {
        if sandbox::fits(db.root_path()?, b.provider, b.cwd.as_deref()).is_err()
            || sandbox::ready(b.provider, &s.id, b.model.as_deref()).is_err()
        {
            return Ok(Some("Check sandbox, agent installation and login".into()));
        }
    } else if sandbox::which(&b.provider.bin()).is_none() {
        return Ok(Some("Agent is not installed".into()));
    }
    if !super::bot_room(&b.id, bots::MAX_LIVE) {
        return Ok(Some("At the run limit".into()));
    }
    Ok(None)
}

pub(crate) fn heartbeat(binding: &str) -> Vec<Value> {
    STATUS.read().unwrap().bots.values().filter(|s|s.binding==binding).map(|s|json!({
        "id":s.id,"revision":s.revision,"enabled":s.enabled,"ready":s.online&&s.enabled&&!s.conflict&&s.issue.is_none()&&s.unready.is_none(),
        "reason":s.unready,"slackReady":s.online&&!s.conflict&&s.issue.is_none()&&s.slack_ready
    })).collect()
}

fn status() -> Value {
    let r = STATUS.read().unwrap();
    let mut bots = json!({});
    for s in r.bots.values() {
        bots[&s.id] = json!({"device":s.device,"source":s.device==s.source,"enabled":s.enabled,"online":s.online,
            "revision":s.revision,"devices":s.devices.as_array().cloned().unwrap_or_default(),
            "schedules":s.definition["schedules"],"listener":s.definition["listener"],
            "requiredTools":s.definition["tools"],"conflict":s.conflict,"differences":s.differences,"stopping":s.stopping(),"problem":s.issue.as_ref().or(s.unready.as_ref())});
    }
    json!({"available":r.available,"device":r.device,"bots":bots,"error":r.error})
}

pub(super) fn read() -> Response {
    json_response(200, status())
}

pub(crate) fn binding(url: &str, token: &str) -> String {
    crate::token::hash(&format!("{url}\n{token}"))
}

fn current(native: &Native) -> Option<String> {
    if native.sync.offline {
        return None;
    }
    let (url, token) = settings::hub_api(&native.settings)?;
    Some(binding(&url, &token))
}

async fn request(native: &Native, bound: &str, body: &Value) -> Result<(u16, Value)> {
    ensure!(!native.sync.offline, "offline instance");
    let (url, token) = settings::hub_api(&native.settings).context("no sync hub configured")?;
    ensure!(
        binding(&url, &token) == bound,
        "connection to original hub required"
    );
    let client = native.sync.client()?;
    native
        .sync
        .post_bound(&client, &url, &token, "/api/bot-sync", body)
        .await
}

pub(super) async fn post(native: &Native, body: Value) -> Result<Value> {
    let s = state(body["id"].as_str().context("missing bot")?).context("not shared")?;
    let (status, result) = request(native, &s.binding, &body).await?;
    ensure!(
        status == 200,
        "{}",
        result["error"]
            .as_str()
            .unwrap_or("hub refused the request")
    );
    Ok(result)
}

pub(crate) async fn worker(native: Native) {
    let mut timer = tokio::time::interval(Duration::from_secs(5));
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        timer.tick().await;
        {
            let _guard = UPDATE.lock().await;
            if sync::refresh(&native, None).await.is_err() {
                let mut r = STATUS.write().unwrap();
                r.available = false;
                for s in r.bots.values_mut() {
                    s.online = false;
                    s.issue = Some("Reconnect to the original hub".into());
                }
            }
        }
        let states = STATUS
            .read()
            .unwrap()
            .bots
            .values()
            .cloned()
            .collect::<Vec<_>>();
        if states.is_empty() {
            continue;
        }
        super::slack::own::reconcile().await;
        let mut jobs = tokio::task::JoinSet::new();
        for s in states {
            if s.online {
                let app = native.clone();
                jobs.spawn(async move {
                    let _ = tokio::join!(
                        dispatch::run(&app, &s),
                        super::shared_slack::prepare(&app, &s.id),
                        super::shared_history::sync(&app, &s.id)
                    );
                });
            }
        }
        jobs.join_all().await;
        super::slack::own::reconcile().await;
    }
}

pub(super) async fn change(native: &Native, id: &str, body: Value) -> Response {
    let _guard = UPDATE.lock().await;
    let Ok(canonical) = uuid::Uuid::parse_str(id) else {
        return json_response(404, json!({"error":"no such bot"}));
    };
    let change = sync::change(native, &canonical.to_string(), body).await;
    super::slack::own::reconcile().await;
    match change {
        Ok(()) => json_response(200, json!({"ok":true})),
        Err(error) => json_response(409, json!({"error":error.to_string()})),
    }
}
