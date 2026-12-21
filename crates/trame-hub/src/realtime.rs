use crate::{
    api::{Hub, with_db},
    streams::{QUEUE, Streams},
};
use axum::extract::ws::{CloseFrame, Message, WebSocket};
use postgres::{Config, NoTls, fallible_iterator::FallibleIterator as _};
use serde_json::Value;
use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{
    sync::{Notify, mpsc, watch},
    time::{Instant, sleep, sleep_until, timeout},
};

const DEBOUNCE: Duration = Duration::from_millis(200);
// a client that sends nothing for this long is half-open: close it
const IDLE: Duration = Duration::from_mins(1);
// a client that can't take a nudge this fast falls back to polling
const SEND: Duration = Duration::from_secs(10);

/// WebSocket fan-out: nudges carry the head revision only, never data.
pub(crate) struct Realtime {
    head: watch::Sender<i64>,
    changed: Notify,
    online: AtomicUsize,
    pub(crate) streams: Streams,
}

impl Realtime {
    pub(crate) fn new() -> Self {
        Self {
            head: watch::Sender::new(0),
            changed: Notify::new(),
            online: AtomicUsize::new(0),
            streams: Streams::default(),
        }
    }

    /// Nudges every socket with the current head revision.
    pub(crate) async fn broadcast(hub: &Arc<Hub>) -> anyhow::Result<()> {
        if hub.realtime.online.load(Ordering::SeqCst) == 0 {
            return Ok(());
        }
        let rev = with_db(Arc::clone(hub), crate::sync::head).await?;
        hub.realtime.head.send_replace(rev);
        Ok(())
    }
}

#[expect(clippy::print_stderr, reason = "stderr is the container log")]
fn listen(config: &Config, hub: &Arc<Hub>) {
    // one LISTEN connection for the hub, never one per device
    loop {
        let result = config.connect(NoTls).and_then(|mut client| {
            client.batch_execute("LISTEN changes")?;
            let mut notifications = client.notifications();
            let mut iter = notifications.blocking_iter();
            while iter.next()?.is_some() {
                hub.realtime.changed.notify_one();
            }
            Ok(())
        });
        if let Err(error) = result {
            eprintln!("realtime: LISTEN failed ({error}); retrying");
        }
        std::thread::sleep(Duration::from_secs(2));
    }
}

/// Starts the change listener and its debounced broadcast; needs a Tokio runtime.
#[expect(clippy::print_stderr, reason = "stderr is the container log")]
pub(crate) fn start(hub: &Arc<Hub>, config: Config) {
    let listener = Arc::clone(hub);
    std::thread::spawn(move || listen(&config, &listener));
    let hub = Arc::clone(hub);
    tokio::spawn(async move {
        loop {
            hub.realtime.changed.notified().await;
            // trailing debounce: a burst of writes is one nudge
            loop {
                tokio::select! {
                    () = sleep(DEBOUNCE) => break,
                    () = hub.realtime.changed.notified() => {},
                }
            }
            if let Err(error) = Realtime::broadcast(&hub).await {
                eprintln!("realtime: broadcast failed ({error:#})");
            }
        }
    });
}

fn changed(rev: i64) -> Message {
    Message::Text(format!("{{\"type\":\"changed\",\"rev\":{rev}}}").into())
}

async fn send(socket: &mut WebSocket, message: Message) -> bool {
    matches!(timeout(SEND, socket.send(message)).await, Ok(Ok(())))
}

/// Answers one client message; false ends the socket.
async fn answer(
    hub: &Arc<Hub>,
    socket: &mut WebSocket,
    node: &str,
    member: bool,
    text: &str,
) -> bool {
    let Ok(message) = serde_json::from_str::<Value>(text) else {
        return true;
    };
    match message["type"].as_str() {
        // run streams are for members' machines only
        Some(kind) if kind.starts_with("stream.") => {
            if !member {
                return true;
            }
            match hub.realtime.streams.handle(node, &message) {
                Some(reply) => send(socket, Message::Text(reply.to_string().into())).await,
                None => true,
            }
        }
        // and so are calls to another of the user's machines
        Some(kind) if kind.starts_with("rpc.") => {
            if !member {
                return true;
            }
            match hub.realtime.streams.call(node, &message) {
                Some(reply) => send(socket, Message::Text(reply.to_string().into())).await,
                None => true,
            }
        }
        Some("ping") => send(socket, Message::Text("{\"type\":\"pong\"}".into())).await,
        // a client back from a gap catches up with one nudge
        Some("hello") => {
            let Ok(rev) = with_db(Arc::clone(hub), crate::sync::head).await else {
                return true;
            };
            #[expect(clippy::cast_precision_loss, reason = "JS number comparison")]
            let stale = match &message["cursor"] {
                Value::Null => true,
                cursor => cursor.as_f64().is_some_and(|c| (rev as f64) > c),
            };
            !stale || send(socket, changed(rev)).await
        }
        _ => true,
    }
}

