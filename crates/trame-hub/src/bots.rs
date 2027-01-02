mod claims;
mod history;
mod slack;
#[cfg(test)]
mod tests;

use crate::validate;
use anyhow::Result;
use postgres::{Client, Row};
use serde_json::{Value, json};
use trame_local::{db::Db, fleet, shared_bots};

pub(crate) const BODY_LIMIT: usize = 1024 * 1024;

type Reply = (u16, Value);

pub(crate) fn ensure_schema(client: &mut Client) -> Result<()> {
    client.batch_execute(
        "CREATE TABLE IF NOT EXISTS shared_bots (
            user_id uuid NOT NULL,
            id uuid NOT NULL,
            source_device text NOT NULL,
            revision bigint NOT NULL CHECK (revision > 0),
            definition jsonb,
            effective_minute bigint NOT NULL,
            deleted_at timestamptz,
            PRIMARY KEY (user_id, id)
         );
         CREATE TABLE IF NOT EXISTS shared_bot_schedule_ids (
            user_id uuid NOT NULL,
            schedule_id uuid NOT NULL,
            bot_id uuid NOT NULL,
            PRIMARY KEY (user_id, schedule_id),
            FOREIGN KEY (user_id, bot_id) REFERENCES shared_bots (user_id, id)
         );
         CREATE INDEX IF NOT EXISTS shared_bot_schedule_ids_bot
            ON shared_bot_schedule_ids (user_id, bot_id);",
    )?;
    claims::ensure_schema(client)?;
    history::ensure_schema(client)?;
    slack::ensure_schema(client)
}

struct Bot {
    id: String,
    revision: i64,
    definition: Option<Value>,
    effective_minute: i64,
    source: String,
    deleted_at: Option<i64>,
}

impl Bot {
    fn from_row(row: &Row) -> Self {
        Self {
            id: row.get(0),
            revision: row.get(1),
            definition: row.get(2),
            effective_minute: row.get(3),
            source: row.get(4),
            deleted_at: row.get(5),
        }
    }
}

fn error(status: u16, error: &str) -> Reply {
    (status, json!({"error": error}))
}

fn missing() -> Reply {
    error(404, "no such shared bot")
}

fn conflict(bot: Option<&Bot>) -> Reply {
    (
        409,
        json!({
            "error": "shared bot revision conflict",
            "revision": bot.map_or(0, |bot| bot.revision),
            "definition": bot.and_then(|bot| bot.definition.as_ref()),
        }),
    )
}

fn load(client: &mut Client, user: &str, id: &str) -> Result<Option<Bot>> {
    load_locked(client, user, id, false)
}

fn load_locked(client: &mut Client, user: &str, id: &str, for_edit: bool) -> Result<Option<Bot>> {
    let lock = if for_edit {
        "FOR NO KEY UPDATE"
    } else {
        "FOR SHARE"
    };
    Ok(client
        .query_opt(
            &format!(
                "SELECT id::text, revision, definition, effective_minute, source_device,
                             floor(extract(epoch FROM deleted_at))::bigint FROM shared_bots
                       WHERE user_id = $1::text::uuid AND id = $2::text::uuid {lock}"
            ),
            &[&user, &id],
        )?
        .as_ref()
        .map(Bot::from_row))
}

fn server_now(client: &mut Client) -> Result<i64> {
    Ok(client
        .query_one(
            "SELECT floor(extract(epoch FROM clock_timestamp()))::bigint",
            &[],
        )?
        .get(0))
}

pub(crate) fn handle(db: &mut Db, user: &str, device: &str, body: &Value) -> Result<Reply> {
    let Some(op) = body["op"].as_str() else {
        return Ok(error(400, "op is required"));
    };
    let client = &mut db.client;
    if op == "list" {
        return list(client, user, device);
    }
    let Ok(id) = validate::row_id(body.get("id")) else {
        return Ok(error(400, "id must be a UUID"));
    };
    if op == "runs" {
        return history::sync(client, user, device, &id, &body["runs"]);
    }
    let Some(revision) = body["revision"].as_i64().filter(|n| *n >= 0) else {
        return Ok(error(400, "revision must be a nonnegative integer"));
    };
    match op {
        "save" => save(client, user, device, &id, revision, body),
        "delete" => delete(client, user, device, &id, revision, body.get("slackAfter")),
        "claim" => claims::claim(client, user, device, &id, revision, body),
        "slack" | "seedSlack" => slack::handle(client, user, device, &id, revision, body),
        _ => Ok(error(400, "invalid bot sync operation")),
    }
}

