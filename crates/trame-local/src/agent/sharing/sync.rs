use super::{Registry, STATUS, State, current, publish, readiness, request, state, store, with_db};
use crate::{routes::Native, shared_bots};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// Apply disjoint field edits and keep overlapping drafts for explicit resolution.
fn merge(base: &Value, here: &Value, there: &Value) -> Option<Value> {
    if here == there || base == there {
        return Some(here.clone());
    }
    if base == here {
        return Some(there.clone());
    }
    let mut result = there.as_object()?.clone();
    for (field, local) in here.as_object()? {
        if local == &base[field] {
            continue;
        }
        if there[field] != base[field] && &there[field] != local {
            return None;
        }
        result.insert(field.clone(), local.clone());
    }
    Some(Value::Object(result))
}

async fn save(native: &Native, s: &State, revision: i64, d: &Value) -> Result<Value> {
    shared_bots::validate(d).map_err(anyhow::Error::msg)?;
    let mut body = json!({"op":"save","id":s.id,"revision":revision,"definition":d});
    if revision == 0 {
        body["localThrough"] = json!(chrono::Utc::now().timestamp().div_euclid(60) * 60);
    }
    let (mut code, mut reply) = request(native, &s.binding, &body).await?;
    if code == 409
        && revision == 0
        && reply["definition"].is_null()
        && reply["revision"].as_i64().is_some_and(|v| v > 0)
    {
        body["revision"] = reply["revision"].clone();
        (code, reply) = request(native, &s.binding, &body).await?;
    }
    ensure!(
        code == 200,
        "{}",
        reply["error"]
            .as_str()
            .unwrap_or("hub did not save the bot")
    );
    Ok(reply)
}

async fn pull(native: &Native, s: &mut State, remote: &Value, choice: Option<&str>) -> Result<()> {
    let old = s.clone();
    let local = with_db(native, move |db| {
        db.transaction(|db| store::draft(db, &old))
    })
    .await?;
    let there = &remote["definition"];
    let revision = remote["revision"]
        .as_i64()
        .context("missing remote revision")?;
    ensure!(revision >= s.revision, "hub revision is stale");
    s.devices = remote["devices"].clone();
    let merged = match choice {
        Some("remote") => there.clone(),
        Some("local") => local.clone(),
        _ => {
            if let Some(d) = merge(&s.definition, &local, there) {
                d
            } else {
                s.conflict = true;
                s.differences = local
                    .as_object()
                    .into_iter()
                    .flat_map(|m| m.keys())
                    .filter(|k| local[*k] != there[*k])
                    .map(|k| json!({"field":k,"local":local[k],"remote":there[k]}))
                    .collect();
                bail!("Choose which version of this bot to keep");
            }
        }
    };
    if revision == s.revision && s.definition == merged && local == merged {
        return Ok(());
    }
    let accepted = if merged == *there {
        remote.clone()
    } else {
        save(native, s, revision, &merged).await?
    };
    let mut next = s.clone();
    *s = with_db(native, move |db| {
        store::install(db, &mut next, &accepted, Some(&local))?;
        Ok(next)
    })
    .await?;
    Ok(())
}

/// End the share of `s` on its hub, then give its schedules back to this machine. Revision 0
/// cancels a share the hub never accepted.
async fn unshare(native: &Native, s: &State) -> Result<()> {
    let mut payload = json!({"op":"delete","id":s.id,"revision":s.revision});
    loop {
        let (code, mut response) = request(native, &s.binding, &payload).await?;
        let asked = payload["revision"].as_i64().unwrap_or_default();
        let there = response["revision"].as_i64().unwrap_or_default();
        if code == 409 && asked == 0 && there > 0 && response["definition"].is_object() {
            // the first save had landed after all
            payload["revision"] = json!(there);
            continue;
        }
        ensure!(
            code == 200
                && (there == asked + 1 || (asked == 0 && there > 0))
                && response["source"] == s.device
                && response["id"] == s.id
                && response.get("definition").is_some_and(Value::is_null),
            "the original hub must confirm before restoring local schedules"
        );
        let events = response["slackEvents"].take();
        let next = response.get("slackNext").context("missing ledger cursor")?;
        if next.is_null() {
            let local = s.id.clone();
            let now = response["now"].as_i64().context("missing hub time")?;
            return with_db(native, move |db| store::unshare(db, &local, now, &events)).await;
        }
        ensure!(
            next.is_string() && *next != payload["slackAfter"],
            "invalid ledger cursor"
        );
        with_db(native, move |db| {
            super::super::shared_slack::restore_ledger(db, &events)
        })
        .await?;
        payload["slackAfter"] = next.clone();
    }
}

