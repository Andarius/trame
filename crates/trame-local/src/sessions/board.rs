use super::{first, origin};
use crate::db::Db;
use anyhow::Result;
use serde_json::{Value, json};

pub(super) fn board(db: &mut Db, deleted: bool) -> Result<Value> {
    let mut projects = db.query("select id,title as name,color,icon from pages where kind='project' and not deleted order by title", &[])?;
    let mark_role = mark_role_col(db);
    let stories = db.query(
        &format!(
            "select *,{mark_role} from pages where kind='story' and not deleted order by title"
        ),
        &[],
    )?;
    let mut sessions = db.query(
        "select * from sessions where deleted=$1 order by last_touched desc",
        &[json!(deleted)],
    )?;
    if !db.is_hub() {
        let mut repos = crate::repos::by_project(db)?;
        if !repos.is_empty() {
            crate::repos::fill_cards(db, &mut sessions)?;
        }
        for p in &mut projects {
            let id = p["id"].as_str().unwrap_or_default();
            p["repos"] = json!(repos.remove(id).unwrap_or_default());
        }
    }
    let pages = db.query(&format!("select id,parent_id,kind,title,icon,client_id,color,tags,{mark_role} from pages where not deleted order by title"), &[])?;
    let statuses = db.query("select id,key,label,color,terminal,sort_key from statuses where not deleted order by sort_key", &[])?;
    Ok(
        json!({"projects":projects,"stories":stories,"sessions":sessions,"pages":pages,"statuses":statuses}),
    )
}

fn mark_role_col(db: &Db) -> String {
    if db.is_hub() {
        crate::pages::mark_role_col()
    } else {
        "null::text as mark_role".into()
    }
}

pub fn search(db: &mut Db, q: &str) -> Result<Value> {
    let trimmed = q.trim();
    let mut escaped = String::new();
    for c in trimmed.chars() {
        if matches!(c, '\\' | '%' | '_') {
            escaped.push('\\');
        }
        escaped.push(c);
    }
    let pat = format!("%{escaped}%");
    let prefix_pat = format!("{escaped}%");
    // an id or its first characters (6+ hex) also matches cards, pages, databases and agent sessions
    let id = trimmed.to_ascii_lowercase();
    let id_pat = (id.len() >= 6 && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-'))
        .then(|| format!("{id}%"));
    let mark_role = mark_role_col(db);
    let sql_limit = if trimmed.is_empty() { 20 } else { 60 };
    let body_match = if trimmed.is_empty() {
        "false"
    } else {
        "jsonb_typeof(content) = 'array' and exists (select 1 from jsonb_array_elements(content) b where coalesce(b->>'text','') ilike $1)"
    };
    let body_hit = if trimmed.is_empty() {
        "''"
    } else {
        "case when title ilike $1 or brief ilike $1 then '' else coalesce((select b->>'text' from jsonb_array_elements(content) b where coalesce(b->>'text','') ilike $1 limit 1), '') end"
    };
    let rows = db.query(
        &format!(
            "with recursive page_proj(id, proj_title, depth) as (
               select id, title, 0 from pages where not deleted and kind='project'
               union all
               select c.id, pp.proj_title, pp.depth + 1
                 from pages c join page_proj pp on c.parent_id = pp.id
                where not c.deleted and c.kind <> 'project' and pp.depth < 16
             )
             select kind,id,title,sub,icon,meta,color,at,mark_role,project,extra_text from (
               select 'session' as kind,s.id::text as id,s.title,coalesce(s.summary,'') as sub,
                      '' as icon,s.status as meta,'' as color,s.last_touched as at,null::text as mark_role,
                      coalesce((select proj_title from page_proj where id=coalesce(s.page_id,s.client_id) limit 1),
                               (select title from pages where id=s.client_id and not deleted), '') as project,
                      coalesce(s.next_step,'') as extra_text,
                      case when s.title ilike $3 then 0 when s.title ilike $1 then 1 when coalesce(s.summary,'') ilike $1 then 2 else 3 end as sql_rank
                 from sessions s
                where not s.deleted and (s.title ilike $1 or s.summary ilike $1 or coalesce(s.next_step,'') ilike $1
                  or s.id::text like $2 or s.claude_id::text like $2)
               union all
               select case when kind='project' then 'client' else 'page' end,id::text,title,
                      coalesce(brief,''),coalesce(icon,''),kind,coalesce(color,''),updated_at,{mark_role},
                      case when kind='project' then '' else coalesce((select proj_title from page_proj where id=pages.id limit 1),
                               (select proj.title from pages proj where proj.id=pages.client_id and not proj.deleted),'') end,{body_hit},
                      case when title ilike $3 then 0 when title ilike $1 then 1 when coalesce(brief,'') ilike $1 then 2 else 3 end
                 from pages
                where not deleted and (title ilike $1 or brief ilike $1 or {body_match} or id::text like $2)
               union all
               select 'database',d.id::text,d.name,'',coalesce(d.icon,''),'database','',d.updated_at,null::text,
                      coalesce((select proj_title from page_proj where id=d.page_id limit 1),''),'',
                      case when d.name ilike $3 then 0 when d.name ilike $1 then 1 else 2 end
                 from udb_databases d
                where not d.deleted and (d.name ilike $1 or d.id::text like $2)
             ) hits order by sql_rank asc, at desc limit {sql_limit}"
        ),
        &[json!(pat), json!(id_pat), json!(prefix_pat)],
    )?;

    if trimmed.is_empty() {
        let out: Vec<Value> = rows
            .into_iter()
            .map(|mut r| {
                if let Some(obj) = r.as_object_mut() {
                    obj.remove("extra_text");
                    obj.insert("match_in".into(), json!(""));
                    obj.insert("excerpt".into(), json!(""));
                }
                r
            })
            .collect();
        return Ok(json!(out));
    }

    let mut ranked: Vec<(u8, String, Value)> = Vec::with_capacity(rows.len());
    for mut row in rows {
        let Some(obj) = row.as_object_mut() else {
            continue;
        };
        let extra = obj
            .remove("extra_text")
            .and_then(|v| v.as_str().map(str::to_owned))
            .unwrap_or_default();
        let kind = obj.get("kind").and_then(Value::as_str).unwrap_or("");
        let title = obj.get("title").and_then(Value::as_str).unwrap_or("");
        let sub = obj.get("sub").and_then(Value::as_str).unwrap_or("");
        let at = obj
            .get("at")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();

        let Some((rank, match_in, excerpt)) =
            classify_hit(kind, title, sub, &extra, trimmed, id_pat.is_some())
        else {
            continue;
        };
        obj.insert("match_in".into(), json!(match_in));
        obj.insert("excerpt".into(), json!(excerpt));
        ranked.push((rank, at, row));
    }
    ranked.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| b.1.cmp(&a.1)));
    let out: Vec<Value> = ranked.into_iter().take(40).map(|(_, _, v)| v).collect();
    Ok(json!(out))
}

