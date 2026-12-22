use anyhow::Result;
use serde_json::{Value, json};
use std::collections::HashMap;
use trame_core::js_string;
use trame_local::db::Db;

pub(crate) const AGENT: &str = "00000000-0000-4000-8000-0000000000aa";

/// What a guest may see: page, database and property ids, each mapped to editor rights.
#[derive(Default)]
pub(crate) struct Guest {
    pub(crate) user: String,
    pub(crate) pages: HashMap<String, bool>,
    pub(crate) dbs: HashMap<String, bool>,
    pub(crate) props: HashMap<String, bool>,
}

/// `None` is a member: unrestricted.
pub(crate) type Access = Option<Guest>;

fn ids(rows: &[Value], col: &str) -> Vec<String> {
    rows.iter().map(|r| key(r, col)).collect()
}

fn key(row: &Value, col: &str) -> String {
    row.get(col)
        .map_or_else(|| "undefined".to_owned(), js_string)
}

/// The caller's access; an unbound device, or one whose user is gone, sees only profiles and its own devices.
pub(crate) fn load(db: &mut Db, user: Option<&str>) -> Result<Access> {
    let Some(user) = user else {
        return Ok(Some(Guest::default()));
    };
    let role = db.query(
        "select role from users where id=$1 and not deleted",
        &[json!(user)],
    )?;
    match role.first().and_then(|r| r["role"].as_str()) {
        Some("member") => return Ok(None),
        None => {
            return Ok(Some(Guest {
                user: user.to_owned(),
                ..Guest::default()
            }));
        }
        Some(_) => {}
    }
    // UNION, not UNION ALL: a parent_id cycle under LWW must not recurse forever
    let rows = db.query(
        "with recursive tree (id, editor) as (
           select page_id, (role = 'editor') from page_shares
            where user_id = $1 and not deleted
           union
           select id, true from pages where owner_id = $1 and not deleted
           union
           select p.id, t.editor from pages p
             join tree t on p.parent_id = t.id
            where not p.deleted
         )
         select id, bool_or(editor) as editor from tree group by id",
        &[json!(user)],
    )?;
    let pages: HashMap<_, _> = rows
        .iter()
        .map(|r| (key(r, "id"), r["editor"] == true))
        .collect();
    let mut dbs = HashMap::new();
    if !pages.is_empty() {
        let found = db.query(
            "select id, page_id from udb_databases where page_id = any($1::uuid[]) and not deleted",
            &[json!(pages.keys().collect::<Vec<_>>())],
        )?;
        for r in found {
            let editor = pages.get(&key(&r, "page_id")).copied().unwrap_or(false);
            dbs.insert(key(&r, "id"), editor);
        }
    }
    let mut props = HashMap::new();
    if !dbs.is_empty() {
        let found = db.query(
            "select id, db_id from udb_properties where db_id = any($1::uuid[]) and not deleted",
            &[json!(dbs.keys().collect::<Vec<_>>())],
        )?;
        for r in found {
            let editor = dbs.get(&key(&r, "db_id")).copied().unwrap_or(false);
            props.insert(key(&r, "id"), editor);
        }
    }
    Ok(Some(Guest {
        user: user.to_owned(),
        pages,
        dbs,
        props,
    }))
}

/// May this caller receive this row (pull and snapshot filter)?
pub(crate) fn visible(access: &Access, entity: &str, row: &Value) -> bool {
    let Some(g) = access else { return true };
    match entity {
        "users" => true,
        "devices" => row.get("user_id").and_then(Value::as_str) == Some(&g.user),
        "pages" => g.pages.contains_key(&key(row, "id")),
        "page_shares" | "page_comments" | "comment_agent_status" => {
            g.pages.contains_key(&key(row, "page_id"))
        }
        "project_repos" => g.pages.contains_key(&key(row, "project_id")),
        "user_project_agents" => row.get("user_id").and_then(Value::as_str) == Some(&g.user),
        "udb_databases" => g.dbs.contains_key(&key(row, "id")),
        "udb_properties" | "udb_rows" => g.dbs.contains_key(&key(row, "db_id")),
        "udb_links" => g.props.contains_key(&key(row, "prop_id")),
        _ => false,
    }
}

