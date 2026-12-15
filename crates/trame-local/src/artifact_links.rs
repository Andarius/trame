use crate::{artifacts, db::Db, routes::valid_uuid, token};
use anyhow::Result;
use postgres::Client;
use serde_json::{Value, json};
use std::io::Read as _;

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
         ALTER TABLE artifact_links ADD COLUMN IF NOT EXISTS version int;
         ALTER TABLE artifact_links ADD COLUMN IF NOT EXISTS passcode_hash text;
         CREATE INDEX IF NOT EXISTS artifact_links_artifact ON artifact_links (artifact_id);
         COMMENT ON TABLE artifact_links IS
           'Hub-only: read-only artifact links (sha-256 of the token), served at /l/a/<token>. Revoke by setting revoked_at.';
         COMMENT ON COLUMN artifact_links.version IS 'The version shown; null follows the latest.';
         COMMENT ON COLUMN artifact_links.passcode_hash IS 'sha-256 of <token>:<passcode>; null when the link needs none.'",
    )?;
    Ok(())
}

/// True for the routes `api` answers, whose JSON body the hub must parse.
pub fn is_route(method: &str, path: &str) -> bool {
    route(method, path).is_some()
}

fn route<'a>(method: &str, path: &'a str) -> Option<(&'a str, &'a str)> {
    path.strip_prefix("/api/artifacts/")?
        .split_once('/')
        .filter(|(id, action)| {
            method == "POST" && valid_uuid(id) && matches!(*action, "link" | "unlink")
        })
}

/// `POST /api/artifacts/<id>/link` mints a link, `/unlink` revokes all of them; None for any other route.
/// The link body takes `version` (a number, or `"latest"` to follow new versions; default the
/// current one) and `private` (true: the link asks for the passcode it returns).
pub fn api(
    db: &mut Db,
    method: &str,
    path: &str,
    member: &str,
    body: &Value,
) -> Result<Option<(u16, Value)>> {
    let Some((id, action)) = route(method, path) else {
        return Ok(None);
    };
    if action == "unlink" {
        let revoked = db.client.execute(
            "UPDATE artifact_links SET revoked_at = now() WHERE artifact_id = $1::text::uuid AND revoked_at IS NULL",
            &[&id],
        )?;
        return Ok(Some((200, json!({"revoked": revoked}))));
    }
    let asked = match &body["version"] {
        Value::Null => None,
        Value::String(s) if s == "latest" => None,
        Value::Number(n) => match n.as_i64() {
            Some(v) if v > 0 => Some(v),
            _ => return Ok(Some(bad("version must be a positive number or \"latest\""))),
        },
        _ => return Ok(Some(bad("version must be a positive number or \"latest\""))),
    };
    let Some(current) = version(db, id, asked)? else {
        let missing = match asked {
            Some(v) => format!("no version {v} of this artifact on the hub"),
            None => "no such artifact on the hub".to_owned(),
        };
        return Ok(Some((404, json!({"error": missing}))));
    };
    let pinned = (body["version"] != json!("latest")).then_some(current);
    let token = token::generate()?;
    let passcode = (body["private"] == json!(true))
        .then(passcode)
        .transpose()?;
    db.client.execute(
        "INSERT INTO artifact_links (artifact_id, token_hash, created_by, version, passcode_hash)
         VALUES ($1::text::uuid, $2, $3, $4, $5)",
        &[
            &id,
            &token::hash(&token),
            &member,
            &pinned.map(i32::try_from).transpose()?,
            &passcode.as_deref().map(|p| passcode_hash(&token, p)),
        ],
    )?;
    Ok(Some((
        200,
        json!({"token": token, "path": format!("/l/a/{token}"), "version": pinned, "passcode": passcode}),
    )))
}

fn bad(message: &str) -> (u16, Value) {
    (400, json!({"error": message}))
}

