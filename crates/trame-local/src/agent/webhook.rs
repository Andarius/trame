//! Native GitHub, GitLab, and generic webhook receiver (local, hub-relayed or over a funnel).

use std::{
    collections::{HashMap, VecDeque},
    sync::{LazyLock, Mutex},
    time::Duration,
};

use anyhow::{Result, anyhow};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::Notify;

use super::bots::{self, Overrides, Refused};
use crate::{db::Db, routes::Native, settings};

const MAX_WEBHOOKS: i64 = 16;
const MAX_DEDUP: usize = 256;
const MAX_DELIVERY_LOG: i64 = 30;
const COLUMNS: &str = "id::text as id, bot_id::text as bot_id, name, provider, events, \
    author_filter, branch_filter, failing_only, prompt_prefix, enabled, \
    hub_relay_id, hub_url, funnel_token, last_event_at, last_status, last_error";

#[derive(Default)]
struct RelayStatus {
    fetch_at: Option<String>,
    fetch_count: usize,
    error: Option<String>,
}

static SEEN: LazyLock<Mutex<VecDeque<String>>> = LazyLock::new(Mutex::default);
/// One fetch at a time: a second would see the first's deliveries as duplicates and drop them.
static FETCHING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static NUDGE: LazyLock<Notify> = LazyLock::new(Notify::new);
static RELAY_STATUS: LazyLock<Mutex<RelayStatus>> = LazyLock::new(Mutex::default);

/// Wake the hub webhook relay poller (called on WS reconnect or `webhook.pending` nudge).
pub(crate) fn nudge() {
    NUDGE.notify_one();
}

/// Latest hub relay fetch state for UI visibility.
pub(crate) fn relay_status(native: &Native) -> Value {
    let configured = settings::hub_api(&native.settings).is_some();
    let s = RELAY_STATUS.lock().unwrap();
    json!({
        "configured": configured,
        "lastFetchAt": s.fetch_at,
        "lastFetchCount": s.fetch_count,
        "lastError": s.error,
    })
}

