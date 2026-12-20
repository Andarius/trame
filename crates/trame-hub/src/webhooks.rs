//! Hub-only webhook relay: receives public GitHub/GitLab/generic webhooks on `/l/w/{token}`,
//! queues raw payloads + headers for up to 24 h (zero secrets on the hub), and lets the target
//! machine drain and ack them after local signature verification.

use anyhow::Result;
use postgres::Client;
use serde_json::{Value, json};
use trame_local::{db::Db, token};

use crate::validate::is_uuid;

const MAX_PENDING_PER_RELAY: i64 = 50;
pub(crate) const MAX_WEBHOOK_BODY: usize = 256 * 1024;

type Reply = (u16, Value);

pub(crate) fn ensure_schema(client: &mut Client) -> Result<()> {
    client.batch_execute(
        "CREATE TABLE IF NOT EXISTS bot_webhook_relays (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            node text NOT NULL,
            bot_id uuid NOT NULL,
            webhook_id uuid NOT NULL,
            token_hash text NOT NULL UNIQUE,
            created_by text NOT NULL,
            created_at timestamptz NOT NULL DEFAULT now(),
            revoked_at timestamptz
         );
         CREATE TABLE IF NOT EXISTS bot_webhook_deliveries (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            relay_id uuid NOT NULL REFERENCES bot_webhook_relays (id) ON DELETE CASCADE,
            headers jsonb NOT NULL,
            body bytea NOT NULL,
            received_at timestamptz NOT NULL DEFAULT now()
         );
         CREATE INDEX IF NOT EXISTS bot_webhook_deliveries_relay
           ON bot_webhook_deliveries (relay_id, received_at);",
    )?;
    Ok(())
}

pub(crate) fn is_route(path: &str) -> bool {
    path == "/api/webhooks" || path.starts_with("/api/webhooks/")
}

/// Authenticated member endpoints under `/api/webhooks`.
pub(crate) fn api(
    db: &mut Db,
    method: &str,
    path: &str,
    node: &str,
    member: &str,
    body: &Value,
) -> Result<Option<Reply>> {
    let Some(rest) = path.strip_prefix("/api/webhooks") else {
        return Ok(None);
    };
    let reply = match (method, rest) {
        ("POST", "") => mint(db, node, member, body)?,
        ("GET", "/pending") => pending(db, node)?,
        ("POST", "/ack") => ack(db, node, body)?,
        ("DELETE", id) => match id.strip_prefix('/').filter(|s| is_uuid(s)) {
            Some(id) => revoke(db, node, member, id)?,
            None => (400, json!({"error": "invalid webhook relay id"})),
        },
        _ => (405, json!({"error": "method not allowed"})),
    };
    Ok(Some(reply))
}

fn mint(db: &mut Db, node: &str, member: &str, body: &Value) -> Result<Reply> {
    let Some(bot_id) = body["botId"].as_str().filter(|s| is_uuid(s)) else {
        return Ok((400, json!({"error": "botId must be a uuid"})));
    };
    let Some(webhook_id) = body["webhookId"].as_str().filter(|s| is_uuid(s)) else {
        return Ok((400, json!({"error": "webhookId must be a uuid"})));
    };
    let raw_token = token::generate()?;
    let hash = token::hash(&raw_token);
    let row = db.client.query_one(
        "INSERT INTO bot_webhook_relays (node, bot_id, webhook_id, token_hash, created_by)
         VALUES ($1, $2::text::uuid, $3::text::uuid, $4, $5)
         RETURNING id::text",
        &[&node, &bot_id, &webhook_id, &hash, &member],
    )?;
    let id: String = row.get(0);
    Ok((
        201,
        json!({
            "id": id,
            "path": format!("/l/w/{raw_token}"),
        }),
    ))
}

fn revoke(db: &mut Db, node: &str, member: &str, id: &str) -> Result<Reply> {
    let n = db.client.execute(
        "UPDATE bot_webhook_relays SET revoked_at = now()
          WHERE id = $1::text::uuid AND node = $2 AND created_by = $3 AND revoked_at IS NULL",
        &[&id, &node, &member],
    )?;
    if n == 0 {
        return Ok((404, json!({"error": "no such webhook relay"})));
    }
    let _ = db.client.execute(
        "DELETE FROM bot_webhook_deliveries WHERE relay_id = $1::text::uuid",
        &[&id],
    );
    Ok((200, json!({"ok": true})))
}

fn pending(db: &mut Db, node: &str) -> Result<Reply> {
    // prune deliveries older than 24 h
    let _ = db.client.execute(
        "DELETE FROM bot_webhook_deliveries WHERE received_at < now() - interval '24 hours'",
        &[],
    );
    let rows = db.client.query(
        "SELECT d.id::text, r.bot_id::text, r.webhook_id::text, d.headers,
                translate(encode(d.body, 'base64'), E'\n', '')
           FROM bot_webhook_deliveries d
           JOIN bot_webhook_relays r ON r.id = d.relay_id
          WHERE r.node = $1 AND r.revoked_at IS NULL
          ORDER BY d.received_at ASC
          LIMIT 50",
        &[&node],
    )?;
    let deliveries: Vec<Value> = rows
        .into_iter()
        .map(|row| {
            let id: String = row.get(0);
            let bot_id: String = row.get(1);
            let webhook_id: String = row.get(2);
            let headers: Value = row.get(3);
            let body_b64: String = row.get(4);
            json!({
                "id": id,
                "botId": bot_id,
                "webhookId": webhook_id,
                "headers": headers,
                "bodyBase64": body_b64,
            })
        })
        .collect();
    Ok((200, json!({"deliveries": deliveries})))
}

