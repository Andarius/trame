use crate::validate::{self, Check};
use anyhow::Result;
use postgres::Client;
use serde_json::{Value, json};
use trame_local::db::Db;

const MAX_ROWS: usize = 100_000;

pub(crate) fn ensure_schema(client: &mut Client) -> Result<()> {
    client.batch_execute(
        "CREATE TABLE IF NOT EXISTS usage_days (
            node_id text NOT NULL,
            user_id uuid NOT NULL,
            d date NOT NULL,
            k text NOT NULL,
            p text,
            r text,
            a text NOT NULL,
            m text,
            prompts bigint NOT NULL DEFAULT 0,
            tokens bigint NOT NULL DEFAULT 0,
            PRIMARY KEY (node_id, d, k)
         );
         COMMENT ON TABLE usage_days IS
           'Hub-only: per-device daily prompts/tokens by project (p), repo (r), agent (a), model (m); k joins them.'",
    )?;
    Ok(())
}

/// A validated `PUT /usage` body: the first day it replaces, and the rows as JSON text.
pub(crate) struct Put {
    from: String,
    rows: String,
}

fn row(row: &Value) -> Check<Value> {
    validate::object(Some(row))?;
    Ok(json!({
        "d": validate::day(row.get("d"))?,
        "p": validate::nullable_string(row.get("p"), 64)?,
        "r": validate::nullable_string(row.get("r"), 200)?,
        "a": validate::string(row.get("a"), 1, 32)?,
        "m": validate::nullable_string(row.get("m"), 120)?,
        "prompts": validate::integer(row.get("prompts"), Some(0), None)?,
        "tokens": validate::integer(row.get("tokens"), Some(0), None)?,
    }))
}

pub(crate) fn parse(body: &Value) -> Check<Put> {
    validate::object(Some(body))?;
    let from = validate::day(body.get("from"))?;
    let rows = validate::array(body.get("rows"), MAX_ROWS)?
        .iter()
        .map(row)
        .collect::<Check<Vec<_>>>()?;
    Ok(Put {
        from,
        rows: Value::Array(rows).to_string(),
    })
}

/// Replaces the device's days from `from` on (a re-scan that dropped a row drops it here) and sums duplicate keys.
pub(crate) fn put(db: &mut Db, node: &str, user: &str, body: &Put) -> Result<usize> {
    db.transaction(|db| {
        db.query(
            "delete from usage_days where node_id=$1 and d >= $2::date",
            &[json!(node), json!(body.from)],
        )?;
        Ok(db
            .query(
                "insert into usage_days (node_id, user_id, d, k, p, r, a, m, prompts, tokens)
                 select $1, $2::uuid, x.d, concat_ws('|', coalesce(x.p, ''), coalesce(x.r, ''), x.a, coalesce(x.m, '')),
                        x.p, x.r, x.a, x.m, sum(x.prompts), sum(x.tokens)
                   from jsonb_to_recordset($3::text::jsonb)
                     as x(d date, p text, r text, a text, m text, prompts bigint, tokens bigint)
                  where x.d >= $4::date
                  group by x.d, x.p, x.r, x.a, x.m
                 returning 1 as stored",
                &[json!(node), json!(user), json!(body.rows), json!(body.from)],
            )?
            .len())
    })
}

/// The same user's other devices since `since`; the caller's own counts are fresher on its side.
pub(crate) fn get(db: &mut Db, node: &str, user: &str, since: &str) -> Result<Value> {
    Ok(Value::Array(db.query(
        "select node_id, to_char(d, 'YYYY-MM-DD') as d, p, r, a, m, prompts, tokens
           from usage_days where user_id=$1::uuid and node_id <> $2 and d >= $3::date
          order by d, node_id",
        &[json!(user), json!(node), json!(since)],
    )?))
}

#[cfg(test)]
mod tests {
    use crate::{
        auth,
        testing::{MEMBER, TestPg},
    };
    use serde_json::{Value, json};
    use trame_local::token;

    fn row(d: &str, prompts: i64, tokens: i64) -> Value {
        json!({"d": d, "p": null, "r": "acme", "a": "claude", "m": null, "prompts": prompts, "tokens": tokens})
    }