/// Recent incoming deliveries for `webhook_id`, newest first (capped at `limit`).
pub(crate) fn deliveries(
    db: &mut Db,
    bot_id: &str,
    webhook_id: &str,
    limit: i64,
) -> Result<Option<Vec<Value>>> {
    if get(db, bot_id, webhook_id)?.is_none() {
        return Ok(None);
    }
    let rows = db.query(
        r#"select id::text as id, via, event, delivery_id as "deliveryId",
                  status, reason, run_id as "runId", received_at as "receivedAt"
             from agent_bot_webhook_deliveries
            where webhook_id = $1::uuid
            order by received_at desc, id desc
            limit $2::int"#,
        &[json!(webhook_id), json!(limit)],
    )?;
    Ok(Some(rows))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Webhook {
    pub id: String,
    pub bot_id: String,
    pub name: String,
    pub provider: String,
    pub events: Vec<String>,
    pub author_filter: String,
    pub branch_filter: String,
    pub failing_only: bool,
    pub prompt_prefix: String,
    pub enabled: bool,
    pub hub_relay_id: Option<String>,
    pub hub_url: Option<String>,
    pub funnel_token: Option<String>,
    pub last_event_at: Option<String>,
    pub last_status: Option<String>,
    pub last_error: Option<String>,
}

impl Webhook {
    fn from_row(r: &Value) -> Option<Self> {
        let text = |k: &str| r[k].as_str().map(str::to_owned);
        let events = r["events"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        Some(Self {
            id: text("id")?,
            bot_id: text("bot_id")?,
            name: text("name")?,
            provider: text("provider")?,
            events,
            author_filter: text("author_filter").unwrap_or_default(),
            branch_filter: text("branch_filter").unwrap_or_default(),
            failing_only: r["failing_only"] == true,
            prompt_prefix: text("prompt_prefix").unwrap_or_default(),
            enabled: r["enabled"] == true,
            hub_relay_id: text("hub_relay_id").filter(|s| !s.is_empty()),
            hub_url: text("hub_url").filter(|s| !s.is_empty()),
            funnel_token: text("funnel_token"),
            last_event_at: text("last_event_at"),
            last_status: text("last_status"),
            last_error: text("last_error"),
        })
    }

    pub(crate) fn summary(&self, port: u16) -> Value {
        let local_url = format!(
            "http://127.0.0.1:{port}/api/agent/bots/{}/webhooks/{}/receive",
            self.bot_id, self.id
        );
        json!({
            "id": self.id,
            "botId": self.bot_id,
            "name": self.name,
            "provider": self.provider,
            "events": self.events,
            "authorFilter": self.author_filter,
            "branchFilter": self.branch_filter,
            "failingOnly": self.failing_only,
            "promptPrefix": self.prompt_prefix,
            "enabled": self.enabled,
            "localUrl": local_url,
            "hubRelayId": self.hub_relay_id,
            "hubUrl": self.hub_url,
            "funnel": self.funnel_token.as_deref().map(super::funnel::summary),
            "lastEventAt": self.last_event_at,
            "lastStatus": self.last_status,
            "lastError": self.last_error,
        })
    }
}

fn valid_provider(p: &str) -> bool {
    matches!(p, "github" | "gitlab" | "generic")
}

fn new_secret() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

pub(crate) fn list(db: &mut Db, bot_id: &str) -> Result<Vec<Webhook>> {
    if !bots::valid_id(bot_id) {
        return Ok(Vec::new());
    }
    let rows = db.query(
        &format!("select {COLUMNS} from agent_bot_webhooks where bot_id = $1::uuid order by name"),
        &[json!(bot_id)],
    )?;
    Ok(rows.iter().filter_map(Webhook::from_row).collect())
}

pub(crate) fn get(db: &mut Db, bot_id: &str, id: &str) -> Result<Option<Webhook>> {
    if !bots::valid_id(bot_id) || !bots::valid_id(id) {
        return Ok(None);
    }
    let rows = db.query(
        &format!(
            "select {COLUMNS} from agent_bot_webhooks where bot_id = $1::uuid and id = $2::uuid"
        ),
        &[json!(bot_id), json!(id)],
    )?;
    Ok(rows.first().and_then(Webhook::from_row))
}

pub(crate) fn get_by_id(db: &mut Db, id: &str) -> Result<Option<Webhook>> {
    if !bots::valid_id(id) {
        return Ok(None);
    }
    let rows = db.query(
        &format!("select {COLUMNS} from agent_bot_webhooks where id = $1::uuid"),
        &[json!(id)],
    )?;
    Ok(rows.first().and_then(Webhook::from_row))
}

pub(crate) fn upsert(
    db: &mut Db,
    root: &std::path::Path,
    bot_id: &str,
    id: Option<&str>,
    body: &Value,
) -> Result<Webhook, Refused> {
    let invalid = |m: &str| Refused::Invalid(m.to_owned());
    let bot = bots::get(db, bot_id)?.ok_or(Refused::Missing)?;
    let current = match id {
        Some(id) => Some(get(db, bot_id, id)?.ok_or(Refused::Missing)?),
        None => None,
    };
    let field = |k: &str| body.get(k).filter(|v| !v.is_null());
    let name = match field("name") {
        Some(v) => v
            .as_str()
            .map(str::trim)
            .filter(|n| super::schedule::valid_name(n))
            .ok_or_else(|| invalid("webhook name must be lowercase letters, digits and dashes"))?
            .to_owned(),
        None => current
            .as_ref()
            .map(|w| w.name.clone())
            .ok_or_else(|| invalid("webhook name is required"))?,
    };
    let provider = match field("provider") {
        Some(v) => v
            .as_str()
            .map(str::trim)
            .filter(|p| valid_provider(p))
            .ok_or_else(|| invalid("provider must be github, gitlab, or generic"))?
            .to_owned(),
        None => current
            .as_ref()
            .map_or_else(|| "github".to_owned(), |w| w.provider.clone()),
    };
    let events: Vec<String> = match body.get("events") {
        None => current
            .as_ref()
            .map(|w| w.events.clone())
            .unwrap_or_default(),
        Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
                    return Err(invalid("events must be non-empty strings"));
                };
                out.push(s.to_owned());
            }
            out
        }
        Some(_) => return Err(invalid("events must be an array of strings")),
    };
    let text_field = |k: &str, max: usize, prev: &str| -> Result<String, Refused> {
        match body.get(k) {
            None => Ok(prev.to_owned()),
            Some(Value::Null) => Ok(String::new()),
            Some(Value::String(s)) if s.len() <= max => Ok(s.trim().to_owned()),
            Some(_) => Err(invalid(&format!("{k} is invalid or too long"))),
        }
    };
    let author_filter = text_field(
        "authorFilter",
        256,
        current.as_ref().map_or("", |w| &w.author_filter),
    )?;
    let branch_filter = text_field(
        "branchFilter",
        256,
        current.as_ref().map_or("", |w| &w.branch_filter),
    )?;
    let prompt_prefix = text_field(
        "promptPrefix",
        4096,
        current.as_ref().map_or("", |w| &w.prompt_prefix),
    )?;
    let failing_only = match field("failingOnly") {
        Some(v) => v
            .as_bool()
            .ok_or_else(|| invalid("failingOnly must be boolean"))?,
        None => current.as_ref().is_some_and(|w| w.failing_only),
    };
    let enabled = match field("enabled") {
        Some(v) => v
            .as_bool()
            .ok_or_else(|| invalid("enabled must be boolean"))?,
        None => current.as_ref().is_none_or(|w| w.enabled),
    };
    let taken = db.query(
        "select 1 from agent_bot_webhooks where bot_id = $1::uuid and name = $2 and id::text is distinct from $3",
        &[json!(bot_id), json!(name), json!(current.as_ref().map(|w| &w.id))],
    )?;
    if !taken.is_empty() {
        return Err(Refused::Invalid(format!(
            "a webhook is already named {name}"
        )));
    }
    let events_json = json!(events).to_string();
    let rows = if let Some(wh) = &current {
        let rows = db.query(
            &format!(
                "update agent_bot_webhooks
                    set name = $1, provider = $2, events = $3::jsonb, author_filter = $4,
                        branch_filter = $5, failing_only = $6, prompt_prefix = $7, enabled = $8
                  where id = $9::uuid and bot_id = $10::uuid returning {COLUMNS}"
            ),
            &[
                json!(name),
                json!(provider),
                json!(events_json),
                json!(author_filter),
                json!(branch_filter),
                json!(failing_only),
                json!(prompt_prefix),
                json!(enabled),
                json!(wh.id),
                json!(bot_id),
            ],
        )?;
        if wh.name != name {
            crate::secrets::rename_bot_webhook_secret(root, &bot.name, &wh.name, &name)?;
        }
        rows
    } else {
        let count = db.query(
            "select count(*) as n from agent_bot_webhooks where bot_id = $1::uuid",
            &[json!(bot_id)],
        )?;
        if count
            .first()
            .and_then(|r| r["n"].as_i64())
            .unwrap_or_default()
            >= MAX_WEBHOOKS
        {
            return Err(invalid("too many webhooks on this bot"));
        }
        let rows = db.query(
            &format!(
                "insert into agent_bot_webhooks
                    (bot_id, name, provider, events, author_filter, branch_filter,
                     failing_only, prompt_prefix, enabled)
                 values ($1::uuid, $2, $3, $4::jsonb, $5, $6, $7, $8, $9) returning {COLUMNS}"
            ),
            &[
                json!(bot_id),
                json!(name),
                json!(provider),
                json!(events_json),
                json!(author_filter),
                json!(branch_filter),
                json!(failing_only),
                json!(prompt_prefix),
                json!(enabled),
            ],
        )?;
        if crate::secrets::bot_webhook_secret(root, &bot.name, &name).is_none() {
            crate::secrets::set_bot_webhook_secret(root, &bot.name, &name, &new_secret())?;
        }
        rows
    };
    rows.first()
        .and_then(Webhook::from_row)
        .ok_or(Refused::Missing)
}

