//! Local cron scheduler for bots: 5-field cron expressions evaluated in local time.

use std::{collections::HashMap, time::Duration};

use anyhow::Result;
use chrono::{DateTime, Datelike, Duration as ChronoDuration, Local, Timelike};
use serde_json::{Value, json};

use super::bots::{self, Overrides, Refused};
use crate::{db::Db, routes::Native};

pub(super) const MAX_SCHEDULES: i64 = 16;
pub(super) const MAX_PROMPT: usize = 16 << 10;
const COLUMNS: &str = "id::text as id, bot_id::text as bot_id, name, cron, prompt, coalesce(shared_enabled,enabled) as enabled, last_run_at, last_run_id, last_error";

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Schedule {
    pub id: String,
    pub bot_id: String,
    pub name: String,
    pub cron: String,
    pub prompt: String,
    pub enabled: bool,
    pub last_run_at: Option<String>,
    pub last_run_id: Option<String>,
    pub last_error: Option<String>,
}

impl Schedule {
    fn from_row(r: &Value) -> Option<Self> {
        let text = |k: &str| r[k].as_str().map(str::to_owned);
        Some(Self {
            id: text("id")?,
            bot_id: text("bot_id")?,
            name: text("name")?,
            cron: text("cron")?,
            prompt: text("prompt")?,
            enabled: r["enabled"] == true,
            last_run_at: text("last_run_at"),
            last_run_id: text("last_run_id"),
            last_error: text("last_error"),
        })
    }

    pub(crate) fn summary(&self) -> Value {
        let next = self
            .enabled
            .then(|| CronExpr::parse(&self.cron).ok())
            .flatten()
            .and_then(|c| c.next_after(Local::now()))
            .map(|dt| dt.to_rfc3339());
        json!({
            "id": self.id,
            "botId": self.bot_id,
            "name": self.name,
            "cron": self.cron,
            "prompt": self.prompt,
            "enabled": self.enabled,
            "nextRunAt": next,
            "lastRunAt": self.last_run_at,
            "lastRunId": self.last_run_id,
            "lastError": self.last_error,
        })
    }
}

#[derive(Clone, Debug)]
struct Field {
    bits: u64,
    wildcard: bool,
}

impl Field {
    fn contains(&self, v: u32) -> bool {
        v < 64 && (self.bits & (1u64 << v)) != 0
    }
}

/// Parsed 5-field cron expression (`min hour dom month dow`) or `@hourly`/`@daily`/`@weekly`.
#[derive(Clone, Debug)]
pub(crate) struct CronExpr {
    min: Field,
    hour: Field,
    dom: Field,
    month: Field,
    dow: Field,
}

impl CronExpr {
    pub(crate) fn parse(raw: &str) -> Result<Self, &'static str> {
        let trimmed = raw.trim();
        let expanded = match trimmed {
            "@hourly" => "0 * * * *",
            "@daily" | "@midnight" => "0 0 * * *",
            "@weekly" => "0 0 * * 0",
            other => other,
        };
        let parts: Vec<&str> = expanded.split_whitespace().collect();
        if parts.len() != 5 {
            return Err(
                "cron must have 5 fields (min hour dom month dow) or @hourly/@daily/@weekly",
            );
        }
        Ok(Self {
            min: parse_field(parts[0], 0, 59, false)?,
            hour: parse_field(parts[1], 0, 23, false)?,
            dom: parse_field(parts[2], 1, 31, false)?,
            month: parse_field(parts[3], 1, 12, false)?,
            dow: parse_field(parts[4], 0, 7, true)?,
        })
    }

    pub(crate) fn matches<T: chrono::TimeZone>(&self, dt: &DateTime<T>) -> bool {
        let dow = dt.weekday().num_days_from_sunday();
        let day_match = if !self.dom.wildcard && !self.dow.wildcard {
            self.dom.contains(dt.day()) || self.dow.contains(dow)
        } else {
            self.dom.contains(dt.day()) && self.dow.contains(dow)
        };
        self.min.contains(dt.minute())
            && self.hour.contains(dt.hour())
            && self.month.contains(dt.month())
            && day_match
    }

    /// Next matching local wall-clock minute strictly after `after` (up to 4 years ahead).
    pub(crate) fn next_after(&self, after: DateTime<Local>) -> Option<DateTime<Local>> {
        let mut t = (after + ChronoDuration::minutes(1))
            .with_second(0)?
            .with_nanosecond(0)?;
        let limit = after + ChronoDuration::days(366 * 4);
        while t <= limit {
            if !self.month.contains(t.month()) {
                t += ChronoDuration::days(1);
                t = t.with_hour(0).and_then(|d| d.with_minute(0)).unwrap_or(t);
                continue;
            }
            let dow = t.weekday().num_days_from_sunday();
            let day_ok = if !self.dom.wildcard && !self.dow.wildcard {
                self.dom.contains(t.day()) || self.dow.contains(dow)
            } else {
                self.dom.contains(t.day()) && self.dow.contains(dow)
            };
            if !day_ok {
                t += ChronoDuration::days(1);
                t = t.with_hour(0).and_then(|d| d.with_minute(0)).unwrap_or(t);
                continue;
            }
            if !self.hour.contains(t.hour()) {
                t += ChronoDuration::hours(1);
                t = t.with_minute(0).unwrap_or(t);
                continue;
            }
            if self.min.contains(t.minute()) {
                return Some(t);
            }
            t += ChronoDuration::minutes(1);
        }
        None
    }
}

