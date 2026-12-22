use anyhow::{Context, Result, anyhow, bail};
use reqwest::Method;
use serde_json::{Value, json};
use std::io::Read;
use std::time::{Duration, Instant};
use tokio::task::JoinSet;

use crate::target::{RequestFailure, Target};

const START: &str = "usage: tramecli agent start --on <machine> --in <repo|folder> [--agent <name>] \
     [--count <n>] [--model <model>] [--shared] <prompt…|->";
const READ: &str = "usage: tramecli agent read <run>… --on <machine> [--wait [seconds]]";
const MOST: usize = 20;
// started side by side: enough to be quick, few enough for the other machine
const AT_ONCE: usize = 4;
// 20 s each: a big checkout and an agent slow to get ready fit, within the 5 minutes that machine remembers
const TRIES: usize = 9;
// a call answers within 20 s, or says that machine didn't
const LIMIT: Duration = Duration::from_secs(30);
const WAIT: u64 = 300;

/// The value of `flag`, taken out of `args`.
pub(crate) fn take(args: &mut Vec<String>, flag: &str) -> Result<Option<String>> {
    let Some(at) = args.iter().position(|a| a == flag) else {
        return Ok(None);
    };
    if args.get(at + 1).is_none_or(|v| v.starts_with("--")) {
        bail!("{flag} needs a value");
    }
    args.remove(at);
    Ok(Some(args.remove(at)))
}

/// Splits what follows `start` into its options and the prompt, whose own words are never taken for options.
fn options(mut args: Vec<String>) -> Result<(Vec<String>, Vec<String>)> {
    let mut at = 0;
    while let Some(arg) = args.get(at) {
        at += match arg.as_str() {
            "--shared" => 1,
            "--on" | "--in" | "--agent" | "--model" | "--count" => 2,
            _ => break,
        };
    }
    let prompt = args.split_off(at.min(args.len()));
    let bare = |a: &&String| a.starts_with("--") && !a.contains(char::is_whitespace);
    match prompt.iter().position(|a| bare(&a)) {
        Some(0) => bail!("unknown option {}\n{START}", prompt[0]),
        Some(n) => bail!(
            "{} is in the prompt: options go before it, and a prompt that holds one goes in quotes",
            prompt[n]
        ),
        None => Ok((args, prompt)),
    }
}

/// Whether a failed call says nothing about what the other machine did.
fn unanswered(error: &str) -> bool {
    [
        "no answer from that machine",
        "machine offline",
        "not connected to the hub",
    ]
    .iter()
    .any(|e| error.contains(e))
}

fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or_default()
}

/// Asks the app; a refusal reads as the other machine worded it.
async fn ask(app: &Target, method: Method, path: &str, body: Option<&Value>) -> Result<Value> {
    app.request(method, path, body, Some(LIMIT))
        .await
        .map_err(|e| {
            let said = match e.downcast_ref::<RequestFailure>() {
                Some(RequestFailure::Http { body, .. }) => serde_json::from_str::<Value>(body)
                    .ok()
                    .and_then(|v| v["error"].as_str().map(str::to_owned)),
                _ => None,
            };
            said.map_or(e, |said| anyhow!(said))
        })
}

/// The machine `name` names, by id or label; `server` also finds `server.local` when no other is named so.
fn machine<'a>(fleet: &'a Value, name: &str) -> Result<&'a Value> {
    let short = |s: &str| s.to_lowercase().trim_end_matches(".local").to_owned();
    let all = || fleet.as_array().into_iter().flatten();
    // ids are unique, labels are not
    if let Some(exact) = all().find(|m| text(m, "device") == name) {
        return Ok(exact);
    }
    let near: Vec<_> = all()
        .filter(|m| {
            [text(m, "device"), text(m, "label")]
                .map(short)
                .contains(&short(name))
        })
        .collect();
    if near.len() > 1 {
        let ids: Vec<_> = near.iter().map(|m| text(m, "device")).collect();
        bail!("{name} could be {}: give the exact one", ids.join(" or "));
    }
    near.first().copied().with_context(|| {
        let known: Vec<_> = all().map(|m| text(m, "label")).collect();
        if known.is_empty() {
            "none of your other machines is connected to the hub".to_owned()
        } else {
            format!(
                "no machine named {name}: connected are {}",
                known.join(", ")
            )
        }
    })
}

