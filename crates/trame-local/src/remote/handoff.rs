//! Moving a run to another of the user's machines: its conversation and its checkout's unpushed work.
//! The source only pauses its run until the target says the agent goes on there, so nothing is lost on the way.

use super::{
    folders::Places,
    rpc::{self, Answer},
    work,
};
use crate::{
    agent::{
        self,
        run::{Leave, Move, Phase, Provider, Run},
    },
    blocking, repos, settings,
    sync::Sync,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    path::{Component, Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

/// The largest package sent, the conversation included; the hub takes a little more.
const MAX_PACKAGE: usize = 120 << 20;
const UPLOAD: Duration = Duration::from_mins(5);
const DOWNLOAD: Duration = Duration::from_mins(2);
// how long the source keeps asking a target that stopped answering
const ARRIVE: Duration = Duration::from_mins(3);
const RETRY: Duration = Duration::from_secs(3);
const STOP: Duration = Duration::from_secs(10);
const NOT_HERE: &str = "no such run on this computer";

/// One worktree is made at a time: two runs of one folder must not settle on the same names.
static UNPACKING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

type Result<T> = std::result::Result<T, String>;

/// What travels besides the bytes; it opens the package as one line of JSON.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Head {
    provider: String,
    session: String,
    /// the transcript's file name
    name: String,
    remote: String,
    branch: Option<String>,
    /// where the agent worked in the checkout
    sub: String,
    /// that folder's full path on the machine it left
    cwd: String,
    launch: Value,
    /// what to say to the agent once it is there
    text: String,
    /// the transcript's length; the bundle follows it
    transcript: usize,
}

#[derive(Debug, PartialEq)]
struct Package {
    head: Head,
    transcript: Vec<u8>,
    bundle: Vec<u8>,
}

impl Package {
    fn bytes(&self) -> Result<Vec<u8>> {
        let mut out = serde_json::to_vec(&self.head).map_err(|e| e.to_string())?;
        out.push(b'\n');
        out.extend_from_slice(&self.transcript);
        out.extend_from_slice(&self.bundle);
        if out.len() > MAX_PACKAGE {
            return Err(format!(
                "this conversation is too long to move: {} MB of transcript, and a move carries {} MB",
                self.transcript.len() >> 20,
                MAX_PACKAGE >> 20
            ));
        }
        Ok(out)
    }

    fn parse(bytes: &[u8]) -> Result<Self> {
        const DAMAGED: &str = "the package is damaged";
        let end = bytes.iter().position(|b| *b == b'\n').ok_or(DAMAGED)?;
        let head: Head = serde_json::from_slice(&bytes[..end]).map_err(|_| DAMAGED)?;
        let rest = &bytes[end + 1..];
        if head.transcript > rest.len() {
            return Err(DAMAGED.to_owned());
        }
        // a path below the checkout, never out of it
        let inside = Path::new(&head.sub)
            .components()
            .all(|c| matches!(c, Component::Normal(_)));
        if !inside {
            return Err(DAMAGED.to_owned());
        }
        let (transcript, bundle) = rest.split_at(head.transcript);
        Ok(Self {
            transcript: transcript.to_vec(),
            bundle: bundle.to_vec(),
            head,
        })
    }
}

/// A private temp folder, gone when dropped.
struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Result<Self> {
        use std::os::unix::fs::DirBuilderExt as _;
        let path = std::env::temp_dir().join(format!("trame-move-{}", uuid::Uuid::new_v4()));
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&path)
            .map_err(|e| format!("could not make a temp folder: {e}"))?;
        Ok(Self(path))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Runs git or file work off the async runtime.
async fn off<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    blocking::spawn(f)
        .await
        .map_err(|e| format!("could not run: {e}"))?
}

/// The agents whose conversations can go on elsewhere.
fn movable(name: &str) -> Result<Provider> {
    match Provider::parse(name) {
        Some(p @ (Provider::Claude | Provider::Codex)) => Ok(p),
        _ => Err("only Claude Code and Codex conversations can move".to_owned()),
    }
}

fn repo_name(remote: &str) -> &str {
    remote.rsplit('/').next().unwrap_or(remote)
}

