mod common;
use common::TestDb;
use serde_json::{Value, json};
use trame_local::imports::{self, transcript};

fn jsonl(items: &[Value]) -> String {
    items
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n")
        + "\n"
}
fn codex_meta() -> Value {
    json!({"timestamp":"2026-09-03T14:11:10.515Z","type":"session_meta","payload":{"id":"01a0679a-ddad-73b0-bfbc-2f62ba0c0f86","cwd":"/home/julien/LLMS/Divers","thread_source":"user","git":{"branch":"main"}}})
}
fn context() -> Value {
    json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"# AGENTS.md instructions\n\n<INSTRUCTIONS>..."},{"type":"input_text","text":"<environment_context>"}]}})
}
fn prompt_old() -> Value {
    json!({"timestamp":"2026-09-03T14:11:12.000Z","type":"event_msg","payload":{"type":"user_message","message":"can i host this in dedicated scaleway"}})
}
fn prompt_new() -> Value {
    json!({"timestamp":"2026-09-03T14:11:12.000Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"can i host this in dedicated scaleway\nmore details"}]}})
}
/// The same prompt with an image file, as Codex writes it.
fn prompt_image() -> Value {
    let mut prompt = prompt_new();
    let parts = prompt["payload"]["content"].as_array_mut().unwrap();
    let image = json!([
        {"type":"input_text","text":"<image name=[Image #1] path=\"/r/a.png\">"},
        {"type":"input_image","image_url":"data:image/png;base64,iVBORw0KGgo="},
        {"type":"input_text","text":"</image>"},
    ]);
    parts.splice(0..0, image.as_array().unwrap().clone());
    prompt
}

#[test]
fn codex_parser_keeps_original_prompt_and_activity_contract() {
    for prompt in [prompt_old(), prompt_new(), prompt_image()] {
        let text = jsonl(&[codex_meta(), context(), prompt]);
        let meta = transcript::codex_meta(&text, &text);
        assert_eq!(meta["hasActivity"], true);
        assert_eq!(meta["firstPrompt"], "can i host this in dedicated scaleway");
        assert_eq!(meta["id"], "01a0679a-ddad-73b0-bfbc-2f62ba0c0f86");
        assert_eq!(meta["cwd"], "/home/julien/LLMS/Divers");
        assert_eq!(meta["branch"], "main");
    }
    let head = jsonl(&[codex_meta(), context()]);
    let meta = transcript::codex_meta(&head, &head);
    assert_eq!(meta["hasActivity"], false);
    assert_eq!(meta["firstPrompt"], Value::Null);
    let tail = jsonl(&[prompt_new()]);
    let meta = transcript::codex_meta(&head, &tail);
    assert_eq!(meta["hasActivity"], true);
    assert_eq!(meta["firstPrompt"], Value::Null);
    assert_eq!(meta["lastTs"], "2026-09-03T14:11:12.000Z");
}

#[test]
fn import_is_create_only_and_ignore_is_device_local() {
    let mut t = TestDb::new();
    let id = "11111111-1111-4111-8111-111111111111";
    let item = json!({"claudeId":id,"title":"alpha — Ship","repoPath":"/repo/alpha","branch":"feat/import","client":"Side-projects","project":null,"status":"active","lastActive":"2026-09-03T14:11:12.000Z"});
    let path = "/api/import/claude";
    let body = json!({"items":[item.clone(),{"claudeId":"bad","title":"invalid"}]});
    let (status, result) = imports::handle(&mut t.db, "POST", path, "", &body)
        .unwrap()
        .unwrap();
    assert_eq!(status, 200);
    assert_eq!(result, json!({"imported":1,"skipped":1,"ids":[id]}));
    let stored =
        t.db.query(
            "select title,status,claude_id,agent,last_touched from sessions where id=$1",
            &[json!(id)],
        )
        .unwrap()
        .remove(0);
    assert_eq!(stored["title"], "alpha — Ship");
    assert_eq!(stored["status"], "active");
    assert_eq!(stored["claude_id"], id);
    assert_eq!(stored["agent"], "claude");
    assert_eq!(stored["last_touched"], "2026-09-03T14:11:12.000Z");
    let events =
        t.db.query(
            "select summary from session_events where session_id=$1 and kind='import'",
            &[json!(id)],
        )
        .unwrap();
    assert_eq!(events.len(), 1);
    assert!(
        events[0]["summary"]
            .as_str()
            .unwrap()
            .contains("Imported from Claude Code")
    );
    let changed = json!({"items":[{"claudeId":id,"title":"overwrite"}]});
    assert_eq!(
        imports::handle(&mut t.db, "POST", path, "", &changed)
            .unwrap()
            .unwrap()
            .1,
        json!({"imported":0,"skipped":1,"ids":[]})
    );
    assert_eq!(
        t.db.query("select title from sessions where id=$1", &[json!(id)])
            .unwrap()[0]["title"],
        "alpha — Ship"
    );
    let ignored = imports::handle(
        &mut t.db,
        "POST",
        "/api/import/claude/ignore",
        "",
        &json!({"claudeId":id,"ignored":true,"source":"codex"}),
    )
    .unwrap()
    .unwrap()
    .1;
    assert_eq!(ignored, json!({"ignored":true}));
    assert_eq!(
        trame_local::settings::read(&t.root.join("settings.json"))["sessionIgnored"],
        json!([format!("codex:{id}")])
    );
}

#[test]
fn scan_uses_only_scratch_transcripts_and_filters_windows_and_subagents() {
    use std::{
        fs,
        time::{Duration, SystemTime},
    };
    let mut t = TestDb::new();
    let claude = t.root.join("claude-projects/-repo-alpha");
    let codex = t.root.join("codex-sessions/2026/05/20");
    fs::create_dir_all(claude.join("subagents")).unwrap();
    fs::create_dir_all(&codex).unwrap();
    let recent = "11111111-1111-4111-8111-111111111111";
    let old = "22222222-2222-4222-8222-222222222222";
    fs::write(claude.join(format!("{recent}.jsonl")),jsonl(&[
        json!({"cwd":"/repo/alpha","gitBranch":"feat/import","timestamp":chrono::Utc::now().to_rfc3339()}),
        json!({"type":"user","message":{"content":"build import"}}),
        json!({"type":"ai-title","aiTitle":"First title"}),
        json!({"type":"ai-title","aiTitle":"Ship the import feature"}),
    ])).unwrap();
    let old_path = claude.join(format!("{old}.jsonl"));
    fs::write(
        &old_path,
        jsonl(&[
            json!({"cwd":"/repo/alpha"}),
            json!({"type":"user","message":{"content":"fix flaky retry test"}}),
            json!({"type":"custom-title","customTitle":"retry"}),
            json!({"type":"ai-title","aiTitle":"Fix the retry test"}),
            json!({"type":"agent-name","agentName":"retry-fix"}),
        ]),
    )
    .unwrap();
    let old_time = SystemTime::now() - Duration::from_hours(480);
    fs::File::options()
        .write(true)
        .open(&old_path)
        .unwrap()
        .set_times(fs::FileTimes::new().set_modified(old_time))
        .unwrap();
    fs::write(
        claude.join("subagents/33333333-3333-4333-8333-333333333333.jsonl"),
        jsonl(&[json!({"cwd":"/repo/alpha","type":"user","message":{"content":"subagent"}})]),
    )
    .unwrap();
    let codex_id = "66666666-6666-4666-8666-666666666666";
    let codex_path = codex.join(format!("rollout-2026-05-20-{codex_id}.jsonl"));
    fs::write(&codex_path,jsonl(&[
        json!({"type":"session_meta","payload":{"id":codex_id,"cwd":"/repo/codex-project","thread_source":"user","git":{"branch":"feat/codex-import"}}}),
        json!({"type":"event_msg","timestamp":chrono::Utc::now().to_rfc3339(),"payload":{"type":"user_message","message":"parse rollout sessions"}})
    ])).unwrap();
    let agy_id = "77777777-7777-4777-8777-777777777777";
    let agy_root = t.root.join("agy-sessions");
    let agy_logs = agy_root.join(format!("brain/{agy_id}/.system_generated/logs"));
    fs::create_dir_all(&agy_logs).unwrap();
    fs::create_dir_all(agy_root.join("annotations")).unwrap();
    fs::write(
        agy_root.join("history.jsonl"),
        jsonl(&[
            json!({"conversationId":agy_id,"workspace":"/repo/agy-project","display":"add agy"}),
        ]),
    )
    .unwrap();
    fs::write(
        agy_root.join(format!("annotations/{agy_id}.pbtxt")),
        "title:\"Gemini Sessions\"\n",
    )
    .unwrap();
    fs::write(
        agy_logs.join("transcript.jsonl"),
        jsonl(&[
            json!({"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":chrono::Utc::now().to_rfc3339(),"content":"<USER_REQUEST>\nadd agy support\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>"}),
            json!({"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":chrono::Utc::now().to_rfc3339(),"content":"All wired."}),
        ]),
    )
    .unwrap();
    assert!(imports::transcript_is_local(&t.db, "claude", recent).unwrap());
    assert!(imports::transcript_is_local(&t.db, "codex", codex_id).unwrap());
    assert!(imports::transcript_is_local(&t.db, "agy", agy_id).unwrap());
    assert!(!imports::transcript_is_local(&t.db, "claude", codex_id).unwrap());
    assert!(!imports::transcript_is_local(&t.db, "agy", codex_id).unwrap());
    assert!(!imports::transcript_is_local(&t.db, "codex", "../bad").unwrap());
    let scan = |t: &mut TestDb, days: &str| {
        imports::handle(
            &mut t.db,
            "GET",
            "/api/import/claude",
            &format!("days={days}"),
            &Value::Null,
        )
        .unwrap()
        .unwrap()
        .1
    };
    let seven = scan(&mut t, "7");
    assert_eq!(seven["total"], 3);
    // a starred session stays listed past the window
    let star = |t: &mut TestDb, on: bool| {
        imports::handle(
            &mut t.db,
            "POST",
            "/api/import/claude/star",
            "",
            &json!({"claudeId":old,"starred":on}),
        )
        .unwrap()
        .unwrap()
        .1
    };
    assert_eq!(star(&mut t, true), json!({"starred":true}));
    let starred = scan(&mut t, "7");
    assert_eq!(starred["total"], 4);
    let old_item = starred["groups"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|g| g["sessions"].as_array().unwrap())
        .find(|s| s["claudeId"] == old);
    assert_eq!(old_item.unwrap()["starred"], true);
    star(&mut t, false);
    assert_eq!(scan(&mut t, "7")["total"], 3);
    let thirty = scan(&mut t, "30");
    assert_eq!(thirty["total"], 4);
    let items: Vec<&Value> = thirty["groups"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|g| g["sessions"].as_array().unwrap())
        .collect();
    assert!(
        items
            .iter()
            .any(|s| s["title"] == "alpha — Ship the import feature")
    );
    assert!(items.iter().any(|s| s["title"] == "alpha — retry-fix"));
    assert!(items.iter().any(|s| s["claudeId"] == codex_id));
    assert!(items.iter().any(|s| {
        s["claudeId"] == agy_id
            && s["source"] == "agy"
            && s["title"] == "agy-project — Gemini Sessions"
            && s["ended"] == json!({"kind":"done","text":null})
    }));
    let agy_tail = imports::handle(
        &mut t.db,
        "GET",
        "/api/import/claude/tail",
        &format!("source=agy&id={agy_id}"),
        &Value::Null,
    )
    .unwrap()
    .unwrap()
    .1;
    assert_eq!(
        agy_tail,
        json!({"more":false,"steps":[{"role":"user","text":"add agy support"},{"role":"agent","text":"All wired."}]})
    );
    assert!(
        !items
            .iter()
            .any(|s| s["claudeId"] == "33333333-3333-4333-8333-333333333333")
    );
    assert!(
        thirty["dir"]
            .as_str()
            .unwrap()
            .starts_with(t.root.to_str().unwrap())
    );
}

#[test]
fn scan_preserves_utf16_titles_equal_time_order_and_common_date_formats() {
    use std::fs;
    let mut t = TestDb::new();
    let claude = t.root.join("claude-projects/-repo-claude");
    let codex = t.root.join("codex-sessions/2026/10/12");
    fs::create_dir_all(&claude).unwrap();
    fs::create_dir_all(&codex).unwrap();
    let now = chrono::Utc::now();
    let same = now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let codex_id = "11111111-1111-4111-8111-111111111111";
    fs::write(codex.join(format!("rollout-{codex_id}.jsonl")), jsonl(&[
        json!({"type":"session_meta","payload":{"id":codex_id,"cwd":"/repo/codex","thread_source":"user"}}),
        json!({"type":"event_msg","timestamp":same,"payload":{"type":"user_message","message":"Codex task"}}),
    ])).unwrap();
    let aligned = format!("{}😀xx", "a".repeat(77));
    let split = format!("{}😀x", "b".repeat(78));
    let fixtures = [
        (
            "22222222-2222-4222-8222-222222222222",
            same.clone(),
            aligned,
            format!("{}😀…", "a".repeat(77)),
        ),
        (
            "33333333-3333-4333-8333-333333333333",
            now.format("%Y-%m-%d").to_string(),
            split,
            format!("{}…", "b".repeat(78)),
        ),
        (
            "44444444-4444-4444-8444-444444444444",
            now.format("%Y-%m-%dT%H:%M:%S%z").to_string(),
            "offset time".into(),
            "offset time".into(),
        ),
        (
            "55555555-5555-4555-8555-555555555555",
            now.with_timezone(&chrono::Local)
                .format("%Y-%m-%dT%H:%M:%S")
                .to_string(),
            "local time".into(),
            "local time".into(),
        ),
    ];
    for (id, timestamp, title, _) in &fixtures {
        fs::write(claude.join(format!("{id}.jsonl")), jsonl(&[
            json!({"cwd":"/repo/claude","type":"user","timestamp":timestamp,"message":{"content":"Claude task"}}),
            json!({"type":"ai-title","aiTitle":title}),
        ])).unwrap();
    }
    let (_, response) = imports::handle(
        &mut t.db,
        "GET",
        "/api/import/claude",
        "days=7",
        &Value::Null,
    )
    .unwrap()
    .unwrap();
    assert_eq!(response["total"], 5);
    let groups = response["groups"].as_array().unwrap();
    assert_eq!(groups[0]["repoPath"], "/repo/codex");
    assert_eq!(groups[1]["repoPath"], "/repo/claude");
    let sessions = groups[1]["sessions"].as_array().unwrap();
    let by_id = |id: &str| sessions.iter().find(|s| s["claudeId"] == id).unwrap();
    for (id, _, _, expected) in &fixtures[..2] {
        assert_eq!(by_id(id)["title"], format!("claude — {expected}"));
    }
    assert_eq!(
        by_id(fixtures[1].0)["lastActive"],
        now.format("%Y-%m-%dT00:00:00.000Z").to_string()
    );
    assert_eq!(
        by_id(fixtures[2].0)["lastActive"],
        now.format("%Y-%m-%dT%H:%M:%S.000Z").to_string()
    );
    assert_eq!(
        by_id(fixtures[3].0)["lastActive"],
        now.format("%Y-%m-%dT%H:%M:%S.000Z").to_string()
    );
}

#[test]
fn conversation_tail_keeps_each_turns_ask_and_final_reply() {
    let claude = jsonl(&[
        json!({"type":"user","message":{"content":"<command-name>/rename</command-name>"}}),
        json!({"type":"user","message":{"content":"run the tests"}}),
        json!({"type":"assistant","message":{"content":[{"type":"text","text":"All green."}]}}),
        json!({"type":"user","message":{"content":"push the branch"}}),
        json!({"type":"assistant","message":{"content":[{"type":"text","text":"Pushing now."}]}}),
        json!({"type":"assistant","message":{"content":[{"type":"thinking","thinking":"…"},{"type":"tool_use","name":"Bash"}]}}),
        json!({"type":"user","message":{"content":[{"type":"tool_result","content":"ok"}]}}),
        json!({"type":"assistant","message":{"content":[{"type":"tool_use","name":"Edit"}]}}),
        json!({"type":"assistant","message":{"content":[{"type":"text","text":"Opened #125."}]}}),
        json!({"type":"last-prompt"}),
    ]);
    let codex = jsonl(&[
        context(),
        prompt_image(),
        json!({"type":"response_item","payload":{"type":"function_call","name":"shell"}}),
        json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Done."}]}}),
    ]);
    let long = format!("{}. {}", "a".repeat(500), "b".repeat(200));
    let harness = jsonl(&[
        json!({"type":"user","message":{"content":"Another Claude session sent a message:\n<agent-message>done</agent-message>"}}),
        json!({"type":"assistant","message":{"content":[
            {"type":"tool_use","name":"Bash","input":{"command":"gh pr merge 12 --squash\necho ok"}},
            {"type":"tool_use","name":"Edit","input":{"file_path":"/repo/src/pty.rs"}},
        ]}}),
        json!({"type":"assistant","message":{"content":[{"type":"text","text":long}]}}),
        json!({"type":"user","message":{"content":"This session is being continued from a previous conversation."}}),
    ]);
    let codex_args = jsonl(&[
        json!({"type":"response_item","payload":{"type":"function_call","name":"shell","arguments":"{\"command\":[\"cargo\",\"test\"]}"}}),
    ]);
    for (tail, source, limit, expected) in [
        (
            &harness,
            transcript::Source::Claude,
            10,
            json!({"more":false,"steps":[
                {"role":"note","text":"message from another session"},
                {"role":"tools","tools":["Bash(gh pr merge 12 --squash)","Edit(pty.rs)"]},
                {"role":"agent","text":format!("{}. …", "a".repeat(500))},
                {"role":"note","text":"continued from a previous conversation"},
            ]}),
        ),
        (
            &codex_args,
            transcript::Source::Codex,
            10,
            json!({"more":false,"steps":[{"role":"tools","tools":["shell(cargo test)"]}]}),
        ),
        (
            &claude,
            transcript::Source::Claude,
            10,
            json!({"more":false,"steps":[
                {"role":"user","text":"run the tests"},
                {"role":"agent","text":"All green."},
                {"role":"user","text":"push the branch"},
                {"role":"tools","tools":["Bash","Edit"]},
                {"role":"agent","text":"Opened #125."},
            ]}),
        ),
        (
            &claude,
            transcript::Source::Claude,
            1,
            json!({"more":true,"steps":[
                {"role":"user","text":"push the branch"},
                {"role":"tools","tools":["Bash","Edit"]},
                {"role":"agent","text":"Opened #125."},
            ]}),
        ),
        (
            &codex,
            transcript::Source::Codex,
            10,
            json!({"more":false,"steps":[
                {"role":"user","text":"can i host this in dedicated scaleway\nmore details"},
                {"role":"tools","tools":["shell"]},
                {"role":"agent","text":"Done."},
            ]}),
        ),
        (
            &jsonl(&[
                json!({"type":"USER_INPUT","content":"<USER_REQUEST>\nfix the build\n</USER_REQUEST>"}),
                json!({"type":"PLANNER_RESPONSE","tool_calls":[{"name":"run_command","args":{"CommandLine":"\"cargo test\""}},{"name":"read_file","args":{"Path":"\"/repo/src/lib.rs\""}}]}),
                json!({"type":"GENERIC","content":"ok"}),
                json!({"type":"PLANNER_RESPONSE","content":"Fixed."}),
            ]),
            transcript::Source::Agy,
            10,
            json!({"more":false,"steps":[
                {"role":"user","text":"fix the build"},
                {"role":"tools","tools":["run_command(cargo test)","read_file(lib.rs)"]},
                {"role":"agent","text":"Fixed."},
            ]}),
        ),
    ] {
        assert_eq!(transcript::conversation_tail(tail, source, limit), expected);
    }
}

#[test]
fn session_ending_says_asked_done_or_stopped() {
    use transcript::Source;
    let said = |text: &str| json!({"type":"assistant","message":{"content":[{"type":"text","text":text}]}});
    let ask = json!({"type":"user","message":{"content":"ship it"}});
    let tool = json!({"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"ls"}}]}});
    let interrupt = json!({"type":"user","message":{"content":[{"type":"text","text":"[Request interrupted by user]"}]}});
    let codex_said = |text: &str| json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":text}]}});
    let aborted = json!({"type":"event_msg","payload":{"type":"turn_aborted"}});
    let agy_user =
        json!({"type":"USER_INPUT","content":"<USER_REQUEST>\nship it\n</USER_REQUEST>"});
    let agy_said = |text: &str| json!({"type":"PLANNER_RESPONSE","status":"DONE","content":text});
    let agy_ask = json!({"type":"PLANNER_RESPONSE","status":"DONE","tool_calls":[{"name":"ask_question","args":{"questions":"[{\"question\":\"Deploy to staging?\"}]"}}]});
    let agy_cancel = json!({"type":"GENERIC","status":"CANCELED"});
    for (events, source, expected) in [
        (
            vec![ask.clone(), said("Merged.\nStaging or a dev host?")],
            Source::Claude,
            json!({"kind":"asked","text":"Staging or a dev host?"}),
        ),
        (
            vec![ask.clone(), said("Is it ok?\nDone, merged.")],
            Source::Claude,
            json!({"kind":"done","text":null}),
        ),
        (
            vec![ask.clone(), tool.clone()],
            Source::Claude,
            json!({"kind":"stopped","text":null}),
        ),
        (
            vec![said("Done."), ask.clone()],
            Source::Claude,
            json!({"kind":"stopped","text":null}),
        ),
        (
            vec![ask.clone(), tool, interrupt],
            Source::Claude,
            json!({"kind":"stopped","text":"interrupted"}),
        ),
        (
            vec![codex_said("Which region?")],
            Source::Codex,
            json!({"kind":"asked","text":"Which region?"}),
        ),
        (
            vec![codex_said("Done."), aborted],
            Source::Codex,
            json!({"kind":"stopped","text":"interrupted"}),
        ),
        (
            vec![agy_user.clone(), agy_ask.clone()],
            Source::Agy,
            json!({"kind":"asked","text":"Deploy to staging?"}),
        ),
        (
            vec![agy_user.clone(), agy_said("All set.")],
            Source::Agy,
            json!({"kind":"done","text":null}),
        ),
        (
            vec![agy_user.clone(), agy_cancel],
            Source::Agy,
            json!({"kind":"stopped","text":"interrupted"}),
        ),
    ] {
        assert_eq!(
            transcript::ending(&jsonl(&events), source),
            expected,
            "{events:?}"
        );
    }
    assert_eq!(
        transcript::agy_live_state(&jsonl(std::slice::from_ref(&agy_user))),
        (true, None)
    );
    assert_eq!(
        transcript::agy_live_state(&jsonl(&[agy_user.clone(), agy_ask])),
        (false, Some("Deploy to staging?".into()))
    );
    // a typed `/compact` ends at its checkpoint; a compaction during a turn leaves it working
    let checkpoint =
        json!({"type":"CHECKPOINT","source":"SYSTEM","status":"DONE","content":"# Resuming"});
    let compact = json!({"type":"USER_INPUT","status":"DONE",
        "content":"<USER_REQUEST>\n/compact\n</USER_REQUEST>\n<ADDITIONAL_METADATA>…"});
    assert_eq!(
        transcript::agy_live_state(&jsonl(std::slice::from_ref(&compact))),
        (true, None)
    );
    assert_eq!(
        transcript::agy_live_state(&jsonl(&[compact, checkpoint.clone()])),
        (false, None)
    );
    assert_eq!(
        transcript::agy_live_state(&jsonl(&[agy_user.clone(), checkpoint])),
        (true, None)
    );
    assert_eq!(
        transcript::agy_live_state(&jsonl(&[agy_user, agy_said("All set.")])),
        (false, None)
    );
}

fn history_file(text: &str) -> std::path::PathBuf {
    let dir = trame_local::workspace().join(format!(
        ".scratch/h-{}",
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("t.jsonl");
    std::fs::write(&path, text).unwrap();
    path
}

#[test]
fn history_keeps_full_turns_tool_pairs_and_ids() {
    use trame_local::imports::history;
    let long = "x".repeat(10_000);
    let claude = jsonl(&[
        json!({"type":"user","timestamp":"t1","message":{"content":"<command-name>/clear</command-name>"}}),
        json!({"type":"user","timestamp":"t1","message":{"content":"fix the bug"}}),
        json!({"type":"assistant","message":{"content":[{"type":"thinking","thinking":"look at pty.rs"}]}}),
        json!({"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu1","name":"Edit","input":{"file_path":"/r/pty.rs","old_string":"a","new_string":"b"}}]}}),
        json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu1","content":[{"type":"text","text":long}],"is_error":true}]}}),
        json!({"type":"assistant","isSidechain":true,"message":{"content":[{"type":"text","text":"subagent says"}]}}),
        json!({"type":"user","message":{"content":"[Request interrupted by user]"}}),
        json!({"type":"assistant","message":{"content":[{"type":"text","text":"Fixed."}]}}),
        json!({"type":"last-prompt"}),
    ]);
    let codex = jsonl(&[
        context(),
        prompt_new(),
        json!({"type":"response_item","payload":{"type":"reasoning","summary":[{"type":"summary_text","text":"plan"}]}}),
        json!({"type":"response_item","payload":{"type":"function_call","call_id":"c1","name":"shell","arguments":"{\"command\":[\"ls\"]}"}}),
        json!({"type":"response_item","payload":{"type":"function_call_output","call_id":"c1","output":"[{\"type\":\"input_text\",\"text\":\"a.rs\"}]"}}),
        json!({"type":"response_item","payload":{"type":"custom_tool_call","call_id":"c2","name":"apply_patch","input":"*** Begin Patch"}}),
        json!({"type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"c2","output":"Done!"}}),
        json!({"type":"event_msg","payload":{"type":"agent_message","message":"dup"}}),
        json!({"type":"compacted","payload":{"replacement_history":[{"type":"message","role":"user","content":[{"type":"input_text","text":"replacement context"}]}]}}),
    ]);
    let result = format!(
        "{{\"kind\":\"result\",\"toolId\":\"tu1\",\"text\":\"{}\",\"error\":true,\"truncated\":true}}",
        "x".repeat(8192)
    );
    let agy = jsonl(&[
        json!({"step_index":0,"type":"USER_INPUT","created_at":"t1","content":"<USER_REQUEST>\nfix the bug\n</USER_REQUEST>"}),
        json!({"step_index":1,"type":"PLANNER_RESPONSE","created_at":"t2","thinking":"look at pty.rs","tool_calls":[{"name":"read_file","args":{"Path":"\"/r/pty.rs\""}}],"content":"Fixed."}),
    ]);
    for (text, source, expected) in [
        (
            &claude,
            transcript::Source::Claude,
            json!([
                {"kind":"user","ts":"t1","text":"fix the bug","truncated":false},
                {"kind":"thinking","text":"look at pty.rs","truncated":false},
                {"kind":"tool","id":"tu1","name":"Edit","input":{"file_path":"/r/pty.rs","old_string":"a","new_string":"b"}},
                serde_json::from_str::<Value>(&result).unwrap(),
                {"kind":"note","text":"interrupted"},
                {"kind":"assistant","text":"Fixed.","truncated":false},
            ]),
        ),
        (
            &codex,
            transcript::Source::Codex,
            json!([
                {"kind":"user","ts":"2026-09-03T14:11:12.000Z","text":"can i host this in dedicated scaleway\nmore details","truncated":false},
                {"kind":"thinking","text":"plan","truncated":false},
                {"kind":"tool","id":"c1","name":"shell","input":{"command":["ls"]}},
                {"kind":"result","toolId":"c1","text":"a.rs","error":false,"truncated":false},
                {"kind":"tool","id":"c2","name":"apply_patch","input":{"input":"*** Begin Patch"}},
                {"kind":"result","toolId":"c2","text":"Done!","error":false,"truncated":false},
                {"kind":"compaction"},
            ]),
        ),
        (
            &agy,
            transcript::Source::Agy,
            json!([
                {"kind":"user","ts":"t1","text":"fix the bug","truncated":false},
                {"kind":"thinking","ts":"t2","text":"look at pty.rs","truncated":false},
                {"kind":"tool","ts":"t2","id":"1-0","name":"read_file","input":{"Path":"/r/pty.rs"}},
                {"kind":"assistant","ts":"t2","text":"Fixed.","truncated":false},
            ]),
        ),
    ] {
        let path = history_file(text);
        let page = history::before(&path, None, source).unwrap();
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
        assert_eq!(Value::Array(page.items), expected);
        assert_eq!((page.start, page.end), (0, text.len() as u64));
    }
}

#[test]
fn history_follows_the_active_claude_branch_across_pages_and_compaction() {
    use std::io::Write;
    use trame_local::imports::history;

    let initial = jsonl(&[
        json!({"type":"user","uuid":"root","parentUuid":null,"message":{"content":"original prompt"}}),
        json!({"type":"assistant","uuid":"answer","parentUuid":"root","message":{"content":[{"type":"text","text":"original reply"}]}}),
        json!({"type":"user","uuid":"rewound","parentUuid":"answer","message":{"content":"discarded prompt"}}),
        json!({"type":"assistant","uuid":"discarded","parentUuid":"rewound","message":{"content":[{"type":"text","text":"x".repeat(1 << 20)}]}}),
    ]);
    let path = history_file(&initial);
    let last = history::before(&path, None, transcript::Source::Claude).unwrap();
    assert!(
        last.items
            .iter()
            .any(|item| item["text"] == "discarded prompt")
    );

    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap();
    let compacted = jsonl(&[
        json!({"type":"system","subtype":"compact_boundary","uuid":"compact","parentUuid":null,"logicalParentUuid":"rewritten","compactMetadata":{"preservedSegment":{"tailUuid":"answer"}}}),
        json!({"type":"user","uuid":"summary","parentUuid":"compact","isCompactSummary":true,"message":{"content":"injected summary"}}),
        json!({"type":"user","uuid":"continued","parentUuid":"summary","message":{"content":"next prompt"}}),
        json!({"type":"assistant","uuid":"side","parentUuid":"continued","isSidechain":true,"message":{"content":[{"type":"text","text":"subagent reply"}]}}),
    ]);
    file.write_all(compacted.as_bytes()).unwrap();
    let next = history::after(&path, last.end, transcript::Source::Claude).unwrap();
    assert_eq!(next.to_json()["reset"], true);
    assert_eq!(
        Value::Array(next.items),
        json!([
            {"kind":"compaction"},
            {"kind":"user","text":"next prompt","truncated":false},
        ]),
    );
    let earlier = history::before(&path, Some(next.start), transcript::Source::Claude).unwrap();
    assert_eq!(
        Value::Array(earlier.items),
        json!([
            {"kind":"user","text":"original prompt","truncated":false},
            {"kind":"assistant","text":"original reply","truncated":false},
        ]),
    );

    let appended = jsonl(&[
        json!({"type":"assistant","uuid":"reply","parentUuid":"continued","message":{"content":[{"type":"text","text":"next reply"}]}}),
        json!({"type":"system","subtype":"compact_boundary","uuid":"compact-again","parentUuid":null,"logicalParentUuid":"reply"}),
    ]);
    file.write_all(appended.as_bytes()).unwrap();
    let followed = history::after(&path, next.end, transcript::Source::Claude).unwrap();
    std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    assert!(!followed.reset);
    assert_eq!(
        Value::Array(followed.items),
        json!([
            {"kind":"assistant","text":"next reply","truncated":false},
            {"kind":"compaction"},
        ]),
    );
}

#[test]
fn history_pages_back_and_follows_whole_lines_only() {
    use std::io::Write;
    use trame_local::imports::history;
    let line = |i: usize| json!({"type":"user","message":{"content":format!("m{i} {}", "p".repeat(200_000))}});
    let full = jsonl(&(0..12).map(line).collect::<Vec<_>>());
    let partial = r#"{"type":"user","message":{"content":"half"#;
    let path = history_file(&format!("{full}{partial}"));
    let texts = |p: &history::Page| -> Vec<String> {
        p.items
            .iter()
            .map(|i| i["text"].as_str().unwrap()[..3].trim().to_owned())
            .collect()
    };
    // the newest page stops before the line still being written
    let last = history::before(&path, None, transcript::Source::Claude).unwrap();
    assert_eq!(last.end, full.len() as u64);
    assert!(last.start > 0 && texts(&last).last().unwrap() == "m11");
    // paging back meets the first page exactly, with no line lost or repeated
    let mut seen = texts(&last);
    let mut at = last.start;
    while at > 0 {
        let page = history::before(&path, Some(at), transcript::Source::Claude).unwrap();
        assert_eq!(page.end, at);
        seen.splice(0..0, texts(&page));
        at = page.start;
    }
    assert_eq!(seen, (0..12).map(|i| format!("m{i}")).collect::<Vec<_>>());
    // following: nothing until the partial line ends
    assert_eq!(
        history::after(&path, last.end, transcript::Source::Claude)
            .unwrap()
            .items,
        Vec::<Value>::new()
    );
    std::fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap()
        .write_all(b"\"}}\n")
        .unwrap();
    let next = history::after(&path, last.end, transcript::Source::Claude).unwrap();
    std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    assert_eq!(texts(&next), ["hal"]);
}

#[test]
fn native_archive_syncs_agy_pbtxt_codex_archived_sessions_and_claude_desktop() {
    use std::fs;
    let mut t = TestDb::new();
    let now = chrono::Utc::now().to_rfc3339();

    // 1. Antigravity: single-line .pbtxt title + archive round-trip preserving other fields
    let agy_id = "aaaa1111-1111-4111-8111-111111111111";
    let agy_root = t.root.join("agy-sessions");
    let agy_logs = agy_root
        .join("brain")
        .join(agy_id)
        .join(".system_generated/logs");
    fs::create_dir_all(&agy_logs).unwrap();
    fs::create_dir_all(agy_root.join("annotations")).unwrap();
    fs::write(
        agy_root.join("history.jsonl"),
        jsonl(&[json!({"conversationId": agy_id, "workspace": "/repo/alpha"})]),
    )
    .unwrap();
    fs::write(
        agy_logs.join("transcript.jsonl"),
        jsonl(&[json!({"type": "PLANNER_RESPONSE", "created_at": now})]),
    )
    .unwrap();
    let pbtxt = agy_root.join("annotations").join(format!("{agy_id}.pbtxt"));
    fs::write(&pbtxt, r#"title:"Keep \"this\" title" pinned:true"#).unwrap();

    // 2. Codex: rollout in archived_sessions is scanned as archived and still readable via tail
    let codex_id = "bbbb2222-2222-4222-8222-222222222222";
    let codex_arch = t.root.join("codex-archived-sessions");
    fs::create_dir_all(&codex_arch).unwrap();
    fs::write(
        codex_arch.join(format!("rollout-2026-12-19-{codex_id}.jsonl")),
        jsonl(&[
            json!({"timestamp": now, "type": "session_meta", "payload": {"id": codex_id, "cwd": "/repo/alpha", "thread_source": "user"}}),
            json!({"timestamp": now, "type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "archived codex prompt"}]}}),
        ]),
    )
    .unwrap();

    // 3. Claude Desktop: local_*.json carries isArchived for cliSessionId
    let claude_id = "cccc3333-3333-4333-8333-333333333333";
    let claude_proj = t.root.join("claude-projects/-repo-alpha");
    fs::create_dir_all(&claude_proj).unwrap();
    fs::write(
        claude_proj.join(format!("{claude_id}.jsonl")),
        jsonl(&[
            json!({"cwd": "/repo/alpha", "timestamp": now}),
            json!({"type": "user", "message": {"content": "desktop claude prompt"}}),
        ]),
    )
    .unwrap();
    let desktop_dir = t.root.join("claude-desktop-sessions/org1/acc1");
    fs::create_dir_all(&desktop_dir).unwrap();
    let desktop_file = desktop_dir.join("local_1.json");
    fs::write(
        &desktop_file,
        json!({"cliSessionId": claude_id, "isArchived": false, "title": "keep me"}).to_string(),
    )
    .unwrap();

    let find = |db: &mut trame_local::db::Db, id: &str| {
        let (_, scan) = imports::handle(db, "GET", "/api/import/claude", "days=7", &Value::Null)
            .unwrap()
            .unwrap();
        scan["groups"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|g| g["sessions"].as_array().unwrap())
            .find(|s| s["claudeId"] == id)
            .cloned()
            .unwrap()
    };

    // Archive agy via API: preserves title + pinned in .pbtxt, does not add to sessionIgnored
    let (st, _) = imports::handle(
        &mut t.db,
        "POST",
        "/api/import/claude/ignore",
        "",
        &json!({"claudeId": agy_id, "ignored": true, "source": "agy"}),
    )
    .unwrap()
    .unwrap();
    assert_eq!(st, 200);
    let raw_pbtxt = fs::read_to_string(&pbtxt).unwrap();
    assert!(
        raw_pbtxt.contains("pinned:true"),
        "lost pinned: {raw_pbtxt}"
    );
    assert!(
        raw_pbtxt.contains("archived:true"),
        "missing archived: {raw_pbtxt}"
    );
    let agy_item = find(&mut t.db, agy_id);
    assert_eq!(agy_item["ignored"], true);
    assert_eq!(agy_item["title"], "alpha — Keep \"this\" title");
    assert!(trame_local::settings::read(&t.root.join("settings.json"))["sessionIgnored"].is_null());

    // Unarchive agy via API
    imports::handle(
        &mut t.db,
        "POST",
        "/api/import/claude/ignore",
        "",
        &json!({"claudeId": agy_id, "ignored": false, "source": "agy"}),
    )
    .unwrap()
    .unwrap();
    assert_eq!(find(&mut t.db, agy_id)["ignored"], false);
    assert_eq!(
        find(&mut t.db, agy_id)["title"],
        "alpha — Keep \"this\" title"
    );

    // Codex archived session shows as ignored=true and its transcript tail is still readable
    let codex_item = find(&mut t.db, codex_id);
    assert_eq!(codex_item["ignored"], true);
    let (tail_st, tail) = imports::handle(
        &mut t.db,
        "GET",
        "/api/import/claude/tail",
        &format!("source=codex&id={codex_id}"),
        &Value::Null,
    )
    .unwrap()
    .unwrap();
    assert_eq!(tail_st, 200);
    assert_eq!(tail["steps"].as_array().unwrap().len(), 1);

    // Archive Claude Desktop session via API: updates local_*.json in place and reflects in scan
    imports::handle(
        &mut t.db,
        "POST",
        "/api/import/claude/ignore",
        "",
        &json!({"claudeId": claude_id, "ignored": true, "source": "claude"}),
    )
    .unwrap()
    .unwrap();
    let updated: Value = serde_json::from_str(&fs::read_to_string(&desktop_file).unwrap()).unwrap();
    assert_eq!(updated["isArchived"], true);
    assert_eq!(updated["title"], "keep me");
    assert_eq!(find(&mut t.db, claude_id)["ignored"], true);

    // Unarchive Claude Desktop session via API
    imports::handle(
        &mut t.db,
        "POST",
        "/api/import/claude/ignore",
        "",
        &json!({"claudeId": claude_id, "ignored": false, "source": "claude"}),
    )
    .unwrap()
    .unwrap();
    let restored: Value =
        serde_json::from_str(&fs::read_to_string(&desktop_file).unwrap()).unwrap();
    assert_eq!(restored["isArchived"], false);
    assert_eq!(find(&mut t.db, claude_id)["ignored"], false);
}

#[test]
fn archive_session_gates_on_open_cards_and_infers_source() {
    use std::fs;
    let mut t = TestDb::new();
    let agy_id = "22222222-2222-4222-8222-222222222222";
    let claude_id = "33333333-3333-4333-8333-333333333333";

    // Untracked AGY session: source inferred from annotations/<id>.pbtxt, archives cleanly
    let agy_dir = t.root.join("agy-sessions");
    fs::create_dir_all(agy_dir.join("annotations")).unwrap();
    let agy_pbtxt = agy_dir.join("annotations").join(format!("{agy_id}.pbtxt"));
    fs::write(&agy_pbtxt, "title:\"Quick fix\"").unwrap();

    let (st, res) = imports::archive_session(&mut t.db, &json!({"id": agy_id})).unwrap();
    assert_eq!(st, 200);
    assert_eq!(res["source"], "agy");
    assert_eq!(res["archived"], true);
    assert!(
        fs::read_to_string(&agy_pbtxt)
            .unwrap()
            .contains("archived:true")
    );

    // Tracked Claude session with an active card: refused with 409 + open_cards
    let card = trame_local::sessions::upsert(
        &mut t.db,
        &json!({
            "title": "Finish PR",
            "status": "active",
            "repo_path": "/tmp/demo",
            "branch": "feat/demo",
            "agent": "claude",
            "agent_id": claude_id
        }),
        None,
    )
    .unwrap();
    let card_id = card.as_str().unwrap().to_owned();

    let (st, conflict) = imports::archive_session(&mut t.db, &json!({"id": claude_id})).unwrap();
    assert_eq!(st, 409);
    assert_eq!(conflict["open_cards"][0]["id"], card_id);
    assert_eq!(conflict["open_cards"][0]["status"], "active");
    assert!(
        trame_local::settings::read(&t.root.join("settings.json"))["sessionIgnored"].is_null(),
        "refused archive must not mark session ignored"
    );

    // --force overrides the open-card gate
    let (st, forced) =
        imports::archive_session(&mut t.db, &json!({"id": claude_id, "force": true})).unwrap();
    assert_eq!(st, 200);
    assert_eq!(forced["source"], "claude");
    assert_eq!(forced["archived"], true);
    assert_eq!(
        trame_local::settings::read(&t.root.join("settings.json"))["sessionIgnored"],
        json!([format!("claude:{claude_id}")])
    );

    // --restore unarchives even while the linked card is still open
    let (st, restored) =
        imports::archive_session(&mut t.db, &json!({"id": claude_id, "restore": true})).unwrap();
    assert_eq!(st, 200);
    assert_eq!(restored["archived"], false);
    assert_eq!(
        trame_local::settings::read(&t.root.join("settings.json"))["sessionIgnored"],
        json!([])
    );

    // Marking the linked card done (terminal) lets archive succeed without --force
    trame_local::sessions::set_status(&mut t.db, &card_id, &json!("done")).unwrap();
    let (st, done_res) = imports::archive_session(&mut t.db, &json!({"id": claude_id})).unwrap();
    assert_eq!(st, 200);
    assert_eq!(done_res["archived"], true);
    assert_eq!(
        trame_local::settings::read(&t.root.join("settings.json"))["sessionIgnored"],
        json!([format!("claude:{claude_id}")])
    );
}