/// The agent `name` names among those a machine offers, by command, label or `gemini`; without a name, its first.
fn agent<'a>(info: &'a Value, name: Option<&str>) -> Result<&'a Value> {
    let all = || info["agents"].as_array().into_iter().flatten();
    let name = name.map(str::to_lowercase);
    let wanted = |a: &&Value| {
        name.as_deref().is_none_or(|n| {
            let n = if n == "gemini" { "agy" } else { n };
            text(a, "provider") == n || text(a, "label").to_lowercase() == n
        })
    };
    let ready = |a: &&Value| a["refused"].is_null();
    if let Some(a) = all().filter(wanted).find(ready) {
        return Ok(a);
    }
    if let Some(a) = all().find(wanted) {
        bail!(
            "{} can't start there: {}",
            text(a, "label"),
            text(a, "refused")
        );
    }
    let known: Vec<_> = all().map(|a| text(a, "provider")).collect();
    bail!(
        "that agent isn't on that machine: it has {}",
        known.join(", ")
    )
}

/// The folder `name` names among those a machine allows: a path, or a repo by its folder or remote name.
fn folder(info: &Value, name: &str) -> Result<String> {
    if name.starts_with('/') {
        return Ok(name.to_owned());
    }
    let last = |s: &str| s.rsplit('/').next().unwrap_or_default().to_lowercase();
    let repos: Vec<_> = info["folders"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|f| f["main"].is_null())
        .collect();
    let found: Vec<_> = repos
        .iter()
        .filter(|f| {
            let remote = text(f, "remote");
            [last(text(f, "path")), last(remote), remote.to_lowercase()]
                .contains(&name.to_lowercase())
        })
        .map(|f| text(f, "path"))
        .collect();
    match found.as_slice() {
        [one] => Ok((*one).to_owned()),
        [] => {
            let known: Vec<_> = repos.iter().map(|f| text(f, "path")).collect();
            bail!(
                "no repo named {name} there: agents may start in {}",
                known.join(", ")
            )
        }
        many => bail!(
            "several repos are named {name} there, give the path: {}",
            many.join(", ")
        ),
    }
}

/// A branch named after the first words of the prompt.
fn branch(prompt: &str) -> String {
    let words: Vec<String> = prompt
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| !w.is_empty())
        .take(5)
        .map(str::to_lowercase)
        .collect();
    let name: String = words.join("-").chars().take(40).collect();
    format!(
        "agents/{}",
        if name.is_empty() {
            "work"
        } else {
            name.trim_end_matches('-')
        }
    )
}

/// The prompt of agent `n` of `count`: those of one start are told, so that they can share the work.
fn numbered(prompt: &str, n: usize, count: usize) -> String {
    if count == 1 {
        return prompt.to_owned();
    }
    format!("You are agent {n} of {count}, all started with this same prompt.\n\n{prompt}")
}

pub(crate) fn prompt(words: &[String]) -> Result<String> {
    let mut said = words.join(" ");
    if said == "-" {
        said.clear();
        std::io::stdin().read_to_string(&mut said)?;
    }
    Ok(said.trim().to_owned())
}

/// `tramecli agent machines`: where agents can be started, with which agents and in which repos.
pub(crate) async fn machines(app: &Target, json_out: bool) -> Result<i32> {
    let mut fleet = app.get("/api/fleet").await?;
    for m in fleet.as_array_mut().into_iter().flatten() {
        if m["control"] == "control" {
            let path = format!("/api/remote/{}", text(m, "device"));
            match ask(app, Method::GET, &path, None).await {
                Ok(info) => m["offers"] = info,
                Err(e) => m["error"] = json!(e.to_string()),
            }
        }
    }
    if json_out {
        println!("{fleet}");
        return Ok(0);
    }
    for m in fleet.as_array().into_iter().flatten() {
        let state = match (m["control"].as_str(), m["error"].as_str()) {
            (_, Some(error)) => error,
            (Some("control"), _) => "agents can start there",
            (Some("observe"), _) => "watch only",
            _ => "remote control is off there",
        };
        println!("{}  {state}", text(m, "label"));
        let list = |key: &str| m["offers"][key].as_array().cloned().unwrap_or_default();
        for a in list("agents") {
            let refused = a["refused"].as_str().map(|r| format!("  ({r})"));
            println!(
                "  agent  {:<7} {}{}",
                text(&a, "provider"),
                text(&a, "label"),
                refused.unwrap_or_default()
            );
        }
        for f in list("folders").iter().filter(|f| f["main"].is_null()) {
            println!("  repo   {}", text(f, "path"));
        }
    }
    if fleet.as_array().is_none_or(Vec::is_empty) {
        println!("none of your other machines is connected to the hub");
    }
    Ok(0)
}