fn find_char_match(haystack: &str, needle: &str) -> Option<usize> {
    let n: Vec<char> = needle.to_lowercase().chars().collect();
    if n.is_empty() {
        return None;
    }
    let h: Vec<char> = haystack.to_lowercase().chars().collect();
    h.windows(n.len()).position(|w| w == n.as_slice())
}

fn classify_hit(
    kind: &str,
    title: &str,
    sub: &str,
    extra: &str,
    q: &str,
    has_id_pat: bool,
) -> Option<(u8, &'static str, String)> {
    if let Some(pos) = find_char_match(title, q) {
        if pos == 0 {
            return Some((0, "title", String::new()));
        }
        let prev = title.chars().nth(pos - 1);
        let word_start = prev.is_some_and(|c| !c.is_alphanumeric());
        return Some((if word_start { 1 } else { 2 }, "title", String::new()));
    }
    if find_char_match(sub, q).is_some() {
        return Some((3, "sub", String::new()));
    }
    if !extra.is_empty() {
        let clean = trame_core::todo_marks::strip_marks(extra);
        if find_char_match(&clean, q).is_some() {
            let excerpt = make_excerpt(&clean, q, 110);
            return if kind == "session" {
                Some((3, "sub", excerpt))
            } else {
                Some((4, "body", excerpt))
            };
        }
        if !has_id_pat {
            return None;
        }
    }
    if has_id_pat {
        return Some((2, "id", String::new()));
    }
    Some((4, "body", String::new()))
}