pub(super) async fn refresh(native: &Native, resolve: Option<(&str, &str)>) -> Result<()> {
    let key = current(native).context("connect to a hub to share a bot")?;
    let (code, list) = request(native, &key, &json!({"op":"list"})).await?;
    ensure!(code == 200, "this hub does not support shared bots");
    let device = list["device"].as_str().context("missing device")?;
    let local = with_db(native, store::all)
        .await?
        .into_iter()
        .map(|s| (s.id.clone(), s))
        .collect::<BTreeMap<_, _>>();
    let mut registry = Registry {
        available: true,
        device: device.into(),
        ..Registry::default()
    };
    // finish the cancels whose confirmation was lost, before anything could share those bots again
    let (stopping, mut local): (BTreeMap<_, _>, BTreeMap<_, _>) = local
        .into_iter()
        .partition(|(_, s)| s.stopping() && s.binding == key && s.device == device);
    for (id, mut s) in stopping.clone() {
        if let Err(e) = unshare(native, &s).await {
            s.issue = Some(e.to_string());
            registry.bots.insert(id, s);
        }
    }
    for remote in list["bots"].as_array().context("invalid bot list")? {
        let id = remote["id"].as_str().context("missing bot ID")?;
        if stopping.contains_key(id) {
            continue;
        }
        let mut s = if let Some(mut s) = local.remove(id) {
            if s.binding != key || s.device != device {
                s.issue = Some("Reconnect to the original hub".into());
                registry.bots.insert(id.into(), s);
                continue;
            }
            let choice = resolve.filter(|(bot, _)| *bot == id).map(|(_, c)| c);
            if let Err(e) = pull(native, &mut s, remote, choice).await {
                s.issue = Some(e.to_string());
            }
            s
        } else {
            let mut s = State {
                id: id.into(),
                device: device.into(),
                source: remote["source"].as_str().context("missing source")?.into(),
                binding: key.clone(),
                devices: remote["devices"].clone(),
                ..State::default()
            };
            let incoming = remote.clone();
            match with_db(native, move |db| {
                store::install(db, &mut s, &incoming, None)?;
                Ok(s)
            })
            .await
            {
                Ok(s) => s,
                Err(e) => {
                    registry.error = Some(e.to_string());
                    continue;
                }
            }
        };
        s.now = list["now"].as_i64().context("missing hub time")?;
        s.online = true;
        if s.definition["slack"] == true && s.enabled {
            s.slack_ready = super::super::shared_slack::ready_to_listen(native, &s.id)
                .await
                .unwrap_or(false);
        }
        let copy = s.clone();
        s.unready = with_db(native, move |db| readiness(db, &copy))
            .await
            .unwrap_or_else(|_| Some("Cannot check local setup".into()));
        registry.bots.insert(id.into(), s);
    }
    for (id, mut s) in local {
        if s.binding == key && s.device == device && s.revision == 0 {
            // A lost initial response leaves the original timers fenced until reconciliation.
            match save(native, &s, 0, &s.definition).await {
                Ok(reply) => {
                    s.revision = reply["revision"].as_i64().context("missing revision")?;
                    let copy = s.clone();
                    with_db(native, move |db| store::save_binding(db, &copy)).await?;
                    s.issue = Some("Waiting for first heartbeat".into());
                }
                Err(e) => s.issue = Some(e.to_string()),
            }
        } else {
            s.issue = Some("No active share on this hub".into());
        }
        registry.bots.insert(id, s);
    }
    *STATUS.write().unwrap() = registry;
    Ok(())
}

