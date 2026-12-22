use crate::{
    acl::{self, Access},
    auth::Caller,
    validate::{self, Check},
};
use anyhow::Result;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use trame_core::js_string;
use trame_local::db::Db;
use trame_protocol::{lww_soft_delete, lww_upsert, registry};

const DEFAULT_LIMIT: i64 = 500;
const MAX_LIMIT: i64 = 2000;
const MAX_MUTATIONS: usize = 10_000;
/// How far ahead of the hub clock a pushed `updated_at` may be.
const CLOCK_ALLOWANCE_SECS: i64 = 300;

pub(crate) struct Mutation {
    id: String,
    key: String,
    entity: String,
    delete: bool,
    value: Value,
}

pub(crate) struct Request {
    cursor: Option<i64>,
    mutations: Vec<Mutation>,
    limit: Option<i64>,
}

fn mutation(m: &Value) -> Check<Mutation> {
    validate::object(Some(m))?;
    let mutation_id = validate::string(m.get("mutationId"), 1, 200)?;
    let names: Vec<_> = registry()
        .entities
        .iter()
        .map(|e| e.name.as_str())
        .collect();
    let entity = validate::option(m.get("entity"), &names)?;
    let id = validate::row_id(m.get("id"))?;
    let op = validate::option(m.get("op"), &["upsert", "delete"])?;
    let value = &m["value"];
    validate::record(m.get("value"))?;
    let delete = op == "delete";
    let envelope = value["id"].as_str() == Some(id.as_str())
        && value["updated_at"].is_string()
        && value["origin"].is_string()
        && value["deleted"].is_boolean();
    if !delete && !envelope {
        return Err("value must carry the LWW envelope (id/updated_at/origin/deleted)".into());
    }
    Ok(Mutation {
        id,
        key: mutation_id,
        entity,
        delete,
        value: value.clone(),
    })
}

/// Validates a `/sync` body like the Bun hub's zod schema; the error is its first issue.
pub(crate) fn parse(body: &Value) -> Check<Request> {
    validate::object(Some(body))?;
    let cursor = match body.get("cursor") {
        Some(Value::Null) => None,
        cursor => Some(validate::integer(cursor, Some(0), None)?),
    };
    let list = validate::array(body.get("mutations"), MAX_MUTATIONS)?;
    let mutations = list.iter().map(mutation).collect::<Check<_>>()?;
    let limit = match body.get("limit") {
        None => None,
        limit => Some(validate::integer(limit, Some(1), Some(MAX_LIMIT))?),
    };
    Ok(Request {
        cursor,
        mutations,
        limit,
    })
}

pub(crate) fn head(db: &mut Db) -> Result<i64> {
    let rows = db.query(
        "select coalesce(max(rev), 0)::bigint as rev from change_log",
        &[],
    )?;
    Ok(rows.first().and_then(|r| r["rev"].as_i64()).unwrap_or(0))
}

fn order(entity: &str) -> usize {
    registry()
        .entities
        .iter()
        .position(|e| e.name == entity)
        .unwrap_or(usize::MAX)
}

/// Serializes writers that log changes: revs then commit in order, so a pull never skips one.
pub(crate) const WRITE_LOCK: &str = "select pg_advisory_xact_lock(7402115)";

/// Takes the writer lock for the rest of the current transaction.
pub(crate) fn serialize_writes(db: &mut Db) -> Result<()> {
    db.batch_execute(WRITE_LOCK)
}

/// The stored row `id` of `entity`, deleted or not.
fn stored(db: &mut Db, entity: &str, id: &str) -> Result<Option<Value>> {
    let e = trame_protocol::entity(entity)?;
    let rows = db.query(
        &format!("select {} from {} where id = $1", e.cols.join(","), e.name),
        &[json!(id)],
    )?;
    Ok(rows.into_iter().next())
}

/// `updated_at` held to at most the hub clock plus the allowance: a future stamp would pin the row.
fn capped(value: &Value) -> Value {
    let mut value = value.clone();
    let cap = chrono::Utc::now() + chrono::Duration::seconds(CLOCK_ALLOWANCE_SECS);
    let ahead = value["updated_at"]
        .as_str()
        .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
        .is_some_and(|t| t > cap);
    if ahead {
        value["updated_at"] = json!(cap.to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
    }
    value
}

fn change(rev: i64, entity: &str, id: &str, value: &Value) -> Value {
    json!({"rev": rev, "entity": entity, "id": id, "value": value})
}

/// JS `String.prototype.slice(0, n)` on UTF-16 code units.
pub(crate) fn utf16_prefix(text: &str, n: usize) -> String {
    String::from_utf16_lossy(&text.encode_utf16().take(n).collect::<Vec<_>>())
}

// A node that hasn't pulled a project yet re-creates it by title: keep the earliest one seen.
fn merge_duplicate_projects(db: &mut Db) -> Result<()> {
    let dups = db.query(
        "with dup as (
           select p.id, p.title,
                  (select min(rev) from change_log c
                    where c.entity='pages' and c.row_id=p.id) as first_rev
             from pages p
            where p.kind='project' and not p.deleted and p.title <> ''
              and exists (select 1 from pages q
                           where q.kind='project' and not q.deleted
                             and q.title=p.title and q.id <> p.id)
         )
         select id, title from dup
          order by title, (first_rev is not null), first_rev, id",
        &[],
    )?;
    let mut winner = HashMap::new();
    for d in dups {
        let (id, title) = (js_string(&d["id"]), js_string(&d["title"]));
        let Some(w) = winner.get(&title).cloned() else {
            winner.insert(title, id);
            continue;
        };
        // origin 'hub': replicas apply the change but never push it back
        for (table, col) in [
            ("pages", "client_id"),
            ("pages", "parent_id"),
            ("sessions", "client_id"),
            ("reports", "client_id"),
        ] {
            db.query(
                &format!(
                    "update {table} set {col}=$1, updated_at=now(), origin='hub' where {col}=$2 and not deleted"
                ),
                &[json!(w), json!(id)],
            )?;
        }
        db.query(
            "update pages set deleted=true, updated_at=now(), origin='hub' where id=$1",
            &[json!(id)],
        )?;
    }
    Ok(())
}

