use std::{
    future::Future,
    net::SocketAddr,
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use super::{api::Api, *};
use crate::agent::{
    bots,
    connector::{self, Connector, Timing, http, protocol::Hello},
    runner::{self, Failure, Local, Offered, Transport},
};
use axum::{
    Json, Router,
    extract::{
        Path as RoutePath, Query, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    routing::{get, post},
};
use tokio::{sync::mpsc, task::JoinHandle};

const MESSAGE: &str = "1700000000.000001";
const THREAD: &str = "1699999990.000000";
/// Holds the history of C9 back until it gets a permit; true once it was asked for.
static HISTORY: (tokio::sync::Semaphore, std::sync::atomic::AtomicBool) = (
    tokio::sync::Semaphore::const_new(0),
    std::sync::atomic::AtomicBool::new(false),
);

/// Run `exercise` in a child test process with fake Claude: runs live in a process-wide registry.
fn in_child<F: Future<Output = ()>>(name: &str, exercise: impl FnOnce(PathBuf) -> F) {
    const TEST_ROOT: &str = "TRAME_SLACK_E2E_ROOT";
    if let Some(dir) = env::var_os(TEST_ROOT) {
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            tokio::time::timeout(Duration::from_secs(30), exercise(PathBuf::from(dir)))
                .await
                .unwrap();
        });
        return;
    }
    let root = env::temp_dir().join(format!("trame-slack-e2e-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&root).unwrap();
    let status = std::process::Command::new(env::current_exe().unwrap())
        .args([
            "--exact",
            &format!("agent::slack::e2e::{name}"),
            "--nocapture",
        ])
        .env(TEST_ROOT, &root)
        .env("TRAME_AGENT_VIEW", "1")
        .env(
            "TRAME_CLAUDE_BIN",
            concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/fake-claude.py"),
        )
        .env("FAKE_LOG", root.join("started"))
        .status();
    std::fs::remove_dir_all(root).unwrap();
    assert!(status.unwrap().success());
}

/// The Slack app a fake Slack serves: its bot user and bot ids, and its app id.
#[derive(Clone, Copy)]
struct App {
    user: &'static str,
    bot: &'static str,
    id: &'static str,
}

const SHARED: App = App {
    user: "U2",
    bot: "B1",
    id: "A1",
};

struct FakeSlack {
    app: App,
    addr: SocketAddr,
    socket: WebSocket,
    /// each post, with the token it came with as `_token` and its method as `_method`
    posted: mpsc::Receiver<Value>,
    /// the `chat.delete`s `posted` skipped
    deleted: usize,
    server: JoinHandle<()>,
}

impl FakeSlack {
    async fn envelope(&mut self, id: &str, kind: &str, payload: Value) {
        let frame = json!({"envelope_id":id,"type":kind,"payload":payload});
        self.socket
            .send(Message::Text(frame.to_string().into()))
            .await
            .unwrap();
        let ack = self
            .socket
            .recv()
            .await
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&ack).unwrap()["envelope_id"],
            id
        );
    }

    async fn mention(&mut self, event: &str, text: &str) {
        self.mention_from(event, "U1", "C1", text).await;
    }

    async fn mention_from(&mut self, event: &str, user: &str, channel: &str, text: &str) {
        let mention = json!({"type":"event_callback","team_id":"T1","api_app_id":self.app.id,"event_id":event,
            "event_time":SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs(),
            "event":{"type":"app_mention","channel":channel,"user":user,
                "text":format!("<@{}> {text}", self.app.user),"ts":"1700000000.000000"}});
        self.envelope(event, "events_api", mention).await;
    }

    /// A reply in a thread that mentions nobody.
    async fn reply_from(&mut self, event: &str, user: &str, channel: &str, text: &str) {
        let reply = json!({"type":"event_callback","team_id":"T1","api_app_id":self.app.id,"event_id":event,
            "event_time":SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs(),
            "event":{"type":"message","channel":channel,"user":user,"text":text,
                "ts":"1700000000.000000","thread_ts":THREAD}});
        self.envelope(event, "events_api", reply).await;
    }

    async fn click(&mut self, id: &str, card: &Value) {
        self.click_from(id, "U1", card).await;
    }

    /// Click the Stop message `card`.
    async fn click_from(&mut self, id: &str, user: &str, card: &Value) {
        // Trame registers the button once Slack has answered the post
        tokio::time::sleep(Duration::from_millis(200)).await;
        let button = &card["blocks"][0]["elements"][0];
        let channel = &card["channel"];
        let action = json!({"type":"block_actions","team":{"id":"T1"},"user":{"id":user},"channel":{"id":channel},
            "container":{"type":"message","channel_id":channel,"message_ts":MESSAGE},
            "message":{"bot_id":self.app.bot,"ts":MESSAGE},"actions":[button]});
        self.envelope(id, "interactive", action).await;
    }

    /// The first post whose text is `text`, skipping the others.
    async fn posted(&mut self, text: &str) -> Value {
        loop {
            let msg = self.posted.recv().await.unwrap();
            if msg["_method"] == "chat.delete" {
                self.deleted += 1;
            } else if msg["text"] == text {
                return msg;
            }
        }
    }

    /// Wait for a `chat.delete` of message `ts`.
    async fn deleted(&mut self) -> Value {
        if self.deleted > 0 {
            self.deleted -= 1;
            return json!({"ts":MESSAGE});
        }
        loop {
            let msg = self.posted.recv().await.unwrap();
            if msg["_method"] == "chat.delete" {
                return msg;
            }
        }
    }
}

