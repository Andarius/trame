//! A workspace's Slack app configuration token, and the bot apps Trame creates with it.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::Result;
use axum::{http::Method, response::Response};
use reqwest::Client;
use serde_json::{Value, json};

use super::{api, own, slack_id, token_shape};
use crate::agent::{bots, db_failed, with_db};
use crate::{db::Db, routes::Native, routes::json_response};

const TIMEOUT: Duration = Duration::from_secs(15);
/// rotate this long before Slack's 12 h expiry
const MARGIN: u64 = 10 * 60;

/// A workspace's configuration token as stored.
struct Stored {
    team: String,
    user: String,
    refresh: String,
    access: String,
    expires: u64,
}

/// What `tooling.tokens.rotate` hands back.
struct Rotated {
    team: String,
    user: String,
    refresh: String,
    access: String,
    expires: u64,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

fn client() -> Result<Client, String> {
    Client::builder()
        .timeout(TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "the HTTP client could not be started".to_owned())
}

/// Slack's error code, cut to what is safe to show.
fn refused(body: &Value) -> String {
    body["error"]
        .as_str()
        .unwrap_or("unknown_error")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
        .take(64)
        .collect()
}

/// An access token as `tooling.tokens.rotate` issues it (`xoxe.xoxp-1-…`).
fn access_shape(token: &str) -> bool {
    token.len() <= 512
        && token.strip_prefix("xoxe.xox").is_some_and(|rest| {
            rest.bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'.')
        })
}

fn parse_rotated(body: &Value) -> Result<Rotated, String> {
    if body["ok"] != true {
        return Err(format!(
            "Slack refused the configuration token: {}",
            refused(body)
        ));
    }
    let text = |k: &str| body[k].as_str().unwrap_or_default().to_owned();
    let rotated = Rotated {
        team: text("team_id"),
        user: text("user_id"),
        refresh: text("refresh_token"),
        access: text("token"),
        expires: body["exp"].as_u64().unwrap_or(0),
    };
    if !slack_id(&rotated.team, "TE")
        || !slack_id(&rotated.user, "UW")
        || !token_shape(&rotated.refresh, "xoxe-")
        || !access_shape(&rotated.access)
        || rotated.expires <= now()
    {
        return Err("Slack sent an unexpected configuration token".into());
    }
    Ok(rotated)
}

/// Trade a refresh token for a fresh access token and the next refresh token; the old one is spent.
async fn rotate(refresh: &str) -> Result<Rotated, String> {
    let body: Value = client()?
        .post(format!("{}tooling.tokens.rotate", api::endpoint()))
        .query(&[("refresh_token", refresh)])
        .send()
        .await
        .map_err(|_| "Slack could not be reached".to_owned())?
        .json()
        .await
        .map_err(|_| "Slack sent an unexpected answer".to_owned())?;
    parse_rotated(&body)
}

fn store(db: &mut Db, r: &Rotated) -> Result<()> {
    let root = db.root_path()?.to_path_buf();
    crate::secrets::set_slack_config_tokens(&root, &r.team, &r.refresh, &r.access)?;
    db.query(
        "insert into agent_slack_config (team_id, user_id, refresh_token, access_token, expires_at)
         values ($1, $2, '', '', to_timestamp($3))
         on conflict (team_id) do update set user_id = excluded.user_id,
           refresh_token = '', access_token = '',
           expires_at = excluded.expires_at",
        &[json!(r.team), json!(r.user), json!(r.expires)],
    )?;
    Ok(())
}

fn load(db: &mut Db) -> Result<Vec<Stored>> {
    let root = db.root_path()?.to_path_buf();
    let rows = db.query(
        "select team_id, user_id, refresh_token, access_token,
                extract(epoch from expires_at)::bigint as expires
           from agent_slack_config order by created_at",
        &[],
    )?;
    Ok(rows
        .iter()
        .filter_map(|r| {
            let text = |k: &str| r[k].as_str().map(str::to_owned);
            let team = text("team_id")?;
            let (refresh, access) =
                crate::secrets::slack_config_tokens(&root, &team).or_else(|| {
                    Some((
                        text("refresh_token").filter(|s| !s.is_empty())?,
                        text("access_token").filter(|s| !s.is_empty())?,
                    ))
                })?;
            Some(Stored {
                team,
                user: text("user_id")?,
                refresh,
                access,
                expires: r["expires"].as_u64()?,
            })
        })
        .collect())
}

