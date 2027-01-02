use crate::db::Db;
use anyhow::Result;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    sync::{Mutex, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};

// Each device's running agents, in memory only: the hub keeps every device's last push, a desktop the hub's answer.
const FRESH_MS: i64 = 30_000;
const MAX_AGENTS: usize = 50;
const FIELDS: [(&str, usize); 9] = [
    ("id", 80),
    // "run" for an Agent View run, absent for an agent in a shell
    ("kind", 10),
    ("term", 80),
    ("agent", 20),
    ("name", 120),
    ("title", 120),
    ("waiting", 300),
    ("card", 40),
    ("project", 40),
];

/// A device's last snapshot and the user it belongs to (empty on a desktop: its list is already the user's).
struct Entry {
    user: String,
    snapshot: Value,
}

fn devices() -> &'static Mutex<BTreeMap<String, Entry>> {
    static DEVICES: OnceLock<Mutex<BTreeMap<String, Entry>>> = OnceLock::new();
    DEVICES.get_or_init(|| Mutex::new(BTreeMap::new()))
}

#[allow(clippy::cast_possible_truncation, reason = "ms epoch fits i64")]
fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

/// One agent as pushed, reduced to known short fields.
fn agent(raw: &Value) -> Option<Value> {
    let mut out = serde_json::Map::new();
    for (key, max) in FIELDS {
        if let Some(s) = raw[key].as_str().filter(|s| !s.is_empty()) {
            out.insert(key.into(), json!(s.chars().take(max).collect::<String>()));
        }
    }
    out.get("id")?;
    for key in ["busy", "done", "asleep"] {
        out.insert(key.into(), json!(raw[key].as_bool().unwrap_or(false)));
    }
    if let Some(at) = raw["updated_at"].as_u64() {
        out.insert("updated_at".into(), json!(at));
    }
    Some(Value::Object(out))
}

/// Wall time of the last fleet heartbeat, for display only.
pub fn last_seen(user: &str, device: &str) -> Option<i64> {
    let map = devices().lock().unwrap();
    let entry = map.get(device)?;
    (entry.user == user)
        .then(|| entry.snapshot["at"].as_i64())
        .flatten()
}

/// Fresh readiness is a routing hint. A scheduler still needs a durable hub claim.
pub fn bot_status(user: &str, device: &str, id: &str) -> Option<Value> {
    let map = devices().lock().unwrap();
    let current = map.get(device)?;
    let snapshot = &current.snapshot;
    if current.user != user || now() - snapshot["at"].as_i64()? > FRESH_MS {
        return None;
    }
    let mut result = snapshot["bots"]
        .as_array()?
        .iter()
        .find(|r| r["id"] == id)?
        .clone();
    result["device"] = json!(device);
    result["at"] = snapshot["at"].clone();
    Some(result)
}

fn bot(raw: &Value) -> Option<Value> {
    let id = uuid::Uuid::parse_str(raw["id"].as_str()?).ok()?;
    let reason = raw["reason"]
        .as_str()
        .filter(|s| s.len() <= 96 && !s.chars().any(char::is_control));
    Some(
        json!({"id":id.to_string(),"revision":raw["revision"].as_i64()?,
        "enabled":raw["enabled"].as_bool()?,"ready":raw["ready"].as_bool()?,"slackReady":raw["slackReady"]==true,"reason":reason}),
    )
}

/// The fresh snapshots of `user`'s devices but `me`.
fn others(me: &str, user: &str, at: i64) -> Value {
    let mut map = devices().lock().unwrap();
    map.retain(|_, e| at - e.snapshot["at"].as_i64().unwrap_or(0) <= 86_400_000);
    json!(
        map.iter()
            .filter(|(k, e)| *k != me
                && e.user == user
                && at - e.snapshot["at"].as_i64().unwrap_or(0) <= FRESH_MS)
            .map(|(_, e)| e.snapshot.clone())
            .collect::<Vec<_>>()
    )
}

