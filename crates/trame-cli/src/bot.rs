use std::io::{BufRead, IsTerminal, Write};
use std::process::{Command, Stdio};
use std::time::Duration;

use anyhow::{Result, bail};
use reqwest::Method;
use serde_json::{Value, json};

use crate::target::{RequestFailure, Target, local_target};

const USAGE: &str = "usage: tramecli bot list | export <bot> [file] [--url <base>] | import [file] [--bot <name>] [--dry-run] [--replace] [--url <base>] | slack <bot> [--team <T…> | --app <A…>] [--allow <U…,U…> | --anyone] | slack <bot> --update";
const CONFIG_PAGE: &str = "https://api.slack.com/apps";
/// connecting checks both tokens with Slack
const SLOW: Duration = Duration::from_secs(30);

/// `tramecli bot`: list the bots, or give one its own Slack app from the terminal.
pub async fn main(args: &[String], json_out: bool) -> Result<i32> {
    match args.first().map(String::as_str) {
        Some("export") => {
            let Some(name) = args.get(1) else {
                bail!(USAGE)
            };
            let mut forwarded = vec!["--bot".to_owned(), name.clone()];
            forwarded.extend_from_slice(&args[2..]);
            return crate::config::export(&forwarded).await;
        }
        Some("import") => return crate::config::import(&args[1..], json_out).await,
        _ => {}
    }
    let Some(target) = local_target().await? else {
        bail!("Trame app is not running: bots live in the desktop app");
    };
    let token = target.get("/api/term/token").await?["token"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    let app = App { target, token };
    match args.first().map(String::as_str) {
        Some("list") => {
            let bots = app.call(Method::GET, "/api/agent/bots", None).await?;
            if json_out {
                println!("{bots}");
                return Ok(0);
            }
            for b in bots.as_array().into_iter().flatten() {
                let slack = if b["slackApp"].is_null() {
                    ""
                } else {
                    "  slack"
                };
                println!(
                    "{}  {:<16}  {}{slack}",
                    b["id"].as_str().unwrap_or_default(),
                    b["name"].as_str().unwrap_or_default(),
                    b["provider"].as_str().unwrap_or("claude"),
                );
            }
            Ok(0)
        }
        Some("slack") => {
            let Some(name) = args.get(1) else {
                bail!(USAGE)
            };
            slack(&app, name, &Flags::parse(&args[2..])?).await
        }
        _ => bail!(USAGE),
    }
}

struct App {
    target: Target,
    token: String,
}

impl App {
    async fn call(&self, method: Method, path: &str, body: Option<&Value>) -> Result<Value> {
        let mut body = body.cloned().unwrap_or_else(|| json!({}));
        body["token"] = json!(self.token);
        let sep = if path.contains('?') { '&' } else { '?' };
        let path = format!("{path}{sep}token={}", self.token);
        let send = if method == Method::GET {
            None
        } else {
            Some(&body)
        };
        self.target.request(method, &path, send, Some(SLOW)).await
    }
}

/// The error the app gave, or `e` itself.
fn reason(e: &anyhow::Error) -> String {
    match e.downcast_ref::<RequestFailure>() {
        Some(RequestFailure::Http { body, .. }) => serde_json::from_str::<Value>(body)
            .ok()
            .and_then(|v| v["error"].as_str().map(str::to_owned))
            .unwrap_or_else(|| body.clone()),
        _ => e.to_string(),
    }
}

#[derive(Default, Debug, PartialEq)]
struct Flags {
    team: Option<String>,
    /// an app made outside this command, connected instead of creating one
    app: Option<String>,
    allowed: Vec<String>,
    anyone: bool,
    /// give the app the bot is connected to today's scopes and events
    update: bool,
}

impl Flags {
    fn parse(args: &[String]) -> Result<Self> {
        let mut flags = Self::default();
        let mut args = args.iter();
        while let Some(arg) = args.next() {
            match arg.as_str() {
                "--team" => flags.team = args.next().cloned(),
                "--app" => {
                    let Some(id) = args.next().filter(|id| is_app_id(id)) else {
                        bail!(USAGE)
                    };
                    flags.app = Some(id.clone());
                }
                "--allow" => {
                    let Some(list) = args.next() else {
                        bail!(USAGE)
                    };
                    flags.allowed.extend(members(list));
                }
                "--anyone" => flags.anyone = true,
                "--update" => flags.update = true,
                _ => bail!(USAGE),
            }
        }
        if flags.update
            && flags
                != (Self {
                    update: true,
                    ..Self::default()
                })
        {
            bail!("--update takes no other option: it updates the app the bot is connected to");
        }
        if flags.team.is_some() && flags.app.is_some() {
            bail!("--team picks where a new app is made; --app connects one that exists");
        }
        Ok(flags)
    }
}

fn members(list: &str) -> impl Iterator<Item = String> + '_ {
    list.split([',', ' '])
        .map(str::trim)
        .filter(|u| !u.is_empty())
        .map(str::to_owned)
}

