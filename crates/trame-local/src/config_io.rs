//! Portable configuration export and import: settings (without secrets), board rules, and bots
//! (with avatars and own-workspace files).

use crate::{
    agent::{bots, schedule, webhook},
    db::Db,
    routes::{Native, json_response},
    rules, settings,
};
use axum::{
    body::{Body, to_bytes},
    http::{Method, Request},
    response::Response,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Map, Value, json};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    os::unix::fs::DirBuilderExt,
    path::{Component, Path, PathBuf},
};

const FORMAT_VERSION: u64 = 1;
const MAX_IMPORT_BODY: usize = 20 << 20;
const MAX_WORKSPACE_FILE: usize = 2 << 20;
const MAX_WORKSPACE_TOTAL: usize = 16 << 20;
const MAX_WORKSPACE_FILES: usize = 500;
const TOKEN_HEADER: &str = "x-trame-term";

/// Non-secret keys in `settings.json` included in a portable config export.
const PORTABLE_SETTINGS: &[&str] = &[
    "reportPaths",
    "ignorePaths",
    "starredPaths",
    "htmlFilter",
    "hubApi",
    "linkBase",
    "authorName",
    "authorAvatar",
    "agentPresence",
    "terminalLimit",
    "autoSuspendMinutes",
    "relayWake",
    "agySandboxSkipPermissions",
    "remoteControl",
    "boardViews",
    "embedHosts",
    "artifactHosts",
    "claudeAccounts",
    "managedRelay",
    "usageCommand",
    "plugins",
];

const SKIP_DIRS: &[&str] = &[".git", "node_modules", "target", ".venv", "__pycache__"];

pub fn owns(method: &str, path: &str) -> bool {
    (method == "GET" && path == "/api/config/export")
        || (method == "POST" && path == "/api/config/import")
}

fn authorized(req: &Request<Body>) -> bool {
    let header = req
        .headers()
        .get(TOKEN_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let query = req.uri().query().unwrap_or_default();
    let token = header.or_else(|| {
        query
            .split('&')
            .find_map(|kv| kv.strip_prefix("token="))
            .map(str::to_owned)
    });
    token.as_deref() == Some(crate::pty::token())
}

fn query_map(query: &str) -> HashMap<String, String> {
    reqwest::Url::parse(&format!("http://localhost/?{query}"))
        .map(|u| {
            u.query_pairs()
                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                .collect()
        })
        .unwrap_or_default()
}

fn flag(params: &HashMap<String, String>, key: &str) -> bool {
    matches!(params.get(key).map(String::as_str), Some("1" | "true"))
}

pub async fn serve(native: Native, req: Request<Body>) -> Response {
    if !authorized(&req) {
        return json_response(401, json!({"error": "terminal token required"}));
    }
    let method = req.method().clone();
    let path = req.uri().path().to_owned();
    let params = query_map(req.uri().query().unwrap_or_default());
    match (method, path.as_str()) {
        (Method::GET, "/api/config/export") => {
            let result = crate::blocking::spawn(move || -> anyhow::Result<(u16, Value)> {
                let mut db = Db::connect(
                    &native.root.join("socket"),
                    &native.origin,
                    Some(native.settings.clone()),
                )?;
                db.exclusive(|db| export_bundle(db, &native.root, &native.settings, &params))
            })
            .await;
            match result {
                Ok(Ok((status, value))) => json_response(status, value),
                Ok(Err(e)) => {
                    eprintln!("config export: {e:#}");
                    json_response(500, json!({"error": "config export failed"}))
                }
                Err(_) => json_response(500, json!({"error": "config export failed"})),
            }
        }
        (Method::POST, "/api/config/import") => {
            let Ok(raw) = to_bytes(req.into_body(), MAX_IMPORT_BODY).await else {
                return json_response(413, json!({"error": "config bundle too large"}));
            };
            let Ok(bundle) = serde_json::from_slice::<Value>(&raw) else {
                return json_response(400, json!({"error": "invalid JSON"}));
            };
            let dry_run = flag(&params, "dryRun");
            let replace = flag(&params, "replace");
            let bot_filter = params
                .get("bot")
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty());
            let result = crate::blocking::spawn(move || -> anyhow::Result<(u16, Value)> {
                let mut db = Db::connect(
                    &native.root.join("socket"),
                    &native.origin,
                    Some(native.settings.clone()),
                )?;
                db.exclusive(|db| {
                    import_bundle(
                        db,
                        &native.root,
                        &native.settings,
                        &bundle,
                        dry_run,
                        replace,
                        bot_filter.as_deref(),
                    )
                })
            })
            .await;
            match result {
                Ok(Ok((status, value))) => {
                    if !dry_run && status == 200 {
                        crate::agent::slack::own::reconcile().await;
                    }
                    json_response(status, value)
                }
                Ok(Err(e)) => {
                    eprintln!("config import: {e:#}");
                    json_response(500, json!({"error": "config import failed"}))
                }
                Err(_) => json_response(500, json!({"error": "config import failed"})),
            }
        }
        _ => json_response(404, json!({"error": "not found"})),
    }
}