/// The run `id` if it may leave, and its checkout's remote.
fn leaving(id: &str) -> Result<(Arc<Run>, String)> {
    let run = agent::get(id).ok_or(NOT_HERE)?;
    movable(run.provider.name())?;
    if run.sandboxed() || run.bot().is_some() {
        return Err("a bot's run stays on its machine".to_owned());
    }
    let remote = repos::identity(&run.cwd.to_string_lossy())
        .map(|i| i.remote)
        .ok_or("this folder has no git remote to find its checkout by there")?;
    Ok((run, remote))
}

async fn ask(node: &str, run: &Run, remote: &str) -> Answer {
    let params = json!({"provider":run.provider.name(),"remote":remote});
    rpc::call(node, "move.offer", "", params).await
}

/// What moving the run `id` to `node` would carry, and why it can't if so: `{here, there}`, each maybe an `{error}`.
pub(super) async fn preview(node: &str, id: &str) -> Answer {
    let (owned, asked) = (id.to_owned(), node.to_owned());
    let found = off(move || {
        let (run, remote) = leaving(&owned)?;
        Ok((work::survey(&run.cwd), run, remote))
    })
    .await;
    let (survey, run, remote) = match found {
        Ok(found) => found,
        Err(error) => return Ok(json!({"here":{"error":error}})),
    };
    let here = match survey {
        Ok(s) => json!({"branch":s.branch,"commits":s.commits,"changed":s.changed,"added":s.added}),
        Err(error) => json!({"error":error}),
    };
    let there = match ask(&asked, &run, &remote).await {
        Ok(offer) => json!({"checkout":offer["checkout"]}),
        Err(error) => json!({"error":error}),
    };
    Ok(json!({"here":here,"there":there}))
}

/// Starts moving the run `id` to `node` once its turn ends; asked again after an unsure end, it finds out.
pub(super) async fn begin(sync: &Sync, node: &str, id: &str, body: &Value) -> Answer {
    let owned = id.to_owned();
    let (run, remote) = off(move || leaving(&owned)).await?;
    let label = body["label"].as_str().filter(|l| !l.is_empty());
    let to = Move {
        ticket: uuid::Uuid::new_v4(),
        to: node.to_owned(),
        label: label.unwrap_or(node).to_owned(),
        phase: Phase::Waiting,
        handoff: None,
        run: None,
        error: None,
    };
    if run.moving().is_some_and(|m| m.phase == Phase::Unsure) {
        let to = run.claim_move(to)?;
        tokio::spawn(arrive(sync.clone(), run, to, false));
        return Ok(json!({"ok":true}));
    }
    // a refusal known now is told now, before the agent is touched
    ask(node, &run, &remote).await?;
    let cwd = run.cwd.clone();
    off(move || work::survey(&cwd).map(|_| ())).await?;
    let text = body["text"].as_str().unwrap_or_default().to_owned();
    let to = run.claim_move(to)?;
    tokio::spawn(depart(sync.clone(), run, remote, to, text));
    Ok(json!({"ok":true}))
}

/// Calls off a move still waiting for the turn to end, or clears how the last one ended.
pub(super) fn call_off(id: &str) -> Answer {
    let run = agent::get(id).ok_or(NOT_HERE)?;
    match run.moving().map(|m| m.phase) {
        Some(Phase::Sending | Phase::Starting) => Err("it is already on its way".to_owned()),
        Some(Phase::Moved | Phase::Unsure) => Err("resume it here instead".to_owned()),
        _ => {
            run.set_move(None);
            Ok(json!({"ok":true}))
        }
    }
}

async fn depart(sync: Sync, run: Arc<Run>, remote: String, mut to: Move, text: String) {
    let ran = loop {
        // closed while it waited
        if agent::get(&run.id).is_none() {
            return;
        }
        match run.leave(to.ticket) {
            Leave::CalledOff => return,
            Leave::Gone { ran } => break ran,
            Leave::NotYet => tokio::time::sleep(Duration::from_millis(300)).await,
        }
    };
    match send(&sync, &run, &remote, &to.to, text).await {
        // closed on its way out: nothing was asked of the other machine yet
        Ok(handoff) if agent::get(&run.id).is_none() => forget(&sync, &handoff).await,
        Ok(handoff) => {
            to.handoff = Some(handoff);
            to.phase = Phase::Starting;
            run.set_move(Some(to.clone()));
            agent::record_runs();
            arrive(sync, run, to, ran).await;
        }
        Err(error) => stay(&sync, &run, to, error, ran).await,
    }
}

