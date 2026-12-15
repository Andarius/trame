use crate::db::Db;
use anyhow::Result;
use serde_json::{Value, json};

/// Largest HTML one version may carry, as HTML blocks (protocol/html.ts).
pub const HTML_MAX_BYTES: usize = 512 * 1024;
/// Largest value saved under one key.
pub const VALUE_MAX_BYTES: usize = 64 * 1024;
/// Largest saved state of one artifact, all keys together.
pub const STATE_MAX_BYTES: usize = 1024 * 1024;
const KEY_MAX_CHARS: usize = 256;

pub fn owns(method: &str, path: &str) -> bool {
    let Some(rest) = path.strip_prefix("/api/artifacts") else {
        return false;
    };
    match (method, rest.split('/').collect::<Vec<_>>().as_slice()) {
        ("GET" | "POST", [""]) => true,
        ("GET" | "POST", ["", id] | ["", id, "state"])
        | ("POST", ["", id, "delete"] | ["", id, "restore", _]) => crate::routes::valid_uuid(id),
        _ => false,
    }
}

pub fn handle(
    db: &mut Db,
    method: &str,
    path: &str,
    query: &str,
    body: &Value,
) -> Option<Result<(u16, Value)>> {
    if !owns(method, path) {
        return None;
    }
    let parts: Vec<_> = path
        .strip_prefix("/api/artifacts")
        .unwrap_or_default()
        .split('/')
        .collect();
    Some(match (method, parts.as_slice()) {
        ("GET", [""]) => list(db).map(|v| (200, v)),
        ("POST", [""]) => create(db, body),
        ("GET", ["", id]) => get(db, id),
        ("POST", ["", id]) => publish(db, id, body),
        ("GET", ["", id, "state"]) => read_state(db, id, query),
        ("POST", ["", id, "state"]) => write_state(db, id, body),
        ("POST", ["", id, "restore", n]) => restore(db, id, n),
        ("POST", ["", id, "delete"]) => delete(db, id),
        _ => Ok(error(404, "not found")),
    })
}

/// The HTML of `version` (the latest when None); None when the artifact or version is missing.
pub fn html(db: &mut Db, id: &str, version: Option<i64>) -> Result<Option<String>> {
    Ok(db
        .query(
            "select v.html from artifact_versions v
               join artifacts a on a.id = v.artifact_id and not a.deleted
              where v.artifact_id = $1 and not v.deleted and ($2::int is null or v.version = $2::int)
              order by v.version desc, v.created_at desc limit 1",
            &[json!(id), json!(version)],
        )?
        .first()
        .and_then(|r| r["html"].as_str().map(str::to_owned)))
}

// `window.trame.storage` and `trame.fetch`: the frame asks the Trame window hosting it, which checks the sender and answers
const BRIDGE: &str = r#"<script>(function(){var n=0,w={};function ask(op,a){return new Promise(function(ok,no){if(parent===window)return no(new Error("trame.storage works inside Trame"));var id=++n;w[id]=[ok,no];parent.postMessage({trame:"ask",id:id,op:op,args:a},"*")})}addEventListener("message",function(e){var d=e.data;if(e.source!==parent||!d||d.trame!=="reply"||!w[d.id])return;var p=w[d.id];delete w[d.id];d.error?p[1](new Error(d.error)):p[0](d.value)});window.trame={storage:{get:function(k){return ask("get",{key:k})},set:function(k,v){return ask("set",{key:k,value:v===undefined?null:v})},remove:function(k){return ask("set",{key:k,value:null})},list:function(p){return ask("list",{prefix:p||""})}},fetch:function(u,o){o=o||{};var h={};if(o.headers)new Headers(o.headers).forEach(function(v,k){h[k]=v});if(o.body!=null&&typeof o.body!=="string")return Promise.reject(new TypeError("trame.fetch sends a string body"));return ask("fetch",{url:String(u),method:o.method||"GET",headers:h,body:o.body==null?null:o.body}).then(function(r){var b=atob(r.body),a=new Uint8Array(b.length);for(var i=0;i<b.length;i++)a[i]=b.charCodeAt(i);return new Response([101,103,204,205,304].indexOf(r.status)<0?a:null,{status:r.status,statusText:r.statusText,headers:r.headers})})}}})()</script>"#;

