use std::io::{BufRead, IsTerminal, Write};
use std::process::{Command, Stdio};
use std::time::Duration;

use anyhow::{Result, bail};
use reqwest::Method;
use serde_json::{Value, json};

use crate::target::{RequestFailure, Target, local_target};

const USAGE: &str = "usage: tramecli bot list | share <bot> --zone <zone> | machines <bot> | enable <bot> | disable <bot> | unshare <bot> | export <bot> [file] [--url <base>] | import [file] [--bot <name>] [--dry-run] [--replace] [--url <base>] | slack <bot> [--team <T…> | --app <A…>] [--allow <U…,U…> | --anyone] | slack <bot> --update | tool <bot> <name> [--host <h>]… [--env <VAR>]… [--set <K=V>]… [--program <path>] | tool <bot> gcx --mint [--host <h>]… | tool <bot> <name> --remove | tools <bot>";
const CONFIG_PAGE: &str = "https://api.slack.com/apps";
/// connecting checks both tokens with Slack
const SLOW: Duration = Duration::from_secs(30);
/// minting runs gcx up to six times, 30 s each at most
const MINTING: Duration = Duration::from_secs(200);

/// `tramecli bot`: list the bots, give one its own Slack app, or its sandbox tools.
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
        bail!("Start Trame or trame-node on this machine first");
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
        Some("share" | "machines" | "enable" | "disable" | "unshare") => {
            machines(&app, args, json_out).await
        }
        Some("slack") => {
            let Some(name) = args.get(1) else {
                bail!(USAGE)
            };
            slack(&app, name, &Flags::parse(&args[2..])?).await
        }
        Some("tool") => {
            let (Some(bot), Some(name)) = (args.get(1), args.get(2)) else {
                bail!(USAGE)
            };
            tool(&app, bot, name, &ToolFlags::parse(&args[3..])?, json_out).await
        }
        Some("tools") => {
            let (Some(bot), None) = (args.get(1), args.get(2)) else {
                bail!(USAGE)
            };
            tools(&app, bot, json_out).await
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
        self.call_within(SLOW, method, path, body).await
    }

    async fn call_within(
        &self,
        limit: Duration,
        method: Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<Value> {
        let mut body = body.cloned().unwrap_or_else(|| json!({}));
        body["token"] = json!(self.token);
        let sep = if path.contains('?') { '&' } else { '?' };
        let path = format!("{path}{sep}token={}", self.token);
        let send = if method == Method::GET {
            None
        } else {
            Some(&body)
        };
        self.target.request(method, &path, send, Some(limit)).await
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

/// The id and name of the bot called `name` (or holding that id).
async fn find_bot(app: &App, name: &str) -> Result<(String, String)> {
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
    let text = |k: &str| bot[k].as_str().unwrap_or_default().to_owned();
    Ok((text("id"), text("name")))
}

#[derive(Default, Debug, PartialEq)]
struct ToolFlags {
    hosts: Vec<String>,
    env: Vec<String>,
    set: Vec<(String, String)>,
    program: Option<String>,
    /// Trame creates the token
    mint: bool,
    remove: bool,
}

impl ToolFlags {
    fn parse(args: &[String]) -> Result<Self> {
        let mut flags = Self::default();
        let mut args = args.iter();
        while let Some(arg) = args.next() {
            if arg == "--remove" {
                flags.remove = true;
                continue;
            }
            if arg == "--mint" {
                flags.mint = true;
                continue;
            }
            let Some(value) = args.next() else {
                bail!(USAGE)
            };
            match arg.as_str() {
                "--host" => flags.hosts.push(value.clone()),
                "--env" => flags.env.push(value.clone()),
                "--set" => {
                    let Some((k, v)) = value.split_once('=') else {
                        bail!(USAGE)
                    };
                    flags.set.push((k.to_owned(), v.to_owned()));
                }
                "--program" => flags.program = Some(value.clone()),
                _ => bail!(USAGE),
            }
        }
        if flags.remove
            && flags
                != (Self {
                    remove: true,
                    ..Self::default()
                })
        {
            bail!("--remove takes no other option");
        }
        if flags.mint
            && flags
                != (Self {
                    mint: true,
                    hosts: flags.hosts.clone(),
                    ..Self::default()
                })
        {
            bail!("--mint takes no other option than --host");
        }
        Ok(flags)
    }

    /// The save request: only what was asked, so the rest is kept or taken from the preset.
    fn body(&self, secret: &str) -> Value {
        let mut body = json!({});
        if !self.hosts.is_empty() {
            body["hosts"] = json!(self.hosts);
        }
        if !self.env.is_empty() {
            body["env"] = json!(self.env);
        }
        if !self.set.is_empty() {
            body["vars"] = self
                .set
                .iter()
                .map(|(k, v)| (k.clone(), json!(v)))
                .collect::<serde_json::Map<_, _>>()
                .into();
        }
        if let Some(program) = &self.program {
            body["program"] = json!(program);
        }
        if !secret.is_empty() {
            body["secret"] = json!(secret);
        }
        body
    }
}

/// The strings of a JSON list, joined.
fn joined(list: &Value) -> String {
    list.as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>()
        .join(", ")
}

async fn tool(app: &App, bot: &str, name: &str, flags: &ToolFlags, json_out: bool) -> Result<i32> {
    // the name goes into the URL
    if name.is_empty()
        || !name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        bail!("a tool name is a-z, 0-9 and inner dashes, up to 32 characters");
    }
    let (id, bot) = find_bot(app, bot).await?;
    let path = format!("/api/agent/bots/{id}/tools/{name}");
    if flags.remove {
        app.call(Method::DELETE, &path, None)
            .await
            .map_err(|e| anyhow::anyhow!(reason(&e)))?;
        eprintln!("{name} is removed from {bot}");
        return Ok(0);
    }
    let saved = if flags.mint {
        let (path, body) = (format!("{path}/mint"), flags.body(""));
        app.call_within(MINTING, Method::POST, &path, Some(&body))
            .await
    } else {
        let secret = ask(&format!("Token for {name} (hidden): "), true)?;
        app.call(Method::PUT, &path, Some(&flags.body(&secret)))
            .await
    };
    let saved = saved.map_err(|e| anyhow::anyhow!(reason(&e)))?;
    if json_out {
        println!("{saved}");
        return Ok(0);
    }
    let (hosts, env) = (joined(&saved["hosts"]), joined(&saved["env"]));
    println!("{name}");
    println!("  hosts: {hosts}");
    for (k, v) in saved["vars"].as_object().into_iter().flatten() {
        println!("  {k}={}", v.as_str().unwrap_or_default());
    }
    if let Some(program) = saved["program"].as_str() {
        println!("  program: {program}");
    }
    let held = if env.is_empty() {
        let placeholder = saved["placeholder"].as_str().unwrap_or_default();
        format!("{placeholder} stands for the token")
    } else {
        format!("{env} holds a placeholder")
    };
    if hosts.is_empty() {
        println!(
            "In {bot}'s sandbox, {held}. {name} has no host yet, so its token goes nowhere: \
             let {bot} use it once, see what was blocked with `tramecli bot tools {bot}`, then add --host."
        );
    } else {
        println!("In {bot}'s sandbox, {held}; Trame sends the real token to {hosts} only.");
    }
    Ok(0)
}

async fn machines(app: &App, args: &[String], json_out: bool) -> Result<i32> {
    let Some(name) = args.get(1) else {
        bail!(USAGE)
    };
    let action = match args[0].as_str() {
        "share" if args.len() == 4 && args[2] == "--zone" => {
            Some(json!({"action":"share","zone":args[3]}))
        }
        "enable" | "disable" if args.len() == 2 => {
            Some(json!({"action":"enable","enabled":args[0]=="enable"}))
        }
        "unshare" if args.len() == 2 => Some(json!({"action":"unshare"})),
        "machines" if args.len() == 2 => None,
        _ => bail!(USAGE),
    };
    let (id, bot) = find_bot(app, name).await?;
    if let Some(action) = action {
        app.call(
            Method::POST,
            &format!("/api/agent/bots/{id}/sharing"),
            Some(&action),
        )
        .await
        .map_err(|e| anyhow::anyhow!(reason(&e)))?;
    }
    let status = app
        .call(Method::GET, "/api/agent/bots/sharing", None)
        .await?;
    let shared = &status["bots"][&id];
    if json_out {
        println!("{shared}");
    } else if shared.is_null() {
        println!("{bot} is local to this machine.");
    } else {
        let here = shared["device"].as_str().unwrap_or_default();
        let readiness = if shared["enabled"] != true {
            "disabled"
        } else if shared["online"] != true {
            "hub offline"
        } else {
            shared["problem"].as_str().unwrap_or("ready")
        };
        println!("{here} (this machine)  {readiness}");
        for m in shared["devices"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|m| m["device"] != here)
        {
            let label = m["device"].as_str().unwrap_or_default();
            let state = if m["online"] != true {
                "offline"
            } else if m["enabled"] != true {
                "disabled"
            } else if m["ready"] == true {
                "ready"
            } else {
                m["reason"].as_str().unwrap_or("waiting")
            };
            println!("{label}  {state}");
        }
    }
    Ok(0)
}

async fn tools(app: &App, bot: &str, json_out: bool) -> Result<i32> {
    let (id, _) = find_bot(app, bot).await?;
    let list = app
        .call(Method::GET, &format!("/api/agent/bots/{id}/tools"), None)
        .await
        .map_err(|e| anyhow::anyhow!(reason(&e)))?;
    if json_out {
        println!("{list}");
        return Ok(0);
    }
    for t in list.as_array().into_iter().flatten() {
        if let Some(problem) = t["problem"].as_str() {
            println!("{:<12}  {problem}", t["name"].as_str().unwrap_or_default());
            continue;
        }
        let vars = t["env"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .chain(
                t["vars"]
                    .as_object()
                    .into_iter()
                    .flat_map(|o| o.keys().map(String::as_str)),
            )
            .collect::<Vec<_>>()
            .join(", ");
        println!(
            "{:<12}  {}  {vars}  {}",
            t["name"].as_str().unwrap_or_default(),
            joined(&t["hosts"]),
            t["program"].as_str().unwrap_or_default(),
        );
    }
    let blocked = app
        .call(Method::GET, &format!("/api/agent/bots/{id}/blocked"), None)
        .await
        .map_err(|e| anyhow::anyhow!(reason(&e)))?;
    let blocked: Vec<&str> = blocked
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|b| b["host"].as_str())
        .collect();
    if !blocked.is_empty() {
        println!("blocked in its runs: {}", blocked.join(", "));
    }
    Ok(0)
}

async fn slack(app: &App, name: &str, flags: &Flags) -> Result<i32> {
    let (id, name) = find_bot(app, name).await?;
    let (id, name) = (id.as_str(), name.as_str());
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
    fn tool_flags_send_only_what_was_asked() {
        let cases = [
            ("", Some((false, json!({"secret":"s"})))),
            (
                "--mint --host a.com",
                Some((true, json!({"hosts":["a.com"],"secret":"s"}))),
            ),
            ("--mint --env TOKEN", None),
            ("--mint --remove", None),
            (
                "--host a.com --host b.com --env TOKEN --set K=a=b --program gcx",
                Some((
                    false,
                    json!({
                        "hosts":["a.com","b.com"],"env":["TOKEN"],"vars":{"K":"a=b"},
                        "program":"gcx","secret":"s",
                    }),
                )),
            ),
            ("--set K", None),
            ("--host", None),
            ("--remove --env TOKEN", None),
            ("--token x", None),
        ];
        for (line, want) in cases {
            let got = ToolFlags::parse(&args(line)).ok();
            let got = got.map(|f| (f.mint, f.body("s")));
            assert_eq!(got, want, "{line}");
        }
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