/// Serve a fake Slack for `app`; its sockets arrive on the receiver as they open.
async fn serve(
    app: App,
) -> (
    SocketAddr,
    mpsc::Receiver<WebSocket>,
    mpsc::Receiver<Value>,
    JoinHandle<()>,
) {
    let tcp = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = tcp.local_addr().unwrap();
    let (connections, incoming) = mpsc::channel(1);
    let (posts, posted) = mpsc::channel::<Value>(64);
    let router = Router::new()
        .route(
            "/api/users.info",
            get(|| async {
                Json(json!({"ok":true,"user":{"profile":{"image_48":"https://avatars.example.com/u.png"}}}))
            }),
        )
        .route(
            // in C7 the app's bot spoke last, elsewhere someone else did
            "/api/conversations.replies",
            get(move |Query(query): Query<HashMap<String, String>>| async move {
                let last = if query["channel"] == "C7" { app.user } else { "U6" };
                Json(json!({"ok":true,"messages":[
                    {"ts":THREAD,"user":"U5","text":"asked"},
                    {"ts":"1699999999.000000","user":last,"text":"answered"},
                ]}))
            }),
        )
        .route(
            "/api/conversations.history",
            get(|Query(query): Query<HashMap<String, String>>| async move {
                if query["channel"] == "C9" {
                    HISTORY.1.store(true, std::sync::atomic::Ordering::SeqCst);
                    HISTORY.0.acquire().await.unwrap().forget();
                }
                Json(json!({"ok":true,"messages":[]}))
            }),
        )
        .route(
            "/socket",
            get(move |ws: WebSocketUpgrade| async move {
                ws.on_upgrade(move |socket| async move {
                    let _ = connections.send(socket).await;
                })
            }),
        )
        .route(
            "/api/{method}",
            post(
                move |RoutePath(method): RoutePath<String>,
                      headers: axum::http::HeaderMap,
                      Json(mut body): Json<Value>| {
                    let posts = posts.clone();
                    async move {
                        Json(match method.as_str() {
                            "auth.test" => {
                                json!({"ok":true,"user_id":app.user,"bot_id":app.bot,"team_id":"T1"})
                            }
                            "apps.connections.open" => {
                                json!({"ok":true,"url":format!("ws://{addr}/socket")})
                            }
                            "chat.postMessage" | "chat.update" | "chat.delete" => {
                                let channel = body["channel"].clone();
                                let token = headers
                                    .get("authorization")
                                    .and_then(|v| v.to_str().ok())
                                    .and_then(|v| v.strip_prefix("Bearer "))
                                    .unwrap_or_default()
                                    .to_owned();
                                body["_token"] = json!(token);
                                body["_method"] = json!(method);
                                posts.send(body).await.unwrap();
                                json!({"ok":true,"channel":channel,"ts":MESSAGE})
                            }
                            _ => panic!("unexpected method {method}"),
                        })
                    }
                },
            ),
        );
    let server = tokio::spawn(async move {
        axum::serve(tcp, router).await.unwrap();
    });
    (addr, incoming, posted, server)
}