fn make_excerpt(text: &str, q: &str, max_chars: usize) -> String {
    let collapsed: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let chars: Vec<char> = collapsed.chars().collect();
    if chars.len() <= max_chars {
        return collapsed;
    }
    let pos = find_char_match(&collapsed, q).unwrap_or(0);
    let mut start = pos.saturating_sub(max_chars / 3);
    if start > 0 {
        while start < pos && !chars[start - 1].is_whitespace() {
            start += 1;
        }
        while start < pos && chars[start].is_whitespace() {
            start += 1;
        }
    }
    let mut end = (start + max_chars).min(chars.len());
    if end < chars.len() {
        let floor = (pos + q.chars().count()).min(end);
        while end > floor && !chars[end].is_whitespace() {
            end -= 1;
        }
    }
    let slice: String = chars[start..end].iter().collect();
    let trimmed = slice.trim();
    format!(
        "{}{}{}",
        if start > 0 { "…" } else { "" },
        trimmed,
        if end < chars.len() { "…" } else { "" }
    )
}

pub(super) fn list_events(db: &mut Db, id: &str, limit: Option<i64>) -> Result<Value> {
    let sql = "select id,at,summary,kind,agent,model,tokens,cost_usd,agent_name from session_events where session_id=$1 and not deleted order by at desc,id desc";
    let rows = if let Some(limit) = limit {
        db.query(&format!("{sql} limit $2"), &[json!(id), json!(limit)])?
    } else {
        db.query(sql, &[json!(id)])?
    };
    Ok(json!(rows))
}

/// Worklog entries of the last `days` days, newest first, and each touched card's first and last entry ever.
pub fn timeline(db: &mut Db, days: i64) -> Result<Value> {
    let since = "now() - make_interval(days => $1::int)";
    let entries = db.query(&format!(
        "select e.id,e.session_id,e.at,e.summary,e.agent,e.agent_name from session_events e join sessions s on s.id=e.session_id
          where not e.deleted and not s.deleted and e.kind in ('track','log') and e.at >= {since} order by e.at desc,e.id desc"
    ), &[json!(days)])?;
    let spans = db.query(&format!(
        "select session_id,min(at) first,max(at) last,count(*)::int n from session_events
          where not deleted and kind in ('track','log') group by session_id having max(at) >= {since}"
    ), &[json!(days)])?;
    Ok(json!({"entries":entries,"spans":spans}))
}

pub fn add_event(db: &mut Db, id: &str, summary: &str, kind: &str, body: &Value) -> Result<()> {
    add_event_value(db, id, &json!(summary), kind, body)
}

pub(super) fn add_event_value(
    db: &mut Db,
    id: &str,
    summary: &Value,
    kind: &str,
    body: &Value,
) -> Result<()> {
    let agent = body["agent"].as_str().filter(|v| {
        !v.is_empty()
            && v.len() <= 32
            && v.bytes().enumerate().all(|(i, c)| {
                c.is_ascii_lowercase()
                    || c.is_ascii_digit()
                    || i > 0 && matches!(c, b'.' | b'_' | b'-')
            })
    });
    let trimmed = |key: &str, max: usize| {
        body[key]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(max).collect::<String>())
    };
    let number = |key: &str| {
        body[key]
            .as_f64()
            .filter(|v| v.is_finite() && *v >= 0.0)
            .map(f64::round)
    };
    let model = trimmed("model", 80);
    let name = trimmed("agent_name", 60);
    let tokens = number("tokens");
    let cost = body["cost_usd"]
        .as_f64()
        .filter(|v| v.is_finite() && *v >= 0.0);
    let from = origin(db);
    db.query("insert into session_events(session_id,summary,kind,origin,agent,model,tokens,cost_usd,agent_name) values($1,$2,$3,$4,$5,$6,$7,$8,$9)", &[json!(id),if summary.is_null() { json!("") } else { summary.clone() },json!(kind),from.clone(),json!(agent),json!(model),json!(tokens),json!(cost),json!(name)])?;
    db.query("update sessions set last_touched=clock_timestamp(),origin=$2,updated_at=clock_timestamp() where id=$1", &[json!(id),from])?;
    Ok(())
}

pub(super) fn add_track_event(db: &mut Db, id: &str, summary: &str, body: &Value) -> Result<()> {
    let agent = body["agent"].as_str();
    let last = first(
        db,
        "select summary,agent from session_events where session_id=$1 and kind='track' and not deleted order by at desc,id desc limit 1",
        &[json!(id)],
    )?;
    if !last.is_null()
        && last["summary"].as_str().unwrap_or("").trim() == summary.trim()
        && last["agent"].as_str() == agent
    {
        return Ok(());
    }
    add_event(db, id, summary, "track", body)
}

pub(super) fn links(db: &mut Db, id: &str) -> Result<Value> {
    Ok(json!(db.query("select l.id,l.page_id,l.block_id,l.anchor,p.title as page_title from session_links l join pages p on p.id=l.page_id and not p.deleted where l.session_id=$1 and not l.deleted order by l.updated_at", &[json!(id)])?))
}