    #[test]
    fn usage_is_per_member_and_replaces_days() {
        let t = TestPg::new();
        let mut client = t.client();
        let (api, _) = t.routers();
        let desk = auth::mint(&mut client, "desk", Some(MEMBER)).unwrap();
        let laptop = auth::mint(&mut client, "laptop", Some(MEMBER)).unwrap();
        let other_user: String = client
            .query_one("insert into users (name, role, origin) values ('Other', 'member', 't') returning id::text", &[])
            .unwrap()
            .get(0);
        let other = auth::mint(&mut client, "other-desk", Some(&other_user)).unwrap();
        let (_, guest) = auth::invite(&mut client, "Guest", "guest-dev").unwrap();
        let unbound = token::generate().unwrap();
        client
            .execute(
                "insert into api_tokens (token_hash, node_id) values ($1, 'unbound-dev')",
                &[&token::hash(&unbound)],
            )
            .unwrap();
        let call = |token: Option<&str>, path: &str, body: Option<&Value>| {
            let bearer = token.map(|t| format!("Bearer {t}"));
            let headers: Vec<_> = bearer
                .iter()
                .map(|b| ("authorization", b.as_str()))
                .collect();
            let (status, reply, _) = t.call(
                &api,
                if body.is_some() { "PUT" } else { "GET" },
                path,
                &headers,
                body,
            );
            (status, reply)
        };

        for (token, body, status) in [
            (None, None, 401),
            (Some("nope"), None, 401),
            (Some(guest.as_str()), None, 403),
            (
                Some(guest.as_str()),
                Some(json!({"from": "2026-10-01", "rows": []})),
                403,
            ),
            (Some(unbound.as_str()), None, 403),
            (
                Some(desk.as_str()),
                Some(json!({"from": "2026-10-1", "rows": []})),
                400,
            ),
            (
                Some(desk.as_str()),
                Some(json!({"from": "2026-10-01", "rows": [row("2026-10-02", -1, 0)]})),
                400,
            ),
            (Some(desk.as_str()), None, 200),
        ] {
            assert_eq!(
                call(token, "/usage?since=2026-01-01", body.as_ref()).0,
                status,
                "{token:?} {body:?}"
            );
        }
        assert_eq!(
            call(Some(&desk), "/usage?since=2026-1-01", None),
            (400, json!({"error": "since must be YYYY-MM-DD"}))
        );

        // day 1 predates `from` and stays; day 2 sums its duplicates; day 3 was dropped by the re-scan
        call(
            Some(&laptop),
            "/usage",
            Some(
                &json!({"from": "2026-10-01", "rows": [row("2026-10-01", 5, 0), row("2026-10-02", 7, 0), row("2026-10-03", 1, 900)]}),
            ),
        );
        let (_, stored) = call(
            Some(&laptop),
            "/usage",
            Some(
                &json!({"from": "2026-10-02", "rows": [row("2026-10-01", 99, 0), row("2026-10-02", 2, 0), row("2026-10-02", 3, 0)]}),
            ),
        );
        assert_eq!(stored, json!({"stored": 1}));
        let (_, seen) = call(Some(&desk), "/usage?since=2026-10-01", None);
        let seen: Vec<_> = seen
            .as_array()
            .unwrap()
            .iter()
            .map(|r| {
                (
                    r["node_id"].clone(),
                    r["d"].clone(),
                    r["prompts"].clone(),
                    r["tokens"].clone(),
                )
            })
            .collect();
        assert_eq!(
            seen,
            [
                (json!("laptop"), json!("2026-10-01"), json!(5), json!(0)),
                (json!("laptop"), json!("2026-10-02"), json!(5), json!(0)),
            ]
        );

        // a device reads only its own user's other devices
        call(
            Some(&desk),
            "/usage",
            Some(&json!({"from": "2026-09-01", "rows": [row("2026-09-05", 4, 0)]})),
        );
        call(
            Some(&other),
            "/usage",
            Some(&json!({"from": "2026-09-01", "rows": [row("2026-09-05", 40, 0)]})),
        );
        for (token, nodes) in [
            (&desk, vec!["laptop"]),
            (&laptop, vec!["desk"]),
            (&other, vec![]),
        ] {
            let (_, seen) = call(Some(token), "/usage?since=2026-09-01", None);
            let mut seen: Vec<_> = seen
                .as_array()
                .unwrap()
                .iter()
                .map(|r| r["node_id"].as_str().unwrap().to_owned())
                .collect();
            seen.dedup();
            assert_eq!(seen, nodes);
        }
    }
}
