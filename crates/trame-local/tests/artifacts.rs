mod common;
use common::TestDb;
use serde_json::{Value, json};

fn create(t: &mut TestDb, body: Value) -> String {
    let (status, r) = t.request("POST", "/api/artifacts", body);
    assert_eq!(status, 200, "{r}");
    r["id"].as_str().unwrap().to_owned()
}

// through the HTTP front door: status, CSP header, body
fn serve(t: &TestDb, path: &str) -> (u16, String, String) {
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let r = reqwest::Client::builder()
            .no_proxy()
            .build()
            .unwrap()
            .get(format!("{}{path}", t.base_url()))
            .send()
            .await
            .unwrap();
        let csp = r
            .headers()
            .get("content-security-policy")
            .map(|v| v.to_str().unwrap().to_owned())
            .unwrap_or_default();
        (r.status().as_u16(), csp, r.text().await.unwrap())
    })
}

#[test]
fn versions_grow_and_restore_publishes_again() {
    let mut t = TestDb::new();
    let project = t
        .request(
            "POST",
            "/api/pages",
            json!({"title":"Acme","kind":"project"}),
        )
        .1["id"]
        .clone();
    let card = t
        .request(
            "POST",
            "/api/sessions",
            json!({"title":"Picker","client_id":project}),
        )
        .1["id"]
        .clone();
    let id = create(
        &mut t,
        json!({"title":"Size picker","html":"<p>one</p>","session_id":card}),
    );
    let (_, r) = t.request(
        "POST",
        &format!("/api/artifacts/{id}"),
        json!({"html":"<p>two</p>","title":"Size picker v2","note":"bigger"}),
    );
    assert_eq!(r["version"], 2);
    let (_, r) = t.request(
        "POST",
        &format!("/api/artifacts/{id}/restore/1"),
        json!(null),
    );
    assert_eq!(r["version"], 3);

    let (_, a) = t.request("GET", &format!("/api/artifacts/{id}"), json!(null));
    assert_eq!(a["title"], "Size picker v2");
    // a card's artifact files under the card's project
    assert_eq!((&a["client_id"], &a["project"]), (&project, &json!("Acme")));
    assert_eq!(a["version"], 3);
    let notes: Vec<_> = a["versions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| (v["version"].clone(), v["note"].clone()))
        .collect();
    assert_eq!(
        notes,
        [
            (json!(3), json!("Restored v1")),
            (json!(2), json!("bigger")),
            (json!(1), json!(""))
        ]
    );
    let (_, list) = t.request("GET", "/api/artifacts", json!(null));
    assert_eq!(list[0]["id"], json!(id));
    assert_eq!(list[0]["version"], 3);

    // served on an opaque origin: the latest by default, any version with ?v=
    for (query, want) in [("", "<p>one</p>"), ("?v=2", "<p>two</p>")] {
        let (status, csp, body) = serve(&t, &format!("/artifact/{id}{query}"));
        assert_eq!(status, 200, "{query}");
        assert!(
            body.starts_with("<script>") && body.contains("window.trame="),
            "{query}"
        );
        assert!(body.ends_with(want), "{query}");
        assert!(csp.starts_with("sandbox allow-scripts"), "{csp}");
        assert!(!csp.contains("allow-same-origin"), "{csp}");
    }
    for query in ["?v=9", "?v=x"] {
        assert_eq!(serve(&t, &format!("/artifact/{id}{query}")).0, 404);
    }

    let (status, _) = t.request("POST", &format!("/api/artifacts/{id}/delete"), json!(null));
    assert_eq!(status, 200);
    assert_eq!(serve(&t, &format!("/artifact/{id}")).0, 404);
    for (method, path, body) in [
        ("GET", format!("/api/artifacts/{id}"), json!(null)),
        ("POST", format!("/api/artifacts/{id}"), json!({"html":"x"})),
        ("POST", format!("/api/artifacts/{id}/delete"), json!(null)),
        (
            "POST",
            format!("/api/artifacts/{id}/state"),
            json!({"key":"k","value":1}),
        ),
    ] {
        assert_eq!(t.request(method, &path, body).0, 404, "{method} {path}");
    }
    let (_, list) = t.request("GET", "/api/artifacts", json!(null));
    assert_eq!(list, json!([]));

    // without a card, it files under the project owning repo_path, like a page
    t.request(
        "POST",
        "/api/sessions",
        json!({"title":"Repo","client_id":project,"repo_path":"/home/demo/acme"}),
    );
    let id = create(
        &mut t,
        json!({"title":"Chart","html":"<p/>","repo_path":"/home/demo/acme/web"}),
    );
    let (_, a) = t.request("GET", &format!("/api/artifacts/{id}"), json!(null));
    assert_eq!(a["client_id"], project);
}

#[test]
fn rejects_invalid_artifacts() {
    let mut t = TestDb::new();
    let missing = "aaf9a808-4376-4bd3-b90b-645bb0fd634d";
    let big = "x".repeat(512 * 1024 + 1);
    for (body, status) in [
        (json!({"html":"<p/>"}), 400),
        (json!({"title":"T"}), 400),
        (json!({"title":"T","html":"  "}), 400),
        (json!({"title":"T","html":big}), 413),
        (
            json!({"title":"T","html":"<p/>","session_id":"card-1"}),
            400,
        ),
        (json!({"title":"T","html":"<p/>","session_id":missing}), 404),
        (json!({"title":"T","html":"<p/>","project_id":missing}), 404),
    ] {
        let (got, r) = t.request("POST", "/api/artifacts", body.clone());
        assert_eq!(got, status, "{body:.80} → {r}");
    }
    let id = create(&mut t, json!({"title":"T","html":"<p/>"}));
    let (got, _) = t.request("POST", &format!("/api/artifacts/{id}"), json!({"html":big}));
    assert_eq!(got, 413);
    let (got, _) = t.request(
        "POST",
        &format!("/api/artifacts/{id}/restore/2"),
        json!(null),
    );
    assert_eq!(got, 404);
    assert_eq!(
        t.request("GET", &format!("/api/artifacts/{missing}"), json!(null))
            .0,
        404
    );
}

#[test]
fn saved_state_keeps_one_value_per_key_within_limits() {
    let mut t = TestDb::new();
    let id = create(&mut t, json!({"title":"Notes","html":"<p/>"}));
    let state = format!("/api/artifacts/{id}/state");
    for (key, value) in [
        ("draft:a", json!({"size":"M"})),
        ("draft:b", json!([1, 2])),
        ("name", json!("Sam")),
        ("name", json!("Alex")),
        ("draft:b", json!(null)),
    ] {
        let (status, r) = t.request("POST", &state, json!({"key":key,"value":value}));
        assert_eq!(status, 200, "{key}: {r}");
    }
    for (query, want) in [
        ("", json!({"draft:a":{"size":"M"},"name":"Alex"})),
        ("?key=name", json!({"name":"Alex"})),
        ("?key=draft:b", json!({})),
        ("?prefix=draft:", json!({"draft:a":{"size":"M"}})),
    ] {
        assert_eq!(
            t.request("GET", &format!("{state}{query}"), json!(null)).1,
            want,
            "{query}"
        );
    }
    // a key overwritten or removed stays one row, so every machine merges into it
    let rows =
        t.db.query(
            "select count(*)::int as n from artifact_state where artifact_id = $1",
            &[json!(id)],
        )
        .unwrap();
    assert_eq!(rows[0]["n"], 3);

    let chunk = "x".repeat(63 * 1024);
    for (body, status) in [
        (json!({"value":1}), 400),
        (json!({"key":"k".repeat(257),"value":1}), 400),
        (json!({"key":"big","value":"x".repeat(64 * 1024)}), 413),
    ] {
        assert_eq!(
            t.request("POST", &state, body.clone()).0,
            status,
            "{body:.80}"
        );
    }
    for i in 0..17 {
        let (status, _) = t.request(
            "POST",
            &state,
            json!({"key":format!("chunk:{i}"),"value":chunk}),
        );
        assert_eq!(status, if i < 16 { 200 } else { 413 }, "chunk {i}");
    }
    // rewriting a key counts its new size, not old + new
    let (status, _) = t.request("POST", &state, json!({"key":"chunk:0","value":chunk}));
    assert_eq!(status, 200);
}

#[test]
fn pulled_artifacts_serve_and_keep_their_state() {
    let mut t = TestDb::new();
    let (id, key) = ("01900000-0000-7000-8000-0000000000a1", "name");
    let state_id = uuid::Uuid::new_v5(&id.parse().unwrap(), key.as_bytes()).to_string();
    let row = |v: Value| v.as_object().cloned();
    let at = "2026-12-01T10:00:00.000Z";
    let changes = [
        (
            "artifacts",
            id.to_owned(),
            json!({"id":id,"title":"From laptop","client_id":null,"session_id":null,"created_at":at,"origin":"laptop","updated_at":at,"deleted":false}),
        ),
        (
            "artifact_versions",
            "01900000-0000-7000-8000-0000000000b1".to_owned(),
            json!({"id":"01900000-0000-7000-8000-0000000000b1","artifact_id":id,"version":1,"html":"<p>hi</p>","note":"","created_at":at,"origin":"laptop","updated_at":at,"deleted":false}),
        ),
        // a saved string travels as JSON text
        (
            "artifact_state",
            state_id.clone(),
            json!({"id":state_id,"artifact_id":id,"key":key,"value":"\"Sam\"","origin":"laptop","updated_at":at,"deleted":false}),
        ),
    ];
    trame_local::sync::apply_changes(
        &mut t.db,
        changes
            .into_iter()
            .zip(1..)
            .map(|((entity, id, value), rev)| trame_protocol::Change {
                rev,
                entity: entity.into(),
                id,
                value: row(value),
            })
            .collect(),
        &mut Vec::new(),
    )
    .unwrap();
    assert!(
        serve(&t, &format!("/artifact/{id}"))
            .2
            .ends_with("<p>hi</p>")
    );
    assert_eq!(
        t.request("GET", &format!("/api/artifacts/{id}/state"), json!(null))
            .1,
        json!({"name":"Sam"})
    );
    // the same key written here lands on the pulled row
    t.request(
        "POST",
        &format!("/api/artifacts/{id}/state"),
        json!({"key":key,"value":"Alex"}),
    );
    let rows =
        t.db.query(
            "select id, value from artifact_state where artifact_id = $1",
            &[json!(id)],
        )
        .unwrap();
    assert_eq!(rows, [json!({"id":state_id,"value":"\"Alex\""})]);
}

// a stand-in API on this machine: listed by address, as a local service must be
fn target_api() -> u16 {
    use axum::{
        Router,
        http::HeaderMap,
        response::Redirect,
        routing::{get, post},
    };
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    listener.set_nonblocking(true).unwrap();
    std::thread::spawn(move || {
        tokio::runtime::Runtime::new()
            .unwrap()
            .block_on(async move {
                let app = Router::new()
                    .route(
                        "/items",
                        get(|| async { ([("x-demo", "1")], r#"[{"id":1}]"#) }),
                    )
                    .route(
                        "/echo",
                        post(|headers: HeaderMap, body: String| async move {
                            format!(
                                "{}|{body}",
                                headers
                                    .get("x-key")
                                    .and_then(|v| v.to_str().ok())
                                    .unwrap_or("")
                            )
                        }),
                    )
                    .route(
                        "/away",
                        get(move || async move {
                            Redirect::temporary(&format!("http://localhost:{port}/items"))
                        }),
                    )
                    .route("/big", get(|| async { "x".repeat(5 * 1024 * 1024 + 1) }));
                let listener = tokio::net::TcpListener::from_std(listener).unwrap();
                axum::serve(listener, app).await.unwrap();
            });
    });
    port
}

#[test]
fn artifacts_call_allowed_hosts_through_trame() {
    use base64::Engine;
    let mut t = TestDb::new();
    let api = target_api();
    std::fs::write(
        t.root.join("settings.json"),
        json!({"artifactHosts":["127.0.0.1"]}).to_string(),
    )
    .unwrap();
    let id = create(&mut t, json!({"title":"Client","html":"<p/>"}));
    let own = t.base_url();
    let call = |artifact: &str, request: Value| -> (u16, Value) {
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            let r = reqwest::Client::builder()
                .no_proxy()
                .build()
                .unwrap()
                .post(format!("{own}/api/artifacts/{artifact}/fetch"))
                .json(&request)
                .send()
                .await
                .unwrap();
            (r.status().as_u16(), r.json().await.unwrap())
        })
    };
    let body = |r: &Value| {
        String::from_utf8(
            base64::engine::general_purpose::STANDARD
                .decode(r["body"].as_str().unwrap())
                .unwrap(),
        )
        .unwrap()
    };

    let (status, r) = call(&id, json!({"url":format!("http://127.0.0.1:{api}/items")}));
    assert_eq!(
        (status, &r["status"], body(&r).as_str()),
        (200, &json!(200), r#"[{"id":1}]"#)
    );
    assert!(
        r["headers"]
            .as_array()
            .unwrap()
            .contains(&json!(["x-demo", "1"]))
    );
    // the artifact's own headers and body go through, and only those
    let (_, r) = call(
        &id,
        json!({"url":format!("http://127.0.0.1:{api}/echo"),"method":"post","headers":{"x-key":"k1"},"body":"hi"}),
    );
    assert_eq!(body(&r), "k1|hi");

    let trame_port = own.rsplit(':').next().unwrap();
    for (request, status, error) in [
        (
            json!({"url":"https://api.example.com/x"}),
            403,
            "not an allowed host",
        ),
        (json!({"url":"http://10.1.2.3/"}), 403, "local address"),
        (
            json!({"url":format!("http://127.0.0.1:{trame_port}/api/pages")}),
            403,
            "Trame itself",
        ),
        (
            json!({"url":format!("http://127.0.0.1:{api}/away")}),
            502,
            "redirect refused",
        ),
        (
            json!({"url":format!("http://127.0.0.1:{api}/big")}),
            502,
            "over 5 MB",
        ),
        (
            json!({"url":format!("http://127.0.0.1:{api}/items"),"method":"TRACE"}),
            400,
            "not allowed",
        ),
    ] {
        let (got, r) = call(&id, request.clone());
        assert_eq!(got, status, "{request} {r}");
        assert!(
            r["error"].as_str().unwrap().contains(error),
            "{request} {r}"
        );
    }
    let (status, _) = call(
        "00000000-0000-4000-8000-000000000000",
        json!({"url":format!("http://127.0.0.1:{api}/items")}),
    );
    assert_eq!(status, 404);
}

#[test]
fn shared_links_serve_a_read_only_copy_until_revoked() {
    use trame_local::artifact_links::{Page, api, ensure_schema, page};
    let mut t = TestDb::new();
    ensure_schema(&mut t.db.client).unwrap();
    let member = "00000000-0000-4000-8000-0000000000bb";
    let id = create(
        &mut t,
        json!({"title":"Picker","html":"<head></head><p>pick v1</p>"}),
    );
    let saved = json!({"</script><b>x":{"size":"M"}});
    let (status, _) = t.request(
        "POST",
        &format!("/api/artifacts/{id}/state"),
        json!({"key":"</script><b>x","value":{"size":"M"}}),
    );
    assert_eq!(status, 200);
    let mint = |t: &mut TestDb, artifact: &str, body: Value| {
        api(
            &mut t.db,
            "POST",
            &format!("/api/artifacts/{artifact}/link"),
            member,
            &body,
        )
        .unwrap()
        .unwrap()
    };
    let open = |t: &mut TestDb, token: &str| match page(&mut t.db, token, None, None).unwrap() {
        Page::Open { html, .. } => Some(html),
        Page::Gone => None,
        locked @ Page::Locked { .. } => panic!("{locked:?}"),
    };

    let (status, link) = mint(&mut t, &id, json!({}));
    assert_eq!(status, 200);
    let pinned = link["token"].as_str().unwrap().to_owned();
    assert_eq!(link["path"], json!(format!("/l/a/{pinned}")));
    assert_eq!(
        (link["version"].clone(), link["passcode"].clone()),
        (json!(1), Value::Null)
    );
    let latest = mint(&mut t, &id, json!({"version":"latest"})).1["token"]
        .as_str()
        .unwrap()
        .to_owned();
    for (body, expected) in [
        (json!({}), 404),
        (json!({"version":2}), 404),
        (json!({"version":0}), 400),
        (json!({"version":"v1"}), 400),
    ] {
        let artifact = if body == json!({}) {
            "00000000-0000-4000-8000-000000000000"
        } else {
            &id
        };
        assert_eq!(mint(&mut t, artifact, body.clone()).0, expected, "{body}");
    }
    assert!(
        api(
            &mut t.db,
            "GET",
            &format!("/api/artifacts/{id}/link"),
            member,
            &json!({})
        )
        .unwrap()
        .is_none()
    );

    let html = open(&mut t, &pinned).unwrap();
    assert!(
        html.contains("<p>pick v1</p>") && html.contains("readOnly:true"),
        "{html}"
    );
    assert!(
        !html.contains("postMessage"),
        "the writable bridge must not ship: {html}"
    );
    // the embedded state parses back and a saved `</script>` can't close the bridge
    let state = html
        .split("var s=")
        .nth(1)
        .unwrap()
        .split(",c=function")
        .next()
        .unwrap();
    assert_eq!(serde_json::from_str::<Value>(state).unwrap(), saved);
    assert!(!state.contains('<'));
    assert!(open(&mut t, "not-a-token").is_none());

    let (status, _) = t.request(
        "POST",
        &format!("/api/artifacts/{id}"),
        json!({"html":"<p>pick v2</p>"}),
    );
    assert_eq!(status, 200);
    assert!(open(&mut t, &pinned).unwrap().contains("pick v1"));
    assert!(open(&mut t, &latest).unwrap().contains("pick v2"));
    let v2 = mint(&mut t, &id, json!({"version":2})).1;
    assert_eq!(v2["version"], 2);

    // a private link: the passcode, typed any way, opens it and sets the cookie that reopens it
    let private = mint(&mut t, &id, json!({"private":true})).1;
    let token = private["token"].as_str().unwrap();
    let passcode = private["passcode"].as_str().unwrap();
    assert_eq!(
        (passcode.len(), &passcode[4..5], &passcode[9..10]),
        (14, "-", "-")
    );
    let typed = passcode.replace('-', " ").to_uppercase();
    assert_eq!(
        page(&mut t.db, token, None, None).unwrap(),
        Page::Locked { wrong: false }
    );
    assert_eq!(
        page(&mut t.db, token, None, Some("aaaa-aaaa-aaaa")).unwrap(),
        Page::Locked { wrong: true }
    );
    let Page::Open {
        html,
        cookie: Some(cookie),
    } = page(&mut t.db, token, None, Some(&typed)).unwrap()
    else {
        panic!("the right passcode opens the link and sets a cookie");
    };
    assert!(html.contains("pick v2"));
    assert!(matches!(
        page(&mut t.db, token, Some(&cookie), None).unwrap(),
        Page::Open { cookie: None, .. }
    ));
    assert_eq!(
        page(&mut t.db, token, Some("forged"), None).unwrap(),
        Page::Locked { wrong: false }
    );
    // another link's cookie doesn't open this one
    let other = mint(&mut t, &id, json!({"private":true})).1;
    assert_eq!(
        page(
            &mut t.db,
            other["token"].as_str().unwrap(),
            Some(&cookie),
            None
        )
        .unwrap(),
        Page::Locked { wrong: false }
    );

    let (_, revoked) = api(
        &mut t.db,
        "POST",
        &format!("/api/artifacts/{id}/unlink"),
        member,
        &json!({}),
    )
    .unwrap()
    .unwrap();
    assert_eq!(revoked["revoked"], 5);
    assert_eq!(
        page(&mut t.db, token, Some(&cookie), None).unwrap(),
        Page::Gone
    );
    for gone in [&pinned, &latest] {
        assert!(open(&mut t, gone).is_none());
    }

    let third = mint(&mut t, &id, json!({"version":"latest"})).1["token"]
        .as_str()
        .unwrap()
        .to_owned();
    t.request("POST", &format!("/api/artifacts/{id}/delete"), json!({}));
    assert!(
        open(&mut t, &third).is_none(),
        "a deleted artifact stays private"
    );
}