/// Stops the agent, so its transcript and folder are final, and leaves the package on the hub.
async fn send(
    sync: &Sync,
    run: &Arc<Run>,
    remote: &str,
    node: &str,
    text: String,
) -> Result<String> {
    if !run.stop_and_wait(STOP).await {
        return Err("the agent didn't stop".to_owned());
    }
    // asked again: the turn it waited for may have taken hours
    let offer = ask(node, run, remote).await?;
    let (session, provider) = (run.session(), run.provider);
    let id = session.clone();
    let transcript = sync
        .db(move |db| crate::imports::transcript_path(db, provider.name(), &id))
        .await
        .map_err(|e| format!("could not find the conversation: {e:#}"))?
        .ok_or("nothing was said yet: start a new agent there instead")?;
    let (moved, remote) = (run.clone(), remote.to_owned());
    let bytes = off(move || {
        let survey = work::survey(&moved.cwd)?;
        let have: Vec<&str> = offer["have"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        let tmp = Scratch::new()?;
        let bundle = work::pack(&survey.top, &have, &tmp.0)?;
        let name = transcript.file_name().unwrap_or_default();
        let name = name.to_string_lossy().into_owned();
        let transcript = std::fs::read(&transcript)
            .map_err(|e| format!("could not read the conversation: {e}"))?;
        Package {
            head: Head {
                provider: provider.name().to_owned(),
                session,
                name,
                remote,
                branch: survey.branch,
                sub: survey.sub.to_string_lossy().into_owned(),
                cwd: moved.cwd.to_string_lossy().into_owned(),
                launch: moved.launch(),
                text,
                transcript: transcript.len(),
            },
            transcript,
            bundle,
        }
        .bytes()
    })
    .await?;
    let sent = hub(sync, reqwest::Method::POST, "", UPLOAD)?
        .query(&[("to", node)])
        .body(bytes)
        .send()
        .await
        .map_err(|e| format!("could not reach the hub: {}", e.without_url()))?;
    match sent.status().as_u16() {
        201 => {}
        404 | 405 => return Err("the hub doesn't know moves yet: update it".to_owned()),
        status => return Err(format!("the hub refused the package ({status})")),
    }
    let sent: Value = sent.json().await.unwrap_or_default();
    sent["id"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| "the hub gave no package id".to_owned())
}

/// Asks the target to go on, again and again while it doesn't answer: `handoff` makes that safe.
#[allow(clippy::print_stderr, reason = "stderr is the app log")]
async fn arrive(sync: Sync, run: Arc<Run>, mut to: Move, ran: bool) {
    let handoff = to.handoff.clone().unwrap_or_default();
    let started = Instant::now();
    loop {
        match rpc::call(&to.to, "run.adopt", &handoff, json!({"handoff":handoff})).await {
            Ok(there) => {
                eprintln!("remote control: run {} moved to {}", run.id, to.to);
                to.run = there["id"].as_str().map(str::to_owned);
                to.phase = Phase::Moved;
                run.set_move(Some(to));
                if run.relay() {
                    run.set_relay(false);
                }
                break;
            }
            Err(error) if !rpc::unanswered(&error) => {
                stay(&sync, &run, to, error, ran).await;
                break;
            }
            Err(_) if started.elapsed() > ARRIVE => {
                to.phase = Phase::Unsure;
                run.set_move(Some(to));
                agent::record_runs();
                // the package stays on the hub, for another try
                return;
            }
            Err(_) => tokio::time::sleep(RETRY).await,
        }
    }
    agent::record_runs();
    forget(&sync, &handoff).await;
}

/// The move failed for sure: says why, and lets the agent go on here if it did before.
async fn stay(sync: &Sync, run: &Arc<Run>, mut to: Move, error: String, ran: bool) {
    to.phase = Phase::Failed;
    to.error = Some(error);
    run.set_move(Some(to));
    // a run closed meanwhile stays closed
    if ran
        && agent::get(&run.id).is_some()
        && let Err(e) = agent::restart(sync, run).await
    {
        eprintln!("remote control: run {} did not resume: {e}", run.id);
    }
    agent::record_runs();
}

fn hub(
    sync: &Sync,
    method: reqwest::Method,
    path: &str,
    limit: Duration,
) -> Result<reqwest::RequestBuilder> {
    let (url, token) = settings::hub_api(&sync.settings).ok_or(rpc::NO_HUB)?;
    let client = sync.client().map_err(|e| e.to_string())?;
    Ok(client
        .request(method, format!("{url}/api/handoffs{path}"))
        .timeout(limit)
        .bearer_auth(token))
}

async fn forget(sync: &Sync, handoff: &str) {
    if let Ok(request) = hub(
        sync,
        reqwest::Method::DELETE,
        &format!("/{handoff}"),
        Duration::from_secs(10),
    ) {
        let _ = request.send().await;
    }
}

/// The target side: this machine's checkout of `remote`, when `provider` can go on with a conversation in it.
async fn host(sync: &Sync, provider: &str, remote: &str) -> Result<(Provider, PathBuf)> {
    if super::sandboxed(sync) {
        return Err(
            "agents run in the sandbox there, which can't go on with a conversation".to_owned(),
        );
    }
    let provider = movable(provider)?;
    let places = Places::read(sync).await?;
    let remote = remote.to_owned();
    off(move || {
        let installed = agent::offered(false)
            .iter()
            .any(|a| a["provider"] == provider.name());
        if !installed {
            return Err(format!("{} isn't installed there", provider.label()));
        }
        let repo = places
            .checkout(&remote)
            .ok_or_else(|| format!("no checkout of {} there", repo_name(&remote)))?;
        Ok((provider, repo))
    })
    .await
}

/// Refuses a CLI that says it is signed out; one that can't tell is let through.
async fn signed_in(provider: Provider) -> Result<()> {
    let (args, out) = match provider {
        Provider::Claude => (["auth", "status"], "\"loggedIn\":false"),
        _ => (["login", "status"], "Notloggedin"),
    };
    let asked = tokio::process::Command::new(provider.bin())
        .args(args)
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true)
        .output();
    let Ok(Ok(said)) = tokio::time::timeout(Duration::from_secs(10), asked).await else {
        return Ok(());
    };
    let said: String = [said.stdout, said.stderr]
        .iter()
        .flat_map(|b| String::from_utf8_lossy(b).chars().collect::<Vec<_>>())
        .filter(|c| !c.is_whitespace())
        .collect();
    if said.contains(out) {
        return Err(format!("{} isn't signed in there", provider.label()));
    }
    Ok(())
}