// a shared link: the saved state as of the visit, writes refused, `trame.fetch` is the browser's fetch
const READ_ONLY_BRIDGE: &str = r#"<script>(function(){var s=__STATE__,c=function(v){return v==null?null:JSON.parse(JSON.stringify(v))},no=function(){return Promise.reject(new Error("this shared artifact is read-only"))};window.trame={readOnly:true,storage:{get:function(k){return Promise.resolve(Object.prototype.hasOwnProperty.call(s,k)?c(s[k]):null)},set:no,remove:no,list:function(p){p=p||"";var o={};Object.keys(s).forEach(function(k){if(k.indexOf(p)===0)o[k]=c(s[k])});return Promise.resolve(o)}},fetch:function(u,o){o=o||{};return fetch(u,{method:o.method||"GET",headers:o.headers,body:o.body==null?undefined:o.body})}}})()</script>"#;

/// Sandbox for served artifact HTML: an opaque origin, so its scripts can't call the API serving it.
pub const CSP: &str = "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads";

/// The HTML with the `window.trame` bridge as its first script: inside `<head>`, else after the doctype.
pub fn with_bridge(html: &str) -> String {
    inject(html, BRIDGE)
}

/// The HTML of `version` (None: the latest) with a read-only `window.trame` over its saved state, for a shared link; None when missing.
pub fn shared_page(db: &mut Db, id: &str, version: Option<i64>) -> Result<Option<String>> {
    let Some(html) = html(db, id, version)? else {
        return Ok(None);
    };
    let (_, state) = read_state(db, id, "")?;
    // `<` escaped: a saved `</script>` must not close the bridge
    let state = serde_json::to_string(&state)?.replace('<', "\\u003c");
    Ok(Some(inject(
        &html,
        &READ_ONLY_BRIDGE.replace("__STATE__", &state),
    )))
}

fn inject(html: &str, script: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let head = lower.match_indices("<head").find_map(|(i, _)| {
        let rest = &lower[i + 5..];
        rest.starts_with(|c: char| c == '>' || c.is_ascii_whitespace())
            .then(|| rest.find('>').map(|j| i + 5 + j + 1))
            .flatten()
    });
    // a script before the doctype would put the page in quirks mode
    let doctype = || {
        let start = lower.len() - lower.trim_start().len();
        lower[start..]
            .starts_with("<!doctype")
            .then(|| lower[start..].find('>').map(|j| start + j + 1))
            .flatten()
    };
    let at = head.or_else(doctype).unwrap_or(0);
    format!("{}{script}{}", &html[..at], &html[at..])
}

fn error(status: u16, message: &str) -> (u16, Value) {
    (status, json!({"error": message}))
}

fn text<'a>(body: &'a Value, key: &str) -> Option<&'a str> {
    body[key].as_str().map(str::trim).filter(|s| !s.is_empty())
}

fn html_field(body: &Value) -> Result<&str, (u16, Value)> {
    match body["html"].as_str().filter(|s| !s.trim().is_empty()) {
        None => Err(error(400, "html is required")),
        Some(h) if h.len() > HTML_MAX_BYTES => Err(error(413, "html is over 512 KB")),
        Some(h) => Ok(h),
    }
}

fn uuid_field(body: &Value, key: &str) -> Result<Option<String>, (u16, Value)> {
    match &body[key] {
        Value::Null => Ok(None),
        Value::String(s) if crate::routes::valid_uuid(s) => Ok(Some(s.clone())),
        _ => Err(error(400, &format!("{key} must be a uuid"))),
    }
}

fn exists(db: &mut Db, id: &str) -> Result<bool> {
    Ok(!db
        .query(
            "select 1 from artifacts where id = $1 and not deleted",
            &[json!(id)],
        )?
        .is_empty())
}

fn list(db: &mut Db) -> Result<Value> {
    Ok(json!(db.query(
        "select a.id, a.title, a.client_id, p.title as project, a.session_id, a.created_at, a.updated_at,
                (select max(v.version) from artifact_versions v where v.artifact_id = a.id and not v.deleted) as version
           from artifacts a left join pages p on p.id = a.client_id and not p.deleted
          where not a.deleted order by a.updated_at desc",
        &[],
    )?))
}

fn get(db: &mut Db, id: &str) -> Result<(u16, Value)> {
    let Some(mut artifact) = db
        .query(
            "select a.id, a.title, a.client_id, p.title as project, a.session_id, a.created_at, a.updated_at
               from artifacts a left join pages p on p.id = a.client_id and not p.deleted
              where a.id = $1 and not a.deleted",
            &[json!(id)],
        )?
        .pop()
    else {
        return Ok(error(404, "no such artifact"));
    };
    let versions = db.query(
        "select version, note, created_at, octet_length(html) as bytes from artifact_versions
          where artifact_id = $1 and not deleted order by version desc, created_at desc",
        &[json!(id)],
    )?;
    artifact["version"] = versions
        .first()
        .map_or(Value::Null, |v| v["version"].clone());
    artifact["versions"] = json!(versions);
    Ok((200, artifact))
}

