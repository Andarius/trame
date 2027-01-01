use super::{Bot, Reply, error, load, missing, server_now};
use crate::validate;
use anyhow::Result;
use chrono::DateTime;
use postgres::Client;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use trame_local::shared_bots;

const RUN_LIMIT: usize = 100;
const SKIP_LIMIT: usize = 200;
const SKIP_HORIZON: i64 = 24 * 60 * 60;

pub(super) fn ensure_schema(client: &mut Client) -> Result<()> {
    client.batch_execute(
        "CREATE TABLE IF NOT EXISTS shared_bot_runs (
            user_id uuid NOT NULL,
            bot_id uuid NOT NULL,
            device text NOT NULL,
            run_id text NOT NULL,
            source text NOT NULL,
            started_at timestamptz NOT NULL,
            ended_at timestamptz,
            outcome text,
            schedule_id uuid,
            occurrence_at bigint,
            PRIMARY KEY (user_id, bot_id, device, run_id),
            FOREIGN KEY (user_id, bot_id) REFERENCES shared_bots (user_id, id)
         );
         CREATE INDEX IF NOT EXISTS shared_bot_runs_recent
            ON shared_bot_runs (user_id, bot_id, started_at DESC);
         CREATE INDEX IF NOT EXISTS shared_bot_runs_occurrence
            ON shared_bot_runs (user_id, bot_id, schedule_id, occurrence_at) WHERE schedule_id IS NOT NULL;",
    )?;
    Ok(())
}

fn parse_run(run: &Value) -> Result<(&str, Value), &'static str> {
    let id = run["runId"]
        .as_str()
        .filter(|id| {
            !id.is_empty()
                && id.len() <= 100
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        })
        .ok_or("invalid runId")?;
    let source = run["source"]
        .as_str()
        .filter(|source| matches!(*source, "app" | "hook" | "relay" | "schedule" | "slack"))
        .ok_or("invalid run source")?;
    let started = run["startedAt"]
        .as_str()
        .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
        .ok_or("startedAt must be RFC3339")?;
    let ended = if run["endedAt"].is_null() {
        None
    } else {
        Some(
            run["endedAt"]
                .as_str()
                .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
                .filter(|at| *at >= started)
                .ok_or("endedAt must be RFC3339 and at or after startedAt")?,
        )
    };
    let outcome = &run["outcome"];
    if !outcome.is_null()
        && (ended.is_none()
            || !matches!(outcome.as_str(), Some("success" | "error" | "interrupted")))
    {
        return Err("invalid run outcome");
    }
    let (schedule_id, at) = match (&run["scheduleId"], &run["at"]) {
        (Value::Null, Value::Null) => (None, None),
        (id, at) if source == "schedule" => (
            Some(
                id.as_str()
                    .filter(|id| validate::is_uuid(id))
                    .ok_or("invalid scheduleId")?,
            ),
            Some(
                at.as_i64()
                    .filter(|at| *at >= 0 && at % 60 == 0)
                    .ok_or("invalid occurrence minute")?,
            ),
        ),
        _ => return Err("only scheduled runs may have an occurrence"),
    };
    Ok((
        id,
        json!({
            "run_id": id, "source": source, "started_at": started.to_rfc3339(),
            "ended_at": ended.map(|at| at.to_rfc3339()), "outcome": outcome,
            "schedule_id": schedule_id, "occurrence_at": at,
        }),
    ))
}