/// Serve a fake Slack and hold the shared Slack app on `connector` until the socket opens.
async fn fake_slack(connector: Arc<Connector>) -> (FakeSlack, JoinHandle<()>) {
    let (addr, mut incoming, posted, server) = serve(SHARED).await;
    let config = Arc::new(Config {
        app_token: "fixture".into(),
        bot_token: "fixture".into(),
        team: "T1".into(),
        access: Access::Channel {
            channel: "C1".into(),
            user: "U1".into(),
        },
    });
    let api = Arc::new(Api::new(config).unwrap().with_test_endpoint(addr));
    let slack = tokio::spawn(async move {
        connector::hold_slack(api, connector, Ledger::memory(), None, Arc::default()).await;
    });
    let socket = incoming.recv().await.unwrap();
    let fake = FakeSlack {
        app: SHARED,
        addr,
        socket,
        posted,
        deleted: 0,
        server,
    };
    (fake, slack)
}

fn bot(name: &str, cwd: &Path) -> bots::Bot {
    bots::Bot {
        id: uuid::Uuid::new_v4().to_string(),
        name: name.into(),
        provider: crate::agent::run::Provider::Claude,
        cwd: Some(cwd.to_owned()),
        mode: Some("auto".into()),
        model: None,
        effort: None,
        others: std::collections::BTreeMap::new(),
        slack: true,
        sandbox: false,
        hook: "0".repeat(32),
        role: None,
        face: None,
        hue: None,
        project: None,
        instructions: None,
        has_image: false,
        slack_app: None,
    }
}

fn offering(bot: bots::Bot) -> Offered {
    Arc::new(move || vec![bot.clone()])
}

fn started(root: &Path) -> usize {
    std::fs::read_to_string(root.join("started"))
        .unwrap_or_default()
        .lines()
        .count()
}

