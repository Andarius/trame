use axum::{
    Router,
    body::{Body, HttpBody},
    extract::State,
    http::{HeaderMap, Request, StatusCode},
    response::{IntoResponse, Response},
};

#[derive(Clone)]
pub struct Proxy {
    pub port: u16,
    pub native: crate::routes::Native,
    pub(crate) relay: std::sync::Arc<crate::managed_relay::Service>,
}

fn loopback_origin(value: &str) -> bool {
    let Some(rest) = value
        .strip_prefix("http://")
        .or_else(|| value.strip_prefix("https://"))
    else {
        return false;
    };
    ["localhost", "127.0.0.1", "[::1]"].iter().any(|host| {
        rest == *host
            || rest
                .strip_prefix(host)
                .and_then(|v| v.strip_prefix(':'))
                .is_some_and(|port| !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()))
    })
}

fn allowed(headers: &HeaderMap, path: &str, port: u16) -> bool {
    let host = headers.get("host").and_then(|h| h.to_str().ok());
    if ![
        format!("127.0.0.1:{port}"),
        format!("localhost:{port}"),
        format!("[::1]:{port}"),
    ]
    .iter()
    .any(|h| Some(h.as_str()) == host)
    {
        return false;
    }
    if path == "/api" || path.starts_with("/api/") || path == "/report-file" {
        if let Some(site) = headers.get("sec-fetch-site") {
            if site != "same-origin" && site != "none" && !site.is_empty() {
                return false;
            }
        }
        if let Some(origin) = headers.get("origin") {
            if !origin.is_empty() && !origin.to_str().is_ok_and(loopback_origin) {
                return false;
            }
        }
    }
    true
}

fn content_length(headers: &HeaderMap) -> u64 {
    headers
        .get("content-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse().ok())
        .unwrap_or(0)
}

// polled every few seconds by the UI: an unchanged body answers 304
const POLLED: &[&str] = &["/api/board", "/api/pages"];

async fn not_modified(if_none_match: Option<String>, response: Response) -> Response {
    if response.status() != StatusCode::OK {
        return response;
    }
    let (mut parts, body) = response.into_parts();
    let Ok(bytes) = axum::body::to_bytes(body, usize::MAX).await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let digest = <sha2::Sha256 as sha2::Digest>::digest(&bytes);
    let tag = format!("\"{}\"", crate::assets::hex(&digest[..12]));
    parts
        .headers
        .insert("cache-control", "no-store".parse().unwrap());
    parts.headers.insert("etag", tag.parse().unwrap());
    if if_none_match.as_deref() == Some(tag.as_str()) {
        parts.status = StatusCode::NOT_MODIFIED;
        return Response::from_parts(parts, Body::empty());
    }
    Response::from_parts(parts, Body::from(bytes))
}

async fn forward(State(state): State<Proxy>, req: Request<Body>) -> Response {
    let bytes_in = content_length(req.headers());
    let polled = (req.method() == axum::http::Method::GET && POLLED.contains(&req.uri().path()))
        .then(|| {
            req.headers()
                .get("if-none-match")
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned)
        });
    let started = std::time::Instant::now();
    let mut response = route(&state, req).await;
    // standard header the UI's perf recorder reads: server time apart from queueing and transfer
    let dur = format!("app;dur={:.1}", started.elapsed().as_secs_f64() * 1000.0);
    if let Ok(value) = dur.parse() {
        response.headers_mut().insert("server-timing", value);
    }
    if let Some(if_none_match) = polled {
        response = not_modified(if_none_match, response).await;
    }
    // streamed bodies (SSE, upgrades) have no exact size and count as 0
    let bytes_out = HttpBody::size_hint(response.body()).exact().unwrap_or(0);
    crate::diagnostics::TRAFFIC.http(bytes_in, bytes_out);
    response
}

