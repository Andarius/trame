//! Calls between one user's machines, through the hub: what to ask another one, and what this one answers.

use super::{folders::Places, grant, handoff, hub_send, images, work};
use crate::{agent, sync::Sync};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    future::Future,
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{OnceCell, oneshot};

/// What a call came to: its result, or why it was refused.
pub(super) type Answer = Result<Value, String>;

const TIMEOUT: Duration = Duration::from_secs(20);
/// For a request whose target asks this machine something back before it answers.
pub(super) const NESTED: Duration = Duration::from_mins(1);
pub(super) const NO_HUB: &str = "not connected to the hub";
pub(super) const NO_ANSWER: &str =
    "no answer from that machine: try again, it won't start a second agent";
// how long a repeated request gets its first result back, and how many are remembered
const REMEMBER: Duration = Duration::from_mins(5);
const REMEMBERED: usize = 256;

// the hub's word for a machine that isn't connected, or left before it answered
const OFFLINE: &str = "machine offline";

static CALLS: LazyLock<Mutex<HashMap<String, oneshot::Sender<Answer>>>> =
    LazyLock::new(Mutex::default);
static DONE: Mutex<VecDeque<Done>> = Mutex::new(VecDeque::new());

/// A request already taken: the machine and command it came as, and its result once there is one.
struct Done {
    key: (String, String),
    at: Instant,
    result: Arc<OnceCell<Value>>,
}

/// Fails the calls still waiting: their answers can't come any more.
pub(super) fn disconnected() {
    CALLS.lock().unwrap().clear();
}

/// Asks `node` to do `op`; a retry with the same `cmd` never does it twice.
pub(super) async fn call(node: &str, op: &str, cmd: &str, params: Value) -> Answer {
    call_within(TIMEOUT, node, op, cmd, params).await
}

pub(super) async fn call_within(
    limit: Duration,
    node: &str,
    op: &str,
    cmd: &str,
    params: Value,
) -> Answer {
    let req = uuid::Uuid::new_v4().to_string();
    let (tx, rx) = oneshot::channel();
    CALLS.lock().unwrap().insert(req.clone(), tx);
    let sent = hub_send(
        &json!({"type":"rpc.req","reqId":req,"to":node,"cmdId":cmd,"op":op,"params":params}),
    );
    let answer = if sent {
        match tokio::time::timeout(limit, rx).await {
            Ok(Ok(answer)) => answer,
            _ => Err(NO_ANSWER.to_owned()),
        }
    } else {
        Err(NO_HUB.to_owned())
    };
    CALLS.lock().unwrap().remove(&req);
    answer
}

/// Whether a failed call says nothing about what the other machine did.
pub(super) fn unanswered(error: &str) -> bool {
    [NO_ANSWER, NO_HUB, OFFLINE].contains(&error)
}

/// Handles one `rpc.*` message the hub sent this machine.
pub(super) fn handle(sync: &Sync, message: &Value) {
    let Some(req) = message["reqId"].as_str().map(str::to_owned) else {
        return;
    };
    match message["type"].as_str() {
        Some("rpc.res") => {
            if let Some(tx) = CALLS.lock().unwrap().remove(&req) {
                let _ = tx.send(match message["error"].as_str() {
                    Some(error) => Err(error.to_owned()),
                    None => Ok(message["result"].clone()),
                });
            }
        }
        Some("rpc.req") => {
            let (sync, message) = (sync.clone(), message.clone());
            tokio::spawn(async move {
                let mut reply = json!({"type":"rpc.res","reqId":req});
                match answer(&sync, &message).await {
                    Ok(result) => reply["result"] = result,
                    Err(error) => reply["error"] = json!(error),
                }
                hub_send(&reply);
            });
        }
        _ => {}
    }
}