#[expect(clippy::print_stderr, reason = "stderr is the container log")]
pub(crate) async fn run(
    hub: Arc<Hub>,
    mut socket: WebSocket,
    node: String,
    member: Option<String>,
) {
    let online = hub.realtime.online.fetch_add(1, Ordering::SeqCst) + 1;
    eprintln!("ws: {node} connected ({online} online)");
    let (tx, mut outbox) = mpsc::channel(QUEUE);
    let conn = member
        .as_deref()
        .map(|user| hub.realtime.streams.join(&node, user, tx));
    let mut head = hub.realtime.head.subscribe();
    head.mark_unchanged();
    let mut deadline = Instant::now() + IDLE;
    loop {
        tokio::select! {
            result = head.changed() => {
                let rev = *head.borrow_and_update();
                if result.is_err() || !send(&mut socket, changed(rev)).await {
                    let _ = timeout(SEND, socket.send(Message::Close(Some(CloseFrame {
                        code: 1013,
                        reason: "backpressure — fall back to polling".into(),
                    })))).await;
                    break;
                }
            }
            () = sleep_until(deadline) => break,
            Some(out) = outbox.recv() => {
                if !send(&mut socket, out).await {
                    break;
                }
            }
            message = socket.recv() => {
                deadline = Instant::now() + IDLE;
                let keep = match message {
                    Some(Ok(Message::Text(text))) => answer(&hub, &mut socket, &node, conn.is_some(), text.as_str()).await,
                    Some(Ok(Message::Binary(bytes))) => {
                        answer(&hub, &mut socket, &node, conn.is_some(), &String::from_utf8_lossy(&bytes)).await
                    }
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => true,
                    Some(Ok(Message::Close(_)) | Err(_)) | None => false,
                };
                if !keep {
                    break;
                }
            }
        }
    }
    if let Some(conn) = conn {
        hub.realtime.streams.leave(&node, conn);
    }
    let online = hub.realtime.online.fetch_sub(1, Ordering::SeqCst) - 1;
    eprintln!("ws: {node} disconnected ({online} online)");
}

#[cfg(test)]
mod tests {
    use crate::{auth, testing::TestPg};
    use futures_util::{SinkExt as _, StreamExt as _};
    use serde_json::{Value, json};
    use std::time::Duration;
    use tokio_tungstenite::{connect_async, tungstenite::Message};

    type Socket = tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >;

    async fn next(ws: &mut Socket) -> Value {
        loop {
            let message = tokio::time::timeout(Duration::from_secs(3), ws.next())
                .await
                .expect("no message within timeout")
                .unwrap()
                .unwrap();
            if let Message::Text(text) = message {
                return serde_json::from_str(&text).unwrap();
            }
        }
    }

    async fn say(ws: &mut Socket, message: &Value) {
        ws.send(Message::Text(message.to_string().into()))
            .await
            .unwrap();
    }

