// Trame's end of a plugin's database session: one connection, one thread, one `Db`.
use crate::{
    db::Db,
    pages,
    plugins::api::{self, Native},
    sessions,
};
use anyhow::{Context, Result, anyhow, bail, ensure};
use serde_json::{Value, json};
use std::{
    os::unix::net::UnixStream,
    time::{Duration, Instant},
};
use trame_plugin::{Write, read_frame, write_frame};

/// Trame's own work waits while a plugin holds the gate: a silence this long, or a reply not taken, drops it.
const HELD_IDLE: Duration = Duration::from_secs(10);
/// All of one held operation, its nested ones included.
const HELD_MAX: Duration = Duration::from_secs(30);

fn held_idle() -> Duration {
    super::limit("TRAME_PLUGIN_HELD_IDLE_MS", HELD_IDLE)
}

/// Ends a transaction the plugin's closure refused.
#[derive(Debug)]
struct RolledBack;
impl std::fmt::Display for RolledBack {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("rolled back by the plugin")
    }
}
impl std::error::Error for RolledBack {}

fn reply(io: &mut UnixStream, out: Result<Value>) -> Result<()> {
    write_frame(
        io,
        &match out {
            Ok(value) => json!({"ok": value}),
            Err(e) => json!({"err": format!("{e:#}")}),
        },
    )
}

/// Serves one connection of plugin `id` until it closes.
pub(super) fn serve(id: &str, native: &Native, mut io: UnixStream) -> Result<()> {
    io.set_write_timeout(Some(held_idle()))?;
    let mut db = None;
    while let Some(frame) = read_frame(&mut io)? {
        // the settings connection stays open and never needs the database
        if frame[0] == "settings" {
            reply(&mut io, Ok(crate::settings::plugin(&native.settings, id)))?;
            continue;
        }
        if db.is_none() {
            let connected = Db::connect(
                &native.root.join("socket"),
                &native.origin,
                Some(native.settings.clone()),
            );
            match connected {
                Ok(connected) => db = Some(connected),
                Err(e) => {
                    reply(&mut io, Err(e))?;
                    continue;
                }
            }
        }
        if let Some(db) = &mut db {
            step(db, &mut io, &frame, None)?;
        }
    }
    Ok(())
}

/// Runs one frame; `deadline` is that of the held operation around it.
fn step(db: &mut Db, io: &mut UnixStream, frame: &Value, deadline: Option<Instant>) -> Result<()> {
    let op = frame[0].as_str().unwrap_or("");
    if !matches!(op, "exclusive" | "transaction" | "rehearse") {
        let out = call(db, op, &frame[1]);
        return reply(io, out);
    }
    let mut lost = None;
    let mut held = |db: &mut Db| {
        // counted from here, once the gate is ours
        let deadline = deadline
            .unwrap_or_else(|| Instant::now() + super::limit("TRAME_PLUGIN_HELD_MAX_MS", HELD_MAX));
        let committed = reply(io, Ok(Value::Null)).and_then(|()| until_end(db, io, deadline));
        match committed {
            Ok(true) => Ok(()),
            Ok(false) => Err(RolledBack.into()),
            Err(e) => {
                lost = Some(e);
                Err(anyhow!("session lost"))
            }
        }
    };
    let out = match op {
        "exclusive" => db.exclusive(&mut held),
        "transaction" => db.transaction(&mut held),
        _ => db.rehearse(&mut held),
    };
    if let Some(e) = lost {
        return Err(e);
    }
    // answers `end`, or the opening call when the operation never started
    reply(
        io,
        match out {
            Err(e) if !e.is::<RolledBack>() => Err(e),
            _ => Ok(Value::Null),
        },
    )
}

/// Runs the frames of a held operation; `end`'s argument says whether the plugin's closure succeeded.
fn until_end(db: &mut Db, io: &mut UnixStream, deadline: Instant) -> Result<bool> {
    let outer = io.read_timeout()?;
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        ensure!(!left.is_zero(), "held the database for too long");
        io.set_read_timeout(Some(held_idle().min(left)))?;
        let frame = read_frame(io)
            .context("while holding the database")?
            .context("closed while holding the database")?;
        if frame[0] == "end" {
            io.set_read_timeout(outer)?;
            return Ok(frame[1] == true);
        }
        step(db, io, &frame, Some(deadline))?;
    }
}

fn call(db: &mut Db, op: &str, args: &Value) -> Result<Value> {
    let text = |i: usize| {
        args[i]
            .as_str()
            .with_context(|| format!("{op}: argument {i} must be a string"))
    };
    let done = |()| Value::Null;
    Ok(match op {
        "query" => {
            let params = args[1].as_array().map_or(&[][..], Vec::as_slice);
            Value::Array(db.query(text(0)?, params)?)
        }
        "apply" => {
            let plan: Vec<Write> = serde_json::from_value(args.clone()).context("bad plan")?;
            Value::Array(api::apply(db, &plan)?)
        }
        "get_page" => pages::get(db, text(0)?)?,
        "create_page" => pages::create(db, &args[0])?,
        "update_page" => done(pages::update(db, text(0)?, &args[1])?),
        "delete_page" => done(pages::delete(db, text(0)?)?),
        "project_above" => pages::project_above(db, &args[0])?,
        "upsert_session" => {
            let mut note = String::new();
            let card = sessions::upsert(db, &args[0], Some(&mut note))?;
            json!({"card": card, "note": (!note.is_empty()).then_some(note)})
        }
        "set_session_status" => done(sessions::set_status(db, text(0)?, &args[1])?),
        "ensure_specs_page" => sessions::ensure_specs_page(db, text(0)?)?,
        "ensure_tag" => {
            sessions::ensure_tag(db, text(0)?, Some(&args[1]).filter(|c| !c.is_null()))?
        }
        "add_session_event" => done(sessions::add_event(
            db,
            text(0)?,
            text(1)?,
            text(2)?,
            &args[3],
        )?),
        "read_database" => json!(crate::udb::read(db, text(0)?)?),
        _ => bail!("this Trame has no plugin call {op:?}: update it"),
    })
}
