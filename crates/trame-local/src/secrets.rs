use crate::db::Db;
use anyhow::{Result, anyhow};
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::Mutex,
};
use trame_core::trim;

static WRITER: Mutex<()> = Mutex::new(());

fn xdg_secrets_file() -> PathBuf {
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".config")
        });
    base.join("trame").join("secrets.json")
}

/// The secrets file for data root `root`: isolated under `root` in dev/demo runs,
/// otherwise `~/.config/trame/secrets.json` (or `TRAME_SECRETS_FILE`).
pub fn file(root: &Path) -> PathBuf {
    if let Some(path) = crate::demo::env_path("TRAME_SECRETS_FILE") {
        return path;
    }
    if crate::isolated_mode() || crate::demo::active() {
        return root.join("secrets.json");
    }
    xdg_secrets_file()
}

/// The secrets file paired with `settings_path`.
pub fn for_settings(settings_path: &Path) -> PathBuf {
    let root = settings_path.parent().unwrap_or_else(|| Path::new("."));
    file(root)
}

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
        .map_err(|_| anyhow!("secrets writer unavailable"))?;
    let mut next = read(path);
    mutate(&mut next)?;
    let parent = path
        .parent()
        .ok_or_else(|| anyhow!("secrets parent missing"))?;
    if !parent.exists() {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(parent)?;
    }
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

