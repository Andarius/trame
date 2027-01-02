mod common;
use common::TestDb;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::time::Duration;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message};
use trame_local::pty::TOKEN_HEADER;

type Ws = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

/// Frames received until `done` holds on the last one; panics on timeout.
async fn until(ws: &mut Ws, done: impl Fn(&Value) -> bool) -> Vec<Value> {
    let mut seen = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        let next = tokio::time::timeout_at(deadline, ws.next()).await;
        match next.expect("timed out waiting for agent frames") {
            Some(Ok(Message::Text(t))) => {
                let v: Value = serde_json::from_str(&t).unwrap();
                let stop = done(&v);
                seen.push(v);
                if stop {
                    return seen;
                }
            }
            Some(Ok(_)) => {}
            other => panic!("socket ended: {other:?}; seen {seen:?}"),
        }
    }
}

fn kind(k: &'static str) -> impl Fn(&Value) -> bool {
    move |v| v["kind"] == k
}

fn status(s: &'static str) -> impl Fn(&Value) -> bool {
    move |v| v["kind"] == "run.state" && v["payload"]["status"] == s
}

async fn attach(base: &str, run: &str, hello: Value) -> Ws {
    let url = format!("{}/api/agent/runs/{run}/ws", base.replacen("http", "ws", 1));
    let (mut ws, _) = connect_async(url).await.unwrap();
    ws.send(Message::Text(hello.to_string().into()))
        .await
        .unwrap();
    ws
}

/// Send a prompt-style command and return the server's reply to it.
async fn command(ws: &mut Ws, id: &str, epoch: &str, kind: &str, text: &str) -> Value {
    send(ws, id, epoch, kind, json!({"text":text})).await
}

async fn send(ws: &mut Ws, id: &str, epoch: &str, kind: &str, payload: Value) -> Value {
    let cmd = json!({"type":"command","commandId":id,"epoch":epoch,"kind":kind,"payload":payload});
    ws.send(Message::Text(cmd.to_string().into()))
        .await
        .unwrap();
    let frames = until(ws, |v| v["type"] == "reply" && v["commandId"] == id).await;
    frames.last().unwrap().clone()
}