/// Read one line; with the terminal's echo off when `hidden`.
fn ask(prompt: &str, hidden: bool) -> Result<String> {
    eprint!("{prompt}");
    std::io::stderr().flush()?;
    let tty = std::io::stdin().is_terminal();
    let stty = |arg: &str| {
        Command::new("stty")
            .arg(arg)
            .stdin(Stdio::inherit())
            .status()
            .is_ok_and(|s| s.success())
    };
    let quiet = hidden && tty && stty("-echo");
    let mut line = String::new();
    let read = std::io::stdin().lock().read_line(&mut line);
    if quiet {
        stty("echo");
        eprintln!();
    }
    if read? == 0 {
        bail!("no input");
    }
    Ok(line.trim().to_owned())
}

fn visit(url: &str, what: &str) {
    if crate::open::launch(url) {
        eprintln!("  opened {url}");
    } else {
        eprintln!("  open {url}");
    }
    eprintln!("  {what}");
}

async fn slack(app: &App, name: &str, flags: &Flags) -> Result<i32> {
    let bots = app.call(Method::GET, "/api/agent/bots", None).await?;
    let found = bots.as_array().into_iter().flatten().find(|b| {
        b["id"] == name
            || b["name"]
                .as_str()
                .is_some_and(|n| n.eq_ignore_ascii_case(name))
    });
    let Some(bot) = found else {
        bail!("no bot named {name}: see tramecli bot list");
    };
    let (id, name) = (
        bot["id"].as_str().unwrap_or_default(),
        bot["name"].as_str().unwrap_or_default(),
    );
    let base = format!("/api/agent/bots/{id}/slack");
    let status = app.call(Method::GET, &base, None).await?;
    if flags.update {
        if status["connected"] != true {
            bail!("{name} has no Slack app yet: run tramecli bot slack {name}");
        }
        return update_app(app, &base, name).await;
    }
    if status["connected"] == true {
        eprintln!(
            "@{} is already in {}; --update gives its app today's scopes and events, or disconnect it in the app to start over",
            status["botName"].as_str().unwrap_or(name),
            status["teamName"].as_str().unwrap_or_default()
        );
        return Ok(0);
    }
    let made = match &flags.app {
        Some(existing) => {
            eprintln!("1. Connect {name} to the Slack app {existing}");
            app_pages(existing)
        }
        None => create_app(app, &base, name, flags.team.as_deref()).await?,
    };

    eprintln!("2. In Basic Information, generate an App-Level Token");
    visit(
        made["tokensUrl"].as_str().unwrap_or_default(),
        "under App-Level Tokens, Generate Token and Scopes with connections:write, then copy it",
    );
    let app_token = ask("  App-level token (xapp-…, hidden): ", true)?;

    eprintln!("3. Install to Workspace, copy the Bot User OAuth Token");
    visit(
        made["installUrl"].as_str().unwrap_or_default(),
        "Install to Workspace, Allow, then copy the Bot User OAuth Token",
    );
    let bot_token = ask("  Bot token (xoxb-…, hidden): ", true)?;

    let (mut allowed, mut anyone) = (flags.allowed.clone(), flags.anyone);
    if allowed.is_empty() && !anyone {
        eprintln!("4. Choose who may ask");
        let answer = ask(
            "  Slack member IDs (Profile → ⋯ → Copy member ID), or `anyone`: ",
            false,
        )?;
        anyone = answer.eq_ignore_ascii_case("anyone");
        if !anyone {
            allowed = members(&answer).collect();
        }
    }

    let connect = json!({
        "appToken": app_token, "botToken": bot_token, "allowed": allowed, "anyone": anyone,
    });
    let connected = app
        .call(Method::PUT, &base, Some(&connect))
        .await
        .map_err(|e| anyhow::anyhow!(reason(&e)))?;
    eprintln!(
        "@{} is in {}: invite it to a channel and mention it",
        connected["botName"].as_str().unwrap_or(name),
        connected["teamName"].as_str().unwrap_or_default()
    );
    Ok(0)
}

