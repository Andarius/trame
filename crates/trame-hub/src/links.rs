use anyhow::{Context as _, Result};
use serde_json::{Map, Value, json};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};
use trame_core::{js_string, truthy};
use trame_local::{db::Db, token};

const PREFIX: &str = "/l/assets/";
// derived columns (formula, rollup, relation) are computed by the app, not here
const HIDDEN_PROPS: [&str; 3] = ["formula", "rollup", "relation"];

/// The built link viewer (`app/web` `npm run build:link`): its directory and the entry files link.html names.
pub(crate) struct Bundle {
    dir: PathBuf,
    js: String,
    css: Vec<String>,
}

fn attrs<'a>(html: &'a str, attr: &str, ext: &str) -> Vec<&'a str> {
    let needle = format!("{attr}=\"{PREFIX}");
    html.match_indices(&needle)
        .filter_map(|(i, _)| {
            let rest = &html[i + needle.len()..];
            let value = &rest[..rest.find('"')?];
            value.ends_with(ext).then_some(value)
        })
        .collect()
}

impl Bundle {
    pub(crate) fn load(dir: &Path) -> Result<Self> {
        let html = std::fs::read_to_string(dir.join("link.html"))
            .with_context(|| format!("link viewer missing: {}/link.html", dir.display()))?;
        let js = attrs(&html, "src", ".js")
            .first()
            .context("no module entry in link.html")?
            .to_string();
        let css = attrs(&html, "href", ".css")
            .into_iter()
            .map(str::to_owned)
            .collect();
        Ok(Self {
            dir: dir.to_owned(),
            js,
            css,
        })
    }

    /// A built asset and its content type; None outside the bundle.
    pub(crate) fn asset(&self, path: &str) -> Option<(&'static str, Vec<u8>)> {
        let safe = !path.is_empty()
            && path != "link.html"
            && !path.contains('\\')
            && path
                .split('/')
                .all(|s| !s.is_empty() && s != "." && s != "..");
        if !safe {
            return None;
        }
        let bytes = std::fs::read(self.dir.join(path)).ok()?;
        let kind = match path.rsplit_once('.').map(|(_, ext)| ext) {
            Some("js") => "text/javascript; charset=utf-8",
            Some("css") => "text/css; charset=utf-8",
            Some("svg") => "image/svg+xml",
            Some("png") => "image/png",
            Some("woff2") => "font/woff2",
            Some("woff") => "font/woff",
            Some("map") => "application/json",
            _ => "application/octet-stream",
        };
        Some((kind, bytes))
    }
}

fn esc(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            c => out.push(c),
        }
    }
    out
}

// Rows written by the Bun hub may hold a JSON *string* in a jsonb column: read the value it meant.
fn as_json(v: &Value, fallback: Value) -> Value {
    match v {
        Value::Null => fallback,
        Value::String(s) => serde_json::from_str(s).unwrap_or(fallback),
        v => v.clone(),
    }
}

fn or_empty(v: &Value) -> Value {
    if v.is_null() { json!("") } else { v.clone() }
}

fn root(db: &mut Db, token: &str) -> Result<Option<String>> {
    let rows = db.query(
        "select page_id from page_links where token_hash=$1 and not deleted limit 1",
        &[json!(token::hash(token))],
    )?;
    Ok(rows.first().map(|r| js_string(&r["page_id"])))
}

fn database(db: &mut Db, id: &str) -> Result<Option<Value>> {
    let meta = db.query(
        "select name, icon from udb_databases where id=$1 and not deleted",
        &[json!(id)],
    )?;
    let Some(meta) = meta.first() else {
        return Ok(None);
    };
    let props = db.query(
        "select id, name, type, config from udb_properties where db_id=$1 and not deleted order by sort_key",
        &[json!(id)],
    )?;
    let rows = db.query(
        "select icon, vals from udb_rows where db_id=$1 and not deleted order by sort_key",
        &[json!(id)],
    )?;
    let props: Vec<_> = props
        .into_iter()
        .filter(|p| !HIDDEN_PROPS.contains(&js_string(&p["type"]).as_str()))
        .map(|mut p| {
            p["config"] = as_json(&p["config"], json!({}));
            p
        })
        .collect();
    let rows: Vec<_> = rows
        .iter()
        .map(|r| json!({"icon": r["icon"], "vals": as_json(&r["vals"], json!({}))}))
        .collect();
    Ok(Some(
        json!({"name": meta["name"], "icon": meta["icon"], "props": props, "rows": rows}),
    ))
}

