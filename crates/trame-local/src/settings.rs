use anyhow::{Result, anyhow};
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    sync::Mutex,
};
use trame_core::trim;

static WRITER: Mutex<()> = Mutex::new(());

pub fn read(path: &Path) -> Value {
    fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}))
}

pub fn update(path: &Path, mutate: impl FnOnce(&mut Value) -> Result<()>) -> Result<Value> {
    let _guard = WRITER
        .lock()
        .map_err(|_| anyhow!("settings writer unavailable"))?;
    let mut next = read(path);
    mutate(&mut next)?;
    fs::create_dir_all(
        path.parent()
            .ok_or_else(|| anyhow!("settings parent missing"))?,
    )?;
    let temporary = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| -> Result<()> {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&temporary)?;
        file.write_all(serde_json::to_string_pretty(&next)?.as_bytes())?;
        file.sync_all()?;
        fs::rename(&temporary, path)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result?;
    Ok(next)
}

/// Saved board views: `{name, q, group}` with a name and a query, unique by name (case-insensitive, last wins).
pub fn normalize_board_views(raw: &Value) -> Value {
    let mut out: Vec<Value> = Vec::new();
    for v in raw.as_array().into_iter().flatten() {
        let name = trim(v["name"].as_str().unwrap_or(""));
        let q = trim(v["q"].as_str().unwrap_or(""));
        if name.is_empty() || q.is_empty() {
            continue;
        }
        let group = v["group"]
            .as_str()
            .filter(|g| matches!(*g, "story" | "project" | "tag"))
            .unwrap_or("none");
        out.retain(|o| !o["name"].as_str().unwrap_or("").eq_ignore_ascii_case(name));
        out.push(json!({"name": name, "q": q, "group": group}));
    }
    json!(out)
}

const PROJECT_SHELLS: &[&str] = &["mission"];
const PROJECT_RANGES: &[&str] = &["7", "30", "90", "365"];
const PROJECT_WIDGETS: &[&str] = &[
    "triage",
    "kpis",
    "open-us",
    "open-tickets",
    "oldest",
    "age-radar",
    "in-progress",
    "repos",
    "notes-docs",
    "graph",
    "timeline",
    "time",
    "insights.heatmap",
    "insights.spend",
    "insights.models",
    "insights.top-cards",
    "insights.tags",
];

fn normalize_project_slots(raw: &Value) -> Option<serde_json::Map<String, Value>> {
    let map = raw.as_object()?;
    let mut out = serde_json::Map::new();
    for (slot, list) in map {
        let slot = trim(slot);
        if slot.is_empty() || slot.len() > 24 {
            continue;
        }
        let Some(arr) = list.as_array() else {
            continue;
        };
        let mut widgets: Vec<Value> = Vec::new();
        for item in arr {
            let Some(w) = item.as_str().filter(|s| PROJECT_WIDGETS.contains(s)) else {
                continue;
            };
            if !widgets.iter().any(|existing| existing.as_str() == Some(w)) {
                widgets.push(json!(w));
            }
        }
        out.insert(slot.to_owned(), Value::Array(widgets));
    }
    (!out.is_empty()).then_some(out)
}

#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "stalledDays is rounded and clamped to 1.0..=90.0"
)]
fn normalize_project_view(raw: &Value, fill_defaults: bool) -> serde_json::Map<String, Value> {
    let mut out = serde_json::Map::new();
    let shell = raw["shell"].as_str().filter(|s| PROJECT_SHELLS.contains(s));
    if let Some(s) = shell.or(fill_defaults.then_some("mission")) {
        out.insert("shell".into(), json!(s));
    }
    let range = raw["range"].as_str().filter(|r| PROJECT_RANGES.contains(r));
    if let Some(r) = range.or(fill_defaults.then_some("30")) {
        out.insert("range".into(), json!(r));
    }
    let stalled = raw["stalledDays"]
        .as_f64()
        .filter(|n| n.is_finite())
        .map(|n| n.round().clamp(1.0, 90.0) as u32);
    if let Some(d) = stalled.or(fill_defaults.then_some(7)) {
        out.insert("stalledDays".into(), json!(d));
    }
    if let Some(b) = raw["triageCollapsed"]
        .as_bool()
        .or(fill_defaults.then_some(true))
    {
        out.insert("triageCollapsed".into(), json!(b));
    }
    if let Some(slots) = normalize_project_slots(&raw["slots"]) {
        out.insert("slots".into(), Value::Object(slots));
    }
    out
}

