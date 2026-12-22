// A plugin in its own process against a real Trame: this binary again, running `plugin_process`.
mod common;
use axum::{
    body::Body,
    extract::{FromRequestParts, ws},
    http::Request,
};
use common::TestDb;
use futures_util::{SinkExt as _, StreamExt as _};
use serde_json::{Value, json};
use std::{
    os::unix::fs::PermissionsExt,
    path::Path,
    time::{Duration, Instant},
};
use trame_plugin as api;

struct Hello;
static HELLO: Hello = Hello;

fn db(native: &api::Native) -> anyhow::Result<api::Db> {
    api::Db::connect(
        &native.root.join("socket"),
        &native.origin,
        Some(native.settings.clone()),
    )
}

/// Writes a page inside `exclusive` and a transaction, then ends as `how` says.
fn write(native: &api::Native, title: &str, how: &str) -> anyhow::Result<Value> {
    db(native)?.exclusive(|db| {
        db.transaction(|db| {
            let id = api::create_page(db, &json!({"title": title}))?;
            let id = id.as_str().unwrap_or_default().to_owned();
            // reads its own write, through a nested operation
            let page = db.transaction(|db| api::get_page(db, &id))?;
            anyhow::ensure!(page["title"] == title, "wrote {page}");
            match how {
                "fail" => anyhow::bail!("changed my mind"),
                "die" => std::process::abort(),
                _ => Ok(page),
            }
        })
    })
}

/// Keeps a transaction open, as `how` says, until Trame gives up on it.
fn hold(native: &api::Native, how: &str) -> anyhow::Result<()> {
    let page = json!({"title": "held"});
    if how == "deaf" {
        // asks for more than the socket holds, and never reads it
        let host = std::env::var_os(api::ENV_HOST).unwrap();
        let mut io = std::os::unix::net::UnixStream::connect(host)?;
        api::write_frame(&mut io, &json!(["transaction", null]))?;
        api::read_frame(&mut io)?;
        api::write_frame(&mut io, &json!(["create_page", [page]]))?;
        api::read_frame(&mut io)?;
        let big = "select repeat('x', 20000000) as x";
        api::write_frame(&mut io, &json!(["query", [big, []]]))?;
        std::mem::forget(io);
        anyhow::bail!("left it unread");
    }
    db(native)?.transaction(|db| {
        api::create_page(db, &page)?;
        loop {
            let pause = if how == "silent" { 4000 } else { 20 };
            std::thread::sleep(Duration::from_millis(pause));
            db.query("select 1", &[])?;
        }
    })
}

impl api::Plugin for Hello {
    fn id(&self) -> &'static str {
        "hello"
    }
    fn label(&self) -> &'static str {
        "Hello"
    }
    fn glyph(&self) -> &'static str {
        "h"
    }
    fn description(&self) -> &'static str {
        "test plugin"
    }
    fn version(&self) -> Option<(&'static str, &'static str)> {
        Some(("1.2.3", "acme/hello"))
    }
    fn badge(&self, slice: &Value) -> Option<u64> {
        slice["greeting"].as_str().map(|g| g.len() as u64)
    }
    fn ungated(&self, sub: &str) -> bool {
        sub == "/test"
    }
    fn sanitize(&self, raw: &Value, current: &Value) -> Value {
        json!({"greeting": raw["greeting"], "token": raw["token"], "had": current["greeting"]})
    }
    fn settings_view(&self, slice: &Value) -> Value {
        json!({"greeting": slice["greeting"], "hasToken": slice["token"].is_string()})
    }
    fn commands(&self) -> &'static [api::CliCommand] {
        &[api::CliCommand {
            name: "greet",
            usage: "<name>",
            summary: "greets",
        }]
    }
    fn command(&'static self, _: api::Native, name: String, args: Vec<String>) -> api::CliFuture {
        Box::pin(
            async move { api::CliReply::ok(format!("{name} {}", args.join(",")), json!(args)) },
        )
    }
    fn route(
        &'static self,
        native: api::Native,
        sub: String,
        req: Request<Body>,
    ) -> api::RouteFuture {
        Box::pin(async move {
            let query = req.uri().query().unwrap_or("").to_owned();
            match sub.as_str() {
                "/test" => api::json_response(200, json!({"pid": std::process::id()})),
                "/exit" => std::process::exit(3),
                "/ws" => {
                    let (mut parts, _) = req.into_parts();
                    let ws = ws::WebSocketUpgrade::from_request_parts(&mut parts, &())
                        .await
                        .unwrap();
                    ws.on_upgrade(|mut socket| async move {
                        while let Some(Ok(message)) = socket.next().await {
                            if socket.send(message).await.is_err() {
                                break;
                            }
                        }
                    })
                }
                "/page" => {
                    let (title, how) = query.split_once('&').unwrap_or((&query, ""));
                    let (title, how) = (title.to_owned(), how.to_owned());
                    let out = api::blocking(move || write(&native, &title, &how)).await;
                    match out.unwrap() {
                        Ok(page) => api::json_response(200, page),
                        Err(e) => api::json_response(422, json!({"error": e.to_string()})),
                    }
                }
                "/hold" => {
                    let out = api::blocking(move || hold(&native, &query)).await;
                    let error = out.unwrap().unwrap_err().to_string();
                    api::json_response(422, json!({"error": error}))
                }
                _ => {
                    let method = req.method().to_string();
                    let header = req.headers().get("x-test").cloned();
                    let slice = api::settings::plugin(&native.settings, "hello");
                    let bytes = axum::body::to_bytes(req.into_body(), 1 << 20)
                        .await
                        .unwrap();
                    api::json_response(
                        418,
                        json!({
                            "sub": sub, "query": query, "method": method, "slice": slice,
                            "header": header.and_then(|h| h.to_str().ok().map(str::to_owned)),
                            "body": String::from_utf8_lossy(&bytes),
                        }),
                    )
                }
            }
        })
    }
}

