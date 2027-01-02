use crate::{
    auth::{self, Caller},
    bots,
    comment_links::{self, Gate, Limiter},
    handoffs::{self, Handoffs},
    links::Bundle,
    realtime::{self, Realtime},
    sync, usage,
};
use anyhow::Result;
use axum::{
    Json, Router,
    body::{Body, Bytes, to_bytes},
    extract::{Form, FromRequestParts as _, Path, Query, State, ws::WebSocketUpgrade},
    http::{HeaderMap, Method, Request, StatusCode, request::Parts},
    response::{IntoResponse, Response},
    routing::{any, get, post},
};
use postgres::{Client, Config, NoTls};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::Semaphore;
use trame_local::{artifacts, db::Db, routes, udb::formula::Executor};

pub(crate) struct Hub {
    database: Config,
    idle: Mutex<Vec<Client>>,
    slots: Arc<Semaphore>,
    formula: Executor,
    pub(crate) realtime: Realtime,
    links: Option<Bundle>,
    limiter: Limiter,
    pub(crate) handoffs: Handoffs,
}

impl Hub {
    /// A hub on one connection pool; `links` is the built link viewer, if any.
    pub(crate) fn new(
        database: Config,
        client: Client,
        formula: Executor,
        links: Option<Bundle>,
        limits: &[(usize, Duration)],
    ) -> Arc<Self> {
        Arc::new(Self {
            database,
            idle: Mutex::new(vec![client]),
            slots: Arc::new(Semaphore::new(4)),
            formula,
            realtime: Realtime::new(),
            links,
            limiter: Limiter::new(limits),
            handoffs: Handoffs::default(),
        })
    }
}

type Reply = (u16, Value);

/// The member API, and the public link listener's router (`/l/*`).
pub(crate) fn routers(hub: &Arc<Hub>) -> (Router, Router) {
    let links = Router::new()
        .route("/l/a/{token}", get(shared_artifact).post(unlock_artifact))
        .route("/l/assets/{*path}", get(asset))
        .route("/l/c/{*rest}", any(comment_link))
        .route("/l/w/{token}", post(webhook_receive))
        .route("/l/{token}", get(link_page))
        .route("/l/{token}/p/{page}", get(link_page))
        .fallback(async || (StatusCode::NOT_FOUND, "not found"))
        .with_state(Arc::clone(hub));
    let api = Router::new()
        .route(
            "/health",
            get(async || Json(json!({"ok":true,"protocol":trame_protocol::registry().version}))),
        )
        .route("/sync", post(sync_route))
        .route("/api/bot-sync", post(bot_sync_route))
        .route("/usage", get(usage_route).put(usage_route))
        .route("/ws", get(ws))
        .route("/api/handoffs", post(handoff_put))
        .route(
            "/api/handoffs/{id}",
            get(handoff_get).delete(handoff_delete),
        )
        .route("/api/{*path}", any(api))
        .route("/api", any(api))
        .route("/api/", any(api))
        .with_state(Arc::clone(hub));
    (api, links)
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    headers
        .get("authorization")?
        .to_str()
        .ok()?
        .strip_prefix("Bearer ")
        .filter(|s| !s.is_empty())
}

fn header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

fn error(status: u16, message: &str) -> Reply {
    (status, json!({"error":message}))
}

fn respond((status, body): Reply) -> Response {
    let status = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    (status, Json(body)).into_response()
}