// Whitelist what leaves the hub: html blocks drop their state, folder blocks (local paths) and unknown types vanish.
fn sanitize(content: &Value, scope: &HashSet<String>) -> Vec<Value> {
    let blocks = as_json(content, json!([]));
    let mut out = Vec::new();
    for b in blocks.as_array().into_iter().flatten() {
        let mut block = Map::new();
        let kind = b["type"].as_str().unwrap_or_default();
        match kind {
            "text" | "heading" | "todo" => {
                block.insert("type".into(), json!(kind));
                block.insert(
                    "text".into(),
                    json!(if b["text"].is_null() {
                        String::new()
                    } else {
                        js_string(&b["text"])
                    }),
                );
                if let Some(done) = b.get("done") {
                    block.insert("done".into(), json!(truthy(done)));
                }
                if b["indent"].is_number() {
                    block.insert("indent".into(), b["indent"].clone());
                }
            }
            "database" if b["db_id"].is_string() => {
                block.insert("type".into(), json!(kind));
                block.insert("db_id".into(), b["db_id"].clone());
            }
            "subpage" if b["page_id"].as_str().is_some_and(|id| scope.contains(id)) => {
                block.insert("type".into(), json!(kind));
                block.insert("page_id".into(), b["page_id"].clone());
            }
            "html" if b["html"].as_str().is_some_and(|h| !h.is_empty()) => {
                block.insert("type".into(), json!(kind));
                block.insert("html".into(), b["html"].clone());
                if b["height"].is_number() {
                    block.insert("height".into(), b["height"].clone());
                }
            }
            _ => continue,
        }
        if b["id"].is_string() {
            block.insert("id".into(), b["id"].clone());
        }
        out.push(Value::Object(block));
    }
    out
}

/// The viewer payload of `page` under the link's `root`; None outside the linked subtree.
fn payload(db: &mut Db, token: &str, root: &str, page: &str) -> Result<Option<Value>> {
    let pages = db.query(
        "with recursive tree (id) as (
           select id from pages where id = $1 and not deleted
           union
           select p.id from pages p join tree t on p.parent_id = t.id
            where not p.deleted
         )
         select p.id, p.parent_id, p.title, p.icon, p.brief, p.content, p.sort_key
           from pages p join tree t on t.id = p.id",
        &[json!(root)],
    )?;
    let scope: HashSet<_> = pages.iter().map(|p| js_string(&p["id"])).collect();
    let Some(current) = pages.iter().find(|p| p["id"] == page) else {
        return Ok(None);
    };
    let blocks = sanitize(&current["content"], &scope);
    let mut subpages = Map::new();
    for b in &blocks {
        if b["type"] == "subpage" {
            let id = js_string(&b["page_id"]);
            if let Some(sub) = pages.iter().find(|p| p["id"] == id.as_str()) {
                subpages.insert(
                    id,
                    json!({"title": or_empty(&sub["title"]), "icon": sub["icon"]}),
                );
            }
        }
    }
    let mut children: Vec<_> = pages.iter().filter(|p| p["parent_id"] == page).collect();
    children.sort_by_key(|p| js_string(&p["sort_key"]));
    let children: Vec<_> = children
        .into_iter()
        .map(|p| json!({"id": p["id"], "title": or_empty(&p["title"]), "icon": p["icon"]}))
        .collect();
    let attached: Vec<_> = db
        .query(
            "select id from udb_databases where page_id=$1 and not deleted order by sort_key",
            &[json!(page)],
        )?
        .iter()
        .map(|d| js_string(&d["id"]))
        .collect();
    let mut ids = attached.clone();
    for b in &blocks {
        if b["type"] == "database" {
            let id = js_string(&b["db_id"]);
            if crate::validate::is_uuid(&id) && !ids.contains(&id) {
                ids.push(id);
            }
        }
    }
    // a database block may name any id: only databases attached inside the link's tree ship
    let in_scope: HashSet<String> = db
        .query(
            "select id from udb_databases where id = any($1::uuid[]) and page_id = any($2::uuid[]) and not deleted",
            &[json!(ids), json!(scope.iter().collect::<Vec<_>>())],
        )?
        .iter()
        .map(|d| js_string(&d["id"]))
        .collect();
    let mut databases = Map::new();
    for id in ids.into_iter().filter(|id| in_scope.contains(id)) {
        if let Some(d) = database(db, &id)? {
            databases.insert(id, d);
        }
    }
    Ok(Some(json!({
        "token": token,
        "page": {
            "id": current["id"],
            "title": or_empty(&current["title"]),
            "icon": current["icon"],
            "brief": or_empty(&current["brief"]),
        },
        "blocks": blocks,
        "children": children,
        "subpages": subpages,
        "databases": databases,
        "attached": attached,
        "isRoot": page == root,
    })))
}