fn parse_field(raw: &str, min: u32, max: u32, is_dow: bool) -> Result<Field, &'static str> {
    let wildcard = raw == "*";
    let mut bits = 0u64;
    for part in raw.split(',') {
        if part.is_empty() {
            return Err("empty cron field item");
        }
        let (range_str, step) = match part.split_once('/') {
            Some((lhs, rhs)) => {
                let step: u32 = rhs.parse().map_err(|_| "invalid cron step")?;
                if step == 0 {
                    return Err("cron step must be > 0");
                }
                (lhs, step)
            }
            None => (part, 1),
        };
        let (start, end) = if range_str == "*" {
            (min, if is_dow { 6 } else { max })
        } else if let Some((a, b)) = range_str.split_once('-') {
            let a: u32 = a.parse().map_err(|_| "invalid cron range start")?;
            let b: u32 = b.parse().map_err(|_| "invalid cron range end")?;
            if a < min || b > max || a > b {
                return Err("cron range out of bounds");
            }
            (a, b)
        } else {
            let v: u32 = range_str.parse().map_err(|_| "invalid cron value")?;
            if v < min || v > max {
                return Err("cron value out of bounds");
            }
            (v, if part.contains('/') { max } else { v })
        };
        let mut v = start;
        while v <= end {
            let bit = if is_dow && v == 7 { 0 } else { v };
            bits |= 1u64 << bit;
            v = v.saturating_add(step);
        }
    }
    if bits == 0 {
        return Err("cron field matches nothing");
    }
    Ok(Field { bits, wildcard })
}

pub(crate) fn valid_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    let first = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    name.len() <= 40 && bytes.next().is_some_and(first) && bytes.all(|c| first(c) || c == b'-')
}

pub(crate) fn list(db: &mut Db, bot_id: &str) -> Result<Vec<Schedule>> {
    if !bots::valid_id(bot_id) {
        return Ok(Vec::new());
    }
    let rows = db.query(
        &format!("select {COLUMNS} from agent_bot_schedules where bot_id = $1::uuid order by name"),
        &[json!(bot_id)],
    )?;
    Ok(rows.iter().filter_map(Schedule::from_row).collect())
}

pub(crate) fn get(db: &mut Db, bot_id: &str, id: &str) -> Result<Option<Schedule>> {
    if !bots::valid_id(bot_id) || !bots::valid_id(id) {
        return Ok(None);
    }
    let rows = db.query(
        &format!(
            "select {COLUMNS} from agent_bot_schedules where bot_id = $1::uuid and id = $2::uuid"
        ),
        &[json!(bot_id), json!(id)],
    )?;
    Ok(rows.first().and_then(Schedule::from_row))
}