async fn route(state: &Proxy, req: Request<Body>) -> Response {
    if !allowed(req.headers(), req.uri().path(), state.port) {
        return (StatusCode::FORBIDDEN, "local request required").into_response();
    }
    let native = &state.native;
    if req.method() == axum::http::Method::GET {
        if let Some(id) = req.uri().path().strip_prefix("/open-agent/") {
            return crate::open::agent_landing(id);
        }
    }
    if crate::diagnostics::owns(req.method().as_str(), req.uri().path()) {
        return crate::diagnostics::serve(native.clone()).await;
    }
    if crate::perf::owns(req.method(), req.uri().path()) {
        return crate::perf::serve(native.clone(), req).await;
    }
    if crate::view_usage::owns(req.method(), req.uri().path()) {
        return crate::view_usage::serve(native.clone(), req).await;
    }
    if crate::demo::owns(req.uri().path()) {
        return crate::demo::serve(native, &req);
    }
    if req.uri().path() == "/api/agent-relay" {
        return state.relay.serve(req).await;
    }
    if let Some((node, id)) = crate::remote::ws_path(req.uri().path()) {
        use axum::extract::{FromRequest as _, ws::WebSocketUpgrade};
        return match WebSocketUpgrade::from_request(req, &()).await {
            Ok(upgrade) => upgrade.on_upgrade(move |ws| crate::remote::watch(ws, node, id)),
            Err(e) => e.into_response(),
        };
    }
    if crate::agent::owns(req.uri().path()) {
        return crate::agent::serve(native.clone(), req).await;
    }
    if crate::config_io::owns(req.method().as_str(), req.uri().path()) {
        let mutating = req.method() != axum::http::Method::GET;
        let response = crate::config_io::serve(native.clone(), req).await;
        if mutating && response.status().is_success() {
            native.sync.dirty.notify_one();
        }
        return response;
    }
    if crate::pty::owns(req.uri().path()) {
        return crate::pty::serve(&native.root, req).await;
    }
    if crate::artifact_fetch::owns(req.method().as_str(), req.uri().path()) {
        return crate::artifact_fetch::serve(native.clone(), req).await;
    }
    if crate::platform::owns(req.method().as_str(), req.uri().path()) {
        let response = crate::platform::serve(native.clone(), req).await;
        if response.status().is_success() {
            native.sync.dirty.notify_one();
        }
        return response;
    }
    if crate::plugins::owns(req.method().as_str(), req.uri().path()) {
        let mutating = req.method() != axum::http::Method::GET;
        let response = crate::plugins::serve(native.clone(), req).await;
        if mutating && response.status().is_success() {
            native.sync.dirty.notify_one();
        }
        return response;
    }
    if crate::assets::owns(req.method().as_str(), req.uri().path()) {
        let mutating = req.method() != axum::http::Method::GET;
        let response = crate::assets::serve(native.clone(), req).await;
        if mutating && response.status().is_success() {
            native.sync.dirty.notify_one();
        }
        return response;
    }
    if crate::stats::owns(req.method().as_str(), req.uri().path()) {
        return crate::stats::serve(native.clone()).await;
    }
    if crate::web::owns(req.uri().path()) {
        return crate::web::serve(native.clone(), req).await;
    }
    if crate::routes::owns(req.method().as_str(), req.uri().path()) {
        let path = req.uri().path();
        let mutating = req.method() != axum::http::Method::GET
            && path.starts_with("/api/")
            && !path.starts_with("/api/sync")
            && !path.starts_with("/api/presence");
        let response = crate::routes::serve(native.clone(), req).await;
        if mutating && response.status().is_success() {
            native.sync.dirty.notify_one();
        }
        return response;
    }
    crate::routes::json_response(404, serde_json::json!({"error":"not found"}))
}

pub fn router(state: Proxy) -> Router {
    Router::new().fallback(forward).with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn guard_matches_existing_csrf_and_rejects_rebound_hosts() {
        for (origin, site, expected) in [
            (None, None, true),
            (Some("http://127.0.0.1:8790"), Some("same-origin"), true),
            (Some("http://localhost:5173"), None, true),
            (Some("https://[::1]"), Some("none"), true),
            (Some("https://evil.example"), None, false),
            (None, Some("cross-site"), false),
            (None, Some("same-site"), false),
            (Some("null"), None, false),
            (Some("http://localhost.evil"), None, false),
            (Some("http://localhost/"), None, false),
        ] {
            let mut h = HeaderMap::new();
            h.insert("host", "127.0.0.1:8790".parse().unwrap());
            if let Some(o) = origin {
                h.insert("origin", o.parse().unwrap());
            }
            if let Some(s) = site {
                h.insert("sec-fetch-site", s.parse().unwrap());
            }
            assert_eq!(
                allowed(&h, "/api/pages", 8790),
                expected,
                "{origin:?} {site:?}"
            );
            assert_eq!(allowed(&h, "/report-file", 8790), expected);
            h.insert("host", "evil.example:8790".parse().unwrap());
            assert!(!allowed(&h, "/api/pages", 8790));
        }
    }
}