/// The target side: this machine's setting decides on every request, but a repeated one first learns
/// what came of it: refused instead, its sender would take a started agent for one that never was.
async fn answer(sync: &Sync, message: &Value) -> Answer {
    let from = message["from"].as_str().unwrap_or("another machine");
    let params = &message["params"];
    let cmd = || {
        message["cmdId"]
            .as_str()
            .filter(|c| !c.is_empty() && c.len() <= 128)
            .ok_or("the request has no command id")
    };
    match message["op"].as_str() {
        Some("machine.info") => {
            permitted(sync)?;
            info(sync).await
        }
        Some("run.start") => once(from, cmd()?, start(sync, from, params)).await,
        Some("run.read") => read(sync, params),
        Some("run.say") => once(from, cmd()?, async { say(sync, from, params) }).await,
        // for a prompt, which then comes through the run's stream
        Some("run.attach") => {
            permitted(sync)?;
            images::attach(sync, &run(params)?, params).await
        }
        Some("run.detach") => {
            permitted(sync)?;
            run(params)?.drop_image(params["image"].as_str().unwrap_or_default());
            Ok(Value::Null)
        }
        Some("move.offer") => {
            let there = handoff::offer(sync, from, params).await;
            if there.is_err() {
                grant::answered(from, params, false);
            }
            there
        }
        Some("run.adopt") => {
            let there = once(from, cmd()?, handoff::adopt(sync, from, params)).await;
            grant::answered(from, params, there.is_ok());
            there
        }
        // the machine that asks is the one the run goes to
        Some("move.preview") => {
            permitted(sync)?;
            handoff::preview(from, &run(params)?.id, params["grant"].as_str()).await
        }
        Some("run.send") => {
            let work = async {
                permitted(sync)?;
                prompt(params)?;
                let name = params["label"].as_str().unwrap_or(from);
                handoff::begin(sync, from, &run(params)?.id, params)
                    .await
                    .map_err(|e| handoff::told(name, &e))
            };
            once(from, cmd()?, work).await
        }
        Some("move.cancel") => {
            permitted(sync)?;
            handoff::call_off(&run(params)?.id)
        }
        _ => Err("that machine's Trame doesn't know this request: update it".to_owned()),
    }
}

/// Whether other machines may start agents here now.
pub(super) fn permitted(sync: &Sync) -> Result<(), String> {
    match super::allowed(sync) {
        "control" => Ok(()),
        "observe" => Err("that machine only lets others watch its agents".to_owned()),
        _ => Err(super::OFF.to_owned()),
    }
}

/// Runs `work` for a command seen for the first time; a repeat waits for, then gets, the same result.
/// A failure is not remembered, so trying again really tries.
async fn once(from: &str, cmd: &str, work: impl Future<Output = Answer>) -> Answer {
    let key = (from.to_owned(), cmd.to_owned());
    let result = {
        let mut done = DONE.lock().unwrap();
        done.retain(|d| d.at.elapsed() < REMEMBER);
        if let Some(known) = done.iter().find(|d| d.key == key) {
            known.result.clone()
        } else {
            if done.len() >= REMEMBERED {
                done.pop_front();
            }
            let result = Arc::new(OnceCell::new());
            done.push_back(Done {
                key,
                at: Instant::now(),
                result: result.clone(),
            });
            result
        }
    };
    result.get_or_try_init(|| work).await.cloned()
}

/// The agents and folders this machine offers to a start from another one.
async fn info(sync: &Sync) -> Answer {
    let places = Places::read(sync).await?;
    let sandboxed = super::sandboxed(sync);
    crate::blocking::spawn(move || {
        json!({"agents":agent::offered(sandboxed),"folders":places.list(),"sandboxed":sandboxed,"prompts":true})
    })
    .await
    .map_err(|e| format!("could not list that machine's agents: {e}"))
}

/// The most text a prompt from another machine holds.
const PROMPT: usize = 60 << 10;

fn prompt(params: &Value) -> Result<&str, String> {
    let text = params["text"].as_str().unwrap_or_default();
    if text.len() > PROMPT {
        return Err("that prompt is too long for another machine".to_owned());
    }
    Ok(text)
}