async fn until(mut ready: impl FnMut() -> bool) {
    while !ready() {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[test]
fn slack_mention_and_stop_drive_one_child() {
    in_child(
        "slack_mention_and_stop_drive_one_child",
        |root| async move {
            let connector = Arc::new(Connector::new(Timing::default()));
            let (mut slack, holder) = fake_slack(connector.clone()).await;
            let runner = tokio::spawn(runner::serve(
                Arc::new(Local::new(connector.clone(), "Workshop".into())),
                "Workshop".into(),
                offering(bot("fixture", &root)),
                (slack.addr.port(), root.clone()),
                runner::RETRY,
            ));
            until(|| !connector.inventory().is_empty()).await;
            slack.mention("Ev1", "hang").await;
            slack.mention("Ev1", "hang").await;
            let card = slack.posted("fixture is working").await;
            assert!(card.to_string().contains("fixture on Workshop"));
            assert_eq!(
                card["blocks"][1]["elements"][0]["image_url"],
                "https://avatars.example.com/u.png"
            );
            let stop = slack.posted("Stop fixture").await;
            assert_eq!(stop["thread_ts"], "1700000000.000000");
            slack.click("clicked", &stop).await;
            let stopped = slack.posted("fixture stopped").await;
            assert_eq!(stopped["ts"], MESSAGE);
            assert_eq!(stopped["blocks"].as_array().unwrap().len(), 2);
            assert_eq!(
                slack.deleted().await["ts"],
                MESSAGE,
                "the Stop message goes"
            );
            assert_eq!(started(&root), 1);
            // a start that is refused says why on its card
            slack.mention("Ev2", "[effort=low]").await;
            let failed = slack.posted("fixture failed").await;
            assert_eq!(failed["blocks"][0]["text"], "text required, up to 64 KiB");
            // a bot at its limit stops a finished Slack run for the next mention
            for n in 3..=7 {
                slack.mention(&format!("Ev{n}"), "echo").await;
                slack.posted("fixture finished").await;
            }
            assert_eq!(started(&root), 6);
            for task in [holder, runner, slack.server] {
                task.abort();
            }
            crate::agent::shutdown();
        },
    );
}

/// The in-process transport, losing the first acks call and recording every polled delivery id.
struct LossyLocal {
    local: Local,
    lost: std::sync::atomic::AtomicBool,
    polled: Arc<Mutex<Vec<String>>>,
}

impl Transport for LossyLocal {
    async fn hello(&self, hello: &Hello) -> Result<(), Failure> {
        self.local.hello(hello).await
    }

    async fn poll(&self, rev: &str) -> Result<Vec<connector::protocol::Delivery>, Failure> {
        let deliveries = self.local.poll(rev).await?;
        let mut polled = self.polled.lock().unwrap();
        polled.extend(deliveries.iter().map(|d| d.id.clone()));
        Ok(deliveries)
    }

    async fn acks(&self, acks: &[connector::protocol::Ack]) -> Result<(), Failure> {
        if self.lost.swap(true, std::sync::atomic::Ordering::SeqCst) {
            self.local.acks(acks).await
        } else {
            Ok(())
        }
    }

    async fn events(&self, events: &[connector::protocol::Event]) -> Result<(), Failure> {
        self.local.events(events).await
    }
}

#[test]
fn one_connector_drives_two_machines() {
    in_child("one_connector_drives_two_machines", |root| async move {
        let connector = Arc::new(Connector::new(Timing {
            lease: Duration::from_millis(300),
            offline: Duration::from_millis(200),
            hold: Duration::from_millis(500),
            ..Timing::default()
        }));
        let (mut slack, holder) = fake_slack(connector.clone()).await;
        let port = slack.addr.port();
        let polled = Arc::new(Mutex::new(Vec::new()));
        let m1 = tokio::spawn(runner::serve(
            Arc::new(LossyLocal {
                local: Local::new(connector.clone(), "m1".into()),
                lost: false.into(),
                polled: polled.clone(),
            }),
            "m1".into(),
            offering(bot("alpha", &root)),
            (port, root.clone()),
            Duration::from_millis(50),
        ));
        // m2 said hello once and has not polled since
        let hello = Hello {
            version: connector::protocol::VERSION,
            machine: "m2".into(),
            bots: vec!["beta".into()],
            rev: "old".into(),
        };
        connector.hello("m2", hello).unwrap();
        until(|| connector.inventory().len() == 2).await;

        slack.mention("Ev1", "gamma: hi").await;
        let reply = slack.posted.recv().await.unwrap();
        assert!(reply["text"].as_str().unwrap().contains("alpha, beta"));
        slack.mention("Ev0", "alpha: help").await;
        let reply = slack.posted.recv().await.unwrap();
        assert!(reply["text"].as_str().unwrap().contains("effort=level]"));
        assert_eq!(started(&root), 0, "help starts nothing");

        // alpha runs on m1 once, though its first ack was lost and the start came back
        slack.mention("Ev2", "alpha: hang").await;
        let card = slack.posted("alpha is working").await;
        assert!(card.to_string().contains("alpha on m1"));
        until(|| polled.lock().unwrap().len() >= 2).await;
        let start = {
            let polled = polled.lock().unwrap();
            assert_eq!(polled[0], polled[1], "redelivered under the same id");
            polled[0].clone()
        };
        assert_eq!(started(&root), 1);

        let stop = slack.posted("Stop alpha").await;
        slack.click("clicked", &stop).await;
        let stopped = slack.posted("alpha stopped").await;
        let link = stopped["blocks"][1]["elements"]
            .as_array()
            .and_then(|e| e.last())
            .and_then(|e| e["text"].as_str())
            .unwrap();
        let run = link
            .split("/open-agent/")
            .nth(1)
            .and_then(|rest| rest.split('|').next())
            .unwrap()
            .to_owned();

        // a Stop for a finished turn is refused by the connector and by the runner
        assert_eq!(connector.stop(&start).unwrap_err(), "this run is over");
        let epoch = crate::agent::get(&run).unwrap().snapshot()["epoch"]
            .as_str()
            .unwrap()
            .to_owned();
        let refused = connector.stop_turn("m1", run, epoch, 1).await.unwrap();
        assert_eq!(refused.as_deref(), Some("this turn is no longer running"));

        // beta waits for m2, then runs once m2 polls over HTTP
        slack.mention("Ev3", "beta: hello").await;
        slack.posted("beta is waiting for m2").await;
        let tcp = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", tcp.local_addr().unwrap());
        let tokens = http::server::Tokens::from([("token-m2".to_owned(), "m2".to_owned())]);
        let server = tokio::spawn(async move {
            axum::serve(tcp, http::server::router(connector, tokens))
                .await
                .unwrap();
        });
        let client = reqwest::Client::new();
        for (token, status) in [("wrong", 401), ("token-m2", 409)] {
            let response = client
                .post(format!("{url}v1/connector/poll"))
                .bearer_auth(token)
                .json(&json!({"rev":"stale"}))
                .send()
                .await
                .unwrap();
            assert_eq!(response.status().as_u16(), status, "{token}");
        }
        let m2 = tokio::spawn(runner::serve(
            Arc::new(http::Remote::new(&url, "token-m2".into()).unwrap()),
            "m2".into(),
            offering(bot("beta", &root)),
            (port, root.clone()),
            Duration::from_millis(50),
        ));
        let finished = slack.posted("beta finished").await;
        assert!(finished.to_string().contains("beta on m2"));
        assert_eq!(
            finished["blocks"][0]["type"], "markdown",
            "the answer heads the card"
        );
        assert_eq!(started(&root), 2);
        for task in [holder, m1, m2, server, slack.server] {
            task.abort();
        }
        crate::agent::shutdown();
    });
}

#[test]
fn a_bots_own_app_starts_it_for_its_people_only() {
    in_child(
        "a_bots_own_app_starts_it_for_its_people_only",
        |root| async move {
            let connector = Arc::new(Connector::new(Timing::default()));
            let (mut shared, holder) = fake_slack(connector.clone()).await;
            let ada = bot("ada", &root);
            let app = App {
                user: "U9",
                bot: "B9",
                id: "A9",
            };
            let (addr, mut incoming, posted, server) = serve(app).await;
            let stored = Arc::new(Mutex::new(vec![own::Stored {
                bot: ada.id.clone(),
                name: "ada".into(),
                slack: true,
                team: "T1".into(),
                team_name: "Fixture".into(),
                app: Some("A9".into()),
                bot_user: "U9".into(),
                bot_name: "ada".into(),
                bot_slack: "B9".into(),
                app_token: "xapp-own".into(),
                bot_token: "xoxb-own".into(),
                allowed: vec!["U5".into()],
                anyone: false,
            }]));
            let load: own::Load = {
                let stored = stored.clone();
                Arc::new(move || Ok(stored.lock().unwrap().clone()))
            };
            // where a remote connector answers, only shared bots are listened for
            let beside = own::Apps::new(
                connector.clone(),
                "Workshop".into(),
                Ledger::memory(),
                load.clone(),
                true,
            )
            .with_test_endpoint(addr);
            beside.reconcile().await;
            assert!(beside.state(&ada.id).await.is_none());
            let apps = own::Apps::new(
                connector.clone(),
                "Workshop".into(),
                Ledger::memory(),
                load,
                false,
            )
            .with_test_endpoint(addr);
            apps.reconcile().await;
            let mut own_slack = FakeSlack {
                app,
                addr,
                socket: incoming.recv().await.unwrap(),
                posted,
                deleted: 0,
                server,
            };
            let runner = tokio::spawn(runner::serve(
                Arc::new(Local::new(connector.clone(), "Workshop".into())),
                "Workshop".into(),
                offering(ada.clone()),
                (own_slack.addr.port(), root.clone()),
                runner::RETRY,
            ));
            until(|| !connector.inventory().is_empty()).await;

            // a member not allowed is ignored; an allowed one starts ada in any channel, no name needed
            own_slack.mention_from("Ev1", "U6", "C7", "hang").await;
            own_slack.mention_from("Ev2", "U5", "C7", "hang").await;
            own_slack.mention_from("Ev2", "U5", "C7", "hang").await;
            let card = own_slack.posted.recv().await.unwrap();
            assert_eq!(
                (&card["text"], &card["channel"], &card["_token"]),
                (&json!("ada is starting"), &json!("C7"), &json!("xoxb-own"))
            );
            assert!(card.to_string().contains("Asked by <@U5>"));
            own_slack.posted("ada is working").await;
            let stop = own_slack.posted("Stop ada").await;
            own_slack.click_from("clicked", "U5", &stop).await;
            own_slack.posted("ada stopped").await;
            assert_eq!(started(&root), 1);

            // a reply that mentions nobody starts ada where she spoke last, not after someone else
            own_slack.reply_from("Ev3", "U5", "C8", "and then?").await;
            own_slack.reply_from("Ev4", "U5", "C7", "and then?").await;
            let card = own_slack.posted("ada is starting").await;
            assert_eq!(
                (&card["channel"], &card["thread_ts"]),
                (&json!("C7"), &json!(THREAD))
            );
            // fake Claude echoes its prompt: the thread came with the reply
            let done = own_slack.posted("ada finished").await;
            let answer = done["blocks"][0]["text"].as_str().unwrap();
            assert!(
                answer.contains("U9: answered") && answer.ends_with("and then?"),
                "{answer}"
            );
            assert_eq!(started(&root), 2);
            assert!(
                shared.posted.try_recv().is_err(),
                "the shared app stays quiet"
            );

            // a hub outage closes the socket, not the live run's card: Stop works once it is back
            own_slack.mention_from("Ev5", "U5", "C7", "hang").await;
            let stop = own_slack.posted("Stop ada").await;
            crate::agent::sharing::lose_hub(&ada.id, true);
            // not through the old socket before it closes, though
            own_slack.click_from("stale", "U5", &stop).await;
            tokio::time::sleep(Duration::from_millis(300)).await;
            while let Ok(card) = own_slack.posted.try_recv() {
                assert_ne!(card["text"], "ada stopped");
            }
            apps.reconcile().await;
            assert!(apps.state(&ada.id).await.is_none());
            // any stop drops what the queue no longer keeps
            assert!(connector.stop("no such start").is_err());
            crate::agent::sharing::lose_hub(&ada.id, false);
            apps.reconcile().await;
            own_slack.socket = incoming.recv().await.unwrap();
            own_slack.click_from("clicked-again", "U5", &stop).await;
            own_slack.posted("ada stopped").await;

            // someone removed from the list while Trame reads the conversation starts nothing
            own_slack.mention_from("Ev6", "U5", "C9", "hang").await;
            until(|| HISTORY.1.load(std::sync::atomic::Ordering::SeqCst)).await;
            stored.lock().unwrap()[0].allowed = vec!["U6".into()];
            apps.reconcile().await;
            own_slack.socket = incoming.recv().await.unwrap();
            while own_slack.posted.try_recv().is_ok() {}
            HISTORY.0.add_permits(1);
            tokio::time::sleep(Duration::from_millis(500)).await;
            assert!(own_slack.posted.try_recv().is_err());
            assert_eq!(started(&root), 3);

            // forgetting the app stops its listener
            stored.lock().unwrap().clear();
            apps.reconcile().await;
            assert!(apps.state(&ada.id).await.is_none());
            let closed =
                tokio::time::timeout(Duration::from_secs(5), own_slack.socket.recv()).await;
            assert!(
                !matches!(closed, Ok(Some(Ok(Message::Text(_))))),
                "the socket closes"
            );
            for task in [holder, runner, shared.server, own_slack.server] {
                task.abort();
            }
            crate::agent::shutdown();
        },
    );
}
