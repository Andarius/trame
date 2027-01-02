use axum::{
    body::{Body, to_bytes},
    extract::{
        FromRequest,
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
    },
    http::{Method, Request},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};

use crate::db::Db;
use crate::pty::TOKEN_HEADER;
use crate::routes::Native;
use crate::routes::json_response;

pub(crate) mod bots;
pub mod claude;
pub mod codex;
pub(crate) mod connector;
pub(crate) mod funnel;
pub(crate) mod images;
pub(crate) mod pi;
pub mod relay;
pub mod run;
pub(crate) mod runner;
pub(crate) mod sandbox;
pub(crate) mod schedule;
pub(crate) mod slack;
pub(crate) mod tools;
pub(crate) mod webhook;

use claude::Launch;
use run::{Claim, Provider, Run, valid_choice as valid};

/// Owns the sandbox state of runs other machines start here: an id no bot has.
const REMOTE_BOT: &str = "00000000-0000-0000-0000-000000000000";

pub const CLOSE_AUTH: u16 = 4401;
/// The header a hook presents its run's secret in.
pub const HOOK_HEADER: &str = "x-trame-hook";
pub const CLOSE_GONE: u16 = 4404;
const MODES: &[&str] = &["auto", "manual", "default", "acceptEdits", "plan"];

/// The structured agent view; the app offers it as an opt-in setting, `TRAME_AGENT_VIEW=0` turns it off.
pub fn enabled() -> bool {
    std::env::var("TRAME_AGENT_VIEW").map_or(true, |v| v != "0")
}

pub(crate) fn runs() -> &'static Mutex<HashMap<String, Arc<Run>>> {
    static RUNS: OnceLock<Mutex<HashMap<String, Arc<Run>>>> = OnceLock::new();
    RUNS.get_or_init(Mutex::default)
}

pub(crate) fn get(id: &str) -> Option<Arc<Run>> {
    runs().lock().unwrap().get(id).cloned()
}

// Runs that survive a restart, in this machine's `agent_runs` table

enum Write {
    Records(Vec<Value>),
    /// one statement, applied in order (bots' run history)
    Sql(&'static str, Vec<Value>),
    Flush(std::sync::mpsc::SyncSender<()>),
}

// set once this workspace restored its runs (never the demo's)
static WRITER: Mutex<Option<std::sync::mpsc::Sender<Write>>> = Mutex::new(None);

/// Keep `agent_runs` equal to `records`: the postgres client blocks, so it gets its own thread.
fn write_runs(db: &mut Db, records: &[Value]) -> anyhow::Result<()> {
    let records = json!(serde_json::to_string(records)?);
    db.query(
        "delete from agent_runs
          where id <> all(array(select r->>'id' from jsonb_array_elements($1::text::jsonb) r))",
        std::slice::from_ref(&records),
    )?;
    db.query(
        "insert into agent_runs (id, record)
         select r->>'id', r from jsonb_array_elements($1::text::jsonb) r
         on conflict (id) do update set record = excluded.record",
        &[records],
    )?;
    Ok(())
}

pub fn start_writer(native: &Native) {
    let (tx, rx) = std::sync::mpsc::channel::<Write>();
    let native = native.clone();
    std::thread::spawn(move || {
        let mut db: Option<Db> = None;
        while let Ok(first) = rx.recv() {
            // only the latest snapshot matters
            let (mut latest, mut statements, mut acks) = (None, Vec::new(), Vec::new());
            for write in std::iter::once(first).chain(rx.try_iter()) {
                match write {
                    Write::Records(r) => latest = Some(r),
                    Write::Sql(sql, params) => statements.push((sql, params)),
                    Write::Flush(ack) => acks.push(ack),
                }
            }
            if latest.is_some() || !statements.is_empty() {
                if db.is_none() {
                    db = Db::connect(
                        &native.root.join("socket"),
                        &native.origin,
                        Some(native.settings.clone()),
                    )
                    .ok();
                }
                let written = db.as_mut().map(|db| {
                    for (sql, params) in &statements {
                        db.query(sql, params)?;
                    }
                    latest.as_ref().map_or(Ok(()), |r| write_runs(db, r))
                });
                if let Some(Err(e)) = &written {
                    eprintln!("agent view: could not save the runs: {e:#}");
                }
                if !matches!(written, Some(Ok(()))) {
                    db = None;
                }
            }
            for ack in acks {
                let _ = ack.send(());
            }
        }
    });
    *WRITER.lock().unwrap() = Some(tx);
}

/// Record every run, so the next launch lists them stopped.
fn save() {
    static ORDER: Mutex<()> = Mutex::new(());
    // the last snapshot sent must be the last taken
    let _order = ORDER.lock().unwrap();
    // `record` runs under a run's lock: WRITER can't be held while taking those
    let Some(writer) = WRITER.lock().unwrap().clone() else {
        return;
    };
    let records: Vec<Value> = runs()
        .lock()
        .unwrap()
        .values()
        .map(|r| r.record())
        .collect();
    let _ = writer.send(Write::Records(records));
}

/// Run `sql` on the writer's thread, after what was sent before it; dropped without a workspace.
fn record(sql: &'static str, params: Vec<Value>) {
    if let Some(writer) = WRITER.lock().unwrap().as_ref() {
        let _ = writer.send(Write::Sql(sql, params));
    }
}

/// Keep the models a run reported: the bot form offers each agent's last list. A sandboxed agent cannot read its account's models and reports
/// a shorter list: that one only fills an empty place.
fn remember_models(provider: Provider, models: &[Value], sandboxed: bool) {
    record(
        "insert into agent_models (provider, models) values ($1, $2::jsonb)
         on conflict (provider) do update set models = excluded.models, seen_at = now()
           where not $3::boolean",
        vec![
            json!(provider.name()),
            json!(json!(models).to_string()),
            json!(sandboxed),
        ],
    );
}

/// `{agent: {models, seenAt}}`: each agent's last advertised models and when a run reported them.
fn known_models(db: &mut Db) -> anyhow::Result<Value> {
    let rows = db.query(
        r#"select provider, models, seen_at as "seenAt" from agent_models"#,
        &[],
    )?;
    Ok(Value::Object(
        rows.into_iter()
            .filter_map(|r| {
                let agent = r["provider"].as_str()?.to_owned();
                Some((agent, json!({"models":r["models"],"seenAt":r["seenAt"]})))
            })
            .collect(),
    ))
}

/// Wait, up to `limit`, until what `save` sent is written.
fn flush(limit: Duration) {
    let (ack, done) = std::sync::mpsc::sync_channel(1);
    let sent = WRITER
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|w| w.send(Write::Flush(ack)).is_ok());
    if sent {
        let _ = done.recv_timeout(limit);
    }
}

/// The saved records, taking over a JSON file an older Trame left (read once, then removed).
async fn saved_runs(native: &Native) -> Vec<Value> {
    let legacy = native.root.join("agent-runs.json");
    let read = with_db(native, move |db| {
        let mut rows: Vec<Value> = db
            .query("select record from agent_runs", &[])?
            .into_iter()
            .map(|mut r| r["record"].take())
            .collect();
        if let Some(old) = std::fs::read(&legacy)
            .ok()
            .and_then(|b| serde_json::from_slice::<Vec<Value>>(&b).ok())
        {
            let old: Vec<Value> = old.into_iter().filter(|r| r["id"].is_string()).collect();
            if rows.is_empty() {
                write_runs(db, &old)?;
                rows = old;
            }
            std::fs::remove_file(&legacy)?;
        }
        Ok(rows)
    })
    .await;
    read.unwrap_or_else(|e| {
        eprintln!("agent view: could not read the saved runs: {e:#}");
        Vec::new()
    })
}

/// The runs open when Trame last stopped, back as stopped runs showing their latest history.
/// Nothing restarts by itself: an old prompt or decision is never sent again.
pub async fn restore(native: &Native) -> usize {
    if let Err(e) = with_db(native, tools::load).await {
        eprintln!("agent view: could not read the bots' tools: {e:#}");
    }
    let records = saved_runs(native).await;
    start_writer(native);
    let mut n = 0;
    for r in records {
        let (Some(id), Some(cwd), Some(session)) =
            (r["id"].as_str(), r["cwd"].as_str(), r["sessionId"].as_str())
        else {
            continue;
        };
        let provider = r["provider"]
            .as_str()
            .and_then(Provider::parse)
            .unwrap_or(Provider::Claude);
        let history = history(&native.sync, provider, session).await;
        let text = |k: &str| r[k].as_str().filter(|v| valid(v)).map(str::to_owned);
        let launch = Launch {
            mode: text("mode")
                .filter(|m| matches!(provider, Provider::Acp(_)) || MODES.contains(&m.as_str()))
                .or_else(|| default_mode(provider)),
            model: text("model"),
            effort: text("effort"),
            account: r["account"]
                .as_str()
                .and_then(crate::claude_accounts::find)
                .or_else(|| crate::claude_accounts::holding(session))
                .and_then(|a| a.config_dir().map(Path::to_path_buf))
                .filter(|_| provider == Provider::Claude),
            agy_mode: if matches!(provider, Provider::Acp(p) if p.name == "agy") {
                crate::settings::agy_mode(&native.root).for_start(r["startedFrom"].is_string())
            } else {
                crate::settings::AgyLaunchMode::Default
            },
            instructions: None,
        };
        let run = Run::new(
            id.to_owned(),
            cwd.into(),
            provider,
            Some(session.to_owned()),
            launch,
            text("hook"),
            history,
        );
        run.restore_can_load(r["canLoad"].as_bool());
        if r["relay"] == true {
            run.set_relay(true);
        }
        // a sandboxed run stays sandboxed across a restart of Trame; a damaged record fails closed
        if let Some(bot) = r.get("sandbox").filter(|v| !v.is_null()) {
            run.set_sandbox(Some(sandbox::Sandbox {
                root: native.root.clone(),
                bot: bot.as_str().unwrap_or_default().to_owned(),
            }));
        }
        run.set_bot(r["bot"].as_str());
        run.set_started_from(r["startedFrom"].as_str());
        run.set_handoff(r["handoff"].as_str());
        run.restore_move(&r["move"]);
        runs().lock().unwrap().insert(id.to_owned(), run);
        n += 1;
    }
    n
}

