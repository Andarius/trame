// `Db` as a session on Trame's host socket: one connection is one `Db`, one frame one call.
// `exclusive` holds Trame's database gate across calls; a closed connection rolls back and frees it.
use crate::{ENV_HOST, Write, read_frame, write_frame};
use anyhow::{Context, Result, bail};
use serde_json::{Value, json};
use std::{
    os::unix::net::UnixStream,
    path::{Path, PathBuf},
};

pub struct Db(UnixStream);

pub(crate) fn call_on(io: &mut UnixStream, op: &str, args: &Value) -> Result<Value> {
    write_frame(io, &json!([op, args]))?;
    match read_frame(io)?.context("Trame closed the database session")? {
        Value::Object(mut reply) => match reply.remove("ok") {
            Some(value) => Ok(value),
            None => bail!("{}", reply["err"].as_str().unwrap_or("database error")),
        },
        _ => bail!("bad reply from Trame"),
    }
}

impl Db {
    /// Same arguments as in Trame, which has its own; the session opens on the host socket.
    pub fn connect(_socket: &Path, _origin: &str, _settings: Option<PathBuf>) -> Result<Self> {
        let host = std::env::var_os(ENV_HOST).context("not started by Trame")?;
        Ok(Self(
            UnixStream::connect(host).context("Trame's host socket")?,
        ))
    }

    fn call(&mut self, op: &str, args: &Value) -> Result<Value> {
        call_on(&mut self.0, op, args)
    }

    pub fn query(&mut self, sql: &str, params: &[Value]) -> Result<Vec<Value>> {
        rows(self.call("query", &json!([sql, params]))?)
    }

    /// Keeps Trame's own operations out for all of `work`; between two calls, 10 s at most.
    pub fn exclusive<T>(&mut self, work: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        self.held("exclusive", work)
    }
    /// Runs `work` in one transaction: an error rolls back everything it wrote.
    pub fn transaction<T>(&mut self, work: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        self.held("transaction", work)
    }
    /// Runs `work` in a transaction that always rolls back.
    pub fn rehearse<T>(&mut self, work: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        self.held("rehearse", work)
    }

    // nesting is Trame's business: it nests its own `Db` calls the same way
    fn held<T>(&mut self, kind: &str, work: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        self.call(kind, &Value::Null)?;
        let out = work(self);
        let ended = self.call("end", &json!(out.is_ok()));
        let value = out?;
        ended?;
        Ok(value)
    }
}

fn rows(value: Value) -> Result<Vec<Value>> {
    match value {
        Value::Array(rows) => Ok(rows),
        other => bail!("expected a list from Trame, got {other}"),
    }
}

pub fn apply(db: &mut Db, plan: &[Write]) -> Result<Vec<Value>> {
    rows(db.call("apply", &serde_json::to_value(plan)?)?)
}
pub fn get_page(db: &mut Db, id: &str) -> Result<Value> {
    db.call("get_page", &json!([id]))
}
pub fn create_page(db: &mut Db, fields: &Value) -> Result<Value> {
    db.call("create_page", &json!([fields]))
}
pub fn update_page(db: &mut Db, id: &str, patch: &Value) -> Result<()> {
    db.call("update_page", &json!([id, patch])).map(drop)
}
pub fn delete_page(db: &mut Db, id: &str) -> Result<()> {
    db.call("delete_page", &json!([id])).map(drop)
}
pub fn project_above(db: &mut Db, id: &Value) -> Result<Value> {
    db.call("project_above", &json!([id]))
}
pub fn upsert_session(db: &mut Db, card: &Value, note: Option<&mut String>) -> Result<Value> {
    let mut reply = db.call("upsert_session", &json!([card]))?;
    if let (Some(note), Some(text)) = (note, reply["note"].as_str()) {
        text.clone_into(note);
    }
    Ok(reply["card"].take())
}
pub fn set_session_status(db: &mut Db, id: &str, status: &Value) -> Result<()> {
    db.call("set_session_status", &json!([id, status]))
        .map(drop)
}
pub fn ensure_specs_page(db: &mut Db, id: &str) -> Result<Value> {
    db.call("ensure_specs_page", &json!([id]))
}
pub fn ensure_tag(db: &mut Db, label: &str, color: Option<&Value>) -> Result<Value> {
    db.call("ensure_tag", &json!([label, color]))
}
pub fn add_session_event(
    db: &mut Db,
    id: &str,
    summary: &str,
    kind: &str,
    body: &Value,
) -> Result<()> {
    db.call("add_session_event", &json!([id, summary, kind, body]))
        .map(drop)
}
/// A user database as `(status, {properties, rows, …})`; 404 once it is gone.
pub fn read_database(db: &mut Db, id: &str) -> Result<(u16, Value)> {
    Ok(serde_json::from_value(
        db.call("read_database", &json!([id]))?,
    )?)
}
