use crate::{
    acl::{self, AGENT},
    auth::Caller,
    sync::utf16_prefix,
    validate::is_uuid,
};
use anyhow::Result;
use postgres::Client;
use serde_json::{Map, Value, json};
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};
use trame_core::{js_string, trim};
use trame_local::{db::Db, token};

const MAX_BODY: usize = 20_000;
const MAX_NAME: usize = 60;
const MAX_ORIGINS: usize = 8;
const DEFAULT_TTL_DAYS: i64 = 30;
const MAX_TTL_DAYS: i64 = 365;
/// Per link, not per IP: the token is the only identity a public caller can't spoof.
pub(crate) const WRITE_LIMITS: [(usize, Duration); 2] = [
    (20, Duration::from_mins(1)),
    (300, Duration::from_hours(24)),
];

type Reply = (u16, Value);

pub(crate) fn ensure_schema(client: &mut Client) -> Result<()> {
    client.batch_execute(&format!(
        "CREATE TABLE IF NOT EXISTS comment_links (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            page_id uuid NOT NULL,
            token_hash text NOT NULL UNIQUE,
            origins text[] NOT NULL,
            created_by text NOT NULL,
            created_at timestamptz NOT NULL DEFAULT now(),
            revoked_at timestamptz
         );
         ALTER TABLE comment_links ADD COLUMN IF NOT EXISTS expires_at timestamptz NOT NULL
           DEFAULT now() + interval '{DEFAULT_TTL_DAYS} days';
         COMMENT ON TABLE comment_links IS
           'Hub-only: html-comments tokens (sha-256) letting pages served from origins read/post html: threads on page_id. Revoke by setting revoked_at; dead after expires_at.'"
    ))?;
    Ok(())
}

fn error(status: u16, message: &str) -> Reply {
    (status, json!({"error": message}))
}

/// The authenticated comment-link routes under /api.
pub(crate) enum Route {
    Mint,
    Revoke(String),
}

pub(crate) fn route(method: &str, path: &str) -> Option<Route> {
    let rest = path.strip_prefix("/api/comment-links")?;
    match (method, rest) {
        ("POST", "") => Some(Route::Mint),
        ("DELETE", id) => id
            .strip_prefix('/')
            .filter(|id| !id.is_empty() && !id.contains('/'))
            .map(|id| Route::Revoke(id.to_owned())),
        _ => None,
    }
}

fn origin_allowed(origin: &str) -> bool {
    if origin == "null" {
        return true;
    }
    let Some(rest) = origin
        .strip_prefix("https://")
        .or_else(|| origin.strip_prefix("http://"))
    else {
        return false;
    };
    let (host, port) = rest.split_once(':').unwrap_or((rest, ""));
    !host.is_empty()
        && host
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'-')
        && (!rest.contains(':') || (!port.is_empty() && port.bytes().all(|b| b.is_ascii_digit())))
}

pub(crate) fn api(db: &mut Db, caller: &Caller, route: &Route, body: &Value) -> Result<Reply> {
    match route {
        Route::Mint => mint(db, caller, body),
        Route::Revoke(id) => revoke(db, caller, id),
    }
}

