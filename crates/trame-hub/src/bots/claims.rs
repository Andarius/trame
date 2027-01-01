use super::{Bot, Reply, conflict, error, load, missing, server_now};
use crate::validate;
use anyhow::Result;
use postgres::Client;
use serde_json::{Value, json};
use trame_local::{fleet, shared_bots};

pub(super) fn ensure_schema(client: &mut Client) -> Result<()> {
    client.batch_execute(
        "CREATE TABLE IF NOT EXISTS shared_bot_claims (
            user_id uuid NOT NULL,
            schedule_id uuid NOT NULL,
            occurrence_at bigint NOT NULL CHECK (occurrence_at % 60 = 0),
            device text NOT NULL,
            PRIMARY KEY (user_id, schedule_id, occurrence_at),
            FOREIGN KEY (user_id, schedule_id) REFERENCES shared_bot_schedule_ids (user_id, schedule_id)
         );",
    )?;
    Ok(())
}

pub(super) fn enrolled_devices(client: &mut Client, user: &str) -> Result<Vec<String>> {
    Ok(client
        .query(
            "SELECT d.node_id FROM devices d
              WHERE d.user_id = $1::text::uuid AND NOT d.deleted
                AND d.id = (SELECT id FROM devices WHERE node_id = d.node_id AND NOT deleted ORDER BY id LIMIT 1)
                AND EXISTS (SELECT 1 FROM api_tokens WHERE node_id = d.node_id AND NOT revoked)
              ORDER BY d.node_id",
            &[&user],
        )?
        .into_iter()
        .map(|r| r.get(0))
        .collect())
}

pub(super) fn device_is_enrolled(client: &mut Client, user: &str, node: &str) -> Result<bool> {
    Ok(client
        .query_opt(
            "SELECT 1 FROM (SELECT user_id FROM devices WHERE node_id = $2 AND NOT deleted ORDER BY id LIMIT 1) d
              WHERE d.user_id = $1::text::uuid
                AND EXISTS (SELECT 1 FROM api_tokens WHERE node_id = $2 AND NOT revoked)",
            &[&user, &node],
        )?
        .is_some())
}

fn ready_for(status: &Value, revision: i64) -> bool {
    status["revision"].as_i64() == Some(revision)
        && status["enabled"].as_bool() == Some(true)
        && status["ready"].as_bool() == Some(true)
}

pub(super) fn statuses(user: &str, id: &str, revision: i64, devices: &[String]) -> Vec<Value> {
    devices
        .iter()
        .map(|device| match fleet::bot_status(user, device, id) {
            Some(status) => {
                let ready = ready_for(&status, revision);
                let slack_ready = status["revision"].as_i64() == Some(revision)
                    && status["enabled"] == true && status["slackReady"] == true;
                let reason = if status["revision"].as_i64() == Some(revision) {
                    status["reason"].clone()
                } else {
                    json!("waiting for the current bot definition")
                };
                json!({"device": device, "enabled": status["enabled"], "ready": ready,
                       "reason": reason, "at": status["at"], "online": true, "slackReady": slack_ready})
            }
            None => json!({"device": device, "enabled": false, "ready": false,
                           "reason": null, "at": fleet::last_seen(user, device), "online": false, "slackReady": false}),
        })
        .collect()
}

pub(super) fn claim(
    client: &mut Client,
    user: &str,
    device: &str,
    id: &str,
    revision: i64,
    body: &Value,
) -> Result<Reply> {
    let Ok(schedule_id) = validate::row_id(body.get("schedule")) else {
        return Ok(error(400, "schedule must be a UUID"));
    };
    let expected_at = match body.get("at") {
        Some(at) => match at.as_i64().filter(|at| *at >= 0 && at % 60 == 0) {
            Some(at) => Some(at),
            None => return Ok(error(400, "at must be a UTC occurrence minute")),
        },
        None => None,
    };
    let Some(bot) = load(client, user, id)? else {
        return Ok(missing());
    };
    let Some(definition) = &bot.definition else {
        return Ok(missing());
    };
    if bot.revision != revision {
        return Ok(conflict(Some(&bot)));
    }
    let Some(schedule) = definition["schedules"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|schedule| {
            schedule["id"]
                .as_str()
                .is_some_and(|id| id.eq_ignore_ascii_case(&schedule_id))
        })
    else {
        return Ok(error(404, "no such shared schedule"));
    };
    let now = server_now(client)?;
    let at = now.div_euclid(60) * 60;
    if expected_at.is_some_and(|expected| expected != at) {
        return Ok(reply(false, at, now));
    }
    claim_at(client, user, device, &bot, schedule, &schedule_id, now)
}