pub(super) fn add_link(
    db: &mut Db,
    id: &str,
    page: &Value,
    block: &Value,
    anchor: &str,
) -> Result<Value> {
    let from = origin(db);
    Ok(first(db,"insert into session_links(session_id,page_id,block_id,anchor,origin) values($1,$2,$3,$4,$5) returning id",&[json!(id),page.clone(),block.clone(),json!(anchor),from])?["id"].clone())
}

pub fn ensure_link(db: &mut Db, id: &str, page: &str, block: &str, anchor: &str) -> Result<()> {
    let linked = first(
        db,
        "select 1 from session_links where session_id=$1 and page_id=$2 and block_id=$3 and not deleted",
        &[json!(id), json!(page), json!(block)],
    )?;
    if linked.is_null() {
        add_link(db, id, &json!(page), &json!(block), anchor)?;
    }
    Ok(())
}

pub fn get_session(db: &mut Db, id: &str, limit: i64) -> Result<Value> {
    let s = first(
        db,
        "select * from sessions where (id=$1 or claude_id=$1) and not deleted order by (id=$1) desc,last_touched desc limit 1",
        &[json!(id)],
    )?;
    if s.is_null() {
        return Ok(Value::Null);
    }
    let id = s["id"].as_str().unwrap_or(id);
    let project = if let Some(pid) = s["client_id"].as_str() {
        let p = first(
            db,
            "select id,title,kind from pages where id=$1 and kind='project' and not deleted",
            &[json!(pid)],
        )?;
        if p.is_null() {
            Value::Null
        } else {
            json!({"id":p["id"],"name":p["title"]})
        }
    } else {
        Value::Null
    };
    let story = if let Some(pid) = s["page_id"].as_str() {
        first(
            db,
            "select id,title,kind from pages where id=$1 and not deleted",
            &[json!(pid)],
        )?
    } else {
        Value::Null
    };
    let spec = if let Some(pid) = s["specs_page_id"].as_str() {
        let p = first(
            db,
            "select content from pages where id=$1 and not deleted",
            &[json!(pid)],
        )?;
        if p.is_null() {
            Value::Null
        } else {
            json!(
                trame_core::page_markdown::page_blocks_to_markdown(
                    p["content"].as_array().map(Vec::as_slice).unwrap_or(&[])
                )
                .map_err(anyhow::Error::msg)?
            )
        }
    } else {
        Value::Null
    };
    let activity = list_events(db, id, Some(limit))?;
    let count = first(
        db,
        "select count(*)::int as n from session_events where session_id=$1 and not deleted",
        &[json!(id)],
    )?;
    Ok(
        json!({"id":s["id"],"title":s["title"],"status":s["status"],"agent":s["agent"],"repo_path":s["repo_path"],"branch":s["branch"],"pr_url":s["pr_url"],"next_step":s["next_step"],"specs_page_id":s["specs_page_id"],"tags":s["tags"],"specs":spec,"project":project,"story":story,"links":links(db,id)?,"activity":activity,"activity_total":count["n"],"last_touched":s["last_touched"],"updated_at":s["updated_at"]}),
    )
}

pub(super) fn open_todos_note(db: &mut Db, id: &str) -> Result<Option<String>> {
    let open = db.query("select b->>'text' as text from sessions s join pages p on p.id=s.specs_page_id,jsonb_array_elements(case when jsonb_typeof(p.content)='array' then p.content else '[]' end) b where s.id=$1 and s.status in (select key from statuses where terminal and not deleted) and b->>'type'='todo' and coalesce((b->>'done')::boolean,false)=false",&[json!(id)])?;
    if open.is_empty() {
        return Ok(None);
    }
    Ok(Some(format!(
        "card closed with {} open todo(s) on its specs page: {} — tick the done ones, or move the rest to a follow-up card",
        open.len(),
        open.iter()
            .map(|r| format!(
                "'{}'",
                trame_core::todo_marks::strip_marks(r["text"].as_str().unwrap_or("")).trim()
            ))
            .collect::<Vec<_>>()
            .join(", ")
    )))
}