pub(super) fn sync(
    client: &mut Client,
    user: &str,
    device: &str,
    id: &str,
    runs: &Value,
) -> Result<Reply> {
    let Some(runs) = runs.as_array().filter(|runs| runs.len() <= RUN_LIMIT) else {
        return Ok(error(400, "runs must be an array of at most 100 records"));
    };
    let mut ids = HashSet::new();
    let mut records = Vec::with_capacity(runs.len());
    for run in runs {
        match parse_run(run) {
            Ok((id, row)) if ids.insert(id) => records.push(row),
            Ok(_) => return Ok(error(400, "duplicate runId")),
            Err(issue) => return Ok(error(400, issue)),
        }
    }
    let Some(bot) = load(client, user, id)? else {
        return Ok(missing());
    };
    let Some(definition) = &bot.definition else {
        return Ok(missing());
    };
    if !records.is_empty() {
        let accepted: bool = client
            .query_one(
                "WITH incoming AS (
                    SELECT r.* FROM jsonb_to_recordset($4) r(
                        run_id text, source text, started_at timestamptz, ended_at timestamptz,
                        outcome text, schedule_id uuid, occurrence_at bigint)
                 ), eligible AS (
                    SELECT r.* FROM incoming r WHERE r.schedule_id IS NULL OR EXISTS (
                        SELECT 1 FROM shared_bot_claims c JOIN shared_bot_schedule_ids s
                          ON s.user_id = c.user_id AND s.schedule_id = c.schedule_id
                         WHERE c.user_id = $1::text::uuid AND s.bot_id = $2::text::uuid
                           AND c.schedule_id = r.schedule_id AND c.occurrence_at = r.occurrence_at
                           AND c.device = $3)
                 ), counts AS (
                    SELECT (SELECT count(*) FROM incoming) = count(*) AS all_eligible FROM eligible
                 ), stored AS (
                    INSERT INTO shared_bot_runs (user_id, bot_id, device, run_id, source, started_at,
                                                  ended_at, outcome, schedule_id, occurrence_at)
                    SELECT $1::text::uuid, $2::text::uuid, $3, run_id, source, started_at,
                           ended_at, outcome, schedule_id, occurrence_at FROM eligible
                     WHERE (SELECT all_eligible FROM counts) ORDER BY run_id
                    ON CONFLICT (user_id, bot_id, device, run_id) DO UPDATE
                        SET ended_at = coalesce(shared_bot_runs.ended_at, excluded.ended_at),
                            outcome = coalesce(shared_bot_runs.outcome, excluded.outcome),
                            schedule_id = coalesce(shared_bot_runs.schedule_id, excluded.schedule_id),
                            occurrence_at = coalesce(shared_bot_runs.occurrence_at, excluded.occurrence_at)
                      WHERE shared_bot_runs.source = excluded.source AND (
                          (excluded.ended_at IS NOT NULL AND shared_bot_runs.ended_at IS NULL)
                          OR (excluded.outcome IS NOT NULL AND shared_bot_runs.outcome IS NULL)
                          OR (excluded.schedule_id IS NOT NULL AND shared_bot_runs.schedule_id IS NULL))
                    RETURNING 1
                 ) SELECT all_eligible FROM counts",
                &[&user, &id, &device, &Value::Array(records)],
            )?
            .get(0);
        if !accepted {
            return Ok(error(
                400,
                "a run does not belong to this device's schedule claim",
            ));
        }
    }
    let runs = client.query(
        "SELECT jsonb_strip_nulls(jsonb_build_object('runId', run_id, 'source', source,
                    'startedAt', started_at, 'device', device, 'scheduleId', schedule_id, 'at', occurrence_at))
                || jsonb_build_object('endedAt', ended_at, 'outcome', outcome)
           FROM shared_bot_runs WHERE user_id = $1::text::uuid AND bot_id = $2::text::uuid
          ORDER BY started_at DESC, device, run_id LIMIT 100",
        &[&user, &id],
    )?;
    let claims = client.query(
        "SELECT jsonb_build_object('scheduleId', c.schedule_id, 'at', c.occurrence_at, 'device', c.device,
                   'matched', EXISTS (SELECT 1 FROM shared_bot_runs r
                       WHERE r.user_id = c.user_id AND r.bot_id = s.bot_id AND r.schedule_id = c.schedule_id
                         AND r.occurrence_at = c.occurrence_at AND r.device = c.device))
           FROM shared_bot_schedule_ids s JOIN shared_bot_claims c USING (user_id, schedule_id)
          WHERE s.user_id = $1::text::uuid AND s.bot_id = $2::text::uuid
          ORDER BY c.occurrence_at DESC, c.schedule_id LIMIT 100",
        &[&user, &id],
    )?;
    let runs: Vec<Value> = runs.into_iter().map(|row| row.get(0)).collect();
    let claims: Vec<Value> = claims.into_iter().map(|row| row.get(0)).collect();
    let now = server_now(client)?;
    let skipped = skipped(client, user, &bot, definition, now)?;
    Ok((
        200,
        json!({"runs": runs, "claims": claims, "skipped": skipped}),
    ))
}

