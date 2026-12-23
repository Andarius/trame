mod common;
use base64::{Engine as _, engine::general_purpose::STANDARD};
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
fn restored_agent_stays_asleep_when_shown_and_resumes_on_enter() {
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
    let codex_home = bin.join(".codex");
    let standalone = codex_home.join("packages/standalone");
    let codex = standalone.join("current/bin/codex");
    std::fs::create_dir_all(codex.parent().unwrap()).unwrap();
    std::fs::write(
        &codex,
        r#"#!/bin/sh
set -eu
if [ ! -e updated ]; then
    printf '\033]7501;state=clear:id=startup/update\033\\\r\nUpdating Codex via `test`...\n'
    read -r answer
    touch updated
    exit 0
fi
printf 'resumed:%s:%s\n' "$1" "$2"
"#,
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for program in [bin.join("claude"), codex] {
            std::fs::set_permissions(program, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }
    let path = format!("{}:/usr/bin:/bin", bin.display());
    let osc_term = "6f0a2c1e-0000-4000-8000-000000000002";
    let codex_term = "6f0a2c1e-0000-4000-8000-000000000003";
    let osc_session = "6f0a2c1e-0000-4000-8000-0000000000ab";
    let saved = json!([
        {"id":term,"title":"api","cwd":dir,"card":null,"project":null,
         "agent":{"kind":"claude","session":session,"name":"billing-docs","named":true}},
        {"id":osc_term,"title":"osc","cwd":bin.join("gone"),"card":null,"project":null,
         "agent":{"kind":"claude","session":osc_session,"osc":{
             "pid":111,"argv":["claude","from-osc","two words"],"cwd":bin}}},
        {"id":codex_term,"title":"codex","cwd":dir,"card":CARD,"project":null,
         "agent":{"kind":"codex","session":session,"osc":{
             "pid":112,"argv":[standalone.join("releases/old/bin/codex"),"resume",session],"cwd":bin}}}
    ]);
    let t = TestDb::with_files(
        &[
            ("SHELL", "/bin/sh"),
            ("PATH", &path),
            ("HOME", bin.to_str().unwrap()),
            ("CODEX_HOME", codex_home.to_str().unwrap()),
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
        let before = before.as_array().unwrap();
        assert_eq!(before.len(), 3);
        assert!(before.iter().all(|r| r["asleep"] == true));
        let legacy = before.iter().find(|r| r["term"] == term).unwrap();
        assert_eq!(legacy["id"], session);
        assert_eq!(legacy["name"], "billing-docs");

        for (id, expected) in [
            (term, format!("resumed:--resume:{session}")),
            (osc_term, "resumed:from-osc:two words".to_owned()),
            (codex_term, format!("resumed:resume:{session}")),
        ] {
            let mut ws = attach(&base, id, &token, None).await;
            // shown, it stays asleep: the pane is told to keep its screen, and Enter wakes it
            let shown = read_until(&mut ws, |f| !f.control.is_empty()).await;
            assert!(
                shown.control[0]["sleep"]["since"].is_null(),
                "{}",
                shown.control[0]
            );
            assert!(
                sessions()
                    .await
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|r| r["term"] == id && r["asleep"] == true)
            );
            ws.send(Message::Binary(b"\r".to_vec().into()))
                .await
                .unwrap();
            if id == codex_term {
                let updating = read_until(&mut ws, |f| has(f, "Updating Codex via")).await;
                assert!(has(&updating, "Updating Codex via"));
                ws.send(Message::Binary(b"\r".to_vec().into()))
                    .await
                    .unwrap();
            }
            let output = read_until(&mut ws, |f| has(f, &expected)).await;
            assert!(has(&output, &expected));
        }
        assert!(bin.join("updated").is_file());
        assert_eq!(sessions().await, json!([]));
    });
    let _ = std::fs::remove_dir_all(&bin);
}

#[test]
fn suspended_agent_stops_and_resumes_on_enter() {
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
        let note = read_until(&mut ws, |f| has(f, "\x1b[?1003l")).await;
        let at = note
            .control
            .iter()
            .find(|c| c["type"] == "sleep")
            .expect("panes are told where the frozen screen ends")["sleep"]["at"]
            .as_u64()
            .unwrap();

        // a pane opened on it (here taking it over) stays asleep and freezes at the same point
        let mut ws = attach(&base, &term, &token, None).await;
        let opened = read_until(&mut ws, |f| !f.control.is_empty()).await;
        assert_eq!(opened.control[0]["sleep"]["at"], at);
        assert_eq!(sessions().await[0]["asleep"], true);

        // keys but Enter are dropped; Enter resumes the same conversation instead of reaching the shell
        ws.send(Message::Binary(b"x".to_vec().into()))
            .await
            .unwrap();
        ws.send(Message::Binary(b"\r".to_vec().into()))
            .await
            .unwrap();
        let resumed = format!("resumed:--resume:{session}");
        let woke = read_until(&mut ws, |f| {
            has(f, &resumed)
                && f.control
                    .iter()
                    .any(|c| c["type"] == "sleep" && c["sleep"].is_null())
        })
        .await;
        let wake = woke
            .control
            .iter()
            .find(|c| c["type"] == "sleep" && c["sleep"].is_null())
            .expect("panes are told it woke");
        assert!(
            wake["skip"].as_u64().unwrap() > at,
            "panes skip the shell's noise up to the restart"
        );
    });
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn osc_program_suspends_and_resumes_only_with_a_signed_report() {
    let t = TestDb::with_env(&[
        ("SHELL", "/bin/sh"),
        ("OSC7577_TOKEN", "inherited-test-token-123"),
    ]);
    let program = t.root.join("lazygit");
    let resume_cwd = t.root.join("resume dir");
    std::fs::create_dir(&resume_cwd).unwrap();
    std::fs::write(resume_cwd.join("resume-marker"), []).unwrap();
    let literal = r#"$(printf wrong); * "quote""#;
    let args = [program.to_str().unwrap(), "two words", "", literal];
    let argv = args.map(|arg| STANDARD.encode(arg)).join(",");
    let cwd = STANDARD.encode(resume_cwd.to_str().unwrap());
    let script = format!(
        r#"#!/bin/sh
set -eu
case "$OSC7577_TOKEN" in
    inherited-test-token-123|*[!A-Za-z0-9_-]*) exit 1 ;;
esac
[ "${{#OSC7577_TOKEN}}" -ge 22 ] && [ "${{#OSC7577_TOKEN}}" -le 64 ] || exit 1
printf 'osc-arg=<%s>\n' "$@"
if [ "${{OSC_TEST_MODE:-}}" = "" ]; then
    [ ! -f resume-marker ] || printf 'osc-resume-cwd\n'
    printf 'osc-resumed\n'
    exit 0
fi
body="pid=$$:time=$(date +%s):argv={argv}:cwd={cwd}"
if [ "$OSC_TEST_MODE" != forged ]; then
    if command -v sha256sum >/dev/null; then
        digest=$(printf '%s:%s' "$body" "$OSC7577_TOKEN" | sha256sum)
    else
        digest=$(printf '%s:%s' "$body" "$OSC7577_TOKEN" | shasum -a 256)
    fi
    mac=${{digest%% *}}
else
    mac=$(printf '%064d' 0)
fi
printf 'osc-owner=%s\n\033]7577;%s:mac=%s\033\\osc-ready\n' "$$" "$body" "$mac"
exec sleep 600
"#
    );
    std::fs::write(&program, script).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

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

        let terms_file = t.root.join("terms.json");
        let saved_terms = || serde_json::from_slice::<Vec<Value>>(&std::fs::read(&terms_file).unwrap()).unwrap();
        let sessions = || async {
            client
                .get(format!("{base}/api/term/sessions"))
                .header(TOKEN_HEADER, &token)
                .send()
                .await
                .unwrap()
                .json::<Vec<Value>>()
                .await
                .unwrap()
        };
        let expected_args =
            format!("osc-arg=<two words>\r\nosc-arg=<>\r\nosc-arg=<{literal}>\r\n");
        for (mode, expected_status) in [("forged", 409), ("key", 200), ("close", 200), ("missing-cwd", 200)] {
            let command =
                format!(r#"OSC_TEST_MODE={mode} "$PWD/lazygit" 'two words' '' '{literal}'"#);
            let opened = client
                .post(format!("{base}/api/term"))
                .header(TOKEN_HEADER, &token)
                .json(&json!({"cwd":t.root,"command":command}))
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json::<Value>()
                .await
                .unwrap();
            let term = opened["id"].as_str().unwrap();
            let mut ws = attach(&base, term, &token, None).await;
            let ready = read_until(&mut ws, |f| has(f, "osc-ready\r\n")).await;
            assert!(has(&ready, "osc-ready\r\n"));
            assert!(has(&ready, &expected_args));

            let response = client
                .post(format!("{base}/api/term/{term}/suspend"))
                .header(TOKEN_HEADER, &token)
                .send()
                .await
                .unwrap();
            assert_eq!(
                response.status(),
                expected_status,
                "{}",
                response.text().await.unwrap()
            );
            if expected_status == 200 {
                let sessions = sessions().await;
                let suspended = sessions
                    .iter()
                    .find(|r| r["term"] == term)
                    .unwrap();
                assert_eq!(suspended["asleep"], true);
                assert_eq!(suspended["suspended"], true);
                let saved = saved_terms().into_iter().find(|r| r["id"] == term).unwrap();
                let record = &saved["agent"]["osc"];
                let owner: u32 = String::from_utf8_lossy(&ready.output)
                    .split_once("osc-owner=")
                    .unwrap()
                    .1
                    .lines()
                    .next()
                    .unwrap()
                    .parse()
                    .unwrap();
                assert_eq!(record["pid"], owner);
                assert_eq!(record["argv"], json!(args));
                assert_eq!(record["cwd"], json!(resume_cwd));
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let permissions = std::fs::metadata(&terms_file)
                        .unwrap()
                        .permissions();
                    assert_eq!(permissions.mode() & 0o777, 0o600);
                }
            }

            if mode == "key" {
                ws.send(Message::Binary(b"\r".to_vec().into()))
                    .await
                    .unwrap();
                let resumed = read_until(&mut ws, |f| has(f, "osc-resumed\r\n")).await;
                assert!(has(
                    &resumed,
                    &format!("{expected_args}osc-resume-cwd\r\nosc-resumed\r\n")
                ));
            } else if mode == "missing-cwd" {
                std::fs::remove_dir_all(&resume_cwd).unwrap();
                let response = client
                    .post(format!("{base}/api/term/{term}/resume"))
                    .header(TOKEN_HEADER, &token)
                    .send()
                    .await
                    .unwrap();
                assert_eq!(response.status(), 200);
                let notice = "\x1b[2m[trame] cannot resume: the saved working directory is unavailable\x1b[0m\r\n";
                let failed = read_until(&mut ws, |f| has(f, notice)).await;
                assert!(has(&failed, notice));
                assert!(sessions().await.iter().all(|r| r["term"] != term || r["asleep"] == false));

                ws.send(Message::Binary(b"printf 'osc-shell-%d\\n' 17\r".to_vec().into()))
                    .await
                    .unwrap();
                let shell = read_until(&mut ws, |f| has(f, "osc-shell-17\r\n")).await;
                assert!(has(&shell, "osc-shell-17\r\n"));
                assert!(!has(&failed, "osc-resumed") && !has(&shell, "osc-resumed"));
            }

            let closed = client
                .delete(format!("{base}/api/term/{term}"))
                .header(TOKEN_HEADER, &token)
                .send()
                .await
                .unwrap();
            assert_eq!(closed.status(), 200);
            assert!(saved_terms().iter().all(|r| r["id"] != term));
        }
    });
}