/// Whether a run could go on here: this machine's checkout of its repo, and the commits it already has.
pub(super) async fn offer(sync: &Sync, params: &Value) -> Answer {
    let asked = |k: &str| params[k].as_str().unwrap_or_default();
    let (provider, repo) = host(sync, asked("provider"), asked("remote")).await?;
    signed_in(provider).await?;
    off(move || Ok(json!({"checkout":repo,"have":work::tips(&repo)}))).await
}

/// Goes on here with the run the machine `from` sent, in a new worktree; the same `handoff` never does it twice.
pub(super) async fn adopt(sync: &Sync, from: &str, params: &Value) -> Answer {
    let handoff = params["handoff"]
        .as_str()
        .filter(|h| !h.is_empty() && h.len() <= 128)
        .filter(|h| {
            h.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        })
        .ok_or("the request names no package")?;
    if let Some(run) = agent::adopted(from, handoff) {
        return Ok(run.summary());
    }
    rpc::permitted(sync)?;
    let got = hub(sync, reqwest::Method::GET, &format!("/{handoff}"), DOWNLOAD)?
        .send()
        .await
        .map_err(|e| format!("that machine could not reach the hub: {}", e.without_url()))?;
    if !got.status().is_success() {
        return Err("the package is no longer on the hub: move it again".to_owned());
    }
    let bytes = got.bytes().await.map_err(|e| {
        format!(
            "that machine could not get the package: {}",
            e.without_url()
        )
    })?;
    let package = off(move || Package::parse(&bytes)).await?;
    let (provider, repo) = host(sync, &package.head.provider, &package.head.remote).await?;
    if !provider.valid_session(&package.head.session) {
        return Err("the package names no conversation".to_owned());
    }
    // until the agent runs here, nothing else may resume the conversation
    let _arrival = agent::expect(provider, &package.head.session)?;
    let unpacking = UNPACKING.lock().await;
    let (package, made) = off(move || {
        let tmp = Scratch::new()?;
        let made = work::unpack(
            &repo,
            &package.bundle,
            package.head.branch.as_deref(),
            &tmp.0,
        )?;
        Ok((package, made))
    })
    .await?;
    drop(unpacking);
    match settle(sync, from, handoff, package, &made).await {
        Ok(run) => Ok(run.summary()),
        Err(error) => {
            let _ = off(move || {
                made.discard();
                Ok(())
            })
            .await;
            Err(error)
        }
    }
}

