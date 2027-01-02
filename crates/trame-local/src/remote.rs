mod folders;
mod grant;
mod handoff;
mod images;
mod rpc;
mod work;

use crate::{
    agent::{
        CLOSE_AUTH, CLOSE_GONE,
        run::{Claim, Run},
    },
    sync::Sync,
};
use axum::{
    body::{Body, to_bytes},
    extract::{
        FromRequest as _,
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
    },
    http::{Method, Request},
    response::{IntoResponse as _, Response},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};
use tokio::{sync::mpsc, task::AbortHandle};

// Watching and driving an Agent View run on another machine, through the hub's socket: as the target
// this machine serves its runs' frames and takes their commands, as the viewer it relays both.
// `rpc` starts new ones, in the folders `folders` allows.
const QUEUE: usize = 256;
const MAX_SERVED: usize = 16;
// a remote snapshot keeps the latest items only: the rest stay in the transcript
const REMOTE_ITEMS: usize = 100;
// the close reasons a window stops retrying on; any other (offline, too slow) reattaches
const NO_SUCH_RUN: &str = "no such run";
const OFF: &str = "remote control is off on that machine";
const WATCHING: &str = "watching only";
const BYPASS: &str = "bypassing permissions is chosen on that machine only";
const FINAL: [&str; 2] = [NO_SUCH_RUN, OFF];

static HUB: Mutex<Option<mpsc::Sender<String>>> = Mutex::new(None);
static SERVED: LazyLock<Mutex<HashMap<String, Served>>> = LazyLock::new(Mutex::default);
static VIEWERS: LazyLock<Mutex<HashMap<String, mpsc::Sender<Value>>>> =
    LazyLock::new(Mutex::default);

/// A run another machine has open here; dropping it ends the stream and frees its writer lease at once.
struct Served {
    task: AbortHandle,
    run: Arc<Run>,
    lease: u64,
    from: String,
}

impl Drop for Served {
    fn drop(&mut self) {
        self.task.abort();
        self.run.release(self.lease);
    }
}

/// What this machine lets other machines do with its runs: settings' `remoteControl`, `off` when unset.
pub fn mode(raw: &Value) -> &'static str {
    match raw.as_str() {
        Some("observe") => "observe",
        Some("control") => "control",
        _ => "off",
    }
}

pub(crate) fn allowed(sync: &Sync) -> &'static str {
    mode(&crate::settings::read(&sync.settings)["remoteControl"])
}

/// Whether agents other machines start here run sandboxed: settings' `remoteSandbox`.
fn sandboxed(sync: &Sync) -> bool {
    crate::settings::read(&sync.settings)["remoteSandbox"] == true
}

fn hub_send(message: &Value) -> bool {
    HUB.lock()
        .unwrap()
        .as_ref()
        .is_some_and(|tx| tx.try_send(message.to_string()).is_ok())
}

fn closed(stream: &str, reason: &str) -> Value {
    json!({"type":"stream.close","streamId":stream,"reason":reason})
}

/// Ends every stream through the hub socket when dropped.
pub struct Connection;

impl Drop for Connection {
    fn drop(&mut self) {
        disconnected();
    }
}

/// The hub socket is up: frames for it go through `tx` until the returned guard drops.
#[must_use]
pub fn connected(tx: mpsc::Sender<String>) -> Connection {
    *HUB.lock().unwrap() = Some(tx);
    Connection
}

/// The `remoteControl` setting changed: open streams end, and their windows reattach under the new one.
pub fn changed() {
    for (stream, _) in SERVED.lock().unwrap().drain() {
        hub_send(&closed(&stream, "remote control changed"));
    }
}

fn disconnected() {
    *HUB.lock().unwrap() = None;
    SERVED.lock().unwrap().clear();
    rpc::disconnected();
    // dropping a viewer's sender ends its window's socket, which then reconnects
    VIEWERS.lock().unwrap().clear();
}