fn create(db: &mut Db, body: &Value) -> Result<(u16, Value)> {
    let Some(title) = text(body, "title") else {
        return Ok(error(400, "title is required"));
    };
    let (html, card, project) = match (
        html_field(body),
        uuid_field(body, "session_id"),
        uuid_field(body, "project_id"),
    ) {
        (Ok(h), Ok(c), Ok(p)) => (h, c, p),
        (Err(e), ..) | (_, Err(e), _) | (.., Err(e)) => return Ok(e),
    };
    let mut project = project.map(Value::String).unwrap_or(Value::Null);
    if let Some(card) = &card {
        let Some(row) = db
            .query(
                "select client_id from sessions where id = $1 and not deleted",
                &[json!(card)],
            )?
            .pop()
        else {
            return Ok(error(404, "no such card"));
        };
        // an artifact a card publishes files under the card's project
        if project.is_null() {
            project = row["client_id"].clone();
        }
    } else if project.is_null()
        && let Some(path) = text(body, "repo_path")
    {
        project = crate::pages::resolve_home_project(db, path)?;
    }
    if let Some(p) = project.as_str()
        && db
            .query(
                "select 1 from pages where id = $1 and kind = 'project' and not deleted",
                &[json!(p)],
            )?
            .is_empty()
    {
        return Ok(error(404, "no such project"));
    }
    let id = db.query(
        "insert into artifacts (title, client_id, session_id, origin) values ($1, $2, $3, $4) returning id",
        &[json!(title), project, json!(card), json!(db.origin)],
    )?[0]["id"]
        .clone();
    let id = id.as_str().unwrap_or_default().to_owned();
    let version = add_version(db, &id, html, text(body, "note").unwrap_or(""))?;
    Ok((200, json!({"id": id, "version": version})))
}

// the next version number, then the row; touches the artifact so lists sort by last change
fn add_version(db: &mut Db, id: &str, html: &str, note: &str) -> Result<Value> {
    let version = db.query(
        "insert into artifact_versions (artifact_id, version, html, note, origin)
         values ($1, (select coalesce(max(version), 0) + 1 from artifact_versions where artifact_id = $1 and not deleted), $2, $3, $4)
         returning version",
        &[json!(id), json!(html), json!(note), json!(db.origin)],
    )?[0]["version"]
        .clone();
    Ok(version)
}

fn publish(db: &mut Db, id: &str, body: &Value) -> Result<(u16, Value)> {
    let html = match html_field(body) {
        Ok(h) => h,
        Err(e) => return Ok(e),
    };
    if !exists(db, id)? {
        return Ok(error(404, "no such artifact"));
    }
    let version = add_version(db, id, html, text(body, "note").unwrap_or(""))?;
    db.query(
        "update artifacts set title = coalesce($2, title), origin = $3, updated_at = clock_timestamp() where id = $1",
        &[json!(id), json!(text(body, "title")), json!(db.origin)],
    )?;
    Ok((200, json!({"id": id, "version": version})))
}

// publishes an old version again, so history stays linear
fn restore(db: &mut Db, id: &str, n: &str) -> Result<(u16, Value)> {
    let Ok(n) = n.parse::<u32>() else {
        return Ok(error(404, "no such version"));
    };
    let Some(html) = html(db, id, Some(i64::from(n)))? else {
        return Ok(error(404, "no such version"));
    };
    let version = add_version(db, id, &html, &format!("Restored v{n}"))?;
    db.query(
        "update artifacts set origin = $2, updated_at = clock_timestamp() where id = $1",
        &[json!(id), json!(db.origin)],
    )?;
    Ok((200, json!({"id": id, "version": version})))
}

fn delete(db: &mut Db, id: &str) -> Result<(u16, Value)> {
    let gone = db
        .query(
            "update artifacts set deleted = true, origin = $2, updated_at = clock_timestamp()
              where id = $1 and not deleted returning id",
            &[json!(id), json!(db.origin)],
        )?
        .is_empty();
    Ok(if gone {
        error(404, "no such artifact")
    } else {
        (200, json!({"ok": true}))
    })
}

