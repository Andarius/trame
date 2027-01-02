use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{Mutex, OnceLock},
    time::Duration,
};

use anyhow::{Context, Result};
use chrono::DateTime;
use serde_json::{Value, json};

use super::{bots, flush, sharing, with_db};
use crate::{routes::Native, settings};

struct Cached {
    device: String,
    binding: String,
    runs: Vec<Value>,
    claims: Vec<Value>,
    skipped: Vec<Value>,
}

type Histories = HashMap<(PathBuf, String), Cached>;

fn histories() -> &'static Mutex<Histories> {
    static CACHE: OnceLock<Mutex<Histories>> = OnceLock::new();
    CACHE.get_or_init(Mutex::default)
}

/// Upload unacknowledged metadata and refresh this owner's remote history.
pub(super) async fn sync(native: &Native, id: &str) -> Result<()> {
    let Some(state) = sharing::state(id).filter(|state| state.online) else {
        return Ok(());
    };
    // Disabling new starts must still let in-flight runs report completion.
    let batch = pending(native, id, &state).await?;
    if !current(&state, id) {
        return Ok(());
    }
    let answer = sharing::post(native, json!({"op":"runs", "id":id, "runs":batch})).await?;
    let runs = answer["runs"]
        .as_array()
        .context("hub history is missing runs")?;
    let claims = answer["claims"]
        .as_array()
        .context("hub history is missing claims")?;
    if !current(&state, id) {
        return Ok(());
    }
    if !batch.is_empty() {
        acknowledge(native, id, &state, &batch).await?;
    }
    histories().lock().unwrap().insert(
        (native.root.clone(), id.to_owned()),
        Cached {
            device: state.device,
            binding: state.binding,
            runs: runs.iter().filter_map(remote_run).collect(),
            claims: claims.iter().filter_map(unconfirmed).collect(),
            skipped: answer["skipped"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(skipped)
                .collect(),
        },
    );
    Ok(())
}

async fn pending(native: &Native, id: &str, state: &sharing::State) -> Result<Vec<Value>> {
    let params = [json!(id), json!(state.device), json!(state.binding)];
    with_db(native, move |db| {
        let rows = db.query(
            r#"select wire.run from agent_bot_runs r
                left join lateral (
                    select schedule_id, at from agent_shared_starts
                    where bot_id = r.bot_id and run_id = r.run_id and r.source = 'schedule'
                    order by at desc, schedule_id limit 1
                ) s on true
                cross join lateral (select jsonb_build_object(
                    'runId', r.run_id, 'source', r.source,
                    'startedAt', to_char(r.started_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
                    'endedAt', case when r.ended_at is not null then to_char(
                        greatest(r.ended_at, r.started_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
                    ) end,
                    'outcome', case when r.ended_at is not null then r.outcome end
                ) || case when s.schedule_id is null then '{}'::jsonb
                    else jsonb_build_object('scheduleId', s.schedule_id, 'at', s.at)
                    end as run) wire
                left join agent_shared_run_sync sent
                  on sent.bot_id = r.bot_id and sent.device = $2 and sent.binding = $3
                  and sent.run_id = r.run_id
                where r.bot_id = $1::uuid
                  and r.source in ('app', 'schedule', 'slack', 'hook', 'relay')
                  and (r.outcome is null or r.outcome in ('success', 'error', 'interrupted'))
                  and sent.wire is distinct from wire.run
                order by r.started_at desc, r.run_id desc limit 100"#,
            &params,
        )?;
        Ok(rows.into_iter().map(|mut row| row["run"].take()).collect::<Vec<_>>())
    })
    .await
}

async fn acknowledge(
    native: &Native,
    id: &str,
    state: &sharing::State,
    batch: &[Value],
) -> Result<()> {
    let params = [
        json!(id),
        json!(state.device),
        json!(state.binding),
        json!(batch),
    ];
    with_db(native, move |db| {
        db.query(
            "insert into agent_shared_run_sync (bot_id, device, binding, run_id, wire)
             select $1::uuid, $2, $3, r.run_id, sent.payload
               from jsonb_array_elements($4::jsonb) as sent(payload)
               join agent_bot_runs r on r.run_id = sent.payload->>'runId' and r.bot_id = $1::uuid
             on conflict (bot_id, device, binding, run_id) do update set wire = excluded.wire",
            &params,
        )?;
        Ok(())
    })
    .await
}

fn current(before: &sharing::State, id: &str) -> bool {
    sharing::state(id).is_some_and(|now| {
        now.online
            && now.device == before.device
            && now.binding == before.binding
            && now.revision == before.revision
    })
}

fn remote_run(wire: &Value) -> Option<Value> {
    let source = wire["source"].as_str()?;
    let started = wire["startedAt"].as_str()?;
    let ended = wire["endedAt"].as_str();
    let outcome = wire["outcome"].as_str();
    if !matches!(source, "app" | "schedule" | "slack" | "hook" | "relay")
        || DateTime::parse_from_rfc3339(started).is_err()
        || ended.is_some_and(|at| DateTime::parse_from_rfc3339(at).is_err())
        || outcome.is_some_and(|outcome| !matches!(outcome, "success" | "error" | "interrupted"))
    {
        return None;
    }
    Some(json!({
        "id":wire["runId"].as_str()?, "device":wire["device"].as_str()?, "source":source,
        "startedAt":started, "endedAt":ended, "outcome":outcome,
        "scheduleId":wire["scheduleId"].as_str(), "at":wire["at"].as_i64(),
        "summary":"", "requester":"", "cwd":null, "agent":null, "remote":true, "live":false, "needsYou":false,
    }))
}

fn unconfirmed(claim: &Value) -> Option<Value> {
    if claim["matched"].as_bool()? {
        return None;
    }
    let (schedule, device, at) = occurrence(claim)?;
    let mut row = scheduled_row(schedule, at)?;
    row["id"] = json!(format!("claim:{schedule}:{at}:{device}"));
    row["device"] = json!(device);
    row["unconfirmed"] = json!(true);
    Some(row)
}

fn skipped(item: &Value) -> Option<Value> {
    let (schedule, at) = (item["scheduleId"].as_str()?, item["at"].as_i64()?);
    let mut row = scheduled_row(schedule, at)?;
    row["id"] = json!(format!("skip:{schedule}:{at}"));
    row["skipped"] = json!(true);
    Some(row)
}

fn scheduled_row(schedule: &str, at: i64) -> Option<Value> {
    let started = DateTime::from_timestamp(at, 0)?.to_rfc3339();
    Some(json!({
        "device":null, "source":"schedule", "scheduleId":schedule, "at":at,
        "startedAt":started, "endedAt":null, "outcome":null,
        "summary":"", "requester":"", "cwd":null, "agent":null, "remote":true, "live":false, "needsYou":false,
    }))
}

fn occurrence(row: &Value) -> Option<(&str, &str, i64)> {
    Some((
        row["scheduleId"].as_str()?,
        row["device"].as_str()?,
        row["at"].as_i64()?,
    ))
}

fn merge(
    mut local: Vec<Value>,
    remote: &[Value],
    claims: &[Value],
    skipped: &[Value],
    local_occurrences: &HashSet<(String, i64)>,
    device: &str,
    limit: i64,
) -> Vec<Value> {
    for row in &mut local {
        row["device"] = json!(device);
    }
    let known: HashSet<_> = local.iter().filter_map(|row| row["id"].as_str()).collect();
    let matched: HashSet<_> = remote.iter().filter_map(occurrence).collect();
    let other: Vec<_> = remote
        .iter()
        .filter(|row| {
            row["device"] != device || row["id"].as_str().is_some_and(|id| !known.contains(id))
        })
        .chain(claims.iter().filter(|row| {
            occurrence(row).is_some_and(|(schedule, holder, at)| {
                !matched.contains(&(schedule, holder, at))
                    && (holder != device || !local_occurrences.contains(&(schedule.to_owned(), at)))
            })
        }))
        .chain(skipped.iter())
        .cloned()
        .collect();
    local.extend(other);
    let time = |row: &Value| DateTime::parse_from_rfc3339(row["startedAt"].as_str()?).ok();
    local.sort_by(|a, b| {
        time(b)
            .cmp(&time(a))
            .then_with(|| b["id"].as_str().cmp(&a["id"].as_str()))
            .then_with(|| b["device"].as_str().cmp(&a["device"].as_str()))
    });
    local.truncate(usize::try_from(limit).unwrap_or_default());
    local
}

/// Local run details plus the latest authenticated metadata for runs on other devices.
pub(super) async fn history(native: &Native, id: &str, limit: i64) -> Result<Option<Vec<Value>>> {
    let owned = id.to_owned();
    let shared = sharing::state(id).is_some();
    let Some((local, occurrences)) = with_db(native, move |db| {
        flush(Duration::from_secs(2));
        if bots::get(db, &owned)?.is_none() {
            return Ok(None);
        }
        let mut local = bots::history(db, &owned, limit)?;
        let mut occurrences = HashSet::new();
        if shared {
            let links = db.query(
                "select schedule_id::text as schedule, at, run_id from agent_shared_starts
                 where bot_id = $1::uuid and run_id is not null
                 order by at desc limit 200",
                &[json!(owned)],
            )?;
            let by_run: HashMap<_, _> = links
                .iter()
                .filter_map(|row| {
                    Some((
                        row["run_id"].as_str()?,
                        (row["schedule"].as_str()?, row["at"].as_i64()?),
                    ))
                })
                .collect();
            for run in &mut local {
                if let Some((schedule, at)) = run["id"].as_str().and_then(|id| by_run.get(id)) {
                    run["scheduleId"] = json!(schedule);
                    run["at"] = json!(at);
                }
            }
            occurrences.extend(
                by_run
                    .values()
                    .map(|(schedule, at)| ((*schedule).to_owned(), *at)),
            );
        }
        Ok(Some((local, occurrences)))
    })
    .await?
    else {
        return Ok(None);
    };
    let Some(state) = sharing::state(id) else {
        return Ok(Some(local));
    };
    let binding =
        settings::hub_api(&native.settings).map(|(url, token)| sharing::binding(&url, &token));
    let cache = histories().lock().unwrap();
    let cached = cache
        .get(&(native.root.clone(), id.to_owned()))
        .filter(|cache| {
            cache.device == state.device
                && cache.binding == state.binding
                && binding.as_deref() == Some(state.binding.as_str())
        });
    let (remote, claims, skipped) = cached.map_or((&[][..], &[][..], &[][..]), |cache| {
        (
            cache.runs.as_slice(),
            cache.claims.as_slice(),
            cache.skipped.as_slice(),
        )
    });
    Ok(Some(merge(
        local,
        remote,
        claims,
        skipped,
        &occurrences,
        &state.device,
        limit,
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_merges_devices_by_instant_and_preserves_local_details() {
        let local =
            json!({"id":"first","startedAt":"2030-01-01T10:00:00Z","summary":"device details"});
        let duplicate = json!({"id":"first","startedAt":"2030-01-01T10:00:00Z","device":"alpha"});
        let wire = json!({
            "runId":"second","source":"schedule","startedAt":"2030-01-01T09:30:00-01:00",
            "endedAt":null,"outcome":null,"device":"beta","summary":"ignored","cwd":"ignored",
        });
        let remote = remote_run(&wire).unwrap();
        let list = merge(
            vec![local],
            &[duplicate, remote],
            &[],
            &[],
            &HashSet::new(),
            "alpha",
            10,
        );
        assert_eq!(list.len(), 2);
        assert_eq!(list[0]["id"], "second");
        assert_eq!(list[0]["device"], "beta");
        assert_eq!(list[0]["summary"], "");
        assert_eq!(list[0]["cwd"], Value::Null);
        assert_eq!(list[1]["device"], "alpha");
        assert_eq!(list[1]["summary"], "device details");
    }

    #[test]
    fn schedule_claims_are_unconfirmed_until_a_run_is_known() {
        let claim = |schedule: &str, at: i64, matched: bool| json!({"scheduleId":schedule,"at":at,"device":"alpha","matched":matched});
        let claims = [
            claim("schedule", 60, false),
            claim("schedule", 120, false),
            claim("schedule", 180, true),
        ]
        .iter()
        .filter_map(unconfirmed)
        .collect::<Vec<_>>();
        let missed = skipped(&json!({"scheduleId":"schedule","at":240})).unwrap();
        let local = HashSet::from([("schedule".to_owned(), 60)]);
        let list = merge(vec![], &[], &claims, &[missed], &local, "alpha", 10);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0]["id"], "skip:schedule:240");
        assert_eq!(list[0]["device"], Value::Null);
        assert_eq!(list[0]["skipped"], true);
        assert_eq!(list[1]["id"], "claim:schedule:120:alpha");
        assert_eq!(list[1]["unconfirmed"], true);
        assert_eq!(list[1]["outcome"], Value::Null);
    }
}
