use crate::routes::{Native, json_response};
use axum::{
    body::{Body, to_bytes},
    http::{Method, Request},
    response::Response,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    collections::BTreeMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
};

const MAX_BODY: usize = 1 << 20;
const MAX_DWELL_EVENT_MS: u64 = 300_000;
const MAX_VIEW_LEN: usize = 128;
const FILE_NAME: &str = "view-usage.json";

static LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ViewStats {
    pub visits: u64,
    pub dwell_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_seen: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_seen: Option<String>,
    #[serde(default)]
    pub days: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Store {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default)]
    pub since: Option<String>,
    #[serde(default)]
    pub views: BTreeMap<String, ViewStats>,
}

impl Default for Store {
    fn default() -> Self {
        Self {
            version: default_version(),
            since: None,
            views: BTreeMap::new(),
        }
    }
}

fn default_version() -> u32 {
    1
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Batch {
    events: Vec<Event>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Event {
    view: String,
    kind: EventKind,
    #[serde(default)]
    ms: Option<u64>,
    #[serde(default)]
    at: Option<String>,
    #[serde(default)]
    day: Option<String>,
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum EventKind {
    Visit,
    Dwell,
}

pub fn owns(method: &Method, path: &str) -> bool {
    (method == Method::GET && path == "/api/view-usage")
        || (method == Method::POST
            && (path == "/api/view-usage" || path == "/api/view-usage/reset"))
}

fn path_for(root: &Path) -> PathBuf {
    root.join(FILE_NAME)
}

pub async fn serve(native: Native, req: Request<Body>) -> Response {
    let method = req.method().clone();
    let path = req.uri().path().to_owned();
    let root = native.root.clone();
    if method == Method::GET && path == "/api/view-usage" {
        return match crate::blocking::spawn(move || read_store(&path_for(&root))).await {
            Ok(Ok(store)) => json_response(200, serde_json::to_value(store).unwrap_or_default()),
            Ok(Err(e)) => json_response(500, json!({"error": e.to_string()})),
            Err(e) => json_response(500, json!({"error": e.to_string()})),
        };
    }
    if method == Method::POST && path == "/api/view-usage/reset" {
        return match crate::blocking::spawn(move || reset_store(&path_for(&root))).await {
            Ok(Ok(store)) => json_response(200, serde_json::to_value(store).unwrap_or_default()),
            Ok(Err(e)) => json_response(500, json!({"error": e.to_string()})),
            Err(e) => json_response(500, json!({"error": e.to_string()})),
        };
    }
    let Ok(raw) = to_bytes(req.into_body(), MAX_BODY).await else {
        return json_response(413, json!({"error": "batch too large"}));
    };
    let Ok(batch) = serde_json::from_slice::<Batch>(&raw) else {
        return json_response(400, json!({"error": "expected { events: [...] }"}));
    };
    if let Some(msg) = validate(&batch.events) {
        return json_response(400, json!({"error": msg}));
    }
    match crate::blocking::spawn(move || record(&path_for(&root), &batch.events)).await {
        Ok(Ok(())) => json_response(200, json!({"ok": true})),
        Ok(Err(e)) => json_response(500, json!({"error": e.to_string()})),
        Err(e) => json_response(500, json!({"error": e.to_string()})),
    }
}

fn validate(events: &[Event]) -> Option<&'static str> {
    for ev in events {
        let view = ev.view.trim();
        if view.is_empty() || view.len() > MAX_VIEW_LEN || ev.view.chars().any(char::is_control) {
            return Some("invalid view id");
        }
    }
    None
}

fn valid_day(raw: Option<&str>, fallback_at: &str) -> String {
    if let Some(day) = raw {
        let b = day.as_bytes();
        if b.len() == 10
            && b[4] == b'-'
            && b[7] == b'-'
            && b[..4].iter().all(u8::is_ascii_digit)
            && b[5..7].iter().all(u8::is_ascii_digit)
            && b[8..10].iter().all(u8::is_ascii_digit)
        {
            return day.to_owned();
        }
    }
    fallback_at.get(..10).unwrap_or("").to_owned()
}

fn load_unlocked(path: &Path) -> std::io::Result<Store> {
    match fs::read(path) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes).unwrap_or_default()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Store::default()),
        Err(e) => Err(e),
    }
}

fn write_atomic(path: &Path, store: &Store) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let bytes = serde_json::to_vec_pretty(store).map_err(std::io::Error::other)?;
    let tmp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4().simple()));
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(&tmp)?;
    if let Err(e) = file.write_all(&bytes).and_then(|()| file.sync_all()) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    drop(file);
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

fn read_store(path: &Path) -> std::io::Result<Store> {
    let _guard = LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    load_unlocked(path)
}