/// `tramecli agent start`: one or more agents on another machine, each in a worktree of its own.
pub(crate) async fn start(app: &Target, args: Vec<String>, json_out: bool) -> Result<i32> {
    let (mut args, words) = options(args)?;
    let (on, place) = (take(&mut args, "--on")?, take(&mut args, "--in")?);
    let (name, model) = (take(&mut args, "--agent")?, take(&mut args, "--model")?);
    let count = take(&mut args, "--count")?.map_or(Ok(1), |n| n.parse::<usize>());
    let shared = args.iter().any(|a| a == "--shared");
    let count = count
        .ok()
        .filter(|n| (1..=MOST).contains(n))
        .with_context(|| format!("--count goes from 1 to {MOST}"))?;
    let (Some(on), Some(place)) = (on, place) else {
        bail!(START);
    };
    let prompt = prompt(&words)?;
    if prompt.is_empty() {
        bail!(START);
    }
    let fleet = app.get("/api/fleet").await?;
    let machine = machine(&fleet, &on)?;
    let path = format!("/api/remote/{}", text(machine, "device"));
    let info = ask(app, Method::GET, &path, None).await?;
    // it would start the agents and drop the prompt
    if info["prompts"] != true {
        bail!(
            "Trame on {} is too old for this: update it",
            text(machine, "label")
        );
    }
    let agent = agent(&info, name.as_deref())?;
    let mut body = json!({"cwd":folder(&info, &place)?,"provider":agent["provider"]});
    if let Some(account) = agent["account"].as_str() {
        body["account"] = json!(account);
    }
    if let Some(model) = model {
        body["model"] = json!(model);
    }
    if !shared {
        body["worktree"] = json!(branch(&prompt));
    }

    let mut results = vec![Value::Null; count];
    let mut starting = JoinSet::new();
    let mut next = 0;
    while next < count || !starting.is_empty() {
        while next < count && starting.len() < AT_ONCE {
            let (app, path, mut body) = (app.clone(), format!("{path}/runs"), body.clone());
            body["text"] = json!(numbered(&prompt, next + 1, count));
            starting.spawn(async move { (next, start_one(&app, &path, body).await) });
            next += 1;
        }
        if let Some(done) = starting.join_next().await {
            let (n, started) = done?;
            results[n] = started.unwrap_or_else(|e| json!({"error":e.to_string()}));
        }
    }
    let failed = results.iter().filter(|r| !r["error"].is_null()).count();
    if json_out {
        println!("{}", Value::Array(results));
        return Ok(i32::from(failed > 0));
    }
    let label = text(machine, "label");
    println!(
        "{} of {count} {} agents started on {label}",
        count - failed,
        text(agent, "label")
    );
    for r in &results {
        match r["error"].as_str() {
            Some(error) => println!("  not started: {error}"),
            None => println!("  {}  {}", text(r, "id"), text(r, "cwd")),
        }
    }
    if failed < count {
        println!("follow them: tramecli agent read <run>… --on {label} --wait");
    }
    Ok(i32::from(failed > 0))
}