pub(crate) fn upsert(
    db: &mut Db,
    bot_id: &str,
    id: Option<&str>,
    body: &Value,
) -> Result<Schedule, Refused> {
    let invalid = |m: &str| Refused::Invalid(m.to_owned());
    if !bots::valid_id(bot_id) || bots::get(db, bot_id)?.is_none() {
        return Err(Refused::Missing);
    }
    let current = match id {
        Some(id) => Some(get(db, bot_id, id)?.ok_or(Refused::Missing)?),
        None => None,
    };
    let field = |k: &str| body.get(k).filter(|v| !v.is_null());
    let name = match field("name") {
        Some(v) => v
            .as_str()
            .map(str::trim)
            .filter(|n| valid_name(n))
            .ok_or_else(|| invalid("schedule name must be lowercase letters, digits and dashes"))?
            .to_owned(),
        None => current
            .as_ref()
            .map(|s| s.name.clone())
            .ok_or_else(|| invalid("schedule name is required"))?,
    };
    let cron = match field("cron") {
        Some(v) => v
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| invalid("cron expression is required"))?
            .to_owned(),
        None => current
            .as_ref()
            .map(|s| s.cron.clone())
            .ok_or_else(|| invalid("cron expression is required"))?,
    };
    CronExpr::parse(&cron).map_err(invalid)?;
    let prompt = match field("prompt") {
        Some(v) => v
            .as_str()
            .filter(|s| !s.trim().is_empty() && s.len() <= MAX_PROMPT)
            .ok_or_else(|| invalid("prompt is required (up to 16 KiB)"))?
            .to_owned(),
        None => current
            .as_ref()
            .map(|s| s.prompt.clone())
            .ok_or_else(|| invalid("prompt is required (up to 16 KiB)"))?,
    };
    let enabled = match field("enabled") {
        Some(v) => v
            .as_bool()
            .ok_or_else(|| invalid("enabled must be boolean"))?,
        None => current.as_ref().is_none_or(|s| s.enabled),
    };
    let taken = db.query(
        "select 1 from agent_bot_schedules where bot_id = $1::uuid and name = $2 and id::text is distinct from $3",
        &[json!(bot_id), json!(name), json!(current.as_ref().map(|s| &s.id))],
    )?;
    if !taken.is_empty() {
        return Err(Refused::Invalid(format!(
            "a schedule is already named {name}"
        )));
    }
    let rows = if let Some(sched) = &current {
        db.query(
            &format!(
                "update agent_bot_schedules set name = $1, cron = $2, prompt = $3,
                  enabled = shared_enabled is null and $4,
                  shared_enabled = case when shared_enabled is not null then $4 end
                  where id = $5::uuid and bot_id = $6::uuid returning {COLUMNS}"
            ),
            &[
                json!(name),
                json!(cron),
                json!(prompt),
                json!(enabled),
                json!(sched.id),
                json!(bot_id),
            ],
        )?
    } else {
        let count = db.query(
            "select count(*) as n from agent_bot_schedules where bot_id = $1::uuid",
            &[json!(bot_id)],
        )?;
        if count
            .first()
            .and_then(|r| r["n"].as_i64())
            .unwrap_or_default()
            >= MAX_SCHEDULES
        {
            return Err(invalid("too many schedules on this bot"));
        }
        db.query(
            &format!(
                "insert into agent_bot_schedules (bot_id, name, cron, prompt, enabled, shared_enabled)
                 select $1::uuid, $2, $3, $4, $5 and not shared, case when shared then $5 end
                 from (select exists(select 1 from agent_shared_bots where bot_id=$1::uuid) as shared) as bot
                 returning {COLUMNS}"
            ),
            &[
                json!(bot_id),
                json!(name),
                json!(cron),
                json!(prompt),
                json!(enabled),
            ],
        )?
    };
    rows.first()
        .and_then(Schedule::from_row)
        .ok_or(Refused::Missing)
}

pub(crate) fn remove(db: &mut Db, bot_id: &str, id: &str) -> Result<bool> {
    if !bots::valid_id(bot_id) || !bots::valid_id(id) {
        return Ok(false);
    }
    let rows = db.query(
        "delete from agent_bot_schedules where bot_id = $1::uuid and id = $2::uuid returning id::text as id",
        &[json!(bot_id), json!(id)],
    )?;
    Ok(!rows.is_empty())
}