/// The workspace to create in: `team`, or the only one held.
fn pick(held: Vec<Stored>, team: Option<&str>) -> Result<Stored, String> {
    let teams: Vec<String> = held.iter().map(|s| s.team.clone()).collect();
    let mut matching = held
        .into_iter()
        .filter(|s| team.is_none_or(|t| s.team == t));
    match (matching.next(), matching.next()) {
        (Some(one), None) => Ok(one),
        (None, _) if teams.is_empty() => {
            Err("no Slack configuration token: add one for the workspace first".into())
        }
        (None, _) => Err(format!(
            "no configuration token for {}; held: {}",
            team.unwrap_or_default(),
            teams.join(", ")
        )),
        (Some(_), Some(_)) => Err(format!("say which workspace: {}", teams.join(", "))),
    }
}

/// A live access token for `team` (or the only workspace), rotating it when near expiry.
async fn access(native: &Native, team: Option<String>) -> Result<Result<Stored, String>, ()> {
    let held = with_db(native, move |db| Ok(pick(load(db)?, team.as_deref())))
        .await
        .map_err(|_| ())?;
    let held = match held {
        Ok(held) if held.expires > now() + MARGIN => return Ok(Ok(held)),
        Ok(held) => held,
        Err(e) => return Ok(Err(e)),
    };
    let rotated = match rotate(&held.refresh).await {
        Ok(rotated) if rotated.team == held.team => rotated,
        Ok(_) => return Ok(Err("the configuration token changed workspace".into())),
        Err(e) => return Ok(Err(format!("{e}: add a new configuration token"))),
    };
    let fresh = Stored {
        team: rotated.team.clone(),
        user: rotated.user.clone(),
        refresh: rotated.refresh.clone(),
        access: rotated.access.clone(),
        expires: rotated.expires,
    };
    with_db(native, move |db| store(db, &rotated))
        .await
        .map_err(|_| ())?;
    Ok(Ok(fresh))
}

/// Call a manifest method with a configuration access token; the error is what to show.
async fn manifest_call(
    access: &str,
    method: &str,
    body: &Value,
    did: &str,
) -> Result<Value, String> {
    let answer: Value = client()?
        .post(format!("{}{method}", api::endpoint()))
        .bearer_auth(access)
        .json(body)
        .send()
        .await
        .map_err(|_| "Slack could not be reached".to_owned())?
        .json()
        .await
        .map_err(|_| "Slack sent an unexpected answer".to_owned())?;
    if answer["ok"] != true {
        return Err(format!("Slack did not {did} the app: {}", refused(&answer)));
    }
    Ok(answer)
}

/// Create the bot's app from its manifest; Slack answers with its id.
async fn create(access: &str, manifest: &Value) -> Result<String, String> {
    let body = json!({"manifest": manifest.to_string()});
    manifest_call(access, "apps.manifest.create", &body, "create").await?["app_id"]
        .as_str()
        .filter(|id| slack_id(id, "A"))
        .map(str::to_owned)
        .ok_or_else(|| "Slack sent no app id".into())
}

/// Give the existing `app` the scopes and events a bot app has today, keeping the rest of its
/// manifest; whether its scopes, then its events, grew.
async fn upgrade(access: &str, app: &str) -> Result<(bool, bool), String> {
    let mut held = manifest_call(
        access,
        "apps.manifest.export",
        &json!({"app_id": app}),
        "read",
    )
    .await?;
    let mut manifest = held["manifest"].take();
    if !manifest.is_object() {
        return Err("Slack sent no manifest".into());
    }
    let grew = own::upgrade(&mut manifest);
    if grew != (false, false) {
        // an update replaces the whole manifest
        let body = json!({"app_id": app, "manifest": manifest.to_string()});
        manifest_call(access, "apps.manifest.update", &body, "update").await?;
    }
    Ok(grew)
}