/// The hub's side: store `device`'s push for `user`, answer with that user's other devices.
pub fn push(device: &str, user: &str, body: &Value) -> Value {
    let at = now();
    store_into(&mut devices().lock().unwrap(), device, user, body, at);
    others(device, user, at)
}

/// What this machine is, for its icon on the other devices: a battery makes a laptop, no display a server.
pub fn device_kind() -> &'static str {
    if cfg!(target_os = "macos") {
        let batt = std::process::Command::new("pmset")
            .args(["-g", "batt"])
            .output();
        return if batt.is_ok_and(|o| String::from_utf8_lossy(&o.stdout).contains("InternalBattery"))
        {
            "laptop"
        } else {
            "desktop"
        };
    }
    let battery = std::fs::read_dir("/sys/class/power_supply")
        .into_iter()
        .flatten()
        .flatten()
        .any(|e| e.file_name().to_string_lossy().starts_with("BAT"));
    if battery {
        "laptop"
    } else if std::env::var_os("DISPLAY").is_none() && std::env::var_os("WAYLAND_DISPLAY").is_none()
    {
        "server"
    } else {
        "desktop"
    }
}

/// The hub's answer, as this desktop's view of the other devices.
pub fn set_remote(list: &Value) {
    let at = now();
    let mut map = devices().lock().unwrap();
    map.clear();
    for d in list.as_array().into_iter().flatten() {
        if let Some(device) = d["device"].as_str() {
            store_into(&mut map, device, "", d, at);
        }
    }
}

fn store_into(map: &mut BTreeMap<String, Entry>, device: &str, user: &str, d: &Value, at: i64) {
    let label = d["label"]
        .as_str()
        .unwrap_or(device)
        .chars()
        .take(60)
        .collect::<String>();
    let kind = d["kind"]
        .as_str()
        .filter(|k| matches!(*k, "laptop" | "desktop" | "server"))
        .unwrap_or("desktop");
    // what this device lets the user's others do with its runs
    let control = crate::remote::mode(&d["control"]);
    let agents = d["agents"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(agent)
                .take(MAX_AGENTS)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let bots: Vec<_> = d["bots"]
        .as_array()
        .into_iter()
        .flatten()
        .take(64)
        .filter_map(bot)
        .collect();
    map.insert(
        device.to_owned(),
        Entry {
            user: user.to_owned(),
            snapshot: json!({"device":device,"label":label,"kind":kind,"control":control,"at":at,"agents":agents,"bots":bots}),
        },
    );
}

/// `GET /api/fleet`: the other devices' agents, as the hub last answered. The hub takes pushes in `push`.
pub fn handle(db: &Db, method: &str, path: &str) -> Option<Result<(u16, Value)>> {
    if path != "/api/fleet" || db.is_hub() {
        return None;
    }
    Some(Ok(match method {
        "GET" => (200, others(&db.origin, "", now())),
        _ => (405, json!({"error":"method not allowed"})),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_device_sees_its_users_other_fresh_agents_only() {
        let body = |name: &str| json!({"label":name,"control":"control","agents":[{"id":"s1","agent":"claude","name":name,"busy":true,"cwd":"/home/x"},{"agent":"no id"}]});
        let store = |device: &str, user: &str, at: i64| {
            store_into(
                &mut devices().lock().unwrap(),
                device,
                user,
                &body(device),
                at,
            );
        };
        store("mac", "u1", 1_000);
        store("linux", "u1", 1_000);
        store("old", "u1", 1_000 - FRESH_MS - 1);
        store("someone-else", "u2", 1_000);
        let seen = others("linux", "u1", 1_000);
        assert_eq!(seen.as_array().unwrap().len(), 1);
        assert_eq!(seen[0]["label"], "mac");
        assert_eq!(seen[0]["kind"], "desktop");
        assert_eq!(seen[0]["control"], "control");
        // unknown fields and agents without an id are dropped
        assert_eq!(
            seen[0]["agents"],
            json!([{"id":"s1","agent":"claude","name":"mac","busy":true,"done":false,"asleep":false}])
        );
    }
}