fn parse_scopes(raw: Option<&str>) -> Result<(bool, bool, bool), &'static str> {
    let Some(raw) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok((true, true, true));
    };
    let (mut s, mut r, mut b) = (false, false, false);
    for part in raw.split(',').map(str::trim).filter(|p| !p.is_empty()) {
        match part {
            "settings" => s = true,
            "rules" => r = true,
            "bots" => b = true,
            _ => return Err("scope must be a comma-separated list of settings, rules, bots"),
        }
    }
    if !(s || r || b) {
        return Err("scope must include at least one of settings, rules, bots");
    }
    Ok((s, r, b))
}

fn export_bundle(
    db: &mut Db,
    root: &Path,
    settings_path: &Path,
    params: &HashMap<String, String>,
) -> anyhow::Result<(u16, Value)> {
    let bot_target = params
        .get("bot")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    let (want_settings, want_rules, want_bots) = if bot_target.is_some() {
        (false, false, true)
    } else {
        match parse_scopes(params.get("scope").map(String::as_str)) {
            Ok(scopes) => scopes,
            Err(msg) => return Ok((400, json!({"error": msg}))),
        }
    };

    let mut out = Map::new();
    out.insert("version".into(), json!(FORMAT_VERSION));
    out.insert("exportedAt".into(), json!(chrono::Utc::now().to_rfc3339()));

    if want_settings {
        let raw = settings::read(settings_path);
        let mut portable = Map::new();
        for key in PORTABLE_SETTINGS {
            if let Some(value) = raw.get(*key) {
                portable.insert((*key).into(), value.clone());
            }
        }
        out.insert("settings".into(), Value::Object(portable));
    }

    if want_rules {
        let rows = db.query(
            "select name, definition from status_rules where not deleted order by sort_key, name, id",
            &[],
        )?;
        let exported: Vec<Value> = rows
            .into_iter()
            .map(|r| json!({"name": r["name"], "definition": r["definition"]}))
            .collect();
        out.insert("rules".into(), Value::Array(exported));
    }

    if want_bots {
        let all_bots = bots::list(db)?;
        let selected: Vec<bots::Bot> = match bot_target {
            Some(target) => {
                let found: Vec<_> = all_bots
                    .into_iter()
                    .filter(|b| b.id == target || b.name == target)
                    .collect();
                if found.is_empty() {
                    return Ok((404, json!({"error": "no such bot"})));
                }
                found
            }
            None => all_bots,
        };
        let projects = project_titles(db)?;
        let slack_configs = bot_slack_configs(db)?;
        let mut total_bytes = 0usize;
        let mut exported_bots = Vec::with_capacity(selected.len());
        for bot in selected {
            let mut item = Map::new();
            item.insert("name".into(), json!(bot.name));
            item.insert("provider".into(), json!(bot.provider.name()));
            item.insert("cwd".into(), json!(bot.cwd));
            item.insert("mode".into(), json!(bot.mode));
            item.insert("model".into(), json!(bot.model));
            item.insert("effort".into(), json!(bot.effort));
            if !bot.others.is_empty() {
                item.insert("agentDefaults".into(), bot.others_json());
            }
            item.insert("slack".into(), json!(bot.slack));
            item.insert("role".into(), json!(bot.role));
            item.insert("instructions".into(), json!(bot.instructions));
            item.insert("face".into(), json!(bot.face));
            item.insert("hue".into(), json!(bot.hue));
            item.insert("sandbox".into(), json!(bot.sandbox));
            if let Some(pid) = &bot.project
                && let Some(title) = projects.get(pid)
            {
                item.insert("projectName".into(), json!(title));
            }
            if let Some(slack_cfg) = slack_configs.get(&bot.id) {
                item.insert("slackConfig".into(), slack_cfg.clone());
            }
            let scheds = schedule::list(db, &bot.id)?;
            if !scheds.is_empty() {
                item.insert(
                    "schedules".into(),
                    Value::Array(
                        scheds
                            .into_iter()
                            .map(|s| {
                                json!({
                                    "name": s.name,
                                    "cron": s.cron,
                                    "prompt": s.prompt,
                                    "enabled": s.enabled,
                                })
                            })
                            .collect(),
                    ),
                );
            }
            let hooks = webhook::list(db, &bot.id)?;
            if !hooks.is_empty() {
                item.insert(
                    "webhooks".into(),
                    Value::Array(
                        hooks
                            .into_iter()
                            .map(|w| {
                                json!({
                                    "name": w.name,
                                    "provider": w.provider,
                                    "events": w.events,
                                    "authorFilter": w.author_filter,
                                    "branchFilter": w.branch_filter,
                                    "failingOnly": w.failing_only,
                                    "promptPrefix": w.prompt_prefix,
                                    "enabled": w.enabled,
                                })
                            })
                            .collect(),
                    ),
                );
            }
            if let Some((ct, bytes)) = bots::image(db, &bot.id)? {
                item.insert(
                    "avatar".into(),
                    json!({"contentType": ct, "base64": STANDARD.encode(&bytes)}),
                );
            }
            if bot.cwd.is_none() {
                let dir = bots::workspace(root, &bot.id);
                if dir.is_dir() {
                    let files = read_workspace(&dir, &mut total_bytes);
                    if !files.is_empty() {
                        item.insert("workspace".into(), json!(files));
                    }
                }
            }
            exported_bots.push(Value::Object(item));
        }
        out.insert("bots".into(), Value::Array(exported_bots));
    }

    Ok((200, Value::Object(out)))
}

