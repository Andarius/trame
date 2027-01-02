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
            "TRACKER_AGY_DIR" => ".gemini/antigravity-cli",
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
pub(crate) fn cut(text: &str, n: usize) -> String {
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
fn codex_archived_dir(codex_dir: &Path) -> Option<PathBuf> {
    let parent = codex_dir.parent()?;
    match codex_dir.file_name().and_then(|n| n.to_str()) {
        Some("sessions") => Some(parent.join("archived_sessions")),
        Some("codex-sessions") => Some(parent.join("codex-archived-sessions")),
        _ => None,
    }
}
fn codex_home_for(codex_dir: &Path) -> Option<PathBuf> {
    (codex_dir.file_name().and_then(|n| n.to_str()) == Some("sessions"))
        .then(|| codex_dir.parent().map(Path::to_path_buf))
        .flatten()
}
fn codex_file_in(dir: &Path, id: &str) -> Option<PathBuf> {
    let suffix = format!("{id}.jsonl");
    let mut files = Vec::new();
    codex_files(dir, 0, &mut files);
    files.into_iter().find(|path| {
        path.file_name()
            .and_then(|v| v.to_str())
            .is_some_and(|name| name.ends_with(&suffix))
    })
}
fn write_atomic(path: &Path, content: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp = path.with_file_name(format!(".{name}.{}.{nanos}.tmp", std::process::id()));
    fs::write(&tmp, content)?;
    if let Err(err) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(err.into());
    }
    Ok(())
}
/// Top-level `(key, value, raw_entry)` pairs in single-line or multi-line protobuf text format.
fn pbtxt_fields(text: &str) -> Vec<(&str, &str, &str)> {
    let b = text.as_bytes();
    let mut i = 0;
    let mut out = Vec::new();
    while i < b.len() {
        while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\r' | b'\n' | b',' | b';') {
            i += 1;
        }
        if i >= b.len() {
            break;
        }
        if b[i] == b'#' {
            while i < b.len() && b[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        let start = i;
        while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_') {
            i += 1;
        }
        let key = &text[start..i];
        if key.is_empty() {
            break;
        }
        while i < b.len() && matches!(b[i], b' ' | b'\t') {
            i += 1;
        }
        if i < b.len() && b[i] == b':' {
            i += 1;
            while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\r' | b'\n') {
                i += 1;
            }
        } else if i >= b.len() || !matches!(b[i], b'{' | b'<') {
            break;
        }
        if i >= b.len() {
            break;
        }
        let val_start = i;
        match b[i] {
            b'"' => {
                i += 1;
                while i < b.len() {
                    if b[i] == b'\\' && i + 1 < b.len() {
                        i += 2;
                    } else if b[i] == b'"' {
                        i += 1;
                        break;
                    } else {
                        i += 1;
                    }
                }
            }
            b'{' | b'<' | b'[' => {
                let (open, close) = match b[i] {
                    b'{' => (b'{', b'}'),
                    b'<' => (b'<', b'>'),
                    _ => (b'[', b']'),
                };
                let mut depth = 0usize;
                let mut in_str = false;
                while i < b.len() {
                    if in_str {
                        if b[i] == b'\\' && i + 1 < b.len() {
                            i += 2;
                            continue;
                        }
                        if b[i] == b'"' {
                            in_str = false;
                        }
                        i += 1;
                    } else if b[i] == b'"' {
                        in_str = true;
                        i += 1;
                    } else if b[i] == open {
                        depth += 1;
                        i += 1;
                    } else if b[i] == close {
                        depth -= 1;
                        i += 1;
                        if depth == 0 {
                            break;
                        }
                    } else {
                        i += 1;
                    }
                }
            }
            _ => {
                while i < b.len() && !matches!(b[i], b' ' | b'\t' | b'\r' | b'\n' | b',' | b';') {
                    i += 1;
                }
            }
        }
        out.push((key, &text[val_start..i], &text[start..i]));
    }
    out
}
/// Title from `<agy_dir>/annotations/<id>.pbtxt` (`title:"..."`), when present.
pub(crate) fn agy_annotation_title(dir: &Path, id: &str) -> Option<String> {
    let text = fs::read_to_string(dir.join("annotations").join(format!("{id}.pbtxt"))).ok()?;
    for (key, val, _) in pbtxt_fields(&text) {
        if key != "title" {
            continue;
        }
        let title = serde_json::from_str::<String>(val)
            .ok()
            .unwrap_or_else(|| val.trim_matches('"').to_owned());
        if !title.is_empty() {
            return Some(title);
        }
    }
    None
}
fn agy_annotation_archived(dir: &Path, id: &str) -> bool {
    let Ok(text) = fs::read_to_string(dir.join("annotations").join(format!("{id}.pbtxt"))) else {
        return false;
    };
    pbtxt_fields(&text)
        .into_iter()
        .rev()
        .find(|(key, _, _)| *key == "archived")
        .is_some_and(|(_, val, _)| val == "true")
}
/// Updates `archived` in `<agy_dir>/annotations/<id>.pbtxt`, preserving other annotation fields.
fn set_agy_archived(dir: &Path, id: &str, archived: bool) -> Result<bool> {
    if !valid_uuid(id) {
        return Ok(false);
    }
    let path = dir.join("annotations").join(format!("{id}.pbtxt"));
    if !path.is_file() && !dir.join("brain").join(id).is_dir() {
        return Ok(false);
    }
    let existing = fs::read_to_string(&path).unwrap_or_default();
    let mut kept: Vec<String> = pbtxt_fields(&existing)
        .into_iter()
        .filter(|(key, _, _)| !matches!(*key, "archived" | "archival_status_timestamp"))
        .map(|(_, _, raw)| raw.to_owned())
        .collect();
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    kept.push(format!("archived:{archived}"));
    kept.push(format!(
        "archival_status_timestamp:{{seconds:{secs} nanos:0}}"
    ));
    write_atomic(&path, kept.join(" ").as_bytes())?;
    Ok(true)
}
/// Runs `codex archive` or `codex unarchive` when the rollout file lives in the matching dir.
fn run_codex_archive(codex_dir: &Path, id: &str, archive: bool) -> bool {
    if !valid_uuid(id) {
        return false;
    }
    let Some(home) = codex_home_for(codex_dir) else {
        return false;
    };
    let source_dir = if archive {
        Some(codex_dir.to_path_buf())
    } else {
        codex_archived_dir(codex_dir)
    };
    if source_dir.is_none_or(|d| codex_file_in(&d, id).is_none()) {
        return false;
    }
    let bin = std::env::var_os("TRAME_CODEX_BIN").unwrap_or_else(|| "codex".into());
    std::process::Command::new(bin)
        .env("CODEX_HOME", &home)
        .arg(if archive { "archive" } else { "unarchive" })
        .arg(id)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}
