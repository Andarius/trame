//! Moving a run to another of the user's machines: its conversation and its checkout's unpushed work.
//! The source only pauses its run until the target says the agent goes on there, so nothing is lost on the way.

use super::{
    folders::Places,
    grant,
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
const NOTHING_SAID: &str = "nothing was said yet: start a new agent instead";
const WITHDRAWN: &str = "the machine it runs on stopped letting others control it";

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
pub(super) async fn off<T: Send + 'static>(
    f: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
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
    let run = agent::get(id).ok_or(super::NO_SUCH_RUN)?;
    movable(run.provider.name())?;
    if run.sandboxed() || run.bot().is_some() {
        return Err("a bot's run stays on its machine".to_owned());
    }
    let remote = remote_of(&run.cwd)?;
    Ok((run, remote))
}

fn remote_of(cwd: &Path) -> Result<String> {
    repos::identity(&cwd.to_string_lossy())
        .map(|i| i.remote)
        .ok_or_else(|| "this folder has no git remote to find its checkout by there".to_owned())
}

async fn ask(node: &str, provider: Provider, remote: &str, grant: Option<&str>) -> Answer {
    let params = json!({"provider":provider.name(),"remote":remote,"grant":grant});
    rpc::call(node, "move.offer", "", params).await
}

/// What moving the run `id` to `node` would carry, and why it can't if so: `{here, there}`, each maybe an `{error}`.
/// `grant` is what `node` lets it in with, when it is the one asking.
pub(super) async fn preview(node: &str, id: &str, grant: Option<&str>) -> Answer {
    let owned = id.to_owned();
    let found = off(move || {
        let (run, remote) = leaving(&owned)?;
        Ok((work::survey(&run.cwd), run.provider, remote))
    });
    carried(node, found.await, grant).await
}

/// The same for conversation `session` in the shell `term`, which moves once it is an agent view run; `cwd` is the
/// folder looked at.
pub(super) async fn preview_shell(
    sync: &Sync,
    node: &str,
    term: &str,
    session: Option<&str>,
) -> Answer {
    let (found, cwd) = match in_shell(sync, term, session).await {
        Ok((found, cwd)) => (Ok(found), Some(cwd)),
        Err(error) => (Err(error), None),
    };
    let mut answer = carried(node, found, None).await?;
    answer["cwd"] = json!(cwd);
    Ok(answer)
}

type Found = (Result<work::Survey>, Provider, String);

async fn in_shell(sync: &Sync, term: &str, session: Option<&str>) -> Result<(Found, String)> {
    let (provider, shell) = agent::leaving_shell(term, session)
        .await
        .map_err(|(_, why)| why)?;
    movable(provider.name())?;
    transcript(sync, provider, shell.id.ok_or(NOTHING_SAID)?, shell.account).await?;
    let folder = shell.cwd.ok_or("the conversation's folder is gone")?;
    let cwd = PathBuf::from(&folder);
    let found = off(move || Ok((work::survey(&cwd), provider, remote_of(&cwd)?))).await?;
    Ok((found, folder))
}

async fn transcript(
    sync: &Sync,
    provider: Provider,
    session: String,
    account: Option<PathBuf>,
) -> Result<PathBuf> {
    sync.db(move |db| {
        crate::imports::transcript_on(db, provider.name(), &session, account.as_deref())
    })
    .await
    .map_err(|e| format!("could not find the conversation: {e:#}"))?
    .ok_or_else(|| NOTHING_SAID.to_owned())
}

async fn carried(node: &str, found: Result<Found>, grant: Option<&str>) -> Answer {
    let (survey, provider, remote) = match found {
        Ok(found) => found,
        Err(error) => return Ok(json!({"here":{"error":error}})),
    };
    let here = match survey {
        Ok(s) => json!({"branch":s.branch,"commits":s.commits,"changed":s.changed,"added":s.added}),
        Err(error) => json!({"error":error}),
    };
    let there = match ask(node, provider, &remote, grant).await {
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
        grant: body["grant"].as_str().map(str::to_owned),
    };
    let now = run.moving();
    if now.as_ref().is_some_and(|m| already(m, &to)) {
        return Ok(json!({"ok":true}));
    }
    if now.is_some_and(|m| m.phase == Phase::Unsure) {
        let to = run.claim_move(to)?;
        tokio::spawn(arrive(sync.clone(), run, to, false));
        return Ok(json!({"ok":true}));
    }
    // a refusal known now is told now, before the agent is touched
    ask(node, run.provider, &remote, to.grant.as_deref()).await?;
    let cwd = run.cwd.clone();
    off(move || work::survey(&cwd).map(|_| ())).await?;
    let text = body["text"].as_str().unwrap_or_default().to_owned();
    let to = run.claim_move(to)?;
    tokio::spawn(depart(sync.clone(), run, remote, to, text));
    Ok(json!({"ok":true}))
}