pub(super) async fn change(native: &Native, id: &str, body: Value) -> Result<()> {
    ensure!(super::bots::valid_id(id), "invalid bot ID");
    let action = body["action"].as_str().context("missing action")?;
    if action == "share" {
        refresh(native, None).await?;
        ensure!(state(id).is_none(), "already shared");
        let device = STATUS.read().unwrap().device.clone();
        let key = current(native).context("hub unavailable")?;
        let zone = body["zone"]
            .as_str()
            .filter(|z| jiff::tz::TimeZone::get(z).is_ok())
            .context("choose a valid time zone")?
            .to_owned();
        let owned = id.to_owned();
        let new = with_db(native, move |db| {
            store::stage(db, &owned, &device, &key, &zone)
        })
        .await?;
        publish(new);
        refresh(native, None).await?;
        let s = state(id).context("not a shared bot")?;
        ensure!(
            s.revision > 0,
            "The hub has not accepted this bot: {}. Its schedules are paused here until it does or you stop sharing",
            s.issue.as_deref().unwrap_or("no answer yet")
        );
    } else {
        let mut s = state(id).context("not a shared bot")?;
        ensure!(
            action == "unshare" || !s.stopping(),
            "sharing stops as soon as the hub confirms"
        );
        match action {
            "enable" => {
                let enabled = body["enabled"].as_bool().context("expected enabled")?;
                if enabled {
                    ensure!(
                        s.online && !s.conflict && s.issue.is_none(),
                        "sync this bot before enabling"
                    );
                }
                s.enabled = enabled;
                s.unready = Some("Updating readiness".into());
                let copy = s.clone();
                with_db(native, move |db| store::save_binding(db, &copy)).await?;
                publish(s);
                if !enabled {
                    return Ok(());
                }
            }
            "listener" => {
                ensure!(
                    s.online && !s.conflict && s.issue.is_none(),
                    "sync this bot before moving its Slack listener"
                );
                if s.definition["listener"] == s.device {
                    super::super::shared_slack::prepare(native, id).await?;
                }
                let mut next = s.definition.clone();
                next["listener"] = body["listener"].clone();
                // A failed handover must leave the active listener untouched.
                save(native, &s, s.revision, &next).await?;
            }
            "schedule" => {
                ensure!(
                    s.online && !s.conflict,
                    "sync this bot before editing routing"
                );
                {
                    let rule = body["scheduleId"].as_str().context("missing schedule ID")?;
                    ensure!(
                        s.definition["schedules"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .any(|r| r["id"] == rule),
                        "unknown schedule"
                    );
                    for key in ["zone", "preferred", "alternate"] {
                        if let Some(value) = body.get(key) {
                            s.routing["rules"][rule][key] = value.clone();
                        }
                    }
                }
                with_db(native, move |db| {
                    let d = store::draft(db, &s)?;
                    shared_bots::validate(&d).map_err(anyhow::Error::msg)?;
                    store::save_binding(db, &s)
                })
                .await?;
            }
            "resolve" => {
                let choice = body["choice"]
                    .as_str()
                    .filter(|c| matches!(*c, "remote" | "local"))
                    .context("choose a version")?;
                ensure!(s.conflict, "no conflict");
                refresh(native, Some((id, choice))).await?;
            }
            "unshare" => {
                ensure!(
                    s.source == s.device,
                    "only the original machine can stop sharing"
                );
                if s.revision == 0 {
                    // kept first: a lost answer must not let the next refresh share the bot again
                    s.routing["stopping"] = json!(true);
                    let copy = s.clone();
                    with_db(native, move |db| store::save_binding(db, &copy)).await?;
                    publish(s.clone());
                }
                unshare(native, &s).await?;
                STATUS.write().unwrap().bots.remove(id);
                return Ok(());
            }
            _ => bail!("unknown sharing action"),
        }
    }
    refresh(native, None).await?;
    if let Some(issue) = state(id).and_then(|s| s.issue) {
        bail!("{issue}")
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn offline_drafts_preserve_disjoint_edits_and_surface_conflicts() {
        let base = json!({"name":"daily","model":"small"});
        let here = json!({"name":"brief","model":"small"});
        let other = json!({"name":"daily","model":"large"});
        assert_eq!(
            merge(&base, &here, &other),
            Some(json!({"name":"brief","model":"large"}))
        );
        assert_eq!(
            merge(&base, &here, &json!({"name":"different","model":"small"})),
            None
        );
    }
}