pub fn list_due(db: &mut Db) -> Result<Value> {
    let rows = db.query("select p.id as page_id,p.title as page_title,b->>'id' as block_id,b->>'text' as text,substring(b->>'text' from '\\{\\{trame:due=([0-9]{4}-[0-9]{2}-[0-9]{2})\\}\\}') as due,(select s.id from sessions s where s.specs_page_id=p.id and not s.deleted limit 1) as card_id from pages p,jsonb_array_elements(case when jsonb_typeof(p.content)='array' then p.content else '[]' end) b where not p.deleted and b->>'type'='todo' and coalesce((b->>'done')::boolean,false)=false and b->>'text' like '%{{trame:due=%'",&[])?;
    let mut due: Vec<Value> = rows
        .into_iter()
        .filter(|r| !r["due"].is_null())
        .map(|mut r| {
            r["text"] =
                json!(trame_core::todo_marks::strip_marks(r["text"].as_str().unwrap_or("")).trim());
            r
        })
        .collect();
    due.sort_by(|a, b| a["due"].as_str().cmp(&b["due"].as_str()));
    Ok(json!(due))
}

/// The due todos of the project a session works in, its card's or else its folder's; all of them when it has none.
pub fn list_session_due(db: &mut Db, session: &str, cwd: &str) -> Result<Value> {
    let card = first(
        db,
        "select client_id from sessions where (id::text=$1 or claude_id::text=$1) and not deleted
          order by (id::text=$1) desc,last_touched desc limit 1",
        &[json!(session)],
    )?;
    let id = match &card["client_id"] {
        Value::Null => crate::pages::known_home_project(db, cwd)?,
        id => id.clone(),
    };
    let project = first(
        db,
        "select id,title as name from pages where id=$1 and kind='project' and not deleted",
        &[id],
    )?;
    let mut due = list_due(db)?;
    if let Some(todos) = due.as_array_mut().filter(|_| !project.is_null()) {
        let pages: Vec<_> = todos.iter().map(|d| &d["page_id"]).collect();
        // like the Due list: a todo is in its card's project, else in the nearest one above its page
        let inside = db.query(
            "with recursive up as (
               select p.id as page, p.id, p.parent_id, p.kind, 0 as d,
                      coalesce((select s.client_id from sessions s where s.specs_page_id=p.id and not s.deleted limit 1), p.client_id) as client_id
                 from pages p where p.id = any($1::uuid[])
               union all
               select up.page, p.id, p.parent_id, p.kind, up.d + 1, p.client_id
                 from up join pages p on p.id = up.parent_id
                where up.client_id is null and up.kind <> 'project' and up.d < 32 and not p.deleted
             ) select page from up where client_id=$2 or (client_id is null and kind='project' and id=$2)",
            &[json!(pages), project["id"].clone()],
        )?;
        todos.retain(|d| inside.iter().any(|p| p["page"] == d["page_id"]));
    }
    Ok(json!({"project":project,"due":due}))
}

#[cfg(test)]
mod tests {
    use super::{classify_hit, make_excerpt};

    #[test]
    fn classify_orders_title_before_sub_and_body_and_drops_mark_only_hits() {
        assert_eq!(
            classify_hit("page", "Polarsen docs", "", "", "po", false).map(|x| (x.0, x.1)),
            Some((0, "title"))
        );
        assert_eq!(
            classify_hit("page", "Insights overview post-724", "", "", "po", false)
                .map(|x| (x.0, x.1)),
            Some((1, "title"))
        );
        assert_eq!(
            classify_hit("page", "Bot config export", "", "", "po", false).map(|x| (x.0, x.1)),
            Some((2, "title"))
        );
        assert_eq!(
            classify_hit(
                "session",
                "obi dogfooding",
                "endpoint polish",
                "",
                "po",
                false
            )
            .map(|x| (x.0, x.1)),
            Some((3, "sub"))
        );
        let body = classify_hit(
            "page",
            "Obitrain webhooks",
            "",
            "dispatch POST webhook payload on domain event",
            "po",
            false,
        )
        .unwrap();
        assert_eq!((body.0, body.1), (4, "body"));
        assert!(body.2.contains("POST"));
        assert_eq!(
            classify_hit(
                "page",
                "Untouched",
                "",
                "regular text {{trame:position=1}}",
                "po",
                false
            ),
            None
        );
    }

    #[test]
    fn excerpt_windows_utf8_text_around_match() {
        let text = "Récap appel Julien / Térence / Sameh — points bloquants sur le connecteur Postgres et l’export CSV quotidien pour la migration";
        let out = make_excerpt(text, "postgres", 60);
        assert!(out.contains("Postgres"), "got: {out}");
        assert!(out.starts_with('…') || out.ends_with('…'), "got: {out}");
    }
}