/// Saved keys as one object: `?key=` that key, `?prefix=` the keys starting with it, else all.
fn read_state(db: &mut Db, id: &str, query: &str) -> Result<(u16, Value)> {
    if !exists(db, id)? {
        return Ok(error(404, "no such artifact"));
    }
    let key = crate::sessions::query_param(query, "key");
    let prefix = crate::sessions::query_param(query, "prefix");
    let rows = db.query(
        "select key, value from artifact_state
          where artifact_id = $1 and not deleted
            and ($2::text is null or key = $2::text) and ($3::text is null or starts_with(key, $3::text))
          order by key",
        &[json!(id), json!(key), json!(prefix)],
    )?;
    let state: serde_json::Map<_, _> = rows
        .iter()
        .filter_map(|r| {
            let value = serde_json::from_str(r["value"].as_str()?).ok()?;
            Some((r["key"].as_str()?.to_owned(), value))
        })
        .collect();
    Ok((200, Value::Object(state)))
}

// one row per (artifact, key) on every machine, so sync merges a key's writes
fn state_id(artifact: &str, key: &str) -> Result<String> {
    Ok(uuid::Uuid::new_v5(&uuid::Uuid::parse_str(artifact)?, key.as_bytes()).to_string())
}

/// Sets `key` to `value`; a null or missing value removes the key.
fn write_state(db: &mut Db, id: &str, body: &Value) -> Result<(u16, Value)> {
    let Some(key) = body["key"]
        .as_str()
        .filter(|k| !k.is_empty() && k.chars().count() <= KEY_MAX_CHARS)
    else {
        return Ok(error(400, "key is required (up to 256 characters)"));
    };
    if !exists(db, id)? {
        return Ok(error(404, "no such artifact"));
    }
    let row = state_id(id, key)?;
    let value = &body["value"];
    if value.is_null() {
        db.query(
            "update artifact_state set deleted = true, value = null, origin = $2, updated_at = clock_timestamp()
              where id = $1 and not deleted",
            &[json!(row), json!(db.origin)],
        )?;
        return Ok((200, json!({"ok": true})));
    }
    let text = crate::json::stringify(value);
    if text.len() > VALUE_MAX_BYTES {
        return Ok(error(413, "value is over 64 KB"));
    }
    let others = db.query(
        "select coalesce(sum(octet_length(value)), 0)::int8 as n from artifact_state
          where artifact_id = $1 and key <> $2 and not deleted",
        &[json!(id), json!(key)],
    )?[0]["n"]
        .as_u64()
        .map_or(usize::MAX, |n| usize::try_from(n).unwrap_or(usize::MAX));
    if others.saturating_add(text.len()) > STATE_MAX_BYTES {
        return Ok(error(413, "saved state is over 1 MB"));
    }
    db.query(
        "insert into artifact_state (id, artifact_id, key, value, origin) values ($1, $2, $3, $4, $5)
         on conflict (id) do update set value = excluded.value, deleted = false, origin = excluded.origin,
                                         updated_at = clock_timestamp()",
        &[json!(row), json!(id), json!(key), json!(text), json!(db.origin)],
    )?;
    Ok((200, json!({"ok": true})))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owns_only_artifact_routes() {
        let id = "aaf9a808-4376-4bd3-b90b-645bb0fd634d";
        for (method, path, want) in [
            ("GET", "/api/artifacts".to_owned(), true),
            ("POST", "/api/artifacts".into(), true),
            ("GET", format!("/api/artifacts/{id}"), true),
            ("POST", format!("/api/artifacts/{id}/state"), true),
            ("POST", format!("/api/artifacts/{id}/restore/2"), true),
            ("POST", format!("/api/artifacts/{id}/delete"), true),
            ("GET", format!("/api/artifacts/{id}/delete"), false),
            ("GET", "/api/artifacts/not-a-uuid".into(), false),
            ("GET", "/api/artifacts/".into(), false),
            ("GET", "/api/artifactsx".into(), false),
        ] {
            assert_eq!(owns(method, &path), want, "{method} {path}");
        }
    }

    #[test]
    fn the_bridge_goes_in_the_head_and_never_before_the_doctype() {
        for (html, before) in [
            (
                "<!DOCTYPE html><html><head><title>x</title></head>",
                "<!DOCTYPE html><html><head>",
            ),
            ("<html><HEAD lang=en><body>", "<html><HEAD lang=en>"),
            ("  <!doctype html><header>hi</header>", "  <!doctype html>"),
            ("<p>bare</p>", ""),
        ] {
            let out = with_bridge(html);
            assert_eq!(out.find(BRIDGE), Some(before.len()), "{html}");
            assert_eq!(out.replacen(BRIDGE, "", 1), html);
        }
    }
}
