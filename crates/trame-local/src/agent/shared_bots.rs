//! The same restricted bot definition and calendar rules on both sides of the hub.

use super::{
    MODES, bots,
    run::valid_choice,
    schedule::{self, CronExpr},
    tools,
};
use chrono::{DateTime, FixedOffset};
use jiff::{Timestamp, tz::TimeZone};
use serde::Deserialize;
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Definition {
    name: String,
    provider: String,
    mode: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    #[serde(default)]
    agent_defaults: BTreeMap<String, Defaults>,
    role: Option<String>,
    instructions: Option<String>,
    face: Option<String>,
    hue: Option<u16>,
    sandbox: bool,
    slack: bool,
    listener: Option<String>,
    tools: Vec<String>,
    schedules: Vec<Rule>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Defaults {
    model: Option<String>,
    effort: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Rule {
    id: String,
    name: String,
    cron: String,
    prompt: String,
    enabled: bool,
    zone: String,
    preferred: String,
    alternate: Option<String>,
}

fn device(s: &str) -> bool {
    !s.trim().is_empty() && s.len() <= 255 && !s.chars().any(char::is_control)
}

fn choices(model: Option<&str>, effort: Option<&str>) -> bool {
    [model, effort]
        .into_iter()
        .all(|v| v.is_none_or(valid_choice))
}

/// Reject extra fields, including nested ones, before persisting a definition.
pub fn validate(value: &Value) -> Result<(), String> {
    let bot = Definition::deserialize(value).map_err(|_| "invalid shared bot fields")?;
    let provider = bots::provider(&bot.provider).ok_or("unknown provider")?;
    if !bots::valid_name(&bot.name)
        || bot
            .mode
            .as_deref()
            .is_some_and(|s| !provider.modes() || !MODES.contains(&s))
        || !choices(bot.model.as_deref(), bot.effort.as_deref())
        || bot.agent_defaults.iter().any(|(name, d)| {
            bots::provider(name).is_none() || !choices(d.model.as_deref(), d.effort.as_deref())
        })
        || bot
            .role
            .as_ref()
            .is_some_and(|s| s.contains(['\n', '\r']) || s.chars().count() > 120)
        || bot
            .instructions
            .as_ref()
            .is_some_and(|s| s.len() > bots::MAX_INSTRUCTIONS)
        || bot
            .face
            .as_deref()
            .is_some_and(|v| !bots::FACES.contains(&v))
        || bot.hue.is_some_and(|h| h >= 360)
        || bot.listener.as_deref().is_some_and(|s| !device(s))
        || (bot.slack && bot.listener.is_none())
    {
        return Err("invalid shared bot settings".into());
    }
    let mut names = HashSet::new();
    if bot.tools.len() > tools::MAX_TOOLS
        || bot
            .tools
            .iter()
            .any(|name| !tools::valid_label(name, 32) || !names.insert(name))
        || (!bot.sandbox && !bot.tools.is_empty())
    {
        return Err("shared tools require a sandbox and unique valid names".into());
    }
    if i64::try_from(bot.schedules.len()).unwrap_or(i64::MAX) > schedule::MAX_SCHEDULES {
        return Err("too many schedules".into());
    }
    let mut ids = HashSet::new();
    let mut rules = HashSet::new();
    for rule in bot.schedules {
        let id = uuid::Uuid::parse_str(&rule.id).map_err(|_| "invalid schedule ID")?;
        if id.to_string() != rule.id
            || !ids.insert(id)
            || !schedule::valid_name(&rule.name)
            || !rules.insert(rule.name)
            || rule.prompt.trim().is_empty()
            || rule.prompt.len() > schedule::MAX_PROMPT
            || rule.cron.len() > 512
            || rule.zone.len() > 128
            || TimeZone::get(&rule.zone).is_err()
            || !device(&rule.preferred)
            || rule
                .alternate
                .as_ref()
                .is_some_and(|v| !device(v) || *v == rule.preferred)
        {
            return Err("invalid schedule or machine assignment".into());
        }
        CronExpr::parse(&rule.cron)?;
    }
    Ok(())
}

fn matches(zone: &TimeZone, cron: &CronExpr, seconds: i64) -> Option<bool> {
    let time = Timestamp::from_second(seconds).ok()?;
    let wall = zone.to_datetime(time);
    // During a clock rollback the first of the two instants owns this wall minute.
    if zone.to_ambiguous_timestamp(wall).earlier().ok()? != time {
        return Some(false);
    }
    let offset = FixedOffset::east_opt(zone.to_offset(time).seconds())?;
    let date = DateTime::from_timestamp(seconds, 0)?.with_timezone(&offset);
    Some(cron.matches(&date))
}

/// Whether a schedule is due in this UTC minute in its own named zone.
pub fn due(schedule: &Value, at_unix_seconds: i64) -> bool {
    let at = at_unix_seconds.div_euclid(60) * 60;
    !recent_due(schedule, at, at).is_empty()
}

/// Enumerate due minutes in a bounded UTC interval, including both endpoints.
pub fn recent_due(schedule: &Value, first: i64, last: i64) -> Vec<i64> {
    let Ok(rule) = Rule::deserialize(schedule) else {
        return vec![];
    };
    if !rule.enabled {
        return vec![];
    }
    let (Ok(zone), Ok(cron)) = (TimeZone::get(&rule.zone), CronExpr::parse(&rule.cron)) else {
        return vec![];
    };
    (first..=last)
        .step_by(60)
        .filter(|s| matches(&zone, &cron, *s) == Some(true))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn rule() -> Value {
        json!({"id":"a41ac955-dc97-43ff-845e-45890110f235","name":"morning","cron":"30 2 * * *","prompt":"Review","enabled":true,"zone":"Europe/Paris","preferred":"studio"})
    }

    #[test]
    fn only_first_fall_back_occurrence_is_due_and_spring_gap_is_skipped() {
        for (at, want) in [
            ("2026-10-25T00:30:00Z", true),
            ("2026-10-25T01:30:00Z", false),
            ("2026-03-29T01:30:00Z", false),
        ] {
            assert_eq!(
                due(
                    &rule(),
                    DateTime::parse_from_rfc3339(at).unwrap().timestamp()
                ),
                want
            );
        }
    }

    #[test]
    fn named_time_zones_need_no_system_database() {
        // the hub validates schedules in an image without zoneinfo
        assert!(
            jiff::tz::TimeZoneDatabase::bundled()
                .get("Europe/Paris")
                .is_ok()
        );
    }

    #[test]
    fn sharing_rejects_local_fields_and_credentials_at_every_depth() {
        let base = json!({"name":"daily","provider":"claude","sandbox":true,"tools":["gh"],"slack":false,"schedules":[rule()]});
        validate(&base).unwrap();
        for (key, v) in [
            ("cwd", json!("/home")),
            ("hook", json!("private")),
            ("agentDefaults", json!({"codex":{"token":"private"}})),
            ("tools", json!([{"name":"gh","token":"private"}])),
        ] {
            let mut item = base.clone();
            item[key] = v;
            assert!(validate(&item).is_err());
        }
        let mut item = base;
        item["schedules"][0]["last_error"] = json!("private");
        assert!(validate(&item).is_err());
    }
}
