use anyhow::{Result, bail};
use postgres::Client;
use trame_local::token;

pub(crate) fn ensure_schema(client: &mut Client) -> Result<()> {
    client.batch_execute(
        "CREATE TABLE IF NOT EXISTS api_tokens (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            token_hash text NOT NULL UNIQUE,
            node_id text NOT NULL,
            created_at timestamptz NOT NULL DEFAULT now(),
            revoked boolean NOT NULL DEFAULT false
         );
         COMMENT ON TABLE api_tokens IS
           'Hub-only: per-device opaque API tokens (sha-256 of the token). Revoke by flipping revoked.'",
    )?;
    Ok(())
}

pub(crate) fn mint(client: &mut Client, node: &str, explicit_user: Option<&str>) -> Result<String> {
    let mut tx = client.transaction()?;
    // Device bindings have no unique index on node_id.
    tx.execute(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        &[&node],
    )?;
    tx.batch_execute(crate::sync::WRITE_LOCK)?;
    if tx
        .query_opt(
            "SELECT 1 FROM devices WHERE node_id=$1 AND NOT deleted LIMIT 1",
            &[&node],
        )?
        .is_none()
    {
        let user = if let Some(id) = explicit_user {
            id.to_owned()
        } else {
            let members = tx.query(
                "SELECT id::text FROM users WHERE role='member' AND NOT deleted LIMIT 2",
                &[],
            )?;
            let [member] = members.as_slice() else {
                bail!("pass a user ID when there is no single active member");
            };
            member.get(0)
        };
        tx.execute(
            "INSERT INTO devices (node_id, user_id, origin) VALUES ($1, $2::text::uuid, 'hub-api')",
            &[&node, &user],
        )?;
    }
    let token = token::generate()?;
    tx.execute(
        "INSERT INTO api_tokens (token_hash, node_id) VALUES ($1, $2)",
        &[&token::hash(&token), &node],
    )?;
    tx.commit()?;
    Ok(token)
}

/// Binds a new guest user to `node` and mints its token, in one transaction; returns (user id, token).
pub(crate) fn invite(client: &mut Client, name: &str, node: &str) -> Result<(String, String)> {
    let mut tx = client.transaction()?;
    tx.execute(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        &[&node],
    )?;
    tx.batch_execute(crate::sync::WRITE_LOCK)?;
    if tx
        .query_opt(
            "SELECT 1 FROM devices WHERE node_id=$1 AND NOT deleted LIMIT 1",
            &[&node],
        )?
        .is_some()
    {
        bail!("device '{node}' is already bound to a user");
    }
    let user: String = tx
        .query_one(
            "INSERT INTO users (name, role, origin) VALUES ($1, 'guest', 'hub-api') RETURNING id::text",
            &[&name],
        )?
        .get(0);
    tx.execute(
        "INSERT INTO devices (node_id, user_id, origin) VALUES ($1, $2::text::uuid, 'hub-api')",
        &[&node, &user],
    )?;
    let token = token::generate()?;
    tx.execute(
        "INSERT INTO api_tokens (token_hash, node_id) VALUES ($1, $2)",
        &[&token::hash(&token), &node],
    )?;
    tx.commit()?;
    Ok((user, token))
}

pub(crate) struct Caller {
    pub(crate) node: String,
    /// The device's user, whatever its role or state.
    pub(crate) user: Option<String>,
    /// The device's user when it is a live member.
    pub(crate) member: Option<String>,
}

pub(crate) fn lookup(client: &mut Client, token: &str) -> Result<Option<Caller>> {
    Ok(client
        .query_opt(
            "SELECT t.node_id, d.user_id::text, u.id::text
           FROM api_tokens t
           LEFT JOIN LATERAL (SELECT user_id FROM devices
             WHERE node_id=t.node_id AND NOT deleted ORDER BY id LIMIT 1) d ON true
           LEFT JOIN users u ON u.id=d.user_id AND u.role='member' AND NOT u.deleted
          WHERE t.token_hash=$1 AND NOT t.revoked",
            &[&token::hash(token)],
        )?
        .map(|row| Caller {
            node: row.get(0),
            user: row.get(1),
            member: row.get(2),
        }))
}

#[cfg(test)]
mod tests {
    use crate::testing::TestPg;

    #[test]
    fn invite_binds_a_new_guest_once() {
        let t = TestPg::new();
        let mut client = t.client();
        let (user, token) = super::invite(&mut client, "Gia", "gia-laptop").unwrap();
        let caller = super::lookup(&mut client, &token).unwrap().unwrap();
        assert_eq!(
            (caller.node.as_str(), caller.user.as_deref(), caller.member),
            ("gia-laptop", Some(user.as_str()), None)
        );
        let role: String = client
            .query_one("select role from users where id = $1::text::uuid", &[&user])
            .unwrap()
            .get(0);
        assert_eq!(role, "guest");
        assert!(super::invite(&mut client, "Gia again", "gia-laptop").is_err());
    }
}