fn skipped(
    client: &mut Client,
    user: &str,
    bot: &Bot,
    definition: &Value,
    now: i64,
) -> Result<Vec<Value>> {
    let current = now.div_euclid(60) * 60;
    let first = bot.effective_minute.max(current - SKIP_HORIZON);
    let last = current - 60;
    if first > last {
        return Ok(Vec::new());
    }
    let due: Vec<_> = definition["schedules"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|rule| {
            Some((
                rule["id"].as_str()?,
                shared_bots::recent_due(rule, first, last),
            ))
        })
        .filter(|(_, times)| !times.is_empty())
        .collect();
    if due.is_empty() {
        return Ok(Vec::new());
    }
    let mut claimed: HashMap<String, HashSet<i64>> = HashMap::new();
    for row in client.query(
        "SELECT schedule_id::text, occurrence_at
           FROM shared_bot_schedule_ids s JOIN shared_bot_claims c USING (user_id, schedule_id)
          WHERE s.user_id = $1::text::uuid AND s.bot_id = $2::text::uuid
            AND c.occurrence_at BETWEEN $3 AND $4",
        &[&user, &bot.id, &first, &last],
    )? {
        claimed.entry(row.get(0)).or_default().insert(row.get(1));
    }
    let mut misses = Vec::new();
    for (schedule, times) in due {
        let claimed = claimed.get(schedule);
        misses.extend(
            times
                .into_iter()
                .filter(|at| !claimed.is_some_and(|times| times.contains(at)))
                .map(|at| (at, schedule)),
        );
    }
    misses.sort_unstable_by(|a, b| b.cmp(a));
    Ok(misses
        .into_iter()
        .take(SKIP_LIMIT)
        .map(|(at, schedule)| json!({"scheduleId": schedule, "at": at}))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        bots::tests::{BOT, Fixture, SCHEDULE},
        testing::MEMBER,
    };

    #[test]
    fn history_uses_the_caller_device_and_preserves_a_completed_run() {
        let f = Fixture::new("history");
        f.share(&f.definition());
        let mut client = f.pg.client();
        let current = server_now(&mut client).unwrap().div_euclid(60) * 60;
        let at = current - 120;
        client.execute(
            "UPDATE shared_bots SET effective_minute = $1 WHERE id = $2::text::uuid AND user_id = $3::text::uuid",
            &[&at, &BOT, &MEMBER],
        ).unwrap();
        client
            .execute(
                "INSERT INTO shared_bot_claims (user_id,schedule_id,occurrence_at,device)
             VALUES ($1::text::uuid,$2::text::uuid,$3,$4)",
                &[&MEMBER, &SCHEDULE, &at, &f.preferred],
            )
            .unwrap();
        let pending = json!({"runId":"run-a", "source":"schedule", "startedAt":"2027-01-02T00:00:00Z",
                             "endedAt":null, "outcome":null, "scheduleId":SCHEDULE, "at":at});
        let mut completed = pending.clone();
        completed["endedAt"] = json!("2027-01-02T00:01:00Z");
        completed["outcome"] = json!("success");
        let report = |run: &Value| json!({"op":"runs", "id":BOT, "runs":[run]});
        assert_eq!(f.send(&f.alternate_token, &report(&completed)).0, 400);
        let mut unlinked = completed.clone();
        unlinked["scheduleId"] = Value::Null;
        unlinked["at"] = Value::Null;
        assert_eq!(
            f.send(&f.preferred_token, &report(&unlinked)).1["claims"][0]["matched"],
            false
        );
        assert_eq!(
            f.send(&f.preferred_token, &report(&completed)).1["claims"][0]["matched"],
            true
        );
        assert_eq!(
            f.send(&f.preferred_token, &report(&pending)).1["runs"][0]["outcome"],
            "success"
        );

        let mut other = json!({"runId":"run-a", "source":"app", "startedAt":"2027-01-01T00:00:00Z", "device":f.preferred});
        other["summary"] = json!("private task");
        let (status, reply) = f.send(&f.alternate_token, &report(&other));
        assert_eq!(status, 200, "{reply}");
        assert_eq!(reply["runs"][0]["device"], f.preferred);
        assert_eq!(reply["runs"][1]["device"], f.alternate);
        assert!(reply["runs"][1].get("summary").is_none());
        assert_eq!(
            reply["claims"],
            json!([{"scheduleId":SCHEDULE,"at":at,"device":f.preferred,"matched":true}])
        );
        let skipped = reply["skipped"].as_array().unwrap();
        assert!(skipped.contains(&json!({"scheduleId": SCHEDULE, "at": at + 60})));
        assert!(skipped.iter().all(|skip| skip["at"].as_i64().unwrap() > at));
    }
}