/// Handles one `stream.*` or `rpc.*` message the hub sent this machine.
pub fn handle(sync: &Sync, message: &Value) {
    if message["type"]
        .as_str()
        .is_some_and(|t| t.starts_with("rpc."))
    {
        return rpc::handle(sync, message);
    }
    let Some(stream) = message["streamId"].as_str() else {
        return;
    };
    match message["type"].as_str() {
        Some("stream.open") => open(sync, stream, message),
        Some("stream.cmd") => command(sync, stream, &message["cmd"]),
        Some("stream.frame") => {
            let viewer = VIEWERS.lock().unwrap().get(stream).cloned();
            if let Some(tx) = viewer
                && tx.try_send(message["frame"].clone()).is_err()
            {
                VIEWERS.lock().unwrap().remove(stream);
                hub_send(&closed(stream, "viewer too slow"));
            }
        }
        Some("stream.close") => {
            SERVED.lock().unwrap().remove(stream);
            let viewer = VIEWERS.lock().unwrap().remove(stream);
            if let Some(tx) = viewer {
                let _ = tx.try_send(message.clone());
            }
        }
        _ => {}
    }
}

/// Keeps a snapshot's latest items only, counting the rest as dropped.
fn capped(mut frame: Value) -> Value {
    if frame["type"] != "snapshot" {
        return frame;
    }
    let state = &mut frame["state"];
    let Some(items) = state["items"].as_array_mut() else {
        return frame;
    };
    let extra = items.len().saturating_sub(REMOTE_ITEMS);
    if extra > 0 {
        items.drain(..extra);
        let dropped = state["droppedItems"].as_u64().unwrap_or(0);
        state["droppedItems"] = json!(dropped + extra as u64);
    }
    frame
}

fn frame(stream: &str, frame: Value) -> Value {
    json!({"type":"stream.frame","streamId":stream,"frame":capped(frame)})
}

/// Whether a stream may drive the run, and the lease it asks for: a hub that drops the role drops commands too.
fn claim(allowed: &str, role: Option<&str>) -> (bool, Claim) {
    match role {
        Some(role) if allowed == "control" => (
            true,
            match role {
                "writer" => Claim::Take,
                "writer-if-free" => Claim::IfFree,
                _ => Claim::Watch,
            },
        ),
        _ => (false, Claim::Watch),
    }
}

/// The target side: attach to the run and push its frames until the stream closes.
fn open(sync: &Sync, stream: &str, message: &Value) {
    let allowed = allowed(sync);
    if allowed == "off" {
        hub_send(&closed(stream, OFF));
        return;
    }
    let Some(run) = message["runId"].as_str().and_then(crate::agent::get) else {
        hub_send(&closed(stream, NO_SUCH_RUN));
        return;
    };
    // held until the stream is listed, so a task that ends at once still finds itself there
    let mut served = SERVED.lock().unwrap();
    if served.len() >= MAX_SERVED {
        hub_send(&closed(stream, "too many viewers"));
        return;
    }
    let from = message["from"].as_str().unwrap_or("another machine");
    let (control, claim) = claim(allowed, message["role"].as_str());
    let attached = run.attach(
        message["epoch"].as_str(),
        message["afterSeq"].as_u64(),
        claim,
        Some(from),
    );
    let lease = attached.lease;
    let serving = run.clone();
    let id = stream.to_owned();
    let task = tokio::spawn(async move {
        let hello = json!({"type":"attached","runId":serving.id,"lease":lease,"writer":attached.writer,"writerOn":attached.writer_on,"control":control});
        let mut ok = hub_send(&frame(&id, hello));
        for first in attached.first {
            ok = ok && hub_send(&frame(&id, first));
        }
        let mut rx = attached.rx;
        while ok {
            let Some(event) = serving.next_event(&mut rx).await else {
                break;
            };
            ok = hub_send(&frame(&id, event));
        }
        hub_send(&closed(&id, if ok { "run ended" } else { "hub too slow" }));
        SERVED.lock().unwrap().remove(&id);
    });
    let entry = Served {
        task: task.abort_handle(),
        run,
        lease,
        from: from.to_owned(),
    };
    served.insert(stream.to_owned(), entry);
}

