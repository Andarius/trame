//! An image for a prompt to a run on another machine: left on the hub as a move's package is, and picked up there.

use super::{
    handoff,
    rpc::{self, Answer},
};
use crate::{
    agent::{images, run::Run},
    sync::Sync,
};
use axum::body::Bytes;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::sync::oneshot;

/// Time for the largest image at half a megabit a second.
const UPLOAD: Duration = Duration::from_mins(1);
/// Shorter than its sender waits for the answer: none is held once that one gave up.
const PICK_UP: Duration = Duration::from_secs(50);

/// Gives the run `run` of the machine `node` an image for a prompt to come: `{id}`.
pub(super) async fn send(sync: &Sync, node: &str, run: &str, bytes: Bytes) -> Answer {
    send_within(UPLOAD, sync, node, run, bytes).await
}

async fn send_within(limit: Duration, sync: &Sync, node: &str, run: &str, bytes: Bytes) -> Answer {
    let (answer, asked) = oneshot::channel();
    let (sync, node, run) = (sync.clone(), node.to_owned(), run.to_owned());
    // goes on when its request is dropped, to take back what it left on the hub and there
    tokio::spawn(async move {
        let held = deliver(limit, &sync, &node, &run, bytes, &answer).await;
        if let Err(Ok(held)) = answer.send(held) {
            let params = json!({"run":run,"image":held["id"]});
            let _ = rpc::call(&node, "run.detach", "", params).await;
        }
    });
    asked
        .await
        .unwrap_or_else(|_| Err("the image could not be sent".to_owned()))
}

async fn deliver(
    limit: Duration,
    sync: &Sync,
    node: &str,
    run: &str,
    bytes: Bytes,
    answer: &oneshot::Sender<Answer>,
) -> Answer {
    let package = handoff::leave(sync, node, bytes, limit).await?;
    let held = if answer.is_closed() {
        Err("nobody waits for it any more".to_owned())
    } else {
        let params = json!({"run":run,"package":package});
        // that machine gets the image from the hub before it answers
        rpc::call_within(rpc::NESTED, node, "run.attach", "", params).await
    };
    handoff::forget(sync, &package).await;
    held.map_err(|e| match e.as_str() {
        rpc::NO_ANSWER => "no answer from that machine: send it again".to_owned(),
        _ => e,
    })
}