fn mint(db: &mut Db, caller: &Caller, p: &Value) -> Result<Reply> {
    let Some(page) = p["page_id"].as_str().filter(|id| is_uuid(id)) else {
        return Ok(error(400, "page_id must be a uuid"));
    };
    let origins = p["origins"].as_array().cloned().unwrap_or_default();
    if origins.is_empty()
        || origins.len() > MAX_ORIGINS
        || !origins
            .iter()
            .all(|o| o.as_str().is_some_and(origin_allowed))
    {
        return Ok(error(
            400,
            &format!("origins: 1..{MAX_ORIGINS} values like https://host or null"),
        ));
    }
    let ttl = match &p["ttl_days"] {
        Value::Null => Some(DEFAULT_TTL_DAYS),
        ttl => crate::validate::integer(Some(ttl), Some(1), Some(MAX_TTL_DAYS)).ok(),
    };
    let Some(ttl) = ttl else {
        return Ok(error(
            400,
            &format!("ttl_days must be an integer 1..{MAX_TTL_DAYS}"),
        ));
    };
    if !acl::may_edit(&acl::load(db, caller.user.as_deref())?, page) {
        return Ok(error(403, "no edit access to page"));
    }
    let token = token::generate()?;
    let rows = db.query(
        "insert into comment_links (page_id, token_hash, origins, created_by, expires_at)
         values ($1, $2, $3, $4, now() + make_interval(days => $5)) returning id, expires_at",
        &[
            json!(page),
            json!(token::hash(&token)),
            Value::Array(origins),
            json!(caller.node),
            json!(ttl),
        ],
    )?;
    let row = rows.first().cloned().unwrap_or(Value::Null);
    Ok((
        200,
        json!({"id": row["id"], "token": token, "expires_at": row["expires_at"]}),
    ))
}

fn revoke(db: &mut Db, caller: &Caller, id: &str) -> Result<Reply> {
    if !is_uuid(id) {
        return Ok(error(400, "bad id"));
    }
    let rows = db.query(
        "select page_id from comment_links where id=$1 and revoked_at is null",
        &[json!(id)],
    )?;
    let Some(row) = rows.first() else {
        return Ok(error(404, "not found"));
    };
    let access = acl::load(db, caller.user.as_deref())?;
    if !acl::may_edit(&access, &js_string(&row["page_id"])) {
        return Ok(error(403, "no edit access to page"));
    }
    db.query(
        "update comment_links set revoked_at=now() where id=$1",
        &[json!(id)],
    )?;
    Ok((200, json!({"revoked": id})))
}

/// Sliding-window limiter: a hit counts only if every window still has room.
pub(crate) struct Limiter {
    limits: Vec<(usize, Duration)>,
    hits: Mutex<HashMap<String, Vec<Instant>>>,
}

impl Limiter {
    pub(crate) fn new(limits: &[(usize, Duration)]) -> Self {
        Self {
            limits: limits.to_vec(),
            hits: Mutex::default(),
        }
    }

    pub(crate) fn allow(&self, key: &str) -> bool {
        let now = Instant::now();
        let longest = self
            .limits
            .iter()
            .map(|(_, w)| *w)
            .max()
            .unwrap_or_default();
        let mut hits = self
            .hits
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let recent = hits.entry(key.to_owned()).or_default();
        recent.retain(|t| now.duration_since(*t) < longest);
        if self.limits.iter().any(|(max, w)| {
            recent
                .iter()
                .filter(|t| now.duration_since(**t) < *w)
                .count()
                >= *max
        }) {
            return false;
        }
        recent.push(now);
        true
    }
}

pub(crate) fn cors(origin: &str) -> Vec<(&'static str, String)> {
    vec![
        ("access-control-allow-origin", origin.to_owned()),
        (
            "access-control-allow-headers",
            "content-type, x-hc-link, x-hc-visitor".into(),
        ),
        ("access-control-allow-methods", "GET, POST, OPTIONS".into()),
        ("access-control-max-age", "600".into()),
        ("vary", "origin".into()),
        ("cache-control", "no-store".into()),
    ]
}

/// Does a live link allow `origin` (the CORS preflight)?
pub(crate) fn origin_known(db: &mut Db, origin: &str) -> Result<bool> {
    Ok(!db
        .query(
            "select 1 as known from comment_links
              where revoked_at is null and expires_at > now() and $1 = any(origins) limit 1",
            &[json!(origin)],
        )?
        .is_empty())
}

pub(crate) struct Link {
    pub(crate) id: String,
    page: String,
    origins: Vec<String>,
}

pub(crate) enum Gate {
    Open(Link),
    Closed(Reply),
}