/// Starts the agent on the conversation in the worktree `made`; the caller takes that away on an error.
#[allow(clippy::print_stderr, reason = "stderr is the app log")]
async fn settle(
    sync: &Sync,
    from: &str,
    handoff: &str,
    package: Package,
    made: &work::Unpacked,
) -> Result<Arc<Run>> {
    let Package {
        head, transcript, ..
    } = package;
    // the folder it worked in, unless it held only ignored files
    let top = made.path.canonicalize().map_err(|e| e.to_string())?;
    let cwd = top
        .join(&head.sub)
        .canonicalize()
        .ok()
        .filter(|p| p.is_dir() && p.starts_with(&top))
        .unwrap_or(top);
    let (place, wanted) = (cwd.clone(), head.clone());
    let new = sync
        .db(move |db| {
            crate::imports::place_transcript(
                db,
                &wanted.provider,
                &wanted.session,
                &wanted.name,
                &place,
                &transcript,
            )
        })
        .await
        .map_err(|e| format!("{e:#}"))?;
    let note = format!(
        "[Trame moved this conversation to another machine. It works in {} now, on branch {}; it was {} before, \
         so earlier paths are out of date. Uncommitted changes came along. Ignored files, such as .env or \
         installed packages, did not.]",
        cwd.display(),
        made.branch,
        head.cwd
    );
    let run = match agent::adopt(
        sync,
        from,
        handoff,
        cwd,
        &head.session,
        &head.provider,
        &head.launch,
        note,
    )
    .await
    {
        Ok(run) => run,
        Err(error) => {
            if let Some(path) = new {
                let _ = std::fs::remove_file(path);
            }
            return Err(error);
        }
    };
    eprintln!(
        "remote control: {from} moved {} here, to {}",
        run.provider.name(),
        run.cwd.display()
    );
    run.say(from, &head.text);
    Ok(run)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn head(sub: &str, transcript: usize) -> Head {
        Head {
            provider: "claude".into(),
            session: "0b1c2d3e-0000-4000-8000-000000000000".into(),
            name: "0b1c2d3e-0000-4000-8000-000000000000.jsonl".into(),
            remote: "example.com/acme/web".into(),
            branch: Some("feat/x".into()),
            sub: sub.into(),
            cwd: "/home/a/web".into(),
            launch: json!({"mode":"plan"}),
            text: "go on\nplease".into(),
            transcript,
        }
    }

    #[test]
    fn a_package_reads_back_and_a_damaged_one_does_not() {
        let package = Package {
            head: head("crates/app", 6),
            transcript: b"{}\n{}\n".to_vec(),
            bundle: b"# v2 git bundle\n\0".to_vec(),
        };
        let bytes = package.bytes().unwrap();
        assert_eq!(Package::parse(&bytes).unwrap(), package);
        let line = |h: &Head| [serde_json::to_vec(h).unwrap(), b"\n{}".to_vec()].concat();
        for bad in [
            line(&head("", 3)),
            line(&head("../other", 2)),
            line(&head("/etc", 2)),
            b"{}\n".to_vec(),
            b"no line".to_vec(),
        ] {
            assert!(Package::parse(&bad).is_err());
        }
    }
}