/// Unarchives a Codex session before resuming it, since Codex refuses to resume archived threads.
pub(crate) fn ensure_codex_unarchived(db: &Db, id: &str) {
    if let Ok(codex_dir) = transcript_dir(db, "TRACKER_CODEX_DIR", "codex-sessions") {
        let _ = run_codex_archive(&codex_dir, id, false);
    }
}
fn claude_desktop_dir(db: &Db) -> Option<PathBuf> {
    if crate::demo::active() {
        return None;
    }
    let scratch = crate::isolated_mode()
        || db
            .settings_path()
            .is_ok_and(|p| crate::scratch_path(p).is_ok());
    if let Some(dir) = std::env::var_os("TRACKER_CLAUDE_DESKTOP_DIR") {
        let path = PathBuf::from(dir);
        if scratch && crate::scratch_path(&path).is_err() {
            return None;
        }
        return Some(path);
    }
    if scratch {
        return db
            .settings_path()
            .ok()
            .and_then(|p| p.parent().map(|d| d.join("claude-desktop-sessions")));
    }
    let home = PathBuf::from(std::env::var_os("HOME")?);
    if cfg!(target_os = "macos") {
        Some(home.join("Library/Application Support/Claude/claude-code-sessions"))
    } else {
        let config = std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"));
        Some(config.join("Claude/claude-code-sessions"))
    }
}
fn claude_desktop_session_files(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let Ok(orgs) = fs::read_dir(dir) else {
        return out;
    };
    for org in orgs.flatten() {
        if !org.path().is_dir() {
            continue;
        }
        let Ok(accounts) = fs::read_dir(org.path()) else {
            continue;
        };
        for account in accounts.flatten() {
            if !account.path().is_dir() {
                continue;
            }
            let Ok(entries) = fs::read_dir(account.path()) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                let is_local = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("local_"))
                    && path
                        .extension()
                        .is_some_and(|ext| ext.eq_ignore_ascii_case("json"));
                if is_local && path.is_file() {
                    out.push(path);
                }
            }
        }
    }
    out
}
fn claude_desktop_archived(dir: &Path) -> HashSet<String> {
    let mut out = HashSet::new();
    for path in claude_desktop_session_files(dir) {
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(v) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        if v["isArchived"] == true
            && let Some(id) = v["cliSessionId"].as_str().filter(|s| valid_uuid(s))
        {
            out.insert(id.to_owned());
        }
    }
    out
}
fn set_claude_desktop_archived(dir: &Path, id: &str, archived: bool) -> bool {
    if !valid_uuid(id) {
        return false;
    }
    let mut updated = false;
    for path in claude_desktop_session_files(dir) {
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(mut v) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        if v["cliSessionId"].as_str() != Some(id) {
            continue;
        }
        v["isArchived"] = json!(archived);
        v["archiveSetAtMs"] = json!(now_ms());
        if let Ok(bytes) = serde_json::to_vec(&v)
            && write_atomic(&path, &bytes).is_ok()
        {
            updated = true;
        }
    }
    updated
}