/// Resolves the link and checks the caller's origin against it.
pub(crate) fn gate(db: &mut Db, token: Option<&str>, origin: &str) -> Result<Gate> {
    let found = match token.filter(|t| !t.is_empty()) {
        Some(token) => db.query(
            "select id, page_id, origins from comment_links
              where token_hash=$1 and revoked_at is null and expires_at > now()",
            &[json!(token::hash(token))],
        )?,
        None => Vec::new(),
    };
    let Some(row) = found.first() else {
        return Ok(Gate::Closed(error(401, "unknown, expired or revoked link")));
    };
    let link = Link {
        id: js_string(&row["id"]),
        page: js_string(&row["page_id"]),
        origins: row["origins"]
            .as_array()
            .map(|o| o.iter().map(js_string).collect())
            .unwrap_or_default(),
    };
    if !link.origins.iter().any(|o| o == origin) {
        return Ok(Gate::Closed(error(403, "origin not allowed")));
    }
    Ok(Gate::Open(link))
}

fn parse_meta(v: &Value) -> Map<String, Value> {
    match v {
        Value::Object(m) => m.clone(),
        Value::String(s) => match serde_json::from_str(s) {
            Ok(Value::Object(m)) => m,
            _ => Map::new(),
        },
        _ => Map::new(),
    }
}

// only what the page renders: never user ids, origins or raw visitor ids
fn public_meta(m: &Map<String, Value>) -> Value {
    let mut out = Map::new();
    for k in ["html", "visitor_tag", "model", "in", "out", "ms"] {
        if let Some(v) = m.get(k) {
            out.insert(k.into(), v.clone());
        }
    }
    Value::Object(out)
}

pub(crate) fn threads(db: &mut Db, link: &Link) -> Result<Reply> {
    let rows = db.query(
        "select c.id, c.block_id, c.anchor, c.body, c.author, c.author_id, c.resolved, c.meta, c.updated_at,
                s.status as agent_status, s.agent as agent_status_agent
           from page_comments c
           left join lateral (
             select status, agent from comment_agent_status
              where comment_id = c.id and not deleted order by updated_at desc limit 1
           ) s on true
          where c.page_id=$1 and c.block_id like 'html:%' and not c.deleted
          order by c.id",
        &[json!(link.page)],
    )?;
    let out = rows
        .into_iter()
        .map(|mut r| {
            r["author_id"] = if r["author_id"] == AGENT {
                json!(AGENT)
            } else {
                Value::Null
            };
            r["meta"] = public_meta(&parse_meta(&r["meta"]));
            r
        })
        .collect();
    Ok((200, Value::Array(out)))
}

fn thread_id(v: &Value) -> Option<&str> {
    v.as_str().filter(|id| {
        id.strip_prefix("html:").is_some_and(|rest| {
            (6..=32).contains(&rest.len())
                && rest
                    .bytes()
                    .all(|b| b.is_ascii_digit() || b.is_ascii_lowercase())
        })
    })
}

