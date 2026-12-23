mod common;

use common::TestDb;
use serde_json::{Value, json};
use std::fs;

const TOKEN_HEADER: &str = "x-trame-term";
const TINY_PNG: &[u8] = &[
    0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, b'I', b'H', b'D', b'R',
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
    0x89, 0x00, 0x00, 0x00, 0x0a, b'I', b'D', b'A', b'T', 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, b'I', b'E', b'N', b'D', 0xae,
    0x42, 0x60, 0x82,
];

#[test]
fn config_export_and_import_round_trip_without_leaking_secrets() {
    let src = TestDb::new();
    let dst = TestDb::new();
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let http = reqwest::Client::new();
        let src_base = src.base_url();
        let dst_base = dst.base_url();
        let token_of = |base: String| {
            let http = http.clone();
            async move {
                http.get(format!("{base}/api/term/token"))
                    .send()
                    .await
                    .unwrap()
                    .json::<Value>()
                    .await
                    .unwrap()["token"]
                    .as_str()
                    .unwrap()
                    .to_owned()
            }
        };
        let src_tok = token_of(src_base.clone()).await;
        let dst_tok = token_of(dst_base.clone()).await;

        // auth required
        assert_eq!(
            http.get(format!("{src_base}/api/config/export"))
                .send()
                .await
                .unwrap()
                .status(),
            401
        );

        // seed settings (including a secret hub token), a project, a rule, and a bot with avatar + workspace
        http.post(format!("{src_base}/api/settings"))
            .json(&json!({
                "hubApi": "https://hub.example.test",
                "hubApiToken": "super-secret-hub-token",
                "authorName": "Julien",
                "terminalLimit": 48,
                "boardViews": [{"name": "Active", "q": "status:in_progress", "group": "project"}],
            }))
            .send()
            .await
            .unwrap();
        assert!(
            trame_local::settings::read(&src.root.join("settings.json"))
                .get("hubApiToken")
                .is_none()
        );
        assert_eq!(
            trame_local::secrets::hub_api_token(&src.root.join("settings.json")).as_deref(),
            Some("super-secret-hub-token")
        );

        let project: Value = http
            .post(format!("{src_base}/api/pages"))
            .json(&json!({"title": "Andarius", "kind": "project"}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let project_id = project["id"].as_str().unwrap().to_owned();

        assert_eq!(
            http.post(format!("{src_base}/api/rules"))
                .json(&json!({"name": "WIP limit", "count": "status:in_progress", "limit": 3}))
                .send()
                .await
                .unwrap()
                .status(),
            200
        );

        let bot: Value = http
            .post(format!("{src_base}/api/agent/bots"))
            .header(TOKEN_HEADER, &src_tok)
            .json(&json!({
                "name": "bot-creator",
                "provider": "agy",
                "model": "gemini-test",
                "agentDefaults": {"codex": {"model": "gpt-test", "effort": "high"}},
                "role": "Creates other bots",
                "instructions": "# Scope\nAlways output a secret-free version-1 bundle.",
                "face": "s2",
                "hue": 140,
                "project": project_id,
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let bot_id = bot["id"].as_str().unwrap().to_owned();

        assert_eq!(
            http.post(format!("{src_base}/api/agent/bots/{bot_id}/schedules"))
                .header(TOKEN_HEADER, &src_tok)
                .json(&json!({
                    "name": "nightly",
                    "cron": "0 2 * * *",
                    "prompt": "Check nightly status",
                    "enabled": true,
                }))
                .send()
                .await
                .unwrap()
                .status(),
            201
        );
        let wh_created: Value = http
            .post(format!("{src_base}/api/agent/bots/{bot_id}/webhooks"))
            .header(TOKEN_HEADER, &src_tok)
            .json(&json!({
                "name": "github-ci",
                "provider": "github",
                "events": ["workflow_run"],
                "authorFilter": "renovate",
                "failingOnly": true,
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let wh_id = wh_created["id"].as_str().unwrap().to_owned();
        let wh_secret = http
            .get(format!(
                "{src_base}/api/agent/bots/{bot_id}/webhooks/{wh_id}/secret"
            ))
            .header(TOKEN_HEADER, &src_tok)
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["secret"]
            .as_str()
            .unwrap()
            .to_owned();

        assert_eq!(
            http.put(format!("{src_base}/api/agent/bots/{bot_id}/image"))
                .header(TOKEN_HEADER, &src_tok)
                .header("content-type", "image/png")
                .body(TINY_PNG.to_vec())
                .send()
                .await
                .unwrap()
                .status(),
            200
        );

        let ws_dir = src.root.join("bots").join(&bot_id);
        fs::create_dir_all(ws_dir.join("scripts")).unwrap();
        fs::create_dir_all(ws_dir.join(".git")).unwrap();
        fs::write(ws_dir.join("CLAUDE.md"), "# Bot Creator\n").unwrap();
        fs::write(ws_dir.join("scripts/bin.dat"), [0xff, 0x00, 0xfe]).unwrap();
        fs::write(ws_dir.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();

        let src_hook = http
            .get(format!("{src_base}/api/agent/bots/{bot_id}/hook"))
            .header(TOKEN_HEADER, &src_tok)
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["token"]
            .as_str()
            .unwrap()
            .to_owned();

        // full export contains zero secrets and skips .git
        let bundle: Value = http
            .get(format!("{src_base}/api/config/export"))
            .header(TOKEN_HEADER, &src_tok)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let serialized = bundle.to_string();
        assert!(!serialized.contains("super-secret-hub-token"));
        assert!(!serialized.contains(&src_hook));
        assert!(!serialized.contains(&wh_secret));
        assert_eq!(bundle["bots"][0]["schedules"][0]["name"], "nightly");
        assert_eq!(bundle["bots"][0]["webhooks"][0]["name"], "github-ci");
        assert_eq!(bundle["bots"][0]["webhooks"][0]["authorFilter"], "renovate");
        assert_eq!(bundle["version"], 1);
        assert_eq!(bundle["settings"]["terminalLimit"], 48);
        assert!(bundle["settings"].get("hubApiToken").is_none());
        assert_eq!(bundle["rules"][0]["name"], "WIP limit");
        assert_eq!(bundle["bots"][0]["name"], "bot-creator");
        assert_eq!(bundle["bots"][0]["provider"], "agy");
        // its own agent's model beside the other agents' defaults
        assert_eq!(bundle["bots"][0]["model"], "gemini-test");
        assert_eq!(
            bundle["bots"][0]["agentDefaults"],
            json!({"codex": {"model": "gpt-test", "effort": "high"}})
        );
        assert_eq!(
            bundle["bots"][0]["instructions"],
            "# Scope\nAlways output a secret-free version-1 bundle."
        );
        assert_eq!(bundle["bots"][0]["projectName"], "Andarius");
        assert_eq!(
            bundle["bots"][0]["workspace"]["CLAUDE.md"]["text"],
            "# Bot Creator\n"
        );
        assert!(bundle["bots"][0]["workspace"].get(".git/HEAD").is_none());
        assert!(bundle["bots"][0]["workspace"]["scripts/bin.dat"]["base64"].is_string());

        // single-bot export omits settings and rules
        let single: Value = http
            .get(format!("{src_base}/api/config/export?bot=bot-creator"))
            .header(TOKEN_HEADER, &src_tok)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(single.get("settings").is_none());
        assert!(single.get("rules").is_none());
        assert_eq!(single["bots"].as_array().unwrap().len(), 1);

        // destination already has its own hub token and matching project page
        http.post(format!("{dst_base}/api/settings"))
            .json(&json!({"hubApi": "https://dst.example", "hubApiToken": "dst-secret"}))
            .send()
            .await
            .unwrap();
        let dst_project: Value = http
            .post(format!("{dst_base}/api/pages"))
            .json(&json!({"title": "Andarius", "kind": "project"}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();

        // dry run reports planned changes without writing
        let dry: Value = http
            .post(format!("{dst_base}/api/config/import?dryRun=1"))
            .header(TOKEN_HEADER, &dst_tok)
            .json(&bundle)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(dry["dryRun"], true);
        assert_eq!(dry["bots"]["created"], json!(["bot-creator"]));
        assert_eq!(dry["rules"]["created"], json!(["WIP limit"]));
        let dst_bots_before: Vec<Value> = http
            .get(format!("{dst_base}/api/agent/bots"))
            .header(TOKEN_HEADER, &dst_tok)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(dst_bots_before, Vec::<Value>::new());

        // real import applies everything while keeping destination's own hubApiToken
        let applied: Value = http
            .post(format!("{dst_base}/api/config/import"))
            .header(TOKEN_HEADER, &dst_tok)
            .json(&bundle)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(applied["dryRun"], false);
        assert_eq!(applied["bots"]["created"], json!(["bot-creator"]));
        assert_eq!(applied["bots"]["workspaceFiles"], 2);
        assert_eq!(
            trame_local::secrets::hub_api_token(&dst.root.join("settings.json")).as_deref(),
            Some("dst-secret")
        );

        let dst_bots: Vec<Value> = http
            .get(format!("{dst_base}/api/agent/bots"))
            .header(TOKEN_HEADER, &dst_tok)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(dst_bots.len(), 1);
        let dst_bot_id = dst_bots[0]["id"].as_str().unwrap().to_owned();
        assert_eq!(dst_bots[0]["provider"], "agy");
        assert_eq!(
            dst_bots[0]["agentDefaults"],
            json!({
                "agy": {"model": "gemini-test", "effort": null},
                "codex": {"model": "gpt-test", "effort": "high"},
            })
        );
        assert_eq!(
            dst_bots[0]["instructions"],
            "# Scope\nAlways output a secret-free version-1 bundle."
        );
        assert_eq!(dst_bots[0]["instructionFiles"][0]["name"], "CLAUDE.md");
        assert_eq!(dst_bots[0]["project"], dst_project["id"]);
        assert_eq!(dst_bots[0]["hasImage"], true);

        let dst_scheds: Vec<Value> = http
            .get(format!("{dst_base}/api/agent/bots/{dst_bot_id}/schedules"))
            .header(TOKEN_HEADER, &dst_tok)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(dst_scheds.len(), 1);
        assert_eq!(dst_scheds[0]["name"], "nightly");

        let dst_hooks: Vec<Value> = http
            .get(format!("{dst_base}/api/agent/bots/{dst_bot_id}/webhooks"))
            .header(TOKEN_HEADER, &dst_tok)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(dst_hooks.len(), 1);
        assert_eq!(dst_hooks[0]["name"], "github-ci");
        assert_eq!(dst_hooks[0]["failingOnly"], true);

        let dst_hook = http
            .get(format!("{dst_base}/api/agent/bots/{dst_bot_id}/hook"))
            .header(TOKEN_HEADER, &dst_tok)
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["token"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_ne!(dst_hook, "");
        assert_ne!(dst_hook, src_hook);

        let dst_ws = dst.root.join("bots").join(&dst_bot_id);
        assert_eq!(
            fs::read_to_string(dst_ws.join("CLAUDE.md")).unwrap(),
            "# Bot Creator\n"
        );
        assert_eq!(
            fs::read(dst_ws.join("scripts/bin.dat")).unwrap(),
            [0xff, 0x00, 0xfe]
        );

        // idempotent re-import keeps bot id and hook secret, and --replace prunes extra files
        fs::write(dst_ws.join("extra.txt"), "stale").unwrap();
        let reimported: Value = http
            .post(format!("{dst_base}/api/config/import?replace=1"))
            .header(TOKEN_HEADER, &dst_tok)
            .json(&bundle)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(reimported["bots"]["updated"], json!(["bot-creator"]));
        assert_eq!(reimported["rules"]["updated"], json!(["WIP limit"]));
        assert!(!dst_ws.join("extra.txt").exists());
        let dst_hook_after = http
            .get(format!("{dst_base}/api/agent/bots/{dst_bot_id}/hook"))
            .header(TOKEN_HEADER, &dst_tok)
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["token"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_eq!(dst_hook_after, dst_hook);

        // path traversal and .git writes are rejected
        for bad_path in ["../escape.txt", "/etc/passwd", ".git/config"] {
            let bad = json!({
                "version": 1,
                "bots": [{
                    "name": "evil",
                    "provider": "claude",
                    "workspace": { bad_path: { "text": "nope" } }
                }]
            });
            let res = http
                .post(format!("{dst_base}/api/config/import"))
                .header(TOKEN_HEADER, &dst_tok)
                .json(&bad)
                .send()
                .await
                .unwrap();
            assert_eq!(res.status(), 400, "{bad_path}");
        }
    });
}

#[test]
fn slack_config_and_name_keyed_secrets_reattach_on_import() {
    let src = TestDb::new();
    let dst_no_secrets = TestDb::new();
    let dst_with_secrets = TestDb::new();
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let http = reqwest::Client::new();
        let token_of = |base: String| {
            let http = http.clone();
            async move {
                http.get(format!("{base}/api/term/token"))
                    .send()
                    .await
                    .unwrap()
                    .json::<Value>()
                    .await
                    .unwrap()["token"]
                    .as_str()
                    .unwrap()
                    .to_owned()
            }
        };
        let src_base = src.base_url();
        let src_tok = token_of(src_base.clone()).await;

        let bot: Value = http
            .post(format!("{src_base}/api/agent/bots"))
            .header(TOKEN_HEADER, &src_tok)
            .json(&json!({"name": "ops-bot", "provider": "claude", "slack": true}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let bot_id = bot["id"].as_str().unwrap().to_owned();

        // seed Slack app metadata + secret tokens in src
        trame_local::secrets::set_bot_slack_tokens(
            &src.root,
            "ops-bot",
            &bot_id,
            "xapp-1-A0OPS-secret",
            "xoxb-ops-secret",
        )
        .unwrap();
        let seed_id = bot_id.clone();
        std::thread::scope(|s| {
            s.spawn(|| {
                let mut db = trame_local::db::Db::connect(
                    &src.root.join("socket"),
                    "test",
                    Some(src.root.join("settings.json")),
                )
                .unwrap();
                db.query(
                    "insert into agent_bot_slack (bot_id, team_id, team_name, app_id, bot_user_id,
                                                  bot_user_name, bot_id_slack, app_token, bot_token,
                                                  allowed, anyone)
                     values ($1::uuid, 'T0OPS', 'OpsTeam', 'A0OPS', 'U0BOT', 'ops', 'B0BOT', '', '',
                             '[\"U1\",\"U2\"]'::jsonb, false)",
                    &[json!(seed_id)],
                )
                .unwrap();
                db.query(
                    "insert into agent_bot_slack_app (bot_id, team_id, app_id)
                     values ($1::uuid, 'T0OPS', 'A0OPS')",
                    &[json!(seed_id)],
                )
                .unwrap();
            })
            .join()
            .unwrap();
        });

        let bundle: Value = http
            .get(format!("{src_base}/api/config/export?bot=ops-bot"))
            .header(TOKEN_HEADER, &src_tok)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let serialized = bundle.to_string();
        assert!(!serialized.contains("xapp-1-A0OPS-secret"));
        assert!(!serialized.contains("xoxb-ops-secret"));
        assert_eq!(bundle["bots"][0]["slackConfig"]["appId"], "A0OPS");
        assert_eq!(
            bundle["bots"][0]["slackConfig"]["allowed"],
            json!(["U1", "U2"])
        );

        // machine without tokens: restores appId and warns about missing tokens
        let dst1_base = dst_no_secrets.base_url();
        let dst1_tok = token_of(dst1_base.clone()).await;
        let res1: Value = http
            .post(format!("{dst1_base}/api/config/import"))
            .header(TOKEN_HEADER, &dst1_tok)
            .json(&bundle)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(
            res1["warnings"]
                .as_array()
                .unwrap()
                .iter()
                .any(|w| w.as_str().unwrap_or("").contains("A0OPS"))
        );
        let dst1_bots: Vec<Value> = http
            .get(format!("{dst1_base}/api/agent/bots"))
            .header(TOKEN_HEADER, &dst1_tok)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(dst1_bots[0]["slackApp"], Value::Null);

        // machine that already holds name-keyed secrets in secrets.json: hook + Slack auto-reattach
        trame_local::secrets::set_bot_hook(
            &dst_with_secrets.root,
            "ops-bot",
            "ops-bot",
            "preexisting-hook-secret",
        )
        .unwrap();
        trame_local::secrets::set_bot_slack_tokens(
            &dst_with_secrets.root,
            "ops-bot",
            "ops-bot",
            "xapp-1-A0OPS-secret",
            "xoxb-ops-secret",
        )
        .unwrap();
        let dst2_base = dst_with_secrets.base_url();
        let dst2_tok = token_of(dst2_base.clone()).await;
        let res2: Value = http
            .post(format!("{dst2_base}/api/config/import"))
            .header(TOKEN_HEADER, &dst2_tok)
            .json(&bundle)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(res2["warnings"], json!([]));

        let dst2_bots: Vec<Value> = http
            .get(format!("{dst2_base}/api/agent/bots"))
            .header(TOKEN_HEADER, &dst2_tok)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let dst2_id = dst2_bots[0]["id"].as_str().unwrap().to_owned();
        assert_eq!(
            dst2_bots[0]["slackApp"],
            json!({"connected": true, "botUser": "U0BOT", "botName": "ops", "teamName": "OpsTeam"})
        );
        let dst2_hook = http
            .get(format!("{dst2_base}/api/agent/bots/{dst2_id}/hook"))
            .header(TOKEN_HEADER, &dst2_tok)
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["token"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_eq!(dst2_hook, "preexisting-hook-secret");
    });
}