/// Whether an agent's own permission mode approves everything: Gemini's `yolo`, Vibe's `auto-approve`…
fn bypasses(mode: &str) -> bool {
    let name: String = mode
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .collect::<String>()
        .to_lowercase();
    [
        "yolo",
        "bypass",
        "autoapprove",
        "dontask",
        "fullaccess",
        "skippermission",
    ]
    .iter()
    .any(|b| name.contains(b))
}

/// The target side: run one command from the stream's viewer and answer it there.
fn command(sync: &Sync, stream: &str, cmd: &Value) {
    let Some((run, lease, from)) = SERVED
        .lock()
        .unwrap()
        .get(stream)
        .map(|s| (s.run.clone(), s.lease, s.from.clone()))
    else {
        return;
    };
    let id = cmd["commandId"].clone();
    let answer = move |stream: &str, result: Result<(), String>| {
        let mut reply = json!({"type":"reply","commandId":id,"accepted":result.is_ok()});
        if let Err(reason) = result {
            reply["reason"] = json!(reason);
        }
        hub_send(&frame(stream, reply));
    };
    if allowed(sync) != "control" {
        return answer(stream, Err(WATCHING.to_owned()));
    }
    // removed here while the other machine still showed it
    if crate::agent::get(&run.id).is_none() {
        return answer(stream, Err(NO_SUCH_RUN.to_owned()));
    }
    let kind = cmd["kind"].as_str().unwrap_or_default();
    eprintln!("remote control: {from} sent {kind:?} to run {}", run.id);
    if kind == "setMode" && bypasses(cmd["payload"]["mode"].as_str().unwrap_or_default()) {
        return answer(stream, Err(BYPASS.to_owned()));
    }
    if kind != "restart" {
        return answer(stream, run.command(lease, cmd).map_err(str::to_owned));
    }
    if !run.writes(lease) {
        return answer(stream, Err("not the writer".to_owned()));
    }
    // a retry after a lost answer finds it running, as it asked
    if run.running() {
        return answer(stream, Ok(()));
    }
    let (sync, stream) = (sync.clone(), stream.to_owned());
    tokio::spawn(async move {
        let result = crate::agent::restart(&sync, &run).await;
        answer(
            &stream,
            result.map_err(|e| e["error"].as_str().unwrap_or("refused").to_owned()),
        );
    });
}

pub fn owns(path: &str) -> bool {
    path.starts_with("/api/remote/")
}