/// The latest page of a conversation's transcript, shown above what a resumed run adds.
async fn history(sync: &crate::sync::Sync, provider: Provider, session: &str) -> Vec<Value> {
    if matches!(provider, Provider::Acp(_)) {
        return Vec::new();
    }
    let (sync, session) = (sync.clone(), session.to_owned());
    crate::blocking::spawn(move || {
        let db = Db::connect(&sync.root.join("socket"), &sync.origin, Some(sync.settings)).ok()?;
        let path = crate::imports::transcript_path(&db, provider.name(), &session).ok()??;
        Some(
            crate::imports::history::before(
                &path,
                None,
                crate::imports::transcript::Source::parse(provider.name()),
            )
            .ok()?
            .items,
        )
    })
    .await
    .ok()
    .flatten()
    .unwrap_or_default()
}

/// Hand the agent relay's incoming messages to the run that listens, as fast as its inbox takes them.
pub async fn bridge() {
    let every = std::env::var("TRAME_RELAY_POLL_MS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(3000);
    loop {
        tokio::time::sleep(Duration::from_millis(every)).await;
        // one that went elsewhere leaves its messages on the relay
        let listens = |r: &&Arc<Run>| r.relay() && !r.away();
        let listener = runs().lock().unwrap().values().find(listens).cloned();
        let Some(run) = listener else {
            continue;
        };
        let Some(relay) = relay::locate() else {
            run.relay_error(Some("no agent relay is set up on this machine"));
            continue;
        };
        let room = run.reserve_relay_slots();
        if room == 0 {
            continue;
        }
        match relay.take(room).await {
            Ok(messages) => {
                run.relay_error(None);
                for m in messages {
                    let from = m["from"].as_str().unwrap_or("an unknown peer");
                    let body = m["body"].as_str().unwrap_or_default();
                    let _ = run.deliver(
                        &format!("relay peer {from}"),
                        &relay::prompt(from, body),
                        None,
                    );
                }
            }
            Err(e) => run.relay_error(Some(&e)),
        }
        run.release_relay_slots();
    }
}

/// Kill every agent child on the way out; their records stay for the next launch.
pub fn shutdown() {
    save();
    flush(Duration::from_secs(3));
    for run in runs().lock().unwrap().drain().map(|(_, r)| r) {
        run.kill();
    }
}

/// Who else is writing to conversation `session`, if anyone: one writer per conversation.
fn owner(provider: Provider, session: &str) -> Option<Value> {
    if ARRIVING.lock().unwrap().contains(session) {
        return Some(json!({"error":ARRIVES}));
    }
    held(provider, session)
}

/// Conversations another machine is sending here: nothing else may resume them meanwhile.
static ARRIVING: Mutex<std::collections::BTreeSet<String>> =
    Mutex::new(std::collections::BTreeSet::new());
const ARRIVES: &str = "this conversation is arriving from another machine";

/// Keeps a conversation for its arrival until dropped.
pub(crate) struct Arrival(String);

impl Drop for Arrival {
    fn drop(&mut self) {
        ARRIVING.lock().unwrap().remove(&self.0);
    }
}

/// Reserves `session` for an arriving run; refused while it is open in the agent view or a terminal.
pub(crate) fn expect(provider: Provider, session: &str) -> Result<Arrival, String> {
    if !ARRIVING.lock().unwrap().insert(session.to_owned()) {
        return Err(ARRIVES.to_owned());
    }
    // reserved first, then checked: a start that looked before this is seen here
    let arrival = Arrival(session.to_owned());
    match held(provider, session) {
        Some(taken) => Err(taken["error"].as_str().unwrap_or(ARRIVES).to_owned()),
        None => Ok(arrival),
    }
}

const OPEN: &str = "this conversation is already open in the agent view";

/// The run that holds conversation `session`, if any.
fn in_agent_view(provider: Provider, session: &str) -> Option<String> {
    let runs = runs().lock().unwrap();
    let holds = |r: &&Arc<Run>| {
        !session.is_empty()
            && r.provider == provider
            && (r.running() || r.leaving())
            && r.session() == session
    };
    runs.values().find(holds).map(|r| r.id.clone())
}

fn held(provider: Provider, session: &str) -> Option<Value> {
    if let Some(run) = in_agent_view(provider, session) {
        return Some(json!({"error":OPEN,"run":run}));
    }
    if LEAVING.lock().unwrap().contains(session) {
        return Some(json!({"error":LEAVES}));
    }
    // only Claude says which conversations its processes hold
    (provider == Provider::Claude && crate::pty::live_claude_sessions().contains_key(session))
        .then(|| json!({"error":"this conversation is running in another terminal: close it there first"}))
}

pub fn owns(path: &str) -> bool {
    path == "/api/agent" || path.starts_with("/api/agent/")
}

pub async fn serve(native: Native, req: Request<Body>) -> Response {
    if !enabled() {
        return json_response(
            404,
            json!({"error":"agent view is off (TRAME_AGENT_VIEW=0)"}),
        );
    }
    let path = req.uri().path().to_owned();
    let parts: Vec<&str> = path.split('/').collect();
    if let ["", "api", "agent", "runs", id, "ws"] = parts.as_slice() {
        // browsers can't set headers on a WebSocket: the token comes in the first frame
        let id = (*id).to_owned();
        return match WebSocketUpgrade::from_request(req, &()).await {
            Ok(upgrade) => upgrade.on_upgrade(move |ws| session(ws, id)),
            Err(e) => e.into_response(),
        };
    }
    if let (&Method::POST, ["", "api", "agent", "runs", id, "images"]) =
        (req.method(), parts.as_slice())
    {
        return hold_image(id, req).await;
    }
    let (token, hook, query, wh_headers) = {
        let header = |name: &str| {
            req.headers()
                .get(name)
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned)
        };
        let mut wh = HashMap::new();
        for name in [
            "x-hub-signature-256",
            "x-github-event",
            "x-github-delivery",
            "x-gitlab-token",
            "x-gitlab-event",
            "x-gitlab-event-uuid",
            "x-gitlab-webhook-uuid",
            HOOK_HEADER,
        ] {
            if let Some(val) = header(name) {
                wh.insert(name.to_owned(), val);
            }
        }
        (
            header(TOKEN_HEADER),
            header(HOOK_HEADER),
            req.uri().query().unwrap_or_default().to_owned(),
            wh,
        )
    };
    let method = req.method().clone();
    let content_type = req
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let Ok(raw) = to_bytes(req.into_body(), 1 << 20).await else {
        return json_response(413, json!({"error":"body too large"}));
    };
    let body: Value = serde_json::from_slice(&raw).unwrap_or_default();
    // a CLI without custom headers may pass the app token in the query or the body
    let token = token
        .or_else(|| {
            query
                .split('&')
                .find_map(|kv| kv.strip_prefix("token="))
                .map(str::to_owned)
        })
        .or_else(|| body["token"].as_str().map(str::to_owned));
    let app = token.as_deref() == Some(crate::pty::token());
    // a hook holds only its run's own secret, which opens that run's inbox and nothing else
    if let (&Method::POST, ["", "api", "agent", "runs", id, "inbox"]) = (&method, parts.as_slice())
    {
        let Some(run) = get(id) else {
            return json_response(404, json!({"error":"no such run"}));
        };
        let hooked = hook
            .or_else(|| body["hook"].as_str().map(str::to_owned))
            .is_some_and(|h| h == run.hook_token());
        if !app && !hooked {
            return json_response(
                401,
                json!({"error":"terminal token or this run's hook token required"}),
            );
        }
        let text = body["text"].as_str().unwrap_or_default();
        if text.trim().is_empty() || text.len() > 64 << 10 {
            return json_response(400, json!({"error":"text required, up to 64 KiB"}));
        }
        let from = body["from"]
            .as_str()
            .filter(|f| !f.trim().is_empty() && f.len() <= 120)
            .unwrap_or(if hooked { "a hook" } else { "Trame" });
        // a run names itself as sender so the receiver can answer it
        let (key, from) = if app {
            match get(from) {
                Some(sender) => (
                    sender.id.clone(),
                    format!(
                        "run {} ({})",
                        sender.id,
                        sender.cwd.file_name().unwrap_or_default().to_string_lossy()
                    ),
                ),
                None => ("app".to_owned(), from.to_owned()),
            }
        } else {
            let label = if from == "a hook" {
                from.to_owned()
            } else {
                format!("a hook ({from})")
            };
            ("hook".to_owned(), label)
        };
        return match run.deliver(&from, text, Some(&key)) {
            Ok(queued) => json_response(202, json!({"queued":queued})),
            Err(e) => json_response(429, json!({"error":e})),
        };
    }
    if let ["", "api", "agent", "bots", rest @ ..] = parts.as_slice() {
        let request = BotRequest {
            method: &method,
            rest,
            app,
            hook,
            headers: &wh_headers,
            body: &body,
            query: &query,
            content_type: content_type.as_deref(),
            raw: &raw,
        };
        return bot_route(&native, request).await;
    }
    if !app {
        return json_response(401, json!({"error":"terminal token required"}));
    }
    match (method, parts.as_slice()) {
        (Method::POST, ["", "api", "agent", "relay", "send"]) => send_peer(&body).await,
        // the shared @Trame app this machine holds, if any
        (Method::GET, ["", "api", "agent", "slack"]) => {
            let shared = connector::shared_channel()
                .map(|channel| json!({"connected":true,"channel":channel}));
            json_response(200, json!({"shared":shared}))
        }
        (Method::GET, ["", "api", "agent", "tool-presets"]) => {
            let presets = crate::blocking::spawn(tools::presets).await;
            json_response(200, presets.unwrap_or_default())
        }
        // the workspaces whose configuration token lets Trame create bot apps
        (Method::GET, ["", "api", "agent", "slack", "config"]) => {
            slack::config::route(&native, &Method::GET, None, &body).await
        }
        (Method::PUT, ["", "api", "agent", "slack", "config"]) => {
            slack::config::route(&native, &Method::PUT, None, &body).await
        }
        (Method::DELETE, ["", "api", "agent", "slack", "config", team]) => {
            slack::config::route(&native, &Method::DELETE, Some(team), &body).await
        }
        (Method::GET, ["", "api", "agent", "models"]) => {
            match with_db(&native, known_models).await {
                Ok(known) => json_response(200, known),
                Err(_) => db_failed(),
            }
        }
        (Method::GET, ["", "api", "agent", "runs"]) => {
            let list: Vec<Value> = runs()
                .lock()
                .unwrap()
                .values()
                .map(|r| r.summary())
                .collect();
            json_response(200, Value::Array(list))
        }
        (Method::POST, ["", "api", "agent", "runs"]) => start(&native, &body).await,
        (Method::POST, ["", "api", "agent", "handoff"]) => from_terminal(&native, &body).await,
        (Method::GET, ["", "api", "agent", "runs", id]) => match get(id) {
            Some(run) => json_response(200, run.snapshot()),
            None => json_response(404, json!({"error":"no such run"})),
        },
        (Method::POST, ["", "api", "agent", "runs", id, "restart"]) => {
            let Some(run) = get(id) else {
                return json_response(404, json!({"error":"no such run"}));
            };
            match restart(&native.sync, &run).await {
                Ok(()) => json_response(200, json!({"ok":true})),
                Err(e) => json_response(409, e),
            }
        }
        (Method::POST, ["", "api", "agent", "runs", id, "handoff"]) => {
            to_terminal(&native, id).await
        }
        // `{on}`: this run takes the agent relay's incoming messages; one run at a time does
        (Method::POST, ["", "api", "agent", "runs", id, "relay"]) => {
            let Some(run) = get(id) else {
                return json_response(404, json!({"error":"no such run"}));
            };
            let on = body["on"] == true;
            if on {
                for other in runs()
                    .lock()
                    .unwrap()
                    .values()
                    .filter(|r| r.id != run.id && r.relay())
                {
                    other.set_relay(false);
                }
            }
            run.set_relay(on);
            save();
            json_response(200, json!({"on":on}))
        }
        // what a hook posts with: the run's inbox URL and its secret
        (Method::GET, ["", "api", "agent", "runs", id, "hook"]) => match get(id) {
            Some(run) => {
                let url = format!("http://127.0.0.1:{}/api/agent/runs/{id}/inbox", native.port);
                json_response(
                    200,
                    json!({"url":url,"token":run.hook_token(),"header":HOOK_HEADER}),
                )
            }
            None => json_response(404, json!({"error":"no such run"})),
        },
        (Method::DELETE, ["", "api", "agent", "runs", id]) => {
            // closed on its way out, it could go on there and be resumed here
            if let Some(to) = get(id).filter(|r| r.leaving()).and_then(|r| r.moving()) {
                return json_response(
                    409,
                    json!({"error":format!("this run is moving to {}: close it once it arrived", to.label)}),
                );
            }
            let removed = runs().lock().unwrap().remove(*id);
            match removed {
                Some(run) => {
                    run.stop();
                    save();
                    json_response(200, json!({"ok":true}))
                }
                None => json_response(404, json!({"error":"no such run"})),
            }
        }
        _ => json_response(404, json!({"error":"not found"})),
    }
}

