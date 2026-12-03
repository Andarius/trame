mod common;
use common::TestDb;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::time::Duration;
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Message, protocol::frame::coding::CloseCode},
};
use trame_local::pty::{CLOSE_AUTH, CLOSE_SUPERSEDED, TOKEN_HEADER};

const CARD: &str = "12345678-1234-4234-8234-123456789abc";

type Ws = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

struct Frames {
    output: Vec<u8>,
    control: Vec<Value>,
    close: Option<u16>,
}

/// Read until `done` holds or the socket closes; output, control frames and the close code.
async fn read_until(ws: &mut Ws, done: impl Fn(&Frames) -> bool) -> Frames {
    let mut frames = Frames {
        output: Vec::new(),
        control: Vec::new(),
        close: None,
    };
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while !done(&frames) {
        let next = tokio::time::timeout_at(deadline, ws.next()).await;
        match next.expect("timed out waiting for terminal frames") {
            Some(Ok(Message::Binary(b))) => frames.output.extend_from_slice(&b),
            Some(Ok(Message::Text(t))) => frames.control.push(serde_json::from_str(&t).unwrap()),
            Some(Ok(Message::Close(frame))) => {
                frames.close = frame.map(|f| u16::from(f.code));
                break;
            }
            Some(Ok(_)) => {}
            Some(Err(_)) | None => break,
        }
    }
    frames
}

fn has(frames: &Frames, needle: &str) -> bool {
    String::from_utf8_lossy(&frames.output).contains(needle)
}

async fn attach(base: &str, id: &str, token: &str, from: Option<u64>) -> Ws {
    let url = format!("{}/api/term/{id}/ws", base.replacen("http", "ws", 1));
    let (mut ws, _) = connect_async(url).await.unwrap();
    let auth = json!({"type":"auth","token":token,"from":from,"cols":100,"rows":30});
    ws.send(Message::Text(auth.to_string().into()))
        .await
        .unwrap();
    ws
}