/// Configurable project page views: global `default` plus per-project `overrides` keyed by page id.
pub fn normalize_project_views(raw: &Value) -> Value {
    let default = normalize_project_view(&raw["default"], true);
    let mut overrides = serde_json::Map::new();
    if let Some(map) = raw["overrides"].as_object() {
        for (id, cfg) in map {
            let id = trim(id);
            if id.is_empty() {
                continue;
            }
            let normalized = normalize_project_view(cfg, false);
            if !normalized.is_empty() {
                overrides.insert(id.to_owned(), Value::Object(normalized));
            }
        }
    }
    json!({"default": default, "overrides": overrides})
}

#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "bounded() clamps to 1..=240 and is integral"
)]
pub fn normalize_agent_presence(raw: &Value) -> Value {
    fn bounded(v: &Value, default: f64, low: f64, high: f64) -> f64 {
        let n = v.as_f64().or_else(|| {
            v.as_str()
                .filter(|s| !trim(s).is_empty())
                .and_then(crate::routes::number)
        });
        n.filter(|n| n.is_finite())
            .map(|n| (n + 0.5).floor().clamp(low, high))
            .unwrap_or(default)
    }
    let live = bounded(&raw["liveMinutes"], 2.0, 1.0, 30.0);
    json!({"marker":if raw["marker"]=="rail"{"rail"}else{"ring"},"activity":match raw["activity"].as_str(){Some("hover")=>"hover",Some("off")=>"off",_=>"always"},
        "fields":{"harness":raw["fields"]["harness"]!=false,"provider":raw["fields"]["provider"]!=false,"model":raw["fields"]["model"]!=false,"tokens":raw["fields"]["tokens"]!=false,"step":raw["fields"]["step"]!=false},
        "chip":raw["chip"]!=false,"tint":raw["tint"]!=false,"timer":raw["timer"]!=false,"motion":raw["motion"]!=false,"liveMinutes":live as u32,"staleMinutes":bounded(&raw["staleMinutes"],30.0,live.max(5.0),240.0) as u32})
}

/// Default launch mode for Gemini (`agy`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AgyLaunchMode {
    #[default]
    Default,
    Auto,
    Skip,
}

impl AgyLaunchMode {
    pub fn from_settings(raw: &Value) -> Self {
        match raw["agyMode"].as_str() {
            Some("auto") => Self::Auto,
            Some("skip") => Self::Skip,
            Some("default") => Self::Default,
            _ if raw["agySandboxSkipPermissions"].as_bool() == Some(true) => Self::Skip,
            _ => Self::Default,
        }
    }

    /// The mode a run starts in: one another machine started never skips every approval.
    #[must_use]
    pub fn for_start(self, remote: bool) -> Self {
        if remote && self == Self::Skip {
            Self::Auto
        } else {
            self
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "default" => Some(Self::Default),
            "auto" => Some(Self::Auto),
            "skip" => Some(Self::Skip),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::Auto => "auto",
            Self::Skip => "skip",
        }
    }

    /// Flags for interactive `agy` terminal sessions.
    pub fn terminal_args(self) -> &'static [&'static str] {
        match self {
            Self::Default => &[],
            Self::Auto => &["--sandbox", "--mode", "auto"],
            Self::Skip => &["--sandbox", "--dangerously-skip-permissions"],
        }
    }

    /// Flags for `agy acp` (Agent View; `agy acp` does not accept `--mode`).
    pub fn acp_args(self) -> &'static [&'static str] {
        match self {
            Self::Default => &[],
            Self::Auto => &["--sandbox"],
            Self::Skip => &["--sandbox", "--dangerously-skip-permissions"],
        }
    }
}

pub fn agy_mode(root: &Path) -> AgyLaunchMode {
    AgyLaunchMode::from_settings(&read(&crate::settings_file(root)))
}

/// Inserts the configured Gemini launch flags into an `agy` command.
pub fn agy_command(root: &Path, command: &str) -> String {
    agy_command_with(agy_mode(root), command)
}

fn agy_command_with(mode: AgyLaunchMode, command: &str) -> String {
    let args = mode.terminal_args();
    if args.is_empty() {
        return command.to_owned();
    }
    let flags = args.join(" ");
    if command == "agy" {
        return format!("agy {flags}");
    }
    if let Some(rest) = command.strip_prefix("agy ") {
        if rest
            .split_whitespace()
            .any(|a| matches!(a, "--sandbox" | "--mode" | "--dangerously-skip-permissions"))
        {
            return command.to_owned();
        }
        return format!("agy {flags} {rest}");
    }
    command.to_owned()
}