fn apply_one(db: &mut Db, m: &Mutation, value: &Value) -> Result<()> {
    if m.delete {
        let at = value.get("updated_at").map_or_else(
            || chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            js_string,
        );
        db.query(&lww_soft_delete(&m.entity)?, &[json!(m.id), json!(at)])?;
    } else {
        let row = value.as_object().cloned().unwrap_or_default();
        let (sql, params) = lww_upsert(&m.entity, &row)?;
        db.query(&sql, &params)?;
    }
    Ok(())
}

#[expect(clippy::print_stderr, reason = "stderr is the container log")]
fn apply(
    db: &mut Db,
    mutations: &[Mutation],
    caller: &Caller,
    access: &Access,
) -> Result<(Vec<String>, Vec<Value>)> {
    let mut acks = Vec::new();
    let mut rejected = Vec::new();
    if mutations.is_empty() {
        return Ok((acks, rejected));
    }
    db.transaction(|db| {
        serialize_writes(db)?;
        db.query(
            "select set_config('trame.source','api',true), set_config('trame.actor',$1,true)",
            &[json!(caller.user.as_deref().unwrap_or(""))],
        )?;
        for m in mutations {
            // authorized against the stored row, not only the one sent
            let current = if access.is_some() {
                stored(db, &m.entity, &m.id)?
            } else {
                None
            };
            let value = capped(&m.value);
            let incoming = (!m.delete).then_some(&value);
            if !acl::may_write(access, &caller.node, &m.entity, current.as_ref(), incoming) {
                rejected.push(json!({"mutationId": m.key, "reason": "forbidden"}));
                continue;
            }
            // one savepoint per mutation: an error rejects only that one
            db.batch_execute("savepoint m")?;
            match apply_one(db, m, &value) {
                Ok(()) => {
                    db.batch_execute("release savepoint m")?;
                    // an LWW no-op still acks: the queue must drain
                    acks.push(m.key.clone());
                }
                Err(e) => {
                    db.batch_execute("rollback to savepoint m")?;
                    rejected.push(
                        json!({"mutationId": m.key, "reason": utf16_prefix(&e.to_string(), 300)}),
                    );
                }
            }
        }
        if mutations
            .iter()
            .any(|m| m.entity == "pages" && m.value["kind"] == "project")
        {
            db.batch_execute("savepoint merge")?;
            match merge_duplicate_projects(db) {
                Ok(()) => db.batch_execute("release savepoint merge")?,
                Err(e) => {
                    db.batch_execute("rollback to savepoint merge")?;
                    eprintln!("project dedupe failed: {e:#}");
                }
            }
        }
        Ok(())
    })?;
    Ok((acks, rejected))
}

/// Every visible row of every entity, tombstones included, at the log head read beforehand.
fn snapshot(db: &mut Db, access: &Access) -> Result<(Vec<Value>, i64)> {
    let cursor = head(db)?;
    let mut changes = Vec::new();
    for e in &registry().entities {
        let rows = db.query(&format!("select {} from {}", e.cols.join(","), e.name), &[])?;
        for row in rows {
            if acl::visible(access, &e.name, &row) {
                let id = js_string(&row["id"]);
                changes.push(change(cursor, &e.name, &id, &row));
            }
        }
    }
    Ok((changes, cursor))
}