/// Starts an agent in `cwd`, or in a `worktree` of its own named so, and gives it `text` once it is ready.
#[allow(clippy::print_stderr, reason = "stderr is the app log")]
async fn start(sync: &Sync, from: &str, params: &Value) -> Answer {
    permitted(sync)?;
    let cwd = Places::read(sync)
        .await?
        .vet(params["cwd"].as_str().unwrap_or_default())?;
    if super::bypasses(params["mode"].as_str().unwrap_or_default()) {
        return Err(super::BYPASS.to_owned());
    }
    let text = prompt(params)?;
    let (own, cwd) = match params["worktree"].as_str().map(str::to_owned) {
        Some(name) => {
            let (own, cwd) = handoff::off(move || work::fresh(&cwd, &name)).await?;
            (Some(own), cwd)
        }
        None => (None, cwd),
    };
    // it may have been turned off while the worktree was made
    let started = match permitted(sync) {
        Ok(()) => agent::start_for(sync, from, cwd, params, super::sandboxed(sync)).await,
        Err(error) => Err(error),
    };
    // a start with a prompt answers for the agent too: signed out or misconfigured, it never gets ready
    let started = match started {
        Ok(run) if !text.is_empty() => agent::ready(run).await,
        started => started,
    };
    let run = match started {
        Ok(run) => run,
        Err(error) => {
            if let Some(own) = own {
                let _ = handoff::off(move || {
                    own.discard();
                    Ok(())
                })
                .await;
            }
            return Err(error);
        }
    };
    eprintln!(
        "remote control: {from} started {} in {}",
        run.provider.name(),
        run.cwd.display()
    );
    run.say(from, text);
    let mut started = run.summary();
    started["branch"] = json!(own.map(|o| o.branch));
    Ok(started)
}

/// Where a run stands and what it answered last: as much as watching it shows.
fn read(sync: &Sync, params: &Value) -> Answer {
    if super::allowed(sync) == "off" {
        return Err(super::OFF.to_owned());
    }
    Ok(run(params)?.report())
}

/// Leaves a message in a run's inbox: it starts a turn once the agent is free.
fn say(sync: &Sync, from: &str, params: &Value) -> Answer {
    permitted(sync)?;
    let text = prompt(params)?;
    if text.trim().is_empty() {
        return Err("the message is empty".to_owned());
    }
    let run = run(params)?;
    // an agent may be the one asking: it reaches no bot, nor an agent the user lets do anything here
    if run.started_from().is_none() || run.bot().is_some() {
        return Err(
            "only an agent started from another machine takes messages from one".to_owned(),
        );
    }
    if run.launch()["mode"].as_str().is_some_and(super::bypasses) {
        return Err("that agent approves everything: write to it on that machine".to_owned());
    }
    let queued = run.deliver(from, text, Some(from))?;
    Ok(json!({"queued":queued}))
}

fn run(params: &Value) -> Result<Arc<agent::run::Run>, String> {
    params["run"]
        .as_str()
        .and_then(agent::get)
        .ok_or_else(|| super::NO_SUCH_RUN.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn a_repeated_command_runs_once_and_a_failed_one_again() {
        let ran = AtomicUsize::new(0);
        let work = |result: Answer| {
            let ran = &ran;
            async move {
                tokio::time::sleep(Duration::from_millis(5)).await;
                ran.fetch_add(1, Ordering::SeqCst);
                result
            }
        };
        assert!(once("a", "c1", work(Err("no".into()))).await.is_err());
        // two at once, then one later: a single start, the same answer
        let (x, y) = tokio::join!(
            once("a", "c1", work(Ok(json!(1)))),
            once("a", "c1", work(Ok(json!(2))))
        );
        let z = once("a", "c1", work(Ok(json!(3)))).await;
        assert_eq!((&x, &y), (&z, &z));
        assert_eq!(ran.load(Ordering::SeqCst), 2);
        // another machine's command of the same id is its own
        assert_eq!(once("b", "c1", work(Ok(json!(4)))).await, Ok(json!(4)));
    }
}