/// Whether `now` is the move `asked` makes: its machine missed the first answer and asks again.
fn already(now: &Move, asked: &Move) -> bool {
    asked.grant.is_some()
        && now.grant == asked.grant
        && !matches!(now.phase, Phase::Unsure | Phase::Failed)
}

/// Calls off a move still waiting for the turn to end, or clears how the last one ended.
pub(super) fn call_off(id: &str) -> Answer {
    let run = agent::get(id).ok_or(super::NO_SUCH_RUN)?;
    match run.moving().map(|m| m.phase) {
        Some(Phase::Sending | Phase::Starting) => Err("it is already on its way".to_owned()),
        Some(Phase::Moved | Phase::Unsure) => {
            Err("too late to call off: resume the run instead".to_owned())
        }
        _ => {
            run.set_move(None);
            Ok(json!({"ok":true}))
        }
    }
}

/// Asks `node` what moving its run `id` here would carry.
pub(super) async fn bring_preview(node: &str, id: &str) -> Answer {
    let grant = grant::give(node, id, None, rpc::NESTED);
    let params = json!({"run":id,"grant":grant});
    let answer = rpc::call_within(rpc::NESTED, node, "move.preview", "", params).await;
    grant::end(node, &grant);
    answer
}

/// Asks `node` to move its run `id` here, where it goes on with `text`.
pub(super) async fn bring(node: &str, id: &str, cmd: &str, text: &Value) -> Answer {
    let grant = grant::give(node, id, Some(cmd), grant::TO_ARRIVE);
    let label = crate::startup::node_id().unwrap_or_default();
    let params = json!({"run":id,"grant":grant,"label":label,"text":text});
    let answer = rpc::call_within(rpc::NESTED, node, "run.send", cmd, params).await;
    // without an answer it may be on its way
    if let Err(error) = &answer
        && !rpc::unanswered(error)
    {
        grant::end(node, &grant);
    }
    answer
}

