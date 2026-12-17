use crate::{
    routes::{Native, json_response},
    settings,
};
use axum::{
    body::Body,
    http::{Request, StatusCode},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};

pub fn version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}
/// `/api/artifacts/<id>/link` or `/unlink`: the artifact and the action.
fn artifact_link(path: &str) -> Option<(&str, &str)> {
    let (id, action) = path.strip_prefix("/api/artifacts/")?.split_once('/')?;
    (crate::routes::valid_uuid(id) && matches!(action, "link" | "unlink")).then_some((id, action))
}

/// Mints (`link`, `body` its options) or revokes every (`unlink`) read-only link of an artifact on the hub.
async fn share_artifact(state: &Native, id: &str, action: &str, body: Value) -> Response {
    if state.sync.offline {
        return json_response(503, json!({"error":"unavailable in offline mode"}));
    }
    // the hub serves what it holds: push the latest version first
    if let Err(error) = state.sync.once().await {
        let (status, reason) = crate::sync::failure(&error);
        return json_response(status, json!({"error":reason}));
    }
    let Ok(client) = state.sync.client() else {
        return json_response(500, json!({"error":"no http client"}));
    };
    let path = format!("/api/artifacts/{id}/{action}");
    match state.sync.hub_post(&client, &path, &body).await {
        Ok((200, mut value)) => {
            if let (Some(base), Some(link)) = (
                settings::link_base(&state.settings),
                value["path"].as_str().map(str::to_owned),
            ) {
                value["url"] = json!(format!("{base}{link}"));
            }
            json_response(200, value)
        }
        Ok((status, value)) => json_response(status, value),
        Err(error) => {
            let (status, reason) = crate::sync::failure(&error);
            json_response(status, json!({"error":reason}))
        }
    }
}

pub fn owns(method: &str, path: &str) -> bool {
    if method == "POST" && artifact_link(path).is_some() {
        return true;
    }
    matches!(
        path,
        "/api/status" | "/api/update" | "/api/plugin-updates" | "/api/whats-new"
    ) || (method == "POST"
        && matches!(
            path,
            "/api/sync"
                | "/api/hub/test"
                | "/api/pr-state"
                | "/api/pr-branch"
                | "/api/pr-session"
                | "/api/update/restart"
        ))
}

pub async fn serve(state: Native, req: Request<Body>) -> Response {
    let path = req.uri().path().to_owned();
    let force = req
        .uri()
        .query()
        .unwrap_or("")
        .split('&')
        .any(|q| q.split('=').next() == Some("force"));
    if let Some((id, action)) = artifact_link(&path) {
        let Ok(bytes) = axum::body::to_bytes(req.into_body(), 64 * 1024).await else {
            return json_response(413, json!({"error":"request body too large"}));
        };
        let body = serde_json::from_slice(&bytes).unwrap_or_else(|_| json!({}));
        return share_artifact(&state, id, action, body).await;
    }
    if path == "/api/update" {
        let (status, value) = crate::update::serve(
            req.method() == "POST",
            force,
            state.sync.offline,
            &state.root,
            &state.settings,
        )
        .await;
        return json_response(status, value);
    }
    if path == "/api/whats-new" {
        let since = req
            .uri()
            .query()
            .unwrap_or("")
            .split('&')
            .find_map(|q| q.strip_prefix("since="));
        return json_response(200, crate::whats_new::serve(since));
    }
    if path == "/api/plugin-updates" {
        return json_response(
            200,
            crate::plugin_updates::serve(force, state.sync.offline, &state.settings).await,
        );
    }
    if path == "/api/update/restart" {
        return json_response(200, crate::update::restart(state.desktop));
    }
    if path == "/api/status" {
        return json_response(
            200,
            json!({"nodeId":state.origin,"remote":settings::hub_api(&state.settings).is_some(),"lastSync":*state.sync.last.lock().await,"dataDir":state.root.join("postgres"),"desktop":state.desktop,"demo":state.demo.active,"boot":state.demo.boot,"debug":cfg!(debug_assertions),"version":version()}),
        );
    }
    if path == "/api/hub/test" && state.sync.offline {
        return json_response(503, json!({"error":"unavailable in offline mode"}));
    }
    if path == "/api/sync" {
        return match state.sync.once().await {
            Ok(result) => json_response(200, result),
            Err(error) => {
                eprintln!("sync: {error:#}");
                let (status, reason) = crate::sync::failure(&error);
                json_response(status, json!({"error":reason}))
            }
        };
    }
    let Ok(bytes) = axum::body::to_bytes(req.into_body(), usize::MAX).await else {
        return (StatusCode::BAD_REQUEST, "body unavailable").into_response();
    };
    let Ok(body) = serde_json::from_slice::<Value>(&bytes) else {
        return (StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error").into_response();
    };
    if path == "/api/pr-state" {
        let Some(url) = body["url"].as_str().filter(|s| s.starts_with("https://")) else {
            return json_response(400, json!({"error":"invalid url"}));
        };
        let url = url.to_owned();
        let value = crate::blocking::spawn(move || {
            let mut value = json!({"url":url});
            if let Some(info) = crate::forge::pr_info(&url, state.sync.offline).as_object() {
                for (k, v) in info {
                    value[k] = v.clone();
                }
            }
            value
        })
        .await
        .unwrap_or(Value::Null);
        return json_response(200, value);
    }
    // the pull requests a Claude session's recent transcript links to
    if path == "/api/pr-session" {
        let Some(id) = body["session"]
            .as_str()
            .filter(|s| crate::routes::valid_uuid(s))
            .map(str::to_owned)
        else {
            return json_response(400, json!({"error":"invalid session"}));
        };
        let offline = state.sync.offline;
        let value = crate::blocking::spawn(move || {
            let tail = crate::pty::claude_transcript_tail(&id, 2 << 20).unwrap_or_default();
            Value::from(crate::forge::prs_at(
                &crate::forge::pr_links(&tail, 6),
                offline,
            ))
        })
        .await
        .unwrap_or_else(|_| json!([]));
        return json_response(200, value);
    }
    if path == "/api/pr-branch" {
        let Some(cwd) = body["cwd"]
            .as_str()
            .filter(|s| s.starts_with('/'))
            .map(str::to_owned)
        else {
            return json_response(400, json!({"error":"invalid cwd"}));
        };
        let offline = state.sync.offline;
        let value = crate::blocking::spawn(move || crate::forge::branch_pr(&cwd, offline))
            .await
            .unwrap_or(Value::Null);
        return json_response(200, value);
    }
    let mut url = trame_core::trim(body["hubApi"].as_str().unwrap_or("")).to_owned();
    let mut token = trame_core::trim(body["hubApiToken"].as_str().unwrap_or("")).to_owned();
    if url.is_empty() {
        if let Some(config) = settings::hub_api(&state.settings) {
            (url, token) = config;
        }
    } else if token.is_empty() {
        token = settings::read(&state.settings)["hubApiToken"]
            .as_str()
            .map(trame_core::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| std::env::var("TRACKER_HUB_API_TOKEN").unwrap_or_default());
    }
    if url.is_empty() || token.is_empty() {
        return json_response(
            200,
            json!({"ok":false,"error":"no hub URL + token configured"}),
        );
    }
    json_response(
        200,
        state
            .sync
            .test_hub(url.strip_suffix('/').unwrap_or(&url), &token)
            .await,
    )
}