fn pull_since(
    db: &mut Db,
    cursor: i64,
    limit: i64,
    access: &Access,
) -> Result<(Vec<Value>, i64, bool)> {
    // coalesce repeats within the window to the latest rev per row
    let mut log = db.query(
        "select entity, row_id, max(rev)::bigint as rev
           from change_log where rev > $1
          group by entity, row_id
          order by max(rev)
          limit $2",
        // one more than asked tells whether there is a next page: a client refuses an empty one
        &[json!(cursor), json!(limit + 1)],
    )?;
    let asked = usize::try_from(limit)?;
    let more = log.len() > asked;
    log.truncate(asked);
    let Some(last) = log.last() else {
        return Ok((Vec::new(), cursor, false));
    };
    let next = last["rev"].as_i64().unwrap_or(cursor);
    let known: HashSet<_> = registry()
        .entities
        .iter()
        .map(|e| e.name.as_str())
        .collect();
    let mut by_entity: Vec<(String, Vec<String>)> = Vec::new();
    for l in &log {
        let entity = js_string(&l["entity"]);
        if !known.contains(entity.as_str()) {
            continue;
        }
        let id = js_string(&l["row_id"]);
        match by_entity.iter_mut().find(|(e, _)| *e == entity) {
            Some((_, ids)) => ids.push(id),
            None => by_entity.push((entity, vec![id])),
        }
    }
    let mut hydrated: HashMap<String, HashMap<String, Value>> = HashMap::new();
    for (entity, ids) in by_entity {
        let e = trame_protocol::entity(&entity)?;
        let rows = db.query(
            &format!(
                "select {} from {} where id = any($1::uuid[])",
                e.cols.join(","),
                e.name
            ),
            &[json!(ids)],
        )?;
        hydrated.insert(
            entity,
            rows.into_iter().map(|r| (js_string(&r["id"]), r)).collect(),
        );
    }
    let mut changes = Vec::new();
    for l in &log {
        let entity = js_string(&l["entity"]);
        if !known.contains(entity.as_str()) {
            continue;
        }
        let id = js_string(&l["row_id"]);
        let value = hydrated
            .get(&entity)
            .and_then(|rows| rows.get(&id))
            .cloned()
            .unwrap_or(Value::Null);
        // guests skip rows outside their grants; hard-delete tombstones pass
        if !value.is_null() && !acl::visible(access, &entity, &value) {
            continue;
        }
        changes.push(change(
            l["rev"].as_i64().unwrap_or(next),
            &entity,
            &id,
            &value,
        ));
    }
    // this guest's grants back-fill older rows; its revokes tombstone the subtree
    if let Some(guest) = access {
        let mut granted = false;
        let mut revoked = Vec::new();
        for share in hydrated
            .get("page_shares")
            .into_iter()
            .flat_map(HashMap::values)
        {
            if share["user_id"].as_str() != Some(guest.user.as_str()) {
                continue;
            }
            if trame_core::truthy(&share["deleted"]) {
                revoked.push(js_string(&share["page_id"]));
            } else {
                granted = true;
            }
        }
        if granted {
            let (full, _) = snapshot(db, access)?;
            changes.extend(full.into_iter().map(|mut c| {
                c["rev"] = json!(next);
                c
            }));
        }
        for root in revoked {
            for row in acl::subtree(db, &root)? {
                if !row.still_visible(guest) {
                    changes.push(change(next, row.entity, &row.id, &Value::Null));
                }
            }
        }
    }
    // referenced tables first: a replica's FKs reject a child whose parent comes later
    changes.sort_by_key(|c| order(c["entity"].as_str().unwrap_or("")));
    Ok((changes, next, more))
}

/// One `/sync` exchange: push the caller's mutations, then pull from its cursor.
pub(crate) fn handle(db: &mut Db, caller: &Caller, req: &Request) -> Result<Value> {
    let mut access = acl::load(db, caller.user.as_deref())?;
    let (acks, rejected) = apply(db, &req.mutations, caller, &access)?;
    // a member may have pushed shares just now
    if access.is_some() && !req.mutations.is_empty() {
        access = acl::load(db, caller.user.as_deref())?;
    }
    let limit = req.limit.unwrap_or(DEFAULT_LIMIT).min(MAX_LIMIT);
    let (changes, next, more) = match req.cursor {
        None => {
            let (changes, cursor) = snapshot(db, &access)?;
            (changes, cursor, false)
        }
        Some(cursor) => pull_since(db, cursor, limit, &access)?,
    };
    Ok(json!({
        "acknowledgements": acks,
        "rejectedMutations": rejected,
        "changes": changes,
        "nextCursor": next,
        "hasMore": more,
    }))
}

#[cfg(test)]
mod tests {
    use crate::{
        auth,
        testing::{MEMBER, TestPg, auth as headers, refs},
    };
    use axum::Router;
    use serde_json::{Value, json};

    const P1: &str = "00000000-0000-4000-8000-0000000000a1";

    fn sync(t: &TestPg, api: &Router, token: &str, body: &Value) -> Value {
        let (status, reply, _) = t.call(api, "POST", "/sync", &refs(&headers(token)), Some(body));
        assert_eq!(status, 200, "{reply}");
        reply
    }

    fn page(id: &str, title: &str, at: &str, owner: &str, extra: &Value) -> Value {
        let mut value = json!({
            "id": id, "parent_id": null, "kind": "page", "title": title, "icon": null, "brief": "",
            "tags": [], "client_id": null, "status": "open", "content": [], "color": null,
            "sort_key": "a0", "owner_id": owner, "origin": "api-test", "updated_at": at, "deleted": false,
        });
        for (k, v) in extra.as_object().into_iter().flatten() {
            value[k] = v.clone();
        }
        json!({"mutationId": format!("test:pages:{id}:{title}:{at}"), "entity": "pages", "id": id, "op": "upsert", "value": value})
    }