/// The pages a person still visits for an app: install it, and generate its Socket Mode token.
fn pages(app: &str) -> Value {
    json!({
        "installUrl": format!("https://api.slack.com/apps/{app}/oauth"),
        "tokensUrl": format!("https://api.slack.com/apps/{app}/general"),
    })
}

/// `/api/agent/slack/config` (app token only): GET the workspaces held, PUT `{refreshToken}` adds
/// one, DELETE `/:team` forgets it. Tokens never leave.
pub(in crate::agent) async fn route(
    native: &Native,
    method: &Method,
    team: Option<&str>,
    body: &Value,
) -> Response {
    match (method, team) {
        (&Method::GET, None) => match with_db(native, load).await {
            Ok(held) => json_response(
                200,
                Value::Array(
                    held.iter()
                        .map(|s| json!({"team":s.team,"user":s.user}))
                        .collect(),
                ),
            ),
            Err(_) => db_failed(),
        },
        (&Method::PUT, None) => {
            let refresh = body["refreshToken"]
                .as_str()
                .map(str::trim)
                .unwrap_or_default();
            if !token_shape(refresh, "xoxe-") {
                return json_response(
                    400,
                    json!({"error":"the configuration refresh token starts with xoxe-"}),
                );
            }
            let rotated = match rotate(refresh).await {
                Ok(rotated) => rotated,
                Err(e) => return json_response(400, json!({"error":e})),
            };
            let shown = json!({"team":rotated.team,"user":rotated.user});
            match with_db(native, move |db| store(db, &rotated)).await {
                Ok(()) => json_response(200, shown),
                Err(_) => db_failed(),
            }
        }
        (&Method::DELETE, Some(team)) => {
            let owned = team.to_owned();
            match with_db(native, move |db| {
                let root = db.root_path()?.to_path_buf();
                db.query(
                    "delete from agent_slack_config where team_id = $1",
                    &[json!(owned)],
                )?;
                crate::secrets::remove_slack_config_tokens(&root, &owned)
            })
            .await
            {
                Ok(()) => json_response(200, json!({"ok":true})),
                Err(_) => db_failed(),
            }
        }
        _ => json_response(404, json!({"error":"not found"})),
    }
}