fn reply(granted: bool, at: i64, now: i64) -> Reply {
    (
        200,
        json!({"granted": granted, "at": at, "expires": at + 60, "now": now}),
    )
}

fn claim_at(
    client: &mut Client,
    user: &str,
    device: &str,
    bot: &Bot,
    schedule: &Value,
    schedule_id: &str,
    now: i64,
) -> Result<Reply> {
    let at = now.div_euclid(60) * 60;
    let denied = || reply(false, at, now);
    if at < bot.effective_minute || !shared_bots::due(schedule, at) {
        return Ok(denied());
    }
    let preferred = schedule["preferred"].as_str();
    let alternate = schedule["alternate"].as_str();
    if preferred != Some(device) && alternate != Some(device) {
        return Ok(denied());
    }
    if !fleet::bot_status(user, device, &bot.id)
        .is_some_and(|status| ready_for(&status, bot.revision))
    {
        return Ok(denied());
    }
    if let Some(preferred) = preferred.filter(|preferred| *preferred != device && now - at < 30)
        && fleet::bot_status(user, preferred, &bot.id)
            .is_some_and(|status| ready_for(&status, bot.revision))
        && device_is_enrolled(client, user, preferred)?
    {
        return Ok(denied());
    }
    let granted = client.execute(
        "INSERT INTO shared_bot_claims (user_id, schedule_id, occurrence_at, device)
         VALUES ($1::text::uuid, $2::text::uuid, $3, $4)
         ON CONFLICT (user_id, schedule_id, occurrence_at) DO NOTHING",
        &[&user, &schedule_id, &at, &device],
    )? == 1;
    Ok(reply(granted, at, now))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        bots::tests::{BOT, Fixture, SCHEDULE},
        testing::MEMBER,
    };
    use std::{sync::Barrier, thread};

    #[test]
    fn claims_respect_readiness_and_accept_only_one_concurrent_owner() {
        let f = Fixture::new("claims");
        let definition = f.definition();
        let schedule = &definition["schedules"][0];
        f.share(&definition);
        let mut client = f.pg.client();
        let bot = load(&mut client, MEMBER, BOT).unwrap().unwrap();
        let at = bot.effective_minute;
        let stale = json!({"op":"claim", "id":BOT, "revision":0, "schedule":SCHEDULE});
        assert_eq!(f.send(&f.preferred_token, &stale).0, 409);
        let other_minute =
            json!({"op":"claim", "id":BOT, "revision":1, "schedule":SCHEDULE, "at":0});
        let (status, reply) = f.send(&f.preferred_token, &other_minute);
        assert_eq!((status, &reply["granted"]), (200, &json!(false)));
        assert_eq!(
            reply["at"],
            reply["now"].as_i64().unwrap().div_euclid(60) * 60
        );

        f.ready(&f.preferred_token, 1, true, true, false);
        f.ready(&f.alternate_token, 1, true, true, false);
        let mut claim = |node: &str, now| {
            claim_at(&mut client, MEMBER, node, &bot, schedule, SCHEDULE, now)
                .unwrap()
                .1
        };
        assert_eq!(claim(&f.preferred, at - 1)["granted"], false);
        assert_eq!(claim(&f.alternate, at + 15)["granted"], false);
        f.ready(&f.preferred_token, 1, false, false, false);
        assert_eq!(claim(&f.preferred, at + 15)["granted"], false);
        assert_eq!(
            claim(&f.alternate, at + 15),
            json!({"granted":true, "at":at, "expires":at+60, "now":at+15})
        );
        f.ready(&f.preferred_token, 1, true, true, false);
        assert_eq!(claim(&f.alternate, at + 40)["granted"], false);

        let barrier = Barrier::new(2);
        let attempt = |device: &str| {
            let mut client = f.pg.client();
            barrier.wait();
            claim_at(
                &mut client,
                MEMBER,
                device,
                &bot,
                schedule,
                SCHEDULE,
                at + 95,
            )
            .unwrap()
            .1["granted"]
                == true
        };
        let (preferred, alternate) = thread::scope(|scope| {
            let preferred = scope.spawn(|| attempt(&f.preferred));
            let alternate = scope.spawn(|| attempt(&f.alternate));
            (preferred.join().unwrap(), alternate.join().unwrap())
        });
        assert_ne!(preferred, alternate);
        let delete = json!({"op":"delete","id":BOT,"revision":1});
        assert_eq!(f.send(&f.preferred_token, &delete).0, 200);
        let claim = json!({"op":"claim", "id":BOT, "revision":2, "schedule":SCHEDULE});
        assert_eq!(f.send(&f.preferred_token, &claim).0, 404);
    }
}