/// Lower-cased text of a uuid-ish column, `None` when absent or null.
fn id_of(row: &Value, col: &str) -> Option<String> {
    row.get(col)
        .filter(|v| !v.is_null())
        .map(|v| js_string(v).to_ascii_lowercase())
}

impl Guest {
    fn editor(map: &HashMap<String, bool>, row: &Value, col: &str) -> bool {
        id_of(row, col).is_some_and(|id| map.get(&id) == Some(&true))
    }

    fn is_me(&self, row: &Value, col: &str) -> bool {
        !self.user.is_empty() && id_of(row, col).as_deref() == Some(self.user.as_str())
    }

    /// May this guest create `row`, or move a row there: its parents must be editable.
    fn may_place(&self, entity: &str, row: &Value) -> bool {
        match entity {
            "pages" => match id_of(row, "parent_id") {
                Some(_) => Self::editor(&self.pages, row, "parent_id"),
                None => self.is_me(row, "owner_id"),
            },
            // a guest must not write as someone else; their local agents may
            "page_comments" => {
                Self::editor(&self.pages, row, "page_id")
                    && (self.is_me(row, "author_id")
                        || id_of(row, "author_id").as_deref() == Some(AGENT))
            }
            "comment_agent_status" => Self::editor(&self.pages, row, "page_id"),
            "project_repos" => Self::editor(&self.pages, row, "project_id"),
            "user_project_agents" => self.is_me(row, "user_id"),
            "udb_databases" => Self::editor(&self.pages, row, "page_id"),
            "udb_properties" | "udb_rows" => Self::editor(&self.dbs, row, "db_id"),
            "udb_links" => Self::editor(&self.props, row, "prop_id"),
            // incl. page_shares: only members manage shares
            _ => false,
        }
    }

    /// May this guest change or delete the stored `row`?
    fn may_change(&self, entity: &str, row: &Value) -> bool {
        match entity {
            "pages" => Self::editor(&self.pages, row, "id") || self.is_me(row, "owner_id"),
            "udb_databases" => Self::editor(&self.dbs, row, "id"),
            // an editor may resolve anyone's thread on the page
            "page_comments" => Self::editor(&self.pages, row, "page_id"),
            _ => self.may_place(entity, row),
        }
    }
}

/// Columns a write must not change unless the new value passes `may_place`.
fn parents(entity: &str) -> &'static [&'static str] {
    match entity {
        "pages" => &["parent_id"],
        "page_comments" | "comment_agent_status" | "udb_databases" => &["page_id"],
        "project_repos" => &["project_id"],
        "user_project_agents" => &["user_id"],
        "udb_properties" | "udb_rows" => &["db_id"],
        "udb_links" => &["prop_id"],
        _ => &[],
    }
}

fn unchanged(new: &Value, stored: &Value, col: &str) -> bool {
    new.get(col).is_none() || id_of(new, col) == id_of(stored, col)
}

/// May this caller apply a write to `entity`, given the row as stored now (`None`: a new row)?
/// `value` is the incoming row, `None` for a delete; `node` is the caller's device.
pub(crate) fn may_write(
    access: &Access,
    node: &str,
    entity: &str,
    stored: Option<&Value>,
    value: Option<&Value>,
) -> bool {
    let Some(g) = access else { return true };
    match entity {
        // its own profile, never its role or deleted flag
        "users" => match (stored, value) {
            (Some(s), Some(v)) => {
                g.is_me(s, "id")
                    && ["role", "deleted"]
                        .iter()
                        .all(|c| v.get(*c).is_none_or(|x| Some(x) == s.get(*c)))
            }
            _ => false,
        },
        // only the device row of the calling node
        "devices" => [stored, value].into_iter().flatten().all(|r| {
            g.is_me(r, "user_id") && r.get("node_id").and_then(Value::as_str) == Some(node)
        }),
        _ => match (stored, value) {
            (None, None) => true,
            (None, Some(v)) => g.may_place(entity, v),
            (Some(s), None) => g.may_change(entity, s),
            (Some(s), Some(v)) => {
                g.may_change(entity, s)
                    && (parents(entity).iter().all(|c| unchanged(v, s, c))
                        || g.may_place(entity, v))
                    && (unchanged(v, s, "owner_id") || g.is_me(s, "owner_id"))
                    && (entity != "page_comments" || unchanged(v, s, "author_id"))
            }
        },
    }
}