fn bot_slack_configs(db: &mut Db) -> anyhow::Result<HashMap<String, Value>> {
    let mut out = HashMap::new();
    let app_rows = db.query(
        "select bot_id::text as bot_id, team_id, app_id from agent_bot_slack_app",
        &[],
    )?;
    for r in app_rows {
        if let (Some(bot_id), Some(team_id), Some(app_id)) = (
            r["bot_id"].as_str(),
            r["team_id"].as_str(),
            r["app_id"].as_str(),
        ) {
            out.insert(
                bot_id.to_owned(),
                json!({ "teamId": team_id, "appId": app_id }),
            );
        }
    }
    let connected = db.query(
        "select bot_id::text as bot_id, team_id, team_name, app_id, bot_user_id,
                bot_user_name, bot_id_slack, allowed, anyone
           from agent_bot_slack",
        &[],
    )?;
    for r in connected {
        let Some(bot_id) = r["bot_id"].as_str() else {
            continue;
        };
        let mut cfg = Map::new();
        for (src, dst) in [
            ("team_id", "teamId"),
            ("team_name", "teamName"),
            ("app_id", "appId"),
            ("bot_user_id", "botUserId"),
            ("bot_user_name", "botUserName"),
            ("bot_id_slack", "botSlackId"),
        ] {
            if let Some(val) = r[src].as_str().filter(|s| !s.is_empty()) {
                cfg.insert(dst.into(), json!(val));
            }
        }
        if !cfg.contains_key("appId")
            && let Some(app_id) = out
                .get(bot_id)
                .and_then(|v| v["appId"].as_str())
                .map(str::to_owned)
        {
            cfg.insert("appId".into(), json!(app_id));
        }
        let allowed: Vec<String> = r["allowed"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        cfg.insert("allowed".into(), json!(allowed));
        cfg.insert("anyone".into(), json!(r["anyone"] == true));
        out.insert(bot_id.to_owned(), Value::Object(cfg));
    }
    Ok(out)
}

fn project_titles(db: &mut Db) -> anyhow::Result<HashMap<String, String>> {
    let rows = db.query(
        "select id::text as id, title from pages where kind = 'project' and not deleted",
        &[],
    )?;
    Ok(rows
        .into_iter()
        .filter_map(|r| {
            Some((
                r["id"].as_str()?.to_owned(),
                r["title"].as_str()?.to_owned(),
            ))
        })
        .collect())
}

fn read_workspace(root: &Path, total: &mut usize) -> BTreeMap<String, Value> {
    let mut out = BTreeMap::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if meta.is_dir() {
                if !SKIP_DIRS.contains(&name) {
                    stack.push(path);
                }
                continue;
            }
            if !meta.is_file() {
                continue;
            }
            if out.len() >= MAX_WORKSPACE_FILES {
                break;
            }
            let Ok(size) = usize::try_from(meta.len()) else {
                continue;
            };
            if size > MAX_WORKSPACE_FILE || total.saturating_add(size) > MAX_WORKSPACE_TOTAL {
                continue;
            }
            let Ok(rel) = path.strip_prefix(root) else {
                continue;
            };
            let Some(rel_str) = rel.to_str() else {
                continue;
            };
            let key = rel_str.replace('\\', "/");
            let Ok(bytes) = fs::read(&path) else {
                continue;
            };
            *total = total.saturating_add(bytes.len());
            let entry_val = match String::from_utf8(bytes) {
                Ok(text) => json!({"text": text}),
                Err(err) => json!({"base64": STANDARD.encode(err.into_bytes())}),
            };
            out.insert(key, entry_val);
        }
    }
    out
}

