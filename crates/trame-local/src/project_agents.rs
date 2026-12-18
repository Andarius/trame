use anyhow::Result;
use serde_json::{Map, Value, json};

use crate::db::Db;

const ME: &str = "(select user_id from devices where node_id=$1 and not deleted limit 1)";

/// This device's user's agent per project: `{project_id: {provider, account}}`.
fn mine(db: &mut Db) -> Result<Value> {
    let rows = db.query(
        &format!(
            "select project_id::text as project_id, provider, account from user_project_agents
             where user_id = {ME} and not deleted"
        ),
        &[json!(db.origin)],
    )?;
    let map: Map<String, Value> = rows
        .into_iter()
        .filter_map(|r| {
            let project = r["project_id"].as_str()?.to_owned();
            Some((
                project,
                json!({"provider": r["provider"], "account": r["account"]}),
            ))
        })
        .collect();
    Ok(Value::Object(map))
}

/// Saves the agent for `project_id`; the row id is derived from (user, project) so every node writes the same row.
fn save(db: &mut Db, body: &Value) -> Result<(u16, Value)> {
    let project = body["project_id"]
        .as_str()
        .filter(|p| crate::routes::valid_uuid(p));
    let provider = body["provider"]
        .as_str()
        .map(str::trim)
        .filter(|p| !p.is_empty() && p.len() <= 64);
    let account = body["account"].as_str().map(str::trim).unwrap_or_default();
    let (Some(project), Some(provider)) = (project, provider) else {
        return Ok((
            400,
            json!({"error":"project_id (uuid) and provider are required"}),
        ));
    };
    if account.len() > 128 {
        return Ok((400, json!({"error":"account is too long"})));
    }
    let saved = db.query(
        &format!(
            "insert into user_project_agents (id, user_id, project_id, provider, account, origin, updated_at)
             select md5(me.id::text || $2)::uuid, me.id, $2::uuid, $3, $4, $1, clock_timestamp()
             from (select {ME} as id) me where me.id is not null
             on conflict (id) do update set provider = excluded.provider, account = excluded.account,
               origin = excluded.origin, updated_at = excluded.updated_at, deleted = false
             returning id"
        ),
        &[json!(db.origin), json!(project), json!(provider), json!(account)],
    )?;
    // a device bound to no user keeps its choice locally only
    Ok((200, json!({"ok": !saved.is_empty()})))
}

pub fn handle(db: &mut Db, method: &str, path: &str, body: &Value) -> Option<Result<(u16, Value)>> {
    if path != "/api/project-agents" {
        return None;
    }
    Some(match method {
        "GET" => mine(db).map(|v| (200, v)),
        "POST" => save(db, body),
        _ => Ok((405, json!({"error":"method not allowed"}))),
    })
}
