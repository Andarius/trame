use super::{State, UPDATE, bots, post, readiness, schedule, state, store, with_db};
use crate::{db::Db, routes::Native, shared_bots};
use anyhow::{Context, Result, ensure};
use serde_json::json;
use std::time::{Instant, SystemTime};

pub(super) async fn run(native: &Native, s: &State) {
    if s.unready.is_some() || !s.enabled || s.issue.is_some() || !s.online {
        return;
    }
    let at = s.now.div_euclid(60) * 60;
    for rule in s.definition["schedules"].as_array().into_iter().flatten() {
        if (rule["preferred"] == s.device || rule["alternate"] == s.device)
            && shared_bots::due(rule, at)
            && let Some(id) = rule["id"].as_str()
        {
            if let Err(e) = claim(native, s, id, at).await {
                eprintln!("shared schedule {id}: {e}");
            }
        }
    }
}

fn ready(db: &mut Db, s: &State) -> Result<bool> {
    let active=db.query("select 1 from agent_shared_bots where bot_id=$1::uuid and enabled and revision=$2::bigint and binding=$3",
        &[json!(s.id),json!(s.revision),json!(s.binding)])?;
    Ok(!active.is_empty() && store::draft(db, s)? == s.definition && readiness(db, s)?.is_none())
}

async fn claim(native: &Native, s: &State, id: &str, at: i64) -> Result<()> {
    let copy = s.clone();
    if !with_db(native, move |db| ready(db, &copy)).await? {
        return Ok(());
    }
    let start = Instant::now();
    let wall = SystemTime::now();
    let reply = post(
        native,
        json!({"op":"claim","id":s.id,"revision":s.revision,"schedule":id,"at":at}),
    )
    .await?;
    if reply["granted"] != true {
        return Ok(());
    }
    let now = reply["now"].as_i64().context("missing grant time")?;
    ensure!(
        reply["at"] == at && reply["expires"] == at + 60 && (at..at + 60).contains(&now),
        "invalid grant"
    );
    let _guard = UPDATE.lock().await;
    let current = state(&s.id).context("no longer shared")?;
    ensure!(
        current.revision == s.revision && super::current(native).as_ref() == Some(&current.binding),
        "stale grant"
    );
    let owned = id.to_owned();
    let (bot, rule) = with_db(native, move |db| {
        db.transaction(|db| {
            ensure!(ready(db, &current)?, "machine no longer ready");
            let bot = bots::get(db, &current.id)?.context("missing bot")?;
            let rule = schedule::get(db, &current.id, &owned)?.context("missing schedule")?;
            let inserted = db.query(
                "insert into agent_shared_starts (bot_id,schedule_id,at)
            values ($1::uuid,$2::uuid,$3::bigint) on conflict do nothing returning at",
                &[json!(current.id), json!(owned), json!(at)],
            )?;
            ensure!(!inserted.is_empty(), "duplicate grant");
            Ok((bot, rule))
        })
    })
    .await?;
    ensure!(
        i64::try_from(start.elapsed().max(wall.elapsed()?).as_secs())? < at + 60 - now,
        "grant expired"
    );
    let run = schedule::fire(native, &bot, &rule).map_err(anyhow::Error::msg)?;
    with_db(native, move |db| {
        db.query(
            "update agent_shared_starts set run_id=$3 where schedule_id=$1::uuid and at=$2::bigint",
            &[json!(rule.id), json!(at), run["id"].clone()],
        )?;
        Ok(())
    })
    .await
}