pub(crate) fn remove(
    db: &mut Db,
    root: &std::path::Path,
    bot_id: &str,
    id: &str,
) -> Result<Option<Webhook>> {
    let Some(bot) = bots::get(db, bot_id)? else {
        return Ok(None);
    };
    let Some(wh) = get(db, bot_id, id)? else {
        return Ok(None);
    };
    db.query(
        "delete from agent_bot_webhooks where bot_id = $1::uuid and id = $2::uuid",
        &[json!(bot_id), json!(id)],
    )?;
    let _ = crate::secrets::remove_bot_webhook_secret(root, &bot.name, &wh.name);
    Ok(Some(wh))
}

pub(crate) fn secret(
    db: &mut Db,
    root: &std::path::Path,
    bot_id: &str,
    id: &str,
    rotate: bool,
) -> Result<Option<String>> {
    let Some(bot) = bots::get(db, bot_id)? else {
        return Ok(None);
    };
    let Some(wh) = get(db, bot_id, id)? else {
        return Ok(None);
    };
    if !rotate && let Some(existing) = crate::secrets::bot_webhook_secret(root, &bot.name, &wh.name)
    {
        return Ok(Some(existing));
    }
    let next = new_secret();
    crate::secrets::set_bot_webhook_secret(root, &bot.name, &wh.name, &next)?;
    Ok(Some(next))
}

pub(crate) fn set_hub_relay(
    db: &mut Db,
    bot_id: &str,
    id: &str,
    relay_id: Option<&str>,
    hub_url: Option<&str>,
) -> Result<Option<Webhook>> {
    let rows = db.query(
        &format!(
            "update agent_bot_webhooks set hub_relay_id = $1, hub_url = $2
              where bot_id = $3::uuid and id = $4::uuid returning {COLUMNS}"
        ),
        &[json!(relay_id), json!(hub_url), json!(bot_id), json!(id)],
    )?;
    Ok(rows.first().and_then(Webhook::from_row))
}

/// Give webhook `id` its path on the funnel, or take it away; an open one keeps its URL.
pub(crate) fn set_funnel(db: &mut Db, bot_id: &str, id: &str, on: bool) -> Result<Option<Webhook>> {
    if get(db, bot_id, id)?.is_none() {
        return Ok(None);
    }
    let token = on.then(|| uuid::Uuid::new_v4().simple().to_string());
    let rows = db.query(
        &format!(
            "update agent_bot_webhooks
                set funnel_token = case when $1::text is null then null
                                        else coalesce(funnel_token, $1) end
              where bot_id = $2::uuid and id = $3::uuid returning {COLUMNS}"
        ),
        &[json!(token), json!(bot_id), json!(id)],
    )?;
    Ok(rows.first().and_then(Webhook::from_row))
}

pub(crate) fn any_funnel(db: &mut Db) -> Result<bool> {
    let rows = db.query(
        "select 1 as one from agent_bot_webhooks where funnel_token is not null limit 1",
        &[],
    )?;
    Ok(!rows.is_empty())
}

pub(crate) fn by_funnel(db: &mut Db, token: &str) -> Result<Option<Webhook>> {
    let rows = db.query(
        &format!("select {COLUMNS} from agent_bot_webhooks where funnel_token = $1"),
        &[json!(token)],
    )?;
    Ok(rows.first().and_then(Webhook::from_row))
}

