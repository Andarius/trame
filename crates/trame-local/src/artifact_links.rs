use crate::{artifacts, db::Db, routes::valid_uuid, token};
use anyhow::Result;
use postgres::Client;
use serde_json::{Value, json};

/// Creates the hub-only `artifact_links` table; the hub runs it at start.
pub fn ensure_schema(client: &mut Client) -> Result<()> {
    client.batch_execute(
        "CREATE TABLE IF NOT EXISTS artifact_links (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            artifact_id uuid NOT NULL,
            token_hash text NOT NULL UNIQUE,
            created_by text NOT NULL,
            created_at timestamptz NOT NULL DEFAULT now(),
            revoked_at timestamptz
         );
         CREATE INDEX IF NOT EXISTS artifact_links_artifact ON artifact_links (artifact_id);
         COMMENT ON TABLE artifact_links IS
           'Hub-only: public read-only artifact links (sha-256 of the token), served at /l/a/<token>. Revoke by setting revoked_at.'",
    )?;
    Ok(())
}

/// `POST /api/artifacts/<id>/link` mints a link, `/unlink` revokes all of them; None for any other route.
pub fn api(db: &mut Db, method: &str, path: &str, member: &str) -> Result<Option<(u16, Value)>> {
    let Some((id, action)) = path
        .strip_prefix("/api/artifacts/")
        .and_then(|rest| rest.split_once('/'))
        .filter(|(id, action)| {
            method == "POST" && valid_uuid(id) && matches!(*action, "link" | "unlink")
        })
    else {
        return Ok(None);
    };
    if action == "unlink" {
        let revoked = db.client.execute(
            "UPDATE artifact_links SET revoked_at = now() WHERE artifact_id = $1::text::uuid AND revoked_at IS NULL",
            &[&id],
        )?;
        return Ok(Some((200, json!({"revoked": revoked}))));
    }
    if artifacts::html(db, id, None)?.is_none() {
        return Ok(Some((404, json!({"error": "no such artifact on the hub"}))));
    }
    let token = token::generate()?;
    db.client.execute(
        "INSERT INTO artifact_links (artifact_id, token_hash, created_by) VALUES ($1::text::uuid, $2, $3)",
        &[&id, &token::hash(&token), &member],
    )?;
    Ok(Some((
        200,
        json!({"token": token, "path": format!("/l/a/{token}")}),
    )))
}

/// The read-only page a live link shows; None when the token is unknown or revoked, or the artifact is gone.
pub fn page(db: &mut Db, token: &str) -> Result<Option<String>> {
    let Some(row) = db.client.query_opt(
        "SELECT artifact_id::text FROM artifact_links WHERE token_hash = $1 AND revoked_at IS NULL",
        &[&token::hash(token)],
    )?
    else {
        return Ok(None);
    };
    let id: String = row.get(0);
    artifacts::shared_page(db, &id)
}