/// The target side: keeps the image another machine left on the hub, checked again here, for the run's next prompt.
pub(super) async fn attach(sync: &Sync, run: &Arc<Run>, params: &Value) -> Answer {
    let package = handoff::package(params, "package")?;
    let mut got = handoff::pick_up(sync, package, PICK_UP).await?;
    if !got.status().is_success() {
        return Err("the image is no longer on the hub: send it again".to_owned());
    }
    let mut bytes = Vec::new();
    // read no further than an image may go
    while bytes.len() <= images::MAX_BYTES
        && let Some(chunk) = got
            .chunk()
            .await
            .map_err(|e| format!("that machine could not get the image: {}", handoff::why(e)))?
    {
        bytes.extend_from_slice(&chunk);
    }
    let kind = images::check(&bytes).map_err(|(_, error)| error)?;
    Ok(json!({"id":run.hold_image(kind, &bytes)}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::{claude::Launch, run::Provider};
    use axum::{
        Json, Router,
        extract::{DefaultBodyLimit, Path},
        http::StatusCode,
        routing::{get, post},
    };
    use std::{collections::HashMap, sync::Mutex};

    #[derive(Default)]
    struct Gate {
        lock: tokio::sync::Mutex<()>,
        reached: tokio::sync::Notify,
    }

    impl Gate {
        async fn pass(&self) {
            // told to who waits now only
            self.reached.notify_waiters();
            drop(self.lock.lock().await);
        }
    }

    #[tokio::test]
    async fn an_image_reaches_a_run_only_under_control_and_never_stays_on_the_hub() {
        let packages = Arc::new(Mutex::new(HashMap::<String, Bytes>::new()));
        // each keeps the hub from answering while it is locked
        let (leaving, picking) = (Arc::new(Gate::default()), Arc::new(Gate::default()));
        let (left, asked_for) = (leaving.clone(), picking.clone());
        let (put, picked, dropped) = (packages.clone(), packages.clone(), packages.clone());
        let hub = Router::new()
            .route(
                "/api/handoffs",
                post(async move |bytes: Bytes| {
                    put.lock().unwrap().insert("p1".into(), bytes);
                    left.pass().await;
                    (StatusCode::CREATED, Json(json!({"id":"p1"})))
                }),
            )
            .route(
                "/api/handoffs/{id}",
                get(async move |Path(id): Path<String>| {
                    let held = picked.lock().unwrap().get(&id).cloned();
                    asked_for.pass().await;
                    held.ok_or(StatusCode::NOT_FOUND)
                })
                .delete(async move |Path(id): Path<String>| {
                    dropped.lock().unwrap().remove(&id);
                }),
            )
            .layer(DefaultBodyLimit::disable());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let serving = tokio::spawn(async { axum::serve(listener, hub).await });

        let dir = std::env::temp_dir().join(format!("trame-images-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let sync = Sync::new(dir.clone(), dir.join("settings"), "laptop".into(), true);
        // this process is both machines: what one asks through the hub comes back to it
        let (tx, mut rx) = tokio::sync::mpsc::channel::<String>(8);
        let connection = super::super::connected(tx);
        let there = sync.clone();
        let relaying = tokio::spawn(async move {
            while let Some(text) = rx.recv().await {
                super::super::handle(&there, &serde_json::from_str(&text).unwrap());
            }
        });
        let run = Run::new(
            uuid::Uuid::new_v4().to_string(),
            dir.clone(),
            Provider::Claude,
            None,
            Launch::default(),
            None,
            vec![],
        );
        crate::agent::runs()
            .lock()
            .unwrap()
            .insert(run.id.clone(), run.clone());

        let png = b"\x89PNG\r\n\x1a\n".to_vec();
        let large = [png.clone(), vec![0; images::MAX_BYTES]].concat();
        for (control, to, bytes, refused) in [
            ("control", &*run.id, png.clone(), None),
            (
                "observe",
                &run.id,
                png.clone(),
                Some("that machine only lets others watch its agents"),
            ),
            (
                "off",
                &run.id,
                png.clone(),
                Some("remote control is off on that machine"),
            ),
            ("control", "closed", png.clone(), Some("no such run")),
            (
                "control",
                &run.id,
                b"#!/bin/sh".to_vec(),
                Some("an image is a PNG, JPEG, WebP or GIF"),
            ),
            ("control", &run.id, large, Some("an image is up to 3.5 MiB")),
        ] {
            let settings = json!({"remoteControl":control,"hubApi":url,"hubApiToken":"t"});
            std::fs::write(&sync.settings, settings.to_string()).unwrap();
            let got = send(&sync, "mac", to, bytes.into()).await;
            assert_eq!(got.as_ref().err().map(String::as_str), refused);
            assert_eq!(
                got.is_ok_and(|held| held["id"].is_string()),
                refused.is_none()
            );
            assert!(packages.lock().unwrap().is_empty(), "left on the hub");
        }

        let settings = json!({"remoteControl":"control","hubApi":url,"hubApiToken":"t"});
        std::fs::write(&sync.settings, settings.to_string()).unwrap();
        let before = run.held_images();
        for gate in [&leaving, &picking] {
            let closed = gate.lock.lock().await;
            {
                let sending = send(&sync, "mac", &run.id, png.clone().into());
                tokio::select! {
                    got = sending => panic!("answered: {got:?}"),
                    () = gate.reached.notified() => {}
                }
            }
            assert!(!packages.lock().unwrap().is_empty());
            drop(closed);
            let taken_back = async {
                while !packages.lock().unwrap().is_empty() || run.held_images() != before {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            };
            let limit = Duration::from_secs(10);
            tokio::time::timeout(limit, taken_back).await.unwrap();
        }

        let closed = leaving.lock.lock().await;
        let slow = Duration::from_millis(100);
        let got = send_within(slow, &sync, "mac", &run.id, png.into()).await;
        assert_eq!(
            got.unwrap_err(),
            "could not reach the hub: it took too long"
        );
        drop(closed);

        crate::agent::runs().lock().unwrap().remove(&run.id);
        drop(connection);
        relaying.abort();
        serving.abort();
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