#[test]
fn terminal_requires_token_and_streams_reattaches_and_closes() {
    // the server inherits an agent host's env, which its shells must not
    let t = TestDb::with_env(&[
        ("SHELL", "/bin/sh"),
        ("CLAUDECODE", "1"),
        ("ANTHROPIC_BASE_URL", "http://127.0.0.1:9"),
        ("CODEX_THREAD_ID", "x"),
    ]);
    let base = t.base_url();
    let cwd = t.root.to_str().unwrap().to_owned();
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let client = reqwest::Client::new();
        let token = client
            .get(format!("{base}/api/term/token"))
            .send()
            .await
            .unwrap();
        assert_eq!(token.headers()["cache-control"], "no-store");
        let token = token.json::<Value>().await.unwrap()["token"]
            .as_str()
            .unwrap()
            .to_owned();

        // the token endpoint is not readable from another local origin
        let cross = client
            .get(format!("{base}/api/term/token"))
            .header("sec-fetch-site", "same-site")
            .header("origin", "http://localhost:3000")
            .send()
            .await
            .unwrap();
        assert_eq!(cross.status(), 403);

        for (header, body, status) in [
            (None, json!({"cwd":cwd}), 401),
            (Some("wrong"), json!({"cwd":cwd}), 401),
            (Some(token.as_str()), json!({"cwd":"relative/dir"}), 400),
            (
                Some(token.as_str()),
                json!({"cwd":"/nonexistent-trame-test/missing"}),
                400,
            ),
            (Some(token.as_str()), json!({"cwd":cwd,"card":"not-a-card"}), 400),
            (Some(token.as_str()), json!({"cwd":cwd,"card":7}), 400),
            (Some(token.as_str()), json!({"cwd":cwd,"project":"not-a-project"}), 400),
        ] {
            let mut req = client.post(format!("{base}/api/term")).json(&body);
            if let Some(h) = header {
                req = req.header(TOKEN_HEADER, h);
            }
            assert_eq!(
                req.send().await.unwrap().status(),
                status,
                "{header:?} {body}"
            );
        }

        let created: Value = client
            .post(format!("{base}/api/term"))
            .header(TOKEN_HEADER, &token)
            .json(&json!({"cwd":cwd,"command":"printf 'ready-%s%s%s%s\\n' $((40+2)) \"$CLAUDECODE\" \"$ANTHROPIC_BASE_URL\" \"$CODEX_THREAD_ID\"","title":"probe","card":CARD,"project":CARD}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let id = created["id"].as_str().unwrap().to_owned();
        assert_eq!(created["title"], "probe");
        assert_eq!(created["card"], CARD);
        assert_eq!(created["project"], CARD);

        let mut bad = attach(&base, &id, "wrong", None).await;
        assert_eq!(
            read_until(&mut bad, |_| false).await.close,
            Some(CLOSE_AUTH)
        );

        // the command runs, then the shell stays for input
        let mut first = attach(&base, &id, &token, None).await;
        let frames = read_until(&mut first, |f| has(f, "ready-42\r\n")).await;
        assert_eq!(frames.control[0]["type"], "attach");
        assert_eq!(frames.control[0]["reset"], true);
        first
            .send(Message::Binary(b"echo typed-$((6*7))\n".to_vec().into()))
            .await
            .unwrap();
        assert!(has(
            &read_until(&mut first, |f| has(f, "typed-42")).await,
            "typed-42"
        ));

        let listed: Value = client
            .get(format!("{base}/api/term"))
            .header(TOKEN_HEADER, &token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(listed[0]["id"], id.as_str());
        assert_eq!(listed[0]["exited"], false);
        assert_eq!(listed[0]["card"], CARD);

        // a second attachment from offset 0 replays everything and supersedes the first
        let mut second = attach(&base, &id, &token, Some(0)).await;
        let replay = read_until(&mut second, |f| has(f, "typed-42")).await;
        assert!(has(&replay, "ready-42"));
        assert_eq!(replay.control[0]["reset"], false);
        assert_eq!(
            read_until(&mut first, |_| false).await.close,
            Some(CLOSE_SUPERSEDED)
        );

        let killed = client
            .delete(format!("{base}/api/term/{id}"))
            .header(TOKEN_HEADER, &token)
            .send()
            .await
            .unwrap();
        assert_eq!(killed.status(), 200);
        let end = read_until(&mut second, |_| false).await;
        assert!(end.control.iter().any(|c| c["type"] == "exit"));
        assert_eq!(end.close, Some(u16::from(CloseCode::Normal)));
        let again = client
            .delete(format!("{base}/api/term/{id}"))
            .header(TOKEN_HEADER, &token)
            .send()
            .await
            .unwrap();
        assert_eq!(again.status(), 404);
    });
}

#[test]
fn restored_agent_resumes_only_once_its_shell_is_shown() {
    let (term, session) = (
        "6f0a2c1e-0000-4000-8000-000000000001",
        "6f0a2c1e-0000-4000-8000-0000000000aa",
    );
    let dir = std::env::temp_dir();
    // a stand-in `claude` that prints what it was resumed with; HOME there too, so no ~/.profile puts the real one first
    let bin = dir.join(format!(
        "trame-fake-agent-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::write(bin.join("claude"), "#!/bin/sh\necho \"resumed:$1:$2\"\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(bin.join("claude"), std::fs::Permissions::from_mode(0o755))
            .unwrap();
    }
    let path = format!("{}:/usr/bin:/bin", bin.display());
    let saved = json!([{"id":term,"title":"api","cwd":dir,"card":null,"project":null,
        "agent":{"kind":"claude","session":session,"name":"billing-docs","named":true}}]);
    let t = TestDb::with_files(
        &[
            ("SHELL", "/bin/sh"),
            ("PATH", &path),
            ("HOME", bin.to_str().unwrap()),
        ],
        &[("terms.json", saved.to_string().as_bytes())],
    );
    let base = t.base_url();
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let client = reqwest::Client::new();
        let token = client
            .get(format!("{base}/api/term/token"))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["token"]
            .as_str()
            .unwrap()
            .to_owned();
        let sessions = || async {
            client
                .get(format!("{base}/api/term/sessions"))
                .header(TOKEN_HEADER, &token)
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap()
        };
        // listed under its name, not started
        let before = sessions().await;
        assert_eq!(before[0]["term"], term);
        assert_eq!(before[0]["id"], session);
        assert_eq!(before[0]["name"], "billing-docs");
        assert_eq!(before[0]["asleep"], true);

        let mut ws = attach(&base, term, &token, None).await;
        let resumed = format!("resumed:--resume:{session}");
        read_until(&mut ws, |f| has(f, &resumed)).await;
        assert_eq!(sessions().await, json!([]));
    });
    let _ = std::fs::remove_dir_all(&bin);
}

