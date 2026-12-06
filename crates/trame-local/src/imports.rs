use crate::{db::Db, sessions, settings};
use anyhow::{Context, Result};
use chrono::{DateTime, Local, NaiveDate, NaiveDateTime, SecondsFormat, TimeZone, Utc};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

pub mod history;
pub mod transcript;

pub(crate) fn transcript_dir(db: &Db, key: &str, fallback: &str) -> Result<PathBuf> {
    let scratch = crate::isolated_mode() || crate::scratch_path(db.settings_path()?).is_ok();
    // the demo never lists the user's real transcripts
    let demo = crate::demo::active();
    let default = if scratch || demo {
        db.settings_path()?
            .parent()
            .context("settings parent missing")?
            .join(fallback)
    } else {
        let home = PathBuf::from(std::env::var_os("HOME").context("HOME unavailable")?);
        home.join(match key {
            "TRACKER_CLAUDE_DIR" => ".claude/projects",
            "TRACKER_VIBE_DIR" => ".vibe/logs/session",
            _ => ".codex/sessions",
        })
    };
    let path = if demo {
        default
    } else {
        std::env::var_os(key).map(PathBuf::from).unwrap_or(default)
    };
    if scratch {
        crate::scratch_path(&path)?;
    }
    Ok(path)
}
/// Every Claude account's `projects` dir, each with the config dir its sessions resume with (none for the default).
pub(crate) fn claude_dirs(db: &Db) -> Result<Vec<(PathBuf, Option<PathBuf>)>> {
    let single = std::env::var_os("TRACKER_CLAUDE_DIR").is_some()
        || crate::isolated_mode()
        || crate::scratch_path(db.settings_path()?).is_ok()
        || crate::demo::active();
    if single {
        return Ok(vec![(
            transcript_dir(db, "TRACKER_CLAUDE_DIR", "claude-projects")?,
            None,
        )]);
    }
    Ok(crate::claude_accounts::all()
        .into_iter()
        .map(|a| {
            let config = a.config_dir().map(Path::to_path_buf);
            (a.dir.join("projects"), config)
        })
        .collect())
}
fn valid_uuid(id: &str) -> bool {
    id.len() == 36 && uuid::Uuid::parse_str(id).is_ok()
}
#[allow(
    clippy::cast_possible_truncation,
    reason = "values fit by construction (timestamps, ids, pids, JS-number parity)"
)]
fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
#[allow(
    clippy::cast_possible_truncation,
    reason = "values fit by construction (timestamps, ids, pids, JS-number parity)"
)]
fn modified_ms(path: &Path) -> Result<i64> {
    Ok(fs::metadata(path)?
        .modified()?
        .duration_since(UNIX_EPOCH)?
        .as_millis() as i64)
}
fn timestamp_ms(value: &Value, fallback: i64) -> i64 {
    value
        .as_str()
        .and_then(|s| {
            DateTime::parse_from_rfc3339(s)
                .or_else(|_| DateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%S%.f%z"))
                .ok()
                .map(|v| v.timestamp_millis())
                .or_else(|| {
                    NaiveDate::parse_from_str(s, "%Y-%m-%d")
                        .ok()?
                        .and_hms_opt(0, 0, 0)
                        .map(|v| v.and_utc().timestamp_millis())
                })
                .or_else(|| {
                    [
                        "%Y-%m-%dT%H:%M:%S%.f",
                        "%Y-%m-%dT%H:%M",
                        "%Y-%m-%d %H:%M:%S%.f",
                    ]
                    .iter()
                    .find_map(|format| NaiveDateTime::parse_from_str(s, format).ok())
                    .and_then(|v| Local.from_local_datetime(&v).earliest())
                    .map(|v| v.timestamp_millis())
                })
        })
        .unwrap_or(fallback)
}
fn iso(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .unwrap_or_else(Utc::now)
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}
fn cut(text: &str, n: usize) -> String {
    if text.encode_utf16().count() <= n {
        return text.to_owned();
    }
    let mut out = String::new();
    let mut units = 0;
    for ch in text.chars() {
        if units + ch.len_utf16() >= n {
            break;
        }
        out.push(ch);
        units += ch.len_utf16();
    }
    out.push('…');
    out
}
fn repo_name(path: &str) -> &str {
    path.split('/')
        .rfind(|s| !s.is_empty())
        .unwrap_or("unknown")
}
fn client_for(path: &str) -> String {
    sessions::client_for(path, &sessions::tracker_clients())
}
/// The `source:id` keys of the transcripts hidden from import (`sessionIgnored`) or starred (`sessionStarred`).
struct Flags {
    ignored: HashSet<String>,
    starred: HashSet<String>,
}
fn flags(db: &Db) -> Result<Flags> {
    Ok(Flags {
        ignored: flagged(db, "sessionIgnored")?,
        starred: flagged(db, "sessionStarred")?,
    })
}
fn flagged(db: &Db, setting: &str) -> Result<HashSet<String>> {
    Ok(settings::read(db.settings_path()?)[setting]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default())
}
fn make_item(
    source: &str,
    id: &str,
    cwd: &str,
    branch: &Value,
    topic: Option<&str>,
    last: i64,
    flags: &Flags,
    now: i64,
) -> Value {
    let key = format!("{source}:{id}");
    json!({"source":source,"claudeId":id,"title":format!("{} — {}",repo_name(cwd),topic.map(|s|cut(s,80)).unwrap_or_else(||"untitled session".into())),"repoPath":cwd,"branch":branch,"lastActive":iso(last),"suggestedStatus":if last>now-48*3_600_000{"active"}else{"paused"},"suggestedClient":client_for(cwd),"suggestedProject":repo_name(cwd),"alreadyImported":false,"ignored":flags.ignored.contains(&key),"starred":flags.starred.contains(&key)})
}
fn codex_files(dir: &Path, depth: u8, out: &mut Vec<PathBuf>) {
    if depth > 4 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            codex_files(&path, depth + 1, out);
        } else if path.extension().is_some_and(|e| e == "jsonl") {
            out.push(path);
        }
    }
}
/// The transcript file of a Claude or Codex session on this machine.
pub(crate) fn transcript_path(db: &Db, source: &str, id: &str) -> Result<Option<PathBuf>> {
    if !valid_uuid(id) {
        return Ok(None);
    }
    if source == "codex" {
        let dir = transcript_dir(db, "TRACKER_CODEX_DIR", "codex-sessions")?;
        let mut files = Vec::new();
        codex_files(&dir, 0, &mut files);
        return Ok(files.into_iter().find(|path| {
            path.file_name()
                .and_then(|v| v.to_str())
                .is_some_and(|name| name.ends_with(&format!("{id}.jsonl")))
        }));
    }
    if source == "claude" {
        let name = format!("{id}.jsonl");
        return Ok(claude_dirs(db)?.into_iter().find_map(|(dir, _)| {
            fs::read_dir(dir)
                .ok()?
                .flatten()
                .map(|project| project.path().join(&name))
                .find(|path| path.is_file())
        }));
    }
    Ok(None)
}
pub fn transcript_is_local(db: &Db, source: &str, id: &str) -> Result<bool> {
    Ok(transcript_path(db, source, id)?.is_some())
}
const TAIL_TURNS: usize = 4;
/// Where a session left off: the last steps of its conversation, or None when its transcript is not here.
fn tail(db: &Db, source: &str, id: &str) -> Result<Option<Value>> {
    let Some(path) = transcript_path(db, source, id)? else {
        return Ok(None);
    };
    // big tool outputs crowd a session's end: read far enough back to find what was said
    let tail = transcript::read_tail(&path, 4 << 20)?;
    Ok(Some(transcript::conversation_tail(
        &tail,
        source == "codex",
        TAIL_TURNS,
    )))
}
#[allow(
    clippy::cast_possible_truncation,
    reason = "values fit by construction (timestamps, ids, pids, JS-number parity)"
)]
fn scan(db: &mut Db, days: f64) -> Result<Value> {
    let claude_dirs = claude_dirs(db)?;
    let codex_dir = transcript_dir(db, "TRACKER_CODEX_DIR", "codex-sessions")?;
    let now = now_ms();
    let cutoff = now - (days * 86_400_000.0) as i64;
    let flags = flags(db)?;
    // a starred session stays listed however long ago it ran
    let kept = |source: &str, id: Option<&str>, at: i64| {
        at >= cutoff || id.is_some_and(|id| flags.starred.contains(&format!("{source}:{id}")))
    };
    let mut found = Vec::new();
    let mut files = Vec::new();
    codex_files(&codex_dir, 0, &mut files);
    for path in files {
        let Ok(mtime) = modified_ms(&path) else {
            continue;
        };
        let Some(filename) = path.file_stem().and_then(|n| n.to_str()) else {
            continue;
        };
        let fallback = filename
            .get(filename.len().saturating_sub(36)..)
            .filter(|s| valid_uuid(s));
        if !kept("codex", fallback, mtime) {
            continue;
        }
        let Ok((head, tail)) = transcript::read_chunks(&path) else {
            continue;
        };
        let meta = transcript::codex_meta(&head, &tail);
        let id = meta["id"].as_str().or(fallback);
        let Some(id) = id.filter(|id| valid_uuid(id)) else {
            continue;
        };
        let Some(cwd) = meta["cwd"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        if meta["subagent"] == true || meta["hasActivity"] != true {
            continue;
        }
        let last = timestamp_ms(&meta["lastTs"], mtime);
        if !kept("codex", Some(id), last) {
            continue;
        }
        let mut item = make_item(
            "codex",
            id,
            cwd,
            &meta["branch"],
            meta["firstPrompt"].as_str(),
            last,
            &flags,
            now,
        );
        item["ended"] = transcript::ending(&tail, true);
        found.push(item);
    }
    // a session still running elsewhere is attached to (background) rather than resumed
    let live = crate::pty::live_claude_sessions();
    for (claude_dir, account) in &claude_dirs {
        let Ok(projects) = fs::read_dir(claude_dir) else {
            continue;
        };
        for project in projects.flatten() {
            let name = project.file_name().to_string_lossy().into_owned();
            if !project.path().is_dir() || name.starts_with("-tmp-") {
                continue;
            }
            let Ok(entries) = fs::read_dir(project.path()) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if !path.is_file() || path.extension().is_none_or(|e| e != "jsonl") {
                    continue;
                }
                let Some(id) = path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .filter(|s| valid_uuid(s))
                else {
                    continue;
                };
                let Ok(mtime) = modified_ms(&path) else {
                    continue;
                };
                if !kept("claude", Some(id), mtime) {
                    continue;
                }
                let Ok((head, tail)) = transcript::read_chunks(&path) else {
                    continue;
                };
                let meta = transcript::claude_meta(&head, &tail);
                if meta["hasActivity"] != true {
                    continue;
                }
                let last = timestamp_ms(&meta["lastTs"], mtime);
                if !kept("claude", Some(id), last) {
                    continue;
                }
                let cwd = meta["cwd"]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| name.replace('-', "/"));
                // a /rename name first, then Claude's own title
                let topic = meta["name"]
                    .as_str()
                    .or_else(|| meta["aiTitle"].as_str())
                    .or_else(|| meta["firstPrompt"].as_str())
                    .or_else(|| meta["lastPrompt"].as_str());
                let mut item = make_item(
                    "claude",
                    id,
                    &cwd,
                    &meta["branch"],
                    topic,
                    last,
                    &flags,
                    now,
                );
                item["ended"] = transcript::ending(&tail, false);
                // the config dir `claude --resume` needs, for an account other than the default
                if let Some(account) = account {
                    item["account"] = json!(account);
                }
                if let Some(live) = live.get(id) {
                    item["live"] = live.clone();
                }
                found.push(item);
            }
        }
    }
    if !found.is_empty() {
        let ids: Vec<Value> = found.iter().map(|s| s["claudeId"].clone()).collect();
        let existing=db.query("select id, claude_id from sessions where id = any($1::uuid[]) or claude_id = any($1::uuid[])",&[json!(ids)])?;
        let existing: HashSet<String> = existing
            .iter()
            .flat_map(|s| {
                [
                    s["id"].as_str(),
                    s["claude_id"].as_str().or(s["id"].as_str()),
                ]
            })
            .flatten()
            .map(str::to_owned)
            .collect();
        for item in &mut found {
            item["alreadyImported"] =
                json!(existing.contains(item["claudeId"].as_str().unwrap_or("")));
        }
    }
    let mut groups: HashMap<String, Vec<Value>> = HashMap::new();
    let mut group_order = Vec::new();
    for item in found.iter().cloned() {
        let path = item["repoPath"].as_str().unwrap_or("").to_owned();
        if !groups.contains_key(&path) {
            group_order.push(path.clone());
        }
        groups.entry(path).or_default().push(item);
    }
    let mut groups: Vec<Value> = group_order
        .into_iter()
        .map(|path| {
            let mut sessions = groups.remove(&path).unwrap_or_default();
            sessions.sort_by(|a, b| b["lastActive"].as_str().cmp(&a["lastActive"].as_str()));
            json!({"repoPath":path,"repoName":repo_name(&path),"suggestedClient":client_for(&path),"sessions":sessions})
        })
        .collect();
    groups.sort_by(|a, b| {
        b["sessions"][0]["lastActive"]
            .as_str()
            .cmp(&a["sessions"][0]["lastActive"].as_str())
    });
    Ok(
        json!({"groups":groups,"total":found.len(),"dir":claude_dirs.iter().map(|(d, _)| d.display().to_string()).chain([codex_dir.display().to_string()]).collect::<Vec<_>>().join(" + "),"node":db.origin}),
    )
}
/// Adds or removes the transcript's `source:id` key in a settings list; `field` names the body's boolean.
fn set_flag(db: &mut Db, body: &Value, setting: &str, field: &str) -> Result<Value> {
    let source = if body["source"] == "codex" {
        "codex"
    } else {
        "claude"
    };
    let id = trame_core::js_string(&body["claudeId"]);
    let value = trame_core::truthy(&body[field]);
    let key = format!("{source}:{id}");
    settings::update(db.settings_path()?, |settings| {
        let mut ids: Vec<String> = settings[setting]
            .as_array()
            .map(|v| v.iter().map(trame_core::js_string).collect())
            .unwrap_or_default();
        ids.retain(|s| s != &key);
        if value {
            ids.push(key);
        }
        settings[setting] = json!(ids);
        Ok(())
    })?;
    Ok(json!({ field: value }))
}
fn import(db: &mut Db, body: &Value) -> Result<Value> {
    let items = body["items"].as_array().cloned().unwrap_or_default();
    let (mut imported, mut skipped, mut ids) = (0, 0, Vec::new());
    for item in items {
        let Some(id) = item["claudeId"].as_str().filter(|s| valid_uuid(s)) else {
            skipped += 1;
            continue;
        };
        if !trame_core::truthy(&item["title"]) {
            skipped += 1;
            continue;
        }
        if !db
            .query(
                "select 1 from sessions where id=$1 or claude_id=$1",
                &[json!(id)],
            )?
            .is_empty()
        {
            skipped += 1;
            continue;
        }
        let source = item["source"].as_str().unwrap_or("claude");
        let mut card = json!({"id":id,"title":item["title"],"status":if item["status"]=="paused"{"paused"}else{"active"},"repo_path":item["repoPath"],"branch":item["branch"],"agent":source,"agent_id":id});
        if let Some(client) = item["client"].as_str().filter(|s| !s.is_empty()) {
            card["client"] = json!(client);
        }
        if let Some(project) = item["project"].as_str().filter(|s| !s.is_empty()) {
            card["page"] = json!(project);
        }
        sessions::upsert(db, &card, None)?;
        let label = if source == "codex" {
            "Codex"
        } else {
            "Claude Code"
        };
        sessions::add_event(
            db,
            id,
            &format!("Imported from {label} · {}", db.origin),
            "import",
            &json!({"agent":source}),
        )?;
        db.query(
            "update sessions set last_touched=$2 where id=$1",
            &[json!(id), item["lastActive"].clone()],
        )?;
        imported += 1;
        ids.push(id.to_owned());
    }
    Ok(json!({"imported":imported,"skipped":skipped,"ids":ids}))
}