fn non_empty(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

pub fn hub_api_token(settings_path: &Path) -> Option<String> {
    non_empty(&read(&for_settings(settings_path))["hubApiToken"])
        .or_else(|| non_empty(&crate::settings::read(settings_path)["hubApiToken"]))
}

pub fn set_hub_api_token(settings_path: &Path, token: Option<&str>) -> Result<()> {
    let path = for_settings(settings_path);
    match token.map(trim).filter(|s| !s.is_empty()) {
        Some(token) => {
            update(&path, |s| {
                s["hubApiToken"] = json!(token);
                Ok(())
            })?;
        }
        None if path.exists() => {
            update(&path, |s| {
                if let Some(map) = s.as_object_mut() {
                    map.remove("hubApiToken");
                }
                Ok(())
            })?;
        }
        None => {}
    }
    Ok(())
}

pub fn bot_hook(root: &Path, name: &str, bot_id: &str) -> Option<String> {
    let all = read(&file(root));
    non_empty(&all["bots"][name]["hook"]).or_else(|| non_empty(&all["bots"][bot_id]["hook"]))
}

pub fn set_bot_hook(root: &Path, name: &str, bot_id: &str, secret: &str) -> Result<()> {
    update(&file(root), |s| {
        if !s["bots"].is_object() {
            s["bots"] = json!({});
        }
        if !s["bots"][name].is_object() {
            s["bots"][name] = json!({});
        }
        s["bots"][name]["hook"] = json!(secret);
        if bot_id != name
            && let Some(old) = s["bots"].get_mut(bot_id).and_then(Value::as_object_mut)
        {
            old.remove("hook");
            if old.is_empty()
                && let Some(bots) = s["bots"].as_object_mut()
            {
                bots.remove(bot_id);
            }
        }
        Ok(())
    })?;
    Ok(())
}

pub fn bot_slack_tokens(root: &Path, name: &str, bot_id: &str) -> Option<(String, String)> {
    let all = read(&file(root));
    let pair = |key: &str| {
        let slack = &all["bots"][key]["slack"];
        Some((
            non_empty(&slack["appToken"])?,
            non_empty(&slack["botToken"])?,
        ))
    };
    pair(name).or_else(|| pair(bot_id))
}

pub fn set_bot_slack_tokens(
    root: &Path,
    name: &str,
    bot_id: &str,
    app_token: &str,
    bot_token: &str,
) -> Result<()> {
    update(&file(root), |s| {
        if !s["bots"].is_object() {
            s["bots"] = json!({});
        }
        if !s["bots"][name].is_object() {
            s["bots"][name] = json!({});
        }
        s["bots"][name]["slack"] = json!({
            "appToken": app_token,
            "botToken": bot_token,
        });
        if bot_id != name
            && let Some(old) = s["bots"].get_mut(bot_id).and_then(Value::as_object_mut)
        {
            old.remove("slack");
            if old.is_empty()
                && let Some(bots) = s["bots"].as_object_mut()
            {
                bots.remove(bot_id);
            }
        }
        Ok(())
    })?;
    Ok(())
}

pub fn clear_bot_slack_tokens(root: &Path, name: &str, bot_id: &str) -> Result<()> {
    let path = file(root);
    if !path.exists() {
        return Ok(());
    }
    update(&path, |s| {
        for key in [name, bot_id] {
            if let Some(bot) = s["bots"].get_mut(key).and_then(Value::as_object_mut) {
                bot.remove("slack");
            }
        }
        Ok(())
    })?;
    Ok(())
}

pub fn rename_bot(root: &Path, old_name: &str, new_name: &str) -> Result<()> {
    if old_name == new_name {
        return Ok(());
    }
    let path = file(root);
    if !path.exists() {
        return Ok(());
    }
    update(&path, |s| {
        if let Some(bots) = s["bots"].as_object_mut()
            && let Some(entry) = bots.remove(old_name)
        {
            bots.insert(new_name.to_owned(), entry);
        }
        Ok(())
    })?;
    Ok(())
}

pub fn remove_bot(root: &Path, name: &str, bot_id: &str) -> Result<()> {
    let path = file(root);
    if !path.exists() {
        return Ok(());
    }
    update(&path, |s| {
        if let Some(bots) = s["bots"].as_object_mut() {
            bots.remove(name);
            bots.remove(bot_id);
        }
        Ok(())
    })?;
    Ok(())
}

/// The tokens of bot `bot_name`'s tools, by tool.
pub fn bot_tool_tokens(root: &Path, bot_name: &str) -> Value {
    read(&file(root))["bots"][bot_name]["tools"].take()
}

/// Keep `token` for tool `tool` of bot `bot_name`, or forget it when None.
pub fn set_bot_tool_token(
    root: &Path,
    bot_name: &str,
    tool: &str,
    token: Option<&str>,
) -> Result<()> {
    let path = file(root);
    if token.is_none() && !path.exists() {
        return Ok(());
    }
    update(&path, |s| {
        for key in ["bots", bot_name, "tools"] {
            let at = match key {
                "bots" => &mut *s,
                "tools" => &mut s["bots"][bot_name],
                _ => &mut s["bots"],
            };
            if !at[key].is_object() {
                at[key] = json!({});
            }
        }
        let tools = &mut s["bots"][bot_name]["tools"];
        match (token, tools.as_object_mut()) {
            (Some(token), _) => tools[tool] = json!(token),
            (None, Some(tools)) => drop(tools.remove(tool)),
            (None, None) => {}
        }
        Ok(())
    })?;
    Ok(())
}

pub fn bot_webhook_secret(root: &Path, bot_name: &str, webhook_name: &str) -> Option<String> {
    non_empty(&read(&file(root))["bots"][bot_name]["webhooks"][webhook_name])
}

pub fn set_bot_webhook_secret(
    root: &Path,
    bot_name: &str,
    webhook_name: &str,
    secret: &str,
) -> Result<()> {
    update(&file(root), |s| {
        if !s["bots"].is_object() {
            s["bots"] = json!({});
        }
        if !s["bots"][bot_name].is_object() {
            s["bots"][bot_name] = json!({});
        }
        if !s["bots"][bot_name]["webhooks"].is_object() {
            s["bots"][bot_name]["webhooks"] = json!({});
        }
        s["bots"][bot_name]["webhooks"][webhook_name] = json!(secret);
        Ok(())
    })?;
    Ok(())
}

pub fn rename_bot_webhook_secret(
    root: &Path,
    bot_name: &str,
    old_name: &str,
    new_name: &str,
) -> Result<()> {
    if old_name == new_name {
        return Ok(());
    }
    let path = file(root);
    if !path.exists() {
        return Ok(());
    }
    update(&path, |s| {
        if let Some(hooks) = s["bots"][bot_name]["webhooks"].as_object_mut()
            && let Some(val) = hooks.remove(old_name)
        {
            hooks.insert(new_name.to_owned(), val);
        }
        Ok(())
    })?;
    Ok(())
}

pub fn remove_bot_webhook_secret(root: &Path, bot_name: &str, webhook_name: &str) -> Result<()> {
    let path = file(root);
    if !path.exists() {
        return Ok(());
    }
    update(&path, |s| {
        if let Some(hooks) = s["bots"][bot_name]["webhooks"].as_object_mut() {
            hooks.remove(webhook_name);
        }
        Ok(())
    })?;
    Ok(())
}

pub fn slack_config_tokens(root: &Path, team_id: &str) -> Option<(String, String)> {
    let entry = &read(&file(root))["slackConfig"][team_id];
    Some((
        non_empty(&entry["refreshToken"])?,
        non_empty(&entry["accessToken"])?,
    ))
}

pub fn set_slack_config_tokens(
    root: &Path,
    team_id: &str,
    refresh_token: &str,
    access_token: &str,
) -> Result<()> {
    update(&file(root), |s| {
        if !s["slackConfig"].is_object() {
            s["slackConfig"] = json!({});
        }
        s["slackConfig"][team_id] = json!({
            "refreshToken": refresh_token,
            "accessToken": access_token,
        });
        Ok(())
    })?;
    Ok(())
}

pub fn remove_slack_config_tokens(root: &Path, team_id: &str) -> Result<()> {
    let path = file(root);
    if !path.exists() {
        return Ok(());
    }
    update(&path, |s| {
        if let Some(map) = s["slackConfig"].as_object_mut() {
            map.remove(team_id);
        }
        Ok(())
    })?;
    Ok(())
}

/// Move legacy secrets out of `settings.json` and local Postgres tables into `secrets.json`.
pub fn migrate(root: &Path, settings_path: &Path, db: &mut Db) -> Result<()> {
    if let Some(token) = non_empty(&crate::settings::read(settings_path)["hubApiToken"]) {
        let dest = for_settings(settings_path);
        update(&dest, |s| {
            if non_empty(&s["hubApiToken"]).is_none() {
                s["hubApiToken"] = json!(token);
            }
            Ok(())
        })?;
        crate::settings::update(settings_path, |s| {
            if let Some(map) = s.as_object_mut() {
                map.remove("hubApiToken");
            }
            Ok(())
        })?;
    }

    let bots = db.query("select id::text as id, name, hook from agent_bots", &[])?;
    for row in bots {
        let (Some(id), Some(name)) = (row["id"].as_str(), row["name"].as_str()) else {
            continue;
        };
        if let Some(hook) = non_empty(&row["hook"]) {
            if bot_hook(root, name, id).is_none() {
                set_bot_hook(root, name, id, &hook)?;
            }
            db.query(
                "update agent_bots set hook = '' where id = $1::uuid",
                &[json!(id)],
            )?;
        }
        // re-key any legacy UUID entry in secrets.json under the bot's name
        if id != name && read(&file(root))["bots"].get(id).is_some() {
            if let Some(hook) = non_empty(&read(&file(root))["bots"][id]["hook"]) {
                set_bot_hook(root, name, id, &hook)?;
            }
            if let Some((app, bot)) = {
                let s = &read(&file(root))["bots"][id]["slack"];
                non_empty(&s["appToken"]).zip(non_empty(&s["botToken"]))
            } {
                set_bot_slack_tokens(root, name, id, &app, &bot)?;
            }
        }
    }

    let slack_bots = db.query(
        "select b.id::text as bot_id, b.name, s.app_token, s.bot_token
           from agent_bot_slack s
           join agent_bots b on b.id = s.bot_id
          where s.app_token <> '' or s.bot_token <> ''",
        &[],
    )?;
    for row in slack_bots {
        if let (Some(id), Some(name), Some(app), Some(bot)) = (
            row["bot_id"].as_str(),
            row["name"].as_str(),
            non_empty(&row["app_token"]),
            non_empty(&row["bot_token"]),
        ) {
            if bot_slack_tokens(root, name, id).is_none() {
                set_bot_slack_tokens(root, name, id, &app, &bot)?;
            }
            db.query(
                "update agent_bot_slack set app_token = '', bot_token = '' where bot_id = $1::uuid",
                &[json!(id)],
            )?;
        }
    }

    let slack_cfg = db.query(
        "select team_id, refresh_token, access_token
           from agent_slack_config
          where refresh_token <> '' or access_token <> ''",
        &[],
    )?;
    for row in slack_cfg {
        if let (Some(team), Some(refresh), Some(access)) = (
            row["team_id"].as_str(),
            non_empty(&row["refresh_token"]),
            non_empty(&row["access_token"]),
        ) {
            if slack_config_tokens(root, team).is_none() {
                set_slack_config_tokens(root, team, &refresh, &access)?;
            }
            db.query(
                "update agent_slack_config set refresh_token = '', access_token = '' where team_id = $1",
                &[json!(team)],
            )?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn secrets_file_is_owner_only_and_round_trips_entries() {
        let root = crate::scratch_root(
            &crate::workspace().join(format!(".scratch/secrets-{}", uuid::Uuid::new_v4())),
        )
        .unwrap();
        let settings = root.join("settings.json");
        let path = file(&root);
        assert_eq!(path, root.join("secrets.json"));

        set_hub_api_token(&settings, Some("  tok-1  ")).unwrap();
        assert_eq!(hub_api_token(&settings).as_deref(), Some("tok-1"));
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );

        set_bot_hook(&root, "ada", "b1", "hook-1").unwrap();
        set_bot_slack_tokens(&root, "ada", "b1", "xapp-1", "xoxb-1").unwrap();
        set_slack_config_tokens(&root, "T1", "xoxe-1", "xoxe.xoxp-1").unwrap();

        assert_eq!(bot_hook(&root, "ada", "b1").as_deref(), Some("hook-1"));
        assert_eq!(
            bot_slack_tokens(&root, "ada", "b1"),
            Some(("xapp-1".into(), "xoxb-1".into()))
        );
        assert_eq!(
            slack_config_tokens(&root, "T1"),
            Some(("xoxe-1".into(), "xoxe.xoxp-1".into()))
        );

        rename_bot(&root, "ada", "grace").unwrap();
        assert_eq!(bot_hook(&root, "grace", "b1").as_deref(), Some("hook-1"));
        assert_eq!(
            bot_slack_tokens(&root, "grace", "b1"),
            Some(("xapp-1".into(), "xoxb-1".into()))
        );

        clear_bot_slack_tokens(&root, "grace", "b1").unwrap();
        assert_eq!(bot_slack_tokens(&root, "grace", "b1"), None);
        assert_eq!(bot_hook(&root, "grace", "b1").as_deref(), Some("hook-1"));

        remove_bot(&root, "grace", "b1").unwrap();
        assert_eq!(bot_hook(&root, "grace", "b1"), None);

        remove_slack_config_tokens(&root, "T1").unwrap();
        assert_eq!(slack_config_tokens(&root, "T1"), None);

        set_hub_api_token(&settings, None).unwrap();
        assert_eq!(hub_api_token(&settings), None);

        let _ = fs::remove_dir_all(&root);
    }
}