fn list(client: &mut Client, user: &str, device: &str) -> Result<Reply> {
    let devices = claims::enrolled_devices(client, user)?;
    let bots = client
        .query(
            "SELECT id::text, revision, definition, source_device FROM shared_bots
              WHERE user_id = $1::text::uuid AND definition IS NOT NULL ORDER BY id",
            &[&user],
        )?
        .into_iter()
        .map(|row| {
            let id: String = row.get(0);
            let revision: i64 = row.get(1);
            let definition: Value = row.get(2);
            let source: String = row.get(3);
            let statuses = claims::statuses(user, &id, revision, &devices);
            json!({"id": id, "revision": revision, "definition": definition,
                   "source": source, "devices": statuses})
        })
        .collect::<Vec<_>>();
    Ok((
        200,
        json!({"bots": bots, "device": device, "user": user, "now": server_now(client)?}),
    ))
}

fn save(
    client: &mut Client,
    user: &str,
    device: &str,
    id: &str,
    revision: i64,
    body: &Value,
) -> Result<Reply> {
    let definition = &body["definition"];
    let local_next = match body.get("localThrough") {
        None => 0,
        Some(v) => match v
            .as_i64()
            .filter(|at| *at >= 0 && *at % 60 == 0)
            .and_then(|at| at.checked_add(60))
        {
            Some(next) => next,
            None => return Ok(error(400, "invalid local schedule boundary")),
        },
    };
    if let Err(issue) = shared_bots::validate(definition) {
        return Ok(error(400, &issue));
    }
    let row = if revision == 0 {
        client.query_opt(
            "INSERT INTO shared_bots (user_id, id, source_device, revision, definition, effective_minute)
             VALUES ($1::text::uuid, $2::text::uuid, $3, 1, $4,
                    greatest($5::bigint, floor(extract(epoch FROM clock_timestamp()) / 60)::bigint * 60 + 60))
             ON CONFLICT (user_id, id) DO NOTHING RETURNING id::text, revision, source_device",
            &[&user, &id, &device, definition, &local_next],
        )?
    } else {
        let Some(current) = load_locked(client, user, id, true)? else {
            return Ok(conflict(None));
        };
        if current.revision != revision
            || (current.definition.is_none() && current.source != device)
        {
            return Ok(conflict(Some(&current)));
        }
        if let Some(listener) = definition["listener"].as_str().filter(|listener| {
            definition["slack"] == true
                && current.definition.as_ref().is_some_and(|old| {
                    old["slack"] == true && old["listener"].as_str() != Some(*listener)
                })
        }) {
            let ready = fleet::bot_status(user, listener, &current.id).is_some_and(|status| {
                status["revision"].as_i64() == Some(revision)
                    && status["enabled"] == true
                    && status["slackReady"] == true
            });
            if !ready || !claims::device_is_enrolled(client, user, listener)? {
                return Ok(error(409, "new Slack listener must be enabled and ready"));
            }
        }
        client.query_opt(
            "UPDATE shared_bots SET revision = revision + 1, definition = $4, deleted_at = NULL,
                    effective_minute = CASE WHEN definition IS NULL
                        OR definition->'schedules' IS DISTINCT FROM $4::jsonb->'schedules'
                        THEN greatest(effective_minute, $6::bigint, floor(extract(epoch FROM clock_timestamp()) / 60)::bigint * 60 + 60)
                        ELSE effective_minute END
              WHERE user_id = $1::text::uuid AND id = $2::text::uuid AND revision = $3
                AND (definition IS NOT NULL OR source_device = $5)
              RETURNING id::text, revision, source_device",
            &[&user, &id, &revision, definition, &device,&local_next],
        )?
    };
    let Some(row) = row else {
        return Ok(conflict(load(client, user, id)?.as_ref()));
    };
    if !reserve_schedule_ids(client, user, id, definition)? {
        return Ok(error(409, "schedule ID belongs to another bot"));
    }
    let id: String = row.get(0);
    let revision: i64 = row.get(1);
    let source: String = row.get(2);
    Ok((
        200,
        json!({"id": id, "revision": revision, "definition": definition, "source": source}),
    ))
}

