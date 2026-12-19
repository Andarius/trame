use crate::db::Db;
use anyhow::Result;
use serde_json::{Value, json};
use std::collections::HashMap;
use trame_core::query::{self, Index, Term};

/// Query keys a rule may use: the ones a card's own fields answer, without plugins or the clock.
const RULE_KEYS: [&str; 8] = [
    "status", "tag", "project", "story", "branch", "repo", "agent", "title",
];

enum Kind {
    Limit {
        query: String,
        terms: Vec<Term>,
        limit: usize,
    },
    Transition {
        from: Vec<String>,
        to: Vec<String>,
    },
}

struct Rule {
    id: Value,
    name: String,
    definition: Value,
    kind: Kind,
}

/// The saved rules, with one error per row that cannot be used (a row synced from a newer app).
/// None on the hub: its routes serve several users and no one's rules apply there.
fn load(db: &mut Db) -> Result<(Vec<Rule>, Vec<String>)> {
    if db.is_hub() {
        return Ok((Vec::new(), Vec::new()));
    }
    let rows = db.query(
        "select id,name,definition from status_rules where not deleted order by sort_key,name,id",
        &[],
    )?;
    let mut rules = Vec::new();
    let mut errors = Vec::new();
    for row in rows {
        let name = row["name"].as_str().unwrap_or("").to_owned();
        match parse_rule(&row["definition"]) {
            Ok(kind) => rules.push(Rule {
                id: row["id"].clone(),
                name,
                definition: row["definition"].clone(),
                kind,
            }),
            Err(error) => errors.push(format!("{name}: {error}")),
        }
    }
    Ok((rules, errors))
}

/// `POST /api/rules`: create, or update by `id`, a rule `{name, count, limit}` or `{name, from, to}`.
pub fn save(db: &mut Db, body: &Value) -> Result<(u16, Value)> {
    let Some(name) = body["name"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok((400, json!({"error":"name required"})));
    };
    let id = match &body["id"] {
        Value::Null => Value::Null,
        Value::String(id) if crate::routes::valid_uuid(id) => json!(id),
        _ => return Ok((400, json!({"error":"id must be a rule id"}))),
    };
    let definition: serde_json::Map<String, Value> = body
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(k, _)| matches!(k.as_str(), "count" | "limit" | "from" | "to"))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    let definition = Value::Object(definition);
    if let Err(error) = parse_rule(&definition) {
        return Ok((400, json!({ "error": error })));
    }
    let origin = json!(db.origin);
    let row = db.query(
        "insert into status_rules(id,name,definition,origin) values(coalesce($1::uuid,uuidv7()),$2,$3::jsonb,$4)
         on conflict(id) do update set name=excluded.name,definition=excluded.definition,deleted=false,origin=excluded.origin,updated_at=clock_timestamp()
         returning id",
        &[id, json!(name), json!(definition.to_string()), origin],
    )?;
    Ok((
        200,
        json!({"id": row.first().map_or(Value::Null, |r| r["id"].clone())}),
    ))
}

/// `POST /api/rules/<id>/delete`.
pub fn delete(db: &mut Db, id: &str) -> Result<()> {
    let origin = json!(db.origin);
    db.query(
        "update status_rules set deleted=true,origin=$2,updated_at=clock_timestamp() where id=$1",
        &[json!(id), origin],
    )?;
    Ok(())
}

pub fn validate(entry: &Value) -> Result<(), String> {
    parse_rule(entry).map(|_| ())
}

fn parse_rule(entry: &Value) -> Result<Kind, String> {
    if let Some(query) = entry.get("count") {
        let query = query.as_str().ok_or("count must be a board query")?;
        let parsed = query::parse(query);
        if let Some(error) = parsed.errors.first() {
            return Err(error.clone());
        }
        if let Some(key) = parsed
            .terms
            .iter()
            .filter_map(|t| t.key.as_deref())
            .find(|k| !RULE_KEYS.contains(k))
        {
            return Err(format!("\"{key}:\" cannot be used in a rule"));
        }
        let limit = entry["limit"]
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .ok_or("limit must be a whole number")?;
        return Ok(Kind::Limit {
            query: query.to_owned(),
            terms: parsed.terms,
            limit,
        });
    }
    if entry.get("from").is_some() || entry.get("to").is_some() {
        return Ok(Kind::Transition {
            from: statuses(&entry["from"]).ok_or("from must list status keys")?,
            to: statuses(&entry["to"]).ok_or("to must list status keys")?,
        });
    }
    Err("needs count and limit, or from and to".into())
}

fn statuses(value: &Value) -> Option<Vec<String>> {
    let list: Vec<String> = match value {
        Value::String(s) => vec![s.to_lowercase()],
        Value::Array(items) => items
            .iter()
            .map(|v| v.as_str().map(str::to_lowercase))
            .collect::<Option<_>>()?,
        _ => return None,
    };
    (!list.is_empty()).then_some(list)
}

/// Whether rules are configured, so routes skip the extra reads when there are none.
pub(crate) fn active(db: &mut Db) -> bool {
    load(db).is_ok_and(|(rules, _)| !rules.is_empty())
}

