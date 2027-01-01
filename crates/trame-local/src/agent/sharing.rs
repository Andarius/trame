//! A local bot only enters the shared scheduler after an explicit, durable switch.
mod store;
mod sync;

use super::{bots, schedule, with_db};
use crate::{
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

    pub enabled: bool,
    pub online: bool,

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
    if state(&bot.id).is_some() {
        return Err("Shared execution is paused".into());
    }
    Ok(())
}

fn status() -> Value {
    let r = STATUS.read().unwrap();
    let mut bots = json!({});
    for s in r.bots.values() {
        bots[&s.id] = json!({"device":s.device,"source":s.device==s.source,"enabled":s.enabled,"online":s.online,
            "revision":s.revision,"devices":s.devices.as_array().cloned().unwrap_or_default(),
            "schedules":s.definition["schedules"],"listener":s.definition["listener"],
            "requiredTools":s.definition["tools"],"conflict":s.conflict,"differences":s.differences,"problem":s.issue.as_ref().or(s.unready.as_ref())});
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
    }
}

pub(super) async fn change(native: &Native, id: &str, body: Value) -> Response {
    let _guard = UPDATE.lock().await;
    let Ok(canonical) = uuid::Uuid::parse_str(id) else {
        return json_response(404, json!({"error":"no such bot"}));
    };
    let change = sync::change(native, &canonical.to_string(), body).await;

    match change {
        Ok(()) => json_response(200, json!({"ok":true})),
        Err(error) => json_response(409, json!({"error":error.to_string()})),
    }
}