fn validate_rel_path(rel: &str) -> Result<PathBuf, String> {
    if rel.is_empty() || rel.contains('\0') {
        return Err(format!("invalid workspace path: {rel:?}"));
    }
    let path = Path::new(rel);
    let mut clean = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Normal(part) => {
                if part == ".git" {
                    return Err(format!("workspace path cannot touch .git: {rel}"));
                }
                clean.push(part);
            }
            _ => return Err(format!("workspace path must be relative: {rel}")),
        }
    }
    if clean.as_os_str().is_empty() {
        return Err(format!("invalid workspace path: {rel:?}"));
    }
    Ok(clean)
}

struct PlannedWorkspace {
    files: Vec<(PathBuf, Vec<u8>)>,
}

struct PlannedSlack {
    team_id: Option<String>,
    team_name: Option<String>,
    app_id: Option<String>,
    bot_user_id: Option<String>,
    bot_user_name: Option<String>,
    bot_slack_id: Option<String>,
    allowed: Option<Vec<String>>,
    anyone: Option<bool>,
}

struct PlannedBot {
    name: String,
    existing_id: Option<String>,
    body: Value,
    avatar: Option<(String, Vec<u8>)>,
    workspace: Option<PlannedWorkspace>,
    slack: Option<PlannedSlack>,
    schedules: Vec<Value>,
    webhooks: Vec<Value>,
}

fn parse_slack_config(raw: &Value) -> Result<PlannedSlack, String> {
    let Some(map) = raw.as_object() else {
        return Err("slackConfig must be an object".into());
    };
    let text = |k: &str| {
        map.get(k)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    };
    let allowed = match map.get("allowed") {
        None | Some(Value::Null) => None,
        Some(Value::Array(items)) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
                    return Err("slackConfig.allowed entries must be non-empty strings".into());
                };
                out.push(s.to_owned());
            }
            Some(out)
        }
        Some(_) => return Err("slackConfig.allowed must be an array of strings".into()),
    };
    let anyone = match map.get("anyone") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => return Err("slackConfig.anyone must be true or false".into()),
    };
    Ok(PlannedSlack {
        team_id: text("teamId"),
        team_name: text("teamName"),
        app_id: text("appId"),
        bot_user_id: text("botUserId"),
        bot_user_name: text("botUserName"),
        bot_slack_id: text("botSlackId"),
        allowed,
        anyone,
    })
}

fn parse_workspace(raw: &Value, total: &mut usize) -> Result<PlannedWorkspace, String> {
    let Some(map) = raw.as_object() else {
        return Err("workspace must be an object".into());
    };
    if map.len() > MAX_WORKSPACE_FILES {
        return Err(format!("workspace exceeds {MAX_WORKSPACE_FILES} files"));
    }
    let mut files = Vec::with_capacity(map.len());
    for (rel, spec) in map {
        let clean = validate_rel_path(rel)?;
        let bytes = if let Some(text) = spec["text"].as_str() {
            text.as_bytes().to_vec()
        } else if let Some(b64) = spec["base64"].as_str() {
            STANDARD
                .decode(b64)
                .map_err(|_| format!("invalid base64 in workspace file {rel}"))?
        } else {
            return Err(format!("workspace file {rel} must have text or base64"));
        };
        if bytes.len() > MAX_WORKSPACE_FILE {
            return Err(format!("workspace file {rel} exceeds 2 MiB"));
        }
        *total = total.saturating_add(bytes.len());
        if *total > MAX_WORKSPACE_TOTAL {
            return Err("workspace files exceed 16 MiB total".into());
        }
        files.push((clean, bytes));
    }
    Ok(PlannedWorkspace { files })
}

fn parse_avatar(raw: &Value) -> Result<(String, Vec<u8>), String> {
    let ct = raw["contentType"]
        .as_str()
        .filter(|c| matches!(*c, "image/png" | "image/jpeg" | "image/webp"))
        .ok_or_else(|| {
            "avatar contentType must be image/png, image/jpeg, or image/webp".to_owned()
        })?;
    let b64 = raw["base64"]
        .as_str()
        .ok_or_else(|| "avatar base64 missing".to_owned())?;
    let bytes = STANDARD
        .decode(b64)
        .map_err(|_| "avatar has invalid base64".to_owned())?;
    if bytes.is_empty() || bytes.len() > bots::MAX_IMAGE {
        return Err("avatar exceeds 256 KiB".into());
    }
    Ok((ct.to_owned(), bytes))
}