/// Keeps the image in `req` for a prompt to the run `id`; read apart from the other routes for its size.
async fn hold_image(id: &str, req: Request<Body>) -> Response {
    let token = req.headers().get(TOKEN_HEADER);
    if token.and_then(|v| v.to_str().ok()) != Some(crate::pty::token()) {
        return json_response(401, json!({"error":"terminal token required"}));
    }
    let (kind, bytes) = match images::read(req).await {
        Ok(image) => image,
        Err((status, error)) => return json_response(status, json!({"error":error})),
    };
    match get(id) {
        Some(run) => json_response(201, json!({"id":run.hold_image(kind, &bytes)})),
        None => json_response(404, json!({"error":"no such run"})),
    }
}

/// Resumes a stopped or failed run on its conversation; the refusal is `{error, run?}`.
pub(crate) async fn restart(sync: &crate::sync::Sync, run: &Arc<Run>) -> Result<(), Value> {
    if let Some(taken) = (!run.running())
        .then(|| owner(run.provider, &run.session()))
        .flatten()
    {
        return Err(taken);
    }
    // a bot sandboxed since this run began restarts it sandboxed; a sandboxed run never bare
    if let (false, Some(bot)) = (run.sandboxed(), run.bot()) {
        let owned = bot.clone();
        if let Ok(Some(found)) = sync.db(move |db| bots::get(db, &owned)).await
            && found.sandbox
        {
            run.set_sandbox(Some(sandbox::Sandbox {
                root: sync.root.clone(),
                bot,
            }));
        }
    }
    run.restart().map_err(|e| json!({"error":e}))?;
    save();
    Ok(())
}

async fn send_peer(body: &Value) -> Response {
    let peer = body["peer"].as_str().unwrap_or_default();
    let text = body["text"].as_str().unwrap_or_default();
    if !relay::valid_peer(peer) || text.trim().is_empty() {
        return json_response(400, json!({"error":"a peer and message are required"}));
    }
    let message = match body["from"].as_str() {
        Some("tramecli") | None => text.to_owned(),
        Some(run) if exists(run) => format!("Message from Trame run {run}:\n\n{text}"),
        Some(_) => return json_response(400, json!({"error":"unknown sending run"})),
    };
    if message.len() > relay::MAX_MESSAGE_BYTES {
        return json_response(
            400,
            json!({"error":"relay messages including their sender must fit in 16 KiB"}),
        );
    }
    let Some(relay) = relay::locate() else {
        return json_response(503, json!({"error":"no agent relay is configured"}));
    };
    match relay.send(peer, &message).await {
        Ok(id) => json_response(200, json!({"id":id})),
        Err(error) => json_response(502, json!({"error":error})),
    }
}

/// Start or resume the selected provider in an existing directory.
async fn start(native: &Native, body: &Value) -> Response {
    let (provider, resume, launch) = match requested(body) {
        Ok(asked) => asked,
        Err(error) => return json_response(400, json!({"error":error})),
    };
    let Some(cwd) = body["cwd"]
        .as_str()
        .map(PathBuf::from)
        .filter(|p| p.is_absolute() && p.is_dir())
    else {
        return json_response(
            400,
            json!({"error":"cwd must be an existing absolute directory"}),
        );
    };
    if let Some(taken) = resume.as_deref().and_then(|s| owner(provider, s)) {
        return json_response(409, taken);
    }
    started(&start_run(&native.sync, provider, cwd, resume, launch, Asked::Here).await)
}

/// How long an agent may take to get ready, with a moved conversation to load too.
const ADOPT_LIMIT: Duration = Duration::from_mins(1);

fn started(run: &std::io::Result<Arc<Run>>) -> Response {
    match run {
        Ok(run) => json_response(201, run.summary()),
        Err(e) => json_response(
            500,
            json!({"error":format!("could not start the agent: {e}")}),
        ),
    }
}

/// What a start asks for: the agent, the conversation it resumes, and how it launches.
fn requested(body: &Value) -> Result<(Provider, Option<String>, Launch), &'static str> {
    let provider =
        Provider::parse(body["provider"].as_str().unwrap_or("claude")).ok_or("unknown provider")?;
    let resume = body["resume"].as_str().map(str::to_owned);
    if resume
        .as_deref()
        .is_some_and(|r| !provider.valid_session(r))
    {
        return Err("resume must be a session id");
    }
    let mode = body["mode"].as_str().map(str::to_owned);
    if let Some(m) = mode.as_deref() {
        let ok = match provider {
            Provider::Acp(_) => valid(m),
            _ => provider.modes() && MODES.contains(&m),
        };
        if !ok {
            return Err("unknown permission mode");
        }
    }
    let (model, effort) = (body["model"].as_str(), body["effort"].as_str());
    if model.into_iter().chain(effort).any(|v| !valid(v)) {
        return Err("unknown model or effort");
    }
    // an unknown account is refused rather than run on the default one
    let account = match body["account"].as_str() {
        None => None,
        Some(dir) => match crate::claude_accounts::find(dir) {
            Some(a) if provider == Provider::Claude => a.config_dir().map(Path::to_path_buf),
            _ => return Err("unknown Claude account"),
        },
    };
    let launch = Launch {
        mode: mode.or_else(|| default_mode(provider)),
        model: model.map(str::to_owned),
        effort: effort.map(str::to_owned),
        account,
        agy_mode: crate::settings::AgyLaunchMode::Default,
        instructions: None,
    };
    Ok((provider, resume, launch))
}