/// The card as it is before a write; `Null` when it does not exist yet.
pub(crate) fn snapshot(db: &mut Db, id: &str) -> Result<Value> {
    Ok(db
        .query(
            "select * from sessions where id=$1 and not deleted",
            &[json!(id)],
        )?
        .into_iter()
        .next()
        .unwrap_or(Value::Null))
}

/// Just what matching reads: pages, projects, statuses and live cards, without page content.
fn board(db: &mut Db) -> Result<Value> {
    let projects = db.query(
        "select id,title as name from pages where kind='project' and not deleted",
        &[],
    )?;
    let pages = db.query(
        "select id,parent_id,kind,title,tags from pages where not deleted",
        &[],
    )?;
    let statuses = db.query(
        "select key,label,terminal from statuses where not deleted",
        &[],
    )?;
    let sessions = db.query("select * from sessions where not deleted", &[])?;
    Ok(json!({"projects":projects,"pages":pages,"statuses":statuses,"sessions":sessions}))
}

fn in_list(list: &[String], status: &str, terminal: &HashMap<String, bool>) -> bool {
    let done = terminal.get(status).copied().unwrap_or(false);
    list.iter().any(|want| match want.as_str() {
        "*" => true,
        "terminal" => done,
        "open" => !done,
        key => key == status,
    })
}

fn evaluate(db: &mut Db, id: &str, before: &Value) -> Result<Vec<String>> {
    let (rules, _) = load(db)?;
    if rules.is_empty() {
        return Ok(Vec::new());
    }
    let board = board(db)?;
    let terminal: HashMap<String, bool> = board["statuses"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|s| Some((s["key"].as_str()?.to_owned(), s["terminal"] == true)))
        .collect();
    let sessions = board["sessions"].as_array().cloned().unwrap_or_default();
    let Some(after) = sessions.iter().find(|s| s["id"] == id) else {
        return Ok(Vec::new());
    };
    let index = Index::new(&board);
    let now = chrono::Utc::now();
    let mut warnings = Vec::new();
    for rule in &rules {
        match &rule.kind {
            Kind::Transition { from, to } => {
                let (Some(old), Some(new)) = (before["status"].as_str(), after["status"].as_str())
                else {
                    continue;
                };
                if old != new && in_list(from, old, &terminal) && in_list(to, new, &terminal) {
                    warnings.push(format!(
                        "Rule \"{}\": {old} → {new} is not allowed; open a new card linked to this one instead.",
                        rule.name
                    ));
                }
            }
            Kind::Limit {
                query,
                terms,
                limit,
            } => {
                let entered = index.matches(after, &Value::Null, terms, now)
                    && (before.is_null() || !index.matches(before, &Value::Null, terms, now));
                if !entered {
                    continue;
                }
                let count = sessions
                    .iter()
                    .filter(|s| index.matches(s, &Value::Null, terms, now))
                    .count();
                if count > *limit {
                    warnings.push(format!(
                        "Rule \"{}\": {count} cards match `{query}` (limit {limit}).",
                        rule.name
                    ));
                }
            }
        }
    }
    Ok(warnings)
}

/// Appends the rule warnings for card `id` (as it was in `before`) to `out["note"]`.
/// A failing check is logged and never turns the already-saved write into an error.
pub(crate) fn warn(db: &mut Db, id: &str, before: &Value, out: &mut Value) {
    let warnings = match evaluate(db, id, before) {
        Ok(warnings) => warnings,
        Err(error) => {
            eprintln!("rules: {error}");
            return;
        }
    };
    if warnings.is_empty() {
        return;
    }
    let mut note = out["note"].as_str().unwrap_or("").to_owned();
    for warning in warnings {
        if !note.is_empty() {
            note.push('\n');
        }
        note.push_str(&warning);
    }
    out["note"] = json!(note);
}

/// `GET /api/rules`: every rule with its current count, and the entries that could not be read.
pub fn report(db: &mut Db) -> Result<Value> {
    let (rules, errors) = load(db)?;
    let board = if rules.iter().any(|r| matches!(r.kind, Kind::Limit { .. })) {
        board(db)?
    } else {
        Value::Null
    };
    let index = Index::new(&board);
    let now = chrono::Utc::now();
    let sessions = board["sessions"].as_array().cloned().unwrap_or_default();
    let rules: Vec<Value> = rules
        .iter()
        .map(|rule| match &rule.kind {
            Kind::Limit {
                query,
                terms,
                limit,
            } => {
                let count = sessions
                    .iter()
                    .filter(|s| index.matches(s, &Value::Null, terms, now))
                    .count();
                json!({"id":rule.id,"name":rule.name,"definition":rule.definition,"kind":"limit","count_query":query,"limit":limit,"count":count,"over":count > *limit})
            }
            Kind::Transition { from, to } => {
                json!({"id":rule.id,"name":rule.name,"definition":rule.definition,"kind":"transition","from":from,"to":to})
            }
        })
        .collect();
    Ok(json!({"rules":rules,"errors":errors}))
}