#[test]
fn suspended_agent_stops_and_resumes_on_a_key() {
    let session = "6f0a2c1e-0000-4000-8000-0000000000bb";
    let dir = std::env::temp_dir().join(format!("trame-suspend-{}", uuid::Uuid::new_v4().simple()));
    let (bin, claude) = (dir.join("bin"), dir.join("claude"));
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::create_dir_all(claude.join("sessions")).unwrap();
    // an idle stand-in `claude`: registers its session the way Claude Code does, then waits; resumed, it says so
    let script = format!(
        "#!/bin/sh\nif [ \"$1\" = --resume ]; then echo \"resumed:$1:$2\"; exit 0; fi\n\
         echo '{{\"pid\":'$$',\"sessionId\":\"{session}\",\"status\":\"idle\",\"name\":\"billing-docs\"}}' > {}/sessions/$$.json\n\
         exec sleep 600\n",
        claude.display()
    );
    std::fs::write(bin.join("claude"), script).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(bin.join("claude"), std::fs::Permissions::from_mode(0o755))
            .unwrap();
    }
    let path = format!("{}:/usr/bin:/bin", bin.display());
    let t = TestDb::with_files(
        &[
            ("SHELL", "/bin/sh"),
            ("PATH", &path),
            ("HOME", dir.to_str().unwrap()),
            ("CLAUDE_CONFIG_DIR", claude.to_str().unwrap()),
        ],
        &[],
    );
    let base = t.base_url();
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let client = reqwest::Client::new();
        let token = client
            .get(format!("{base}/api/term/token"))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["token"]
            .as_str()
            .unwrap()
            .to_owned();
        let post = |path: String, body: Value| {
            client
                .post(format!("{base}{path}"))
                .header(TOKEN_HEADER, &token)
                .json(&body)
                .send()
        };
        let sessions = || async {
            client
                .get(format!("{base}/api/term/sessions"))
                .header(TOKEN_HEADER, &token)
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap()
        };
        let opened = post("/api/term".into(), json!({"cwd":dir,"command":"claude"}))
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        let term = opened["id"].as_str().unwrap().to_owned();
        let mut ws = attach(&base, &term, &token, None).await;
        // wait until the agent registered and is listed as running
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        while sessions().await[0]["id"] != session {
            assert!(tokio::time::Instant::now() < deadline, "agent never listed");
            tokio::time::sleep(Duration::from_millis(200)).await;
        }

        // never while it works: flip its status to busy, then back to idle
        let file = std::fs::read_dir(claude.join("sessions"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let idle = std::fs::read_to_string(&file).unwrap();
        std::fs::write(&file, idle.replace("\"idle\"", "\"busy\"")).unwrap();
        let busy = post(format!("/api/term/{term}/suspend"), json!({}))
            .await
            .unwrap();
        assert_eq!(busy.status(), 409);
        std::fs::write(&file, &idle).unwrap();

        let r = post(format!("/api/term/{term}/suspend"), json!({}))
            .await
            .unwrap();
        assert_eq!(r.status(), 200, "{}", r.text().await.unwrap());
        let listed = sessions().await;
        assert_eq!(listed[0]["asleep"], true);
        assert_eq!(listed[0]["suspended"], true);
        assert_eq!(listed[0]["name"], "billing-docs");
        // suspending twice is refused
        let again = post(format!("/api/term/{term}/suspend"), json!({}))
            .await
            .unwrap();
        assert_eq!(again.status(), 409);
        read_until(&mut ws, |f| has(f, "suspended to free memory")).await;

        // a typed key resumes the same conversation instead of reaching the shell
        ws.send(Message::Binary(b"x".to_vec().into()))
            .await
            .unwrap();
        let resumed = format!("resumed:--resume:{session}");
        read_until(&mut ws, |f| has(f, &resumed)).await;
    });
    let _ = std::fs::remove_dir_all(&dir);
}