    #[test]
    fn a_run_stream_crosses_the_hub_between_members_machines() {
        let t = TestPg::new();
        let mut client = t.client();
        let laptop = auth::mint(&mut client, "ws-laptop", Some(crate::testing::MEMBER)).unwrap();
        let mac = auth::mint(&mut client, "ws-mac", Some(crate::testing::MEMBER)).unwrap();
        let (_, guest) = auth::invite(&mut client, "Guest", "ws-guest").unwrap();
        let (hub, api, _) = t.hub_with(None, &crate::comment_links::WRITE_LIMITS);
        let config = t.config.clone();
        let base = t.rt.block_on(async move {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base = format!("ws://{}/ws?token=", listener.local_addr().unwrap());
            super::start(&hub, config);
            tokio::spawn(async move { axum::serve(listener, api).await });
            base
        });
        t.rt.block_on(async {
            let (mut laptop, _) = connect_async(format!("{base}{laptop}")).await.unwrap();
            let (mut mac, _) = connect_async(format!("{base}{mac}")).await.unwrap();
            let (mut guest, _) = connect_async(format!("{base}{guest}")).await.unwrap();
            let open =
                |to: &str| json!({"type":"stream.open","streamId":"s1","to":to,"runId":"r1"});
            // a guest's machine can't open a stream, nor be reached
            say(&mut guest, &open("ws-mac")).await;
            say(&mut laptop, &open("ws-guest")).await;
            assert_eq!(next(&mut laptop).await["reason"], "machine offline");
            say(&mut laptop, &open("ws-mac")).await;
            let forwarded = next(&mut mac).await;
            assert_eq!(
                (forwarded["type"].as_str(), forwarded["from"].as_str()),
                (Some("stream.open"), Some("ws-laptop"))
            );
            say(
                &mut mac,
                &json!({"type":"stream.frame","streamId":"s1","frame":{"type":"snapshot","seq":3}}),
            )
            .await;
            assert_eq!(next(&mut laptop).await["frame"]["seq"], 3);
            // the target leaving closes the viewer's stream
            drop(mac);
            assert_eq!(next(&mut laptop).await["reason"], "machine offline");
            say(&mut guest, &json!({"type":"ping"})).await;
            assert_eq!(
                next(&mut guest).await,
                json!({"type": "pong"}),
                "the guest got no stream message"
            );
        });
    }

    #[test]
    fn sockets_get_nudged_on_hello_and_on_changes() {
        let t = TestPg::new();
        let mut client = t.client();
        let token = auth::mint(&mut client, "ws-test", Some(crate::testing::MEMBER)).unwrap();
        client
            .execute(
                "insert into pages (title, origin) values ('ws page', 'ws-test')",
                &[],
            )
            .unwrap();
        let (hub, api, _) = t.hub_with(None, &crate::comment_links::WRITE_LIMITS);
        assert_eq!(t.call(&api, "GET", "/ws", &[], None).0, 426);
        let config = t.config.clone();
        let base = t.rt.block_on(async move {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base = format!("ws://{}/ws?token=", listener.local_addr().unwrap());
            super::start(&hub, config);
            tokio::spawn(async move { axum::serve(listener, api).await });
            base
        });
        let head = |client: &mut postgres::Client| -> i64 {
            client
                .query_one("select max(rev) from change_log", &[])
                .unwrap()
                .get(0)
        };
        let current = head(&mut client);
        t.rt.block_on(async {
            assert!(
                connect_async(format!("{base}wrong")).await.is_err(),
                "upgraded with a bad token"
            );

            // a stale cursor gets one catch-up nudge
            let (mut ws, _) = connect_async(format!("{base}{token}")).await.unwrap();
            say(&mut ws, &json!({"type": "hello", "cursor": 0})).await;
            assert_eq!(
                next(&mut ws).await,
                json!({"type": "changed", "rev": current})
            );

            // a current cursor stays silent: the pong is the first reply
            say(&mut ws, &json!({"type": "hello", "cursor": current})).await;
            say(&mut ws, &json!({"type": "ping"})).await;
            assert_eq!(next(&mut ws).await, json!({"type": "pong"}));
        });
        let (mut ws, mut other) = t.rt.block_on(async {
            let (ws, _) = connect_async(format!("{base}{token}")).await.unwrap();
            let (other, _) = connect_async(format!("{base}{token}")).await.unwrap();
            (ws, other)
        });
        // a burst of writes is one debounced nudge to every socket
        std::thread::sleep(Duration::from_millis(100));
        client
            .batch_execute("insert into pages (title, origin) values ('a', 't'); insert into pages (title, origin) values ('b', 't');")
            .unwrap();
        let rev = head(&mut client);
        t.rt.block_on(async {
            for socket in [&mut ws, &mut other] {
                assert_eq!(next(socket).await, json!({"type": "changed", "rev": rev}));
            }
            let quiet = tokio::time::timeout(Duration::from_millis(400), ws.next()).await;
            assert!(quiet.is_err(), "one burst, one nudge");
        });
    }
}