/// Who asked for a run: this machine, or another one of the user's, maybe in the sandbox.
enum Asked<'a> {
    Here,
    /// this machine, for the conversation that just left a terminal
    Leaving,
    From(&'a str, Option<sandbox::Sandbox>),
}

/// Starts the agent the machine `from` asked for in `cwd`, a folder `remote` already vetted.
/// The most agents other machines may have running here: agents can start agents.
const STARTED: usize = 30;

pub(crate) async fn start_for(
    sync: &crate::sync::Sync,
    from: &str,
    cwd: PathBuf,
    body: &Value,
    sandboxed: bool,
) -> Result<Arc<Run>, String> {
    if !enabled() {
        return Err("the agent view is off on that machine".to_owned());
    }
    let (provider, resume, launch) = requested(body)?;
    if resume.is_some() {
        return Err("a past conversation is resumed on its own machine".to_owned());
    }
    let theirs = |r: &&Arc<Run>| r.running() && r.started_from().is_some();
    if runs().lock().unwrap().values().filter(theirs).count() >= STARTED {
        return Err(format!(
            "{STARTED} agents started from other machines already run on that machine: stop some first"
        ));
    }
    let sandbox = sandboxed.then(|| sandbox::Sandbox {
        root: sync.root.clone(),
        bot: REMOTE_BOT.to_owned(),
    });
    if let Some(sandbox) = &sandbox {
        sandbox::check(sandbox, provider, launch.model.as_deref(), &cwd)?;
    }
    start_run(
        sync,
        provider,
        cwd,
        None,
        launch,
        Asked::From(from, sandbox),
    )
    .await
    .map_err(|e| format!("could not start the agent: {e}"))
}

/// The run the move `handoff` of the machine `from` already became here, if any.
pub(crate) fn adopted(from: &str, handoff: &str) -> Option<Arc<Run>> {
    let runs = runs().lock().unwrap();
    runs.values()
        .find(|r| {
            r.handoff().as_deref() == Some(handoff) && r.started_from().as_deref() == Some(from)
        })
        .cloned()
}

/// Goes on with a conversation another machine sent, its transcript and folder already in place.
/// Returns once the agent takes prompts; one that doesn't start is forgotten.
pub(crate) async fn adopt(
    sync: &crate::sync::Sync,
    from: &str,
    handoff: &str,
    cwd: PathBuf,
    session: &str,
    provider: &str,
    launch: &Value,
    note: String,
) -> Result<Arc<Run>, String> {
    // a mode this machine wouldn't start an agent in falls back to its default one
    let mode = launch["mode"]
        .as_str()
        .filter(|m| provider == "claude" && MODES.contains(m));
    let (provider, _, launch) = requested(
        &json!({"provider":provider,"resume":session,"mode":mode,"model":launch["model"],"effort":launch["effort"]}),
    )?;
    let run = start_run(
        sync,
        provider,
        cwd,
        Some(session.to_owned()),
        launch,
        Asked::From(from, None),
    )
    .await
    .map_err(|e| format!("could not start the agent: {e}"))?;
    run.set_handoff(Some(handoff));
    run.set_note(note);
    let run = ready(run).await?;
    // the run this conversation had here before it moved away, if it came back
    runs().lock().unwrap().retain(|id, r| {
        *id == run.id
            || r.session() != session
            || r.moving().is_none_or(|m| m.phase != run::Phase::Moved)
    });
    save();
    Ok(run)
}

/// `run` once it takes prompts; one whose agent fails first is forgotten.
pub(crate) async fn ready(run: Arc<Run>) -> Result<Arc<Run>, String> {
    let Err(error) = run.started(ADOPT_LIMIT).await else {
        return Ok(run);
    };
    run.stop_and_wait(Duration::from_secs(6)).await;
    runs().lock().unwrap().remove(&run.id);
    save();
    Err(format!("{} did not start: {error}", run.provider.label()))
}

/// Records the runs' states now, as a move must survive a restart of Trame.
pub(crate) fn record_runs() {
    save();
}

/// The installed agents another machine may start here; `refused` says why one can't.
pub(crate) fn offered(sandboxed: bool) -> Vec<Value> {
    if !enabled() {
        return Vec::new();
    }
    crate::pty::installed_agents()
        .into_iter()
        .filter_map(|a| {
            let name = a["agentProvider"]
                .as_str()
                .or_else(|| a["command"].as_str())?;
            let provider = Provider::parse(name)?;
            let refused = sandboxed
                .then(|| sandbox::ready(provider, REMOTE_BOT, None).err())
                .flatten()
                .map(|r| r.why);
            Some(json!({"provider":provider.name(),"label":a["label"],"account":a["account"],"refused":refused}))
        })
        .collect()
}

async fn start_run(
    sync: &crate::sync::Sync,
    provider: Provider,
    cwd: PathBuf,
    resume: Option<String>,
    mut launch: Launch,
    asked: Asked<'_>,
) -> std::io::Result<Arc<Run>> {
    // a conversation resumes on the account holding its transcript
    if provider == Provider::Claude
        && launch.account.is_none()
        && let Some(session) = &resume
    {
        launch.account = crate::claude_accounts::holding(session)
            .and_then(|a| a.config_dir().map(Path::to_path_buf));
    }
    if provider == Provider::Codex
        && let Some(session) = resume.clone()
    {
        let _ = sync
            .db(move |db| {
                crate::imports::ensure_codex_unarchived(db, &session);
                Ok(())
            })
            .await;
    }
    launch.agy_mode = if matches!(provider, Provider::Acp(p) if p.name == "agy") {
        crate::settings::agy_mode(&sync.root).for_start(matches!(asked, Asked::From(..)))
    } else {
        crate::settings::AgyLaunchMode::Default
    };
    let history = match &resume {
        Some(session) => history(sync, provider, session).await,
        None => Vec::new(),
    };
    let leaves = |s: &String| LEAVING.lock().unwrap().contains(s);
    if matches!(asked, Asked::Here) && resume.as_ref().is_some_and(leaves) {
        return Err(std::io::Error::other(LEAVES));
    }
    let (from, sandbox) = match asked {
        Asked::Here | Asked::Leaving => (None, None),
        Asked::From(from, sandbox) => (Some(from), sandbox),
    };
    // it may have begun to arrive while its history loaded
    if from.is_none()
        && let Some(session) = &resume
        && ARRIVING.lock().unwrap().contains(session)
    {
        return Err(std::io::Error::other(ARRIVES));
    }
    let run = launch_run(cwd, provider, resume, launch, history, sandbox)?;
    if from.is_some() {
        run.set_started_from(from);
        save();
    }
    Ok(run)
}

fn launch_run(
    cwd: PathBuf,
    provider: Provider,
    resume: Option<String>,
    launch: Launch,
    history: Vec<Value>,
    sandbox: Option<sandbox::Sandbox>,
) -> std::io::Result<Arc<Run>> {
    let id = uuid::Uuid::new_v4().simple().to_string();
    let run = Run::start(
        id.clone(),
        cwd,
        provider,
        resume,
        launch,
        None,
        history,
        sandbox,
    )?;
    runs().lock().unwrap().insert(id, run.clone());
    save();
    Ok(run)
}

/// Run `f` on a connection to this machine's database, off the async runtime.
async fn with_db<T: Send + 'static>(
    native: &Native,
    f: impl FnOnce(&mut Db) -> anyhow::Result<T> + Send + 'static,
) -> anyhow::Result<T> {
    let native = native.clone();
    crate::blocking::spawn(move || {
        let mut db = Db::connect(
            &native.root.join("socket"),
            &native.origin,
            Some(native.settings),
        )?;
        f(&mut db)
    })
    .await?
}

fn db_failed() -> Response {
    json_response(500, json!({"error":"the bots could not be read or saved"}))
}

/// The archiveable provider name of an agent-view run matching session or run `id`.
pub(crate) fn session_provider(id: &str) -> Option<&'static str> {
    runs()
        .lock()
        .unwrap()
        .values()
        .find(|r| r.session() == id || r.id == id)
        .map(|r| r.provider.name())
        .filter(|name| matches!(*name, "claude" | "codex" | "agy" | "vibe"))
}

/// Closes agent-view runs for session `id`: stopped or another session immediately, the caller's own once idle.
pub(crate) fn close_session(id: &str, is_self: bool) -> (usize, usize) {
    let matching: Vec<Arc<Run>> = runs()
        .lock()
        .unwrap()
        .values()
        .filter(|r| (r.session() == id || r.id == id) && !r.leaving())
        .cloned()
        .collect();
    let (mut closed, mut deferred) = (0, 0);
    for run in matching {
        if !run.running() || !is_self {
            if runs().lock().unwrap().remove(&run.id).is_some() {
                run.stop();
                closed += 1;
            }
        } else {
            deferred += 1;
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                let mut idle_ticks = 0u8;
                for _ in 0..600 {
                    if !run.running() {
                        if runs().lock().unwrap().remove(&run.id).is_some() {
                            save();
                        }
                        return;
                    }
                    if run.idle() && !run.asking() {
                        idle_ticks += 1;
                        if idle_ticks >= 2 {
                            if runs().lock().unwrap().remove(&run.id).is_some() {
                                run.stop();
                                save();
                            }
                            return;
                        }
                    } else {
                        idle_ticks = 0;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                }
            });
        }
    }
    if closed > 0 {
        save();
    }
    (closed, deferred)
}