struct AgySummary {
    cwd: Option<String>,
    title: Option<String>,
    subagent: bool,
}

fn agy_uri_path(uris: &str) -> Option<String> {
    let arr: Vec<String> = serde_json::from_str(uris).ok()?;
    arr.into_iter().find_map(|uri| {
        reqwest::Url::parse(&uri)
            .ok()?
            .to_file_path()
            .ok()
            .map(|p| p.to_string_lossy().into_owned())
            .filter(|s| !s.is_empty())
    })
}

/// Workspace paths recorded by interactive `agy` prompts in `history.jsonl`.
fn agy_history_workspaces(dir: &Path) -> HashMap<String, String> {
    let Ok(text) = fs::read_to_string(dir.join("history.jsonl")) else {
        return HashMap::new();
    };
    let mut out = HashMap::new();
    for line in text.lines() {
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let Some(id) = v["conversationId"].as_str().filter(|s| valid_uuid(s)) else {
            continue;
        };
        if let Some(ws) = v["workspace"].as_str().filter(|s| !s.is_empty()) {
            out.insert(id.to_owned(), ws.to_owned());
        }
    }
    out
}

/// Best-effort read of `conversation_summaries.db` via `sqlite3` CLI for workspace URIs, titles and parent links.
fn agy_db_summaries(dir: &Path) -> HashMap<String, AgySummary> {
    let db_path = dir.join("conversation_summaries.db");
    if !db_path.is_file() {
        return HashMap::new();
    }
    let Ok(out) = std::process::Command::new("sqlite3")
        .args(["-readonly", "-cmd", ".timeout 1000", "-json"])
        .arg(&db_path)
        .arg("SELECT conversation_id, title, workspace_uris, parent_conversation_id FROM conversation_summaries")
        .stderr(std::process::Stdio::null())
        .output()
    else {
        return HashMap::new();
    };
    if !out.status.success() {
        return HashMap::new();
    }
    let Ok(rows) = serde_json::from_slice::<Vec<Value>>(&out.stdout) else {
        return HashMap::new();
    };
    rows.into_iter()
        .filter_map(|r| {
            let id = r["conversation_id"].as_str()?.to_owned();
            let title = r["title"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let cwd = r["workspace_uris"].as_str().and_then(agy_uri_path);
            let subagent = r["parent_conversation_id"]
                .as_str()
                .is_some_and(|s| !s.is_empty());
            Some((
                id,
                AgySummary {
                    cwd,
                    title,
                    subagent,
                },
            ))
        })
        .collect()
}

/// The transcript file of a Claude, Codex, or Antigravity session on this machine.
pub(crate) fn transcript_path(db: &Db, source: &str, id: &str) -> Result<Option<PathBuf>> {
    if !valid_uuid(id) {
        return Ok(None);
    }
    if source == "codex" {
        let dir = transcript_dir(db, "TRACKER_CODEX_DIR", "codex-sessions")?;
        if let Some(path) = codex_file_in(&dir, id) {
            return Ok(Some(path));
        }
        if let Some(archived) = codex_archived_dir(&dir) {
            return Ok(codex_file_in(&archived, id));
        }
        return Ok(None);
    }
    if source == "claude" {
        return Ok(latest(claude_copies(db, id)?, None));
    }
    if source == "agy" {
        let path = transcript_dir(db, "TRACKER_AGY_DIR", "agy-sessions")?
            .join("brain")
            .join(id)
            .join(".system_generated/logs/transcript.jsonl");
        return Ok(path.is_file().then_some(path));
    }
    Ok(None)
}

/// The transcript an agent of Claude's `account` (None: the default one) goes on with; the others have one place.
pub(crate) fn transcript_on(
    db: &Db,
    source: &str,
    id: &str,
    account: Option<&Path>,
) -> Result<Option<PathBuf>> {
    if source != "claude" || !valid_uuid(id) {
        return transcript_path(db, source, id);
    }
    let own = match account {
        Some(dir) => Some(dir.join("projects")),
        None => claude_dirs(db)?.into_iter().next().map(|(dir, _)| dir),
    };
    Ok(latest(claude_copies(db, id)?, own.as_deref()))
}

/// The copy written last, as the conversation went on there; one under `own` comes first.
fn latest(copies: impl Iterator<Item = PathBuf>, own: Option<&Path>) -> Option<PathBuf> {
    copies.max_by_key(|path| {
        let written = path.metadata().and_then(|m| m.modified()).ok();
        (own.is_some_and(|dir| path.starts_with(dir)), written)
    })
}

/// Every transcript of Claude session `id`: one conversation can be under several folders.
fn claude_copies(db: &Db, id: &str) -> Result<impl Iterator<Item = PathBuf>> {
    let name = format!("{id}.jsonl");
    Ok(claude_dirs(db)?
        .into_iter()
        .filter_map(|(dir, _)| fs::read_dir(dir).ok())
        .flat_map(Iterator::flatten)
        .map(move |project| project.path().join(&name))
        .filter(|path| path.is_file()))
}

/// Puts the transcript of a conversation from another machine where `source`'s CLI resumes it in `cwd`.
/// An older copy of the same conversation is replaced, one that went its own way is refused; tells the
/// new file's path when nothing was there before.
pub(crate) fn place_transcript(
    db: &Db,
    source: &str,
    id: &str,
    name: &str,
    cwd: &Path,
    content: &[u8],
) -> Result<Option<PathBuf>> {
    let plain = !name.contains(['/', '\\']) && name.ends_with(&format!("{id}.jsonl"));
    if !valid_uuid(id) || !plain {
        anyhow::bail!("the package names no conversation");
    }
    let copies: Vec<PathBuf> = if source == "claude" {
        claude_copies(db, id)?.collect()
    } else {
        transcript_path(db, source, id)?.into_iter().collect()
    };
    for copy in &copies {
        if !content.starts_with(&fs::read(copy)?) {
            anyhow::bail!("this conversation went on separately there: continue it there instead");
        }
    }
    let old = copies.first();
    let path = match (source, old) {
        // on the account that already has it, else the default one
        ("claude", _) => old
            .and_then(|p| Some(p.parent()?.parent()?.to_owned()))
            .or_else(|| Some(claude_dirs(db).ok()?.first()?.0.clone()))
            .context("no Claude folder")?
            .join(claude_folder(cwd))
            .join(format!("{id}.jsonl")),
        ("codex", Some(old)) => old.clone(),
        ("codex", None) => codex_place(
            &transcript_dir(db, "TRACKER_CODEX_DIR", "codex-sessions")?,
            id,
            name,
        ),
        _ => anyhow::bail!("this agent's conversations can't move"),
    };
    write_atomic(&path, content)?;
    for copy in copies.iter().filter(|copy| **copy != path) {
        fs::remove_file(copy)?;
    }
    Ok(copies.is_empty().then_some(path))
}

/// Where a rollout that arrives goes: under its conversation's own day, as its turns are looked for there.
pub(crate) fn codex_place(sessions: &Path, id: &str, name: &str) -> PathBuf {
    let today = || chrono::Local::now().format("%Y/%m/%d").to_string();
    sessions
        .join(crate::pty::codex_day(id).unwrap_or_else(today))
        .join(name)
}

/// The folder Claude Code keeps `cwd`'s transcripts in: every character but letters and digits as `-`.
fn claude_folder(cwd: &Path) -> String {
    cwd.to_string_lossy()
        .encode_utf16()
        .map(|unit| match u8::try_from(unit) {
            Ok(b) if b.is_ascii_alphanumeric() => char::from(b),
            _ => '-',
        })
        .collect()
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
        transcript::Source::parse(source),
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
    let agy_dir = transcript_dir(db, "TRACKER_AGY_DIR", "agy-sessions")?;
    let now = now_ms();
    let cutoff = now - (days * 86_400_000.0) as i64;
    let flags = flags(db)?;
    // a starred session stays listed however long ago it ran
    let kept = |source: &str, id: Option<&str>, at: i64| {
        at >= cutoff || id.is_some_and(|id| flags.starred.contains(&format!("{source}:{id}")))
    };
    let mut found = Vec::new();
    let mut codex_entries = Vec::new();
    let mut active_codex = Vec::new();
    codex_files(&codex_dir, 0, &mut active_codex);
    codex_entries.extend(active_codex.into_iter().map(|p| (p, false)));
    if let Some(archived_dir) = codex_archived_dir(&codex_dir) {
        let mut archived_codex = Vec::new();
        codex_files(&archived_dir, 0, &mut archived_codex);
        codex_entries.extend(archived_codex.into_iter().map(|p| (p, true)));
    }
    let mut seen_codex = HashSet::new();
    for (path, native_archived) in codex_entries {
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
        if !seen_codex.insert(id.to_owned()) {
            continue;
        }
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
        if native_archived {
            item["ignored"] = json!(true);
        }
        item["ended"] = transcript::ending(&tail, transcript::Source::Codex);
        found.push(item);
    }
    let desktop_archived = claude_desktop_dir(db)
        .map(|d| claude_desktop_archived(&d))
        .unwrap_or_default();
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
                if desktop_archived.contains(id) {
                    item["ignored"] = json!(true);
                }
                item["ended"] = transcript::ending(&tail, transcript::Source::Claude);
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
    if let Ok(brains) = fs::read_dir(agy_dir.join("brain")) {
        let history = agy_history_workspaces(&agy_dir);
        let summaries = agy_db_summaries(&agy_dir);
        for entry in brains.flatten() {
            let id = entry.file_name().to_string_lossy().into_owned();
            if !valid_uuid(&id) || !entry.path().is_dir() {
                continue;
            }
            let summary = summaries.get(&id);
            if summary.is_some_and(|s| s.subagent) {
                continue;
            }
            let path = entry.path().join(".system_generated/logs/transcript.jsonl");
            if !path.is_file() {
                continue;
            }
            let Ok(mtime) = modified_ms(&path) else {
                continue;
            };
            if !kept("agy", Some(&id), mtime) {
                continue;
            }
            let Some(cwd) = summary
                .and_then(|s| s.cwd.as_deref())
                .or_else(|| history.get(&id).map(String::as_str))
            else {
                continue;
            };
            let Ok((head, tail)) = transcript::read_chunks(&path) else {
                continue;
            };
            let meta = transcript::agy_meta(&head, &tail);
            if meta["hasActivity"] != true {
                continue;
            }
            let last = timestamp_ms(&meta["lastTs"], mtime);
            if !kept("agy", Some(&id), last) {
                continue;
            }
            let title = agy_annotation_title(&agy_dir, &id);
            let topic = title
                .as_deref()
                .or_else(|| summary.and_then(|s| s.title.as_deref()))
                .or_else(|| meta["firstPrompt"].as_str())
                .or_else(|| meta["lastPrompt"].as_str());
            let mut item = make_item("agy", &id, cwd, &Value::Null, topic, last, &flags, now);
            if agy_annotation_archived(&agy_dir, &id) {
                item["ignored"] = json!(true);
            }
            item["ended"] = transcript::ending(&tail, transcript::Source::Agy);
            found.push(item);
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
        json!({"groups":groups,"total":found.len(),"dir":claude_dirs.iter().map(|(d, _)| d.display().to_string()).chain([codex_dir.display().to_string(), agy_dir.display().to_string()]).collect::<Vec<_>>().join(" + "),"node":db.origin}),
    )
}
/// Adds or removes the transcript's `source:id` key in a settings list; `field` names the body's boolean.
fn set_flag(db: &mut Db, body: &Value, setting: &str, field: &str) -> Result<Value> {
    let source = match body["source"].as_str() {
        Some("codex") => "codex",
        Some("agy") => "agy",
        Some("vibe") => "vibe",
        _ => "claude",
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
/// Archives or unarchives a session natively when supported (Codex, Antigravity, Claude Desktop), else in `sessionIgnored`.
fn set_archived(db: &mut Db, body: &Value) -> Result<Value> {
    let source = match body["source"].as_str() {
        Some("codex") => "codex",
        Some("agy") => "agy",
        Some("vibe") => "vibe",
        _ => "claude",
    };
    let id = trame_core::js_string(&body["claudeId"]);
    let archived = trame_core::truthy(&body["ignored"]);
    let native = match source {
        "codex" => transcript_dir(db, "TRACKER_CODEX_DIR", "codex-sessions")
            .is_ok_and(|dir| run_codex_archive(&dir, &id, archived)),
        "agy" => transcript_dir(db, "TRACKER_AGY_DIR", "agy-sessions")
            .ok()
            .and_then(|dir| set_agy_archived(&dir, &id, archived).ok())
            .unwrap_or(false),
        "claude" => claude_desktop_dir(db)
            .is_some_and(|dir| set_claude_desktop_archived(&dir, &id, archived)),
        _ => false,
    };
    if !archived || !native {
        let key = format!("{source}:{id}");
        settings::update(db.settings_path()?, |settings| {
            let mut ids: Vec<String> = settings["sessionIgnored"]
                .as_array()
                .map(|v| v.iter().map(trame_core::js_string).collect())
                .unwrap_or_default();
            ids.retain(|s| s != &key);
            if archived {
                ids.push(key);
            }
            settings["sessionIgnored"] = json!(ids);
            Ok(())
        })?;
    }
    Ok(json!({ "ignored": archived }))
}

fn valid_source(source: &str) -> Option<&'static str> {
    match source {
        "claude" => Some("claude"),
        "codex" => Some("codex"),
        "agy" => Some("agy"),
        "vibe" => Some("vibe"),
        _ => None,
    }
}

fn detect_source(db: &mut Db, id: &str) -> Result<Option<&'static str>> {
    if let Some(row) = db
        .query(
            "select agent from sessions where (id=$1 or claude_id=$1) and not deleted and agent is not null order by last_touched desc limit 1",
            &[json!(id)],
        )?
        .into_iter()
        .next()
        && let Some(src) = row["agent"].as_str().and_then(valid_source)
    {
        return Ok(Some(src));
    }
    for src in ["codex", "agy", "claude"] {
        if transcript_path(db, src, id)?.is_some() {
            return Ok(Some(src));
        }
    }
    if let Ok(dir) = transcript_dir(db, "TRACKER_AGY_DIR", "agy-sessions")
        && (dir
            .join("annotations")
            .join(format!("{id}.pbtxt"))
            .is_file()
            || dir.join("brain").join(id).is_dir())
    {
        return Ok(Some("agy"));
    }
    Ok(None)
}

/// Archives or restores an agent session, refusing while any linked card is still in a non-terminal status.
pub fn archive_session(db: &mut Db, body: &Value) -> Result<(u16, Value)> {
    let Some(id) = body["id"].as_str().filter(|s| valid_uuid(s)) else {
        return Ok((400, json!({"error": "invalid session id"})));
    };
    let restore = trame_core::truthy(&body["restore"]);
    let force = trame_core::truthy(&body["force"]);
    let source = if let Some(raw) = body["source"].as_str().filter(|s| !s.is_empty()) {
        let Some(src) = valid_source(raw) else {
            return Ok((
                400,
                json!({"error": format!("unknown source {raw}; expected claude, codex, agy or vibe")}),
            ));
        };
        src
    } else {
        let detected = if let Some(src) = body["detected_source"].as_str().and_then(valid_source) {
            Some(src)
        } else {
            detect_source(db, id)?
        };
        let Some(src) = detected else {
            return Ok((
                400,
                json!({"error": format!("could not determine agent source for session {id}; pass --source claude|codex|agy|vibe")}),
            ));
        };
        src
    };
    if !restore && !force {
        let open = db.query(
            "select id, title, status from sessions
              where (claude_id=$1 or id=$1)
                and not deleted
                and status not in (select key from statuses where terminal and not deleted)
              order by last_touched desc",
            &[json!(id)],
        )?;
        if !open.is_empty() {
            return Ok((
                409,
                json!({"error": "linked card is not done", "open_cards": open}),
            ));
        }
    }
    set_archived(
        db,
        &json!({"claudeId": id, "source": source, "ignored": !restore}),
    )?;
    Ok((
        200,
        json!({"id": id, "source": source, "archived": !restore}),
    ))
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
        let label = match source {
            "codex" => "Codex",
            "agy" => "Gemini",
            _ => "Claude Code",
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
            ("POST", "/api/import/claude/ignore") => set_archived(db, body)?,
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
                let source = transcript::Source::parse(&source);
                match offset("after") {
                    Some(at) => history::after(&path, at, source)?,
                    None => history::before(&path, offset("before"), source)?,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn of_several_copies_the_accounts_own_then_the_one_written_last_is_the_conversation() {
        let dir = std::env::temp_dir().join(format!("trame-copies-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("own")).unwrap();
        let copy = |name: &str, secs: u64| {
            let path = dir.join(name);
            let file = fs::File::create(&path).unwrap();
            file.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(secs))
                .unwrap();
            path
        };
        let copies = [
            copy("a", 20),
            copy("b", 30),
            copy("c", 10),
            copy("own/a", 5),
        ];
        let of = |own: Option<&Path>| latest(copies.iter().cloned(), own);
        let found =
            [None, Some("own"), Some("none")].map(|own| of(own.map(|o| dir.join(o)).as_deref()));
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(found, [1, 3, 1].map(|at| Some(copies[at].clone())));
        assert_eq!(latest(std::iter::empty(), None), None);
    }
}