pub fn terminal_limit(raw: &Value) -> usize {
    raw.as_u64()
        .and_then(|n| usize::try_from(n).ok())
        .map_or(32, |n| n.clamp(8, 256))
}

/// Minutes an agent idles before Trame suspends it: settings' `autoSuspendMinutes`, 0 (off) when unset, else 15..=10080.
pub fn auto_suspend_minutes(raw: &Value) -> u64 {
    raw.as_u64()
        .map_or(0, |n| if n == 0 { 0 } else { n.clamp(15, 10_080) })
}

pub fn expand(value: &str) -> PathBuf {
    let value = trim(value);
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
    if value == "~" {
        PathBuf::from(home)
    } else if let Some(rest) = value.strip_prefix("~/") {
        PathBuf::from(home).join(rest)
    } else {
        PathBuf::from(value)
    }
}

fn strings(value: &Value) -> Result<Vec<String>> {
    value
        .as_array()
        .map(|values| {
            values
                .iter()
                .map(|v| {
                    v.as_str()
                        .map(|s| trim(s).to_owned())
                        .ok_or_else(|| anyhow!("p.trim is not a function"))
                })
                .filter(|s| s.as_ref().map_or(true, |s| !s.is_empty()))
                .collect()
        })
        .unwrap_or_else(|| Ok(Vec::new()))
}