fn import_bundle(
    db: &mut Db,
    root: &Path,
    settings_path: &Path,
    bundle: &Value,
    dry_run: bool,
    replace: bool,
    bot_filter: Option<&str>,
) -> anyhow::Result<(u16, Value)> {
    let Some(obj) = bundle.as_object() else {
        return Ok((400, json!({"error": "config bundle must be a JSON object"})));
    };
    if obj.get("version").and_then(Value::as_u64) != Some(FORMAT_VERSION) {
        return Ok((
            400,
            json!({"error": format!("unsupported config version (expected {FORMAT_VERSION})")}),
        ));
    }

    let mut warnings: Vec<String> = Vec::new();
    let mut settings_updated: Vec<String> = Vec::new();
    let mut rules_created: Vec<String> = Vec::new();
    let mut rules_updated: Vec<String> = Vec::new();
    let mut bots_created: Vec<String> = Vec::new();
    let mut bots_updated: Vec<String> = Vec::new();
    let mut workspace_files = 0usize;

    // 1. Settings (skipped when importing a single named bot)
    if bot_filter.is_none()
        && let Some(raw_settings) = obj.get("settings")
    {
        let Some(map) = raw_settings.as_object() else {
            return Ok((400, json!({"error": "settings must be an object"})));
        };
        let mut explore_patch = Map::new();
        let mut direct_patch = Map::new();
        for (k, v) in map {
            if !PORTABLE_SETTINGS.contains(&k.as_str()) {
                continue;
            }
            match k.as_str() {
                // never wipe an existing hubApiToken when importing an empty hubApi
                "hubApi" => {
                    if v.as_str().is_some_and(|s| !s.trim().is_empty()) {
                        explore_patch.insert(k.clone(), v.clone());
                        settings_updated.push(k.clone());
                    }
                }
                "reportPaths"
                | "ignorePaths"
                | "starredPaths"
                | "htmlFilter"
                | "authorName"
                | "authorAvatar"
                | "agentPresence"
                | "terminalLimit"
                | "autoSuspendMinutes"
                | "relayWake"
                | "agySandboxSkipPermissions"
                | "remoteControl"
                | "boardViews"
                | "embedHosts"
                | "artifactHosts" => {
                    explore_patch.insert(k.clone(), v.clone());
                    settings_updated.push(k.clone());
                }
                "linkBase" | "usageCommand" if v.is_string() => {
                    direct_patch.insert(k.clone(), v.clone());
                    settings_updated.push(k.clone());
                }
                "managedRelay" if v.is_boolean() => {
                    direct_patch.insert(k.clone(), v.clone());
                    settings_updated.push(k.clone());
                }
                "claudeAccounts" | "plugins" if v.is_object() => {
                    direct_patch.insert(k.clone(), v.clone());
                    settings_updated.push(k.clone());
                }
                _ => {}
            }
        }
        if !dry_run {
            if !explore_patch.is_empty() {
                settings::save_explore(settings_path, &Value::Object(explore_patch))?;
                crate::files::invalidate(settings_path);
            }
            if !direct_patch.is_empty() {
                settings::update(settings_path, |s| {
                    if let Some(target) = s.as_object_mut() {
                        for (k, v) in direct_patch {
                            target.insert(k, v);
                        }
                    }
                    Ok(())
                })?;
            }
        }
    }

    // 2. Rules (skipped when importing a single named bot)
    if bot_filter.is_none()
        && let Some(raw_rules) = obj.get("rules")
    {
        let Some(entries) = raw_rules.as_array() else {
            return Ok((400, json!({"error": "rules must be an array"})));
        };
        let existing: HashMap<String, String> = db
            .query(
                "select id::text as id, name from status_rules where not deleted",
                &[],
            )?
            .into_iter()
            .filter_map(|r| Some((r["name"].as_str()?.to_owned(), r["id"].as_str()?.to_owned())))
            .collect();
        let mut planned_rules = Vec::with_capacity(entries.len());
        for entry in entries {
            let Some(name) = entry["name"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return Ok((400, json!({"error": "each rule must have a name"})));
            };
            let Some(def) = entry["definition"].as_object() else {
                return Ok((
                    400,
                    json!({"error": format!("rule {name}: definition must be an object")}),
                ));
            };
            let mut body = def.clone();
            body.insert("name".into(), json!(name));
            let existing_id = existing.get(name).cloned();
            if let Some(id) = &existing_id {
                body.insert("id".into(), json!(id));
            }
            if let Err(err) = rules::validate(&Value::Object(def.clone())) {
                return Ok((400, json!({"error": format!("rule {name}: {err}")})));
            }
            planned_rules.push((name.to_owned(), existing_id.is_some(), Value::Object(body)));
        }
        for (name, existed, body) in planned_rules {
            if !dry_run {
                let (status, res) = rules::save(db, &body)?;
                if status != 200 {
                    return Ok((status, res));
                }
            }
            if existed {
                rules_updated.push(name);
            } else {
                rules_created.push(name);
            }
        }
    }

    // 3. Bots
    if let Some(raw_bots) = obj.get("bots") {
        let Some(entries) = raw_bots.as_array() else {
            return Ok((400, json!({"error": "bots must be an array"})));
        };
        let filtered: Vec<&Value> = match bot_filter {
            Some(target) => {
                let matched: Vec<_> = entries
                    .iter()
                    .filter(|b| b["name"].as_str() == Some(target))
                    .collect();
                if matched.is_empty() {
                    return Ok((
                        404,
                        json!({"error": format!("bot {target:?} not found in bundle")}),
                    ));
                }
                matched
            }
            None => entries.iter().collect(),
        };

        let existing_bots: HashMap<String, String> = bots::list(db)?
            .into_iter()
            .map(|b| (b.name, b.id))
            .collect();
        let projects_by_title: HashMap<String, String> = project_titles(db)?
            .into_iter()
            .map(|(id, title)| (title.to_lowercase(), id))
            .collect();

        let mut total_workspace_bytes = 0usize;
        let mut planned = Vec::with_capacity(filtered.len());
        let mut seen_names = HashSet::new();
        for entry in filtered {
            let Some(name) = entry["name"].as_str().filter(|n| bots::valid_name(n)) else {
                return Ok((
                    400,
                    json!({"error": "each bot must have a valid slug name"}),
                ));
            };
            if !seen_names.insert(name.to_owned()) {
                return Ok((
                    400,
                    json!({"error": format!("duplicate bot {name} in bundle")}),
                ));
            }
            let provider_name = entry["provider"].as_str().unwrap_or("claude");
            let Some(provider) = bots::provider(provider_name) else {
                return Ok((
                    400,
                    json!({"error": format!("bot {name}: unknown provider {provider_name}")}),
                ));
            };
            let mut cwd = entry["cwd"]
                .as_str()
                .filter(|c| !c.is_empty())
                .map(str::to_owned);
            if let Some(dir) = &cwd {
                let p = Path::new(dir);
                if !p.is_absolute() || !p.is_dir() {
                    warnings.push(format!(
                        "bot {name}: folder {dir} does not exist on this machine, using own workspace"
                    ));
                    cwd = None;
                }
            }
            let project_id = if let Some(title) = entry["projectName"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if let Some(id) = projects_by_title.get(&title.to_lowercase()) {
                    Some(id.clone())
                } else {
                    warnings.push(format!(
                        "bot {name}: project {title:?} not found, leaving unassigned"
                    ));
                    None
                }
            } else {
                None
            };
            let mut sandbox = entry["sandbox"] == true;
            if sandbox {
                let cwd_path = cwd.as_deref().map(Path::new);
                if let Err(reason) = crate::agent::sandbox::fits(root, provider, cwd_path) {
                    warnings.push(format!("bot {name}: sandbox disabled on import ({reason})"));
                    sandbox = false;
                }
            }
            let avatar = match entry.get("avatar") {
                None | Some(Value::Null) => None,
                Some(raw) => match parse_avatar(raw) {
                    Ok(img) => Some(img),
                    Err(e) => return Ok((400, json!({"error": format!("bot {name}: {e}")}))),
                },
            };
            let workspace = match entry.get("workspace") {
                None | Some(Value::Null) => None,
                Some(raw) => match parse_workspace(raw, &mut total_workspace_bytes) {
                    Ok(ws) => Some(ws),
                    Err(e) => return Ok((400, json!({"error": format!("bot {name}: {e}")}))),
                },
            };
            let slack = match entry.get("slackConfig") {
                None | Some(Value::Null) => None,
                Some(raw) => match parse_slack_config(raw) {
                    Ok(cfg) => Some(cfg),
                    Err(e) => return Ok((400, json!({"error": format!("bot {name}: {e}")}))),
                },
            };
            let schedules = match entry.get("schedules") {
                None | Some(Value::Null) => Vec::new(),
                Some(Value::Array(list)) => list.clone(),
                Some(_) => {
                    return Ok((
                        400,
                        json!({"error": format!("bot {name}: schedules must be an array")}),
                    ));
                }
            };
            let webhooks = match entry.get("webhooks") {
                None | Some(Value::Null) => Vec::new(),
                Some(Value::Array(list)) => list.clone(),
                Some(_) => {
                    return Ok((
                        400,
                        json!({"error": format!("bot {name}: webhooks must be an array")}),
                    ));
                }
            };
            let mut body = Map::new();
            body.insert("name".into(), json!(name));
            body.insert("provider".into(), json!(provider.name()));
            body.insert("cwd".into(), json!(cwd.as_deref().unwrap_or("")));
            if let Some(m) = entry.get("mode") {
                body.insert("mode".into(), m.clone());
            }
            if let Some(m) = entry.get("model") {
                body.insert("model".into(), m.clone());
            }
            if let Some(e) = entry.get("effort") {
                body.insert("effort".into(), e.clone());
            }
            if let Some(d) = entry.get("agentDefaults") {
                body.insert("agentDefaults".into(), d.clone());
            }
            if let Some(s) = entry.get("slack") {
                body.insert("slack".into(), s.clone());
            }
            if let Some(r) = entry.get("role") {
                body.insert("role".into(), r.clone());
            }
            if let Some(i) = entry.get("instructions") {
                body.insert("instructions".into(), i.clone());
            }
            if let Some(f) = entry.get("face") {
                body.insert("face".into(), f.clone());
            }
            if let Some(h) = entry.get("hue") {
                body.insert("hue".into(), h.clone());
            }
            body.insert("sandbox".into(), json!(sandbox));
            body.insert("project".into(), json!(project_id));

            planned.push(PlannedBot {
                name: name.to_owned(),
                existing_id: existing_bots.get(name).cloned(),
                body: Value::Object(body),
                avatar,
                workspace,
                slack,
                schedules,
                webhooks,
            });
        }

        for item in planned {
            let existed = item.existing_id.is_some();
            if let Some(ws) = &item.workspace {
                workspace_files += ws.files.len();
            }
            if !dry_run {
                let saved = match bots::upsert(db, root, item.existing_id.as_deref(), &item.body) {
                    Ok(bot) => bot,
                    Err(bots::Refused::Invalid(e)) => {
                        return Ok((400, json!({"error": format!("bot {}: {e}", item.name)})));
                    }
                    Err(bots::Refused::Missing) => {
                        return Ok((404, json!({"error": format!("bot {} missing", item.name)})));
                    }
                    Err(bots::Refused::Db(e)) => return Err(e),
                };
                if let Some((ct, bytes)) = item.avatar {
                    bots::set_image(db, &saved.id, &ct, &bytes)?;
                }
                if saved.cwd.is_none()
                    && let Some(ws) = item.workspace
                {
                    write_workspace(&bots::workspace(root, &saved.id), &ws, replace)?;
                }
                if let Some(slack) = &item.slack {
                    apply_slack_config(db, root, &saved, slack, &mut warnings)?;
                }
                if !item.schedules.is_empty() {
                    let existing_scheds: HashMap<String, String> = schedule::list(db, &saved.id)?
                        .into_iter()
                        .map(|s| (s.name, s.id))
                        .collect();
                    for s in &item.schedules {
                        let sname = s["name"].as_str().unwrap_or_default();
                        let sid = existing_scheds.get(sname).map(String::as_str);
                        if let Err(bots::Refused::Invalid(e)) =
                            schedule::upsert(db, &saved.id, sid, s)
                        {
                            return Ok((
                                400,
                                json!({"error": format!("bot {} schedule: {e}", item.name)}),
                            ));
                        }
                    }
                }
                if !item.webhooks.is_empty() {
                    let existing_hooks: HashMap<String, String> = webhook::list(db, &saved.id)?
                        .into_iter()
                        .map(|w| (w.name, w.id))
                        .collect();
                    for w in &item.webhooks {
                        let wname = w["name"].as_str().unwrap_or_default();
                        let wid = existing_hooks.get(wname).map(String::as_str);
                        if let Err(bots::Refused::Invalid(e)) =
                            webhook::upsert(db, root, &saved.id, wid, w)
                        {
                            return Ok((
                                400,
                                json!({"error": format!("bot {} webhook: {e}", item.name)}),
                            ));
                        }
                    }
                }
            }
            if existed {
                bots_updated.push(item.name);
            } else {
                bots_created.push(item.name);
            }
        }
    }

    Ok((
        200,
        json!({
            "dryRun": dry_run,
            "settings": { "updated": settings_updated },
            "rules": { "created": rules_created, "updated": rules_updated },
            "bots": {
                "created": bots_created,
                "updated": bots_updated,
                "workspaceFiles": workspace_files,
            },
            "warnings": warnings,
        }),
    ))
}