    fn ids(reply: &Value, entity: &str) -> Vec<String> {
        let mut ids: Vec<_> = reply["changes"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|c| c["entity"] == entity && !c["value"].is_null())
            .map(|c| c["id"].as_str().unwrap().to_owned())
            .collect();
        ids.sort();
        ids
    }

    #[test]
    fn a_pull_ends_with_its_last_page() {
        let t = TestPg::new();
        let mut client = t.client();
        let token = auth::mint(&mut client, "api-test", Some(MEMBER)).unwrap();
        let (api, _) = t.routers();
        let pages: Vec<_> = (1..=4)
            .map(|n| {
                let id = format!("00000000-0000-4000-8000-0000000000b{n}");
                page(&id, "Page", "2026-07-01T00:00:00Z", MEMBER, &json!({}))
            })
            .collect();
        let start = sync(&t, &api, &token, &json!({"cursor": null, "mutations": []}));
        let start = &start["nextCursor"];
        sync(
            &t,
            &api,
            &token,
            &json!({"cursor": start, "mutations": pages}),
        );
        // 4 rows: exact multiples of 1, 2 and 4 must not promise an empty page
        for limit in 1..=5 {
            let (mut cursor, mut seen) = (start.clone(), Vec::new());
            loop {
                let body = json!({"cursor": cursor, "mutations": [], "limit": limit});
                let reply = sync(&t, &api, &token, &body);
                let got = ids(&reply, "pages");
                assert!(!got.is_empty(), "limit {limit}: an empty page");
                seen.extend(got);
                cursor = reply["nextCursor"].clone();
                if reply["hasMore"] != true {
                    break;
                }
            }
            seen.sort();
            assert_eq!(seen.len(), 4, "limit {limit}: {seen:?}");
            seen.dedup();
            assert_eq!(seen.len(), 4, "limit {limit}: a row came twice");
        }
    }

    #[test]
    fn sync_rejects_bad_callers_and_bodies() {
        let t = TestPg::new();
        let mut client = t.client();
        let token = auth::mint(&mut client, "api-test", Some(MEMBER)).unwrap();
        let (api, _) = t.routers();
        let snapshot = json!({"cursor": null, "mutations": []});
        let mut old = headers(&token);
        old[1].1 = "99".into();
        for (headers, body, status, error) in [
            (
                headers("nope"),
                snapshot.clone(),
                401,
                "invalid or missing token",
            ),
            (
                old,
                snapshot.clone(),
                400,
                "protocol mismatch: server speaks",
            ),
            (
                headers(&token),
                json!({"mutations": []}),
                400,
                "invalid sync request: Invalid input: expected number, received undefined",
            ),
            (
                headers(&token),
                json!("{\"cursor\":"),
                400,
                "invalid sync request: Invalid input: expected object, received null",
            ),
            (
                headers(&token),
                json!({"cursor": 0, "mutations": [{"mutationId": "m", "entity": "pages", "id": P1, "op": "upsert", "value": {"id": P1}}]}),
                400,
                "invalid sync request: value must carry the LWW envelope (id/updated_at/origin/deleted)",
            ),
            (
                headers(&token),
                json!({"cursor": 0, "mutations": [{"mutationId": "m", "entity": "pages", "id": "nope", "op": "upsert", "value": {}}]}),
                400,
                "invalid sync request: Invalid UUID",
            ),
            (
                headers(&token),
                json!({"cursor": 0, "mutations": [], "limit": 5000}),
                400,
                "invalid sync request: Too big: expected number to be <=2000",
            ),
        ] {
            let (got, reply, _) = t.call(&api, "POST", "/sync", &refs(&headers), Some(&body));
            assert_eq!(got, status, "{reply}");
            assert!(
                reply["error"].as_str().unwrap().starts_with(error),
                "{reply}"
            );
        }
    }