fn reserve_schedule_ids(
    client: &mut Client,
    user: &str,
    id: &str,
    definition: &Value,
) -> Result<bool> {
    let schedules: Vec<_> = definition["schedules"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|value| value["id"].as_str())
        .collect();
    if schedules.is_empty() {
        return Ok(true);
    }
    client.execute(
        "INSERT INTO shared_bot_schedule_ids (user_id, bot_id, schedule_id)
         SELECT $1::text::uuid, $2::text::uuid, x.schedule_id::uuid
           FROM unnest($3::text[]) x(schedule_id) ORDER BY x.schedule_id::uuid
         ON CONFLICT (user_id, schedule_id) DO NOTHING",
        &[&user, &id, &schedules],
    )?;
    Ok(client
        .query_opt(
            "SELECT 1 FROM shared_bot_schedule_ids WHERE user_id = $1::text::uuid
                AND bot_id <> $2::text::uuid AND schedule_id = ANY($3::text[]::uuid[]) LIMIT 1",
            &[&user, &id, &schedules],
        )?
        .is_none())
}

/// Refuse a first save of `id` still on its way from `device`, whose share was never accepted.
fn cancel(client: &mut Client, user: &str, device: &str, id: &str) -> Result<()> {
    client.execute(
        "INSERT INTO shared_bots (user_id, id, source_device, revision, effective_minute, deleted_at)
         VALUES ($1::text::uuid, $2::text::uuid, $3, 1, 0, clock_timestamp())
         ON CONFLICT (user_id, id) DO UPDATE SET revision = shared_bots.revision + 1
          WHERE shared_bots.definition IS NULL AND shared_bots.source_device = excluded.source_device",
        &[&user, &id, &device],
    )?;
    Ok(())
}

fn delete(
    client: &mut Client,
    user: &str,
    device: &str,
    id: &str,
    revision: i64,
    cursor: Option<&Value>,
) -> Result<Reply> {
    let after = match cursor {
        None => "",
        Some(cursor) => match slack::event_id(cursor) {
            Some(id) => id,
            None => return Ok(error(400, "invalid Slack event cursor")),
        },
    };
    if revision == 0 && cursor.is_none() {
        cancel(client, user, device, id)?;
    }
    let Some(bot) = load_locked(client, user, id, true)? else {
        return Ok(conflict(None));
    };
    // another device's tombstone already refuses this device's saves
    let canceled = revision == 0 && bot.definition.is_none();
    if bot.source != device && !canceled {
        return Ok(error(403, "only the source device may unshare this bot"));
    }
    let (revision, deleted_at) = match bot.deleted_at {
        Some(at) if canceled || bot.revision - 1 == revision => (bot.revision, at),
        None if bot.revision == revision && bot.definition.is_some() && cursor.is_none() => {
            let row = client.query_one(
                "UPDATE shared_bots SET revision = revision + 1, definition = NULL, deleted_at = clock_timestamp()
                  WHERE user_id = $1::text::uuid AND id = $2::text::uuid
                  RETURNING revision, floor(extract(epoch FROM deleted_at))::bigint",
                &[&user, &id],
            )?;
            (row.get(0), row.get(1))
        }
        _ => return Ok(conflict(Some(&bot))),
    };
    let (events, next) = slack::events_after(client, user, id, deleted_at, after)?;
    Ok((
        200,
        json!({"id": bot.id, "revision": revision, "definition": null, "source": device,
               "now": server_now(client)?, "slackEvents": events, "slackNext": next}),
    ))
}