fn apply_slack_config(
    db: &mut Db,
    root: &Path,
    bot: &bots::Bot,
    slack: &PlannedSlack,
    warnings: &mut Vec<String>,
) -> anyhow::Result<()> {
    if let (Some(team_id), Some(app_id)) = (&slack.team_id, &slack.app_id) {
        db.query(
            "insert into agent_bot_slack_app (bot_id, team_id, app_id)
             values ($1::uuid, $2, $3)
             on conflict (bot_id) do update set team_id = excluded.team_id, app_id = excluded.app_id",
            &[json!(bot.id), json!(team_id), json!(app_id)],
        )?;
    }
    let connected = db.query(
        "select 1 from agent_bot_slack where bot_id = $1::uuid",
        &[json!(bot.id)],
    )?;
    if !connected.is_empty() {
        if let (Some(allowed), Some(anyone)) = (&slack.allowed, slack.anyone) {
            db.query(
                "update agent_bot_slack set allowed = $2::jsonb, anyone = $3 where bot_id = $1::uuid",
                &[json!(bot.id), json!(json!(allowed).to_string()), json!(anyone)],
            )?;
        }
        return Ok(());
    }
    let has_tokens = crate::secrets::bot_slack_tokens(root, &bot.name, &bot.id).is_some();
    if has_tokens
        && let (
            Some(team_id),
            Some(team_name),
            Some(bot_user_id),
            Some(bot_user_name),
            Some(bot_slack_id),
        ) = (
            &slack.team_id,
            &slack.team_name,
            &slack.bot_user_id,
            &slack.bot_user_name,
            &slack.bot_slack_id,
        )
    {
        let allowed = slack.allowed.as_deref().unwrap_or(&[]);
        let anyone = slack.anyone.unwrap_or(false);
        db.query(
            "insert into agent_bot_slack (bot_id, team_id, team_name, app_id, bot_user_id,
                                          bot_user_name, bot_id_slack, app_token, bot_token,
                                          allowed, anyone)
             values ($1::uuid, $2, $3, $4, $5, $6, $7, '', '', $8::jsonb, $9)
             on conflict (bot_id) do update set team_id = excluded.team_id,
               team_name = excluded.team_name, app_id = excluded.app_id,
               bot_user_id = excluded.bot_user_id, bot_user_name = excluded.bot_user_name,
               bot_id_slack = excluded.bot_id_slack,
               allowed = excluded.allowed, anyone = excluded.anyone",
            &[
                json!(bot.id),
                json!(team_id),
                json!(team_name),
                json!(slack.app_id),
                json!(bot_user_id),
                json!(bot_user_name),
                json!(bot_slack_id),
                json!(json!(allowed).to_string()),
                json!(anyone),
            ],
        )?;
        return Ok(());
    }
    let app_note = slack
        .app_id
        .as_deref()
        .map(|a| format!(" ({a})"))
        .unwrap_or_default();
    warnings.push(format!(
        "bot {}: Slack app{app_note} imported without tokens — connect tokens in Bot › Wiring or run tramecli bot slack {}",
        bot.name, bot.name
    ));
    Ok(())
}

fn write_workspace(dir: &Path, ws: &PlannedWorkspace, replace: bool) -> anyhow::Result<()> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)?;
    if replace {
        let keep: HashSet<PathBuf> = ws.files.iter().map(|(p, _)| p.clone()).collect();
        prune_workspace(dir, dir, &keep)?;
    }
    for (rel, bytes) in &ws.files {
        let dest = dir.join(rel);
        if let Some(parent) = dest.parent() {
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(parent)?;
        }
        fs::write(&dest, bytes)?;
    }
    Ok(())
}

fn prune_workspace(root: &Path, dir: &Path, keep: &HashSet<PathBuf>) -> anyhow::Result<()> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if meta.is_dir() && !meta.file_type().is_symlink() {
            if name == ".git" {
                continue;
            }
            prune_workspace(root, &path, keep)?;
            let _ = fs::remove_dir(&path);
        } else if let Ok(rel) = path.strip_prefix(root)
            && !keep.contains(rel)
        {
            let _ = fs::remove_file(&path);
        }
    }
    Ok(())
}
