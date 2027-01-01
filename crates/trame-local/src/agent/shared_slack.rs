use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};

use anyhow::{Context, Result, ensure};
use serde_json::json;

use super::{
    connector, sharing,
    slack::{oldest_event, own, token_shape},
    with_db,
};
use crate::{db::Db, routes::Native};

const SEED_BATCH: usize = 1_000;

#[derive(Clone, Debug, PartialEq, Eq)]
struct Assignment {
    device: String,
    binding: String,
    revision: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Scope {
    Local,
    Shared { revision: i64 },
    Blocked,
}

type Seeds = HashMap<(PathBuf, String), Assignment>;

fn seeds() -> &'static Mutex<Seeds> {
    static SEEDS: OnceLock<Mutex<Seeds>> = OnceLock::new();
    SEEDS.get_or_init(Mutex::default)
}

fn assignment(state: &sharing::State) -> Option<Assignment> {
    (state.online
        && state.enabled
        && !state.conflict
        && state.issue.is_none()
        && state.definition["slack"] == true
        && state.definition["listener"].as_str() == Some(state.device.as_str()))
    .then(|| Assignment {
        device: state.device.clone(),
        binding: state.binding.clone(),
        revision: state.revision,
    })
}

fn seeded(root: &Path, id: &str, assigned: &Assignment) -> bool {
    seeds()
        .lock()
        .unwrap()
        .get(&(root.to_path_buf(), id.to_owned()))
        == Some(assigned)
}

/// The permission for this bot's Slack ingress on this process.
pub(super) fn scope(root: Option<&Path>, id: &str) -> Scope {
    let Some(state) = sharing::state(id) else {
        return Scope::Local;
    };
    let assigned = assignment(&state);
    match (root, assigned) {
        (Some(root), Some(assigned)) if seeded(root, id, &assigned) => Scope::Shared {
            revision: assigned.revision,
        },
        _ => Scope::Blocked,
    }
}

/// Whether this device has a configured Slack app it could listen with.
pub(super) async fn ready_to_listen(native: &Native, id: &str) -> Result<bool> {
    if connector::shared_channel().is_some() {
        return Ok(true);
    }
    let id = id.to_owned();
    with_db(native, move |db| {
        Ok(own::get(db, &id)?.is_some_and(|app| {
            token_shape(&app.app_token, "xapp-") && token_shape(&app.bot_token, "xoxb-")
        }))
    })
    .await
}

/// Restore recently accepted shared event IDs before switching back to local delivery.
pub(super) fn restore_ledger(db: &mut Db, events: &serde_json::Value) -> Result<()> {
    let events = events
        .as_array()
        .context("hub did not return the Slack event ledger")?;
    for event in events {
        let valid_id = event["id"].as_str().is_some_and(|id| {
            !id.is_empty()
                && id.len() <= 200
                && id.bytes().all(|byte| {
                    byte.is_ascii_alphanumeric() || matches!(byte, b':' | b'_' | b'-' | b'.')
                })
        });
        ensure!(
            valid_id && event["at"].as_i64().is_some_and(|at| at >= 0),
            "invalid Slack event ledger"
        );
    }
    if !events.is_empty() {
        db.query(
            "insert into slack_events (event_id, event_time)
             select distinct on (event->>'id') event->>'id',
                    greatest((event->>'at')::bigint, floor(extract(epoch from now()))::bigint)
             from jsonb_array_elements($1::jsonb) entries(event)
             order by event->>'id', (event->>'at')::bigint desc
             on conflict (event_id) do update set event_time = greatest(slack_events.event_time, excluded.event_time)",
            &[json!(events)],
        )?;
    }
    Ok(())
}

/// Seed recent local claims, before advertising a shared bot or opening its socket.
pub(super) async fn prepare(native: &Native, id: &str) -> Result<()> {
    let Some(assigned) = sharing::state(id).as_ref().and_then(assignment) else {
        return Ok(());
    };
    if seeded(&native.root, id, &assigned) {
        return Ok(());
    }
    let (bot, oldest) = (id.to_owned(), oldest_event()?.1);
    let events = with_db(native, move |db| {
        let rows = db.query(
            "select e.event_id from slack_events e
               left join agent_bot_slack s on s.bot_id = $1::uuid
               where e.event_time >= $2::bigint
                 and (e.event_id like 'Ev%' or split_part(e.event_id, ':', 1) = s.app_id)
               order by e.event_id",
            &[json!(bot), json!(oldest)],
        )?;
        Ok(rows
            .into_iter()
            .filter_map(|row| row["event_id"].as_str().map(str::to_owned))
            .collect::<Vec<_>>())
    })
    .await?;
    for batch in events
        .chunks(SEED_BATCH)
        .chain(events.is_empty().then_some(&[][..]))
    {
        if sharing::state(id).as_ref().and_then(assignment).as_ref() != Some(&assigned) {
            return Ok(());
        }
        sharing::post(
            native,
            json!({
                "op":"seedSlack", "id":id, "revision":assigned.revision, "events":batch
            }),
        )
        .await?;
    }
    if sharing::state(id).as_ref().and_then(assignment).as_ref() == Some(&assigned) {
        seeds()
            .lock()
            .unwrap()
            .insert((native.root.clone(), id.to_owned()), assigned);
    }
    Ok(())
}

/// A Slack claim is bound to the current assignment and the existing durable event ID.
pub(super) async fn claim(
    native: &Native,
    id: &str,
    revision: i64,
    event_id: &str,
) -> Result<bool> {
    let expected = Scope::Shared { revision };
    if scope(Some(&native.root), id) != expected {
        return Ok(false);
    }
    let key = (native.root.clone(), id.to_owned());
    let before = seeds().lock().unwrap().get(&key).cloned();
    let reply = match sharing::post(
        native,
        json!({
            "op":"slack", "id":id, "revision":revision, "eventId":event_id
        }),
    )
    .await
    {
        Ok(reply) => reply,
        Err(error) => {
            let mut seeded = seeds().lock().unwrap();
            if seeded.get(&key) == before.as_ref() {
                seeded.remove(&key);
            }
            return Err(error);
        }
    };
    Ok(reply["granted"] == true && scope(Some(&native.root), id) == expected)
}