/// A request under `/api/agent/bots/`: `rest` is the path after it, `raw` the body as sent.
struct BotRequest<'a> {
    method: &'a Method,
    rest: &'a [&'a str],
    app: bool,
    hook: Option<String>,
    headers: &'a HashMap<String, String>,
    body: &'a Value,
    query: &'a str,
    content_type: Option<&'a str>,
    raw: &'a [u8],
}

/// The integer query parameter `key`, clamped to `range`, else `default`.
fn query_int(query: &str, key: &str, default: i64, range: std::ops::RangeInclusive<i64>) -> i64 {
    query
        .split('&')
        .find_map(|kv| kv.strip_prefix(key)?.strip_prefix('=')?.parse::<i64>().ok())
        .map_or(default, |n| n.clamp(*range.start(), *range.end()))
}

/// `/api/agent/bots/...`: the app manages bots; a bot's hook, holding only that bot's secret, starts
/// its runs and nothing else.
async fn bot_route(native: &Native, req: BotRequest<'_>) -> Response {
    let BotRequest {
        method,
        rest,
        app,
        hook,
        headers,
        body,
        query,
        content_type,
        raw,
    } = req;
    let no_bot = || json_response(404, json!({"error":"no such bot"}));
    let refused = |r: bots::Refused| match r {
        bots::Refused::Missing => no_bot(),
        bots::Refused::Invalid(e) => json_response(400, json!({"error":e})),
        bots::Refused::Db(e) => {
            eprintln!("bots: {e:#}");
            db_failed()
        }
    };
    if let (&Method::POST, [id, "runs"]) = (method, rest) {
        let id = (*id).to_owned();
        let Ok(found) = with_db(native, move |db| bots::get(db, &id)).await else {
            return db_failed();
        };
        let Some(bot) = found else {
            return no_bot();
        };
        let hooked = hook
            .or_else(|| body["hook"].as_str().map(str::to_owned))
            .is_some_and(|h| h == bot.hook);
        if !app && !hooked {
            // what an unauthenticated caller sent is not kept
            bots::log(
                &bot.id,
                bots::Event {
                    source: "hook",
                    origin: "hook URL",
                    sender: "a hook",
                    decision: "rejected",
                    reason: Some("wrong or missing hook secret"),
                    ..Default::default()
                },
            );
            return json_response(
                401,
                json!({"error":"terminal token or this bot's hook token required"}),
            );
        }
        let label = body["from"]
            .as_str()
            .filter(|f| !f.trim().is_empty() && f.len() <= 120);
        let from = match (app, label) {
            (false, Some(label)) => format!("a hook ({label})"),
            (false, None) => "a hook".to_owned(),
            (true, label) => label.unwrap_or("Trame").to_owned(),
        };
        let text = body["text"].as_str().unwrap_or_default();
        let sender = if app { "app" } else { "hook" };
        let overrides = match start_overrides(&bot, app, body) {
            Ok(overrides) => overrides,
            Err((status, error)) => return json_response(status, json!({"error":error})),
        };
        let started = bots::start(&bot, &native.root, &from, text, sender, overrides);
        let event = bots::Event {
            source: sender,
            origin: if app { "Run now" } else { "hook URL" },
            sender: &from,
            said: text,
            ..Default::default()
        };
        bots::log(&bot.id, event.outcome(&started));
        return match started {
            Ok(run) => json_response(201, run.summary()),
            Err(e) => {
                let status = match e.as_str() {
                    "text required, up to 64 KiB" => 400,
                    "this bot already has as many runs as it may" => 429,
                    _ => 500,
                };
                json_response(status, json!({"error":e}))
            }
        };
    }
    if let (&Method::POST, [id, "webhooks", wid, "receive"]) = (method, rest) {
        let (bid, wid) = ((*id).to_owned(), (*wid).to_owned());
        let headers = headers.clone();
        let raw = raw.to_vec();
        let native_bg = native.clone();
        let Ok(outcome) = with_db(native, move |db| {
            let Some(bot) = bots::get(db, &bid)? else {
                return Ok(None);
            };
            let Some(wh) = webhook::get(db, &bot.id, &wid)? else {
                return Ok(None);
            };
            Ok(Some(webhook::receive(
                db, &native_bg, &bot, &wh, &headers, &raw, "local",
            )))
        })
        .await
        else {
            return db_failed();
        };
        let Some((status, payload)) = outcome else {
            return json_response(404, json!({"error":"no such webhook"}));
        };
        return json_response(status, payload);
    }
    if !app {
        return json_response(401, json!({"error":"terminal token required"}));
    }
    let body = body.clone();
    match (method, rest) {
        (&Method::GET, []) => {
            match with_db(native, |db| Ok((bots::list(db)?, bots::last_runs(db)?))).await {
                Ok((list, last)) => json_response(
                    200,
                    Value::Array(
                        list.iter()
                            .map(|b| {
                                let mut row = b.summary(&native.root, bot_counts(&b.id));
                                row["lastRunAt"] = last.get(&b.id).cloned().unwrap_or(Value::Null);
                                row
                            })
                            .collect(),
                    ),
                ),
                Err(_) => db_failed(),
            }
        }
        (&Method::POST, []) => {
            let root = native.root.clone();
            match with_db(native, move |db| Ok(bots::upsert(db, &root, None, &body))).await {
                Ok(Ok(bot)) => json_response(201, bot.summary(&native.root, bots::Load::default())),
                Ok(Err(r)) => refused(r),
                Err(_) => db_failed(),
            }
        }
        (&Method::PATCH, [id]) => {
            let id = (*id).to_owned();
            let root = native.root.clone();
            match with_db(native, move |db| {
                Ok(bots::upsert(db, &root, Some(&id), &body))
            })
            .await
            {
                Ok(Ok(bot)) => {
                    // its name or Slack switch may move its own app's listener
                    slack::own::reconcile().await;
                    json_response(200, bot.summary(&native.root, bot_counts(&bot.id)))
                }
                Ok(Err(r)) => refused(r),
                Err(_) => db_failed(),
            }
        }
        // its runs stay; they just no longer belong to a bot
        (&Method::DELETE, [id]) => {
            let owned = (*id).to_owned();
            match with_db(native, move |db| bots::remove(db, &owned)).await {
                Ok(true) => {
                    for run in runs().lock().unwrap().values() {
                        if run.bot().as_deref() == Some(*id) {
                            run.set_bot(None);
                        }
                    }
                    save();
                    tools::remember(id, Vec::new());
                    slack::own::reconcile().await;
                    funnel::wake();
                    json_response(200, json!({"ok":true}))
                }
                Ok(false) => no_bot(),
                Err(_) => db_failed(),
            }
        }
        // what a hook starts the bot's runs with: its URL and secret; POST makes a new secret
        (&(Method::GET | Method::POST), [id, "hook"]) => {
            let (owned, rotate) = ((*id).to_owned(), *method == Method::POST);
            let token = with_db(native, move |db| {
                if rotate {
                    bots::rotate_hook(db, &owned)
                } else {
                    Ok(bots::get(db, &owned)?.map(|b| b.hook))
                }
            })
            .await;
            match token {
                Ok(Some(token)) => {
                    let url = format!("http://127.0.0.1:{}/api/agent/bots/{id}/runs", native.port);
                    json_response(200, json!({"url":url,"token":token,"header":HOOK_HEADER}))
                }
                Ok(None) => no_bot(),
                Err(_) => db_failed(),
            }
        }
        (&(Method::GET | Method::PUT | Method::PATCH | Method::DELETE), [id, "slack"]) => {
            slack::own::route(native, method, id, &body).await
        }
        (&Method::POST, [id, "slack", "app"]) => slack::config::app(native, id, &body).await,
        (&Method::GET, [id, "blocked"]) => json_response(200, tools::blocked_view(id)),
        (&Method::GET, [id, "tools"]) => {
            let owned = (*id).to_owned();
            match with_db(native, move |db| Ok(tools::list(db, &owned))).await {
                Ok(Ok(list)) => json_response(200, Value::Array(list)),
                Ok(Err(r)) => refused(r),
                Err(_) => db_failed(),
            }
        }
        (&Method::PUT, [id, "tools", name]) => {
            let (owned, name) = ((*id).to_owned(), (*name).to_owned());
            match with_db(native, move |db| Ok(tools::save(db, &owned, &name, &body))).await {
                Ok(Ok(tool)) => json_response(200, tool),
                Ok(Err(r)) => refused(r),
                Err(_) => db_failed(),
            }
        }
        (&Method::POST, [id, "tools", name, "mint"]) => {
            let (owned, name) = ((*id).to_owned(), (*name).to_owned());
            match with_db(native, move |db| Ok(tools::mint(db, &owned, &name, &body))).await {
                Ok(Ok(tool)) => json_response(200, tool),
                Ok(Err(r)) => refused(r),
                Err(_) => db_failed(),
            }
        }
        (&Method::DELETE, [id, "tools", name]) => {
            let (owned, name) = ((*id).to_owned(), (*name).to_owned());
            match with_db(native, move |db| Ok(tools::remove(db, &owned, &name))).await {
                Ok(Ok(true)) => json_response(200, json!({"ok":true})),
                Ok(Ok(false)) => json_response(404, json!({"error":"no such tool"})),
                Ok(Err(r)) => refused(r),
                Err(_) => db_failed(),
            }
        }
        (&Method::GET, [id, "schedules"]) => {
            let owned = (*id).to_owned();
            match with_db(native, move |db| schedule::list(db, &owned)).await {
                Ok(list) => json_response(
                    200,
                    Value::Array(list.iter().map(schedule::Schedule::summary).collect()),
                ),
                Err(_) => db_failed(),
            }
        }
        (&Method::POST, [id, "schedules"]) => {
            let owned = (*id).to_owned();
            match with_db(native, move |db| {
                Ok(schedule::upsert(db, &owned, None, &body))
            })
            .await
            {
                Ok(Ok(s)) => json_response(201, s.summary()),
                Ok(Err(r)) => refused(r),
                Err(_) => db_failed(),
            }
        }
        (&Method::PATCH, [id, "schedules", sid]) => {
            let (bid, sid) = ((*id).to_owned(), (*sid).to_owned());
            match with_db(native, move |db| {
                Ok(schedule::upsert(db, &bid, Some(&sid), &body))
            })
            .await
            {
                Ok(Ok(s)) => json_response(200, s.summary()),
                Ok(Err(r)) => refused(r),
                Err(_) => db_failed(),
            }
        }
        (&Method::DELETE, [id, "schedules", sid]) => {
            let (bid, sid) = ((*id).to_owned(), (*sid).to_owned());
            match with_db(native, move |db| schedule::remove(db, &bid, &sid)).await {
                Ok(true) => json_response(200, json!({"ok":true})),
                Ok(false) => json_response(404, json!({"error":"no such schedule"})),
                Err(_) => db_failed(),
            }
        }
        (&Method::POST, [id, "schedules", sid, "run"]) => {
            let (bid, sid) = ((*id).to_owned(), (*sid).to_owned());
            let Ok(found) = with_db(native, move |db| {
                let Some(bot) = bots::get(db, &bid)? else {
                    return Ok(None);
                };
                let Some(s) = schedule::get(db, &bot.id, &sid)? else {
                    return Ok(None);
                };
                Ok(Some((bot, s)))
            })
            .await
            else {
                return db_failed();
            };
            let Some((bot, sched)) = found else {
                return json_response(404, json!({"error":"no such schedule"}));
            };
            match schedule::fire(native, &bot, &sched) {
                Ok(run) => json_response(201, run),
                Err(e) if e == "this bot already has as many runs as it may" => {
                    json_response(429, json!({"error":e}))
                }
                Err(e) => json_response(500, json!({"error":e})),
            }
        }
        (&Method::GET, [id, "webhooks"]) => {
            let owned = (*id).to_owned();
            let port = native.port;
            match with_db(native, move |db| webhook::list(db, &owned)).await {
                Ok(list) => json_response(
                    200,
                    Value::Array(list.iter().map(|w| w.summary(port)).collect()),
                ),
                Err(_) => db_failed(),
            }
        }
        (&Method::GET, [_id, "webhooks", "relay"]) => {
            json_response(200, webhook::relay_status(native))
        }
        (&Method::POST, [_id, "webhooks", "fetch"]) => {
            json_response(200, webhook::fetch_once(native).await)
        }
        (&Method::GET, [id, "webhooks", wid, "deliveries"]) => {
            let (bid, wid, limit) = (
                (*id).to_owned(),
                (*wid).to_owned(),
                query_int(query, "limit", 30, 1..=100),
            );
            match with_db(native, move |db| {
                flush(Duration::from_secs(2));
                webhook::deliveries(db, &bid, &wid, limit)
            })
            .await
            {
                Ok(Some(list)) => json_response(200, Value::Array(list)),
                Ok(None) => json_response(404, json!({"error":"no such webhook"})),
                Err(_) => db_failed(),
            }
        }
        (&Method::POST, [id, "webhooks"]) => {
            let owned = (*id).to_owned();
            let root = native.root.clone();
            let port = native.port;
            match with_db(native, move |db| {
                Ok(webhook::upsert(db, &root, &owned, None, &body))
            })
            .await
            {
                Ok(Ok(wh)) => json_response(201, wh.summary(port)),
                Ok(Err(r)) => refused(r),
                Err(_) => db_failed(),
            }
        }
        (&Method::PATCH, [id, "webhooks", wid]) => {
            let (bid, wid) = ((*id).to_owned(), (*wid).to_owned());
            let root = native.root.clone();
            let port = native.port;
            match with_db(native, move |db| {
                Ok(webhook::upsert(db, &root, &bid, Some(&wid), &body))
            })
            .await
            {
                Ok(Ok(wh)) => json_response(200, wh.summary(port)),
                Ok(Err(r)) => refused(r),
                Err(_) => db_failed(),
            }
        }
        (&Method::DELETE, [id, "webhooks", wid]) => {
            let (bid, wid) = ((*id).to_owned(), (*wid).to_owned());
            let root = native.root.clone();
            match with_db(native, move |db| webhook::remove(db, &root, &bid, &wid)).await {
                Ok(Some(wh)) => {
                    if let Some(relay_id) = wh.hub_relay_id.as_deref() {
                        let _ = webhook::revoke_hub_relay(native, relay_id).await;
                    }
                    funnel::wake();
                    json_response(200, json!({"ok":true}))
                }
                Ok(None) => json_response(404, json!({"error":"no such webhook"})),
                Err(_) => db_failed(),
            }
        }
        (&(Method::GET | Method::POST), [id, "webhooks", wid, "secret"]) => {
            let (bid, wid, rotate) = ((*id).to_owned(), (*wid).to_owned(), *method == Method::POST);
            let root = native.root.clone();
            match with_db(native, move |db| {
                webhook::secret(db, &root, &bid, &wid, rotate)
            })
            .await
            {
                Ok(Some(secret)) => json_response(200, json!({"secret":secret})),
                Ok(None) => json_response(404, json!({"error":"no such webhook"})),
                Err(_) => db_failed(),
            }
        }
        (&Method::POST, [id, "webhooks", wid, "hub"]) => {
            let (bid, wid) = ((*id).to_owned(), (*wid).to_owned());
            let exists = with_db(native, {
                let (bid, wid) = (bid.clone(), wid.clone());
                move |db| webhook::get(db, &bid, &wid)
            })
            .await;
            let Ok(Some(prev)) = exists else {
                return json_response(404, json!({"error":"no such webhook"}));
            };
            if let Some(old_id) = prev.hub_relay_id.as_deref() {
                let _ = webhook::revoke_hub_relay(native, old_id).await;
            }
            match webhook::enable_hub_relay(native, &bid, &wid).await {
                Ok((relay_id, hub_url)) => {
                    let port = native.port;
                    match with_db(native, move |db| {
                        webhook::set_hub_relay(db, &bid, &wid, Some(&relay_id), Some(&hub_url))
                    })
                    .await
                    {
                        Ok(Some(wh)) => json_response(200, wh.summary(port)),
                        Ok(None) => json_response(404, json!({"error":"no such webhook"})),
                        Err(_) => db_failed(),
                    }
                }
                Err(e) => json_response(502, json!({"error":e.to_string()})),
            }
        }
        (&Method::DELETE, [id, "webhooks", wid, "hub"]) => {
            let (bid, wid) = ((*id).to_owned(), (*wid).to_owned());
            let prev = with_db(native, {
                let (bid, wid) = (bid.clone(), wid.clone());
                move |db| webhook::get(db, &bid, &wid)
            })
            .await;
            if let Ok(Some(wh)) = prev
                && let Some(relay_id) = wh.hub_relay_id.as_deref()
            {
                let _ = webhook::revoke_hub_relay(native, relay_id).await;
            }
            let port = native.port;
            match with_db(native, move |db| {
                webhook::set_hub_relay(db, &bid, &wid, None, None)
            })
            .await
            {
                Ok(Some(wh)) => json_response(200, wh.summary(port)),
                Ok(None) => json_response(404, json!({"error":"no such webhook"})),
                Err(_) => db_failed(),
            }
        }
        (&(Method::POST | Method::DELETE), [id, "webhooks", wid, "funnel"]) => {
            let (bid, wid, on) = ((*id).to_owned(), (*wid).to_owned(), *method == Method::POST);
            let port = native.port;
            match with_db(native, move |db| webhook::set_funnel(db, &bid, &wid, on)).await {
                Ok(Some(wh)) => {
                    if on {
                        funnel::opened().await;
                    } else {
                        funnel::wake();
                    }
                    json_response(200, wh.summary(port))
                }
                Ok(None) => json_response(404, json!({"error":"no such webhook"})),
                Err(_) => db_failed(),
            }
        }
        (&Method::GET, ["activity"]) => {
            let days = query_int(query, "days", 28, 1..=90);
            match with_db(native, move |db| bots::stats(db, None, days)).await {
                Ok(list) => json_response(200, Value::Array(list)),
                Err(_) => db_failed(),
            }
        }
        (&Method::GET, [id, "runs"]) => {
            let (owned, limit) = ((*id).to_owned(), query_int(query, "limit", 50, 1..=200));
            let read = with_db(native, move |db| {
                // what the writer still holds belongs in the list
                flush(Duration::from_secs(2));
                if bots::get(db, &owned)?.is_none() {
                    return Ok(None);
                }
                bots::history(db, &owned, limit).map(Some)
            })
            .await;
            match read {
                Ok(Some(mut list)) => {
                    for row in &mut list {
                        let run = row["id"].as_str().and_then(get).filter(|r| r.running());
                        let waiting = run.as_ref().is_some_and(|r| r.asking());
                        row["live"] = json!(run.is_some());
                        row["needsYou"] = json!(waiting);
                    }
                    json_response(200, Value::Array(list))
                }
                Ok(None) => no_bot(),
                Err(_) => db_failed(),
            }
        }
        (&Method::GET, [id, "incoming"]) => {
            let (owned, limit) = ((*id).to_owned(), query_int(query, "limit", 100, 1..=500));
            let read = with_db(native, move |db| {
                flush(Duration::from_secs(2));
                if bots::get(db, &owned)?.is_none() {
                    return Ok(None);
                }
                bots::incoming(db, &owned, limit).map(Some)
            })
            .await;
            match read {
                Ok(Some(mut list)) => {
                    for row in &mut list {
                        let run = row["runId"].as_str().and_then(get).filter(|r| r.running());
                        let waiting = run.as_ref().is_some_and(|r| r.asking());
                        row["live"] = json!(run.is_some());
                        row["needsYou"] = json!(waiting);
                    }
                    json_response(200, Value::Array(list))
                }
                Ok(None) => no_bot(),
                Err(_) => db_failed(),
            }
        }
        (&Method::GET, [id, "stats"]) => {
            let (owned, days) = ((*id).to_owned(), query_int(query, "days", 30, 1..=90));
            let read = with_db(native, move |db| {
                flush(Duration::from_secs(2));
                if !bots::valid_id(&owned) {
                    return Ok(Vec::new());
                }
                bots::stats(db, Some(&owned), days)
            })
            .await;
            match read {
                Ok(mut list) if !list.is_empty() => {
                    let mut stats = list.swap_remove(0);
                    if let Some(o) = stats.as_object_mut() {
                        o.remove("bot");
                    }
                    json_response(200, stats)
                }
                Ok(_) => no_bot(),
                Err(_) => db_failed(),
            }
        }
        (&Method::PUT, [id, "image"]) => {
            let declared = content_type
                .and_then(|c| c.split(';').next())
                .map(str::trim)
                .unwrap_or_default();
            if !["image/png", "image/jpeg", "image/webp"].contains(&declared) {
                return json_response(415, json!({"error":"an image is a PNG, JPEG or WebP"}));
            }
            if raw.len() > bots::MAX_IMAGE {
                return json_response(413, json!({"error":"an image is up to 256 KiB"}));
            }
            let Some(kind) = bots::image_type(raw).filter(|k| *k == declared) else {
                return json_response(
                    415,
                    json!({"error":"the bytes are not the image type they claim"}),
                );
            };
            let (owned, bytes) = ((*id).to_owned(), raw.to_vec());
            match with_db(native, move |db| bots::set_image(db, &owned, kind, &bytes)).await {
                Ok(true) => json_response(200, json!({"ok":true})),
                Ok(false) => no_bot(),
                Err(_) => db_failed(),
            }
        }
        (&Method::GET, [id, "image"]) => {
            let owned = (*id).to_owned();
            match with_db(native, move |db| bots::image(db, &owned)).await {
                Ok(Some((kind, bytes))) => Response::builder()
                    .header("content-type", kind)
                    .header("cache-control", "no-cache")
                    .body(Body::from(bytes))
                    .unwrap_or_else(|_| db_failed()),
                Ok(None) => json_response(404, json!({"error":"no image"})),
                Err(_) => db_failed(),
            }
        }
        (&Method::DELETE, [id, "image"]) => {
            let owned = (*id).to_owned();
            match with_db(native, move |db| bots::remove_image(db, &owned)).await {
                Ok(true) => json_response(200, json!({"ok":true})),
                Ok(false) => no_bot(),
                Err(_) => db_failed(),
            }
        }
        _ => json_response(404, json!({"error":"not found"})),
    }
}