/// `/api/remote/<node>`: what an agent may be started with there; `/runs` starts one; `/runs/<id>/ws` opens one;
/// `/move/<id>` is this machine's run `id` moving there: what it would carry, starting it, calling it off;
/// `/move-shell/<term>?session=` is what that conversation in the shell `term` would carry there;
/// `/runs/<id>/bring` is that machine's run `id` moving here, the same way; `/runs/<id>/images` gives it an image.
pub async fn serve(sync: &Sync, req: Request<Body>) -> Response {
    use crate::routes::json_response;
    let path = req.uri().path().to_owned();
    if let Some((node, id)) = ws_path(&path) {
        return match WebSocketUpgrade::from_request(req, &()).await {
            Ok(upgrade) => upgrade.on_upgrade(move |ws| watch(ws, node, id)),
            Err(e) => e.into_response(),
        };
    }
    let token = req.headers().get(crate::pty::TOKEN_HEADER);
    if token.and_then(|v| v.to_str().ok()) != Some(crate::pty::token()) {
        return json_response(401, json!({"error":"terminal token required"}));
    }
    let method = req.method().clone();
    let parts: Vec<&str> = path.split('/').collect();
    let answer = match (method, parts.as_slice()) {
        (Method::GET, ["", "api", "remote", node]) => {
            rpc::call(node, "machine.info", "", Value::Null).await
        }
        (Method::GET, ["", "api", "remote", node, "runs", run]) => {
            rpc::call(node, "run.read", "", json!({"run":run})).await
        }
        (Method::GET, ["", "api", "remote", node, "move", run]) => {
            handoff::preview(node, run, None).await
        }
        (Method::GET, ["", "api", "remote", node, "move-shell", term]) => {
            let session = req.uri().query().and_then(|q| q.strip_prefix("session="));
            handoff::preview_shell(sync, node, term, session).await
        }
        (Method::DELETE, ["", "api", "remote", _, "move", run]) => handoff::call_off(run),
        (Method::GET, ["", "api", "remote", node, "runs", run, "bring"]) => {
            handoff::bring_preview(node, run).await
        }
        (Method::DELETE, ["", "api", "remote", node, "runs", run, "bring"]) => {
            handoff::bring_call_off(node, run).await
        }
        (Method::POST, ["", "api", "remote", node, "runs", run, "images"]) => {
            let bytes = match crate::agent::images::read(req).await {
                Ok((_, bytes)) => bytes,
                Err((status, error)) => return json_response(status, json!({"error":error})),
            };
            match images::send(sync, node, run, bytes).await {
                Ok(held) => return json_response(201, held),
                Err(error) => Err(error),
            }
        }
        (Method::POST, ["", "api", "remote", node, rest @ ..]) => {
            let Ok(raw) = to_bytes(req.into_body(), 64 << 10).await else {
                return json_response(413, json!({"error":"body too large"}));
            };
            let body: Value = serde_json::from_slice(&raw).unwrap_or_default();
            match (rest, body["cmdId"].as_str()) {
                (["runs"], Some(cmd)) => rpc::call(node, "run.start", cmd, body.clone()).await,
                (["runs", run, "inbox"], Some(cmd)) => {
                    let message = json!({"run":run,"text":body["text"]});
                    rpc::call(node, "run.say", cmd, message).await
                }
                (["runs", run, "bring"], Some(cmd)) => {
                    handoff::bring(node, run, cmd, &body["text"]).await
                }
                (["runs"] | ["runs", _, "inbox" | "bring"], None) => {
                    return json_response(400, json!({"error":"cmdId required"}));
                }
                (["move", run], _) => handoff::begin(sync, node, run, &body).await,
                _ => return json_response(404, json!({"error":"not found"})),
            }
        }
        _ => return json_response(404, json!({"error":"not found"})),
    };
    match answer {
        Ok(result) => json_response(200, result),
        Err(error) => json_response(502, json!({"error":error})),
    }
}

/// `/api/remote/<node>/runs/<id>/ws` → (node, run id).
fn ws_path(path: &str) -> Option<(String, String)> {
    let rest = path.strip_prefix("/api/remote/")?;
    let mut parts = rest.split('/');
    let (node, runs, id, ws) = (parts.next()?, parts.next()?, parts.next()?, parts.next()?);
    (parts.next().is_none() && runs == "runs" && ws == "ws" && !node.is_empty() && !id.is_empty())
        .then(|| (node.to_owned(), id.to_owned()))
}

async fn close_with(ws: &mut WebSocket, code: u16, reason: &str) {
    let _ = ws
        .send(Message::Close(Some(CloseFrame {
            code,
            reason: reason.to_owned().into(),
        })))
        .await;
}