pub fn explore(path: &Path) -> Result<Value> {
    let s = read(path);
    let local_hub = trim(s["hubApi"].as_str().unwrap_or(""));
    let env_hub = std::env::var("TRACKER_HUB_API").unwrap_or_default();
    let hub = if local_hub.is_empty() {
        env_hub.as_str()
    } else {
        local_hub
    };
    let source = if !local_hub.is_empty() {
        json!("settings")
    } else if !env_hub.is_empty() {
        json!("env")
    } else {
        Value::Null
    };
    let token = if !local_hub.is_empty() {
        crate::secrets::hub_api_token(path).is_some()
    } else {
        !std::env::var("TRACKER_HUB_API_TOKEN")
            .unwrap_or_default()
            .is_empty()
    };
    let has_paths = s["reportPaths"].is_array();
    let paths = if has_paths {
        strings(&s["reportPaths"])?
    } else {
        std::env::var("TRACKER_REPORT_PATHS")
            .ok()
            .filter(|_| !crate::demo::active())
            .unwrap_or_default()
            .split(':')
            .map(trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect()
    };
    let embed_hosts = if s["embedHosts"].is_array() {
        strings(&s["embedHosts"])?
    } else {
        std::env::var("TRACKER_EMBED_HOSTS")
            .unwrap_or_default()
            .split(',')
            .map(trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect()
    };
    let agy_mode = AgyLaunchMode::from_settings(&s);
    Ok(
        json!({"paths":paths.iter().map(|s|expand(s).to_string_lossy().into_owned()).collect::<Vec<_>>(),"ignore":strings(&s["ignorePaths"])?,"starred":strings(&s["starredPaths"])?,"htmlFilter":if s["htmlFilter"]=="all"{"all"}else{"smart"},"source":if has_paths{"settings"}else{"env"},"hubApi":hub,"hubSource":source,"hubHasToken":token,"authorName":trim(s["authorName"].as_str().unwrap_or("")),"authorAvatar":trim(s["authorAvatar"].as_str().unwrap_or("")),"agentPresence":normalize_agent_presence(&s["agentPresence"]),"terminalLimit":terminal_limit(&s["terminalLimit"]),"autoSuspendMinutes":auto_suspend_minutes(&s["autoSuspendMinutes"]),"relayWake":s["relayWake"] != false,"agyMode":agy_mode.as_str(),"agySandboxSkipPermissions":agy_mode == AgyLaunchMode::Skip,"remoteControl":crate::remote::mode(&s["remoteControl"]),"remoteAllowedRoots":strings(&s["remoteAllowedRoots"])?,"remoteSandbox":s["remoteSandbox"] == true,"boardViews":normalize_board_views(&s["boardViews"]),"projectViews":normalize_project_views(&s["projectViews"]),"embedHosts":embed_hosts.iter().map(|h| h.to_lowercase()).collect::<Vec<_>>(),"artifactHosts":strings(&s["artifactHosts"])?.iter().map(|h| h.to_lowercase()).collect::<Vec<_>>()}),
    )
}

pub fn save_explore(path: &Path, patch: &Value) -> Result<()> {
    update(path, |s| {
        for key in [
            "reportPaths",
            "ignorePaths",
            "starredPaths",
            "remoteAllowedRoots",
        ] {
            if patch[key].is_array() {
                s[key] = json!(strings(&patch[key])?);
            }
        }
        for key in ["embedHosts", "artifactHosts"] {
            if patch[key].is_array() {
                s[key] = json!(
                    strings(&patch[key])?
                        .iter()
                        .map(|h| h.to_lowercase())
                        .collect::<Vec<_>>()
                );
            }
        }
        if matches!(patch["htmlFilter"].as_str(), Some("smart" | "all")) {
            s["htmlFilter"] = patch["htmlFilter"].clone();
        }
        for key in ["authorName", "authorAvatar"] {
            if let Some(v) = patch[key].as_str() {
                let v = trim(v);
                if v.is_empty() {
                    s.as_object_mut().unwrap().remove(key);
                } else {
                    s[key] = json!(v);
                }
            }
        }
        if patch["boardViews"].is_array() {
            s["boardViews"] = normalize_board_views(&patch["boardViews"]);
        }
        if patch["projectViews"].is_object() {
            s["projectViews"] = normalize_project_views(&patch["projectViews"]);
        }
        if let Some(v) = patch.get("agentPresence") {
            s["agentPresence"] = normalize_agent_presence(v);
        }
        if patch["terminalLimit"].is_number() {
            s["terminalLimit"] = json!(terminal_limit(&patch["terminalLimit"]));
        }
        if patch["autoSuspendMinutes"].is_number() {
            s["autoSuspendMinutes"] = json!(auto_suspend_minutes(&patch["autoSuspendMinutes"]));
        }
        if let Some(on) = patch["relayWake"].as_bool() {
            s["relayWake"] = json!(on);
        }
        if let Some(mode) = patch["agyMode"].as_str().and_then(AgyLaunchMode::parse) {
            s["agyMode"] = json!(mode.as_str());
            s["agySandboxSkipPermissions"] = json!(mode == AgyLaunchMode::Skip);
        } else if let Some(v) = patch["agySandboxSkipPermissions"].as_bool() {
            let mode = if v {
                AgyLaunchMode::Skip
            } else {
                AgyLaunchMode::Default
            };
            s["agyMode"] = json!(mode.as_str());
            s["agySandboxSkipPermissions"] = json!(v);
        }
        if patch["remoteControl"].is_string() {
            s["remoteControl"] = json!(crate::remote::mode(&patch["remoteControl"]));
        }
        if let Some(on) = patch["remoteSandbox"].as_bool() {
            s["remoteSandbox"] = json!(on);
        }
        if let Some(url) = patch["hubApi"].as_str() {
            let url = trim(url).strip_suffix('/').unwrap_or(trim(url));
            if url.is_empty() {
                s.as_object_mut().unwrap().remove("hubApi");
                s.as_object_mut().unwrap().remove("hubApiToken");
                crate::secrets::set_hub_api_token(path, None)?;
            } else {
                s["hubApi"] = json!(url);
                let token = trim(patch["hubApiToken"].as_str().unwrap_or(""));
                if !token.is_empty() {
                    s.as_object_mut().unwrap().remove("hubApiToken");
                    crate::secrets::set_hub_api_token(path, Some(token))?;
                }
            }
        }
        Ok(())
    })?;
    if patch["remoteControl"].is_string() {
        crate::remote::changed();
    }
    Ok(())
}

pub fn plugin(path: &Path, id: &str) -> Value {
    read(path)["plugins"]
        .get(id)
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}))
}

pub fn hub_api(path: &Path) -> Option<(String, String)> {
    let s = read(path);
    let url = s["hubApi"]
        .as_str()
        .map(trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| std::env::var("TRACKER_HUB_API").unwrap_or_default());
    let token = crate::secrets::hub_api_token(path)
        .unwrap_or_else(|| std::env::var("TRACKER_HUB_API_TOKEN").unwrap_or_default());
    if url.is_empty() || token.is_empty() {
        None
    } else {
        Some((url.strip_suffix('/').unwrap_or(&url).to_owned(), token))
    }
}