/// Constant-time equality for HMAC hex digests and tokens.
fn const_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Pure-Rust HMAC-SHA256 using `sha2::Sha256`.
pub(crate) fn hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    const BLOCK: usize = 64;
    let mut k = [0u8; BLOCK];
    if key.len() > BLOCK {
        let hashed = Sha256::digest(key);
        k[..32].copy_from_slice(&hashed);
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; BLOCK];
    let mut opad = [0x5cu8; BLOCK];
    for i in 0..BLOCK {
        ipad[i] ^= k[i];
        opad[i] ^= k[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(msg);
    let inner_hash = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    outer.finalize().into()
}

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub(crate) fn verify_signature(
    provider: &str,
    secret: &str,
    headers: &HashMap<String, String>,
    raw_body: &[u8],
) -> bool {
    let hdr = |k: &str| headers.get(k).map(String::as_str);
    match provider {
        "github" => {
            let Some(sig) = hdr("x-hub-signature-256") else {
                return false;
            };
            let expected = format!(
                "sha256={}",
                hex_lower(&hmac_sha256(secret.as_bytes(), raw_body))
            );
            const_eq(sig.as_bytes(), expected.as_bytes())
        }
        "gitlab" => {
            hdr("x-gitlab-token").is_some_and(|t| const_eq(t.as_bytes(), secret.as_bytes()))
        }
        _ => hdr("x-trame-hook").is_some_and(|t| const_eq(t.as_bytes(), secret.as_bytes())),
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct ParsedEvent {
    pub event: String,
    pub delivery_id: Option<String>,
    pub author: String,
    pub branch: String,
    pub failing: bool,
    pub completed: bool,
    pub summary_lines: Vec<String>,
}

fn normalize_event(raw: &str) -> String {
    raw.trim()
        .to_lowercase()
        .trim_end_matches(" hook")
        .replace(' ', "_")
}

/// What a push did, from the fields GitHub and GitLab share: branch, commits and compare link.
fn push_lines(body: &Value, branch: &str, author: &str) -> Vec<String> {
    const SHOWN: usize = 10;
    let short = |sha: &Value| -> String { sha.as_str().unwrap_or("").chars().take(10).collect() };
    let after = short(&body["after"]);
    let mut lines = vec![if after.chars().all(|c| c == '0') {
        format!("Deleted `{branch}` · Actor: `{author}`")
    } else {
        format!("Branch: `{branch}` @ `{after}` · Actor: `{author}`")
    }];
    let commits = body["commits"].as_array().map_or(&[][..], Vec::as_slice);
    // GitHub and GitLab list the oldest first: the latest say most
    let hidden = commits.len().saturating_sub(SHOWN);
    for commit in &commits[hidden..] {
        let title = commit["message"].as_str().unwrap_or("").lines().next();
        let title: String = title.unwrap_or("").chars().take(120).collect();
        lines.push(format!("- `{}` {title}", short(&commit["id"])));
    }
    if hidden > 0 {
        lines.push(format!("(and {hidden} earlier commits)"));
    }
    if let Some(url) = body["compare"].as_str() {
        lines.push(format!("Compare: {url}"));
    }
    lines
}

fn parse_github(headers: &HashMap<String, String>, body: &Value) -> Option<ParsedEvent> {
    let event = headers
        .get("x-github-event")
        .map(String::as_str)
        .unwrap_or("unknown");
    if event == "ping" {
        return None;
    }
    let delivery_id = headers.get("x-github-delivery").cloned();
    let repo = body["repository"]["full_name"]
        .as_str()
        .unwrap_or("unknown-repo");
    let sender = body["sender"]["login"].as_str().unwrap_or("");
    let action = body["action"].as_str().unwrap_or("");

    let mut author = sender.to_owned();
    let mut branch = String::new();
    let mut failing = false;
    let mut completed = true;
    let mut lines = vec![format!("GitHub `{event}` on `{repo}`")];

    match event {
        "pull_request" => {
            let pr = &body["pull_request"];
            if let Some(u) = pr["user"]["login"].as_str() {
                u.clone_into(&mut author);
            }
            pr["head"]["ref"]
                .as_str()
                .unwrap_or("")
                .clone_into(&mut branch);
            let num = pr["number"].as_u64().unwrap_or(0);
            let title = pr["title"].as_str().unwrap_or("");
            let url = pr["html_url"].as_str().unwrap_or("");
            let sha = pr["head"]["sha"].as_str().unwrap_or("");
            lines.push(format!("PR #{num}: {title} ({action})"));
            if !url.is_empty() {
                lines.push(format!("URL: {url}"));
            }
            if !branch.is_empty() {
                lines.push(format!(
                    "Branch: `{branch}` @ `{}`",
                    &sha[..sha.len().min(10)]
                ));
            }
            lines.push(format!("Author: `{author}`"));
        }
        "workflow_run" => {
            let wr = &body["workflow_run"];
            completed = action == "completed";
            let conclusion = wr["conclusion"].as_str().unwrap_or("");
            failing = matches!(conclusion, "failure" | "timed_out" | "action_required");
            wr["head_branch"]
                .as_str()
                .unwrap_or("")
                .clone_into(&mut branch);
            if let Some(u) = wr["triggering_actor"]["login"]
                .as_str()
                .or_else(|| wr["actor"]["login"].as_str())
            {
                u.clone_into(&mut author);
            }
            let name = wr["name"].as_str().unwrap_or("workflow");
            let url = wr["html_url"].as_str().unwrap_or("");
            let sha = wr["head_sha"].as_str().unwrap_or("");
            lines.push(format!("Workflow `{name}`: {action} ({conclusion})"));
            if let Some(pr) = wr["pull_requests"].as_array().and_then(|a| a.first()) {
                let num = pr["number"].as_u64().unwrap_or(0);
                lines.push(format!("PR: #{num} (`{repo}`)"));
            }
            if !url.is_empty() {
                lines.push(format!("Run URL: {url}"));
            }
            lines.push(format!(
                "Branch: `{branch}` @ `{}` · Author: `{author}`",
                &sha[..sha.len().min(10)]
            ));
        }
        "check_suite" | "check_run" => {
            let obj = &body[event];
            completed = action == "completed";
            let conclusion = obj["conclusion"].as_str().unwrap_or("");
            failing = matches!(conclusion, "failure" | "timed_out" | "action_required");
            obj["head_branch"]
                .as_str()
                .or_else(|| obj["check_suite"]["head_branch"].as_str())
                .unwrap_or("")
                .clone_into(&mut branch);
            let name = obj["name"]
                .as_str()
                .or_else(|| obj["app"]["name"].as_str())
                .unwrap_or(event);
            let url = obj["html_url"].as_str().unwrap_or("");
            let sha = obj["head_sha"].as_str().unwrap_or("");
            lines.push(format!("Check `{name}`: {action} ({conclusion})"));
            if let Some(pr) = obj["pull_requests"].as_array().and_then(|a| a.first()) {
                let num = pr["number"].as_u64().unwrap_or(0);
                lines.push(format!("PR: #{num}"));
            }
            if !url.is_empty() {
                lines.push(format!("URL: {url}"));
            }
            lines.push(format!(
                "Branch: `{branch}` @ `{}` · Actor: `{author}`",
                &sha[..sha.len().min(10)]
            ));
        }
        "issue_comment" | "pull_request_review_comment" => {
            let comment = &body["comment"];
            if let Some(u) = comment["user"]["login"].as_str() {
                u.clone_into(&mut author);
            }
            let url = comment["html_url"].as_str().unwrap_or("");
            let text = comment["body"].as_str().unwrap_or("");
            lines.push(format!("Comment by `{author}` ({action}): {url}"));
            if !text.is_empty() {
                lines.push(text.chars().take(1200).collect());
            }
        }
        _ => {
            if let Some(r) = body["ref"].as_str() {
                r.strip_prefix("refs/heads/")
                    .unwrap_or(r)
                    .clone_into(&mut branch);
            }
            if event == "push" {
                lines.extend(push_lines(body, &branch, &author));
            } else {
                if !action.is_empty() {
                    lines.push(format!("Action: {action}"));
                }
                if !branch.is_empty() {
                    lines.push(format!("Branch: `{branch}`"));
                }
                lines.push(format!("Actor: `{author}`"));
            }
        }
    }

    Some(ParsedEvent {
        event: normalize_event(event),
        delivery_id,
        author,
        branch,
        failing,
        completed,
        summary_lines: lines,
    })
}

fn parse_gitlab(headers: &HashMap<String, String>, body: &Value) -> ParsedEvent {
    let event = headers
        .get("x-gitlab-event")
        .map(String::as_str)
        .or_else(|| body["object_kind"].as_str())
        .unwrap_or("unknown");
    let delivery_id = headers
        .get("x-gitlab-event-uuid")
        .or_else(|| headers.get("x-gitlab-webhook-uuid"))
        .cloned();
    let repo = body["project"]["path_with_namespace"]
        .as_str()
        .or_else(|| body["repository"]["name"].as_str())
        .unwrap_or("unknown-project");
    let mut author = body["user"]["username"]
        .as_str()
        .or_else(|| body["user_username"].as_str())
        .unwrap_or("")
        .to_owned();
    let mut branch = String::new();
    let mut failing = false;
    let mut completed = true;
    let norm = normalize_event(event);
    let mut lines = vec![format!("GitLab `{event}` on `{repo}`")];

    match norm.as_str() {
        "merge_request" => {
            let mr = &body["object_attributes"];
            let iid = mr["iid"].as_u64().unwrap_or(0);
            let title = mr["title"].as_str().unwrap_or("");
            let url = mr["url"].as_str().unwrap_or("");
            let action = mr["action"].as_str().unwrap_or("");
            mr["source_branch"]
                .as_str()
                .unwrap_or("")
                .clone_into(&mut branch);
            let sha = mr["last_commit"]["id"].as_str().unwrap_or("");
            lines.push(format!("MR !{iid}: {title} ({action})"));
            if !url.is_empty() {
                lines.push(format!("URL: {url}"));
            }
            lines.push(format!(
                "Branch: `{branch}` @ `{}` · Author: `{author}`",
                &sha[..sha.len().min(10)]
            ));
        }
        "pipeline" => {
            let attr = &body["object_attributes"];
            let status = attr["status"].as_str().unwrap_or("");
            completed = matches!(status, "success" | "failed" | "canceled");
            failing = status == "failed";
            attr["ref"].as_str().unwrap_or("").clone_into(&mut branch);
            let sha = attr["sha"].as_str().unwrap_or("");
            let pid = attr["id"].as_u64().unwrap_or(0);
            let url = attr["url"]
                .as_str()
                .map(str::to_owned)
                .or_else(|| {
                    body["project"]["web_url"]
                        .as_str()
                        .map(|u| format!("{u}/-/pipelines/{pid}"))
                })
                .unwrap_or_default();
            lines.push(format!("Pipeline #{pid}: {status}"));
            if let Some(mr) = body.get("merge_request").filter(|v| v.is_object()) {
                let iid = mr["iid"].as_u64().unwrap_or(0);
                let title = mr["title"].as_str().unwrap_or("");
                let mr_url = mr["url"].as_str().unwrap_or("");
                lines.push(format!("MR !{iid}: {title} ({mr_url})"));
            }
            if !url.is_empty() {
                lines.push(format!("Pipeline URL: {url}"));
            }
            lines.push(format!(
                "Branch: `{branch}` @ `{}` · Author: `{author}`",
                &sha[..sha.len().min(10)]
            ));
        }
        "job" | "build" => {
            let status = body["build_status"].as_str().unwrap_or("");
            completed = matches!(status, "success" | "failed" | "canceled");
            failing = status == "failed";
            body["ref"].as_str().unwrap_or("").clone_into(&mut branch);
            let name = body["build_name"].as_str().unwrap_or("job");
            let bid = body["build_id"].as_u64().unwrap_or(0);
            let url = body["repository"]["homepage"]
                .as_str()
                .map(|u| format!("{u}/-/jobs/{bid}"))
                .unwrap_or_default();
            lines.push(format!("Job `{name}` (#{bid}): {status}"));
            if !url.is_empty() {
                lines.push(format!("Job URL: {url}"));
            }
            lines.push(format!("Branch: `{branch}` · Author: `{author}`"));
        }
        "note" => {
            let note = body["object_attributes"]["note"].as_str().unwrap_or("");
            let url = body["object_attributes"]["url"].as_str().unwrap_or("");
            lines.push(format!("Note by `{author}`: {url}"));
            if !note.is_empty() {
                lines.push(note.chars().take(1200).collect());
            }
        }
        _ => {
            if let Some(r) = body["ref"].as_str() {
                r.strip_prefix("refs/heads/")
                    .unwrap_or(r)
                    .clone_into(&mut branch);
            }
            if author.is_empty()
                && let Some(name) = body["user_name"].as_str()
            {
                name.clone_into(&mut author);
            }
            if norm == "push" {
                lines.extend(push_lines(body, &branch, &author));
            } else {
                lines.push(format!("Branch: `{branch}` · Author: `{author}`"));
            }
        }
    }

    ParsedEvent {
        event: norm,
        delivery_id,
        author,
        branch,
        failing,
        completed,
        summary_lines: lines,
    }
}

fn parse_generic(body: &Value) -> ParsedEvent {
    let text = body["text"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| serde_json::to_string_pretty(body).unwrap_or_default());
    let author = body["from"].as_str().unwrap_or("").to_owned();
    ParsedEvent {
        event: "generic".to_owned(),
        delivery_id: None,
        author,
        branch: String::new(),
        failing: true,
        completed: true,
        summary_lines: vec![text],
    }
}

fn matches_csv(filter: &str, value: &str) -> bool {
    let patterns: Vec<&str> = filter
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if patterns.is_empty() {
        return true;
    }
    let val = value.to_lowercase();
    patterns.iter().any(|p| val.contains(&p.to_lowercase()))
}

pub(crate) fn filter_event(wh: &Webhook, ev: &ParsedEvent) -> Result<(), String> {
    if !wh.events.is_empty() {
        let allowed = wh.events.iter().any(|e| normalize_event(e) == ev.event);
        if !allowed {
            return Err(format!("event '{}' not in filter", ev.event));
        }
    }
    if wh.failing_only {
        if !ev.completed {
            return Err("event not completed yet".into());
        }
        if !ev.failing {
            return Err("event is not failing".into());
        }
    }
    if !matches_csv(&wh.author_filter, &ev.author) {
        return Err(format!("author '{}' filtered out", ev.author));
    }
    if !matches_csv(&wh.branch_filter, &ev.branch) {
        return Err(format!("branch '{}' filtered out", ev.branch));
    }
    Ok(())
}

fn is_duplicate(wh_id: &str, delivery_id: Option<&str>) -> bool {
    let Some(did) = delivery_id.filter(|s| !s.is_empty()) else {
        return false;
    };
    let key = format!("{wh_id}:{did}");
    let mut seen = SEEN.lock().unwrap();
    if seen.contains(&key) {
        return true;
    }
    if seen.len() >= MAX_DEDUP {
        seen.pop_front();
    }
    seen.push_back(key);
    false
}

/// Forget a delivery whose run did not start, so a retry of it can.
fn forget(wh_id: &str, delivery_id: Option<&str>) {
    if let Some(did) = delivery_id {
        let key = format!("{wh_id}:{did}");
        SEEN.lock().unwrap().retain(|seen| *seen != key);
    }
}

/// Process a webhook delivery that came `via` this machine, the hub or the funnel.
/// Returns `(http_status, json_body)`.
pub(crate) fn receive(
    db: &mut Db,
    native: &Native,
    bot: &bots::Bot,
    wh: &Webhook,
    headers: &HashMap<String, String>,
    raw_body: &[u8],
    via: &str,
) -> (u16, Value) {
    let raw_event = headers
        .get("x-github-event")
        .or_else(|| headers.get("x-gitlab-event"))
        .map(|s| normalize_event(s))
        .unwrap_or_default();
    let raw_did = headers
        .get("x-github-delivery")
        .or_else(|| headers.get("x-gitlab-event-uuid"))
        .or_else(|| headers.get("x-gitlab-webhook-uuid"))
        .map(String::as_str);
    if !wh.enabled {
        record_delivery(
            db,
            bot,
            wh,
            via,
            &raw_event,
            raw_did,
            "disabled",
            Some("webhook disabled"),
            None,
            "",
        );
        return (202, json!({"ignored": true, "reason": "webhook disabled"}));
    }
    let Some(sec) = crate::secrets::bot_webhook_secret(&native.root, &bot.name, &wh.name) else {
        record_delivery(
            db,
            bot,
            wh,
            via,
            &raw_event,
            raw_did,
            "error",
            Some("webhook secret missing on this machine"),
            None,
            "",
        );
        return (
            500,
            json!({"error": "webhook secret missing on this machine"}),
        );
    };
    if !verify_signature(&wh.provider, &sec, headers, raw_body) {
        record_delivery(
            db,
            bot,
            wh,
            via,
            &raw_event,
            raw_did,
            "rejected",
            Some("invalid signature or token"),
            None,
            "",
        );
        return (401, json!({"error": "invalid webhook signature or token"}));
    }
    let Ok(body) = serde_json::from_slice::<Value>(raw_body) else {
        record_delivery(
            db,
            bot,
            wh,
            via,
            &raw_event,
            raw_did,
            "error",
            Some("invalid JSON payload"),
            None,
            "",
        );
        return (400, json!({"error": "invalid JSON payload"}));
    };
    let parsed = match wh.provider.as_str() {
        "github" => {
            let Some(ev) = parse_github(headers, &body) else {
                record_delivery(db, bot, wh, via, "ping", raw_did, "pong", None, None, "");
                return (200, json!({"ok": true, "pong": true}));
            };
            ev
        }
        "gitlab" => parse_gitlab(headers, &body),
        _ => parse_generic(&body),
    };
    if is_duplicate(&wh.id, parsed.delivery_id.as_deref()) {
        record_delivery(
            db,
            bot,
            wh,
            via,
            &parsed.event,
            parsed.delivery_id.as_deref(),
            "duplicate",
            Some("duplicate delivery"),
            None,
            &parsed.summary_lines.join(" · "),
        );
        return (
            202,
            json!({"ignored": true, "reason": "duplicate delivery"}),
        );
    }
    if let Err(reason) = filter_event(wh, &parsed) {
        record_delivery(
            db,
            bot,
            wh,
            via,
            &parsed.event,
            parsed.delivery_id.as_deref(),
            "ignored",
            Some(&reason),
            None,
            &parsed.summary_lines.join(" · "),
        );
        return (202, json!({"ignored": true, "reason": reason}));
    }
    let mut text = String::new();
    if !wh.prompt_prefix.trim().is_empty() {
        text.push_str(wh.prompt_prefix.trim());
        text.push_str("\n\n");
    }
    text.push_str(&parsed.summary_lines.join("\n"));
    let from = format!("webhook ({}:{})", wh.provider, wh.name);
    match bots::start(
        bot,
        &native.root,
        &from,
        &text,
        "hook",
        Overrides::default(),
    ) {
        Ok(run) => {
            record_delivery(
                db,
                bot,
                wh,
                via,
                &parsed.event,
                parsed.delivery_id.as_deref(),
                "started",
                None,
                Some(&run.id),
                &parsed.summary_lines.join(" · "),
            );
            (201, run.summary())
        }
        Err(err) => {
            forget(&wh.id, parsed.delivery_id.as_deref());
            record_delivery(
                db,
                bot,
                wh,
                via,
                &parsed.event,
                parsed.delivery_id.as_deref(),
                "error",
                Some(&err),
                None,
                &parsed.summary_lines.join(" · "),
            );
            let code = if err == "this bot already has as many runs as it may" {
                429
            } else {
                500
            };
            (code, json!({"error": err}))
        }
    }
}

#[expect(clippy::too_many_arguments)]
fn record_delivery(
    db: &mut Db,
    bot: &bots::Bot,
    wh: &Webhook,
    via: &str,
    event: &str,
    delivery_id: Option<&str>,
    status: &str,
    reason: Option<&str>,
    run_id: Option<&str>,
    // its summary, once parsed
    said: &str,
) {
    let webhook_id = wh.id.as_str();
    let decision = match status {
        "started" => "started",
        "rejected" => "rejected",
        "duplicate" => "duplicate",
        "ignored" | "pong" => "ignored",
        // off, or the bot could not start it
        _ => "skipped",
    };
    bots::log(
        &bot.id,
        bots::Event {
            source: "webhook",
            provider: Some(&wh.provider),
            origin: &format!("{} · via {via}", wh.name),
            sender: event,
            said: if said.is_empty() {
                delivery_id.unwrap_or_default()
            } else {
                said
            },
            decision,
            reason: if status == "pong" {
                Some("a ping")
            } else {
                reason
            },
            warning: None,
            run: run_id,
        },
    );
    let _ = db.query(
        "update agent_bot_webhooks set last_event_at = now(), last_status = $2, last_error = $3
          where id = $1::uuid",
        &[json!(webhook_id), json!(status), json!(reason)],
    );
    let _ = db.query(
        "insert into agent_bot_webhook_deliveries
            (webhook_id, via, event, delivery_id, status, reason, run_id)
         values ($1::uuid, $2, $3, $4, $5, $6, $7)",
        &[
            json!(webhook_id),
            json!(via),
            json!(event),
            json!(delivery_id),
            json!(status),
            json!(reason),
            json!(run_id),
        ],
    );
    let _ = db.query(
        "delete from agent_bot_webhook_deliveries
          where webhook_id = $1::uuid
            and id not in (
              select id from agent_bot_webhook_deliveries
               where webhook_id = $1::uuid
               order by received_at desc, id desc
               limit $2::int
            )",
        &[json!(webhook_id), json!(MAX_DELIVERY_LOG)],
    );
}

fn hub_client(native: &Native) -> Result<(reqwest::Client, String, String)> {
    let (url, token) =
        settings::hub_api(&native.settings).ok_or_else(|| anyhow!("sync hub is not configured"))?;
    let mut builder = reqwest::Client::builder().timeout(Duration::from_secs(15));
    let ca = native.root.join("certs").join("ca.crt");
    if let Ok(bytes) = std::fs::read(ca)
        && let Ok(cert) = reqwest::Certificate::from_pem(&bytes)
    {
        builder = builder.add_root_certificate(cert);
    }
    Ok((builder.build()?, url, token))
}

/// Ask `trame-hub` to mint a public `/l/w/<token>` relay URL for this webhook.
pub(crate) async fn enable_hub_relay(
    native: &Native,
    bot_id: &str,
    webhook_id: &str,
) -> Result<(String, String)> {
    let (client, base, token) = hub_client(native)?;
    let link_base = settings::read(&native.settings)["linkBase"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.trim_end_matches('/').to_owned());
    let res = client
        .post(format!("{base}/api/webhooks"))
        .bearer_auth(&token)
        .header("x-trame-protocol", trame_protocol::registry().version)
        .json(&json!({
            "botId": bot_id,
            "webhookId": webhook_id,
        }))
        .send()
        .await?;
    let status = res.status();
    let body: Value = res.json().await.unwrap_or(Value::Null);
    if !status.is_success() {
        let msg = body["error"]
            .as_str()
            .unwrap_or("hub rejected webhook relay");
        return Err(anyhow!("{msg}"));
    }
    let relay_id = body["id"]
        .as_str()
        .ok_or_else(|| anyhow!("hub returned no relay id"))?
        .to_owned();
    let path = body["path"]
        .as_str()
        .ok_or_else(|| anyhow!("hub returned no relay path"))?;
    let full_url = match link_base {
        Some(host) => format!("{host}{path}"),
        None => format!("{base}{path}"),
    };
    Ok((relay_id, full_url))
}

pub(crate) async fn revoke_hub_relay(native: &Native, relay_id: &str) -> Result<()> {
    let (client, base, token) = hub_client(native)?;
    let _ = client
        .delete(format!("{base}/api/webhooks/{relay_id}"))
        .bearer_auth(&token)
        .header("x-trame-protocol", trame_protocol::registry().version)
        .send()
        .await?;
    Ok(())
}

/// Drain queued deliveries from `trame-hub` once and record fetch status.
pub(crate) async fn fetch_once(native: &Native) -> Value {
    let _fetching = FETCHING.lock().await;
    let now = chrono::Utc::now().to_rfc3339();
    let Ok((client, base, token)) = hub_client(native) else {
        return relay_status(native);
    };
    let res = match client
        .get(format!("{base}/api/webhooks/pending"))
        .bearer_auth(&token)
        .header("x-trame-protocol", trame_protocol::registry().version)
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            let mut s = RELAY_STATUS.lock().unwrap();
            s.fetch_at = Some(now);
            s.fetch_count = 0;
            s.error = Some(format!("hub unreachable: {e}"));
            drop(s);
            return relay_status(native);
        }
    };
    let status = res.status();
    if !status.is_success() {
        let mut s = RELAY_STATUS.lock().unwrap();
        s.fetch_at = Some(now);
        s.fetch_count = 0;
        s.error = Some(format!("hub returned HTTP {}", status.as_u16()));
        drop(s);
        return relay_status(native);
    }
    let Ok(body) = res.json::<Value>().await else {
        let mut s = RELAY_STATUS.lock().unwrap();
        s.fetch_at = Some(now);
        s.fetch_count = 0;
        s.error = Some("invalid JSON from hub".into());
        drop(s);
        return relay_status(native);
    };
    let deliveries = body["deliveries"].as_array().cloned().unwrap_or_default();
    let fetched = deliveries.len();
    let mut ack_ids = Vec::new();
    for item in deliveries {
        let Some(delivery_id) = item["id"].as_str() else {
            continue;
        };
        let Some(webhook_id) = item["webhookId"].as_str() else {
            ack_ids.push(json!(delivery_id));
            continue;
        };
        let raw_b64 = item["bodyBase64"].as_str().unwrap_or("");
        let Ok(raw_body) =
            base64::Engine::decode(&base64::engine::general_purpose::STANDARD, raw_b64)
        else {
            ack_ids.push(json!(delivery_id));
            continue;
        };
        let mut headers = HashMap::new();
        if let Some(map) = item["headers"].as_object() {
            for (k, v) in map {
                if let Some(s) = v.as_str() {
                    headers.insert(k.to_ascii_lowercase(), s.to_owned());
                }
            }
        }
        let wid = webhook_id.to_owned();
        let native_bg = native.clone();
        let handled = super::with_db(native, move |db| {
            let Some(wh) = get_by_id(db, &wid)? else {
                return Ok(None);
            };
            let Some(bot) = bots::get(db, &wh.bot_id)? else {
                return Ok(None);
            };
            Ok(Some(receive(
                db, &native_bg, &bot, &wh, &headers, &raw_body, "hub",
            )))
        })
        .await;
        // a full bot or an unreachable database leaves it queued for the next fetch
        if !matches!(handled, Ok(Some((429, _))) | Err(_)) {
            ack_ids.push(json!(delivery_id));
        }
    }
    if !ack_ids.is_empty() {
        let _ = client
            .post(format!("{base}/api/webhooks/ack"))
            .bearer_auth(&token)
            .header("x-trame-protocol", trame_protocol::registry().version)
            .json(&json!({"ids": ack_ids}))
            .send()
            .await;
    }
    {
        let mut s = RELAY_STATUS.lock().unwrap();
        s.fetch_at = Some(now);
        s.fetch_count = fetched;
        s.error = None;
    }
    relay_status(native)
}

/// Background poller: drains queued deliveries from `trame-hub` when nudged over `/ws` or every 60 s.
pub(crate) async fn relay_poller(native: Native) {
    loop {
        tokio::select! {
            () = NUDGE.notified() => {},
            () = tokio::time::sleep(Duration::from_secs(60)) => {},
        }
        let _ = fetch_once(&native).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verifies_github_hmac_and_gitlab_token() {
        let body = br#"{"action":"completed"}"#;
        let secret = "top-secret";
        let sig = format!(
            "sha256={}",
            hex_lower(&hmac_sha256(secret.as_bytes(), body))
        );
        let gh = HashMap::from([("x-hub-signature-256".into(), sig)]);
        assert!(verify_signature("github", secret, &gh, body));
        assert!(!verify_signature("github", "wrong", &gh, body));

        let gl = HashMap::from([("x-gitlab-token".into(), secret.into())]);
        assert!(verify_signature("gitlab", secret, &gl, body));
        assert!(!verify_signature("gitlab", "wrong", &gl, body));
    }

    #[test]
    fn a_push_tells_its_branch_commits_and_compare_link() {
        let github = HashMap::from([("x-github-event".into(), "push".into())]);
        let gitlab = HashMap::from([("x-gitlab-event".into(), "Push Hook".into())]);
        let commits = |n: usize| -> Vec<Value> {
            (1..=n)
                .map(|i| json!({"id": format!("{i:040}"), "message": format!("fix {i}\n\nbody")}))
                .collect()
        };
        let gh = |after: &str, commits: Vec<Value>| {
            json!({"ref": "refs/heads/renovate/ci", "after": after, "commits": commits,
                   "compare": "https://github.com/o/r/compare/a...b",
                   "repository": {"full_name": "o/r"}, "sender": {"login": "bot"}})
        };
        let one = parse_github(&github, &gh("07e360589a76c1", commits(1))).unwrap();
        assert_eq!(one.branch, "renovate/ci");
        assert_eq!(
            one.summary_lines,
            [
                "GitHub `push` on `o/r`",
                "Branch: `renovate/ci` @ `07e360589a` · Actor: `bot`",
                "- `0000000000` fix 1",
                "Compare: https://github.com/o/r/compare/a...b",
            ]
        );
        let many = parse_github(&github, &gh("07e360589a76c1", commits(12))).unwrap();
        let listed: Vec<_> = many.summary_lines[2..].iter().map(String::as_str).collect();
        assert_eq!(listed.first(), Some(&"- `0000000000` fix 3"));
        assert_eq!(listed[10], "(and 2 earlier commits)");
        let gone = parse_github(&github, &gh(&"0".repeat(40), vec![])).unwrap();
        assert_eq!(
            gone.summary_lines[1],
            "Deleted `renovate/ci` · Actor: `bot`"
        );
        let gl = parse_gitlab(
            &gitlab,
            &json!({"ref": "refs/heads/main", "after": "abcdef0123456", "user_username": "ju",
                    "commits": commits(1), "project": {"path_with_namespace": "g/p"}}),
        );
        assert_eq!(
            gl.summary_lines[1..],
            [
                "Branch: `main` @ `abcdef0123` · Actor: `ju`",
                "- `0000000000` fix 1"
            ]
        );
    }

    #[test]
    fn parses_and_filters_renovate_failures_on_github_and_gitlab() {
        let wh = Webhook {
            id: "w1".into(),
            bot_id: "b1".into(),
            name: "renovate".into(),
            provider: "github".into(),
            events: vec!["workflow_run".into(), "pipeline".into()],
            author_filter: "renovate".into(),
            branch_filter: "renovate/".into(),
            failing_only: true,
            prompt_prefix: String::new(),
            enabled: true,
            hub_relay_id: None,
            hub_url: None,
            funnel_token: None,
            last_event_at: None,
            last_status: None,
            last_error: None,
        };
        let gh_headers = HashMap::from([
            ("x-github-event".into(), "workflow_run".into()),
            ("x-github-delivery".into(), "d-1".into()),
        ]);
        let gh_fail = json!({
            "action": "completed",
            "repository": {"full_name": "Andarius/trame"},
            "workflow_run": {
                "name": "CI",
                "conclusion": "failure",
                "head_branch": "renovate/rust-deps",
                "head_sha": "abcdef123456",
                "html_url": "https://github.com/Andarius/trame/actions/runs/1",
                "triggering_actor": {"login": "renovate[bot]"},
                "pull_requests": [{"number": 731}]
            }
        });
        let ev = parse_github(&gh_headers, &gh_fail).unwrap();
        assert!(filter_event(&wh, &ev).is_ok());

        let mut gh_pass = gh_fail.clone();
        gh_pass["workflow_run"]["conclusion"] = json!("success");
        let ev_ok = parse_github(&gh_headers, &gh_pass).unwrap();
        assert!(filter_event(&wh, &ev_ok).is_err());

        let gl_headers = HashMap::from([("x-gitlab-event".into(), "Pipeline Hook".into())]);
        let gl_fail = json!({
            "project": {"path_with_namespace": "team/api", "web_url": "https://gitlab.com/team/api"},
            "user": {"username": "renovate-bot"},
            "object_attributes": {"id": 99, "status": "failed", "ref": "renovate/python", "sha": "1234567890"}
        });
        let ev_gl = parse_gitlab(&gl_headers, &gl_fail);
        assert!(filter_event(&wh, &ev_gl).is_ok());
    }
}