fn ack(db: &mut Db, node: &str, body: &Value) -> Result<Reply> {
    let ids: Vec<String> = body["ids"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().filter(|s| is_uuid(s)).map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    if ids.is_empty() {
        return Ok((200, json!({"acked": 0})));
    }
    let mut acked = 0u64;
    for id in ids {
        acked += db.client.execute(
            "DELETE FROM bot_webhook_deliveries d
              USING bot_webhook_relays r
              WHERE d.relay_id = r.id AND d.id = $1::text::uuid AND r.node = $2",
            &[&id, &node],
        )?;
    }
    Ok((200, json!({"acked": acked})))
}

/// Queue a public webhook delivery received on `/l/w/{token}`; returns `Some(node)` when accepted.
pub(crate) fn enqueue(
    db: &mut Db,
    raw_token: &str,
    headers: &Value,
    raw_body: &[u8],
) -> Result<(Reply, Option<String>)> {
    let hash = token::hash(raw_token);
    let Some(relay) = db.client.query_opt(
        "SELECT id::text, node FROM bot_webhook_relays
          WHERE token_hash = $1 AND revoked_at IS NULL",
        &[&hash],
    )?
    else {
        return Ok(((404, json!({"error": "not found"})), None));
    };
    let relay_id: String = relay.get(0);
    let node: String = relay.get(1);

    // keep queue bounded per relay
    let _ = db.client.execute(
        "DELETE FROM bot_webhook_deliveries
          WHERE relay_id = $1::text::uuid AND received_at < now() - interval '24 hours'",
        &[&relay_id],
    );
    let count: i64 = db
        .client
        .query_one(
            "SELECT count(*) FROM bot_webhook_deliveries WHERE relay_id = $1::text::uuid",
            &[&relay_id],
        )?
        .get(0);
    if count >= MAX_PENDING_PER_RELAY {
        return Ok((
            (
                429,
                json!({"error": "webhook queue full while target machine is offline"}),
            ),
            None,
        ));
    }

    db.client.execute(
        "INSERT INTO bot_webhook_deliveries (relay_id, headers, body)
         VALUES ($1::text::uuid, $2, $3)",
        &[&relay_id, headers, &raw_body],
    )?;

    if headers["x-github-event"] == "ping" {
        return Ok(((200, json!({"ok": true, "pong": true})), Some(node)));
    }
    Ok(((202, json!({"ok": true, "queued": true})), Some(node)))
}

#[cfg(test)]
mod tests {
    use crate::{
        auth,
        testing::{MEMBER, TestPg},
    };
    use serde_json::json;

    #[test]
    fn relay_mints_enqueues_isolates_by_node_acks_and_revokes() {
        let t = TestPg::new();
        let (api, links) = t.routers();
        let mut client = t.client();
        let tok_a = auth::mint(&mut client, "node-a", Some(MEMBER)).unwrap();
        let tok_b = auth::mint(&mut client, "node-b", Some(MEMBER)).unwrap();
        let proto = trame_protocol::registry().version.to_string();
        let h_a = [
            ("authorization", format!("Bearer {tok_a}")),
            ("x-trame-protocol", proto.clone()),
        ];
        let h_b = [
            ("authorization", format!("Bearer {tok_b}")),
            ("x-trame-protocol", proto),
        ];
        let refs_a: Vec<(&str, &str)> = h_a.iter().map(|(k, v)| (*k, v.as_str())).collect();
        let refs_b: Vec<(&str, &str)> = h_b.iter().map(|(k, v)| (*k, v.as_str())).collect();

        let bot_id = "00000000-0000-4000-8000-000000000201";
        let wh_id = "00000000-0000-4000-8000-000000000202";
        let (st, minted, _) = t.call(
            &api,
            "POST",
            "/api/webhooks",
            &refs_a,
            Some(&json!({"botId": bot_id, "webhookId": wh_id})),
        );
        assert_eq!(st, 201);
        let relay_id = minted["id"].as_str().unwrap().to_owned();
        let path = minted["path"].as_str().unwrap().to_owned();

        // public GitHub ping answers 200 pong
        let (st, pong, _) = t.call(
            &links,
            "POST",
            &path,
            &[
                ("x-github-event", "ping"),
                ("x-hub-signature-256", "sha256=deadbeef"),
            ],
            Some(&json!({"zen": "keep it simple"})),
        );
        assert_eq!(st, 200);
        assert_eq!(pong["pong"], true);

        // node-b cannot see node-a's pending deliveries
        let (st, pending_b, _) = t.call(&api, "GET", "/api/webhooks/pending", &refs_b, None);
        assert_eq!(st, 200);
        assert_eq!(pending_b["deliveries"], json!([]));

        // node-a drains and acks
        let (st, pending_a, _) = t.call(&api, "GET", "/api/webhooks/pending", &refs_a, None);
        assert_eq!(st, 200);
        let deliveries = pending_a["deliveries"].as_array().unwrap();
        assert_eq!(deliveries.len(), 1);
        assert_eq!(deliveries[0]["webhookId"], wh_id);
        assert_eq!(
            deliveries[0]["headers"]["x-hub-signature-256"],
            "sha256=deadbeef"
        );

        let del_id = deliveries[0]["id"].as_str().unwrap();
        let (st, acked, _) = t.call(
            &api,
            "POST",
            "/api/webhooks/ack",
            &refs_a,
            Some(&json!({"ids": [del_id]})),
        );
        assert_eq!(st, 200);
        assert_eq!(acked["acked"], 1);

        // revoke turns public URL into 404
        let (st, _, _) = t.call(
            &api,
            "DELETE",
            &format!("/api/webhooks/{relay_id}"),
            &refs_a,
            None,
        );
        assert_eq!(st, 200);
        let (st, _, _) = t.call(&links, "POST", &path, &[], Some(&json!({})));
        assert_eq!(st, 404);
    }
}