/// Start `sched` on `bot`, updating `last_run_at`, `last_run_id`, and `last_error`.
pub(crate) fn fire(
    native: &Native,
    bot: &bots::Bot,
    sched: &Schedule,
) -> std::result::Result<Value, String> {
    let from = format!("schedule ({})", sched.name);
    let started = bots::start(
        bot,
        &native.root,
        &from,
        &sched.prompt,
        "schedule",
        Overrides::default(),
    );
    let event = bots::Event {
        source: "schedule",
        origin: &format!("{} · {}", sched.name, sched.cron),
        sender: "cron",
        said: &sched.prompt,
        ..Default::default()
    };
    bots::log(&bot.id, event.outcome(&started));
    match started {
        Ok(run) => {
            super::record(
                "update agent_bot_schedules set last_run_at = now(), last_run_id = $2, last_error = null
                  where id = $1::uuid",
                vec![json!(sched.id), json!(run.id)],
            );
            Ok(run.summary())
        }
        Err(err) => {
            super::record(
                "update agent_bot_schedules set last_run_at = now(), last_error = $2
                  where id = $1::uuid",
                vec![json!(sched.id), json!(err)],
            );
            Err(err)
        }
    }
}

/// Background scheduler: checks enabled schedules every 15 s and fires matching cron ticks once per minute.
pub(crate) async fn runner(native: Native) {
    let mut fired_minute: HashMap<String, i64> = HashMap::new();
    let mut tick = tokio::time::interval(Duration::from_secs(15));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tick.tick().await;
        let now = Local::now();
        let minute_key = now.timestamp() / 60;
        let Ok(due) = super::with_db(&native, move |db| {
            let rows = db.query(
                &format!("select {COLUMNS} from agent_bot_schedules where enabled and shared_enabled is null
                     and (resume_at is null or resume_at<=now())"),
                &[],
            )?;
            let mut out = Vec::new();
            for sched in rows.iter().filter_map(Schedule::from_row) {
                let Ok(expr) = CronExpr::parse(&sched.cron) else {
                    continue;
                };
                if !expr.matches(&now) {
                    continue;
                }
                if let Some(last) = sched
                    .last_run_at
                    .as_deref()
                    .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                    && last.timestamp() / 60 == minute_key
                {
                    continue;
                }
                if let Some(bot) = bots::get(db, &sched.bot_id)? {
                    out.push((bot, sched));
                }
            }
            Ok(out)
        })
        .await
        else {
            continue;
        };
        for (bot, sched) in due {
            if super::sharing::state(&bot.id).is_some()
                || fired_minute.get(&sched.id).copied() == Some(minute_key)
            {
                continue;
            }
            fired_minute.insert(sched.id.clone(), minute_key);
            if let Err(err) = fire(&native, &bot, &sched) {
                eprintln!("schedule {}/{}: {err}", bot.name, sched.name);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn cron_parses_ranges_steps_shorthands_and_next_tick() {
        let expr = CronExpr::parse("*/30 9-17 * * 1-5").unwrap();
        let mon_0900 = Local.with_ymd_and_hms(2026, 12, 21, 9, 0, 0).unwrap();
        let mon_0915 = Local.with_ymd_and_hms(2026, 12, 21, 9, 15, 0).unwrap();
        let sun_0900 = Local.with_ymd_and_hms(2026, 12, 20, 9, 0, 0).unwrap();
        assert!(expr.matches(&mon_0900));
        assert!(!expr.matches(&mon_0915));
        assert!(!expr.matches(&sun_0900));
        assert_eq!(
            expr.next_after(mon_0915),
            Some(Local.with_ymd_and_hms(2026, 12, 21, 9, 30, 0).unwrap())
        );
        assert_eq!(
            expr.next_after(sun_0900),
            Some(Local.with_ymd_and_hms(2026, 12, 21, 9, 0, 0).unwrap())
        );

        let sun7 = CronExpr::parse("0 8 * * 7").unwrap();
        assert!(sun7.matches(&Local.with_ymd_and_hms(2026, 12, 20, 8, 0, 0).unwrap()));
        assert!(CronExpr::parse("@hourly").unwrap().matches(&mon_0900));
        assert!(CronExpr::parse("@daily").is_ok());
        assert!(CronExpr::parse("@weekly").is_ok());
    }

    #[test]
    fn cron_rejects_invalid_expressions() {
        for bad in [
            "",
            "* * *",
            "60 * * * *",
            "*/0 * * * *",
            "5-2 * * * *",
            "0 24 * * *",
        ] {
            assert!(CronExpr::parse(bad).is_err(), "{bad}");
        }
    }
}