// `<` and the JS line separators are escaped so page content never leaves the inline <script>
fn json_for_script(v: &Value) -> String {
    trame_local::json::stringify(v)
        .replace('<', "\\u003c")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}

fn shell(bundle: &Bundle, payload: &Value) -> String {
    let title = payload["page"]["title"]
        .as_str()
        .filter(|t| !t.is_empty())
        .unwrap_or("Trame");
    let css = bundle
        .css
        .iter()
        .map(|f| format!("<link rel=\"stylesheet\" href=\"{PREFIX}{f}\">"))
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">
<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">
<meta name=\"robots\" content=\"noindex\">
<title>{}</title>
<style>body{{margin:0;background:#0c0d10}}@media (prefers-color-scheme: light){{body{{background:#f6f7f9}}}}</style>
{css}
<script>window.__TRAME_LINK__ = {};</script>
</head><body>
<div id=\"root\"></div>
<script type=\"module\" src=\"{PREFIX}{}\"></script>
<noscript><p style=\"padding:2rem;font-family:system-ui\">This shared page needs JavaScript.</p></noscript>
</body></html>",
        esc(title),
        json_for_script(payload),
        bundle.js
    )
}

/// The viewer page for `token` (at `page`, else the linked root); None for an unknown link or an out-of-scope page.
pub(crate) fn page(
    db: &mut Db,
    bundle: &Bundle,
    token: &str,
    page: Option<&str>,
) -> Result<Option<String>> {
    let Some(root) = root(db, token)? else {
        return Ok(None);
    };
    let page = page.unwrap_or(&root).to_owned();
    Ok(payload(db, token, &root, &page)?.map(|p| shell(bundle, &p)))
}

#[cfg(test)]
mod tests {
    use super::Bundle;
    use crate::testing::TestPg;
    use serde_json::{Value, json};

    const TOKEN: &str = "test-link-token-abc";
    const ROOT: &str = "00000000-0000-4000-8000-0000000000f1";
    const SUB: &str = "00000000-0000-4000-8000-0000000000f2";
    const PRIVATE: &str = "00000000-0000-4000-8000-0000000000f3";
    const DB: &str = "00000000-0000-4000-8000-0000000000f4";
    const PROP: &str = "00000000-0000-4000-8000-0000000000f5";
    const SELECT: &str = "00000000-0000-4000-8000-0000000000f7";
    const OUTSIDE_DB: &str = "00000000-0000-4000-8000-0000000000f8";

    fn payload(html: &str) -> Value {
        let start =
            html.find("window.__TRAME_LINK__ = ").unwrap() + "window.__TRAME_LINK__ = ".len();
        let end = start + html[start..].find(";</script>").unwrap();
        serde_json::from_str(&html[start..end]).unwrap()
    }

    #[test]
    fn link_viewer_ships_a_scoped_sanitized_payload() {
        let t = TestPg::new();
        let dir = t.dir("link-web");
        std::fs::create_dir_all(dir.join("assets")).unwrap();
        std::fs::write(
            dir.join("link.html"),
            r#"<link rel="stylesheet" href="/l/assets/assets/link-abc.css"><script type="module" src="/l/assets/assets/link-abc.js"></script>"#,
        )
        .unwrap();
        std::fs::write(dir.join("assets/link-abc.js"), "export {}").unwrap();
        let content = json!([
            {"type": "heading", "text": "Q3 {{tab}}"},
            {"type": "todo", "text": "ship links", "done": true},
            {"type": "text", "text": "hello </script><b>world</b>"},
            {"type": "folder", "path": "/home/me/secret-dir"},
            {"type": "subpage", "page_id": SUB},
            {"type": "subpage", "page_id": PRIVATE},
            {"type": "html", "html": "<h1>Widget</h1>", "height": 222, "data": {"secret": "PICKED"}},
            {"type": "database", "db_id": OUTSIDE_DB},
        ]);
        let mut client = t.client();
        client
            .batch_execute(&format!(
                "insert into pages (id, title, brief, content, origin) values
                   ('{ROOT}', 'Roadmap', 'the plan', '{content}', 't'), ('{SUB}', 'Sub Plan', '', '[]', 't'),
                   ('{PRIVATE}', 'Secret Page', '', '[]', 't');
                 update pages set parent_id='{ROOT}' where id='{SUB}';
                 insert into udb_databases (id, name, page_id, origin) values ('{DB}', 'Tasks', '{ROOT}', 't'),
                   ('{OUTSIDE_DB}', 'Payroll', '{PRIVATE}', 't');
                 insert into udb_properties (id, db_id, name, type, sort_key, origin) values ('{PROP}', '{DB}', 'Title', 'title', 'a0', 't');
                 insert into udb_properties (id, db_id, name, type, config, sort_key, origin)
                   values ('{SELECT}', '{DB}', 'Stage', 'select', '{{\"options\":[{{\"id\":\"o1\",\"name\":\"doing\"}}]}}', 'a1', 't');
                 insert into udb_rows (db_id, vals, sort_key, origin) values ('{DB}', '{{\"{PROP}\":\"first task\",\"{SELECT}\":\"o1\"}}', 'a0', 't');
                 insert into udb_rows (db_id, vals, sort_key, origin) values ('{DB}', to_jsonb('{{\"{PROP}\":\"double-encoded\"}}'::text), 'a1', 't');
                 insert into page_comments (page_id, block_id, body, origin) values ('{ROOT}', 'b', 'INTERNAL COMMENT', 't');
                 insert into page_links (page_id, token_hash, origin) values ('{ROOT}', '{}', 't');",
                trame_local::token::hash(TOKEN)
            ))
            .unwrap();
        let (_, _, public) = t.hub_with(
            Some(Bundle::load(&dir).unwrap()),
            &crate::comment_links::WRITE_LIMITS,
        );
        let get = |path: &str| {
            let (status, body, headers) = t.call(&public, "GET", path, &[], None);
            (
                status,
                body.as_str().map(str::to_owned).unwrap_or_default(),
                headers,
            )
        };

        let (status, html, _) = get(&format!("/l/{TOKEN}"));
        assert_eq!(status, 200);
        assert!(
            html.contains("/l/assets/assets/link-abc.js")
                && html.contains("/l/assets/assets/link-abc.css")
        );
        for secret in [
            "</script><b>",
            "PICKED",
            "secret-dir",
            "INTERNAL COMMENT",
            "Secret Page",
            "Payroll",
        ] {
            assert!(!html.contains(secret), "{secret} leaked");
        }
        let p = payload(&html);
        assert_eq!(p["page"]["title"], "Roadmap");
        assert_eq!(p["isRoot"], true);
        assert_eq!(
            p["blocks"][0],
            json!({"type": "heading", "text": "Q3 {{tab}}"})
        );
        assert_eq!(
            p["blocks"][1],
            json!({"type": "todo", "text": "ship links", "done": true})
        );
        assert_eq!(p["blocks"][2]["text"], "hello </script><b>world</b>");
        assert_eq!(
            p["blocks"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|b| b["type"] == "subpage")
                .count(),
            1
        );
        assert_eq!(
            p["blocks"][4],
            json!({"type": "html", "html": "<h1>Widget</h1>", "height": 222})
        );
        let rows = &p["databases"][DB]["rows"];
        assert_eq!(
            (rows[0]["vals"][PROP].clone(), rows[1]["vals"][PROP].clone()),
            (json!("first task"), json!("double-encoded"))
        );
        assert_eq!(
            p["databases"][DB]["props"][1]["config"]["options"][0]["name"],
            "doing"
        );
        assert_eq!(p["attached"], json!([DB]));
        assert_eq!(
            p["children"],
            json!([{"id": SUB, "title": "Sub Plan", "icon": null}])
        );
        assert_eq!(p["subpages"][SUB]["title"], "Sub Plan");

        let (status, html, _) = get(&format!("/l/{TOKEN}/p/{SUB}"));
        assert_eq!(
            (status, payload(&html)["isRoot"].clone()),
            (200, json!(false))
        );

        let (status, _, headers) = get("/l/assets/assets/link-abc.js");
        assert_eq!(status, 200);
        assert!(
            headers["content-type"]
                .to_str()
                .unwrap()
                .contains("javascript")
        );
        assert!(
            headers["cache-control"]
                .to_str()
                .unwrap()
                .contains("immutable")
        );
        for path in [
            format!("/l/{TOKEN}/p/{PRIVATE}"),
            "/l/nope".into(),
            "/l/assets/nope.js".into(),
            "/l/assets/link.html".into(),
            "/l/assets/assets/../link.html".into(),
            "/l/unknown/route/x/y".into(),
        ] {
            assert_eq!(get(&path).0, 404, "{path}");
        }
        client
            .execute("update page_links set deleted=true", &[])
            .unwrap();
        assert_eq!(get(&format!("/l/{TOKEN}")).0, 404);
    }
}