pub fn owns(_method: &str, path: &str) -> bool {
    matches!(
        path,
        "/api/import/claude"
            | "/api/import/claude/ignore"
            | "/api/import/claude/star"
            | "/api/import/claude/tail"
            | "/api/import/claude/history"
    )
}
pub fn handle(
    db: &mut Db,
    method: &str,
    path: &str,
    query: &str,
    body: &Value,
) -> Option<Result<(u16, Value)>> {
    if !owns(method, path) {
        return None;
    }
    Some((|| {
        let result = match (method, path) {
            ("POST", "/api/import/claude/ignore") => {
                set_flag(db, body, "sessionIgnored", "ignored")?
            }
            ("POST", "/api/import/claude/star") => set_flag(db, body, "sessionStarred", "starred")?,
            ("POST", "/api/import/claude") => import(db, body)?,
            (_, "/api/import/claude/tail") => {
                let params = reqwest::Url::parse(&format!("http://localhost/?{query}"))?;
                let get = |key: &str| {
                    params
                        .query_pairs()
                        .find(|(k, _)| k == key)
                        .map(|(_, v)| v.into_owned())
                        .unwrap_or_default()
                };
                match tail(db, &get("source"), &get("id"))? {
                    Some(tail) => tail,
                    None => return Ok((404, json!({"error":"transcript not found"}))),
                }
            }
            (_, "/api/import/claude/history") => {
                let params = reqwest::Url::parse(&format!("http://localhost/?{query}"))?;
                let get = |key: &str| {
                    params
                        .query_pairs()
                        .find(|(k, _)| k == key)
                        .map(|(_, v)| v.into_owned())
                };
                let offset = |key: &str| get(key).and_then(|v| v.parse::<u64>().ok());
                let source = get("source").unwrap_or_default();
                let Some(path) = transcript_path(db, &source, &get("id").unwrap_or_default())?
                else {
                    return Ok((404, json!({"error":"transcript not found"})));
                };
                let codex = source == "codex";
                match offset("after") {
                    Some(at) => history::after(&path, at, codex)?,
                    None => history::before(&path, offset("before"), codex)?,
                }
                .to_json()
            }
            (_, "/api/import/claude") => {
                let params = reqwest::Url::parse(&format!("http://localhost/?{query}"))?;
                let days = params
                    .query_pairs()
                    .find(|(k, _)| k == "days")
                    .and_then(|(_, v)| v.parse::<f64>().ok())
                    .filter(|n| n.is_finite() && *n != 0.0)
                    .unwrap_or(7.0)
                    .clamp(1.0, 90.0);
                scan(db, days)?
            }
            _ => return Ok((404, json!({"error":"not found"}))),
        };
        Ok((200, result))
    })())
}