/// One request; asked again under the same id while that machine doesn't answer, so it happens once.
async fn start_one(app: &Target, path: &str, mut body: Value) -> Result<Value> {
    body["cmdId"] = json!(uuid::Uuid::new_v4().to_string());
    let mut tries = 1;
    loop {
        match ask(app, Method::POST, path, Some(&body)).await {
            Err(e) if unanswered(&e.to_string()) => {
                if tries == TRIES {
                    bail!(
                        "no answer from that machine, but it may have gone through: look at \
                         `tramecli agent list --on …` before asking again"
                    );
                }
                tries += 1;
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
            answer => return answer,
        }
    }
}

/// `tramecli agent read`: where runs of another machine stand, and their last answers.
pub(crate) async fn read(app: &Target, mut args: Vec<String>, json_out: bool) -> Result<i32> {
    let on = take(&mut args, "--on")?.context(READ)?;
    let mut wait = None;
    if let Some(at) = args.iter().position(|a| a == "--wait") {
        args.remove(at);
        let seconds = args.get(at).and_then(|s| s.parse().ok());
        if seconds.is_some() {
            args.remove(at);
        }
        wait = Some(Duration::from_secs(seconds.unwrap_or(WAIT)));
    }
    if args.is_empty() {
        bail!(READ);
    }
    let fleet = app.get("/api/fleet").await?;
    let base = format!("/api/remote/{}/runs", text(machine(&fleet, &on)?, "device"));
    let since = Instant::now();
    let mut results: Vec<Value> = vec![Value::Null; args.len()];
    loop {
        // all of them each time: one that waited for the user goes on once they answered
        let mut asking = JoinSet::new();
        for (n, run) in args.iter().cloned().enumerate() {
            let (app, path) = (app.clone(), format!("{base}/{run}"));
            asking.spawn(async move {
                let report = ask(&app, Method::GET, &path, None).await;
                (
                    n,
                    report.unwrap_or_else(|e| json!({"id":run,"error":e.to_string()})),
                )
            });
        }
        while let Some(done) = asking.join_next().await {
            let (n, report) = done?;
            results[n] = report;
        }
        if results.iter().all(settled) || wait.is_none_or(|w| since.elapsed() >= w) {
            break;
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
    let left = results.iter().filter(|r| !settled(r)).count();
    let failed = results
        .iter()
        .any(|r| !r["error"].is_null() || r["status"] == "failed" || failed_turn(r).is_some());
    if json_out {
        println!("{}", Value::Array(results));
    } else {
        for r in &results {
            println!("# {}  {}", text(r, "id"), state(r));
            if let Some(answer) = r["answer"].as_str() {
                println!("{}\n", answer.trim());
            }
        }
    }
    // still working once the wait is over, or one that failed
    Ok(if wait.is_some() && left > 0 {
        2
    } else {
        i32::from(failed)
    })
}

/// Whether a report will not change by itself: done, stopped, waiting for the user, or gone.
fn settled(report: &Value) -> bool {
    if let Some(error) = report["error"].as_str() {
        return !unanswered(error);
    }
    report["waiting"] == true
        || matches!(text(report, "status"), "stopped" | "failed")
        || (report["status"] == "ready" && report["queued"] == 0)
}

fn state(report: &Value) -> String {
    if let Some(error) = report["error"].as_str() {
        return error.to_owned();
    }
    if let Some(why) = failed_turn(report) {
        return format!("failed: {}", why.lines().next().unwrap_or_default());
    }
    if report["waiting"] == true {
        return "waiting for the user: approvals are answered in Trame".to_owned();
    }
    match text(report, "status") {
        "ready" if report["queued"] == 0 => "done",
        "ready" | "starting" => "starting",
        "stopped" => "stopped",
        "failed" => "failed: open it in Trame",
        _ => "working",
    }
    .to_owned()
}

/// Why the last turn of a run failed, once nothing follows it.
fn failed_turn(report: &Value) -> Option<&str> {
    report["failed"]
        .as_str()
        .filter(|_| report["status"] == "ready" && report["queued"] == 0)
}

/// `tramecli agent list --on`: the agent-view runs of another machine.
pub(crate) async fn list(app: &Target, on: &str, json_out: bool) -> Result<i32> {
    let fleet = app.get("/api/fleet").await?;
    let runs: Vec<_> = machine(&fleet, on)?["agents"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|a| a["kind"] == "run")
        .collect();
    if json_out {
        println!("{}", json!(runs));
        return Ok(0);
    }
    for r in runs {
        let state = match r["waiting"].as_str() {
            Some(waiting) => waiting,
            None if r["busy"] == true => "working",
            None if r["asleep"] == true => "stopped",
            None => "ready",
        };
        println!(
            "{}  {:<6}  {state:<10}  {}",
            text(r, "id"),
            text(r, "agent"),
            text(r, "title")
        );
    }
    Ok(0)
}

/// `tramecli agent send --on`: a message for a run of another machine.
pub(crate) async fn send(app: &Target, on: &str, run: &str, said: &str) -> Result<i32> {
    let fleet = app.get("/api/fleet").await?;
    let path = format!(
        "/api/remote/{}/runs/{run}/inbox",
        text(machine(&fleet, on)?, "device")
    );
    start_one(app, &path, json!({"text":said})).await?;
    println!("sent to {run} on {on}");
    Ok(0)
}
