mod common;

use common::TestDb;
use serde_json::{Value, json};

fn with_rules(rules: &Value) -> TestDb {
    let mut t = TestDb::new();
    for rule in rules.as_array().unwrap() {
        let (code, out) = t.request("POST", "/api/rules", rule.clone());
        assert_eq!(code, 200, "{out}");
    }
    t
}

fn track(t: &mut TestDb, title: &str, project: &str, status: &str) -> (String, Value) {
    let (code, out) = t.request(
        "POST",
        "/api/sessions",
        json!({"title":title,"client":project,"status":status,"repo_path":format!("/tmp/rules/{title}"),"branch":title}),
    );
    assert_eq!(code, 200, "{out}");
    (out["id"].as_str().unwrap().to_owned(), out)
}

fn move_to(t: &mut TestDb, id: &str, status: &str) -> Value {
    let (code, out) = t.request(
        "POST",
        &format!("/api/sessions/{id}/status"),
        json!({ "status": status }),
    );
    assert_eq!(code, 200, "{out}");
    out
}

fn rule_notes(out: &Value) -> Vec<String> {
    out["note"]
        .as_str()
        .unwrap_or("")
        .lines()
        .filter(|l| l.starts_with("Rule "))
        .map(str::to_owned)
        .collect()
}

#[test]
fn transition_rules_warn_only_on_the_listed_moves() {
    let mut t = with_rules(&json!([{"name":"No going back","from":["terminal"],"to":["open"]}]));
    let (id, _) = track(&mut t, "reopen", "Soren", "todo");
    for (to, warned) in [
        ("active", false),
        ("done", false),
        ("active", true),
        ("done", false),
        ("done", false),
    ] {
        let out = move_to(&mut t, &id, to);
        assert_eq!(!rule_notes(&out).is_empty(), warned, "move to {to}: {out}");
    }
    // a warning never blocks the move
    assert_eq!(
        t.db.query("select status from sessions where id=$1", &[json!(id)])
            .unwrap()[0]["status"],
        "done"
    );
}

#[test]
fn limit_rules_warn_when_a_card_enters_a_full_set() {
    let mut t = with_rules(&json!([{
        "name":"WIP Soren","count":"project:soren status:active,paused,blocked -tag:incident","limit":2
    }]));
    let (_, first) = track(&mut t, "one", "Soren", "active");
    let (_, second) = track(&mut t, "two", "Soren", "active");
    let (other, other_out) = track(&mut t, "elsewhere", "Obitrain", "active");
    assert!(
        rule_notes(&first).is_empty() && rule_notes(&second).is_empty(),
        "within the limit"
    );
    assert_eq!(
        rule_notes(&other_out),
        Vec::<String>::new(),
        "other project"
    );
    let (third, third_out) = track(&mut t, "three", "Soren", "active");
    assert_eq!(
        rule_notes(&third_out),
        vec![
            "Rule \"WIP Soren\": 3 cards match `project:soren status:active,paused,blocked -tag:incident` (limit 2)."
        ]
    );
    // the existing specs-page note is kept above the rule warning
    assert!(
        third_out["note"]
            .as_str()
            .unwrap()
            .starts_with("card has no specs page")
    );
    for (id, to, warned) in [
        (&third, "paused", false), // still counted: no new entry
        (&third, "todo", false),
        (&third, "blocked", true),
        (&other, "paused", false),
    ] {
        let out = move_to(&mut t, id, to);
        assert_eq!(!rule_notes(&out).is_empty(), warned, "{id} to {to}: {out}");
    }
    let (code, report) = t.request("GET", "/api/rules", json!(null));
    assert_eq!(code, 200);
    assert_eq!(report["rules"][0]["count"], 3);
    assert_eq!(report["rules"][0]["over"], true);
}