/// May this caller edit page `id`?
pub(crate) fn may_edit(access: &Access, id: &str) -> bool {
    access
        .as_ref()
        .is_none_or(|g| g.pages.get(id) == Some(&true))
}

#[derive(Clone, Copy)]
pub(crate) enum Guard {
    Pages,
    Dbs,
    Props,
}

/// A row under a revoked page, and what would still grant it through another share.
pub(crate) struct SubtreeRow {
    pub(crate) entity: &'static str,
    pub(crate) id: String,
    key: String,
    guard: Guard,
}

impl SubtreeRow {
    pub(crate) fn still_visible(&self, g: &Guest) -> bool {
        match self.guard {
            Guard::Pages => &g.pages,
            Guard::Dbs => &g.dbs,
            Guard::Props => &g.props,
        }
        .contains_key(&self.key)
    }
}

/// Every row under a page (descendants, comments, shares, attached databases), deleted or not.
pub(crate) fn subtree(db: &mut Db, page: &str) -> Result<Vec<SubtreeRow>> {
    let pages = db.query(
        "with recursive tree (id) as (
           select id from pages where id = $1
           union
           select p.id from pages p join tree t on p.parent_id = t.id
         )
         select id from tree",
        &[json!(page)],
    )?;
    if pages.is_empty() {
        return Ok(Vec::new());
    }
    let page_ids = ids(&pages, "id");
    let mut out: Vec<_> = page_ids
        .iter()
        .map(|id| SubtreeRow {
            entity: "pages",
            id: id.clone(),
            key: id.clone(),
            guard: Guard::Pages,
        })
        .collect();
    for (entity, col) in [
        ("page_comments", "page_id"),
        ("comment_agent_status", "page_id"),
        ("page_shares", "page_id"),
        ("udb_databases", "page_id"),
        ("project_repos", "project_id"),
    ] {
        let rows = db.query(
            &format!("select id, {col} as key from {entity} where {col} = any($1::uuid[])"),
            &[json!(page_ids)],
        )?;
        // a database guards itself; pages guard the rest
        let database = entity == "udb_databases";
        out.extend(rows.iter().map(|r| SubtreeRow {
            entity,
            id: key(r, "id"),
            key: key(r, if database { "id" } else { "key" }),
            guard: if database { Guard::Dbs } else { Guard::Pages },
        }));
    }
    let db_ids: Vec<_> = out
        .iter()
        .filter(|r| r.entity == "udb_databases")
        .map(|r| r.id.clone())
        .collect();
    if !db_ids.is_empty() {
        for entity in ["udb_properties", "udb_rows"] {
            let rows = db.query(
                &format!("select id, db_id as key from {entity} where db_id = any($1::uuid[])"),
                &[json!(db_ids)],
            )?;
            out.extend(rows.iter().map(|r| SubtreeRow {
                entity,
                id: key(r, "id"),
                key: key(r, "key"),
                guard: Guard::Dbs,
            }));
        }
        let links = db.query(
            "select l.id, l.prop_id as key from udb_links l
               join udb_properties p on p.id = l.prop_id
              where p.db_id = any($1::uuid[])",
            &[json!(db_ids)],
        )?;
        out.extend(links.iter().map(|r| SubtreeRow {
            entity: "udb_links",
            id: key(r, "id"),
            key: key(r, "key"),
            guard: Guard::Props,
        }));
    }
    Ok(out)
}