fn visitor_ok(v: &str) -> bool {
    (16..=64).contains(&v.len())
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub(crate) fn comment(db: &mut Db, link: &Link, visitor: &str, p: &Value) -> Result<Reply> {
    if !visitor_ok(visitor) {
        return Ok(error(400, "missing visitor id"));
    }
    let text = |k: &str| {
        p[k].as_str()
            .map(|s| trim(s).to_owned())
            .unwrap_or_default()
    };
    let (name, body) = (text("name"), text("body"));
    let Some(block) = thread_id(&p["block_id"]) else {
        return Ok(error(400, "bad block_id"));
    };
    let utf16 = |s: &str| s.encode_utf16().count();
    if name.is_empty() || utf16(&name) > MAX_NAME {
        return Ok(error(400, &format!("name must be 1..{MAX_NAME} chars")));
    }
    if body.is_empty() || utf16(&body) > MAX_BODY {
        return Ok(error(400, &format!("body must be 1..{MAX_BODY} chars")));
    }
    let mut meta = Map::new();
    let html = &p["meta"]["html"];
    if trame_core::truthy(html) && (html.is_object() || html.is_array()) {
        meta.insert("html".into(), html.clone());
    }
    // a stable per (link, visitor) colour tag: a second "Julien" shows as another person
    let tag = token::hash(&format!("{}:{visitor}", link.id));
    meta.insert("visitor_tag".into(), json!(tag[..8]));
    let anchor = p["anchor"]
        .as_str()
        .map(|a| utf16_prefix(a, 2000))
        .unwrap_or_default();
    let rows = db.transaction(|db| {
        crate::sync::serialize_writes(db)?;
        db.query("select set_config('trame.source', 'link', true)", &[])?;
        db.query(
            "insert into page_comments (page_id, block_id, anchor, body, author, meta, origin)
             values ($1, $2, $3, $4, $5, $6, 'hub-link') returning id",
            &[
                json!(link.page),
                json!(block),
                json!(anchor),
                json!(body),
                json!(name),
                // meta is a text column holding JSON
                json!(trame_local::json::stringify(&Value::Object(meta))),
            ],
        )
    })?;
    Ok((200, json!({"id": rows.first().map(|r| r["id"].clone())})))
}

pub(crate) fn resolve(db: &mut Db, link: &Link, p: &Value) -> Result<Reply> {
    let (Some(block), Some(resolved)) = (thread_id(&p["block_id"]), p["resolved"].as_bool()) else {
        return Ok(error(400, "bad block_id/resolved"));
    };
    let rows = db.transaction(|db| {
        crate::sync::serialize_writes(db)?;
        db.query("select set_config('trame.source', 'link', true)", &[])?;
        db.query(
            "update page_comments set resolved=$3, updated_at=now()
              where page_id=$1 and block_id=$2 and resolved<>$3 and not deleted returning id",
            &[json!(link.page), json!(block), json!(resolved)],
        )
    })?;
    Ok((200, json!({"updated": rows.len()})))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        auth,
        testing::{MEMBER, TestPg},
    };

    const PAGE: &str = "00000000-0000-4000-8000-0000000000c1";
    const SITE: &str = "https://demo.sites.example";
    const VISITOR: &str = "visitor-aaaaaaaaaaaaaaaa";

    #[test]
    fn origins_match_the_bun_pattern() {
        for (origin, ok) in [
            ("null", true),
            ("https://demo.sites.example", true),
            ("http://localhost:8080", true),
            ("https://demo.sites.example/x", false),
            ("https://Demo.example", false),
            ("https://host:", false),
            ("file://x", false),
        ] {
            assert_eq!(origin_allowed(origin), ok, "{origin}");
        }
    }

    #[test]
    fn limiter_counts_every_window() {
        let limiter = Limiter::new(&[(2, Duration::from_mins(1))]);
        assert_eq!(
            [
                limiter.allow("a"),
                limiter.allow("a"),
                limiter.allow("a"),
                limiter.allow("b")
            ],
            [true, true, false, true]
        );
    }

    #[test]
    fn comment_links_mint_gate_post_and_revoke() {
        let t = TestPg::new();
        let mut client = t.client();
        client
            .execute(
                &format!("insert into pages (id, title, origin) values ('{PAGE}', 'Spec', 't')"),
                &[],
            )
            .unwrap();
        let member = auth::mint(&mut client, "member-dev", Some(MEMBER)).unwrap();
        let (_, guest) = auth::invite(&mut client, "Guest", "guest-dev").unwrap();
        let (api, public) = t.routers();
        let mint = |token: &str, body: &Value| {
            let bearer = format!("Bearer {token}");
            let (status, reply, _) = t.call(
                &api,
                "POST",
                "/api/comment-links",
                &[("authorization", &bearer)],
                Some(body),
            );
            (status, reply)
        };
        for (token, body, status) in [
            (&member, json!({"page_id": PAGE, "origins": [SITE]}), 200),
            (&guest, json!({"page_id": PAGE, "origins": [SITE]}), 403),
            (&member, json!({"page_id": PAGE, "origins": []}), 400),
            (
                &member,
                json!({"page_id": PAGE, "origins": [format!("{SITE}/x")]}),
                400,
            ),
            (&member, json!({"page_id": PAGE, "origins": ["null"]}), 200),
            (
                &member,
                json!({"page_id": PAGE, "origins": [SITE], "ttl_days": 7}),
                200,
            ),
            (
                &member,
                json!({"page_id": PAGE, "origins": [SITE], "ttl_days": 0}),
                400,
            ),
            (
                &member,
                json!({"page_id": PAGE, "origins": [SITE], "ttl_days": 400}),
                400,
            ),
            (&member, json!({"page_id": "nope", "origins": [SITE]}), 400),
        ] {
            assert_eq!(mint(token, &body).0, status, "{body}");
        }
        let (_, link) = mint(&member, &json!({"page_id": PAGE, "origins": [SITE]}));
        let token = link["token"].as_str().unwrap().to_owned();
        let (_, expired) = mint(&member, &json!({"page_id": PAGE, "origins": [SITE]}));
        client
            .execute(
                "update comment_links set expires_at = now() - interval '1 second' where id = $1::text::uuid",
                &[&expired["id"].as_str().unwrap()],
            )
            .unwrap();

        let call = |path: &str, link: &str, origin: &str, visitor: &str, body: Option<&Value>| {
            let headers = [
                ("origin", origin),
                ("x-hc-link", link),
                ("x-hc-visitor", visitor),
                ("content-type", "application/json"),
            ];
            let method = if body.is_some() { "POST" } else { "GET" };
            t.call(&public, method, path, &headers, body)
        };
        let comment = json!({
            "block_id": "html:abc123def456", "anchor": "§ Model — “price_lines”", "body": "is this replacing article_prices?",
            "name": "Carlo", "meta": {"html": {"quote": "price_lines", "prefix": "", "suffix": "", "heading": "Model"}},
        });
        let with = |k: &str, v: &str| {
            let mut c = comment.clone();
            c[k] = json!(v);
            c
        };
        let expired_token = expired["token"].as_str().unwrap();
        for (link, origin, visitor, body, status) in [
            ("nope", SITE, VISITOR, None, 401),
            (expired_token, SITE, VISITOR, None, 401),
            (token.as_str(), "https://evil.example", VISITOR, None, 403),
            (token.as_str(), SITE, VISITOR, Some(with("name", " ")), 400),
            (token.as_str(), SITE, "short", Some(comment.clone()), 400),
            (
                token.as_str(),
                SITE,
                VISITOR,
                Some(with("block_id", "b1")),
                400,
            ),
        ] {
            let path = if body.is_some() {
                "/l/c/comments"
            } else {
                "/l/c/threads"
            };
            assert_eq!(
                call(path, link, origin, visitor, body.as_ref()).0,
                status,
                "{link} {origin} {body:?}"
            );
        }

        // preflight answers only origins a live link allows
        let preflight = |origin: &str| {
            t.call(
                &public,
                "OPTIONS",
                "/l/c/threads",
                &[("origin", origin)],
                None,
            )
        };
        let (status, _, headers) = preflight(SITE);
        assert_eq!(
            (
                status,
                headers["access-control-allow-origin"].to_str().unwrap()
            ),
            (204, SITE)
        );
        assert_eq!(preflight("https://evil.example").0, 403);

        // a posted comment lands on the linked page, tagged per visitor, without leaking ids
        for visitor in [VISITOR, "visitor-bbbbbbbbbbbbbbbb"] {
            assert_eq!(
                call("/l/c/comments", &token, SITE, visitor, Some(&comment)).0,
                200
            );
        }
        client
            .execute(
                &format!(
                    "insert into page_comments (page_id, block_id, body, author, author_id, meta, origin) values
                       ('{PAGE}', 'html:abc123def456', 'agent answer', 'claude', '{AGENT}', '{{\"model\":\"claude-opus-5-5\",\"in\":10}}', 't'),
                       ('{PAGE}', 'b-other', 'block comment', 'Julien', '{MEMBER}', null, 't')"
                ),
                &[],
            )
            .unwrap();
        let (status, rows, headers) = call("/l/c/threads", &token, SITE, VISITOR, None);
        assert_eq!(
            (
                status,
                headers["access-control-allow-origin"].to_str().unwrap()
            ),
            (200, SITE)
        );
        let mut authors: Vec<_> = rows
            .as_array()
            .unwrap()
            .iter()
            .map(|r| (r["author"].clone(), r["author_id"].clone()))
            .collect();
        authors.sort_by_key(|(a, _)| a.to_string());
        assert_eq!(
            authors,
            [
                (json!("Carlo"), Value::Null),
                (json!("Carlo"), Value::Null),
                (json!("claude"), json!(AGENT))
            ]
        );
        let tags: std::collections::HashSet<_> = rows
            .as_array()
            .unwrap()
            .iter()
            .filter(|r| r["author"] == "Carlo")
            .map(|r| r["meta"]["visitor_tag"].to_string())
            .collect();
        assert_eq!(tags.len(), 2, "{rows}");
        assert!(!rows.to_string().contains(VISITOR));
        let stored = client
            .query("select c.origin, l.source from page_comments c join change_log l on l.row_id = c.id where c.author = 'Carlo'", &[])
            .unwrap();
        assert!(
            stored
                .iter()
                .all(|r| (r.get::<_, String>(0), r.get::<_, String>(1))
                    == ("hub-link".into(), "link".into()))
        );
        assert_eq!(stored.len(), 2);

        // resolve flips the whole thread; a revoked link stops working
        let resolve = json!({"block_id": "html:abc123def456", "resolved": true});
        assert_eq!(
            call(
                "/l/c/threads/resolve",
                &token,
                SITE,
                VISITOR,
                Some(&resolve)
            )
            .1,
            json!({"updated": 3})
        );
        let path = format!("/api/comment-links/{}", link["id"].as_str().unwrap());
        let bearer = format!("Bearer {member}");
        let (status, reply, _) = t.call(&api, "DELETE", &path, &[("authorization", &bearer)], None);
        assert_eq!((status, reply), (200, json!({"revoked": link["id"]})));
        assert_eq!(call("/l/c/threads", &token, SITE, VISITOR, None).0, 401);
    }

    #[test]
    fn writes_are_capped_per_link_whatever_the_caller_claims() {
        let t = TestPg::new();
        let mut client = t.client();
        let link = token::generate().unwrap();
        client
            .execute(
                "insert into comment_links (page_id, token_hash, origins, created_by) values ($1::text::uuid, $2, $3, 't')",
                &[&PAGE, &token::hash(&link), &vec![SITE]],
            )
            .unwrap();
        let (_, _, public) = t.hub_with(None, &[(2, Duration::from_mins(1))]);
        let statuses: Vec<_> = ["1.1.1.1", "2.2.2.2", "3.3.3.3"]
            .iter()
            .map(|ip| {
                let headers = [
                    ("origin", SITE),
                    ("x-hc-link", link.as_str()),
                    ("x-forwarded-for", ip),
                ];
                t.call(&public, "POST", "/l/c/comments", &headers, Some(&json!({})))
                    .0
            })
            .collect();
        assert_eq!(statuses, [400, 400, 429]);
        // a public body is capped at 64 KiB before any database work
        let big = json!({"body": "x".repeat(65 * 1024)});
        let headers = [("origin", SITE), ("x-hc-link", link.as_str())];
        assert_eq!(
            t.call(&public, "POST", "/l/c/comments", &headers, Some(&big))
                .0,
            413
        );
    }
}