#[test]
fn rules_are_validated_saved_synced_and_deleted() {
    let mut t = TestDb::new();
    for (body, error) in [
        (json!({"count":"status:active","limit":1}), "name required"),
        (
            json!({"name":"stale","count":"touched:>7d","limit":1}),
            "\"touched:\" cannot be used in a rule",
        ),
        (
            json!({"name":"typo","count":"wat:1","limit":1}),
            "unknown key \"wat\"",
        ),
        (
            json!({"name":"no limit","count":"status:active"}),
            "limit must be a whole number",
        ),
        (
            json!({"name":"empty"}),
            "needs count and limit, or from and to",
        ),
        (
            json!({"name":"bad id","id":"nope","from":"done","to":"*"}),
            "id must be a rule id",
        ),
    ] {
        let (code, out) = t.request("POST", "/api/rules", body);
        assert_eq!((code, out["error"].as_str()), (400, Some(error)));
    }
    let (_, saved) = t.request(
        "POST",
        "/api/rules",
        json!({"name":"No going back","from":"done","to":"*"}),
    );
    let rule = saved["id"].as_str().unwrap().to_owned();
    let changes =
        t.db.query(
            "select op from change_log where entity='status_rules' and row_id=$1",
            &[json!(rule)],
        )
        .unwrap();
    assert!(
        !changes.is_empty(),
        "status_rules rows feed the sync change log"
    );
    // a row synced from a newer app with a kind this one does not know is reported, not applied
    t.db.query(
        "insert into status_rules(name,definition) values('future','{\"kind\":\"later\"}')",
        &[],
    )
    .unwrap();
    let (id, _) = track(&mut t, "card", "Soren", "done");
    assert_eq!(rule_notes(&move_to(&mut t, &id, "todo")).len(), 1);
    let (_, report) = t.request("GET", "/api/rules", json!(null));
    assert_eq!(
        report["errors"],
        json!(["future: needs count and limit, or from and to"])
    );
    let (code, _) = t.request(
        "POST",
        "/api/rules",
        json!({"id":rule,"name":"No going back","from":"done","to":"active"}),
    );
    assert_eq!(code, 200);
    assert_eq!(
        rule_notes(&move_to(&mut t, &id, "done")),
        Vec::<String>::new()
    );
    assert_eq!(
        rule_notes(&move_to(&mut t, &id, "todo")),
        Vec::<String>::new()
    );
    let (code, _) = t.request("POST", &format!("/api/rules/{rule}/delete"), json!(null));
    assert_eq!(code, 200);
    let (_, report) = t.request("GET", "/api/rules", json!(null));
    assert_eq!(report["rules"], json!([]));
}

#[test]
fn an_agent_joining_a_card_is_checked_against_the_rules() {
    let mut t =
        with_rules(&json!([{"name":"WIP Soren","count":"project:soren status:active","limit":1}]));
    track(&mut t, "busy", "Soren", "active");
    let (id, _) = track(&mut t, "waiting", "Soren", "todo");
    let agent = uuid::Uuid::new_v4().to_string();
    t.db.query(
        "update sessions set claude_id=$2 where id=$1",
        &[json!(id), json!(agent)],
    )
    .unwrap();
    let route = format!("/api/sessions/{agent}/presence");
    let (code, joined) = t.request(
        "POST",
        &route,
        json!({"state":"working","harness":"claude-code","name":"w"}),
    );
    assert_eq!(code, 200, "{joined}");
    assert_eq!(
        rule_notes(&joined),
        vec!["Rule \"WIP Soren\": 2 cards match `project:soren status:active` (limit 1)."]
    );
    assert_eq!(
        t.db.query("select status from sessions where id=$1", &[json!(id)])
            .unwrap()[0]["status"],
        "active"
    );
    // still joined: no second move, no second warning
    let (_, again) = t.request(
        "POST",
        &route,
        json!({"state":"waiting","harness":"claude-code","name":"w"}),
    );
    assert_eq!(rule_notes(&again), Vec::<String>::new());
}