/// The runs saved in `agent_runs`, once `want` holds on them or after 5 s (the writer is asynchronous).
fn saved_runs(t: &mut TestDb, want: impl Fn(&[Value]) -> bool) -> Vec<Value> {
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        let runs: Vec<Value> =
            t.db.query("select record from agent_runs order by id", &[])
                .unwrap()
                .into_iter()
                .map(|mut r| r["record"].take())
                .collect();
        if want(&runs) || std::time::Instant::now() > deadline {
            return runs;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn assistant_texts(frames: &[Value]) -> Vec<String> {
    frames
        .iter()
        .filter(|v| v["kind"] == "item.completed" && v["payload"]["kind"] == "assistant")
        .map(|v| v["payload"]["text"].as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn agent_view_can_be_turned_off() {
    let t = TestDb::with_env(&[("TRAME_AGENT_VIEW", "0")]);
    let rt = tokio::runtime::Runtime::new().unwrap();
    let status = rt.block_on(async {
        reqwest::get(format!("{}/api/agent/runs", t.base_url()))
            .await
            .unwrap()
            .status()
    });
    assert_eq!(status, 404);
}

#[test]
fn supervisor_runs_turns_denies_decisions_and_reconnects() {
    let fake = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/fake-claude.py");
    let log = trame_local::workspace().join(format!(
        ".scratch/agent-argv-{}.log",
        uuid::Uuid::new_v4().simple()
    ));
    let t = TestDb::with_env(&[
        ("TRAME_CLAUDE_BIN", fake),
        ("FAKE_LOG", log.to_str().unwrap()),
        // the launching agent's own session must not leak into the child
        ("CLAUDE_CODE_ENTRYPOINT", "cli"),
    ]);
    let base = t.base_url();
    let cwd = t.root.to_str().unwrap().to_owned();
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let http = reqwest::Client::new();
        let token = http.get(format!("{base}/api/term/token")).send().await.unwrap().json::<Value>().await.unwrap()["token"]
            .as_str()
            .unwrap()
            .to_owned();
        let unauthorized = http.post(format!("{base}/api/agent/runs")).json(&json!({"cwd":cwd})).send().await.unwrap();
        assert_eq!(unauthorized.status(), 401);
        let created = http
            .post(format!("{base}/api/agent/runs"))
            .header(TOKEN_HEADER, &token)
            .json(&json!({"cwd":cwd}))
            .send()
            .await
            .unwrap();
        assert_eq!(created.status(), 201);
        let created: Value = created.json().await.unwrap();
        let run = created["id"].as_str().unwrap().to_owned();
        let epoch = created["epoch"].as_str().unwrap().to_owned();

        // a run this machine holds opens straight on its agent view
        let direct = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().unwrap();
        let landing = direct.get(format!("{base}/open-agent/{run}")).send().await.unwrap();
        assert_eq!(landing.status(), 303);
        assert_eq!(landing.headers()["location"], format!("/?view=terminals&term=agent:{run}").as_str());
        let opened: Value = http.post(format!("{base}/api/open")).json(&json!({"agent_id":run})).send().await.unwrap().json().await.unwrap();
        assert_eq!(opened["query"], format!("view=terminals&term=agent:{run}"));
        assert_eq!(opened["opened"], false);

        let bad = attach(&base, &run, json!({"type":"attach","token":"nope","role":"writer"})).await;
        drop(bad);
        let mut w = attach(&base, &run, json!({"type":"attach","token":token,"role":"writer"})).await;
        let hello = until(&mut w, |v| v["type"] == "snapshot").await;
        assert_eq!(hello[0]["type"], "attached");
        // the CLI may be ready before this client attaches: the snapshot says so then
        if hello.last().unwrap()["state"]["status"] != "ready" {
            until(&mut w, status("ready")).await;
        }

        // two turns on one child
        assert_eq!(command(&mut w, "c1", &epoch, "prompt", "hello").await["accepted"], true);
        let turn = until(&mut w, kind("turn.finished")).await;
        assert!(turn.iter().any(|v| v["kind"] == "item.delta"));
        assert_eq!(assistant_texts(&turn), ["echo: hello"]);
        assert_eq!(turn.last().unwrap()["payload"]["outcome"], "success");
        // a retry gets the first answer again, whatever its epoch, and runs nothing: c3 below isn't refused as busy
        for (id, ep, want) in [("c1", epoch.as_str(), Value::Null), ("c1", "old", Value::Null), ("c2", "old", json!("stale epoch"))] {
            let r = command(&mut w, id, ep, "prompt", "again").await;
            assert_eq!((r["accepted"].clone(), r["reason"].clone()), (json!(want.is_null()), want));
        }

        // a tool the CLI asks about waits for the user's decision
        assert_eq!(command(&mut w, "c3", &epoch, "prompt", "write").await["accepted"], true);
        let asked = until(&mut w, kind("interaction.requested")).await;
        let request = asked.last().unwrap()["payload"]["requestId"].clone();
        let r = send(&mut w, "c3b", &epoch, "answer", json!({"requestId":request,"decision":"deny","message":"no"})).await;
        assert_eq!(r["accepted"], true);
        let turn = until(&mut w, kind("turn.finished")).await;
        assert_eq!(assistant_texts(&turn), ["Write deny: no"]);

        // a malformed frame is reported and skipped
        command(&mut w, "c4", &epoch, "prompt", "garbage").await;
        let turn = until(&mut w, kind("turn.finished")).await;
        assert!(turn.iter().any(|v| v["kind"] == "run.warning"));
        assert_eq!(assistant_texts(&turn), ["echo: garbage"]);

        // busy, then interrupted
        command(&mut w, "c5", &epoch, "prompt", "hang").await;
        assert_eq!(command(&mut w, "c6", &epoch, "prompt", "more").await["reason"], "busy");
        assert_eq!(command(&mut w, "c7", &epoch, "interrupt", "").await["accepted"], true);
        let turn = until(&mut w, kind("turn.finished")).await;
        assert_eq!(turn.last().unwrap()["payload"]["outcome"], "interrupted");
        let last_seq = turn.last().unwrap()["seq"].as_u64().unwrap();

        // a watcher reconnecting from a cursor gets the missed events, not a snapshot
        let mut watcher = attach(
            &base,
            &run,
            json!({"type":"attach","token":token,"role":"watcher","epoch":epoch,"afterSeq":last_seq - 2}),
        )
        .await;
        let replay = until(&mut watcher, |v| v["seq"].as_u64() == Some(last_seq)).await;
        assert_eq!(replay.iter().filter(|v| v["type"] == "event").count(), 2);
        assert!(replay.iter().all(|v| v["type"] != "snapshot"));
        assert_eq!(command(&mut watcher, "c8", &epoch, "prompt", "hi").await["reason"], "not the writer");

        // a stale cursor gets a snapshot with the whole state
        let mut stale = attach(&base, &run, json!({"type":"attach","token":token,"role":"watcher","epoch":"gone","afterSeq":1})).await;
        let snap = until(&mut stale, |v| v["type"] == "snapshot").await;
        let state = &snap.last().unwrap()["state"];
        assert_eq!(state["status"], "ready");
        assert_eq!(state["turn"], 4);
        assert_eq!(state["model"], "fake-model");

        // a second writer takes the lease over
        let mut w2 = attach(&base, &run, json!({"type":"attach","token":token,"role":"writer"})).await;
        until(&mut w2, |v| v["type"] == "snapshot").await;
        until(&mut w, |v| v["type"] == "lease").await;
        assert_eq!(command(&mut w, "c9", &epoch, "prompt", "hi").await["reason"], "not the writer");

        // a crash fails the run with the CLI's own message; a restart resumes the conversation
        command(&mut w2, "c10", &epoch, "prompt", "crash").await;
        let failed = until(&mut w2, status("failed")).await;
        assert!(failed.last().unwrap()["payload"]["error"].as_str().unwrap().contains("boom"));
        let session = state["sessionId"].as_str().unwrap().to_owned();
        let restarted = http
            .post(format!("{base}/api/agent/runs/{run}/restart"))
            .header(TOKEN_HEADER, &token)
            .send()
            .await
            .unwrap();
        assert_eq!(restarted.status(), 200);
        let snap = until(&mut w2, |v| v["type"] == "snapshot").await;
        let epoch2 = snap.last().unwrap()["epoch"].as_str().unwrap().to_owned();
        assert_ne!(epoch2, epoch);
        until(&mut w2, status("ready")).await;
        assert_eq!(command(&mut w2, "c11", &epoch2, "prompt", "back").await["accepted"], true);
        assert_eq!(assistant_texts(&until(&mut w2, kind("turn.finished")).await), ["echo: back"]);
        let runs: Vec<Value> = std::fs::read_to_string(&log)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        let argv = |i: usize| serde_json::from_value::<Vec<String>>(runs[i]["args"].clone()).unwrap();
        assert_eq!(runs.len(), 2);
        assert!(argv(0).windows(2).any(|w| w == ["--session-id", session.as_str()]));
        assert!(argv(1).windows(2).any(|w| w == ["--resume", session.as_str()]));
        assert_eq!(runs[0]["leaked"], json!([]));

        // stopping ends the child and the run
        let stopped = http
            .delete(format!("{base}/api/agent/runs/{run}"))
            .header(TOKEN_HEADER, &token)
            .send()
            .await
            .unwrap();
        assert_eq!(stopped.status(), 200);
        until(&mut w2, status("stopped")).await;
    });
    let _ = std::fs::remove_file(&log);
}

/// Start a run of the fake CLI and attach a writer once it is ready.
async fn ready_run(base: &str, token: &str, body: Value) -> (String, String, Ws) {
    let created: Value = reqwest::Client::new()
        .post(format!("{base}/api/agent/runs"))
        .header(TOKEN_HEADER, token)
        .json(&body)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let run = created["id"].as_str().unwrap().to_owned();
    let epoch = created["epoch"].as_str().unwrap().to_owned();
    let mut ws = attach(
        base,
        &run,
        json!({"type":"attach","token":token,"role":"writer"}),
    )
    .await;
    until(&mut ws, |frame| {
        status("ready")(frame) || frame["state"]["status"] == "ready"
    })
    .await;
    (run, epoch, ws)
}

/// Prompt `text`, wait for the request it raises and return its ID.
async fn ask(ws: &mut Ws, epoch: &str, id: &str, text: &str, want: &str) -> Value {
    command(ws, id, epoch, "prompt", text).await;
    let asked = until(ws, kind("interaction.requested")).await;
    let payload = &asked.last().unwrap()["payload"];
    assert_eq!(payload["kind"], want, "{text}");
    payload["requestId"].clone()
}

#[test]
fn decisions_reach_the_cli_once_and_expire_with_it() {
    let fake = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/fake-claude.py");
    let log = trame_local::workspace().join(format!(
        ".scratch/agent-argv-{}.log",
        uuid::Uuid::new_v4().simple()
    ));
    let t = TestDb::with_env(&[
        ("TRAME_CLAUDE_BIN", fake),
        ("FAKE_LOG", log.to_str().unwrap()),
    ]);
    let base = t.base_url();
    let cwd = t.root.to_str().unwrap().to_owned();
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let token = reqwest::get(format!("{base}/api/term/token")).await.unwrap().json::<Value>().await.unwrap()["token"]
            .as_str()
            .unwrap()
            .to_owned();
        let bad_mode = reqwest::Client::new()
            .post(format!("{base}/api/agent/runs"))
            .header(TOKEN_HEADER, &token)
            .json(&json!({"cwd":cwd,"mode":"bypassPermissions"}))
            .send()
            .await
            .unwrap();
        assert_eq!(bad_mode.status(), 400);
        let (run, epoch, mut w) = ready_run(&base, &token, json!({"cwd":cwd,"mode":"plan"})).await;
        let argv = std::fs::read_to_string(&log).unwrap();
        assert!(argv.contains(r#""--permission-mode", "plan""#), "{argv}");

        // allow, once
        let req = ask(&mut w, &epoch, "p1", "write", "permission").await;
        assert_eq!(send(&mut w, "a1", &epoch, "answer", json!({"requestId":req,"decision":"allow"})).await["accepted"], true);
        assert_eq!(assistant_texts(&until(&mut w, kind("turn.finished")).await), ["Write allow"]);
        let again = send(&mut w, "a2", &epoch, "answer", json!({"requestId":req,"decision":"deny"})).await;
        assert_eq!(again["reason"], "no such request");

        // a question gets its answers in the tool input
        let req = ask(&mut w, &epoch, "p2", "ask", "question").await;
        let bad = send(&mut w, "a3", &epoch, "answer", json!({"requestId":req,"decision":"answer","answers":{"Which db?":1}})).await;
        assert_eq!(bad["accepted"], false);
        let ok = send(&mut w, "a4", &epoch, "answer", json!({"requestId":req,"decision":"answer","answers":{"Which db?":"pg"}})).await;
        assert_eq!(ok["accepted"], true);
        assert_eq!(assistant_texts(&until(&mut w, kind("turn.finished")).await), [r#"answered {"Which db?": "pg"}"#]);

        // a plan is revised with feedback, then accepted; the CLI reports the mode it left plan for
        let req = ask(&mut w, &epoch, "p3", "plan", "plan").await;
        send(&mut w, "a5", &epoch, "answer", json!({"requestId":req,"decision":"revise","message":"smaller"})).await;
        assert_eq!(
            assistant_texts(&until(&mut w, kind("turn.finished")).await),
            ["ExitPlanMode deny: The user wants changes to the plan: smaller"]
        );
        let req = ask(&mut w, &epoch, "p4", "plan", "plan").await;
        send(&mut w, "a6", &epoch, "answer", json!({"requestId":req,"decision":"accept"})).await;
        let turn = until(&mut w, kind("turn.finished")).await;
        assert!(turn.iter().any(|v| v["kind"] == "run.info" && v["payload"]["mode"] == "default"));
        assert_eq!(assistant_texts(&turn), ["ExitPlanMode allow"]);

        // switching mode waits for the CLI's acknowledgement
        assert_eq!(send(&mut w, "m1", &epoch, "setMode", json!({"mode":"acceptEdits"})).await["accepted"], true);
        until(&mut w, |v| v["kind"] == "run.info" && v["payload"]["mode"] == "acceptEdits").await;
        assert_eq!(send(&mut w, "m2", &epoch, "setMode", json!({"mode":"bypassPermissions"})).await["reason"], "unknown mode");

        // the CLI's models arrive with initialize; a switch waits for its answer
        let snap: Value = reqwest::Client::new()
            .get(format!("{base}/api/agent/runs/{run}"))
            .header(TOKEN_HEADER, &token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(snap["state"]["models"][1]["value"], "sonnet");
        assert_eq!(snap["state"]["models"][0]["efforts"], json!(["low", "high", "max"]));
        send(&mut w, "md1", &epoch, "setModel", json!({"model":"sonnet"})).await;
        until(&mut w, |v| v["kind"] == "run.info" && v["payload"]["model"] == "claude-sonnet").await;
        assert_eq!(send(&mut w, "md2", &epoch, "setModel", json!({"model":"a b"})).await["reason"], "unknown model");

        // effort is a launch flag: setting it resumes the same conversation with it
        assert_eq!(send(&mut w, "e1", &epoch, "setEffort", json!({"effort":"high"})).await["accepted"], true);
        let restarted = until(&mut w, |v| v["type"] == "snapshot").await;
        let epoch = restarted.last().unwrap()["epoch"].as_str().unwrap().to_owned();
        until(&mut w, status("ready")).await;
        let last = std::fs::read_to_string(&log).unwrap().lines().last().unwrap().to_owned();
        for flag in [r#""--effort", "high""#, r#""--model", "claude-sonnet""#, r#""--resume""#] {
            assert!(last.contains(flag), "{flag} in {last}");
        }

        // a withdrawn request can't be answered late
        command(&mut w, "p5", &epoch, "prompt", "cancelme").await;
        let turn = until(&mut w, kind("turn.finished")).await;
        let cancelled = turn.iter().find(|v| v["kind"] == "interaction.cancelled").unwrap();
        let late = send(&mut w, "a7", &epoch, "answer", json!({"requestId":cancelled["payload"]["requestId"],"decision":"allow"})).await;
        assert_eq!(late["reason"], "no such request");

        // interrupting a pending question withdraws it
        ask(&mut w, &epoch, "p6", "ask", "question").await;
        send(&mut w, "i1", &epoch, "interrupt", json!({})).await;
        let turn = until(&mut w, kind("turn.finished")).await;
        assert!(turn.iter().any(|v| v["kind"] == "interaction.cancelled"));
        assert_eq!(turn.last().unwrap()["payload"]["outcome"], "interrupted");

        // a client reconnecting while a decision is pending sees it in the snapshot; the old writer can't answer
        let req = ask(&mut w, &epoch, "p7", "write", "permission").await;
        let mut w2 = attach(&base, &run, json!({"type":"attach","token":token,"role":"writer"})).await;
        let snap = until(&mut w2, |v| v["type"] == "snapshot").await;
        let pending = &snap.last().unwrap()["state"]["interactions"];
        assert_eq!(pending.as_array().unwrap().len(), 1);
        assert_eq!(pending[0]["requestId"], req);
        let stale = send(&mut w, "a8", &epoch, "answer", json!({"requestId":req,"decision":"allow"})).await;
        assert_eq!(stale["reason"], "not the writer");

        // stopping the run expires what it was waiting on
        reqwest::Client::new()
            .delete(format!("{base}/api/agent/runs/{run}"))
            .header(TOKEN_HEADER, &token)
            .send()
            .await
            .unwrap();
        let end = until(&mut w2, status("stopped")).await;
        assert!(end.iter().any(|v| v["kind"] == "interaction.cancelled" && v["payload"]["reason"] == "exited"));
    });
    let _ = std::fs::remove_file(&log);
}

#[test]
fn runs_come_back_stopped_with_their_history_and_hand_off_to_a_terminal() {
    let fake = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/fake-claude.py");
    let log = trame_local::workspace().join(format!(
        ".scratch/agent-argv-{}.log",
        uuid::Uuid::new_v4().simple()
    ));
    let session = "5f1c2b9a-7d3e-4c1a-9b2f-0e8d6a4c3b21";
    let cwd = trame_local::workspace().join(".scratch");
    let records =
        json!([{"id":"r1","provider":"claude","cwd":cwd,"sessionId":session,"mode":"plan"}])
            .to_string();
    let transcript = [
        json!({"type":"user","timestamp":"2026-11-25T10:00:00Z","message":{"role":"user","content":"fix the cart"}}),
        json!({"type":"assistant","timestamp":"2026-11-25T10:00:05Z","message":{"role":"assistant","content":[{"type":"text","text":"Fixed."}]}}),
    ]
    .map(|l| l.to_string())
    .join("\n")
        + "\n";
    let transcript_path = format!("claude-projects/-work-acme/{session}.jsonl");
    let mut t = TestDb::with_files(
        &[
            ("TRAME_CLAUDE_BIN", fake),
            ("FAKE_LOG", log.to_str().unwrap()),
            ("SHELL", "/bin/sh"),
        ],
        &[
            ("agent-runs.json", records.as_bytes()),
            (transcript_path.as_str(), transcript.as_bytes()),
        ],
    );
    let base = t.base_url();
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let http = reqwest::Client::new();
        let token = reqwest::get(format!("{base}/api/term/token"))
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["token"]
            .as_str()
            .unwrap()
            .to_owned();
        let get = |path: String| {
            http.get(format!("{base}{path}"))
                .header(TOKEN_HEADER, &token)
                .send()
        };
        let post = |path: String, body: Value| {
            http.post(format!("{base}{path}"))
                .header(TOKEN_HEADER, &token)
                .json(&body)
                .send()
        };

        // restored, not restarted: stopped, with the transcript's history and nothing spawned
        let listed: Value = get("/api/agent/runs".into())
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(listed[0]["status"], "stopped");
        let snap: Value = get("/api/agent/runs/r1".into())
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let texts: Vec<&str> = snap["state"]["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|i| i["text"].as_str())
            .collect();
        assert_eq!(texts, ["fix the cart", "Fixed."]);
        assert!(!log.exists(), "nothing runs until the user resumes");

        // resuming restores its mode, and a second writer for the same conversation is refused
        assert_eq!(
            post("/api/agent/runs/r1/restart".into(), json!({}))
                .await
                .unwrap()
                .status(),
            200
        );
        let mut w = attach(
            &base,
            "r1",
            json!({"type":"attach","token":token,"role":"writer"}),
        )
        .await;
        let hello = until(&mut w, status("ready")).await;
        let epoch = hello.iter().find(|v| v["type"] == "snapshot").unwrap()["epoch"]
            .as_str()
            .unwrap()
            .to_owned();
        let argv = std::fs::read_to_string(&log).unwrap();
        assert!(
            argv.contains(&format!(r#""--resume", "{session}""#))
                && argv.contains(r#""--permission-mode", "plan""#),
            "{argv}"
        );
        let twice = post(
            "/api/agent/runs".into(),
            json!({"cwd":cwd,"resume":session}),
        )
        .await
        .unwrap();
        assert_eq!(twice.status(), 409);
        assert_eq!(twice.json::<Value>().await.unwrap()["run"], "r1");

        // a busy run stays; an idle one moves to a Trame shell running the same conversation
        command(&mut w, "h1", &epoch, "prompt", "hang").await;
        assert_eq!(
            post("/api/agent/runs/r1/handoff".into(), json!({}))
                .await
                .unwrap()
                .status(),
            409
        );
        send(&mut w, "h2", &epoch, "interrupt", json!({})).await;
        until(&mut w, kind("turn.finished")).await;
        let moved = post("/api/agent/runs/r1/handoff".into(), json!({}))
            .await
            .unwrap();
        assert_eq!(moved.status(), 200);
        let term = moved.json::<Value>().await.unwrap()["term"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_ne!(term, "");
        assert_eq!(
            get("/api/agent/runs/r1".into()).await.unwrap().status(),
            404
        );
        // a shell without Claude in it has nothing to hand over
        let none = post("/api/agent/handoff".into(), json!({"term":term}))
            .await
            .unwrap();
        assert_eq!(none.status(), 404);
    });
    // the old JSON file was taken over once, and the handed-off run is no longer saved
    assert!(!t.root.join("agent-runs.json").exists());
    assert_eq!(saved_runs(&mut t, <[Value]>::is_empty), Vec::<Value>::new());
    let _ = std::fs::remove_file(&log);
}

/// An idle `codex`, which only its arguments name. Ctrl+C ends it, after a first one that starts a turn in the
/// rollout `TURN` names, if any.
const IDLE_CODEX: &str = r#"#!/usr/bin/perl
$SIG{INT} = sub {
    my $turn = delete $ENV{TURN} or exit 130;
    open(my $rollout, ">>", $turn);
    print $rollout qq({"type":"event_msg","payload":{"type":"task_started"}}\n);
};
sleep 600 while 1;
"#;

/// A server whose shells run that stand-in.
struct CodexShells {
    t: TestDb,
    base: String,
    token: String,
    client: reqwest::Client,
    // dropped last, once nothing writes there
    files: Files,
}

/// `CODEX_HOME` and the stand-in's log, gone when dropped.
struct Files(std::path::PathBuf);

impl Drop for Files {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

impl CodexShells {
    fn start() -> Self {
        let fake = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/fake-codex.py");
        let files = Files(
            trame_local::workspace()
                .join(format!(".scratch/codex-{}", uuid::Uuid::new_v4().simple())),
        );
        std::fs::create_dir(&files.0).unwrap();
        let t = TestDb::with_env(&[
            ("TRAME_CODEX_BIN", fake),
            ("FAKE_LOG", files.0.join("log").to_str().unwrap()),
            ("SHELL", "/bin/bash"),
            ("CODEX_HOME", files.0.to_str().unwrap()),
            ("HOME", files.0.to_str().unwrap()),
        ]);
        // what a resume finds: never this machine's own
        let codex = files.0.join("codex");
        std::fs::write(&codex, IDLE_CODEX).unwrap();
        std::fs::set_permissions(&codex, std::os::unix::fs::PermissionsExt::from_mode(0o755))
            .unwrap();
        std::fs::write(files.0.join(".bash_profile"), "PATH=$HOME:$PATH\n").unwrap();
        let base = t.base_url();
        let token = tokio::runtime::Runtime::new()
            .unwrap()
            .block_on(terminal_token(&base));
        Self {
            t,
            base,
            token,
            client: reqwest::Client::new(),
            files,
        }
    }

    /// Conversation `id`'s rollout, where Codex writes it, in the middle of a turn or not.
    fn rollout(&self, id: &str, working: bool) -> std::path::PathBuf {
        let (secs, _) = uuid::Uuid::parse_str(id)
            .unwrap()
            .get_timestamp()
            .unwrap()
            .to_unix();
        let day = chrono::DateTime::from_timestamp(secs.cast_signed(), 0)
            .unwrap()
            .with_timezone(&chrono::Local)
            .format("%Y/%m/%d")
            .to_string();
        let dir = self.files.0.join("sessions").join(day);
        std::fs::create_dir_all(&dir).unwrap();
        let mut lines =
            json!({"type":"session_meta","payload":{"id":id,"cwd":self.t.root}}).to_string();
        if working {
            lines += "\n{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_started\"}}";
        }
        let file = dir.join(format!("rollout-2025-06-24T10-00-00-{id}.jsonl"));
        std::fs::write(&file, lines + "\n").unwrap();
        file
    }

    async fn post(&self, path: &str, body: Value) -> (u16, Value) {
        let answer = self
            .client
            .post(format!("{}{path}", self.base))
            .header(TOKEN_HEADER, &self.token)
            .json(&body)
            .send()
            .await
            .unwrap();
        (answer.status().as_u16(), answer.json().await.unwrap())
    }

    async fn get(&self, path: &str) -> Value {
        self.client
            .get(format!("{}{path}", self.base))
            .header(TOKEN_HEADER, &self.token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap()
    }

    /// The conversations open in the shell `term`.
    async fn open(&self, term: &str) -> Vec<String> {
        let all = self.get("/api/term/sessions").await;
        let here = all.as_array().unwrap().iter().filter(|s| s["term"] == term);
        here.map(|s| s["id"].as_str().unwrap().to_owned()).collect()
    }

    /// A shell running Codex once per entry of `args`, all but the last in the background.
    async fn shell(&self, args: &[&str]) -> String {
        let runs: Vec<String> = args.iter().map(|a| self.codex(a)).collect();
        self.run(&runs.join(" & "), args.len()).await
    }

    /// The command of a stand-in, run by an interpreter as npm's `codex` is.
    fn codex(&self, args: &str) -> String {
        format!("perl {} {args}", self.files.0.join("codex").display())
    }

    /// A shell running `command`, once it shows `agents` of them.
    async fn run(&self, command: &str, agents: usize) -> String {
        let (_, shell) = self
            .post("/api/term", json!({"cwd":self.t.root,"command":command}))
            .await;
        let term = shell["id"].as_str().unwrap().to_owned();
        for _ in 0..100 {
            if self.open(&term).await.len() == agents {
                return term;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("Codex did not start in {term}");
    }

    async fn leave(&self, term: &str, seen: Value) -> (u16, String) {
        let mut body = seen;
        body["term"] = json!(term);
        let (status, answer) = self.post("/api/agent/handoff", body).await;
        let told = if status == 201 { "sessionId" } else { "error" };
        (status, answer[told].as_str().unwrap().to_owned())
    }
}

async fn terminal_token(base: &str) -> String {
    let token = reqwest::get(format!("{base}/api/term/token"))
        .await
        .unwrap();
    token.json::<Value>().await.unwrap()["token"]
        .as_str()
        .unwrap()
        .to_owned()
}

#[test]
fn a_codex_leaves_its_shell_only_as_the_user_saw_it() {
    const IDLE: &str = "0197a1f2-0000-7000-8000-0000000000cc";
    const WORKING: &str = "0197a1f2-0000-7000-8000-0000000000c1";
    const UNTOLD: &str = "0197a1f2-0000-7000-8000-0000000000c2";
    const GONE: &str = "0197a1f2-0000-7000-8000-0000000000c3";
    const OTHER: &str = "0197a1f2-0000-7000-8000-0000000000c4";
    const ELSEWHERE: &str = "0197a1f2-0000-7000-8000-0000000000c5";
    const SENT: &str = "0197a1f2-0000-7000-8000-0000000000c6";
    let c = CodexShells::start();
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        c.rollout(IDLE, false);
        c.rollout(WORKING, true);
        for id in [OTHER, ELSEWHERE] {
            c.rollout(id, false);
        }
        let gone = c.rollout(GONE, false);
        std::fs::remove_file(&gone).unwrap();
        std::os::unix::fs::symlink("/nowhere", &gone).unwrap();
        let resume = |id: &str| format!("resume {id}");
        for (args, seen, why) in [
            (String::new(), json!({}), "has not said which conversation"),
            (resume(UNTOLD), json!({}), "nothing tells whether"),
            (resume(GONE), json!({}), "nothing tells whether"),
            (resume(WORKING), json!({}), "is working"),
            (
                resume(OTHER),
                json!({"session":WORKING}),
                "another conversation",
            ),
            (
                resume(ELSEWHERE),
                json!({"session":ELSEWHERE,"cwd":"/"}),
                "another folder",
            ),
            // the one before it still runs; a bare resume would only show its tab
            (
                format!("{}; true", resume(ELSEWHERE)),
                json!({}),
                "another terminal",
            ),
        ] {
            let term = c.shell(&[&args]).await;
            let (status, said) = c.leave(&term, seen).await;
            assert!(status == 409 && said.contains(why), "{args}: {said}");
            // refused, it is still there to talk to
            assert_eq!(c.open(&term).await.len(), 1, "{args}");
        }

        // a turn that starts between two Ctrl+C isn't cut short
        let turn = c.rollout(SENT, false);
        let command = format!("TURN={} {}", turn.display(), c.codex(&resume(SENT)));
        let term = c.run(&command, 1).await;
        let (status, said) = c.leave(&term, json!({"session":SENT})).await;
        assert!(status == 409 && said.contains("is working"), "{said}");
        assert_eq!(c.open(&term).await, [SENT]);

        // what was typed isn't thrown away; once cleared, the same conversation goes on as a run
        let term = c.shell(&[&resume(IDLE)]).await;
        let url = format!("{}/api/term/{term}/ws", c.base.replacen("http", "ws", 1));
        let (mut ws, _) = connect_async(url).await.unwrap();
        ws.send(Message::Text(
            json!({"type":"auth","token":c.token,"from":null,"cols":100,"rows":30})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        let seen = json!({"session":IDLE,"cwd":c.t.root,"wait":true});
        ws.send(Message::Binary(b"and then".to_vec().into()))
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(300)).await;
        let (status, said) = c.leave(&term, seen.clone()).await;
        assert!(status == 409 && said.contains("unsent text"), "{said}");
        ws.send(Message::Binary(b"\x15".to_vec().into()))
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(300)).await;
        // asked twice at once, it leaves once
        let (one, two) = tokio::join!(c.leave(&term, seen.clone()), c.leave(&term, seen));
        let mut both = [one.0, two.0];
        both.sort_unstable();
        assert_eq!(both, [201, 409], "{one:?} {two:?}");
        assert_eq!(c.open(&term).await, Vec::<String>::new());
    });
}

// the guess reads /proc
#[cfg(target_os = "linux")]
#[test]
fn a_codex_taken_for_its_neighbour_does_not_leave_with_its_conversation() {
    let c = CodexShells::start();
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let term = c.shell(&[""]).await;
        // another Codex of this folder, started just after, is the first to be told something
        let now = chrono::Local::now();
        let ms = format!("{:012x}", now.timestamp_millis());
        let neighbour = format!("{}-{}-7000-8000-0000000000aa", &ms[..8], &ms[8..]);
        let dir = c.files.0.join(now.format("sessions/%Y/%m/%d").to_string());
        std::fs::create_dir_all(&dir).unwrap();
        let meta =
            json!({"type":"session_meta","payload":{"id":neighbour,"cwd":c.t.root,"source":"cli"}});
        let stamp = now.format("%Y-%m-%dT%H-%M-%S");
        let file = dir.join(format!("rollout-{stamp}-{neighbour}.jsonl"));
        std::fs::write(file, format!("{meta}\n")).unwrap();
        for _ in 0..50 {
            if c.open(&term).await == [neighbour.as_str()] {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert_eq!(c.open(&term).await, [neighbour.as_str()], "the best guess");
        let (status, said) = c.leave(&term, json!({"session":neighbour})).await;
        assert!(
            status == 409 && said.contains("has not said which conversation"),
            "{said}"
        );
        assert_eq!(c.open(&term).await.len(), 1);
    });
}

#[test]
fn only_the_agent_with_the_keyboard_leaves_a_shared_shell() {
    const BEHIND: &str = "0197a1f2-0000-7000-8000-0000000000b1";
    const FRONT: &str = "0197a1f2-0000-7000-8000-0000000000b2";
    let c = CodexShells::start();
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        c.rollout(BEHIND, false);
        c.rollout(FRONT, false);
        let term = c
            .shell(&[&format!("resume {BEHIND}"), &format!("resume {FRONT}")])
            .await;
        let (status, said) = c.leave(&term, json!({"session":BEHIND})).await;
        assert!(
            status == 409 && said.contains("behind another program"),
            "{said}"
        );
        assert_eq!(c.open(&term).await.len(), 2);
        // without a conversation named, the one in front is meant
        assert_eq!(c.leave(&term, json!({})).await, (201, FRONT.to_owned()));
    });
}

#[test]
fn a_codex_that_cannot_resume_goes_back_to_a_terminal() {
    let c = CodexShells::start();
    let root = c.t.root.canonicalize().unwrap();
    std::fs::create_dir(root.join("sub")).unwrap();
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        // where it goes on: at the prompt it left, else in a new shell
        for (id, why, around, folder, same) in [
            (
                "0197a1f2-0000-7000-8000-00000001dead",
                "no rollout found",
                ("", ""),
                "",
                true,
            ),
            (
                "0197a1f2-0000-7000-8000-00000001beef",
                "instead of",
                ("", ""),
                "",
                true,
            ),
            // what reads that shell's keyboard now isn't a prompt
            (
                "0197a1f2-0000-7000-8000-00000002dead",
                "no rollout found",
                ("", "; cat"),
                "",
                false,
            ),
            (
                "0197a1f2-0000-7000-8000-00000003dead",
                "no rollout found",
                ("(cd sub && ", ")"),
                "sub",
                false,
            ),
        ] {
            c.rollout(id, false);
            let command = format!(
                "{}{}{}",
                around.0,
                c.codex(&format!("resume {id}")),
                around.1
            );
            let term = c.run(&command, 1).await;
            let (status, said) = c.leave(&term, json!({"wait":true})).await;
            assert!(
                status == 500 && said.contains(why) && said.ends_with("resumed in a terminal"),
                "{said}"
            );
            assert_eq!(c.get("/api/agent/runs").await, json!([]), "a run is left");
            let all = c.get("/api/term/sessions").await;
            let back: Vec<&str> = all
                .as_array()
                .unwrap()
                .iter()
                .filter(|s| s["id"] == id)
                .map(|s| s["term"].as_str().unwrap())
                .collect();
            assert_eq!((back.len(), back[0] == term), (1, same), "{command}");
            let now = c.get(&format!("/api/term/{}/now", back[0])).await;
            let folder = if folder.is_empty() {
                root.clone()
            } else {
                root.join(folder)
            };
            assert_eq!(now["cwd"], json!(folder), "{command}");
        }
    });
}

#[test]
fn codex_runs_turns_approvals_questions_and_resumes_its_thread() {
    let fake = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/fake-codex.py");
    let log = trame_local::workspace().join(format!(
        ".scratch/agent-codex-{}.log",
        uuid::Uuid::new_v4().simple()
    ));
    let t = TestDb::with_env(&[
        ("TRAME_CODEX_BIN", fake),
        ("FAKE_LOG", log.to_str().unwrap()),
    ]);
    let base = t.base_url();
    let cwd = t.root.to_str().unwrap().to_owned();
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let token = reqwest::get(format!("{base}/api/term/token"))
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["token"]
            .as_str()
            .unwrap()
            .to_owned();
        let bad = reqwest::Client::new()
            .post(format!("{base}/api/agent/runs"))
            .header(TOKEN_HEADER, &token)
            .json(&json!({"cwd":cwd,"provider":"codex","mode":"plan"}))
            .send()
            .await
            .unwrap();
        assert_eq!(bad.status(), 400, "Codex has no permission modes");
        let created: Value = reqwest::Client::new()
            .post(format!("{base}/api/agent/runs"))
            .header(TOKEN_HEADER, &token)
            .json(&json!({"cwd":cwd,"provider":"codex","model":"gpt-asked"}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let run = created["id"].as_str().unwrap().to_owned();
        assert_eq!(created["provider"], "codex");
        let mut w = attach(
            &base,
            &run,
            json!({"type":"attach","token":token,"role":"writer"}),
        )
        .await;
        let hello = until(&mut w, status("ready")).await;
        let epoch = hello.iter().find(|v| v["type"] == "snapshot").unwrap()["epoch"]
            .as_str()
            .unwrap()
            .to_owned();
        let thread =
            hello.iter().find(|v| v["kind"] == "run.info").unwrap()["payload"]["sessionId"]
                .as_str()
                .unwrap()
                .to_owned();
        assert_eq!(hello[1]["state"]["capabilities"]["modes"], false);

        command(&mut w, "c1", &epoch, "prompt", "hello").await;
        let turn = until(&mut w, kind("turn.finished")).await;
        assert!(turn.iter().any(|v| v["kind"] == "item.delta"));
        assert_eq!(assistant_texts(&turn), ["echo: hello"]);

        // a command approval, allowed: its output lands as a tool result
        let req = ask(&mut w, &epoch, "c2", "run", "permission").await;
        send(
            &mut w,
            "a1",
            &epoch,
            "answer",
            json!({"requestId":req,"decision":"allow"}),
        )
        .await;
        let turn = until(&mut w, kind("turn.finished")).await;
        let result = turn
            .iter()
            .find(|v| v["payload"]["kind"] == "result")
            .unwrap();
        assert_eq!(result["payload"]["text"], "PASS 14 tests");
        assert_eq!(assistant_texts(&turn), ["ran tests"]);

        // a file change shows its diff in the approval; declined
        command(&mut w, "c3", &epoch, "prompt", "edit").await;
        let asked = until(&mut w, kind("interaction.requested")).await;
        let p = &asked.last().unwrap()["payload"];
        assert_eq!(
            p["input"]["input"],
            "*** Update File: src/a.ts\n-old\n+new\n"
        );
        send(
            &mut w,
            "a2",
            &epoch,
            "answer",
            json!({"requestId":p["requestId"],"decision":"deny"}),
        )
        .await;
        assert_eq!(
            assistant_texts(&until(&mut w, kind("turn.finished")).await),
            ["declined decline"]
        );

        // questions are answered by their Codex ids
        let req = ask(&mut w, &epoch, "c4", "ask", "question").await;
        send(
            &mut w,
            "a3",
            &epoch,
            "answer",
            json!({"requestId":req,"decision":"answer","answers":{"Which db?":"pg"}}),
        )
        .await;
        assert_eq!(
            assistant_texts(&until(&mut w, kind("turn.finished")).await),
            [r#"answered {"q1": {"answers": ["pg"]}}"#]
        );

        // interrupt names the running turn; there are no modes to switch
        command(&mut w, "c5", &epoch, "prompt", "hang").await;
        until(&mut w, kind("turn.started")).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(
            send(&mut w, "i1", &epoch, "interrupt", json!({})).await["accepted"],
            true
        );
        assert_eq!(
            until(&mut w, kind("turn.finished")).await.last().unwrap()["payload"]["outcome"],
            "interrupted"
        );
        let r = send(&mut w, "m1", &epoch, "setMode", json!({"mode":"plan"})).await;
        assert_eq!(r["reason"], "Codex has no permission modes to switch");

        // models come from model/list (hidden ones left out); a pick applies from the next turn
        let snap: Value = reqwest::Client::new()
            .get(format!("{base}/api/agent/runs/{run}"))
            .header(TOKEN_HEADER, &token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(
            (
                snap["state"]["models"].as_array().unwrap().len(),
                snap["state"]["effort"].clone()
            ),
            (1, json!("low"))
        );
        assert_eq!(
            send(
                &mut w,
                "md1",
                &epoch,
                "setModel",
                json!({"model":"gpt-other"})
            )
            .await["accepted"],
            true
        );
        assert_eq!(
            send(&mut w, "e1", &epoch, "setEffort", json!({"effort":"high"})).await["accepted"],
            true
        );
        command(&mut w, "c6", &epoch, "prompt", "again").await;
        until(&mut w, kind("turn.finished")).await;

        // stopped and resumed: the same thread, through thread/resume
        send(&mut w, "s1", &epoch, "stop", json!({})).await;
        until(&mut w, status("stopped")).await;
        let restarted = reqwest::Client::new()
            .post(format!("{base}/api/agent/runs/{run}/restart"))
            .header(TOKEN_HEADER, &token)
            .send()
            .await
            .unwrap();
        assert_eq!(restarted.status(), 200);
        until(&mut w, status("ready")).await;
        let calls: Vec<Value> = std::fs::read_to_string(&log)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        let resumed = calls
            .iter()
            .find(|c| c["method"] == "thread/resume")
            .unwrap();
        assert_eq!(resumed["params"]["threadId"], thread);
        // the model asked for, and Codex's own effort
        let first_turn = calls.iter().find(|c| c["method"] == "turn/start").unwrap();
        assert_eq!(first_turn["params"]["model"], "gpt-asked");
        assert_eq!(first_turn["params"]["effort"], "low");
        let last_turn = calls
            .iter()
            .rev()
            .find(|c| c["method"] == "turn/start")
            .unwrap();
        assert_eq!(
            (
                last_turn["params"]["model"].clone(),
                last_turn["params"]["effort"].clone()
            ),
            (json!("gpt-other"), json!("high"))
        );
        let interrupt = calls
            .iter()
            .find(|c| c["method"] == "turn/interrupt")
            .unwrap();
        assert_eq!(interrupt["params"]["turnId"], "turn-5");
    });
    let _ = std::fs::remove_file(&log);
}

async fn agent_token(base: &str) -> String {
    reqwest::get(format!("{base}/api/term/token"))
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap()["token"]
        .as_str()
        .unwrap()
        .to_owned()
}

async fn run_snapshot(base: &str, token: &str, run: &str) -> Value {
    reqwest::Client::new()
        .get(format!("{base}/api/agent/runs/{run}"))
        .header(TOKEN_HEADER, token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap()
}

#[test]
fn acp_runs_tool_permissions_cancels_approval_and_reloads_the_session() {
    let fake = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/fake-acp.py");
    let t = TestDb::with_env(&[("TRAME_AGY_BIN", fake)]);
    let base = t.base_url();
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let token = agent_token(&base).await;
        let (run, epoch, mut ws) =
            ready_run(&base, &token, json!({"cwd":t.root,"provider":"agy"})).await;
        let snapshot = run_snapshot(&base, &token, &run).await;
        let state = &snapshot["state"];
        assert_eq!(state["provider"], "agy");
        assert_eq!(state["sessionId"], "fake-acp-session");
        assert_eq!(state["mode"], "review");
        assert_eq!(state["modes"][0]["label"], "Review");
        assert_eq!(state["model"], "test-model");
        assert_eq!(state["models"][0]["label"], "Test model");
        let mode = send(
            &mut ws,
            "m1",
            &epoch,
            "setMode",
            json!({"mode":"interactive"}),
        )
        .await;
        assert_eq!(mode["accepted"], true, "{mode}");
        until(&mut ws, |frame| {
            frame["kind"] == "run.info" && frame["payload"]["mode"] == "interactive"
        })
        .await;

        let prompt = command(&mut ws, "p1", &epoch, "prompt", "run").await;
        assert_eq!(prompt["accepted"], true, "{prompt}");
        let asked = until(&mut ws, kind("interaction.requested")).await;
        let permission = &asked.last().unwrap()["payload"];
        assert_eq!(permission["kind"], "permission");
        let decisions = permission["decisions"].as_array().unwrap();
        for decision in ["allow", "allowSession", "deny"] {
            assert!(decisions.contains(&json!(decision)), "{permission}");
        }
        let answer = send(
            &mut ws,
            "a1",
            &epoch,
            "answer",
            json!({"requestId":permission["requestId"],"decision":"allowSession"}),
        )
        .await;
        assert_eq!(answer["accepted"], true, "{answer}");
        let turn = until(&mut ws, kind("turn.finished")).await;
        assert_eq!(turn.last().unwrap()["payload"]["outcome"], "success");
        assert_eq!(assistant_texts(&turn), ["ran tests"]);
        assert!(asked.iter().chain(&turn).any(|frame| {
            frame["payload"]["kind"] == "tool" && frame["payload"]["id"] == "test-tool"
        }));
        let result = turn
            .iter()
            .find(|frame| frame["payload"]["kind"] == "result")
            .unwrap();
        assert_eq!(result["payload"]["toolId"], "test-tool");
        assert_eq!(result["payload"]["text"], "PASS 14 tests");

        let pending = ask(&mut ws, &epoch, "p2", "hold", "permission").await;
        let interrupt = send(&mut ws, "i1", &epoch, "interrupt", json!({})).await;
        assert_eq!(interrupt["accepted"], true, "{interrupt}");
        let cancelled = until(&mut ws, kind("turn.finished")).await;
        assert_eq!(
            cancelled.last().unwrap()["payload"]["outcome"],
            "interrupted"
        );
        assert!(
            cancelled
                .iter()
                .any(|frame| frame["kind"] == "interaction.cancelled"
                    && frame["payload"]["requestId"] == pending)
        );
        let late = send(
            &mut ws,
            "a2",
            &epoch,
            "answer",
            json!({"requestId":pending,"decision":"allow"}),
        )
        .await;
        assert_eq!(late["accepted"], false, "{late}");
        assert_eq!(late["reason"], "no such request");

        send(&mut ws, "s1", &epoch, "stop", json!({})).await;
        until(&mut ws, status("stopped")).await;
        let restarted = reqwest::Client::new()
            .post(format!("{base}/api/agent/runs/{run}/restart"))
            .header(TOKEN_HEADER, &token)
            .send()
            .await
            .unwrap();
        assert_eq!(restarted.status(), 200);
        until(&mut ws, status("ready")).await;
        until(&mut ws, |frame| {
            frame["kind"] == "run.info" && frame["payload"]["mode"] == "interactive"
        })
        .await;
        let restored = run_snapshot(&base, &token, &run).await;
        assert_eq!(restored["state"]["mode"], "interactive");
        assert_eq!(restored["state"]["sessionId"], state["sessionId"]);
        let items = restored["state"]["items"].as_array().unwrap();
        let texts = |kind: &str| {
            items
                .iter()
                .filter(|item| item["kind"] == kind)
                .filter_map(|item| item["text"].as_str())
                .collect::<Vec<_>>()
        };
        assert_eq!(texts("user"), ["run", "hold", ""]);
        let images: Vec<_> = items.iter().filter_map(|i| i["images"].as_u64()).collect();
        assert_eq!(images, [2, 1]);
        assert!(!restored.to_string().contains("iVBOR"));
        assert_eq!(texts("thinking"), ["Tests ran successfully"]);
        assert_eq!(texts("assistant"), ["ran tests"]);
    });
}

/// Upload `bytes` for a prompt to `run`, its path under `/api`: the status and the answer.
async fn upload(base: &str, token: &str, run: &str, kind: &str, bytes: &[u8]) -> (u16, Value) {
    let sent = reqwest::Client::new()
        .post(format!("{base}/api/{run}/images"))
        .header(TOKEN_HEADER, token)
        .header("content-type", kind)
        .body(bytes.to_vec())
        .send()
        .await
        .unwrap();
    (sent.status().as_u16(), sent.json().await.unwrap())
}

#[test]
fn images_reach_the_agent_with_the_prompt_that_names_them() {
    let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures");
    let log = trame_local::workspace().join(format!(
        ".scratch/agent-images-{}.log",
        uuid::Uuid::new_v4().simple()
    ));
    let t = TestDb::with_env(&[
        ("TRAME_CLAUDE_BIN", &format!("{dir}/fake-claude.py")),
        ("TRAME_CODEX_BIN", &format!("{dir}/fake-codex.py")),
        ("TRAME_AGY_BIN", &format!("{dir}/fake-acp.py")),
        ("TRAME_VIBE_BIN", &format!("{dir}/fake-acp.py")),
        ("FAKE_LOG", log.to_str().unwrap()),
    ]);
    let base = t.base_url();
    // the largest taken: 3.5 MiB
    let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
    png.resize(7 << 19, 7);
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let token = agent_token(&base).await;
        for agent in ["claude", "codex", "agy", "vibe"] {
            let (run, epoch, mut ws) =
                ready_run(&base, &token, json!({"cwd":t.root,"provider":agent})).await;
            let path = format!("agent/runs/{run}");
            for (text, want) in [
                ("look", "echo: look [2 images: image/png, image/gif]"),
                ("", "echo:  [2 images: image/png, image/gif]"),
            ] {
                let mut ids = Vec::new();
                for (kind, bytes) in [("image/png", &png[..]), ("image/gif", b"GIF89a")] {
                    let (status, held) = upload(&base, &token, &path, kind, bytes).await;
                    assert_eq!(status, 201, "{held}");
                    ids.push(held["id"].clone());
                }
                let payload = json!({"text":text,"images":ids});
                let id = format!("c-{text}");
                let reply = send(&mut ws, &id, &epoch, "prompt", payload).await;
                assert_eq!(reply["accepted"], true, "{agent}: {reply}");
                let turn = until(&mut ws, kind("turn.finished")).await;
                assert_eq!(assistant_texts(&turn), [want], "{agent}");
            }
        }

        // one sent to a stopped run waits for its restart
        let (run, epoch, mut ws) = ready_run(&base, &token, json!({"cwd":t.root})).await;
        let here = format!("agent/runs/{run}");
        send(&mut ws, "s1", &epoch, "stop", json!({})).await;
        until(&mut ws, status("stopped")).await;
        let (_, held) = upload(&base, &token, &here, "image/png", &png).await;
        let restarted = reqwest::Client::new()
            .post(format!("{base}/api/{here}/restart"))
            .header(TOKEN_HEADER, &token)
            .send()
            .await
            .unwrap();
        assert_eq!(restarted.status(), 200);
        let snap = until(&mut ws, |v| v["type"] == "snapshot").await;
        let epoch = snap.last().unwrap()["epoch"].as_str().unwrap().to_owned();
        until(&mut ws, status("ready")).await;
        let payload = json!({"text":"back","images":[held["id"]]});
        send(&mut ws, "c1", &epoch, "prompt", payload).await;
        let turn = until(&mut ws, kind("turn.finished")).await;
        assert_eq!(assistant_texts(&turn), ["echo: back [1 image: image/png]"]);

        let large = [&png[..], b"x"].concat();
        let (small, script) = (&png[..9], &b"#!/bin/sh"[..]);
        let too_large = "an image is up to 3.5 MiB";
        let no_token = "terminal token required";
        let other = "an image is a PNG, JPEG, WebP or GIF";
        for (token, run, bytes, want, why) in [
            ("nope", &*here, small, 401, no_token),
            (&token, "agent/runs/gone", small, 404, "no such run"),
            (&token, &here, script, 415, other),
            (&token, &here, &large, 413, too_large),
            ("nope", "remote/mac/runs/r1", small, 401, no_token),
            (&token, "remote/mac/runs/r1", script, 415, other),
            (&token, "remote/mac/runs/r1", &large, 413, too_large),
            // taken here, with no hub to leave it on
            (
                &token,
                "remote/mac/runs/r1",
                &png,
                502,
                "not connected to the hub",
            ),
        ] {
            let (status, refused) = upload(&base, token, run, "image/png", bytes).await;
            assert_eq!((status, &refused["error"]), (want, &json!(why)), "{run}");
        }
    });
    let _ = std::fs::remove_file(&log);
}

#[test]
fn acp_uses_advertised_vibe_config_and_refuses_unsupported_restart() {
    let fake = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/fake-acp.py");
    let t = TestDb::with_env(&[("TRAME_VIBE_BIN", fake)]);
    let base = t.base_url();
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let token = agent_token(&base).await;
        let (run, epoch, mut ws) = ready_run(
            &base,
            &token,
            json!({"cwd":t.root,"provider":"vibe","effort":"max"}),
        )
        .await;
        // its effort is the agent's thinking level: the one asked for at start, then one picked live
        let started = async {
            loop {
                let snapshot = run_snapshot(&base, &token, &run).await;
                if snapshot["state"]["effort"] == "max" {
                    break snapshot;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        };
        let snapshot = tokio::time::timeout(Duration::from_secs(20), started)
            .await
            .expect("the effort asked for at start was not applied");
        assert_eq!(snapshot["state"]["model"], "test-model");
        assert_eq!(snapshot["state"]["models"][1]["value"], "next-model");
        assert_eq!(
            snapshot["state"]["models"][1]["efforts"],
            json!(["low", "high", "max"])
        );
        // the refused one first: a reply read after the accepted one could swallow its `run.info`
        for (level, accepted) in [("xhigh", false), ("low", true)] {
            let reply = send(&mut ws, level, &epoch, "setEffort", json!({"effort":level})).await;
            assert_eq!(reply["accepted"], accepted, "{reply}");
        }
        until(&mut ws, |frame| {
            frame["kind"] == "run.info" && frame["payload"]["effort"] == "low"
        })
        .await;
        let reply = send(
            &mut ws,
            "m1",
            &epoch,
            "setModel",
            json!({"model":"next-model"}),
        )
        .await;
        assert_eq!(reply["accepted"], true, "{reply}");
        until(&mut ws, |frame| {
            frame["kind"] == "run.info" && frame["payload"]["model"] == "next-model"
        })
        .await;

        send(&mut ws, "s1", &epoch, "stop", json!({})).await;
        until(&mut ws, status("stopped")).await;
        let response = reqwest::Client::new()
            .post(format!("{base}/api/agent/runs/{run}/restart"))
            .header(TOKEN_HEADER, &token)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 409);
        assert_eq!(
            response.json::<Value>().await.unwrap()["error"],
            "the agent cannot reload this session"
        );
    });
}

#[test]
fn inbox_takes_hooks_and_other_runs_and_waits_for_an_idle_moment() {
    let fake = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/fake-claude.py");
    let log = trame_local::workspace().join(format!(
        ".scratch/agent-inbox-{}.log",
        uuid::Uuid::new_v4().simple()
    ));
    let t = TestDb::with_env(&[
        ("TRAME_CLAUDE_BIN", fake),
        ("FAKE_LOG", log.to_str().unwrap()),
    ]);
    let base = t.base_url();
    let cwd = t.root.to_str().unwrap().to_owned();
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let http = reqwest::Client::new();
        let token = reqwest::get(format!("{base}/api/term/token"))
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["token"]
            .as_str()
            .unwrap()
            .to_owned();
        let (run, epoch, mut w) = ready_run(&base, &token, json!({"cwd":cwd})).await;
        let inbox = format!("{base}/api/agent/runs/{run}/inbox");
        let hook: Value = http
            .get(format!("{base}/api/agent/runs/{run}/hook?token={token}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let secret = hook["token"].as_str().unwrap().to_owned();

        // only the app token or this run's own hook secret opens its inbox
        for (headers, want) in [(vec![], 401), (vec![("x-trame-hook", "wrong")], 401)] {
            let mut req = http.post(&inbox).json(&json!({"text":"ping"}));
            for (k, v) in headers {
                req = req.header(k, v);
            }
            assert_eq!(req.send().await.unwrap().status(), want);
        }

        // idle: a hook's message starts a turn at once, labelled with its sender
        let sent = http
            .post(&inbox)
            .header("x-trame-hook", &secret)
            .json(&json!({"text":"ping"}))
            .send()
            .await
            .unwrap();
        assert_eq!(sent.status(), 202);
        let turn = until(&mut w, kind("turn.finished")).await;
        let user = turn
            .iter()
            .find(|v| v["payload"]["kind"] == "user")
            .unwrap();
        assert_eq!(
            (
                user["payload"]["text"].clone(),
                user["payload"]["from"].clone()
            ),
            (json!("ping"), json!("a hook"))
        );
        assert_eq!(
            assistant_texts(&turn),
            ["echo: Message from a hook:\n\nping"]
        );

        // busy: messages wait, then go one per idle moment, in order
        command(&mut w, "h1", &epoch, "prompt", "hang").await;
        until(&mut w, kind("turn.started")).await;
        let (other, _, _) = ready_run(&base, &token, json!({"cwd":cwd})).await;
        for (text, from) in [("first", other.as_str()), ("second", "ci")] {
            let r = http
                .post(&inbox)
                .json(&json!({"token":token,"text":text,"from":from}))
                .send()
                .await
                .unwrap();
            assert_eq!(r.status(), 202);
        }
        let snap: Value = http
            .get(format!("{base}/api/agent/runs/{run}?token={token}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(snap["state"]["queued"], 2);
        send(&mut w, "i1", &epoch, "interrupt", json!({})).await;
        until(&mut w, kind("turn.finished")).await;
        let first = until(&mut w, kind("turn.finished")).await;
        let from = first
            .iter()
            .find(|v| v["payload"]["kind"] == "user")
            .unwrap()["payload"]["from"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(from.starts_with(&format!("run {other} (")), "{from}");
        let second = until(&mut w, kind("turn.finished")).await;
        assert_eq!(
            assistant_texts(&second),
            ["echo: Message from ci:\n\nsecond"]
        );

        // a full inbox refuses more rather than growing without bound
        command(&mut w, "h2", &epoch, "prompt", "hang").await;
        until(&mut w, kind("turn.started")).await;
        let mut statuses = Vec::new();
        for n in 0..21 {
            let r = http
                .post(&inbox)
                .json(&json!({"token":token,"text":format!("m{n}")}))
                .send()
                .await
                .unwrap();
            statuses.push(r.status().as_u16());
        }
        assert_eq!((statuses[19], statuses[20]), (202, 429));

        // the agent knows its own run, to sign what it sends
        let runs: Vec<Value> = std::fs::read_to_string(&log)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(runs[0]["run"], json!(run));
    });
    let _ = std::fs::remove_file(&log);
}

#[test]
fn the_listening_run_takes_relayed_messages_and_only_it() {
    let fake = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/fake-claude.py");
    let relay = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/fake-relay.py");
    let dir = trame_local::workspace().join(format!(
        ".scratch/agent-relay-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let (port_file, queue) = (dir.join("port"), dir.join("queue.jsonl"));
    std::fs::write(&queue, "").unwrap();
    let mut fake_relay = std::process::Command::new(relay)
        .args([
            port_file.to_str().unwrap(),
            queue.to_str().unwrap(),
            "secret",
        ])
        .spawn()
        .unwrap();
    while !port_file.exists() || std::fs::read_to_string(&port_file).unwrap().is_empty() {
        std::thread::sleep(Duration::from_millis(20));
    }
    let url = format!(
        "http://127.0.0.1:{}/mcp",
        std::fs::read_to_string(&port_file).unwrap()
    );
    let log = dir.join("argv.log");
    let t = TestDb::with_env(&[
        ("TRAME_CLAUDE_BIN", fake),
        ("FAKE_LOG", log.to_str().unwrap()),
        ("TRAME_RELAY_URL", &url),
        ("TRAME_RELAY_TOKEN", "secret"),
        ("TRAME_RELAY_POLL_MS", "100"),
    ]);
    let base = t.base_url();
    let cwd = t.root.to_str().unwrap().to_owned();
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let http = reqwest::Client::new();
        let token = reqwest::get(format!("{base}/api/term/token"))
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["token"]
            .as_str()
            .unwrap()
            .to_owned();
        let (a, _, mut wa) = ready_run(&base, &token, json!({"cwd":cwd})).await;
        let (b, _, mut wb) = ready_run(&base, &token, json!({"cwd":cwd})).await;
        let send_to_peer = |auth: &str, peer: &str| {
            http.post(format!("{base}/api/agent/relay/send"))
                .header(TOKEN_HEADER, auth)
                .json(&json!({"peer":peer,"text":"a reply","from":a}))
                .send()
        };
        let sent = queue.with_extension("sent.jsonl");
        assert_eq!(
            send_to_peer("wrong-token", "bob").await.unwrap().status(),
            401
        );
        assert!(!sent.exists());
        let sent_reply = send_to_peer(&token, "bob").await.unwrap();
        assert_eq!(sent_reply.status(), 200);
        assert_eq!(
            sent_reply.json::<Value>().await.unwrap()["id"],
            "9ac1307d-d127-4331-b2d9-20d6cdbdd803",
        );
        let delivered: Value =
            serde_json::from_str(&std::fs::read_to_string(sent).unwrap()).unwrap();
        assert_eq!(
            delivered,
            json!({"to":"bob","body":format!("Message from Trame run {a}:\n\na reply")})
        );
        let refused = send_to_peer(&token, "carol").await.unwrap();
        assert_eq!(refused.status(), 502);
        assert_eq!(
            refused.json::<Value>().await.unwrap()["error"],
            "relay peer carol refused the message (HTTP 403)"
        );

        let listen = |run: String, on: bool| {
            http.post(format!("{base}/api/agent/runs/{run}/relay"))
                .json(&json!({"token":token,"on":on}))
                .send()
        };

        // nobody listens: the relay keeps its messages
        std::fs::write(
            &queue,
            "{\"id\":\"1\",\"from\":\"bob\",\"body\":\"ping\"}\n",
        )
        .unwrap();
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert_ne!(std::fs::read_to_string(&queue).unwrap(), "");

        // A listens: the message becomes a turn from the peer, framed as another agent's
        assert_eq!(listen(a.clone(), true).await.unwrap().status(), 200);
        let turn = until(&mut wa, kind("turn.finished")).await;
        let user = turn
            .iter()
            .find(|v| v["payload"]["kind"] == "user")
            .unwrap();
        assert_eq!(user["payload"]["from"], "relay peer bob");
        let said = &assistant_texts(&turn)[0];
        assert!(
            said.starts_with("echo: Message from relay peer bob:\n\nping")
                && said.contains("tramecli agent send --peer bob"),
            "{said}"
        );

        // B takes over: one listener at a time
        listen(b.clone(), true).await.unwrap();
        until(&mut wa, |v| {
            v["kind"] == "relay.state" && v["payload"]["on"] == false
        })
        .await;
        std::fs::write(
            &queue,
            "{\"id\":\"2\",\"from\":\"carol\",\"body\":\"hello\"}\n",
        )
        .unwrap();
        let turn = until(&mut wb, kind("turn.finished")).await;
        assert_eq!(
            turn.iter()
                .find(|v| v["payload"]["kind"] == "user")
                .unwrap()["payload"]["from"],
            "relay peer carol"
        );
        let _ = b;
    });
    let _ = fake_relay.kill();
    let _ = fake_relay.wait();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn an_agent_missing_from_the_app_path_is_found_through_the_login_shell() {
    let shell = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/fake-login-shell.sh"
    );
    let log = trame_local::workspace().join(format!(
        ".scratch/agent-shell-{}.log",
        uuid::Uuid::new_v4().simple()
    ));
    // no TRAME_CLAUDE_BIN, and the server's PATH (/usr/bin:/bin) has no claude: as for a macOS app
    let t = TestDb::with_env(&[("SHELL", shell), ("FAKE_LOG", log.to_str().unwrap())]);
    let base = t.base_url();
    let cwd = t.root.to_str().unwrap().to_owned();
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let token = reqwest::get(format!("{base}/api/term/token"))
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["token"]
            .as_str()
            .unwrap()
            .to_owned();
        let (_, epoch, mut w) = ready_run(&base, &token, json!({"cwd":cwd})).await;
        command(&mut w, "p1", &epoch, "prompt", "hello").await;
        assert_eq!(
            assistant_texts(&until(&mut w, kind("turn.finished")).await),
            ["echo: hello"]
        );
        // a bot's tools are looked for in the same place
        let presets = reqwest::Client::new()
            .get(format!("{base}/api/agent/tool-presets"))
            .header(TOKEN_HEADER, &token);
        let presets: Value = presets.send().await.unwrap().json().await.unwrap();
        assert_eq!(
            (&presets[2]["name"], &presets[2]["installed"]),
            (&json!("gcx"), &json!(true))
        );
    });
    let _ = std::fs::remove_file(&log);
}

#[test]
fn a_bots_hook_starts_its_runs_up_to_a_cap_and_only_with_its_secret() {
    let fake = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/fake-claude.py");
    let log = trame_local::workspace().join(format!(
        ".scratch/agent-bots-{}.log",
        uuid::Uuid::new_v4().simple()
    ));
    let mut t = TestDb::with_env(&[
        ("TRAME_CLAUDE_BIN", fake),
        ("FAKE_LOG", log.to_str().unwrap()),
    ]);
    let base = t.base_url();
    let cwd = t.root.to_str().unwrap().to_owned();
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let http = reqwest::Client::new();
        let token = reqwest::get(format!("{base}/api/term/token"))
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["token"]
            .as_str()
            .unwrap()
            .to_owned();
        let app = |req: reqwest::RequestBuilder| req.header(TOKEN_HEADER, &token).send();
        let bots = format!("{base}/api/agent/bots");

        for (body, want) in [
            (json!({"name":"CI bot","cwd":cwd}), 400),
            (json!({"name":"ci","cwd":"/no/such/folder"}), 400),
            (json!({"name":"ci","cwd":cwd,"mode":"yolo"}), 400),
        ] {
            assert_eq!(
                app(http.post(&bots).json(&body)).await.unwrap().status(),
                want,
                "{body}"
            );
        }
        let bot: Value = app(http.post(&bots).json(&json!({"name":"ci","cwd":cwd})))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(
            (bot["mode"].clone(), bot["slack"].clone()),
            (json!("auto"), json!(false))
        );
        assert!(bot.get("hook").is_none(), "the list never shows the secret");
        let same = app(http.post(&bots).json(&json!({"name":"ci","cwd":cwd})))
            .await
            .unwrap();
        assert_eq!(same.status(), 400);
        let id = bot["id"].as_str().unwrap().to_owned();
        let hook: Value = app(http.get(format!("{bots}/{id}/hook")))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let secret = hook["token"].as_str().unwrap().to_owned();
        let trigger = |secret: &str, text: &str| {
            http.post(format!("{bots}/{id}/runs"))
                .header("x-trame-hook", secret)
                .json(&json!({"text":text,"from":"ci"}))
                .send()
        };

        // only this bot's secret (or the app) starts it
        assert_eq!(trigger("wrong", "ping").await.unwrap().status(), 401);
        let started = trigger(&secret, "ping").await.unwrap();
        assert_eq!(started.status(), 201);
        let run: Value = started.json().await.unwrap();
        assert_eq!(run["bot"], json!(id));
        // its turn may be over before the first attach
        let viewer = json!({"type":"attach","token":token});
        let run_id = run["id"].as_str().unwrap();
        let mut ws = attach(&base, run_id, viewer.clone()).await;
        let hello = until(&mut ws, |v| v["type"] == "snapshot").await;
        if hello.last().unwrap()["state"]["status"] != "ready" {
            until(&mut ws, kind("turn.finished")).await;
        }
        let mut ws = attach(&base, run_id, viewer).await;
        let hello = until(&mut ws, |v| v["type"] == "snapshot").await;
        let items = hello.last().unwrap()["state"]["items"].as_array().unwrap();
        let said: Vec<&Value> = items
            .iter()
            .filter(|i| i["kind"] == "assistant")
            .map(|i| &i["text"])
            .collect();
        assert_eq!(said, ["echo: Message from a hook (ci):\n\nping"]);

        // four live runs at most: the finished one makes room for the fifth, a busy one never does
        for _ in 0..4 {
            assert_eq!(trigger(&secret, "hang").await.unwrap().status(), 201);
        }
        assert_eq!(trigger(&secret, "hang").await.unwrap().status(), 429);

        // an event refused for lack of room starts when it is sent again, then counts as a duplicate
        let hooks = format!("{bots}/{id}/webhooks");
        let wh: Value = app(http
            .post(&hooks)
            .json(&json!({"name":"pushes","provider":"gitlab"})))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
        let wid = wh["id"].as_str().unwrap();
        let signing: Value = app(http.get(format!("{hooks}/{wid}/secret")))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let deliver = || {
            http.post(format!("{hooks}/{wid}/receive"))
                .header("x-gitlab-token", signing["secret"].as_str().unwrap())
                .header("x-gitlab-event", "Push Hook")
                .header("x-gitlab-event-uuid", "delivery-1")
                .json(&json!({"ref":"refs/heads/main"}))
                .send()
        };
        assert_eq!(deliver().await.unwrap().status(), 429);
        let live: Vec<Value> = app(http.get(format!("{base}/api/agent/runs")))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let working = |r: &&Value| matches!(r["status"].as_str(), Some("starting" | "busy"));
        let busy = live.iter().find(working).unwrap();
        let busy = busy["id"].as_str().unwrap();
        app(http.delete(format!("{base}/api/agent/runs/{busy}")))
            .await
            .unwrap();
        let taken: Value = deliver().await.unwrap().json().await.unwrap();
        assert_eq!(
            deliver().await.unwrap().json::<Value>().await.unwrap()["reason"],
            "duplicate delivery"
        );

        // a finished run a person wrote to is theirs: it makes no room
        let writer = json!({"type":"attach","token":token,"role":"writer"});
        let mut w = attach(&base, taken["id"].as_str().unwrap(), writer).await;
        let hello = until(&mut w, |v| v["type"] == "snapshot").await;
        let snapshot = hello.last().unwrap();
        if snapshot["state"]["status"] != "ready" {
            until(&mut w, kind("turn.finished")).await;
        }
        let epoch = snapshot["epoch"].as_str().unwrap();
        let said = command(&mut w, "c1", epoch, "prompt", "thanks").await;
        assert_eq!(said["accepted"], true, "{said}");
        until(&mut w, kind("turn.finished")).await;
        assert_eq!(trigger(&secret, "hang").await.unwrap().status(), 429);
        let listed: Value = app(http.get(&bots)).await.unwrap().json().await.unwrap();
        assert_eq!(listed[0]["live"], 4);

        // the incoming log keeps each of them, newest first, with what the bot did
        let incoming: Vec<Value> = app(http.get(format!("{bots}/{id}/incoming")))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let seen: Vec<_> = incoming
            .iter()
            .map(|e| {
                (
                    e["source"].as_str().unwrap(),
                    e["decision"].as_str().unwrap(),
                )
            })
            .collect();
        let mut want = vec![
            ("hook", "skipped"),
            ("webhook", "duplicate"),
            ("webhook", "started"),
            ("webhook", "skipped"),
            ("hook", "skipped"),
        ];
        want.extend([("hook", "started"); 5]);
        want.push(("hook", "rejected"));
        assert_eq!(seen, want);
        let (full, pushed, first, refused) =
            (&incoming[0], &incoming[2], &incoming[9], &incoming[10]);
        assert_eq!(
            full["reason"],
            "this bot already has as many runs as it may"
        );
        assert_eq!(
            (
                &pushed["runId"],
                &pushed["origin"],
                &pushed["provider"],
                &pushed["live"]
            ),
            (
                &taken["id"],
                &json!("pushes · via local"),
                &json!("gitlab"),
                &json!(true)
            )
        );
        assert_eq!(
            (
                &first["said"],
                &first["sender"],
                &first["runId"],
                &first["live"]
            ),
            (
                &json!("ping"),
                &json!("a hook (ci)"),
                &run["id"],
                // closed since, to make room
                &json!(false)
            )
        );
        // what a caller without the secret sent is not kept
        assert_eq!(
            (&refused["said"], &refused["reason"], &refused["runId"]),
            (
                &json!(""),
                &json!("wrong or missing hook secret"),
                &Value::Null
            )
        );

        // a new secret retires the old one at once
        let rotated: Value = app(http.post(format!("{bots}/{id}/hook")))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_ne!(rotated["token"], json!(secret));
        assert_eq!(trigger(&secret, "ping").await.unwrap().status(), 401);

        // an update keeps what it leaves out; a run's record keeps its bot for the next launch
        let patched: Value = app(http
            .patch(format!("{bots}/{id}"))
            .json(&json!({"slack":true})))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
        assert_eq!(
            (patched["name"].clone(), patched["slack"].clone()),
            (json!("ci"), json!(true))
        );
        let owned = |runs: &[Value]| runs.len() == 5 && runs.iter().all(|r| r["bot"] == json!(id));
        // off the runtime: the blocking postgres client can't run on it
        let saved = std::thread::scope(|s| s.spawn(|| saved_runs(&mut t, owned)).join().unwrap());
        assert!(owned(&saved));

        // deleting the bot keeps its runs, ownerless
        assert_eq!(
            app(http.delete(format!("{bots}/{id}")))
                .await
                .unwrap()
                .status(),
            200
        );
        let runs: Vec<Value> = app(http.get(format!("{base}/api/agent/runs")))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(runs.len(), 5);
        assert!(runs.iter().all(|r| r["bot"].is_null()));
    });
    let ownerless = |runs: &[Value]| runs.len() == 5 && runs.iter().all(|r| r["bot"].is_null());
    assert!(ownerless(&saved_runs(&mut t, ownerless)));
    let _ = std::fs::remove_file(&log);
}

#[test]
fn a_funnel_takes_signed_webhooks_and_nothing_else_while_one_uses_it() {
    let fixture = |name: &str| format!("{}/tests/fixtures/{name}", env!("CARGO_MANIFEST_DIR"));
    let dir = trame_local::workspace().join(format!(
        ".scratch/agent-funnel-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let (agent_log, funnel_log) = (dir.join("claude.log"), dir.join("tailscale.log"));
    let t = TestDb::with_env(&[
        ("TRAME_CLAUDE_BIN", &fixture("fake-claude.py")),
        ("FAKE_LOG", agent_log.to_str().unwrap()),
        ("TRAME_TAILSCALE_BIN", &fixture("fake-tailscale.sh")),
        ("FAKE_TAILSCALE_LOG", funnel_log.to_str().unwrap()),
    ]);
    let base = t.base_url();
    let cwd = t.root.to_str().unwrap().to_owned();
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let http = reqwest::Client::new();
        let token = agent_token(&base).await;
        let app = async |req: reqwest::RequestBuilder| -> Value {
            let reply = req.header(TOKEN_HEADER, &token).send().await.unwrap();
            reply.json().await.unwrap()
        };
        let bots = format!("{base}/api/agent/bots");
        let bot = app(http.post(&bots).json(&json!({"name":"ci","cwd":cwd}))).await;
        let hooks = format!("{bots}/{}/webhooks", bot["id"].as_str().unwrap());
        let wh = app(http
            .post(&hooks)
            .json(&json!({"name":"pushes","provider":"gitlab"})))
        .await;
        assert_eq!(wh["funnel"], Value::Null);
        assert!(
            !funnel_log.exists(),
            "nothing is public before it is asked for"
        );
        let hook = format!("{hooks}/{}", wh["id"].as_str().unwrap());
        let signing = app(http.get(format!("{hook}/secret"))).await;
        let secret = signing["secret"].as_str().unwrap();

        let open = app(http.post(format!("{hook}/funnel"))).await;
        let public = open["funnel"]["url"].as_str().unwrap();
        let path = public
            .strip_prefix("https://box.example.ts.net:8443")
            .unwrap();
        let args = std::fs::read_to_string(&funnel_log).unwrap();
        let door = args
            .trim()
            .strip_prefix("funnel --yes --https=8443 ")
            .unwrap();
        assert_ne!(door, base, "the app's own port is never published");

        let deliver = |url: String, secret: &str| {
            http.post(url)
                .header("x-gitlab-token", secret)
                .header("x-gitlab-event", "Push Hook")
                .json(&json!({"ref":"refs/heads/main"}))
                .send()
        };
        let unknown = format!("{door}/w/{}", "0".repeat(32));
        for (url, secret, want) in [
            (format!("{door}{path}"), "wrong", 401),
            (unknown, secret, 404),
            (format!("{door}/api/agent/bots"), secret, 404),
        ] {
            let status = deliver(url.clone(), secret).await.unwrap().status();
            assert_eq!(status, want, "{url}");
        }
        let app_token = http.get(format!("{door}/api/term/token")).send().await;
        assert_eq!(app_token.unwrap().status(), 404);

        let started = deliver(format!("{door}{path}"), secret).await.unwrap();
        assert_eq!(started.status(), 201);
        assert_eq!(
            started.json::<Value>().await.unwrap(),
            json!({"ok":true,"reason":null,"error":null}),
            "the caller learns nothing about the run"
        );
        let log = app(http.get(format!("{hook}/deliveries"))).await;
        assert_eq!(
            (log[0]["via"].clone(), log[0]["status"].clone()),
            (json!("funnel"), json!("started"))
        );

        // switched off, the listener goes with the public URL
        let closed = app(http.delete(format!("{hook}/funnel"))).await;
        assert_eq!(closed["funnel"], Value::Null);
        let gone = async {
            while tokio::net::TcpStream::connect(door.strip_prefix("http://").unwrap())
                .await
                .is_ok()
            {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(5), gone)
            .await
            .unwrap();
    });
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_bot_start_picks_its_folder_and_agent() {
    let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures");
    let (claude, codex, acp) = (
        format!("{dir}/fake-claude.py"),
        format!("{dir}/fake-codex.py"),
        format!("{dir}/fake-acp.py"),
    );
    let log = trame_local::workspace().join(format!(
        ".scratch/agent-bot-start-{}.log",
        uuid::Uuid::new_v4().simple()
    ));
    let t = TestDb::with_env(&[
        ("TRAME_CLAUDE_BIN", &claude),
        ("TRAME_CODEX_BIN", &codex),
        ("TRAME_AGY_BIN", &acp),
        ("TRAME_VIBE_BIN", &acp),
        ("FAKE_LOG", log.to_str().unwrap()),
    ]);
    let base = t.base_url();
    let elsewhere = t.root.join("elsewhere");
    std::fs::create_dir(&elsewhere).unwrap();
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let http = reqwest::Client::new();
        let token = reqwest::get(format!("{base}/api/term/token"))
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["token"]
            .as_str()
            .unwrap()
            .to_owned();
        let app = |req: reqwest::RequestBuilder| req.header(TOKEN_HEADER, &token).send();
        let bots = format!("{base}/api/agent/bots");

        // no folder: its runs get a private workspace under the data root
        let bot: Value = app(http.post(&bots).json(&json!({"name":"ws"})))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let id = bot["id"].as_str().unwrap().to_owned();
        let workspace = t.root.join("bots").join(&id);
        assert_eq!(
            (&bot["cwd"], &bot["workspace"]),
            (&Value::Null, &json!(workspace))
        );
        for (body, want) in [
            (json!({"cwd":elsewhere}), json!(elsewhere)),
            (json!({"cwd":""}), Value::Null),
        ] {
            let patched: Value = app(http.patch(format!("{bots}/{id}")).json(&body))
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(patched["cwd"], want, "{body}");
        }
        for provider in ["agy", "vibe", "pi", "claude"] {
            let patched: Value = app(http
                .patch(format!("{bots}/{id}"))
                .json(&json!({"provider":provider})))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
            assert_eq!(patched["provider"], json!(provider));
        }
        // each agent keeps its own model and effort; the bot's own are its agent's, whichever that is
        let kept = json!({
            "agy": {"model": "next-model", "effort": null},
            "claude": {"model": "sonnet", "effort": null},
            "codex": {"model": "gpt-asked", "effort": "low"},
        });
        for (body, own) in [
            (
                json!({"model":"sonnet","agentDefaults":{
                    "codex":{"model":"gpt-asked","effort":"low"},"agy":{"model":"next-model"},
                }}),
                json!(["claude", "sonnet", null]),
            ),
            (
                json!({"provider":"codex"}),
                json!(["codex", "gpt-asked", "low"]),
            ),
            (
                json!({"provider":"claude"}),
                json!(["claude", "sonnet", null]),
            ),
        ] {
            let patched: Value = app(http.patch(format!("{bots}/{id}")).json(&body))
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(
                json!([patched["provider"], patched["model"], patched["effort"]]),
                own,
                "{body}"
            );
            assert_eq!(patched["agentDefaults"], kept, "{body}");
        }
        for body in [
            json!({"agentDefaults":{"gpt":{"model":"x"}}}),
            json!({"agentDefaults":{"codex":{"model":"no spaces"}}}),
            json!({"agentDefaults":["codex"]}),
        ] {
            let res = app(http.patch(format!("{bots}/{id}")).json(&body)).await;
            assert_eq!(res.unwrap().status(), 400, "{body}");
        }
        let hook: Value = app(http.get(format!("{bots}/{id}/hook")))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let secret = hook["token"].as_str().unwrap().to_owned();
        let runs = format!("{bots}/{id}/runs");
        let by_hook = |body: Value| {
            http.post(&runs)
                .header("x-trame-hook", &secret)
                .json(&body)
                .send()
        };

        // a hook may pick the agent and mode, never the folder
        for (body, want, error) in [
            (
                json!({"text":"ping","cwd":elsewhere}),
                403,
                "a hook can't choose the folder",
            ),
            (
                json!({"text":"ping","agent":"codex","mode":"plan"}),
                400,
                "Codex has no permission modes",
            ),
            (
                json!({"text":"ping","agent":"agy","mode":"plan"}),
                400,
                "this agent has no permission modes",
            ),
            (json!({"text":"ping","agent":"gpt"}), 400, "unknown agent"),
            (
                json!({"text":"ping","mode":"yolo"}),
                400,
                "unknown permission mode",
            ),
        ] {
            let res = by_hook(body.clone()).await.unwrap();
            assert_eq!(res.status(), want, "{body}");
            assert_eq!(res.json::<Value>().await.unwrap()["error"], error, "{body}");
        }
        let mut started = Vec::new();
        for res in [
            by_hook(json!({"text":"ping"})).await,
            app(http
                .post(&runs)
                .json(&json!({"text":"ping","cwd":elsewhere})))
            .await,
            by_hook(json!({"text":"ping","agent":"codex"})).await,
            by_hook(json!({"text":"ping","agent":"agy"})).await,
        ] {
            let res = res.unwrap();
            assert_eq!(res.status(), 201);
            started.push(res.json::<Value>().await.unwrap()["id"].clone());
        }
        let mode = std::os::unix::fs::PermissionsExt::mode(
            &std::fs::metadata(&workspace).unwrap().permissions(),
        );
        assert_eq!(mode & 0o777, 0o700);

        // the history keeps where each run worked and with which agent
        let history: Value = app(http.get(format!("{runs}?limit=10")))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let recorded: Vec<(Value, Value)> = started
            .iter()
            .map(|id| {
                let row = history
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|r| r["id"] == *id)
                    .unwrap();
                (row["cwd"].clone(), row["agent"].clone())
            })
            .collect();
        assert_eq!(
            recorded,
            [
                (json!(workspace), json!("claude")),
                (json!(elsewhere), json!("claude")),
                (json!(workspace), json!("codex")),
                (json!(workspace), json!("agy")),
            ]
        );

        // and the agent itself ran there
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        let cwds = loop {
            let lines: Vec<Value> = std::fs::read_to_string(&log)
                .unwrap_or_default()
                .lines()
                .map(|l| serde_json::from_str(l).unwrap())
                .collect();
            let cwds: Vec<Value> = started[..2]
                .iter()
                .filter_map(|id| lines.iter().find(|l| l["run"] == *id))
                .map(|l| l["cwd"].clone())
                .collect();
            if cwds.len() == 2 || tokio::time::Instant::now() > deadline {
                break cwds;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        };
        assert_eq!(cwds, [json!(workspace), json!(elsewhere)]);

        // each agent started on the model and effort the bot keeps for it, and its list is remembered
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        let agy_run = started[3].as_str().unwrap();
        let (claude_args, codex_turn, agy_model, known) = loop {
            let lines: Vec<Value> = std::fs::read_to_string(&log)
                .unwrap_or_default()
                .lines()
                .map(|l| serde_json::from_str(l).unwrap())
                .collect();
            let claude_args = lines
                .iter()
                .find(|l| l["run"] == started[0])
                .map(|l| l["args"].to_string());
            let codex_turn = lines
                .iter()
                .find(|l| l["method"] == "turn/start")
                .map(|l| l["params"].clone());
            let known: Value = app(http.get(format!("{base}/api/agent/models")))
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            let agy_model = run_snapshot(&base, &token, agy_run).await["state"]["model"].clone();
            let listed = ["claude", "codex", "agy"]
                .iter()
                .all(|a| known[a]["models"].is_array());
            if (claude_args.is_some()
                && codex_turn.is_some()
                && agy_model == "test-model"
                && listed)
                || tokio::time::Instant::now() > deadline
            {
                break (
                    claude_args.unwrap_or_default(),
                    codex_turn.unwrap_or_default(),
                    agy_model,
                    known,
                );
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        };
        assert!(
            claude_args.contains(r#""--model","sonnet""#),
            "{claude_args}"
        );
        assert_eq!(
            (&codex_turn["model"], &codex_turn["effort"]),
            (&json!("gpt-asked"), &json!("low"))
        );
        // an ACP agent only takes a model it lists: it starts on its own instead
        assert_eq!(agy_model, "test-model");
        assert_eq!(known["claude"]["models"][1]["value"], "sonnet");
        assert_eq!(known["agy"]["models"][0]["value"], "test-model");
        assert!(known["codex"]["seenAt"].is_string(), "{known}");
        assert!(known.get("pi").is_none(), "{known}");
    });
    let _ = std::fs::remove_file(&log);
}

#[test]
fn a_bots_page_keeps_its_look_history_stats_and_image() {
    let fake = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/fake-claude.py");
    let log = trame_local::workspace().join(format!(
        ".scratch/agent-bot-page-{}.log",
        uuid::Uuid::new_v4().simple()
    ));
    let mut t = TestDb::with_env(&[
        ("TRAME_CLAUDE_BIN", fake),
        ("FAKE_LOG", log.to_str().unwrap()),
    ]);
    let base = t.base_url();
    let cwd = t.root.to_str().unwrap().to_owned();
    let mut page = |kind: &str| {
        let page = t.request("POST", "/api/pages", json!({"title":"Acme","kind":kind}));
        page.1["id"].as_str().unwrap().to_owned()
    };
    let (project, story) = (page("project"), page("story"));
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let http = reqwest::Client::new();
        let token = reqwest::get(format!("{base}/api/term/token"))
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["token"]
            .as_str()
            .unwrap()
            .to_owned();
        let app = |req: reqwest::RequestBuilder| req.header(TOKEN_HEADER, &token).send();
        let bots = format!("{base}/api/agent/bots");
        let bot: Value = app(http.post(&bots).json(&json!({"name":"ci","cwd":cwd})))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let id = bot["id"].as_str().unwrap().to_owned();
        assert!(bot["hue"].is_u64(), "a hue even when none was chosen");
        assert_eq!(
            (&bot["role"], &bot["hasImage"]),
            (&Value::Null, &json!(false))
        );

        // look: role, face and hue round-trip; a bad one is refused
        for (body, want) in [
            (json!({"face":"f9"}), 400),
            (json!({"hue":360}), 400),
            (json!({"hue":"red"}), 400),
            (json!({"role":"two\nlines"}), 400),
            (json!({"role":"r".repeat(121)}), 400),
            (json!({"project":story}), 400),
            (json!({"project":uuid::Uuid::new_v4().to_string()}), 400),
            (json!({"project":"acme"}), 400),
            (json!({"face":"b4"}), 200),
            (
                json!({"role":"  Reviews CI  ","face":"f3","hue":200,"project":project}),
                200,
            ),
        ] {
            let res = app(http.patch(format!("{bots}/{id}")).json(&body))
                .await
                .unwrap();
            assert_eq!(res.status(), want, "{body}");
        }
        let listed: Value = app(http.get(&bots)).await.unwrap().json().await.unwrap();
        assert_eq!(
            (&listed[0]["role"], &listed[0]["face"], &listed[0]["hue"]),
            (&json!("Reviews CI"), &json!("f3"), &json!(200))
        );
        assert_eq!(listed[0]["project"], json!(project), "{listed}");
        // a patch without it keeps it, an empty one clears it
        for (body, want) in [
            (json!({"hue":10}), json!(project)),
            (json!({"project":""}), Value::Null),
        ] {
            let bot: Value = app(http.patch(format!("{bots}/{id}")).json(&body))
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(bot["project"], want, "{body}");
        }
        assert!(listed[0]["lastRunAt"].is_null(), "{listed}");

        // a hook-started run is recorded, then its first turn's outcome
        let hook: Value = app(http.get(format!("{bots}/{id}/hook")))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let started: Value = http
            .post(format!("{bots}/{id}/runs"))
            .header("x-trame-hook", hook["token"].as_str().unwrap())
            .json(&json!({"text":"ping","from":"ci"}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        let runs = loop {
            let runs: Value = app(http.get(format!("{bots}/{id}/runs?limit=5")))
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            if runs[0]["outcome"].is_string() || tokio::time::Instant::now() > deadline {
                break runs;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        };
        assert_eq!(runs.as_array().unwrap().len(), 1);
        let row = &runs[0];
        assert_eq!(
            (
                &row["id"],
                &row["source"],
                &row["requester"],
                &row["summary"]
            ),
            (
                &started["id"],
                &json!("hook"),
                &json!("a hook (ci)"),
                &json!("ping")
            )
        );
        assert_eq!(
            (&row["outcome"], &row["needsYou"]),
            (&json!("success"), &json!(false))
        );
        assert!(row["endedAt"].is_string() && row["live"].is_boolean());
        // the list says when its latest run started
        let listed: Value = app(http.get(&bots)).await.unwrap().json().await.unwrap();
        assert_eq!(listed[0]["lastRunAt"], row["startedAt"]);

        // stats and activity: `days` zero-filled entries, today last
        let stats: Value = app(http.get(format!("{bots}/{id}/stats?days=7")))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let daily = stats["daily"].as_array().unwrap();
        assert_eq!(daily.len(), 7);
        assert_eq!(
            (&daily[6]["runs"], &daily[0]["runs"]),
            (&json!(1), &json!(0))
        );
        assert_eq!(
            (&stats["runs"], &stats["success"], &stats["sources"]["hook"]),
            (&json!(1), &json!(1), &json!(1))
        );
        assert!(stats["medianSeconds"].is_i64() && stats["lastStartedAt"].is_string());
        let activity: Value = app(http.get(format!("{bots}/activity?days=28")))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(
            (&activity[0]["bot"], &activity[0]["runs"]),
            (&json!(id), &json!(1))
        );
        assert_eq!(activity[0]["daily"].as_array().unwrap().len(), 28);

        // image: only real PNG/JPEG/WebP bytes up to 256 KiB; GET takes the token in the query
        let image = format!("{bots}/{id}/image");
        let png = [b"\x89PNG\r\n\x1a\n".as_slice(), &[0; 32]].concat();
        let put = |kind: &'static str, bytes: Vec<u8>| {
            app(http.put(&image).header("content-type", kind).body(bytes))
        };
        for (kind, bytes, want) in [
            ("image/gif", png.clone(), 415),
            ("image/jpeg", png.clone(), 415),
            ("image/png", vec![0; 300 << 10], 413),
            ("image/png", png.clone(), 200),
        ] {
            assert_eq!(put(kind, bytes).await.unwrap().status(), want, "{kind}");
        }
        let got = http
            .get(format!("{image}?token={token}"))
            .send()
            .await
            .unwrap();
        assert_eq!(
            (
                got.status().as_u16(),
                got.headers()["content-type"].to_str().unwrap()
            ),
            (200, "image/png")
        );
        assert_eq!(got.bytes().await.unwrap().as_ref(), png.as_slice());
        let wrong = http
            .get(format!("{image}?token=wrong"))
            .send()
            .await
            .unwrap();
        assert_eq!(wrong.status(), 401);
        let listed: Value = app(http.get(&bots)).await.unwrap().json().await.unwrap();
        assert_eq!(listed[0]["hasImage"], true);
        assert_eq!(app(http.delete(&image)).await.unwrap().status(), 200);
        assert_eq!(app(http.get(&image)).await.unwrap().status(), 404);
    });
    let _ = std::fs::remove_file(&log);
}

/// A fake Slack Web API: `xoxb-good` and `xapp-1-A0FIX-1-good` are the only bot tokens it
/// accepts; the configuration refresh token `xoxe-1-good` rotates to `xoxe.xoxp-1-cfg`.
async fn fake_slack_api() -> std::net::SocketAddr {
    use axum::{
        Json, Router,
        extract::{Path, Query},
        http::HeaderMap,
        routing::post,
    };
    use std::collections::HashMap;
    let tcp = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = tcp.local_addr().unwrap();
    let router = Router::new().route(
        "/api/{method}",
        post(|Path(method): Path<String>, Query(query): Query<HashMap<String, String>>, headers: HeaderMap, body: String| async move {
            let token = headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default()
                .to_owned();
            let exp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_secs()
                + 43_200;
            Json(match (method.as_str(), token.as_str()) {
                ("tooling.tokens.rotate", "") if query.get("refresh_token").is_some_and(|t| t.starts_with("xoxe-1-good")) => {
                    json!({"ok":true,"token":"xoxe.xoxp-1-cfg","refresh_token":"xoxe-1-good-next","team_id":"T0FIX","user_id":"U0FIX","exp":exp})
                }
                ("apps.manifest.create", "Bearer xoxe.xoxp-1-cfg") => {
                    let manifest: Value = serde_json::from_str(
                        serde_json::from_str::<Value>(&body).unwrap()["manifest"].as_str().unwrap(),
                    )
                    .unwrap();
                    assert_eq!(manifest["settings"]["socket_mode_enabled"], true);
                    json!({"ok":true,"app_id":"A0NEW","oauth_authorize_url":"https://slack.com/oauth/v2/authorize?client_id=1"})
                }
                // an app from before the history scopes and the message events
                ("apps.manifest.export", "Bearer xoxe.xoxp-1-cfg") => {
                    json!({"ok":true,"manifest":{
                        "display_information":{"name":"Renamed in Slack"},
                        "oauth_config":{"scopes":{"bot":["app_mentions:read","chat:write"]}},
                        "settings":{"socket_mode_enabled":true,"event_subscriptions":{"bot_events":["app_mention"]}},
                    }})
                }
                ("apps.manifest.update", "Bearer xoxe.xoxp-1-cfg") => {
                    let body: Value = serde_json::from_str(&body).unwrap();
                    let manifest: Value = serde_json::from_str(body["manifest"].as_str().unwrap()).unwrap();
                    assert_eq!(body["app_id"], "A0FIX");
                    assert_eq!(manifest["display_information"]["name"], "Renamed in Slack");
                    let has = |list: &Value, item: &str| list.as_array().unwrap().iter().any(|v| v == item);
                    assert!(has(&manifest["oauth_config"]["scopes"]["bot"], "channels:history"));
                    assert!(has(&manifest["settings"]["event_subscriptions"]["bot_events"], "message.channels"));
                    json!({"ok":true,"app_id":"A0FIX","permissions_updated":true})
                }
                ("auth.test", "Bearer xoxb-good") => {
                    json!({"ok":true,"team_id":"T0FIX","team":"Fixture","user":"ada","user_id":"U0FIX","bot_id":"B0FIX"})
                }
                ("apps.connections.open", "Bearer xapp-1-A0FIX-1-good") => {
                    json!({"ok":true,"url":"wss://wss.slack.com/link/?ticket=fixture"})
                }
                _ => json!({"ok":false,"error":"invalid_auth"}),
            })
        }),
    );
    tokio::spawn(async move { axum::serve(tcp, router).await.unwrap() });
    addr
}

#[test]
fn a_bot_gets_its_own_slack_app_without_its_tokens_leaking() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let slack = rt.block_on(fake_slack_api());
    let url = format!("http://{slack}/api/");
    let mut t = TestDb::with_env(&[("TRAME_SLACK_API_URL", &url)]);
    let base = t.base_url();
    rt.block_on(async {
        let http = reqwest::Client::new();
        let token = reqwest::get(format!("{base}/api/term/token"))
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["token"]
            .as_str()
            .unwrap()
            .to_owned();
        let app = |req: reqwest::RequestBuilder| req.header(TOKEN_HEADER, &token).send();
        let bots = format!("{base}/api/agent/bots");
        let mut ids = Vec::new();
        for name in ["ada", "bob"] {
            let bot: Value = app(http.post(&bots).json(&json!({"name":name})))
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            ids.push(bot["id"].as_str().unwrap().to_owned());
        }
        let slack = format!("{bots}/{}/slack", ids[0]);
        let good =
            json!({"appToken":"xapp-1-A0FIX-1-good","botToken":"xoxb-good","allowed":["U1"]});
        let with = |patch: Value| {
            let mut body = good.clone();
            body.as_object_mut()
                .unwrap()
                .extend(patch.as_object().unwrap().clone());
            body
        };

        let shared: Value = app(http.get(format!("{base}/api/agent/slack")))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(shared, json!({"shared":null}));
        assert_eq!(
            http.get(&slack).send().await.unwrap().status(),
            401,
            "the app token is required"
        );

        // shapes, who may ask, then Slack itself vet the tokens
        for (body, status, error) in [
            (with(json!({"appToken":"xoxb-good"})), 400, "xapp-"),
            (with(json!({"botToken":"xoxp-good"})), 400, "xoxb-"),
            (with(json!({"botToken":"xoxb-bad token"})), 400, "xoxb-"),
            (with(json!({"allowed":[]})), 400, "who may ask"),
            (with(json!({"allowed":["julien"]})), 400, "member ID"),
            (
                with(json!({"botToken":"xoxb-bad"})),
                400,
                "bot token: invalid_auth",
            ),
            (
                with(json!({"appToken":"xapp-1-A0FIX-1-bad"})),
                400,
                "app token: invalid_auth",
            ),
        ] {
            let res = app(http.put(&slack).json(&body)).await.unwrap();
            assert_eq!(res.status(), status, "{body}");
            let reply: Value = res.json().await.unwrap();
            assert!(reply["error"].as_str().unwrap().contains(error), "{reply}");
        }
        let res = app(http
            .put(format!("{bots}/{}/slack", uuid::Uuid::new_v4()))
            .json(&good))
        .await
        .unwrap();
        assert_eq!(res.status(), 404);

        let connected = app(http.put(&slack).json(&good)).await.unwrap();
        assert_eq!(connected.status(), 200);
        let shown = app(http.get(&slack)).await.unwrap().text().await.unwrap();
        for leaked in ["xoxb-good", "xapp-1-A0FIX-1-good"] {
            assert!(!shown.contains(leaked), "{shown}");
        }
        let shown: Value = serde_json::from_str(&shown).unwrap();
        assert_eq!(
            (
                &shown["connected"],
                &shown["botUser"],
                &shown["teamName"],
                &shown["appId"],
                &shown["allowed"],
                &shown["botToken"],
            ),
            (
                &json!(true),
                &json!("U0FIX"),
                &json!("Fixture"),
                &json!("A0FIX"),
                &json!(["U1"]),
                &json!("xoxb-…good"),
            )
        );
        assert!(
            shown["manifestUrl"]
                .as_str()
                .unwrap()
                .starts_with("https://api.slack.com/apps?new_app=1&manifest_yaml=")
        );
        let listed: Value = app(http.get(&bots)).await.unwrap().json().await.unwrap();
        assert_eq!(
            listed[0]["slackApp"],
            json!({"connected":true,"botUser":"U0FIX","botName":"ada","teamName":"Fixture"})
        );
        // tokens live in secrets.json, not in the Postgres table
        let stored: Vec<Value> = std::thread::scope(|s| {
            s.spawn(|| t.db.query("select bot_token from agent_bot_slack", &[]))
                .join()
                .unwrap()
                .unwrap()
        });
        assert_eq!(stored[0]["bot_token"], "");
        let secrets = trame_local::secrets::read(&t.root.join("secrets.json"));
        assert_eq!(secrets["bots"]["ada"]["slack"]["botToken"], "xoxb-good");

        // one Slack app answers for one bot
        let taken = app(http.put(format!("{bots}/{}/slack", ids[1])).json(&good))
            .await
            .unwrap();
        assert_eq!(taken.status(), 409);

        let patched: Value = app(http
            .patch(&slack)
            .json(&json!({"anyone":true,"allowed":[]})))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
        assert_eq!(
            (&patched["anyone"], &patched["allowed"]),
            (&json!(true), &json!([]))
        );

        assert_eq!(app(http.delete(&slack)).await.unwrap().status(), 200);
        let shown: Value = app(http.get(&slack)).await.unwrap().json().await.unwrap();
        assert_eq!(shown["connected"], false);
        let listed: Value = app(http.get(&bots)).await.unwrap().json().await.unwrap();
        assert_eq!(listed[0]["slackApp"], Value::Null);
    });
}

#[test]
fn a_bots_tool_is_kept_without_ever_showing_its_token() {
    let t = TestDb::with_env(&[("SHELL", "/bin/sh")]);
    let base = t.base_url();
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let http = reqwest::Client::new();
        let token = agent_token(&base).await;
        let app = |req: reqwest::RequestBuilder| req.header(TOKEN_HEADER, &token).send();
        let bots = format!("{base}/api/agent/bots");
        let bot: Value = app(http.post(&bots).json(&json!({"name":"ada"})))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let tools = format!("{bots}/{}/tools", bot["id"].as_str().unwrap());
        let gh = format!("{tools}/gh");

        for (body, want) in [
            (json!({"secret":"ghp_s3cret","hosts":["10.0.0.1"]}), 400),
            (json!({"secret":"ghp_s3cret"}), 200),
            (json!({"vars":{"GH_REPO":"a/b"}}), 200),
        ] {
            let sent = app(http.put(&gh).json(&body)).await.unwrap();
            assert_eq!(sent.status(), want, "{body}");
            assert!(!sent.text().await.unwrap().contains("s3cret"), "{body}");
        }
        let listed = app(http.get(&tools)).await.unwrap().text().await.unwrap();
        assert!(!listed.contains("s3cret"), "{listed}");
        let mut listed: Value = serde_json::from_str(&listed).unwrap();
        // where `gh` is installed differs by machine
        listed[0].as_object_mut().unwrap().remove("program");
        assert_eq!(
            listed,
            json!([{
                "name":"gh","hosts":["api.github.com","github.com"],"env":["GH_TOKEN"],
                "vars":{"GH_REPO":"a/b","GH_TELEMETRY":"false"},"placeholder":"trame_secret_gh_","token":true,
            }])
        );
        for want in [200, 404] {
            assert_eq!(app(http.delete(&gh)).await.unwrap().status(), want);
        }
        let listed: Value = app(http.get(&tools)).await.unwrap().json().await.unwrap();
        assert_eq!(listed, json!([]));

        // a tool may wait for its hosts, which the bot's blocked requests then suggest
        let waiting = app(http.put(format!("{tools}/acme")).json(&json!({"secret":"s3cret","env":["ACME_TOKEN"]})));
        let waiting: Value = waiting.await.unwrap().json().await.unwrap();
        assert_eq!(waiting["hosts"], json!([]));
        let blocked = format!("{bots}/{}/blocked", bot["id"].as_str().unwrap());
        let blocked: Value = app(http.get(&blocked)).await.unwrap().json().await.unwrap();
        assert_eq!(blocked, json!([]));
        let presets = format!("{base}/api/agent/tool-presets");
        let presets: Value = app(http.get(&presets)).await.unwrap().json().await.unwrap();
        assert_eq!(presets[2]["name"], "gcx");
        assert_eq!(presets[2]["server"], "GRAFANA_SERVER");
        assert!(presets[0]["installed"].is_boolean());
        // an agent's key can be added on any machine: it has no program
        assert_eq!(presets[3]["agent"], "vibe");
        assert_eq!(presets[3]["installed"], true);
        assert_eq!((&presets[0]["mint"], &presets[2]["mint"]), (&json!(false), &json!(true)));
        let sent = app(http.post(format!("{gh}/mint"))).await.unwrap();
        assert_eq!(sent.status(), 400, "only gcx can make its token");
    });
}

#[test]
fn a_bots_grafana_token_is_made_with_gcx_and_never_shown() {
    let dir =
        trame_local::workspace().join(format!(".scratch/gcx-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&dir).unwrap();
    // first on PATH, over a HOME without a login: a real gcx is never run
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/login-bin:/usr/bin:/bin"
    );
    let home = dir.to_str().unwrap();
    let t = TestDb::with_env(&[("PATH", path), ("HOME", home), ("FAKE_GCX", home)]);
    let base = t.base_url();

    let grafana = |id: &str| json!({"stacks":{"acme":{"grafana":{"server":"https://acme.grafana.net/",id:1,"token":"**REDACTED**"}}}});
    let account = |role: &str| json!({"items":[{"id":7,"name":"ada","role":role}]});
    let nobody = json!({"items":[{"id":5,"name":"other","role":"Viewer"}]});
    let vars = |id: &str| json!({id:"1","GCX_TELEMETRY":"disabled","GRAFANA_SERVER":"https://acme.grafana.net"});
    let (create, token, revoke) = ("create ada", "create-token 7", "delete-token 7 3");
    // gcx's config, its accounts, the key it writes, the request, what comes back, what it changed
    let cases = [
        (
            (grafana("org-id"), &nobody, "glsa_s3cret\n", json!({})),
            Ok(vars("GRAFANA_ORG_ID")),
            vec![create, token],
        ),
        (
            (
                grafana("stack-id"),
                &account("Viewer"),
                "glsa_s3cret\n",
                json!({"hosts":["Acme.grafana.net"]}),
            ),
            Ok(vars("GRAFANA_STACK_ID")),
            vec![token],
        ),
        (
            (
                grafana("org-id"),
                &account("Admin"),
                "glsa_s3cret\n",
                json!({}),
            ),
            Err("not read-only (Admin)"),
            vec![],
        ),
        (
            (
                json!({"contexts":{"default":{}}}),
                &nobody,
                "glsa_s3cret\n",
                json!({}),
            ),
            Err("gcx is not logged in"),
            vec![],
        ),
        (
            (
                grafana("org-id"),
                &nobody,
                "glsa_s3cret\n",
                json!({"hosts":["other.grafana.net"]}),
            ),
            Err("gcx is logged in to acme.grafana.net, not other.grafana.net"),
            vec![],
        ),
        (
            (grafana("org-id"), &account("Viewer"), "", json!({})),
            Err("gcx: token refused: 403 Forbidden"),
            vec![token],
        ),
        // the tool cannot be saved with it
        (
            (
                grafana("org-id"),
                &account("Viewer"),
                "glsa_s3cret two\n",
                json!({}),
            ),
            Err("; the new token was revoked"),
            vec![token, revoke],
        ),
    ];
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let http = reqwest::Client::new();
        let app_token = agent_token(&base).await;
        let app = |req: reqwest::RequestBuilder| req.header(TOKEN_HEADER, &app_token).send();
        let bots = format!("{base}/api/agent/bots");
        let bot = app(http.post(&bots).json(&json!({"name":"ada"})));
        let bot: Value = bot.await.unwrap().json().await.unwrap();
        let tools = format!("{bots}/{}/tools", bot["id"].as_str().unwrap());

        for ((config, accounts, key, body), want, changed) in cases {
            for (file, content) in [
                ("config", config.to_string()),
                ("accounts", accounts.to_string()),
                ("key", key.to_owned()),
                ("calls", String::new()),
            ] {
                std::fs::write(dir.join(file), content).unwrap();
            }
            let sent = app(http.post(format!("{tools}/gcx/mint")).json(&body));
            let sent = sent.await.unwrap();
            let status = sent.status().as_u16();
            let answer = sent.text().await.unwrap();
            assert!(!answer.contains("s3cret"), "{answer}");
            assert!(!answer.contains("from-its-config"), "{answer}");
            let answer: Value = serde_json::from_str(&answer).unwrap();
            let listed: Value = app(http.get(&tools)).await.unwrap().json().await.unwrap();
            let secrets = std::fs::read(t.root.join("secrets.json")).unwrap_or_default();
            let secrets: Value = serde_json::from_slice(&secrets).unwrap_or_default();
            let stored = &secrets["bots"]["ada"]["tools"]["gcx"];
            match want {
                Ok(vars) => {
                    assert_eq!(status, 200, "{answer}");
                    assert_eq!(answer["hosts"], json!(["acme.grafana.net"]));
                    assert_eq!((&answer["vars"], &answer["token"]), (&vars, &json!(true)));
                    assert_eq!(listed, json!([answer]));
                    assert_eq!(stored, "glsa_s3cret");
                    app(http.delete(format!("{tools}/gcx"))).await.unwrap();
                }
                Err(why) => {
                    assert_eq!(status, 400, "{answer}");
                    assert!(answer["error"].as_str().unwrap().contains(why), "{answer}");
                    assert_eq!((&listed, stored), (&json!([]), &Value::Null), "{why}");
                }
            }

            let calls = std::fs::read_to_string(dir.join("calls")).unwrap();
            let made: Vec<&str> = calls
                .lines()
                .filter_map(|c| c.split_once(" service-accounts ").map(|(_, c)| c))
                .filter(|c| !c.starts_with("list "))
                .collect();
            assert_eq!(made.len(), changed.len(), "{calls}");
            for (made, want) in made.iter().zip(&changed) {
                assert!(made.starts_with(&format!("{want} ")), "{calls}");
                if let Some((_, file)) = made.split_once("--output-file ") {
                    let file = file.split(' ').next().unwrap();
                    let folder = std::path::Path::new(file).parent().unwrap();
                    assert!(!folder.exists(), "{file} is left behind");
                }
            }
        }
    });
    drop(t);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_configuration_token_creates_each_bots_app_once() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let slack = rt.block_on(fake_slack_api());
    let url = format!("http://{slack}/api/");
    let mut t = TestDb::with_env(&[("TRAME_SLACK_API_URL", &url)]);
    let base = t.base_url();
    let held = rt.block_on(async {
        let http = reqwest::Client::new();
        let token = reqwest::get(format!("{base}/api/term/token"))
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["token"]
            .as_str()
            .unwrap()
            .to_owned();
        let app = |req: reqwest::RequestBuilder| req.header(TOKEN_HEADER, &token).send();
        let bot: Value = app(http
            .post(format!("{base}/api/agent/bots"))
            .json(&json!({"name":"ada"})))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
        let create = format!(
            "{base}/api/agent/bots/{}/slack/app",
            bot["id"].as_str().unwrap()
        );
        let config = format!("{base}/api/agent/slack/config");

        let none = app(http.post(&create).json(&json!({}))).await.unwrap();
        assert_eq!(none.status(), 400);
        assert!(
            none.text()
                .await
                .unwrap()
                .contains("no Slack configuration token")
        );
        for (body, status) in [
            (json!({"refreshToken":"xoxb-1-good"}), 400),
            (json!({"refreshToken":"xoxe-1-spent"}), 400),
            (json!({"refreshToken":"xoxe-1-good"}), 200),
        ] {
            assert_eq!(
                app(http.put(&config).json(&body)).await.unwrap().status(),
                status,
                "{body}"
            );
        }
        let listed = app(http.get(&config)).await.unwrap().text().await.unwrap();
        assert_eq!(
            listed, r#"[{"team":"T0FIX","user":"U0FIX"}]"#,
            "no token leaves"
        );
        assert_eq!(
            reqwest::get(&config).await.unwrap().status(),
            401,
            "only the app reads it"
        );

        let first = app(http.post(&create).json(&json!({}))).await.unwrap();
        assert_eq!(first.status(), 201);
        let first: Value = first.json().await.unwrap();
        assert_eq!(
            (&first["appId"], &first["created"], &first["installUrl"]),
            (
                &json!("A0NEW"),
                &json!(true),
                &json!("https://api.slack.com/apps/A0NEW/oauth")
            )
        );
        let again: Value = app(http.post(&create).json(&json!({})))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(
            (&again["appId"], &again["created"]),
            (&json!("A0NEW"), &json!(false))
        );

        // an update is for the app the bot is connected to: it keeps its manifest and adds to it
        let update = json!({"update":true});
        let early = app(http.post(&create).json(&update)).await.unwrap();
        assert_eq!(early.status(), 404, "not connected yet");
        let connect =
            json!({"appToken":"xapp-1-A0FIX-1-good","botToken":"xoxb-good","anyone":true});
        let slack = create.trim_end_matches("/app");
        assert_eq!(
            app(http.put(slack).json(&connect)).await.unwrap().status(),
            200
        );
        let updated: Value = app(http.post(&create).json(&update))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(
            (
                &updated["appId"],
                &updated["updated"],
                &updated["reinstall"],
                &updated["installUrl"]
            ),
            (
                &json!("A0FIX"),
                &json!(true),
                &json!(true),
                &json!("https://api.slack.com/apps/A0FIX/oauth")
            )
        );
        token
    });
    let rows = std::thread::scope(|s| {
        s.spawn(|| {
            t.db.query("select team_id, refresh_token from agent_slack_config", &[])
        })
        .join()
        .unwrap()
        .unwrap()
    });
    assert_eq!(rows[0]["refresh_token"], "");
    let team = rows[0]["team_id"].as_str().unwrap();
    let secrets = trame_local::secrets::read(&t.root.join("secrets.json"));
    assert_eq!(
        secrets["slackConfig"][team]["refreshToken"], "xoxe-1-good-next",
        "the spent token is replaced"
    );
    drop(held);
}