/// A start's `{cwd?, agent?, mode?}`: only the app picks the folder; a mode is Claude's alone.
fn start_overrides(
    bot: &bots::Bot,
    app: bool,
    body: &Value,
) -> Result<bots::Overrides, (u16, &'static str)> {
    let given = |k: &str| body.get(k).filter(|v| !v.is_null() && *v != "");
    let bad = |e: &'static str| (400, e);
    let cwd = match given("cwd") {
        None => None,
        Some(_) if !app => return Err((403, "a hook can't choose the folder")),
        Some(v) => Some(
            v.as_str()
                .map(PathBuf::from)
                .filter(|p| p.is_absolute() && p.is_dir())
                .ok_or_else(|| bad("cwd must be an existing absolute directory"))?,
        ),
    };
    let provider = match given("agent") {
        None => None,
        Some(v) => Some(
            v.as_str()
                .and_then(bots::provider)
                .ok_or_else(|| bad("unknown agent"))?,
        ),
    };
    let mode = match given("mode") {
        None => None,
        Some(_) if provider.unwrap_or(bot.provider) == Provider::Codex => {
            return Err(bad("Codex has no permission modes"));
        }
        Some(_) if !provider.unwrap_or(bot.provider).modes() => {
            return Err(bad("this agent has no permission modes"));
        }
        Some(v) => Some(
            v.as_str()
                .filter(|m| MODES.contains(m))
                .ok_or_else(|| bad("unknown permission mode"))?
                .to_owned(),
        ),
    };
    Ok(bots::Overrides {
        cwd,
        provider,
        mode,
        ..Default::default()
    })
}