/// `POST /api/agent/bots/:id/slack/app {team?}`: the Slack app for this bot, created with the
/// workspace's configuration token unless Trame already made one. `{update:true}` instead gives
/// the app the bot is connected to today's scopes and events; `reinstall` says its scopes grew.
pub(in crate::agent) async fn app(native: &Native, id: &str, body: &Value) -> Response {
    let owned = id.to_owned();
    let found = with_db(native, move |db| {
        let bot = bots::get(db, &owned)?;
        let made = db.query(
            "select team_id, app_id from agent_bot_slack_app where bot_id = $1::uuid",
            &[json!(owned)],
        )?;
        Ok((bot, made.into_iter().next(), own::get(db, &owned)?))
    })
    .await;
    let Ok((bot, made, connected)) = found else {
        return db_failed();
    };
    let Some(bot) = bot else {
        return json_response(404, json!({"error":"no such bot"}));
    };
    if body["update"] == true {
        let Some((team, app)) = connected.and_then(|c| Some((c.team, c.app?))) else {
            return json_response(404, json!({"error":"this bot has no Slack app"}));
        };
        let held = match access(native, Some(team)).await {
            Ok(Ok(held)) => held,
            Ok(Err(e)) => return json_response(400, json!({"error":e})),
            Err(()) => return db_failed(),
        };
        return match upgrade(&held.access, &app).await {
            Ok((scopes, events)) => {
                let mut shown = json!({"appId":app,"team":held.team,"updated":scopes || events,"reinstall":scopes});
                shown
                    .as_object_mut()
                    .unwrap()
                    .extend(pages(&app).as_object().unwrap().clone());
                json_response(200, shown)
            }
            Err(e) => json_response(400, json!({"error":e})),
        };
    }
    let team = body["team"].as_str().map(str::to_owned);
    if let Some(made) = made
        && team.as_deref().is_none_or(|t| made["team_id"] == t)
    {
        let app = made["app_id"].as_str().unwrap_or_default();
        let mut shown = json!({"appId":app,"team":made["team_id"],"created":false});
        shown
            .as_object_mut()
            .unwrap()
            .extend(pages(app).as_object().unwrap().clone());
        return json_response(200, shown);
    }
    let held = match access(native, team).await {
        Ok(Ok(held)) => held,
        Ok(Err(e)) => return json_response(400, json!({"error":e})),
        Err(()) => return db_failed(),
    };
    let app = match create(&held.access, &own::manifest_value(&bot)).await {
        Ok(app) => app,
        Err(e) => return json_response(400, json!({"error":e})),
    };
    let (owned, team, made) = (bot.id.clone(), held.team.clone(), app.clone());
    let saved = with_db(native, move |db| {
        db.query(
            "insert into agent_bot_slack_app (bot_id, team_id, app_id) values ($1::uuid, $2, $3)
             on conflict (bot_id) do update set team_id = excluded.team_id,
               app_id = excluded.app_id, created_at = now()",
            &[json!(owned), json!(team), json!(made)],
        )
    })
    .await;
    if saved.is_err() {
        return db_failed();
    }
    let mut shown = json!({"appId":app,"team":held.team,"created":true});
    shown
        .as_object_mut()
        .unwrap()
        .extend(pages(&app).as_object().unwrap().clone());
    json_response(201, shown)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stored(team: &str) -> Stored {
        Stored {
            team: team.into(),
            user: "U1".into(),
            refresh: "xoxe-1-r".into(),
            access: "xoxe.xoxp-1-a".into(),
            expires: 0,
        }
    }

    #[test]
    fn picks_the_workspace_asked_or_the_only_one() {
        type Case<'a> = (Vec<&'a str>, Option<&'a str>, Result<&'a str, &'a str>);
        let cases: [Case; 5] = [
            (vec!["T1"], None, Ok("T1")),
            (vec!["T1", "T2"], Some("T2"), Ok("T2")),
            (vec!["T1", "T2"], None, Err("say which workspace")),
            (vec!["T1"], Some("T9"), Err("no configuration token for T9")),
            (vec![], None, Err("no Slack configuration token")),
        ];
        for (held, team, want) in cases {
            let got = pick(held.into_iter().map(stored).collect(), team).map(|s| s.team);
            match (got, want) {
                (Ok(got), Ok(want)) => assert_eq!(got, want),
                (Err(got), Err(want)) => assert!(got.contains(want), "{got}"),
                (got, want) => panic!("{got:?} != {want:?}"),
            }
        }
    }

    #[test]
    fn a_rotation_is_checked_before_it_is_kept() {
        let exp = now() + 43_200;
        let good = json!({"ok":true,"token":"xoxe.xoxp-1-a","refresh_token":"xoxe-1-b",
            "team_id":"T1","user_id":"U1","exp":exp});
        assert_eq!(parse_rotated(&good).unwrap().refresh, "xoxe-1-b");
        for (patch, why) in [
            (
                json!({"ok":false,"error":"invalid_refresh_token"}),
                "invalid_refresh_token",
            ),
            (json!({"token":"xoxb-1-a"}), "unexpected"),
            (json!({"refresh_token":"xoxp-1"}), "unexpected"),
            (json!({"team_id":"nope"}), "unexpected"),
            (json!({"exp":1}), "unexpected"),
        ] {
            let mut body = good.clone();
            body.as_object_mut()
                .unwrap()
                .extend(patch.as_object().unwrap().clone());
            let err = parse_rotated(&body).err().unwrap();
            assert!(err.contains(why), "{err}");
        }
    }
}