pub fn link_base(path: &Path) -> Option<String> {
    let s = read(path);
    let explicit = s["linkBase"]
        .as_str()
        .map(trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| std::env::var("TRACKER_LINK_BASE").unwrap_or_default());
    if !explicit.is_empty() {
        return Some(explicit.strip_suffix('/').unwrap_or(&explicit).to_owned());
    }
    let (hub, _) = hub_api(path)?;
    let mut url = reqwest::Url::parse(&hub).ok()?;
    url.set_port(Some(8444)).ok()?;
    Some(url.origin().ascii_serialization())
}
pub fn save_plugin(path: &Path, id: &str, patch: &Value) -> Result<()> {
    update(path, |s| {
        if !s["plugins"].is_object() {
            s["plugins"] = json!({});
        }
        if !s["plugins"][id].is_object() {
            s["plugins"][id] = json!({});
        }
        if let Some(patch) = patch.as_object() {
            s["plugins"][id]
                .as_object_mut()
                .unwrap()
                .extend(patch.clone());
        }
        Ok(())
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    #[test]
    fn embed_and_artifact_hosts_are_trimmed_lowercased_and_persisted() {
        let root = crate::scratch_root(
            &crate::workspace().join(format!(".scratch/settings-{}", uuid::Uuid::new_v4())),
        )
        .unwrap();
        let file = root.join("settings.json");
        for key in ["embedHosts", "artifactHosts"] {
            save_explore(&file, &json!({key:[" Grafana.Example.com ", ""]})).unwrap();
            assert_eq!(
                explore(&file).unwrap()[key],
                json!(["grafana.example.com"]),
                "{key}"
            );
            save_explore(&file, &json!({key:[]})).unwrap();
            assert_eq!(explore(&file).unwrap()[key], json!([]), "{key}");
        }
    }
    #[test]
    fn settings_preserve_unknown_fields_hide_secrets_and_write_private_atomic_files() {
        let root = crate::scratch_root(
            &crate::workspace().join(format!(".scratch/settings-{}", uuid::Uuid::new_v4())),
        )
        .unwrap();
        let file = root.join("settings.json");
        update(&file, |s| {
            *s = json!({"other":{"kept":true},"hubApiToken":"fixture-secret"});
            Ok(())
        })
        .unwrap();
        save_explore(
            &file,
            &json!({"hubApi":"https://fixture.invalid/","hubApiToken":"","authorName":" Writer "}),
        )
        .unwrap();
        let s = read(&file);
        assert_eq!(s["other"], json!({"kept":true}));
        assert_eq!(
            crate::secrets::hub_api_token(&file).as_deref(),
            Some("fixture-secret")
        );
        save_explore(
            &file,
            &json!({"hubApi":"https://fixture.invalid/","hubApiToken":"new-secret"}),
        )
        .unwrap();
        assert!(read(&file).get("hubApiToken").is_none());
        assert_eq!(
            crate::secrets::hub_api_token(&file).as_deref(),
            Some("new-secret")
        );
        let public = explore(&file).unwrap();
        assert_eq!(public["hubApi"], "https://fixture.invalid");
        assert_eq!(public["authorName"], "Writer");
        assert_eq!(public["hubHasToken"], true);
        assert!(public.get("hubApiToken").is_none());
        assert_eq!(
            fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(
            update(&file, |s| {
                s["other"] = Value::Null;
                Err(anyhow!("rejected"))
            })
            .is_err()
        );
        assert_eq!(read(&file)["other"], json!({"kept":true}));
        save_plugin(&file, "test", &json!({"enabled":true})).unwrap();
        assert_eq!(plugin(&file, "test")["enabled"], true);
        save_explore(&file, &json!({"hubApi":"","authorName":""})).unwrap();
        assert!(read(&file).get("hubApiToken").is_none());
        assert!(crate::secrets::hub_api_token(&file).is_none());
        assert!(read(&file).get("authorName").is_none());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn agent_presence_settings_drop_unknown_keys_and_clamp() {
        let v = normalize_agent_presence(
            &json!({"marker":"rail","activity":"off","fields":{"tokens":false},"liveMinutes":"9.5","staleMinutes":2,"chip":false,"unknown":1}),
        );
        assert_eq!(v["liveMinutes"], 10);
        assert_eq!(v["staleMinutes"], 10);
        assert_eq!(v["fields"]["tokens"], false);
        assert_eq!(v["fields"]["model"], true);
        assert_eq!(v["chip"], false);
        assert_eq!(v["marker"], "rail");
        assert_eq!(v["activity"], "off");
        assert!(v.get("unknown").is_none());
        assert_eq!(normalize_agent_presence(&Value::Null)["liveMinutes"], 2);
    }
    #[test]
    fn terminal_limit_defaults_and_clamps() {
        for (raw, limit) in [
            (Value::Null, 32),
            (json!(-1), 32),
            (json!(2.5), 32),
            (json!(0), 8),
            (json!(64), 64),
            (json!(100_000), 256),
        ] {
            assert_eq!(terminal_limit(&raw), limit, "{raw}");
        }
    }

    #[test]
    fn auto_suspend_minutes_off_by_default_and_clamped() {
        for (raw, minutes) in [
            (Value::Null, 0),
            (json!(0), 0),
            (json!(-5), 0),
            (json!(1), 15),
            (json!(60), 60),
            (json!(1_000_000), 10_080),
        ] {
            assert_eq!(auto_suspend_minutes(&raw), minutes, "{raw}");
        }
    }

    #[test]
    fn agy_command_applies_configured_mode() {
        assert_eq!(agy_command_with(AgyLaunchMode::Default, "agy"), "agy");
        assert_eq!(
            agy_command_with(AgyLaunchMode::Auto, "agy"),
            "agy --sandbox --mode auto"
        );
        assert_eq!(
            agy_command_with(AgyLaunchMode::Auto, "agy --resume abc"),
            "agy --sandbox --mode auto --resume abc"
        );
        assert_eq!(
            agy_command_with(AgyLaunchMode::Skip, "agy"),
            "agy --sandbox --dangerously-skip-permissions"
        );
        assert_eq!(
            agy_command_with(AgyLaunchMode::Skip, "agy --resume abc"),
            "agy --sandbox --dangerously-skip-permissions --resume abc"
        );
        assert_eq!(
            agy_command_with(AgyLaunchMode::Auto, "agy --sandbox --resume abc"),
            "agy --sandbox --resume abc"
        );
        assert_eq!(
            agy_command_with(AgyLaunchMode::Auto, "agy --mode plan --resume abc"),
            "agy --mode plan --resume abc"
        );
        assert_eq!(
            agy_command_with(AgyLaunchMode::Skip, "claude --resume abc"),
            "claude --resume abc"
        );
        assert_eq!(
            AgyLaunchMode::from_settings(&json!({"agySandboxSkipPermissions": true})),
            AgyLaunchMode::Skip
        );
        assert_eq!(
            AgyLaunchMode::from_settings(
                &json!({"agyMode": "auto", "agySandboxSkipPermissions": true})
            ),
            AgyLaunchMode::Auto
        );
        assert_eq!(AgyLaunchMode::Auto.acp_args(), &["--sandbox"]);
        // a run another machine started never skips every approval
        for (mode, remote, want) in [
            (AgyLaunchMode::Skip, true, AgyLaunchMode::Auto),
            (AgyLaunchMode::Skip, false, AgyLaunchMode::Skip),
            (AgyLaunchMode::Default, true, AgyLaunchMode::Default),
        ] {
            assert_eq!(mode.for_start(remote), want);
        }
    }

    #[test]
    fn project_views_normalize_clamp_strip_and_roundtrip() {
        let v = normalize_project_views(&json!({
            "default": {"shell": "bogus", "range": "30", "stalledDays": 999, "triageCollapsed": false},
            "overrides": {
                " 0195-proj ": {
                    "shell": "mission",
                    "stalledDays": 0,
                    "slots": {"top": ["kpis", "bogus", "kpis"], "empty": []}
                },
                "empty-override": {"shell": "nope"}
            }
        }));
        assert_eq!(v["default"]["shell"], "mission");
        assert_eq!(v["default"]["stalledDays"], 90);
        assert_eq!(v["default"]["triageCollapsed"], false);
        assert_eq!(v["overrides"]["0195-proj"]["shell"], "mission");
        assert_eq!(v["overrides"]["0195-proj"]["stalledDays"], 1);
        assert_eq!(v["overrides"]["0195-proj"]["slots"]["top"], json!(["kpis"]));
        assert_eq!(v["overrides"]["0195-proj"]["slots"]["empty"], json!([]));
        assert!(v["overrides"].get("empty-override").is_none());

        let root = crate::scratch_root(
            &crate::workspace().join(format!(".scratch/settings-{}", uuid::Uuid::new_v4())),
        )
        .unwrap();
        let file = root.join("settings.json");
        save_explore(&file, &json!({"projectViews": v})).unwrap();
        assert_eq!(explore(&file).unwrap()["projectViews"], v);
        fs::remove_dir_all(root).unwrap();
    }
}