/// Calls off what `bring` asked `node` for; the run isn't let in any more even if `node` doesn't answer.
pub(super) async fn bring_call_off(node: &str, id: &str) -> Answer {
    let answer = rpc::call(node, "move.cancel", "", json!({"run":id})).await;
    if answer.as_ref().err().is_none_or(|e| rpc::unanswered(e)) {
        grant::revoke(node, id);
    }
    answer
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
    // it may have been turned off during the turn; the agent still runs
    if to.grant.is_some() && rpc::permitted(&sync).is_err() {
        return stay(&sync, &run, to, WITHDRAWN.to_owned(), false).await;
    }
    match send(&sync, &run, &remote, &to, text).await {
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
    to: &Move,
    text: String,
) -> Result<String> {
    if !run.stop_and_wait(STOP).await {
        return Err("the agent didn't stop".to_owned());
    }
    // asked again: the turn it waited for may have taken hours
    let offer = ask(&to.to, run.provider, remote, to.grant.as_deref()).await?;
    let (session, provider) = (run.session(), run.provider);
    let transcript = transcript(sync, provider, session.clone(), run.account()).await?;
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
    leave(sync, &to.to, bytes, UPLOAD).await
}

/// Leaves a package on the hub for the machine `to`, within `limit`, and gives its id.
pub(super) async fn leave(
    sync: &Sync,
    to: &str,
    bytes: impl Into<reqwest::Body>,
    limit: Duration,
) -> Result<String> {
    let sent = hub(sync, reqwest::Method::POST, "", limit)?
        .query(&[("to", to)])
        .body(bytes)
        .send()
        .await
        .map_err(|e| format!("could not reach the hub: {}", why(e)))?;
    match sent.status().as_u16() {
        201 => {}
        404 | 405 => return Err("the hub is too old to carry this: update it".to_owned()),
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
    let params = json!({"handoff":handoff,"grant":to.grant});
    let started = Instant::now();
    loop {
        match rpc::call(&to.to, "run.adopt", &handoff, params.clone()).await {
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

/// `error`, whose "there" is the machine a run goes to, for that machine's own user: it says `name` instead.
pub(super) fn told(name: &str, error: &str) -> String {
    // what follows the colon may be the agent's or git's words
    let (ours, rest) = error.split_at(error.find(": ").unwrap_or(error.len()));
    let ours = ours
        .replace("that machine", name)
        .replace(" there", &format!(" on {name}"));
    ours + rest
}

/// The move failed for sure: says why, and lets the agent go on here if it did before.
async fn stay(sync: &Sync, run: &Arc<Run>, mut to: Move, error: String, ran: bool) {
    to.phase = Phase::Failed;
    to.error = Some(match to.grant {
        Some(_) => told(&to.label, &error),
        None => error,
    });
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

/// Asks the hub for the package `id` another machine left there for this one, to be read within `limit`.
pub(super) async fn pick_up(sync: &Sync, id: &str, limit: Duration) -> Result<reqwest::Response> {
    hub(sync, reqwest::Method::GET, &format!("/{id}"), limit)?
        .send()
        .await
        .map_err(|e| format!("that machine could not reach the hub: {}", why(e)))
}

/// What went wrong with a request to the hub, in words a user can read.
pub(super) fn why(e: reqwest::Error) -> String {
    if e.is_timeout() {
        return "it took too long".to_owned();
    }
    e.without_url().to_string()
}

/// The id of a package on the hub that `params` hold as `key`.
pub(super) fn package<'a>(params: &'a Value, key: &str) -> Result<&'a str> {
    params[key]
        .as_str()
        .filter(|h| !h.is_empty() && h.len() <= 128)
        .filter(|h| {
            h.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        })
        .ok_or_else(|| "the request names no package".to_owned())
}

pub(super) async fn forget(sync: &Sync, handoff: &str) {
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

/// Whether a run of the machine `from` could go on here: this machine's checkout of its repo, and the commits
/// it already has.
pub(super) async fn offer(sync: &Sync, from: &str, params: &Value) -> Answer {
    grant::welcome(sync, from, params, None)?;
    let asked = |k: &str| params[k].as_str().unwrap_or_default();
    let (provider, repo) = host(sync, asked("provider"), asked("remote")).await?;
    signed_in(provider).await?;
    off(move || Ok(json!({"checkout":repo,"have":work::tips(&repo)}))).await
}

/// Goes on here with the run the machine `from` sent, in a new worktree; the same `handoff` never does it twice.
pub(super) async fn adopt(sync: &Sync, from: &str, params: &Value) -> Answer {
    let handoff = package(params, "handoff")?;
    if let Some(run) = agent::adopted(from, handoff) {
        return Ok(run.summary());
    }
    grant::welcome(sync, from, params, Some(handoff))?;
    let got = pick_up(sync, handoff, DOWNLOAD).await?;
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
    // it may have been turned off, or called off, while the package came
    let settled = match grant::welcome(sync, from, params, Some(handoff)) {
        Ok(()) => settle(sync, from, handoff, package, &made).await,
        Err(error) => Err(error),
    };
    match settled {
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
    fn a_request_sent_again_is_the_move_it_made() {
        let made = |grant: Option<&str>, phase| Move {
            ticket: uuid::Uuid::new_v4(),
            to: "mac".into(),
            label: "Mac".into(),
            phase,
            handoff: None,
            run: None,
            error: None,
            grant: grant.map(str::to_owned),
        };
        for (now, asked, phase, same) in [
            (Some("g1"), Some("g1"), Phase::Waiting, true),
            (Some("g1"), Some("g1"), Phase::Starting, true),
            (Some("g1"), Some("g1"), Phase::Moved, true),
            (Some("g1"), Some("g1"), Phase::Unsure, false),
            (Some("g1"), Some("g1"), Phase::Failed, false),
            (Some("g1"), Some("g2"), Phase::Waiting, false),
            (None, None, Phase::Waiting, false),
        ] {
            let got = already(&made(now, phase), &made(asked, Phase::Waiting));
            assert_eq!(got, same, "{now:?} {asked:?} {phase:?}");
        }
    }

    #[test]
    fn a_failed_move_names_the_machine_to_the_user_who_asked_from_it() {
        for (error, want) in [
            ("no checkout of web there", "no checkout of web on mac"),
            (
                "that machine could not reach the hub: no route",
                "mac could not reach the hub: no route",
            ),
            (
                "Codex did not start: is there a key?",
                "Codex did not start: is there a key?",
            ),
        ] {
            assert_eq!(told("mac", error), want);
        }
        // it would look like no answer from this machine, and keep the grant
        assert!(!rpc::unanswered(&told("mac", rpc::NO_ANSWER)));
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