/// Bot `id`'s runs still running, and those of them mid-turn (working or waiting on you).
fn bot_counts(id: &str) -> bots::Load {
    let runs = runs().lock().unwrap();
    let mine: Vec<_> = runs
        .values()
        .filter(|r| r.running() && r.bot().as_deref() == Some(id))
        .collect();
    bots::Load {
        live: mine.len(),
        working: mine.iter().filter(|r| !r.idle()).count(),
        waiting: mine.iter().filter(|r| r.asking()).count(),
    }
}

fn bot_live(id: &str) -> Vec<Arc<Run>> {
    let runs = runs().lock().unwrap();
    runs.values()
        .filter(|r| r.running() && r.bot().as_deref() == Some(id))
        .cloned()
        .collect()
}

/// Whether bot `id` may start a run under `cap`: it has fewer, or a spare one to stop for it.
fn bot_room(id: &str, cap: usize) -> bool {
    let live = bot_live(id);
    live.len() < cap || live.iter().any(|r| r.spare_since().is_some())
}

/// Stop bot `id`'s longest-idle spare runs until `cap` are left; false if too many are in use.
fn bot_trim(id: &str, cap: usize) -> bool {
    loop {
        let live = bot_live(id);
        if live.len() <= cap {
            return true;
        }
        let spare = live
            .iter()
            .filter_map(|r| Some((r.spare_since()?, r)))
            .min_by_key(|(since, _)| *since);
        let Some((_, run)) = spare else {
            return false;
        };
        run.stop_if_spare();
    }
}

/// This device's Agent View runs, for the other devices.
pub(crate) fn fleet_snapshot() -> Vec<Value> {
    // a run that moved shows once, on the machine it moved to
    let moved = |r: &Run| r.moving().is_some_and(|m| m.phase == run::Phase::Moved);
    let runs = runs().lock().unwrap();
    runs.values()
        .filter(|r| !moved(r))
        .map(|r| r.fleet())
        .collect()
}

pub(crate) fn exists(id: &str) -> bool {
    get(id).is_some()
}

#[allow(unsafe_code, reason = "signal 0 only checks that the pid exists")]
fn alive(pid: u32) -> bool {
    i32::try_from(pid).is_ok_and(|p| unsafe { libc::kill(p, 0) } == 0)
}

fn default_mode(provider: Provider) -> Option<String> {
    match provider {
        Provider::Claude => Some("auto".to_owned()),
        Provider::Acp(p) if p.name == "agy" => Some("auto".to_owned()),
        _ => None,
    }
}

/// The shells and conversations leaving a terminal now: nothing else may take them meanwhile.
static LEAVING: Mutex<std::collections::BTreeSet<String>> =
    Mutex::new(std::collections::BTreeSet::new());
const LEAVES: &str = "this conversation is leaving its terminal";

/// Keeps what it claimed in `LEAVING` until dropped.
struct Leaving(Vec<String>);

impl Leaving {
    fn claim(&mut self, key: &str) -> bool {
        let new = LEAVING.lock().unwrap().insert(key.to_owned());
        if new {
            self.0.push(key.to_owned());
        }
        new
    }
}

impl Drop for Leaving {
    fn drop(&mut self) {
        let mut leaving = LEAVING.lock().unwrap();
        for key in &self.0 {
            leaving.remove(key);
        }
    }
}

/// Why the agent of a shell can't be interrupted now, if so.
fn occupied(label: &str, agent: &crate::pty::ShellAgent) -> Option<String> {
    match agent.idle {
        None => Some(format!(
            "nothing tells whether {label} is working in that shell: end it there first"
        )),
        Some(false) => Some(format!(
            "{label} is working or waiting in that shell: let it finish first"
        )),
        Some(true) => agent.draft.then(|| {
            "that shell holds unsent text: send it or clear it with Ctrl+C first".to_owned()
        }),
    }
}