#[test]
#[ignore = "the plugin's own process, started by Trame"]
fn plugin_process() {
    let _ = api::serve(&HELLO);
}

fn wait<T>(work: impl Future<Output = T>) -> T {
    tokio::runtime::Runtime::new().unwrap().block_on(work)
}

fn call(t: &TestDb, method: &str, path: &str, body: &str) -> (u16, Value) {
    wait(async {
        let res = reqwest::Client::builder()
            .no_proxy()
            .build()
            .unwrap()
            .request(
                method.parse().unwrap(),
                format!("{}/api/plugins{path}", t.base_url()),
            )
            .header("content-type", "application/json")
            .header("x-test", "kept")
            .body(body.to_owned())
            .timeout(Duration::from_secs(30))
            .send()
            .await
            .unwrap();
        let status = res.status().as_u16();
        (status, res.json().await.unwrap_or(Value::Null))
    })
}

fn listed(t: &TestDb, id: &str) -> Value {
    let (_, list) = call(t, "GET", "", "");
    let list = list.as_array().unwrap();
    list.iter()
        .find(|p| p["id"] == id)
        .cloned()
        .unwrap_or(Value::Null)
}

fn eventually(what: &str, mut check: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(15);
    while !check() {
        assert!(Instant::now() < deadline, "never happened: {what}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Running, and not a zombie; `ps` answers on macOS too.
fn alive(pid: &Value) -> bool {
    let ps = std::process::Command::new("ps")
        .args(["-o", "stat=", "-p", &pid.to_string()])
        .output()
        .unwrap();
    let state = String::from_utf8_lossy(&ps.stdout).trim().to_owned();
    !state.is_empty() && !state.starts_with('Z')
}

/// Replaces the installed program.
fn program(t: &TestDb, script: &str) {
    let plugin = t.root.join("plugins/native/hello/plugin");
    std::fs::write(&plugin, script).unwrap();
    std::fs::set_permissions(plugin, PermissionsExt::from_mode(0o755)).unwrap();
}

/// A Trame with the package installed and running; `with_files` writes it without its exec bit.
fn start(env: &[(&str, &str)]) -> TestDb {
    let manifest = api::manifest(&HELLO);
    let json = serde_json::to_vec(&manifest).unwrap();
    let mut newer = serde_json::to_value(&manifest).unwrap();
    newer["protocol"] = json!(api::PROTOCOL + 1);
    let newer = serde_json::to_vec(&newer).unwrap();
    let exe = std::env::current_exe().unwrap();
    // with a child of its own, like a `kubectl` in flight
    let script = format!(
        "#!/bin/sh\nsleep 60 &\necho $! > \"$0.child\"\nexec '{}' --ignored --exact plugin_process --nocapture\n",
        exe.display()
    );
    let t = TestDb::with_files(
        env,
        &[
            ("plugins/native/hello/plugin", script.as_bytes()),
            ("plugins/native/hello/plugin.json", &json),
            ("plugins/native/hello/plugin.js", b"/* frontend */"),
            ("plugins/native/renamed/plugin", script.as_bytes()),
            ("plugins/native/renamed/plugin.json", &json),
            ("plugins/native/notebook/plugin.json", &json),
            ("plugins/native/newer/plugin.json", &newer),
        ],
    );
    eventually("a start failure is shown", || {
        let error = listed(&t, "hello")["error"].clone();
        error.as_str().is_some_and(|e| e.contains("cannot start"))
    });
    program(&t, &script);
    let (status, reloaded) = call(&t, "POST", "/hello/reload", "");
    assert_eq!(
        (status, &reloaded["web"]),
        (200, &json!(true)),
        "{reloaded}"
    );
    t
}

fn titles(t: &mut TestDb) -> Vec<Value> {
    let rows = t.db.query(
        "select title from pages where not deleted order by title",
        &[],
    );
    rows.unwrap().iter().map(|r| r["title"].clone()).collect()
}

#[test]
fn a_plugin_process_answers_like_a_compiled_one() {
    let mut t = start(&[]);
    let hello = listed(&t, "hello");
    assert_eq!(
        (&hello["version"], &hello["repo"], &hello["error"]),
        (&json!("1.2.3"), &json!("acme/hello"), &Value::Null)
    );
    for (id, error) in [
        ("renamed", "is not the folder name"),
        ("newer", "needs a newer Trame"),
    ] {
        let listed = listed(&t, id);
        assert!(
            listed["error"].as_str().is_some_and(|e| e.contains(error)),
            "{id}: {listed}"
        );
    }
    assert_eq!(listed(&t, "notebook")["error"], Value::Null);

    // the gate is Trame's: only what the plugin opens answers while it is off
    assert_eq!(call(&t, "GET", "/hello/echo", "").0, 403);
    assert_eq!(call(&t, "GET", "/hello/test", "").0, 200);
    call(&t, "POST", "/hello/enable", r#"{"enabled": true}"#);
    let (_, view) = call(
        &t,
        "POST",
        "/hello/settings",
        r#"{"greeting": "Salut", "token": "s3cret", "other": 1}"#,
    );
    assert_eq!(
        view,
        json!({"greeting": "Salut", "hasToken": true, "enabled": true})
    );

    let (status, echo) = call(&t, "PUT", "/hello/a%2Fb/c?x=1&y=%20", "sent");
    assert_eq!(
        (status, echo),
        (
            418,
            json!({
                "sub": "/a%2Fb/c", "query": "x=1&y=%20", "method": "PUT",
                "slice": {"enabled": true, "greeting": "Salut", "token": "s3cret", "had": null},
                "header": "kept", "body": "sent",
            })
        )
    );
    assert_eq!(
        call(
            &t,
            "POST",
            "/hello/cli",
            r#"{"name": "greet", "args": ["a", "b"]}"#
        ),
        (
            200,
            json!({"code": 0, "text": "greet a,b", "json": ["a", "b"]})
        )
    );
    assert_eq!(call(&t, "GET", "/web/wasm/hello.js", "").0, 200);
    assert_eq!(call(&t, "GET", "/web/wasm/hello.css", "").0, 404);
    eventually("the badge reaches the list", || {
        listed(&t, "hello")["badge"] == 5
    });

    let url = format!("{}/api/plugins/hello/ws", t.base_url()).replacen("http", "ws", 1);
    wait(async {
        let (mut socket, _) = tokio_tungstenite::connect_async(url).await.unwrap();
        for text in ["one", "two"] {
            socket.send(text.into()).await.unwrap();
            assert_eq!(socket.next().await.unwrap().unwrap(), text.into());
        }
    });

    let (status, page) = call(&t, "POST", "/hello/page?kept", "");
    assert_eq!((status, &page["title"]), (200, &json!("kept")), "{page}");
    assert_eq!(
        call(&t, "POST", "/hello/page?refused&fail", ""),
        (422, json!({"error": "changed my mind"}))
    );
    assert_eq!(titles(&mut t), [json!("kept")]);
}

#[test]
fn a_plugin_that_dies_leaves_trame_and_its_data_alone() {
    let mut t = start(&[]);
    call(&t, "POST", "/hello/enable", r#"{"enabled": true}"#);
    let pid = |t: &TestDb| call(t, "GET", "/hello/test", "").1["pid"].clone();
    let first = pid(&t);
    let child = std::fs::read(t.root.join("plugins/native/hello/plugin.child")).unwrap();
    let child: Value = serde_json::from_slice(&child).unwrap();
    assert!(alive(&first) && alive(&child));
    // dies holding Trame's database gate, halfway through a transaction
    assert_eq!(call(&t, "POST", "/hello/page?lost&die", "").0, 502);
    let second = pid(&t);
    assert!(second.is_u64() && second != first && !alive(&first) && !alive(&child));
    assert_eq!(call(&t, "POST", "/hello/page?after", "").0, 200);
    assert_eq!(titles(&mut t), [json!("after")]);

    // crashing in a row: refused with a reason, then back once it holds
    eventually("a crash loop is reported", || {
        call(&t, "GET", "/hello/exit", "").0 == 503
    });
    let error = listed(&t, "hello")["error"].clone();
    assert!(
        error.as_str().is_some_and(|e| e.contains("exit status: 3")),
        "{error}"
    );
    eventually("it runs again", || pid(&t).is_u64());

    // the package removed, then Trame killed: no process stays behind
    let folder = t.root.join("plugins/native/hello");
    let aside = t.root.join("hello-aside");
    let running = pid(&t);
    std::fs::rename(&folder, &aside).unwrap();
    assert_eq!(
        call(&t, "POST", "/hello/reload", ""),
        (200, json!({"removed": "hello"}))
    );
    assert!(!alive(&running));
    assert_eq!(call(&t, "GET", "/hello/test", "").0, 404);
    std::fs::rename(&aside, &folder).unwrap();
    call(&t, "POST", "/hello/reload", "");
    let last = pid(&t);
    assert!(alive(&last));
    kill_trame(&t.root);
    eventually("the plugin ends with Trame", || !alive(&last));
}

#[test]
fn a_reload_answers_whether_the_new_program_serves() {
    let t = start(&[("TRAME_PLUGIN_READY_MS", "3000")]);
    call(&t, "POST", "/hello/enable", r#"{"enabled": true}"#);
    let good = std::fs::read_to_string(t.root.join("plugins/native/hello/plugin")).unwrap();
    for (script, why) in [
        ("#!/bin/sh\nexec sleep 60\n", "did not answer within 3s"),
        ("#!/bin/sh\nexit 7\n", "exit status: 7"),
        ("#!/no/such/shell\n", "cannot start"),
    ] {
        program(&t, script);
        let (status, answer) = call(&t, "POST", "/hello/reload", "");
        let error = answer["error"].as_str().unwrap_or_default();
        assert!(status == 502 && error.contains(why), "{status} {answer}");
        // refused, not queued for a program that never takes them
        assert_eq!(call(&t, "GET", "/hello/echo", "").0, 503, "{why}");
        assert!(listed(&t, "hello")["error"].is_string(), "{why}");
    }
    program(&t, &good);
    assert_eq!(call(&t, "POST", "/hello/reload", "").0, 200);
    assert_eq!(call(&t, "GET", "/hello/echo", "").0, 418);
    assert_eq!(listed(&t, "hello")["error"], Value::Null);

    // a package that never loaded leaves the list with its folder
    std::fs::remove_dir_all(t.root.join("plugins/native/renamed")).unwrap();
    assert_eq!(call(&t, "POST", "/renamed/reload", "").0, 200);
    assert_eq!(listed(&t, "renamed"), Value::Null);
    assert_eq!(call(&t, "POST", "/renamed/reload", "").0, 404);
}

#[test]
fn a_plugin_holds_the_database_for_a_bounded_time() {
    let mut t = start(&[
        ("TRAME_PLUGIN_HELD_IDLE_MS", "1500"),
        ("TRAME_PLUGIN_HELD_MAX_MS", "3000"),
    ]);
    call(&t, "POST", "/hello/enable", r#"{"enabled": true}"#);
    for how in ["busy", "deaf", "silent"] {
        assert_eq!(
            call(&t, "POST", &format!("/hello/hold?{how}"), "").0,
            422,
            "{how}"
        );
        // the next write gets the database, whatever the last one did with it
        assert_eq!(
            call(&t, "POST", &format!("/hello/page?after {how}"), "").0,
            200,
            "{how}"
        );
    }
    let pages = titles(&mut t);
    assert_eq!(pages.len(), 3, "a held write was kept: {pages:?}");
}

#[allow(unsafe_code, reason = "libc::kill on the test server")]
fn kill_trame(root: &Path) {
    let port: Value =
        serde_json::from_slice(&std::fs::read(root.join("port.json")).unwrap()).unwrap();
    let pid = i32::try_from(port["pid"].as_i64().unwrap()).unwrap();
    // SAFETY: a plain syscall on our own child
    unsafe {
        libc::kill(pid, libc::SIGKILL);
    }
}