/// The viewer side: the same protocol as a local run's socket; the target decides what it may do.
async fn watch(mut ws: WebSocket, node: String, run: String) {
    let first = tokio::time::timeout(Duration::from_secs(5), ws.recv()).await;
    let hello = match first {
        Ok(Some(Ok(Message::Text(text)))) => serde_json::from_str::<Value>(&text).ok(),
        _ => None,
    };
    let Some(hello) = hello.filter(|a| a["type"] == "attach" && a["token"] == crate::pty::token())
    else {
        return close_with(&mut ws, CLOSE_AUTH, "unauthorized").await;
    };
    let stream = uuid::Uuid::new_v4().to_string();
    let (tx, mut rx) = mpsc::channel(QUEUE);
    VIEWERS.lock().unwrap().insert(stream.clone(), tx);
    let open = json!({"type":"stream.open","streamId":stream,"to":node,"runId":run,"role":hello["role"],"epoch":hello["epoch"],"afterSeq":hello["afterSeq"]});
    if !hub_send(&open) {
        VIEWERS.lock().unwrap().remove(&stream);
        // not GONE: the window retries once the hub is back
        return close_with(&mut ws, 1013, rpc::NO_HUB).await;
    }
    loop {
        tokio::select! {
            frame = rx.recv() => match frame {
                Some(f) if f["type"] == "stream.close" => {
                    let reason = f["reason"].as_str().unwrap_or("closed");
                    let code = if FINAL.contains(&reason) { CLOSE_GONE } else { 1013 };
                    close_with(&mut ws, code, reason).await;
                    break;
                }
                Some(f) => {
                    if ws.send(Message::Text(f.to_string().into())).await.is_err() {
                        break;
                    }
                }
                None => {
                    close_with(&mut ws, 1013, "hub disconnected").await;
                    break;
                }
            },
            message = ws.recv() => match message {
                Some(Ok(Message::Text(text))) => {
                    let msg = serde_json::from_str::<Value>(&text).unwrap_or(Value::Null);
                    if msg["type"] == "command"
                        && !hub_send(&json!({"type":"stream.cmd","streamId":stream,"cmd":msg}))
                    {
                        let reply = json!({"type":"reply","commandId":msg["commandId"],"accepted":false,"reason":rpc::NO_HUB});
                        if ws.send(Message::Text(reply.to_string().into())).await.is_err() {
                            break;
                        }
                    }
                }
                Some(Ok(Message::Close(_)) | Err(_)) | None => break,
                Some(Ok(_)) => {}
            },
        }
    }
    if VIEWERS.lock().unwrap().remove(&stream).is_some() {
        hub_send(&closed(&stream, "viewer left"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_remote_snapshot_keeps_the_latest_items() {
        for (n, dropped, kept, first) in [(150, 7, 100, 50), (40, 0, 40, 0)] {
            let items: Vec<_> = (0..n).map(|i| json!(i)).collect();
            let frame =
                capped(json!({"type":"snapshot","state":{"items":items,"droppedItems":dropped}}));
            let items = frame["state"]["items"].as_array().unwrap();
            assert_eq!((items.len(), items[0].as_u64()), (kept, Some(first)));
            assert_eq!(frame["state"]["droppedItems"], dropped + first);
        }
        let event = json!({"type":"event","payload":{"items":[1,2,3]}});
        assert_eq!(capped(event.clone()), event);
    }

    #[test]
    fn only_the_remote_run_socket_path_matches() {
        for (path, want) in [
            ("/api/remote/mac/runs/r1/ws", Some(("mac", "r1"))),
            ("/api/remote/mac/runs/r1", None),
            ("/api/remote//runs/r1/ws", None),
            ("/api/remote/mac/runs/r1/ws/x", None),
            ("/api/agent/runs/r1/ws", None),
        ] {
            let got = ws_path(path);
            assert_eq!(
                got.as_ref().map(|(a, b)| (a.as_str(), b.as_str())),
                want,
                "{path}"
            );
        }
    }

    #[test]
    fn only_a_machine_that_allows_control_grants_a_lease() {
        for (allowed, role, want) in [
            ("control", Some("writer"), (true, Claim::Take)),
            ("control", Some("writer-if-free"), (true, Claim::IfFree)),
            ("control", Some("viewer"), (true, Claim::Watch)),
            ("control", None, (false, Claim::Watch)),
            ("observe", Some("writer"), (false, Claim::Watch)),
        ] {
            assert_eq!(claim(allowed, role), want, "{allowed} {role:?}");
        }
    }

    #[test]
    fn a_mode_that_approves_everything_is_told_apart() {
        for (mode, want) in [
            ("yolo", true),
            ("auto-approve", true),
            ("bypassPermissions", true),
            ("dontAsk", true),
            ("auto", false),
            ("acceptEdits", false),
            ("plan", false),
        ] {
            assert_eq!(bypasses(mode), want, "{mode}");
        }
    }

    #[test]
    fn remote_control_is_off_unless_set() {
        for (raw, want) in [
            (json!(null), "off"),
            (json!("yes"), "off"),
            (json!("observe"), "observe"),
            (json!("control"), "control"),
        ] {
            assert_eq!(mode(&raw), want);
        }
    }
}