/// The newest live version number, or `asked` when it exists; None when missing.
fn version(db: &mut Db, id: &str, asked: Option<i64>) -> Result<Option<i64>> {
    Ok(db
        .query(
            "select max(v.version)::int8 as version from artifact_versions v
               join artifacts a on a.id = v.artifact_id and not a.deleted
              where v.artifact_id = $1 and not v.deleted and ($2::int is null or v.version = $2::int)",
            &[json!(id), json!(asked)],
        )?
        .first()
        .and_then(|r| r["version"].as_i64()))
}

const PASSCODE_ALPHABET: &[u8] = b"abcdefghjkmnpqrstuvwxyz23456789";

/// 12 characters (~59 bits) shown as `xxxx-xxxx-xxxx`.
fn passcode() -> Result<String> {
    let mut urandom = std::fs::File::open("/dev/urandom")?;
    let mut code = String::new();
    while code.len() < 14 {
        let mut b = [0; 1];
        urandom.read_exact(&mut b)?;
        // 248 = 8 × 31: rejecting the rest keeps every character equally likely
        if b[0] < 248 {
            if code.len() == 4 || code.len() == 9 {
                code.push('-');
            }
            code.push(PASSCODE_ALPHABET[usize::from(b[0]) % PASSCODE_ALPHABET.len()] as char);
        }
    }
    Ok(code)
}

fn passcode_hash(token: &str, passcode: &str) -> String {
    let typed: String = passcode
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_lowercase())
        .collect();
    token::hash(&format!("{token}:{typed}"))
}

/// What a link answers.
#[derive(Debug, PartialEq)]
pub enum Page {
    /// Unknown or revoked token, or the artifact or its pinned version is gone.
    Gone,
    /// The link needs its passcode; `wrong` after a mistyped one.
    Locked { wrong: bool },
    /// The read-only page, with the cookie to set after a correct passcode.
    Open {
        html: String,
        cookie: Option<String>,
    },
}

/// The page of a live link; `cookie` is the one `Open` set earlier, `passcode` what the viewer typed.
pub fn page(
    db: &mut Db,
    token: &str,
    cookie: Option<&str>,
    passcode: Option<&str>,
) -> Result<Page> {
    let Some(row) = db.client.query_opt(
        "SELECT artifact_id::text, version::int8, passcode_hash FROM artifact_links
          WHERE token_hash = $1 AND revoked_at IS NULL",
        &[&token::hash(token)],
    )?
    else {
        return Ok(Page::Gone);
    };
    let id: String = row.get(0);
    let version: Option<i64> = row.get(1);
    let locked: Option<String> = row.get(2);
    let mut set = None;
    if let Some(hash) = locked {
        let pass = view_cookie(&hash);
        match passcode {
            Some(typed) if passcode_hash(token, typed) == hash => set = Some(pass),
            Some(_) => return Ok(Page::Locked { wrong: true }),
            None if cookie == Some(pass.as_str()) => {}
            None => return Ok(Page::Locked { wrong: false }),
        }
    }
    Ok(match artifacts::shared_page(db, &id, version)? {
        Some(html) => Page::Open { html, cookie: set },
        None => Page::Gone,
    })
}

/// The cookie value proving the passcode was typed; derived from the stored hash.
fn view_cookie(passcode_hash: &str) -> String {
    token::hash(&format!("view:{passcode_hash}"))
}

/// The passcode form a private link shows first.
pub fn lock_page(wrong: bool) -> String {
    let notice = if wrong {
        r#"<p class="err">Wrong passcode, try again.</p>"#
    } else {
        ""
    };
    format!(
        r#"<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Shared artifact</title>
<style>body{{font:16px system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0;color:#222}}form{{display:grid;gap:.6rem;width:min(20rem,90vw)}}input,button{{font:inherit;padding:.5rem}}.err{{color:#b00020;margin:0}}@media (prefers-color-scheme:dark){{body{{background:#1b1b1b;color:#eee}}}}</style></head>
<body><form method="post"><label for="p">This artifact needs a passcode.</label>{notice}<input id="p" name="passcode" autocomplete="off" autofocus required><button>Open</button></form></body></html>"#
    )
}

/// Headers of the passcode form: no script, posts only to itself.
pub const LOCK_CSP: &str =
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'";