    #[test]
    fn sync_pushes_with_lww_and_pulls_changes() {
        let t = TestPg::new();
        let mut client = t.client();
        let token = auth::mint(&mut client, "api-test", Some(MEMBER)).unwrap();
        let (api, _) = t.routers();

        let full = sync(&t, &api, &token, &json!({"cursor": null, "mutations": []}));
        assert!(!ids(&full, "statuses").is_empty() && !ids(&full, "users").is_empty());
        assert_eq!(full["hasMore"], false);
        assert!(full["nextCursor"].is_i64());

        // an older updated_at loses the value but is still acknowledged
        for (title, at) in [
            ("v1", "2026-07-16T10:00:00Z"),
            ("stale", "2026-07-16T09:00:00Z"),
        ] {
            let reply = sync(
                &t,
                &api,
                &token,
                &json!({"cursor": null, "mutations": [page(P1, title, at, MEMBER, &json!({}))]}),
            );
            assert_eq!(reply["acknowledgements"].as_array().unwrap().len(), 1);
        }
        let row = client
            .query_one("select p.title, l.actor::text, l.source from pages p join change_log l on l.row_id = p.id where p.id = $1::text::uuid order by l.rev desc limit 1", &[&P1])
            .unwrap();
        assert_eq!(
            (
                row.get::<_, String>(0),
                row.get::<_, String>(1),
                row.get::<_, String>(2)
            ),
            ("v1".into(), MEMBER.into(), "api".into())
        );

        // a bad mutation is rejected alone; the rest of the batch lands
        let survivor = "00000000-0000-4000-8000-0000000000a2";
        let bad = json!({"mutationId": "test:bad", "entity": "session_events", "id": "00000000-0000-4000-8000-0000000000b1", "op": "upsert", "value": {
            "id": "00000000-0000-4000-8000-0000000000b1", "session_id": "00000000-0000-4000-8000-0000000000ff",
            "at": "2026-07-16T10:00:00Z", "summary": "x", "kind": "log", "origin": "api-test",
            "updated_at": "2026-07-16T10:00:00Z", "deleted": false,
        }});
        let good = page(
            survivor,
            "survives",
            "2026-07-16T10:00:00Z",
            MEMBER,
            &json!({}),
        );
        let reply = sync(
            &t,
            &api,
            &token,
            &json!({"cursor": null, "mutations": [bad, good]}),
        );
        assert_eq!(reply["acknowledgements"], json!([good["mutationId"]]));
        assert_eq!(reply["rejectedMutations"][0]["mutationId"], "test:bad");
        assert!(
            reply["rejectedMutations"][0]["reason"]
                .as_str()
                .unwrap()
                .contains("foreign key")
        );

        // two edits to one row coalesce; a hard delete pulls as a tombstone
        let cursor = full["nextCursor"].as_i64().unwrap();
        let cursor = sync(
            &t,
            &api,
            &token,
            &json!({"cursor": cursor, "mutations": []}),
        )["nextCursor"]
            .as_i64()
            .unwrap();
        let ext = "00000000-0000-4000-8000-0000000000a3";
        client
            .batch_execute(&format!(
                "insert into pages (id, title, origin, owner_id) values ('{ext}', 'ext', 'other', '{MEMBER}');
                 update pages set title='ext2', updated_at=now() where id='{ext}';
                 delete from pages where id='{P1}';"
            ))
            .unwrap();
        let reply = sync(
            &t,
            &api,
            &token,
            &json!({"cursor": cursor, "mutations": []}),
        );
        let changes = reply["changes"].as_array().unwrap();
        let ext_changes: Vec<_> = changes.iter().filter(|c| c["id"] == ext).collect();
        assert_eq!(ext_changes.len(), 1);
        assert_eq!(ext_changes[0]["value"]["title"], "ext2");
        assert_eq!(
            changes.iter().find(|c| c["id"] == P1).unwrap()["value"],
            Value::Null
        );
        assert!(reply["nextCursor"].as_i64().unwrap() > cursor);
        let idle = sync(
            &t,
            &api,
            &token,
            &json!({"cursor": reply["nextCursor"], "mutations": []}),
        );
        assert_eq!(idle["changes"], json!([]));
    }