/// The agent of the shell `term`, holding conversation `session` if one is named, when it may leave now; else the
/// status and why not.
pub(crate) async fn leaving_shell(
    term: &str,
    session: Option<&str>,
) -> Result<(Provider, crate::pty::ShellAgent), (u16, String)> {
    let Some(agent) = crate::pty::agent_in_shell(term, session).await else {
        return Err((404, "no agent that can leave it runs in that shell".into()));
    };
    let Some(provider) = Provider::parse(agent.agent) else {
        return Err((409, "unsupported agent for handoff".into()));
    };
    let label = provider.label();
    let why = if !agent.front {
        format!("{label} is behind another program in that shell: bring it back to the front first")
    } else if provider == Provider::Codex && agent.id.is_none() {
        // it names a conversation at its first message: before that, a run would start another one
        "Codex has not said which conversation it is in: send it a message there first, or update it"
            .into()
    } else if !agent.same {
        "another conversation runs in that shell now: look at it again".into()
    } else if agent.twice {
        "this conversation is also open in another terminal: close it there first".into()
    } else if let Some(why) = occupied(label, &agent) {
        why
    } else if let Some(id) = &agent.id
        && in_agent_view(provider, id).is_some()
    {
        OPEN.into()
    } else {
        return Ok((provider, agent));
    };
    Err((409, why))
}

/// `{term, session?, cwd?, mode?, wait?}`: move the idle Claude, Codex or Gemini (`agy`) conversation of a Trame
/// shell into the agent view. The CLI exits first (Ctrl+C, as a user would), then the same conversation resumes in
/// its folder. `session` and `cwd` are what the user saw: anything else there now stays. `wait` answers once the run
/// takes prompts.
async fn from_terminal(native: &Native, body: &Value) -> Response {
    let refuse = |status: u16, error: &str| json_response(status, json!({"error":error}));
    let Some(term) = body["term"].as_str() else {
        return refuse(400, "term required");
    };
    // claimed first, then looked at: a second request finds the shell as the first one leaves it
    let mut leaving = Leaving(Vec::new());
    if !leaving.claim(term) {
        return refuse(409, LEAVES);
    }
    let (provider, agent) = match leaving_shell(term, body["session"].as_str()).await {
        Ok(found) => found,
        Err((status, error)) => return refuse(status, &error),
    };
    let mode = body["mode"].as_str().map(str::to_owned);
    if let Some(m) = mode.as_deref() {
        let ok = match provider {
            Provider::Acp(_) => valid(m),
            _ => provider.modes() && MODES.contains(&m),
        };
        if !ok {
            return refuse(400, "unknown permission mode");
        }
    }
    if body["cwd"].is_string() && body["cwd"].as_str() != agent.cwd.as_deref() {
        return refuse(
            409,
            "the agent works in another folder now: look again at what moves",
        );
    }
    let Some(cwd) = agent.cwd.map(PathBuf::from).filter(|p| p.is_dir()) else {
        return refuse(409, "the conversation's folder is gone");
    };
    if let Some(id) = agent.id.as_deref() {
        if !leaving.claim(id) {
            return refuse(409, LEAVES);
        }
        // one that opened it before the claim
        if in_agent_view(provider, id).is_some() {
            return refuse(409, OPEN);
        }
    }
    let label = provider.label();
    // held: the agent's clean exit closes its shell, and a failed start resumes it in one like it
    let shell = crate::pty::get(term);
    for _ in 0..4 {
        // looked at each time: it may be gone, or the user may have sent it something meanwhile
        let now = crate::pty::agent_in_shell(term, agent.id.as_deref()).await;
        let Some(now) = now.filter(|now| now.pid == agent.pid && now.front) else {
            break;
        };
        if let Some(why) = occupied(label, &now) {
            return refuse(409, &why);
        }
        crate::pty::type_into(term, b"\x03");
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while alive(agent.pid) {
        if tokio::time::Instant::now() > deadline {
            return refuse(409, &format!("{label} didn't exit in that shell"));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let resume = agent
        .id
        .as_deref()
        .filter(|id| provider.valid_session(id))
        .map(str::to_owned);
    let launch = Launch {
        mode: mode.or_else(|| default_mode(provider)),
        account: agent.account.clone(),
        ..Launch::default()
    };
    let started = start_run(
        &native.sync,
        provider,
        cwd.clone(),
        resume.clone(),
        launch,
        Asked::Leaving,
    )
    .await
    .map_err(|e| format!("could not start the agent: {e}"));
    let run = match started {
        Ok(run) if body["wait"] == true => ready(run).await,
        started => started,
    };
    let error = match run {
        Ok(run) => return json_response(201, run.summary()),
        Err(error) => error,
    };
    // the CLI has left the shell: resume the conversation there rather than lose it
    let cmd = match resume.as_deref() {
        Some(id) => provider.resume_command(id, agent.account.as_deref()),
        None => Some(agent.agent.to_owned()),
    };
    let (Some(cmd), Some(shell)) = (cmd, shell) else {
        return refuse(500, &error);
    };
    let cmd = crate::settings::agy_command(&native.root, &cmd);
    if let Err(e) = shell.type_or_reopen(&cwd.to_string_lossy(), &cmd) {
        eprintln!("agent view: could not resume {label} in a shell: {e:#}");
    } else if let Some(id) = resume.as_deref()
        && resumed_in_shell(id).await
    {
        return refuse(500, &format!("{error}. It was resumed in a terminal"));
    }
    refuse(
        500,
        &format!("{error}. To go on with it, run this in its folder: {cmd}"),
    )
}

/// Whether conversation `id` shows up in a terminal soon.
async fn resumed_in_shell(id: &str) -> bool {
    for _ in 0..50 {
        if crate::pty::session_agent_kind(id).await.is_some() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    false
}

/// Move an idle run back to a Trame shell: stop it, then resume the same conversation there.
async fn to_terminal(native: &Native, id: &str) -> Response {
    let Some(run) = get(id) else {
        return json_response(404, json!({"error":"no such run"}));
    };
    // the terminal would resume it bare, in a folder and with settings the sandboxed agent wrote
    if run.sandboxed() {
        return json_response(
            409,
            json!({"error":"a sandboxed run stays in its sandbox: start a terminal session instead"}),
        );
    }
    if run.running() && !run.idle() {
        return json_response(
            409,
            json!({"error":"the agent is working or waiting on you: finish that first"}),
        );
    }
    if let Some(to) = run.moving().filter(|_| run.away()) {
        return json_response(
            409,
            json!({"error":format!("this run went to {}: resume it here first", to.label)}),
        );
    }
    let Some(command) = run.terminal_command() else {
        return json_response(
            409,
            json!({"error":"terminal resume is unavailable for this session"}),
        );
    };
    let command = crate::settings::agy_command(&native.root, &command);
    if run.running() && !run.stop_and_wait(Duration::from_secs(6)).await {
        return json_response(409, json!({"error":"the agent didn't stop"}));
    }
    let cwd = run.cwd.display().to_string();
    let title = run.provider.label();
    match crate::blocking::spawn(move || {
        crate::pty::spawn(None, &cwd, Some(&command), title, None, None)
    })
    .await
    {
        Ok(Ok(term)) => {
            runs().lock().unwrap().remove(id);
            save();
            json_response(200, json!({"term":term.summary()["id"]}))
        }
        _ => json_response(500, json!({"error":"could not open a terminal"})),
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

async fn send_json(ws: &mut WebSocket, value: &Value) -> bool {
    ws.send(Message::Text(value.to_string().into()))
        .await
        .is_ok()
}

/// One client: `{type:"attach",token,epoch?,afterSeq?,role}` first; then `{type:"command"}` in and
/// `{type:"reply"}`, events, snapshots and lease changes out.
async fn session(mut ws: WebSocket, id: String) {
    let first = tokio::time::timeout(Duration::from_secs(5), ws.recv()).await;
    let hello = match first {
        Ok(Some(Ok(Message::Text(text)))) => serde_json::from_str::<Value>(&text).ok(),
        _ => None,
    };
    let Some(hello) = hello.filter(|a| a["type"] == "attach" && a["token"] == crate::pty::token())
    else {
        return close(&mut ws, CLOSE_AUTH, "unauthorized").await;
    };
    let Some(run) = get(&id) else {
        return close(&mut ws, CLOSE_GONE, "no such run").await;
    };
    let attached = run.attach(
        hello["epoch"].as_str(),
        hello["afterSeq"].as_u64(),
        if hello["role"] == "writer" {
            Claim::Take
        } else {
            Claim::Watch
        },
        None,
    );
    let lease = attached.lease;
    follow(&mut ws, &id, &run, attached).await;
    run.release(lease);
}

async fn follow(ws: &mut WebSocket, id: &str, run: &Arc<Run>, attached: run::Attached) {
    let mut lease = attached.lease;
    let mut rx = attached.rx;
    let hello = json!({"type":"attached","runId":id,"lease":lease,"writer":attached.writer,"writerOn":attached.writer_on});
    if !send_json(ws, &hello).await {
        return;
    }
    for frame in &attached.first {
        if !send_json(ws, frame).await {
            return;
        }
    }
    loop {
        tokio::select! {
            event = run.next_event(&mut rx) => {
                let Some(event) = event else { return };
                if let Some(writer) = event["writer"].as_u64() {
                    if writer != lease {
                        lease = 0;
                    }
                }
                if !send_json(ws, &event).await {
                    return;
                }
            },
            message = ws.recv() => match message {
                Some(Ok(Message::Text(text))) => {
                    let msg = serde_json::from_str::<Value>(&text).unwrap_or(Value::Null);
                    if msg["type"] != "command" {
                        continue;
                    }
                    let reply = match run.command(lease, &msg) {
                        Ok(()) => json!({"type":"reply","commandId":msg["commandId"],"accepted":true}),
                        Err(reason) => json!({"type":"reply","commandId":msg["commandId"],"accepted":false,"reason":reason}),
                    };
                    if !send_json(ws, &reply).await {
                        return;
                    }
                }
                Some(Ok(Message::Close(_)) | Err(_)) | None => return,
                Some(Ok(_)) => {}
            },
        }
    }
}