#[test]
fn pi_agents_in_one_folder_each_show_their_own_session_state_and_model() {
    let dir = std::env::temp_dir().join(format!("trame-pi-{}", uuid::Uuid::new_v4().simple()));
    let (bin, agent, work) = (dir.join("bin"), dir.join("pi-agent"), dir.join("work"));
    for d in [&bin, &agent, &work] {
        std::fs::create_dir_all(d).unwrap();
    }
    let node = String::from_utf8(
        std::process::Command::new("sh")
            .args(["-c", "command -v node"])
            .output()
            .unwrap()
            .stdout,
    )
    .unwrap();
    // a stand-in `pi`: titled "pi" as pi is, it writes its session the way pi does once prompted, then waits
    let script = format!(
        "#!{}\nprocess.title = 'pi';\nconst fs = require('fs');\n\
         const cwd = process.cwd();\n\
         const dir = `${{process.env.PI_CODING_AGENT_DIR}}/sessions/--${{cwd.replace(/^\\//, '').replace(/[/\\\\:]/g, '-')}}--`;\n\
         fs.mkdirSync(dir, {{ recursive: true }});\n\
         const id = require('crypto').randomUUID();\n\
         const at = new Date().toISOString().replace(/[:.]/g, '-');\n\
         const line = (o) => JSON.stringify(o) + '\\n';\n\
         fs.writeFileSync(`${{dir}}/${{at}}_${{id}}.jsonl`, line({{ type: 'session', id, cwd }})\n\
           + line({{ type: 'model_change', provider: 'zai', modelId: 'glm-5.4' }})\n\
           + line({{ type: 'message', message: {{ role: 'user', content: [] }} }}));\n\
         setInterval(() => {{}}, 1000);\n",
        node.trim()
    );
    std::fs::write(bin.join("pi"), script).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(bin.join("pi"), std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let path = format!("{}:/usr/bin:/bin:/usr/sbin", bin.display());
    let t = TestDb::with_files(
        &[
            ("SHELL", "/bin/sh"),
            ("PATH", &path),
            ("HOME", dir.to_str().unwrap()),
            ("PI_CODING_AGENT_DIR", agent.to_str().unwrap()),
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
        let files = || {
            let mut files: Vec<_> = std::fs::read_dir(agent.join("sessions"))
                .into_iter()
                .flatten()
                .flatten()
                .flat_map(|d| std::fs::read_dir(d.path()).unwrap().flatten().map(|f| f.path()))
                .collect();
            files.sort();
            files
        };
        // two pi runs in the same folder, started apart (process start times are to the second on macOS)
        let mut terms = Vec::new();
        for n in 1..=2 {
            let opened = client
                .post(format!("{base}/api/term"))
                .header(TOKEN_HEADER, &token)
                .json(&json!({"cwd":work,"command":"pi"}))
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap();
            terms.push(opened["id"].as_str().unwrap().to_owned());
            let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
            while files().len() < n {
                assert!(tokio::time::Instant::now() < deadline, "pi {n} never wrote its session");
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            tokio::time::sleep(Duration::from_secs(3)).await;
        }
        let ids: Vec<String> = files()
            .iter()
            .map(|f| f.file_stem().unwrap().to_str().unwrap().rsplit_once('_').unwrap().1.to_owned())
            .collect();
        let state = |listed: &Value, term: &str| {
            let row = listed
                .as_array()
                .unwrap()
                .iter()
                .find(|r| r["term"] == term)
                .unwrap_or_else(|| panic!("{term} not listed in {listed}"))
                .clone();
            (row["agent"].clone(), row["id"].clone(), row["busy"].clone(), row["model"].clone())
        };
        let listed = sessions().await;
        for (term, id) in terms.iter().zip(&ids) {
            assert_eq!(state(&listed, term), (json!("pi"), json!(id), json!(true), json!("glm-5.4")));
        }
        // the first one replies: only it goes idle
        let mut first = std::fs::OpenOptions::new().append(true).open(&files()[0]).unwrap();
        std::io::Write::write_all(
            &mut first,
            b"{\"type\":\"message\",\"message\":{\"role\":\"assistant\",\"stopReason\":\"stop\",\"model\":\"glm-5.4\"}}\n",
        )
        .unwrap();
        let listed = sessions().await;
        assert_eq!(state(&listed, &terms[0]).2, json!(false));
        assert_eq!(state(&listed, &terms[1]).2, json!(true));
    });
    std::fs::remove_dir_all(&dir).ok();
}