/// POST to the bot's app route, asking for the workspace's configuration token the first time;
/// `body` is given the workspace that token is for.
async fn app_route(app: &App, base: &str, body: impl Fn(Option<&str>) -> Value) -> Result<Value> {
    let path = format!("{base}/app");
    match app.call(Method::POST, &path, Some(&body(None))).await {
        Ok(made) => Ok(made),
        Err(e) if reason(&e).contains("configuration token") => {
            eprintln!("  Trame needs this workspace's app configuration token, once:");
            visit(
                CONFIG_PAGE,
                "under Your App Configuration Tokens, Generate Token for the workspace, then copy the Refresh Token",
            );
            let refresh = ask("  Refresh token (xoxe-…, hidden): ", true)?;
            let held = app
                .call(
                    Method::PUT,
                    "/api/agent/slack/config",
                    Some(&json!({"refreshToken": refresh})),
                )
                .await
                .map_err(|e| anyhow::anyhow!(reason(&e)))?;
            app.call(Method::POST, &path, Some(&body(held["team"].as_str())))
                .await
                .map_err(|e| anyhow::anyhow!(reason(&e)))
        }
        Err(e) => bail!(reason(&e)),
    }
}

/// Give the app `name` is connected to the scopes and events a bot app has today.
async fn update_app(app: &App, base: &str, name: &str) -> Result<i32> {
    let done = app_route(app, base, |_| json!({"update": true})).await?;
    let app_id = done["appId"].as_str().unwrap_or_default();
    if done["updated"] != true {
        eprintln!("{name}'s app {app_id} already has today's scopes and events");
    } else if done["reinstall"] == true {
        eprintln!("{name}'s app {app_id} gained scopes: reinstall it, its tokens stay the same");
        visit(
            done["installUrl"].as_str().unwrap_or_default(),
            "Reinstall to Workspace, then Allow",
        );
    } else {
        eprintln!("{name}'s app {app_id} is updated; nothing to reinstall");
    }
    Ok(0)
}

/// Create the bot's Slack app, or reuse the one Trame made for it before.
async fn create_app(app: &App, base: &str, name: &str, team: Option<&str>) -> Result<Value> {
    eprintln!("1. Create the {name} app in Slack");
    let made = app_route(app, base, |held| json!({"team": held.or(team)})).await?;
    let app_id = made["appId"].as_str().unwrap_or_default();
    eprintln!(
        "  {} app {app_id}",
        if made["created"] == true {
            "created"
        } else {
            "reusing"
        }
    );

    eprintln!(
        "  optional: Download icon on {name}'s page, then upload it in Basic Information → Display Information"
    );
    Ok(made)
}

/// The token and install pages of an app made outside this command.
fn app_pages(id: &str) -> Value {
    json!({
        "tokensUrl": format!("{CONFIG_PAGE}/{id}/general"),
        "installUrl": format!("{CONFIG_PAGE}/{id}/oauth"),
    })
}

/// A Slack app ID, such as `A0123ABCD`: safe to put in a URL.
fn is_app_id(id: &str) -> bool {
    id.len() > 1
        && id.starts_with('A')
        && id
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(line: &str) -> Vec<String> {
        line.split_whitespace().map(str::to_owned).collect()
    }

    #[test]
    fn flags_say_where_and_who() {
        let cases = [
            ("", Some(Flags::default())),
            (
                "--team T1 --allow U1,U2 --allow U3",
                Some(Flags {
                    team: Some("T1".into()),
                    allowed: vec!["U1".into(), "U2".into(), "U3".into()],
                    ..Flags::default()
                }),
            ),
            (
                "--anyone",
                Some(Flags {
                    anyone: true,
                    ..Flags::default()
                }),
            ),
            (
                "--app A0123ABCD --anyone",
                Some(Flags {
                    app: Some("A0123ABCD".into()),
                    anyone: true,
                    ..Flags::default()
                }),
            ),
            (
                "--update",
                Some(Flags {
                    update: true,
                    ..Flags::default()
                }),
            ),
            ("--update --anyone", None),
            ("--app", None),
            ("--app a0123abcd", None),
            ("--app A0123/../x", None),
            ("--team T1 --app A0123ABCD", None),
            ("--allow", None),
            ("--nope", None),
        ];
        for (line, want) in cases {
            assert_eq!(Flags::parse(&args(line)).ok(), want, "{line}");
        }
    }
}