    #[test]
    fn a_same_title_project_merges_into_the_incumbent() {
        let t = TestPg::new();
        let mut client = t.client();
        let token = auth::mint(&mut client, "api-test", Some(MEMBER)).unwrap();
        let (api, _) = t.routers();
        let (old, dup, story_id, session) = (
            "00000000-0000-4000-8000-0000000000c1",
            "00000000-0000-4000-8000-0000000000c2",
            "00000000-0000-4000-8000-0000000000c3",
            "00000000-0000-4000-8000-0000000000c4",
        );
        let project =
            |id: &str, at: &str| page(id, "Obitrain", at, MEMBER, &json!({"kind": "project"}));
        sync(
            &t,
            &api,
            &token,
            &json!({"cursor": null, "mutations": [project(old, "2026-07-17T10:00:00Z")]}),
        );
        let story = page(
            story_id,
            "RN upgrade",
            "2026-07-17T11:00:00Z",
            MEMBER,
            &json!({"kind": "story", "client_id": dup, "parent_id": dup}),
        );
        let card = json!({"mutationId": "test:sessions", "entity": "sessions", "id": session, "op": "upsert", "value": {
            "id": session, "title": "s1", "status": "active", "client_id": dup, "page_id": story_id,
            "tags": ["priority-p1", "infra"], "summary": "", "last_touched": "2026-07-17T11:00:00Z",
            "origin": "mac-test", "updated_at": "2026-07-17T11:00:00Z", "deleted": false,
        }});
        let reply = sync(
            &t,
            &api,
            &token,
            &json!({"cursor": null, "mutations": [project(dup, "2026-07-17T11:00:00Z"), story, card]}),
        );
        assert_eq!(reply["rejectedMutations"], json!([]));
        let mut row = |sql: &str| client.query_one(sql, &[]).unwrap();
        let gone = row(&format!(
            "select deleted, origin from pages where id='{dup}'"
        ));
        assert_eq!(
            (gone.get::<_, bool>(0), gone.get::<_, String>(1)),
            (true, "hub".into())
        );
        let moved = row(&format!(
            "select client_id::text, parent_id::text from pages where id='{story_id}'"
        ));
        assert_eq!(
            (moved.get::<_, String>(0), moved.get::<_, String>(1)),
            (old.into(), old.into())
        );
        let tags = row(&format!(
            "select client_id::text, tags::text from sessions where id='{session}'"
        ));
        assert_eq!(tags.get::<_, String>(0), old);
        assert_eq!(tags.get::<_, String>(1), r#"["priority-p1", "infra"]"#);
        let full = sync(&t, &api, &token, &json!({"cursor": null, "mutations": []}));
        let pulled = full["changes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["id"] == session)
            .unwrap();
        assert_eq!(pulled["value"]["tags"], json!(["priority-p1", "infra"]));
    }

    #[test]
    fn guests_see_and_write_only_their_shares() {
        let t = TestPg::new();
        let mut client = t.client();
        let (api, _) = t.routers();
        let member = auth::mint(&mut client, "member-dev", Some(MEMBER)).unwrap();
        let (guest_id, guest) = auth::invite(&mut client, "Guest", "guest-dev").unwrap();
        let (shared, sub, private, database) = (
            "00000000-0000-4000-8000-0000000000d1",
            "00000000-0000-4000-8000-0000000000d2",
            "00000000-0000-4000-8000-0000000000d3",
            "00000000-0000-4000-8000-0000000000d4",
        );
        client
            .batch_execute(&format!(
                "insert into pages (id, title, origin, owner_id) values
                   ('{shared}', 'shared root', 'm', '{MEMBER}'), ('{sub}', 'shared sub', 'm', '{MEMBER}'),
                   ('{private}', 'private', 'm', '{MEMBER}');
                 update pages set parent_id='{shared}' where id='{sub}';
                 insert into udb_databases (id, name, page_id, origin) values ('{database}', 'tasks', '{sub}', 'm');
                 insert into project_repos (project_id, name, remote, origin) values
                   ('{shared}', 'web', 'github.com/acme/web', 'm'), ('{private}', 'secret', 'github.com/acme/secret', 'm');
                 insert into page_comments (page_id, block_id, body, author_id, origin)
                   values ('{shared}', 'b1', 'root note', '{MEMBER}', 'm');
                 insert into user_project_agents (id, user_id, project_id, provider, origin) values
                   ('5d41402a-bc4b-ea76-39d9-11c5d3a7c0f1', '{guest_id}', '{private}', 'codex', 'g'),
                   ('00000000-0000-4000-8000-0000000000f2', '{MEMBER}', '{private}', 'claude', 'm');"
            ))
            .unwrap();
        let snapshot = json!({"cursor": null, "mutations": []});
        let now = || chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);

        // unshared: profiles, its own device and its own agent picks only (their ids are md5, with no UUID version)
        let r = sync(&t, &api, &guest, &snapshot);
        let mut entities: Vec<_> = r["changes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["entity"].as_str().unwrap())
            .collect();
        entities.dedup();
        assert_eq!(entities, ["users", "devices", "user_project_agents"]);
        assert_eq!(
            ids(&r, "user_project_agents"),
            ["5d41402a-bc4b-ea76-39d9-11c5d3a7c0f1"]
        );

        // a share exposes exactly the subtree and its attached database
        client
            .execute(&format!("insert into page_shares (page_id, user_id, role, origin) values ('{shared}', '{guest_id}', 'editor', 'm')"), &[])
            .unwrap();
        let r = sync(&t, &api, &guest, &snapshot);
        assert_eq!(ids(&r, "pages"), [shared, sub]);
        assert_eq!(ids(&r, "udb_databases"), [database]);
        assert_eq!(ids(&r, "page_comments").len(), 1);
        assert_eq!(ids(&r, "project_repos").len(), 1);
        assert_eq!(ids(&r, "sessions"), Vec::<String>::new());

        // an editor writes inside the subtree only; shares and spoofed authors are refused
        let comment = |id: &str, author: &str| {
            json!({"mutationId": format!("g:comment:{id}"), "entity": "page_comments", "id": id, "op": "upsert", "value": {
                "id": id, "page_id": sub, "block_id": "b1", "anchor": "", "body": "guest was here", "author": "Guest",
                "author_avatar": "", "author_id": author, "resolved": false, "origin": "guest-dev", "updated_at": now(), "deleted": false,
            }})
        };
        let agent = |id: &str, user: &str| {
            json!({"mutationId": format!("g:agent:{id}"), "entity": "user_project_agents", "id": id, "op": "upsert", "value": {
                "id": id, "user_id": user, "project_id": private, "provider": "pi", "account": "",
                "origin": "guest-dev", "updated_at": now(), "deleted": false,
            }})
        };
        let grab = json!({"mutationId": "g:share", "entity": "page_shares", "id": "00000000-0000-4000-8000-0000000000e1", "op": "upsert", "value": {
            "id": "00000000-0000-4000-8000-0000000000e1", "page_id": private, "user_id": guest_id, "role": "editor",
            "origin": "guest-dev", "updated_at": now(), "deleted": false,
        }});
        let r = sync(
            &t,
            &api,
            &guest,
            &json!({"cursor": null, "mutations": [
                page("00000000-0000-4000-8000-0000000000d5", "guest sub", &now(), &guest_id, &json!({"parent_id": sub})),
                comment("00000000-0000-4000-8000-0000000000c1", &guest_id),
                page("00000000-0000-4000-8000-0000000000d6", "escape", &now(), MEMBER, &json!({"parent_id": private})),
                grab,
                comment("00000000-0000-4000-8000-0000000000c2", MEMBER),
                agent("5d41402a-bc4b-ea76-39d9-11c5d3a7c0f1", &guest_id),
                agent("00000000-0000-4000-8000-0000000000f2", MEMBER),
            ]}),
        );
        assert_eq!(r["acknowledgements"].as_array().unwrap().len(), 3);
        let reasons: Vec<_> = r["rejectedMutations"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["reason"].clone())
            .collect();
        assert_eq!(reasons, vec![json!("forbidden"); 4]);

        // a viewer reads but cannot write
        client
            .execute(&format!("update page_shares set role='viewer', updated_at=now() where page_id='{shared}'"), &[])
            .unwrap();
        let r = sync(
            &t,
            &api,
            &guest,
            &json!({"cursor": null, "mutations": [
                page("00000000-0000-4000-8000-0000000000d7", "nope", &now(), MEMBER, &json!({"parent_id": sub})),
            ]}),
        );
        assert_eq!(r["rejectedMutations"].as_array().unwrap().len(), 1);
        assert!(ids(&r, "pages").contains(&shared.to_owned()));

        // a grant past the cursor back-fills older rows; its revoke tombstones them, sparing overlaps
        let cursor = sync(&t, &api, &guest, &snapshot)["nextCursor"].clone();
        client
            .execute(&format!("insert into page_shares (page_id, user_id, role, origin) values ('{private}', '{guest_id}', 'viewer', 'm')"), &[])
            .unwrap();
        let r = sync(
            &t,
            &api,
            &guest,
            &json!({"cursor": cursor, "mutations": []}),
        );
        assert!(ids(&r, "pages").contains(&private.to_owned()));
        let cursor = r["nextCursor"].clone();
        client
            .execute(&format!("update page_shares set deleted=true, updated_at=now() where page_id='{private}'"), &[])
            .unwrap();
        let r = sync(
            &t,
            &api,
            &guest,
            &json!({"cursor": cursor, "mutations": []}),
        );
        let tombs: Vec<_> = r["changes"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|c| c["value"].is_null())
            .map(|c| c["id"].clone())
            .collect();
        assert!(tombs.contains(&json!(private)) && !tombs.contains(&json!(shared)));
        let m = sync(&t, &api, &member, &snapshot);
        assert!(ids(&m, "pages").contains(&private.to_owned()));

        // a deleted guest keeps no access, unlike the Bun hub
        client
            .execute(
                &format!("update users set deleted=true where id='{guest_id}'"),
                &[],
            )
            .unwrap();
        let r = sync(&t, &api, &guest, &snapshot);
        assert!(ids(&r, "pages").is_empty() && ids(&r, "page_comments").is_empty());
    }

    #[test]
    fn guests_cannot_escalate_take_over_or_hijack() {
        let t = TestPg::new();
        let mut client = t.client();
        let (api, _) = t.routers();
        let (guest_id, guest) = auth::invite(&mut client, "Guest", "guest-dev").unwrap();
        let (shared, sub, private, theirs) = (
            "00000000-0000-4000-8000-0000000000b1",
            "00000000-0000-4000-8000-0000000000b2",
            "00000000-0000-4000-8000-0000000000b3",
            "00000000-0000-4000-8000-0000000000b4",
        );
        client
            .batch_execute(&format!(
                "insert into pages (id, title, origin, owner_id) values
                   ('{shared}', 'shared', 'm', '{MEMBER}'), ('{sub}', 'sub', 'm', '{MEMBER}'),
                   ('{private}', 'private', 'm', '{MEMBER}');
                 update pages set parent_id='{shared}' where id='{sub}';
                 insert into page_shares (page_id, user_id, role, origin) values ('{shared}', '{guest_id}', 'editor', 'm');
                 insert into page_comments (id, page_id, block_id, body, author_id, origin)
                   values ('{theirs}', '{private}', 'b1', 'private note', '{MEMBER}', 'm');"
            ))
            .unwrap();
        let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let me = |extra: &Value| {
            let mut v = json!({"id": guest_id, "name": "Guest", "avatar": "", "role": "guest",
                "origin": "guest-dev", "updated_at": now, "deleted": false});
            for (k, x) in extra.as_object().into_iter().flatten() {
                v[k] = x.clone();
            }
            json!({"mutationId": format!("g:me:{extra}"), "entity": "users", "id": guest_id, "op": "upsert", "value": v})
        };
        let device = |node: &str| {
            let id = "00000000-0000-4000-8000-0000000000b5";
            json!({"mutationId": format!("g:device:{node}"), "entity": "devices", "id": id, "op": "upsert", "value": {
                "id": id, "node_id": node, "user_id": guest_id, "origin": "guest-dev", "updated_at": now, "deleted": false,
            }})
        };
        let r = sync(
            &t,
            &api,
            &guest,
            &json!({"cursor": null, "mutations": [
                me(&json!({"role": "member"})),
                me(&json!({"deleted": true})),
                // takeover of a stored page by sending an editable parent and itself as owner
                page(private, "taken", &now, &guest_id, &json!({"parent_id": shared})),
                page(sub, "owned", &now, &guest_id, &json!({"parent_id": shared})),
                page(sub, "moved", &now, MEMBER, &json!({"parent_id": private})),
                {"mutationId": "g:delete", "entity": "pages", "id": private, "op": "delete",
                 "value": {"updated_at": now, "parent_id": shared, "owner_id": guest_id}},
                {"mutationId": "g:comment", "entity": "page_comments", "id": theirs, "op": "upsert", "value": {
                    "id": theirs, "page_id": sub, "block_id": "b1", "anchor": "", "body": "mine now", "author": "Guest",
                    "author_avatar": "", "author_id": guest_id, "resolved": false, "origin": "guest-dev",
                    "updated_at": now, "deleted": false}},
                device("member-dev"),
                // allowed: its profile name, its own node, an edit with a far-future clock
                me(&json!({"name": "Renamed"})),
                device("guest-dev"),
                page(sub, "future", "2100-01-01T00:00:00.000Z", MEMBER, &json!({"parent_id": shared})),
            ]}),
        );
        let rejected: Vec<_> = r["rejectedMutations"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| {
                (
                    m["mutationId"].as_str().unwrap().to_owned(),
                    m["reason"].clone(),
                )
            })
            .collect();
        assert_eq!(rejected.len(), 8, "{rejected:?}");
        assert!(rejected.iter().all(|(_, reason)| reason == "forbidden"));
        assert_eq!(r["acknowledgements"].as_array().unwrap().len(), 3, "{r}");
        let row = client
            .query_one(
                &format!(
                    "select (select role from users where id='{guest_id}'),
                            (select name from users where id='{guest_id}'),
                            (select owner_id::text || ':' || deleted from pages where id='{private}'),
                            (select owner_id::text || ':' || parent_id from pages where id='{sub}'),
                            (select title from pages where id='{sub}'),
                            (select updated_at < now() + interval '6 minutes' from pages where id='{sub}'),
                            (select page_id::text from page_comments where id='{theirs}')"
                ),
                &[],
            )
            .unwrap();
        assert_eq!(row.get::<_, String>(0), "guest");
        assert_eq!(row.get::<_, String>(1), "Renamed");
        assert_eq!(row.get::<_, String>(2), format!("{MEMBER}:false"));
        assert_eq!(row.get::<_, String>(3), format!("{MEMBER}:{shared}"));
        assert_eq!(row.get::<_, String>(4), "future");
        assert!(row.get::<_, bool>(5));
        assert_eq!(row.get::<_, String>(6), private);
    }

    #[test]
    fn hub_writers_commit_in_rev_order() {
        let t = TestPg::new();
        let mut client = t.client();
        let token = auth::mint(&mut client, "api-test", Some(MEMBER)).unwrap();
        let (api, _) = t.routers();
        // another writer holds the lock with a rev assigned but uncommitted
        let mut tx = client.transaction().unwrap();
        tx.batch_execute(super::WRITE_LOCK).unwrap();
        tx.batch_execute(&format!(
            "insert into pages (id, title, origin) values ('{P1}', 'first', 't')"
        ))
        .unwrap();
        let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let second = "00000000-0000-4000-8000-0000000000a2";
        std::thread::scope(|scope| {
            let push = scope.spawn(|| {
                sync(&t, &api, &token, &json!({"cursor": null, "mutations": [page(second, "second", &now, MEMBER, &json!({}))]}))
            });
            std::thread::sleep(std::time::Duration::from_millis(400));
            assert!(
                !push.is_finished(),
                "a second writer must wait for the first to commit"
            );
            tx.commit().unwrap();
            assert_eq!(
                push.join().unwrap()["acknowledgements"]
                    .as_array()
                    .unwrap()
                    .len(),
                1
            );
        });
        let revs: Vec<String> = client
            .query(
                "select row_id::text from change_log where entity='pages' order by rev",
                &[],
            )
            .unwrap()
            .iter()
            .map(|r| r.get(0))
            .collect();
        assert_eq!(revs, [P1, second]);
    }
}
