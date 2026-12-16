use crate::agent::{CLOSE_AUTH, CLOSE_GONE};
use axum::extract::ws::{CloseFrame, Message, WebSocket};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::Path,
    sync::{LazyLock, Mutex},
    time::Duration,
};
use tokio::{sync::mpsc, task::AbortHandle};

// Watching an Agent View run on another machine, through the hub's socket: as the target this machine
// serves its runs' frames, as the viewer it relays a remote run to its own window.
const QUEUE: usize = 256;
const MAX_SERVED: usize = 16;
// a remote snapshot keeps the latest items only: the rest stay in the transcript
const REMOTE_ITEMS: usize = 100;
// the close reasons a window stops retrying on; any other (offline, too slow) reattaches
const NO_SUCH_RUN: &str = "no such run";
const OFF: &str = "remote control is off on that machine";
const FINAL: [&str; 2] = [NO_SUCH_RUN, OFF];

static HUB: Mutex<Option<mpsc::Sender<String>>> = Mutex::new(None);
static SERVED: LazyLock<Mutex<HashMap<String, AbortHandle>>> = LazyLock::new(Mutex::default);
static VIEWERS: LazyLock<Mutex<HashMap<String, mpsc::Sender<Value>>>> =
    LazyLock::new(Mutex::default);

/// What this machine lets other machines do with its runs: settings' `remoteControl`, `off` when unset.
pub fn mode(raw: &Value) -> &'static str {
    match raw.as_str() {
        Some("observe") => "observe",
        Some("control") => "control",
        _ => "off",
    }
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

fn disconnected() {
    *HUB.lock().unwrap() = None;
    for (_, task) in SERVED.lock().unwrap().drain() {
        task.abort();
    }
    // dropping a viewer's sender ends its window's socket, which then reconnects
    VIEWERS.lock().unwrap().clear();
}

/// Handles one `stream.*` message the hub sent this machine.
pub fn handle(root: &Path, message: &Value) {
    let Some(stream) = message["streamId"].as_str() else {
        return;
    };
    match message["type"].as_str() {
        Some("stream.open") => serve(root, stream, message),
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
            if let Some(task) = SERVED.lock().unwrap().remove(stream) {
                task.abort();
            }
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

/// The target side: attach to the run as a viewer and push its frames until the stream closes.
fn serve(root: &Path, stream: &str, message: &Value) {
    let settings = crate::settings::read(&crate::settings_file(root));
    if mode(&settings["remoteControl"]) == "off" {
        hub_send(&closed(stream, OFF));
        return;
    }
    let Some(run) = message["runId"].as_str().and_then(crate::agent::get) else {
        hub_send(&closed(stream, NO_SUCH_RUN));
        return;
    };
    if SERVED.lock().unwrap().len() >= MAX_SERVED {
        hub_send(&closed(stream, "too many viewers"));
        return;
    }
    let attached = run.attach(
        message["epoch"].as_str(),
        message["afterSeq"].as_u64(),
        false,
    );
    let id = stream.to_owned();
    let run_id = message["runId"].clone();
    let task = tokio::spawn(async move {
        let frame = |f: Value| json!({"type":"stream.frame","streamId":id,"frame":capped(f)});
        let mut ok = hub_send(&frame(json!({"type":"attached","runId":run_id,"lease":0})));
        for first in attached.first {
            ok = ok && hub_send(&frame(first));
        }
        let mut rx = attached.rx;
        while ok {
            let Some(event) = run.next_event(&mut rx).await else {
                break;
            };
            ok = hub_send(&frame(event));
        }
        SERVED.lock().unwrap().remove(&id);
        hub_send(&closed(&id, if ok { "run ended" } else { "hub too slow" }));
    });
    SERVED
        .lock()
        .unwrap()
        .insert(stream.to_owned(), task.abort_handle());
}

/// `/api/remote/<node>/runs/<id>/ws` → (node, run id).
pub fn ws_path(path: &str) -> Option<(String, String)> {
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

/// The viewer side: the same protocol as a local run's socket, watching only.
pub async fn watch(mut ws: WebSocket, node: String, run: String) {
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
    let open = json!({"type":"stream.open","streamId":stream,"to":node,"runId":run,"epoch":hello["epoch"],"afterSeq":hello["afterSeq"]});
    if !hub_send(&open) {
        VIEWERS.lock().unwrap().remove(&stream);
        // not GONE: the window retries once the hub is back
        return close_with(&mut ws, 1013, "not connected to the hub").await;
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
                    if msg["type"] == "command" {
                        let reply = json!({"type":"reply","commandId":msg["commandId"],"accepted":false,"reason":"watching only"});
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