fn respond_with(reply: Reply, headers: &[(&'static str, String)]) -> Response {
    let mut response = respond(reply);
    for (name, value) in headers {
        if let Ok(value) = value.parse() {
            response.headers_mut().insert(*name, value);
        }
    }
    response
}

#[expect(clippy::print_stderr, reason = "stderr is the container log")]
fn failed(e: &anyhow::Error) -> Reply {
    eprintln!("hub: {e:#}");
    error(500, &e.to_string())
}

/// A 500 for anonymous callers: the detail goes to the log only.
#[expect(clippy::print_stderr, reason = "stderr is the container log")]
fn failed_public(e: &anyhow::Error) -> Reply {
    eprintln!("hub: {e:#}");
    error(500, "internal error")
}

const API_BODY_LIMIT: usize = 128 * 1024 * 1024;
const PUBLIC_BODY_LIMIT: usize = 64 * 1024;

/// Reads a request body of at most `limit` bytes before any database slot is taken.
async fn read_body(body: Body, limit: usize) -> Result<Bytes, Reply> {
    read_body_within(body, limit, Duration::from_secs(30)).await
}

async fn read_body_within(body: Body, limit: usize, within: Duration) -> Result<Bytes, Reply> {
    tokio::time::timeout(within, to_bytes(body, limit))
        .await
        .map_err(|_| error(408, "request body timed out"))?
        .map_err(|_| error(413, "request body unavailable or too large"))
}

/// A body read like Hono's `c.req.json().catch(() => null)`.
fn json_or_null(bytes: &[u8]) -> Value {
    serde_json::from_slice(bytes).unwrap_or(Value::Null)
}

fn protocol_mismatch(headers: &HeaderMap) -> Option<Reply> {
    let version = trame_protocol::registry().version;
    let protocol = header(headers, "x-trame-protocol").unwrap_or("none");
    (protocol != version.to_string()).then(|| {
        error(
            400,
            &format!("protocol mismatch: server speaks {version}, client sent {protocol}"),
        )
    })
}

/// An /api body parsed before the slot was taken; its error answers only once the caller is known.
enum Payload {
    Core(Result<Value, Reply>),
    Link(comment_links::Route, Result<Value, Reply>),
}

fn dispatch(db: &mut Db, token: &str, request: &Parts, body: Payload) -> Result<Reply> {
    let Some(caller) = auth::lookup(&mut db.client, token)? else {
        return Ok(error(401, "invalid or missing token"));
    };
    let core_body = match body {
        // comment links take any bound device, at any protocol version
        Payload::Link(route, body) => {
            return match body {
                Ok(body) => comment_links::api(db, &caller, &route, &body),
                Err(reply) => Ok(reply),
            };
        }
        Payload::Core(body) => body,
    };
    if let Some(reply) = protocol_mismatch(&request.headers) {
        return Ok(reply);
    }
    let Some(member) = caller.member else {
        return Ok(error(403, "the hub /api is for members only"));
    };
    let body = match core_body {
        Ok(body) => body,
        Err(reply) => return Ok(reply),
    };
    let path = request.uri.path();
    let method = request.method.as_str();
    db.origin = caller.node;
    if !matches!(method, "GET" | "HEAD") {
        crate::sync::serialize_writes(db)?;
    }
    db.client.query_one(
        "SELECT set_config('trame.source','api',true), set_config('trame.actor',$1,true)",
        &[&member],
    )?;
    if let Some(reply) = trame_local::artifact_links::api(db, method, path, &member, &body)? {
        return Ok(reply);
    }
    let node = db.origin.clone();
    if let Some(reply) = crate::webhooks::api(db, method, path, &node, &member, &body)? {
        return Ok(reply);
    }
    // the fleet is per user: a device only ever sees its own user's other devices
    if path == "/api/fleet" {
        return Ok(match method {
            "POST" => (200, trame_local::fleet::push(&db.origin, &member, &body)),
            _ => error(405, "method not allowed"),
        });
    }
    routes::hub_handle(db, method, path, request.uri.query().unwrap_or(""), &body)
}

/// Runs `work` on a pooled connection, off the async runtime.
pub(crate) async fn with_db<T: Send + 'static>(
    hub: Arc<Hub>,
    work: impl FnOnce(&mut Db) -> Result<T> + Send + 'static,
) -> Result<T> {
    let slot = Arc::clone(&hub.slots).acquire_owned().await?;
    tokio::task::spawn_blocking(move || {
        let _slot = slot;
        let idle = hub
            .idle
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .pop();
        let client = match idle {
            Some(client) if !client.is_closed() => client,
            _ => hub.database.connect(NoTls)?,
        };
        let mut db = Db::for_hub(client, String::new(), hub.formula.clone());
        let out = work(&mut db);
        if out.is_ok() {
            hub.idle
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .push(db.client);
        }
        out
    })
    .await?
}

async fn api(State(hub): State<Arc<Hub>>, req: Request<Body>) -> Response {
    let (parts, body) = req.into_parts();
    let Some(token) = bearer(&parts.headers).map(str::to_owned) else {
        return respond(error(401, "invalid or missing token"));
    };
    let (method, path) = (parts.method.as_str(), parts.uri.path());
    // the body is read and parsed before a slot is taken; its errors answer after auth
    let body = if let Some(route) = comment_links::route(method, path) {
        let body = read_body(body, API_BODY_LIMIT)
            .await
            .map(|b| json_or_null(&b));
        Payload::Link(route, body)
    } else if trame_local::artifact_links::is_route(method, path) || crate::webhooks::is_route(path)
    {
        // older apps post no body: the defaults
        Payload::Core(
            read_body(body, API_BODY_LIMIT)
                .await
                .map(|b| json_or_null(&b)),
        )
    } else if routes::hub_parses_json(method, path) {
        let body = match read_body(body, API_BODY_LIMIT).await {
            Ok(bytes) => routes::parse_hub_body(method, path, &bytes),
            Err(reply) => Err(reply),
        };
        Payload::Core(body)
    } else {
        Payload::Core(Ok(Value::Null))
    };
    let reply = with_db(hub, move |db| {
        db.transaction_if(
            |db| dispatch(db, &token, &parts, body),
            |(status, _)| *status < 400,
        )
    })
    .await;
    respond(reply.unwrap_or_else(|e| failed(&e)))
}

fn authed(db: &mut Db, token: &str) -> Result<Result<Caller, Reply>> {
    Ok(auth::lookup(&mut db.client, token)?.ok_or_else(|| error(401, "invalid or missing token")))
}

async fn sync_route(State(hub): State<Arc<Hub>>, headers: HeaderMap, body: Body) -> Response {
    let Some(token) = bearer(&headers).map(str::to_owned) else {
        return respond(error(401, "invalid or missing token"));
    };
    let body = read_body(body, API_BODY_LIMIT).await;
    let reply = with_db(hub, move |db| {
        let caller = match authed(db, &token)? {
            Ok(caller) => caller,
            Err(reply) => return Ok(reply),
        };
        if let Some(reply) = protocol_mismatch(&headers) {
            return Ok(reply);
        }
        let body = match body {
            Ok(bytes) => json_or_null(&bytes),
            Err(reply) => return Ok(reply),
        };
        match sync::parse(&body) {
            Ok(request) => Ok((200, sync::handle(db, &caller, &request)?)),
            Err(issue) => Ok(error(400, &format!("invalid sync request: {issue}"))),
        }
    })
    .await;
    respond(reply.unwrap_or_else(|e| failed(&e)))
}

async fn bot_sync_route(State(hub): State<Arc<Hub>>, headers: HeaderMap, body: Body) -> Response {
    let Some(token) = bearer(&headers).map(str::to_owned) else {
        return respond(error(401, "invalid or missing token"));
    };
    let body = read_body(body, bots::BODY_LIMIT).await;
    let reply = with_db(hub, move |db| {
        db.transaction_if(
            |db| {
                let caller = match authed(db, &token)? {
                    Ok(caller) => caller,
                    Err(reply) => return Ok(reply),
                };
                let Some(member) = caller.member else {
                    return Ok(error(403, "bot sync is for members only"));
                };
                let body = match body {
                    Ok(bytes) => json_or_null(&bytes),
                    Err(reply) => return Ok(reply),
                };
                bots::handle(db, &member, &caller.node, &body)
            },
            |(status, _)| *status < 400,
        )
    })
    .await;
    respond(reply.unwrap_or_else(|e| failed_public(&e)))
}

async fn usage_route(
    State(hub): State<Arc<Hub>>,
    method: Method,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let Some(token) = bearer(&headers).map(str::to_owned) else {
        return respond(error(401, "invalid or missing token"));
    };
    let put = method == Method::PUT;
    let body = if put {
        read_body(body, API_BODY_LIMIT)
            .await
            .map(|b| json_or_null(&b))
    } else {
        Ok(Value::Null)
    };
    let reply = with_db(hub, move |db| {
        let caller = match authed(db, &token)? {
            Ok(caller) => caller,
            Err(reply) => return Ok(reply),
        };
        let (Some(user), node) = (caller.member, caller.node) else {
            return Ok(error(403, "usage is for members only"));
        };
        if !put {
            let since = query.get("since").map_or("", String::as_str);
            if !crate::validate::is_day(since) {
                return Ok(error(400, "since must be YYYY-MM-DD"));
            }
            return Ok((200, usage::get(db, &node, &user, since)?));
        }
        let body = match body {
            Ok(body) => body,
            Err(reply) => return Ok(reply),
        };
        match usage::parse(&body) {
            Ok(rows) => Ok((200, json!({"stored": usage::put(db, &node, &user, &rows)?}))),
            Err(issue) => Ok(error(400, &format!("invalid usage: {issue}"))),
        }
    })
    .await;
    respond(reply.unwrap_or_else(|e| failed(&e)))
}

/// The member and machine a handoff request comes from.
async fn mover(hub: &Arc<Hub>, headers: &HeaderMap) -> Result<(String, String), Reply> {
    let Some(token) = bearer(headers).map(str::to_owned) else {
        return Err(error(401, "invalid or missing token"));
    };
    let caller = with_db(Arc::clone(hub), move |db| authed(db, &token))
        .await
        .map_err(|e| failed(&e))??;
    let node = caller.node;
    caller
        .member
        .map(|member| (member, node))
        .ok_or_else(|| error(403, "moving a run is for members only"))
}

/// `POST /api/handoffs?to=<machine>`: holds a run's package until that machine picks it up.
async fn handoff_put(
    State(hub): State<Arc<Hub>>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let (member, node) = match mover(&hub, &headers).await {
        Ok(mover) => mover,
        Err(reply) => return respond(reply),
    };
    let Some(to) = query.get("to").filter(|to| !to.is_empty() && **to != node) else {
        return respond(error(400, "to must name another machine"));
    };
    let bytes = match read_body_within(body, handoffs::MAX_PACKAGE, Duration::from_mins(5)).await {
        Ok(bytes) => bytes,
        Err(reply) => return respond(reply),
    };
    respond(match hub.handoffs.put(&member, &node, to, bytes) {
        Some(id) => (201, json!({"id":id})),
        None => error(503, "the hub holds too many moves: try again later"),
    })
}

async fn handoff_get(
    State(hub): State<Arc<Hub>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let (member, node) = match mover(&hub, &headers).await {
        Ok(mover) => mover,
        Err(reply) => return respond(reply),
    };
    match hub.handoffs.get(&member, &node, &id) {
        Some(bytes) => ([("content-type", "application/octet-stream")], bytes).into_response(),
        None => respond(error(404, "no such package")),
    }
}

async fn handoff_delete(
    State(hub): State<Arc<Hub>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let (member, node) = match mover(&hub, &headers).await {
        Ok(mover) => mover,
        Err(reply) => return respond(reply),
    };
    hub.handoffs.remove(&member, &node, &id);
    respond((200, json!({"ok":true})))
}

// Browsers can't set headers on a WebSocket: the token rides the query, checked before the upgrade.
async fn ws(State(hub): State<Arc<Hub>>, req: Request<Body>) -> Response {
    let (mut parts, _) = req.into_parts();
    let upgrade = header(&parts.headers, "upgrade").map(str::to_ascii_lowercase);
    if upgrade.as_deref() != Some("websocket") {
        return respond(error(426, "websocket endpoint"));
    }
    let token = Query::<HashMap<String, String>>::try_from_uri(&parts.uri)
        .ok()
        .and_then(|q| q.0.get("token").cloned())
        .unwrap_or_default();
    let caller = with_db(Arc::clone(&hub), move |db| {
        auth::lookup(&mut db.client, &token)
    })
    .await;
    let (node, member) = match caller {
        Ok(Some(caller)) => (caller.node, caller.member),
        Ok(None) => return respond(error(401, "invalid or missing token")),
        Err(e) => return respond(failed_public(&e)),
    };
    match WebSocketUpgrade::from_request_parts(&mut parts, &()).await {
        Ok(upgrade) => upgrade.on_upgrade(move |socket| realtime::run(hub, socket, node, member)),
        Err(_) => respond(error(400, "websocket upgrade failed")),
    }
}

fn html(status: StatusCode, body: String) -> Response {
    (status, [("content-type", "text/html; charset=UTF-8")], body).into_response()
}

const GONE: &str = "<!doctype html><p>This link doesn't exist or was revoked.</p>";

async fn link_page(
    State(hub): State<Arc<Hub>>,
    Path(params): Path<HashMap<String, String>>,
) -> Response {
    let Some(token) = params.get("token").cloned() else {
        return html(StatusCode::NOT_FOUND, GONE.into());
    };
    let page = params.get("page").cloned();
    let shell = with_db(Arc::clone(&hub), move |db| {
        let Some(bundle) = hub.links.as_ref() else {
            anyhow::bail!("link viewer bundle not installed");
        };
        crate::links::page(db, bundle, &token, page.as_deref())
    })
    .await;
    match shell {
        Ok(Some(shell)) => html(StatusCode::OK, shell),
        Ok(None) => html(StatusCode::NOT_FOUND, GONE.into()),
        Err(e) => {
            failed(&e);
            html(
                StatusCode::INTERNAL_SERVER_ERROR,
                "<!doctype html><p>Something went wrong.</p>".into(),
            )
        }
    }
}

// hashed filenames: safe to cache forever
async fn asset(State(hub): State<Arc<Hub>>, Path(path): Path<String>) -> Response {
    let found = hub.links.as_ref().and_then(|b| b.asset(&path));
    match found {
        Some((kind, bytes)) => (
            [
                ("content-type", kind),
                ("cache-control", "public, max-age=31536000, immutable"),
            ],
            bytes,
        )
            .into_response(),
        None => (StatusCode::NOT_FOUND, "not found").into_response(),
    }
}

/// Public webhook receiver under `/l/w/{token}`: queues raw payloads for the target node.
async fn webhook_receive(
    State(hub): State<Arc<Hub>>,
    Path(raw_token): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if raw_token.len() < 16 || raw_token.len() > 128 {
        return respond(error(404, "not found"));
    }
    let raw = match read_body(body, crate::webhooks::MAX_WEBHOOK_BODY).await {
        Ok(bytes) => bytes,
        Err(reply) => return respond(reply),
    };
    let mut forwarded = serde_json::Map::new();
    for name in [
        "x-hub-signature-256",
        "x-github-event",
        "x-github-delivery",
        "x-gitlab-token",
        "x-gitlab-event",
        "x-gitlab-event-uuid",
        "x-gitlab-webhook-uuid",
        "x-trame-hook",
        "content-type",
    ] {
        if let Some(val) = header(&headers, name) {
            forwarded.insert(name.to_owned(), json!(val));
        }
    }
    let headers_json = Value::Object(forwarded);
    let key = format!("wh:{raw_token}");
    if !hub.limiter.allow(&key) {
        return respond(error(429, "too many webhook deliveries, slow down"));
    }
    let notify_hub = Arc::clone(&hub);
    let outcome = with_db(hub, move |db| {
        crate::webhooks::enqueue(db, &raw_token, &headers_json, &raw)
    })
    .await;
    match outcome {
        Ok((reply, Some(node))) => {
            notify_hub
                .realtime
                .streams
                .notify(&node, &json!({"type": "webhook.pending"}));
            respond(reply)
        }
        Ok((reply, None)) => respond(reply),
        Err(e) => respond(failed_public(&e)),
    }
}

/// Public html-comments routes under /l/c: CORS-gated per link origins, the token in `x-hc-link`.
async fn comment_link(
    State(hub): State<Arc<Hub>>,
    Path(rest): Path<String>,
    method: Method,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let origin = header(&headers, "origin").unwrap_or("").to_owned();
    if method == Method::OPTIONS {
        let probe = origin.clone();
        return match with_db(hub, move |db| comment_links::origin_known(db, &probe)).await {
            Ok(true) => {
                let mut response = StatusCode::NO_CONTENT.into_response();
                for (name, value) in comment_links::cors(&origin) {
                    if let Ok(value) = value.parse() {
                        response.headers_mut().insert(name, value);
                    }
                }
                response
            }
            Ok(false) => StatusCode::FORBIDDEN.into_response(),
            Err(e) => respond(failed_public(&e)),
        };
    }
    let action = match (method.as_str(), rest.as_str()) {
        ("GET", "threads") => "threads",
        ("POST", "comments") => "comments",
        ("POST", "threads/resolve") => "resolve",
        _ => return (StatusCode::NOT_FOUND, "not found").into_response(),
    };
    let body = if action == "threads" {
        Value::Null
    } else {
        match read_body(body, PUBLIC_BODY_LIMIT).await {
            Ok(bytes) => json_or_null(&bytes),
            Err(reply) => return respond(reply),
        }
    };
    let token = header(&headers, "x-hc-link").map(str::to_owned);
    let visitor = header(&headers, "x-hc-visitor").unwrap_or("").to_owned();
    let cors = comment_links::cors(&origin);
    let outcome = with_db(Arc::clone(&hub), move |db| {
        let link = match comment_links::gate(db, token.as_deref(), &origin)? {
            Gate::Open(link) => link,
            Gate::Closed(reply) => return Ok((reply, false)),
        };
        if method == Method::POST && !hub.limiter.allow(&link.id) {
            return Ok((
                error(429, "too many comments on this page, slow down"),
                true,
            ));
        }
        let reply = match action {
            "threads" => comment_links::threads(db, &link)?,
            "comments" => comment_links::comment(db, &link, &visitor, &body)?,
            _ => comment_links::resolve(db, &link, &body)?,
        };
        Ok((reply, true))
    })
    .await;
    match outcome {
        Ok((reply, true)) => respond_with(reply, &cors),
        Ok((reply, false)) => respond(reply),
        Err(e) => respond(failed_public(&e)),
    }
}

// public: the token is the capability; any miss is the same 404
async fn shared_artifact(
    State(hub): State<Arc<Hub>>,
    Path(token): Path<String>,
    headers: HeaderMap,
) -> Response {
    let cookie = view_cookie(&headers);
    artifact_page(hub, token, cookie, None).await
}

/// The passcode form posts here; a right passcode sets the cookie and shows the page.
async fn unlock_artifact(
    State(hub): State<Arc<Hub>>,
    Path(token): Path<String>,
    Form(form): Form<HashMap<String, String>>,
) -> Response {
    let typed = form.get("passcode").cloned().unwrap_or_default();
    artifact_page(hub, token, None, Some(typed)).await
}

const VIEW_COOKIE: &str = "trame_view";

fn view_cookie(headers: &HeaderMap) -> Option<String> {
    headers
        .get_all("cookie")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .find_map(|c| c.trim().strip_prefix(VIEW_COOKIE)?.strip_prefix('='))
        .map(str::to_owned)
}

async fn artifact_page(
    hub: Arc<Hub>,
    token: String,
    cookie: Option<String>,
    passcode: Option<String>,
) -> Response {
    use trame_local::artifact_links::{LOCK_CSP, Page, lock_page, page};
    let path = format!("/l/a/{token}");
    let found = with_db(hub, move |db| {
        page(db, &token, cookie.as_deref(), passcode.as_deref())
    })
    .await;
    let (status, csp, body, set) = match found {
        Ok(Page::Open { html, cookie }) => (StatusCode::OK, artifacts::CSP, html, cookie),
        Ok(Page::Locked { wrong }) => {
            let status = if wrong {
                StatusCode::FORBIDDEN
            } else {
                StatusCode::UNAUTHORIZED
            };
            (status, LOCK_CSP, lock_page(wrong), None)
        }
        Ok(Page::Gone) => (StatusCode::NOT_FOUND, artifacts::CSP, GONE.to_owned(), None),
        Err(e) => {
            failed(&e);
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                artifacts::CSP,
                "<!doctype html><p>Something went wrong.</p>".to_owned(),
                None,
            )
        }
    };
    let mut response = (
        status,
        [
            ("content-type", "text/html; charset=utf-8"),
            ("content-security-policy", csp),
            ("cache-control", "no-store"),
            ("referrer-policy", "no-referrer"),
            ("x-robots-tag", "noindex"),
        ],
        body,
    )
        .into_response();
    let cookie = set.map(|value| {
        format!(
            "{VIEW_COOKIE}={value}; Path={path}; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax"
        )
    });
    if let Some(Ok(value)) = cookie.map(|c| c.parse()) {
        response.headers_mut().insert("set-cookie", value);
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{MEMBER, TestPg, auth as headers, refs};

    #[test]
    fn the_fleet_shows_a_device_only_its_users_other_devices() {
        let t = TestPg::new();
        let mut client = t.client();
        let (api, _) = t.routers();
        let other_user: String = client
            .query_one("insert into users (name, role, origin) values ('Other', 'member', 't') returning id::text", &[])
            .unwrap()
            .get(0);
        let mac = crate::auth::mint(&mut client, "fleet-mac", Some(MEMBER)).unwrap();
        let laptop = crate::auth::mint(&mut client, "fleet-laptop", Some(MEMBER)).unwrap();
        let stranger = crate::auth::mint(&mut client, "fleet-stranger", Some(&other_user)).unwrap();
        let (_, guest) = crate::auth::invite(&mut client, "Guest", "fleet-guest").unwrap();
        let push = |token: &str| {
            let h = headers(token);
            let body = json!({"label":"x","agents":[{"id":"r1","kind":"run","agent":"claude","title":"trame","cwd":"/home/x"}]});
            let (status, reply, _) = t.call(&api, "POST", "/api/fleet", &refs(&h), Some(&body));
            (status, reply)
        };
        assert_eq!(push(&stranger), (200, json!([])));
        assert_eq!(push(&mac).0, 200);
        let (status, seen) = push(&laptop);
        assert_eq!(status, 200);
        // the fleet is process-wide: other tests' devices of this user show too
        let devices: Vec<_> = seen
            .as_array()
            .unwrap()
            .iter()
            .filter(|d| d["device"].as_str().unwrap().starts_with("fleet-"))
            .collect();
        let [only] = devices.as_slice() else {
            panic!("the other user's device leaked: {devices:?}");
        };
        assert_eq!(only["device"], "fleet-mac");
        // a run keeps its kind and folder name; its path never leaves the hub
        assert_eq!(only["agents"][0]["kind"], "run");
        assert!(only["agents"][0].get("cwd").is_none());
        assert_eq!(push(&guest).0, 403);
    }

    #[test]
    fn private_artifact_links_ask_the_passcode_then_remember_it() {
        use crate::{
            auth,
            testing::{MEMBER, TestPg, auth as headers},
        };
        const ARTIFACT: &str = "00000000-0000-4000-8000-0000000000a1";
        let t = TestPg::new();
        let mut client = t.client();
        client
            .batch_execute(&format!(
                "insert into artifacts (id, title) values ('{ARTIFACT}', 'Picker');
                 insert into artifact_versions (artifact_id, version, html) values ('{ARTIFACT}', 1, '<p>pick</p>')"
            ))
            .unwrap();
        let member = auth::mint(&mut client, "member-dev", Some(MEMBER)).unwrap();
        let headers = headers(&member);
        let headers: Vec<_> = headers.iter().map(|(k, v)| (*k, v.as_str())).collect();
        let (api, public) = t.routers();
        let link = format!("/api/artifacts/{ARTIFACT}/link");

        // an older app posts no body: a public link pinned to the current version
        let (status, open, _) = t.call(&api, "POST", &link, &headers, None);
        assert_eq!(
            (status, &open["version"], &open["passcode"]),
            (200, &json!(1), &Value::Null),
            "{open}"
        );
        let (status, _, _) = t.call(&public, "GET", open["path"].as_str().unwrap(), &[], None);
        assert_eq!(status, 200);

        let (_, private, _) = t.call(
            &api,
            "POST",
            &link,
            &headers,
            Some(&json!({"private": true})),
        );
        let path = private["path"].as_str().unwrap();
        let passcode = private["passcode"].as_str().unwrap();
        let form = [("content-type", "application/x-www-form-urlencoded")];
        let (status, body, sent) = t.call(&public, "GET", path, &[], None);
        assert_eq!(status, 401);
        assert!(
            body.as_str().unwrap().contains(r#"name="passcode""#),
            "{body}"
        );
        assert_eq!(
            sent["content-security-policy"],
            trame_local::artifact_links::LOCK_CSP
        );
        let (status, _, sent) = t.call(
            &public,
            "POST",
            path,
            &form,
            Some(&json!("passcode=aaaa-aaaa-aaaa")),
        );
        assert_eq!(status, 403);
        assert!(sent.get("set-cookie").is_none());

        let (status, body, sent) = t.call(
            &public,
            "POST",
            path,
            &form,
            Some(&json!(format!("passcode={passcode}"))),
        );
        assert_eq!(status, 200);
        assert!(body.as_str().unwrap().contains("<p>pick</p>"));
        assert_eq!(sent["content-security-policy"], artifacts::CSP);
        let set = sent["set-cookie"].to_str().unwrap();
        assert!(
            set.contains(&format!("Path={path};"))
                && set.contains("HttpOnly")
                && set.contains("Secure"),
            "{set}"
        );
        let cookie = set.split(';').next().unwrap();
        let (status, _, _) = t.call(
            &public,
            "GET",
            path,
            &[("cookie", &format!("theme=dark; {cookie}"))],
            None,
        );
        assert_eq!(status, 200);
    }

    #[test]
    fn bearer_requires_scheme_and_nonempty_token() {
        for (header, expected) in [
            ("", None),
            ("Basic foo", None),
            ("Bearer ", None),
            ("bearer token", None),
            ("Bearer token", Some("token")),
        ] {
            let mut headers = HeaderMap::new();
            headers.insert("authorization", header.parse().unwrap());
            assert_eq!(bearer(&headers), expected);
        }
    }
}
