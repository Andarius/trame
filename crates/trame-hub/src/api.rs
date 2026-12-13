use crate::auth;
use anyhow::Result;
use axum::{
    Json, Router,
    body::{Body, to_bytes},
    extract::{Path, State},
    http::{HeaderMap, Request, StatusCode},
    response::{IntoResponse, Response},
    routing::{any, get},
};
use postgres::{Client, Config, NoTls};
use serde_json::{Value, json};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::Semaphore;
use trame_local::{artifacts, db::Db, routes, udb::formula::Executor};

struct Hub {
    database: Config,
    idle: Mutex<Vec<Client>>,
    slots: Arc<Semaphore>,
    formula: Executor,
}

type Reply = (u16, Value);

/// The member API, and the public link listener's router (`/l/a/<token>` only), on one connection pool.
pub(crate) fn routers(database: Config, client: Client, formula: Executor) -> (Router, Router) {
    let hub = Arc::new(Hub {
        database,
        idle: Mutex::new(vec![client]),
        slots: Arc::new(Semaphore::new(4)),
        formula,
    });
    let links = Router::new()
        .route("/l/a/{token}", get(shared_artifact))
        .with_state(Arc::clone(&hub));
    let api = Router::new()
        .route(
            "/health",
            get(async || Json(json!({"ok":true,"protocol":trame_protocol::registry().version}))),
        )
        .route("/api/{*path}", any(api))
        .route("/api", any(api))
        .route("/api/", any(api))
        .with_state(hub);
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

fn error(status: u16, message: &str) -> Reply {
    (status, json!({"error":message}))
}

async fn parse_body(method: &str, path: &str, body: Body) -> Result<Value, Reply> {
    if !routes::hub_parses_json(method, path) {
        return Ok(Value::Null);
    }
    let bytes = tokio::time::timeout(Duration::from_secs(30), to_bytes(body, 128 * 1024 * 1024))
        .await
        .map_err(|_| error(408, "request body timed out"))?
        .map_err(|_| error(413, "request body unavailable or too large"))?;
    routes::parse_hub_body(method, path, &bytes)
}

fn dispatch(db: &mut Db, token: &str, req: Request<Body>) -> Result<Reply> {
    let (request, body) = req.into_parts();
    let Some(caller) = auth::lookup(&mut db.client, token)? else {
        return Ok(error(401, "invalid or missing token"));
    };
    let version = trame_protocol::registry().version;
    let protocol = request
        .headers
        .get("x-trame-protocol")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("none");
    if protocol != version.to_string() {
        return Ok(error(
            400,
            &format!("protocol mismatch: server speaks {version}, client sent {protocol}"),
        ));
    }
    let Some(member) = caller.member else {
        return Ok(error(403, "the hub /api is for members only"));
    };
    let path = request.uri.path();
    let method = request.method.as_str();
    let body = match tokio::runtime::Handle::current().block_on(parse_body(method, path, body)) {
        Ok(body) => body,
        Err(reply) => return Ok(reply),
    };

    db.origin = caller.node;
    db.client.query_one(
        "SELECT set_config('trame.source','api',true), set_config('trame.actor',$1,true)",
        &[&member],
    )?;
    if let Some(reply) = trame_local::artifact_links::api(db, method, path, &member)? {
        return Ok(reply);
    }
    routes::hub_handle(db, method, path, request.uri.query().unwrap_or(""), &body)
}

/// Runs `work` on a pooled connection, off the async runtime.
async fn with_db<T: Send + 'static>(
    hub: Arc<Hub>,
    work: impl FnOnce(&mut Db) -> Result<T> + Send + 'static,
) -> Result<T> {
    let slot = Arc::clone(&hub.slots).acquire_owned().await?;
    tokio::task::spawn_blocking(move || {
        let _slot = slot;
        let idle = hub.idle.lock().unwrap().pop();
        let client = match idle {
            Some(client) if !client.is_closed() => client,
            _ => hub.database.connect(NoTls)?,
        };
        let mut db = Db::for_hub(client, String::new(), hub.formula.clone());
        let out = work(&mut db);
        if out.is_ok() {
            hub.idle.lock().unwrap().push(db.client);
        }
        out
    })
    .await?
}

async fn request(hub: Arc<Hub>, request: Request<Body>) -> Result<Reply> {
    let Some(token) = bearer(request.headers()).map(str::to_owned) else {
        return Ok(error(401, "invalid or missing token"));
    };
    with_db(hub, move |db| {
        db.transaction_if(
            |db| dispatch(db, &token, request),
            |(status, _)| *status < 400,
        )
    })
    .await
}

// public: the token is the capability; any miss is the same 404
#[expect(clippy::print_stderr, reason = "stderr is the container log")]
async fn shared_artifact(State(hub): State<Arc<Hub>>, Path(token): Path<String>) -> Response {
    let page = with_db(hub, move |db| trame_local::artifact_links::page(db, &token)).await;
    let (status, body) = match page {
        Ok(Some(html)) => (StatusCode::OK, html),
        Ok(None) => (
            StatusCode::NOT_FOUND,
            "<!doctype html><p>This link doesn't exist or was revoked.</p>".to_owned(),
        ),
        Err(error) => {
            eprintln!("link: {error:#}");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "<!doctype html><p>Something went wrong.</p>".to_owned(),
            )
        }
    };
    (
        status,
        [
            ("content-type", "text/html; charset=utf-8"),
            ("content-security-policy", artifacts::CSP),
            ("cache-control", "no-store"),
            ("referrer-policy", "no-referrer"),
            ("x-robots-tag", "noindex"),
        ],
        body,
    )
        .into_response()
}

async fn api(State(hub): State<Arc<Hub>>, req: Request<Body>) -> (StatusCode, Json<Value>) {
    let (status, body) = request(hub, req)
        .await
        .unwrap_or_else(|e| error(500, &e.to_string()));
    (StatusCode::from_u16(status).unwrap(), Json(body))
}

#[cfg(test)]
mod tests {
    use super::*;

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