fn reset_store(path: &Path) -> std::io::Result<Store> {
    let _guard = LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let store = Store {
        version: default_version(),
        since: Some(chrono::Utc::now().to_rfc3339()),
        views: BTreeMap::new(),
    };
    write_atomic(path, &store)?;
    Ok(store)
}

fn record(path: &Path, events: &[Event]) -> std::io::Result<()> {
    if events.is_empty() {
        return Ok(());
    }
    let _guard = LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut store = load_unlocked(path)?;
    let now = chrono::Utc::now().to_rfc3339();
    let mut dirty = false;
    for ev in events {
        let at = ev
            .at
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(&now);
        let day = valid_day(ev.day.as_deref(), at);
        let key = ev.view.trim();
        match ev.kind {
            EventKind::Visit => {
                if store.since.is_none() {
                    store.since = Some(at.to_owned());
                }
                let entry = store.views.entry(key.to_owned()).or_default();
                entry.visits = entry.visits.saturating_add(1);
                touch_seen(entry, at, &day);
                dirty = true;
            }
            EventKind::Dwell => {
                let ms = ev.ms.unwrap_or(0).min(MAX_DWELL_EVENT_MS);
                if ms == 0 {
                    continue;
                }
                if store.since.is_none() {
                    store.since = Some(at.to_owned());
                }
                let entry = store.views.entry(key.to_owned()).or_default();
                entry.dwell_ms = entry.dwell_ms.saturating_add(ms);
                touch_seen(entry, at, &day);
                dirty = true;
            }
        }
    }
    if dirty {
        write_atomic(path, &store)?;
    }
    Ok(())
}

fn touch_seen(entry: &mut ViewStats, at: &str, day: &str) {
    if entry.first_seen.as_deref().is_none_or(|prev| at < prev) {
        entry.first_seen = Some(at.to_owned());
    }
    if entry.last_seen.as_deref().is_none_or(|prev| at > prev) {
        entry.last_seen = Some(at.to_owned());
    }
    if !day.is_empty() && !entry.days.iter().any(|d| d == day) {
        entry.days.push(day.to_owned());
        entry.days.sort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_path() -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "trame-view-usage-{}",
            uuid::Uuid::new_v4().simple()
        ));
        (dir.clone(), path_for(&dir))
    }

    #[test]
    fn record_aggregates_visits_dwell_days_and_clamps_spikes() {
        let (dir, path) = temp_path();
        assert_eq!(read_store(&path).unwrap(), Store::default());

        record(
            &path,
            &[
                Event {
                    view: "board".into(),
                    kind: EventKind::Visit,
                    ms: None,
                    at: Some("2026-12-20T10:00:00Z".into()),
                    day: Some("2026-12-20".into()),
                },
                Event {
                    view: "board".into(),
                    kind: EventKind::Dwell,
                    ms: Some(900_000),
                    at: Some("2026-12-20T10:05:00Z".into()),
                    day: Some("2026-12-20".into()),
                },
                Event {
                    view: "board".into(),
                    kind: EventKind::Visit,
                    ms: None,
                    at: Some("2026-12-21T09:00:00Z".into()),
                    day: Some("2026-12-21".into()),
                },
                Event {
                    view: "explore".into(),
                    kind: EventKind::Dwell,
                    ms: Some(0),
                    at: Some("2026-12-21T09:01:00Z".into()),
                    day: Some("2026-12-21".into()),
                },
            ],
        )
        .unwrap();

        let store = read_store(&path).unwrap();
        assert_eq!(store.since.as_deref(), Some("2026-12-20T10:00:00Z"));
        assert!(!store.views.contains_key("explore"));
        let board = &store.views["board"];
        assert_eq!(board.visits, 2);
        assert_eq!(board.dwell_ms, MAX_DWELL_EVENT_MS);
        assert_eq!(board.first_seen.as_deref(), Some("2026-12-20T10:00:00Z"));
        assert_eq!(board.last_seen.as_deref(), Some("2026-12-21T09:00:00Z"));
        assert_eq!(board.days, vec!["2026-12-20", "2026-12-21"]);

        let reset = reset_store(&path).unwrap();
        assert!(reset.views.is_empty());
        assert!(reset.since.is_some());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn validate_rejects_empty_and_control_view_ids() {
        let bad = [
            Event {
                view: "   ".into(),
                kind: EventKind::Visit,
                ms: None,
                at: None,
                day: None,
            },
            Event {
                view: "board\n".into(),
                kind: EventKind::Visit,
                ms: None,
                at: None,
                day: None,
            },
        ];
        assert!(validate(&bad[..1]).is_some());
        assert!(validate(&bad[1..]).is_some());
    }
}
