use super::{Reply, conflict, error, load, missing};
use anyhow::Result;
use postgres::Client;
use serde_json::{Value, json};

const MAX_SEED: usize = 1000;
const PAGE_SIZE: usize = 1000;

pub(super) fn ensure_schema(client: &mut Client) -> Result<()> {
    client.batch_execute(
        "CREATE TABLE IF NOT EXISTS shared_bot_slack_events (
            user_id uuid NOT NULL,
            bot_id uuid NOT NULL,
            event_id text NOT NULL,
            received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            PRIMARY KEY (user_id, bot_id, event_id),
            FOREIGN KEY (user_id, bot_id) REFERENCES shared_bots (user_id, id)
         );
         CREATE INDEX IF NOT EXISTS shared_bot_slack_events_recent
            ON shared_bot_slack_events (user_id, bot_id, received_at);",
    )?;
    Ok(())
}

pub(super) fn event_id(event: &Value) -> Option<&str> {
    event.as_str().filter(|event| {
        !event.is_empty()
            && event.len() <= 200
            && event
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b'_' | b'-' | b'.'))
    })
}

pub(super) fn events_after(
    client: &mut Client,
    user: &str,
    id: &str,
    deleted_at: i64,
    after: &str,
) -> Result<(Vec<Value>, Option<String>)> {
    let rows = client.query(
        "SELECT event_id, floor(extract(epoch FROM received_at))::bigint
           FROM shared_bot_slack_events
          WHERE user_id = $1::text::uuid AND bot_id = $2::text::uuid
            AND received_at >= to_timestamp($3::bigint::double precision) - interval '25 hours'
            AND event_id > $4 ORDER BY event_id LIMIT 1001",
        &[&user, &id, &deleted_at, &after],
    )?;
    let next = (rows.len() > PAGE_SIZE).then(|| rows[PAGE_SIZE - 1].get(0));
    let events = rows
        .into_iter()
        .take(PAGE_SIZE)
        .map(|row| {
            let id: String = row.get(0);
            let at: i64 = row.get(1);
            json!({"id": id, "at": at})
        })
        .collect();
    Ok((events, next))
}

pub(super) fn handle(
    client: &mut Client,
    user: &str,
    device: &str,
    id: &str,
    revision: i64,
    body: &Value,
) -> Result<Reply> {
    let Some(bot) = load(client, user, id)? else {
        return Ok(missing());
    };
    let Some(definition) = &bot.definition else {
        return Ok(missing());
    };
    if bot.revision != revision {
        return Ok(conflict(Some(&bot)));
    }
    let seed = body["op"] == "seedSlack";
    if definition["slack"].as_bool() != Some(true)
        || definition["listener"].as_str() != Some(device)
    {
        return Ok(if seed {
            error(403, "only the designated Slack listener may seed events")
        } else {
            (200, json!({"granted": false}))
        });
    }
    if seed {
        let Some(events) = body["events"]
            .as_array()
            .filter(|events| events.len() <= MAX_SEED)
        else {
            return Ok(error(400, "events must be an array of at most 1000 IDs"));
        };
        let Some(events) = events.iter().map(event_id).collect::<Option<Vec<_>>>() else {
            return Ok(error(400, "invalid Slack event ID"));
        };
        let seeded = client.execute(
            "INSERT INTO shared_bot_slack_events (user_id, bot_id, event_id)
             SELECT $1::text::uuid, $2::text::uuid, id FROM unnest($3::text[]) event(id) ORDER BY id
             ON CONFLICT (user_id, bot_id, event_id) DO NOTHING",
            &[&user, &id, &events],
        )?;
        return Ok((200, json!({"seeded": seeded})));
    }
    let Some(event) = event_id(&body["eventId"]) else {
        return Ok(error(400, "invalid Slack event ID"));
    };
    let granted = client.execute(
        "INSERT INTO shared_bot_slack_events (user_id, bot_id, event_id)
         VALUES ($1::text::uuid, $2::text::uuid, $3)
         ON CONFLICT (user_id, bot_id, event_id) DO NOTHING",
        &[&user, &id, &event],
    )? == 1;
    Ok((200, json!({"granted": granted})))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bots::tests::{BOT, Fixture};

    #[test]
    fn slack_claims_remain_used_after_the_listener_changes() {
        let f = Fixture::new("slack");
        let mut definition = f.definition();
        definition["slack"] = json!(true);
        definition["listener"] = json!(f.preferred);
        f.share(&definition);

        let seed =
            |events: &[&str]| json!({"op":"seedSlack", "id":BOT, "revision":1, "events":events});
        assert_eq!(
            f.send(&f.preferred_token, &seed(&[])),
            (200, json!({"seeded":0}))
        );
        assert_eq!(f.send(&f.alternate_token, &seed(&["Ev1"])).0, 403);
        assert_eq!(
            f.send(&f.preferred_token, &seed(&["Ev1", "A1:Ev2"])),
            (200, json!({"seeded":2}))
        );
        let claim =
            |revision, event| json!({"op":"slack","id":BOT,"revision":revision,"eventId":event});
        assert_eq!(
            f.send(&f.preferred_token, &claim(1, "A1:Ev2")).1["granted"],
            false
        );
        assert_eq!(
            f.send(&f.preferred_token, &claim(1, "Ev3")).1["granted"],
            true
        );

        definition["listener"] = json!(f.alternate);
        let transfer = json!({"op":"save", "id":BOT, "revision":1, "definition":definition});
        f.ready(&f.alternate_token, 1, true, true, false);
        assert_eq!(f.send(&f.alternate_token, &transfer).0, 409);
        f.ready(&f.alternate_token, 1, true, false, true);
        let list = f.send(&f.preferred_token, &json!({"op":"list"})).1;
        let devices = list["bots"][0]["devices"].as_array().unwrap();
        assert!(
            devices
                .iter()
                .any(|d| d["device"] == f.alternate && d["slackReady"] == true)
        );
        assert_eq!(f.send(&f.alternate_token, &transfer).1["revision"], 2);
        assert_eq!(f.send(&f.preferred_token, &claim(1, "Ev4")).0, 409);
        assert_eq!(
            f.send(&f.preferred_token, &claim(2, "Ev4")).1["granted"],
            false
        );
        assert_eq!(
            f.send(&f.alternate_token, &claim(2, "Ev3")).1["granted"],
            false
        );
        assert_eq!(
            f.send(&f.alternate_token, &claim(2, "Ev4")).1["granted"],
            true
        );

        let batch: Vec<_> = (0..1000).map(|i| format!("EvBatch{i:04}")).collect();
        let seed = json!({"op":"seedSlack", "id":BOT, "revision":2, "events":batch});
        assert_eq!(f.send(&f.alternate_token, &seed).1["seeded"], 1000);
        let mut delete = json!({"op":"delete", "id":BOT, "revision":2});
        let (status, page) = f.send(&f.preferred_token, &delete);
        assert_eq!((status, &page["revision"]), (200, &json!(3)), "{page}");
        assert_eq!(page["slackEvents"].as_array().unwrap().len(), PAGE_SIZE);
        let replay = f.send(&f.preferred_token, &delete).1;
        assert_eq!(replay["slackEvents"], page["slackEvents"]);
        delete["slackAfter"] = page["slackNext"].clone();
        assert_eq!(f.send(&f.alternate_token, &delete).0, 403);
        let (status, page) = f.send(&f.preferred_token, &delete);
        assert_eq!(status, 200);
        assert_eq!(page["slackEvents"].as_array().unwrap().len(), 4);
        assert!(page["slackNext"].is_null());
    }
}
