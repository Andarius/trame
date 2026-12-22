mod common;
use common::TestDb;
use serde_json::json;

const PROJECT: &str = "aaf9a808-4376-4bd3-b90b-645bb0fd634d";

#[test]
fn a_device_saves_one_agent_per_project_for_its_user() {
    let mut t = TestDb::new();
    let body = json!({"project_id": PROJECT, "provider": "claude", "account": "work"});
    // unbound device: the choice stays local, nothing is written
    t.db.query("update devices set deleted = true", &[])
        .unwrap();
    assert_eq!(
        t.request("POST", "/api/project-agents", body.clone()),
        (200, json!({"ok": false}))
    );
    assert_eq!(
        t.request("GET", "/api/project-agents", json!({})).1,
        json!({})
    );

    t.db.query("update devices set deleted = false", &[])
        .unwrap();
    for (provider, account) in [("claude", "work"), ("codex", "")] {
        let body = json!({"project_id": PROJECT, "provider": provider, "account": account});
        assert_eq!(t.request("POST", "/api/project-agents", body).0, 200);
    }
    assert_eq!(
        t.request("GET", "/api/project-agents", json!({})).1,
        json!({PROJECT: {"provider": "codex", "account": ""}})
    );
    // the id is derived from (user, project): a second pick updates the same row
    let rows =
        t.db.query("select id from user_project_agents", &[])
            .unwrap();
    assert_eq!(rows.len(), 1);

    for bad in [
        json!({"provider": "claude"}),
        json!({"project_id": "nope", "provider": "claude"}),
        json!({"project_id": PROJECT}),
    ] {
        assert_eq!(t.request("POST", "/api/project-agents", bad).0, 400);
    }
}
