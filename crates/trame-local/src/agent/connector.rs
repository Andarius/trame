//! The connector: the Slack side of the bridge. It keeps its runners' inventories, routes a mention
//! to the machine offering the bot, queues deliveries for that machine and edits the Slack card.

pub(crate) mod http;
pub(crate) mod protocol;

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use serde_json::json;
use tokio::{
    sync::{Notify, mpsc, oneshot, watch},
    task::JoinSet,
    time::{Instant, sleep_until},
};

use self::protocol::{
    Ack, AckState, Came, Delivery, Event, Hello, Kind, SlackTarget, Status, VERSION,
};
use super::bots::{self, Asked};
use super::runner::{self, Local, Offered};
use super::shared_slack::{self, Scope};
use crate::routes::Native;

use super::slack::{
    Access, Config, Input, Ledger, Mention, UNREAD, UNREAD_WARNING,
    api::{Api, Earlier},
    own, status_card, stop_card, timestamp,
};

const MAX_TRACKED_RUNS: usize = 8;
const MAX_BOTS: usize = 64;
/// under the 12,000 characters of Slack's markdown block
const MAX_ANSWER: usize = 11_000;
const MAX_ACTIVITY: usize = 64;

#[derive(Clone, Copy, Debug)]
pub(crate) struct Timing {
    /// an unacked delivery goes out again, same id, after this
    pub lease: Duration,
    /// a machine that has not polled for this long is shown as offline
    pub offline: Duration,
    /// a poll with nothing to deliver is held this long
    pub hold: Duration,
    pub start_ttl: Duration,
    /// how long a shared bot's start waits to be received
    pub shared_wait: Duration,
    pub stop_ttl: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            lease: Duration::from_secs(30),
            offline: Duration::from_secs(60),
            hold: Duration::from_secs(25),
            start_ttl: Duration::from_hours(24),
            shared_wait: Duration::from_secs(30),
            stop_ttl: Duration::from_mins(5),
        }
    }
}

/// What the card of one start delivery shows.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Progress {
    pub machine: String,
    /// the machine has not picked the start up and is not polling
    pub waiting: bool,
    pub status: Status,
    pub run: Option<String>,
    pub epoch: Option<String>,
    pub link: Option<String>,
    /// its latest reply; long ones end in an ellipsis
    pub answer: Option<String>,
    pub model: Option<String>,
    /// what the agent is doing, while it works
    pub activity: Option<String>,
}

/// `text` cut to `max` characters, ending in `…` when cut.
fn clip(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((end, _)) => format!("{}…", text[..end].trim_end()),
        None => text.to_owned(),
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Refusal {
    /// the machine is unknown or polled under an old revision: hello again
    HelloRequired,
    Version,
    /// a hello for another machine than the caller's
    Machine,
}

struct Pending {
    delivery: Delivery,
    expires: Instant,
    leased: Option<Instant>,
    received: bool,
    /// told the done ack's refusal, if any
    done: Option<oneshot::Sender<Option<String>>>,
    slack: Option<(String, Scope)>,
}

impl Pending {
    fn shared(&self) -> bool {
        matches!(self.slack, Some((_, Scope::Shared { .. })))
    }
}

#[derive(Default)]
struct Machine {
    rev: Option<String>,
    bots: Vec<String>,
    seen: Option<Instant>,
    polling: usize,
    queue: Vec<Pending>,
    notify: Arc<Notify>,
}

impl Machine {
    fn online(&self, now: Instant, timing: &Timing) -> bool {
        self.polling > 0 || self.seen.is_some_and(|t| now <= t + timing.offline)
    }
}

struct Tracked {
    machine: String,
    progress: watch::Sender<Progress>,
}

#[derive(Default)]
struct State {
    machines: HashMap<String, Machine>,
    starts: HashMap<String, Tracked>,
}

impl State {
    /// Drop expired deliveries; a start not done by then fails its card. A received start no longer
    /// depends on its bot's Slack assignment.
    fn prune(&mut self, now: Instant, native: Option<&Native>) {
        let starts = &mut self.starts;
        for machine in self.machines.values_mut() {
            machine.queue.retain_mut(|p| {
                if p.expires > now
                    && (p.received
                        || p.slack.as_ref().is_none_or(|(id, scope)| {
                            shared_slack::scope(native.map(|app| app.root.as_path()), id) == *scope
                        }))
                {
                    return true;
                }
                if let Some(done) = p.done.take() {
                    let _ = done.send(Some("expired".into()));
                }
                if let Some(tracked) = starts.remove(&p.delivery.id) {
                    tracked.progress.send_modify(|progress| {
                        progress.waiting = false;
                        progress.status = Status::Failed;
                    });
                }
                false
            });
        }
    }
}

/// Machines, their queues and the starts' progress; in memory for now, so a restart forgets them.
pub(crate) struct Connector {
    state: Mutex<State>,
    timing: Timing,
    native: Option<Native>,
}

impl Connector {
    pub(crate) fn new(timing: Timing) -> Self {
        Self {
            state: Mutex::default(),
            timing,
            native: None,
        }
    }

    pub(super) fn slack_scope(&self, id: &str) -> Scope {
        shared_slack::scope(self.native.as_ref().map(|app| app.root.as_path()), id)
    }

    /// Record `machine`'s inventory, as authenticated by the transport.
    pub(crate) fn hello(&self, machine: &str, hello: Hello) -> Result<(), Refusal> {
        if hello.version != VERSION {
            return Err(Refusal::Version);
        }
        if hello.machine != machine || machine.is_empty() || machine.len() > 64 {
            return Err(Refusal::Machine);
        }
        let mut bots: Vec<String> = hello
            .bots
            .into_iter()
            .filter(|b| super::bots::valid_name(b))
            .take(MAX_BOTS)
            .collect();
        bots.sort_unstable();
        bots.dedup();
        let mut state = self.state.lock().unwrap();
        let entry = state.machines.entry(machine.to_owned()).or_default();
        entry.rev = Some(hello.rev);
        entry.bots = bots;
        entry.notify.notify_one();
        Ok(())
    }

    /// The deliveries due to `machine`, held up to `hold` while there are none.
    pub(crate) async fn poll(&self, machine: &str, rev: &str) -> Result<Vec<Delivery>, Refusal> {
        let deadline = Instant::now() + self.timing.hold;
        let notify = {
            let mut state = self.state.lock().unwrap();
            let entry = state
                .machines
                .get_mut(machine)
                .filter(|m| m.rev.as_deref() == Some(rev))
                .ok_or(Refusal::HelloRequired)?;
            entry.polling += 1;
            entry.notify.clone()
        };
        let _polling = Polling {
            connector: self,
            machine,
        };
        loop {
            let now = Instant::now();
            let (ready, wake) = {
                let mut state = self.state.lock().unwrap();
                state.prune(now, self.native.as_ref());
                let entry = state
                    .machines
                    .get_mut(machine)
                    .filter(|m| m.rev.as_deref() == Some(rev))
                    .ok_or(Refusal::HelloRequired)?;
                entry.seen = Some(now);
                let mut ready = Vec::new();
                let mut wake = deadline;
                for pending in entry.queue.iter_mut().filter(|p| !p.received) {
                    match pending.leased {
                        Some(until) if until > now => wake = wake.min(until),
                        _ => {
                            pending.leased = Some(now + self.timing.lease);
                            ready.push(pending.delivery.clone());
                        }
                    }
                }
                (ready, wake)
            };
            if !ready.is_empty() || now >= deadline {
                return Ok(ready);
            }
            tokio::select! {
                () = notify.notified() => {}
                () = sleep_until(wake) => {}
            }
        }
    }

    pub(crate) fn acks(&self, machine: &str, acks: Vec<Ack>) {
        let now = Instant::now();
        let mut state = self.state.lock().unwrap();
        let State { machines, starts } = &mut *state;
        let Some(entry) = machines.get_mut(machine) else {
            return;
        };
        for ack in acks {
            let Some(at) = entry.queue.iter().position(|p| p.delivery.id == ack.id) else {
                continue;
            };
            if let Some(tracked) = starts.get(&ack.id) {
                tracked
                    .progress
                    .send_if_modified(|p| std::mem::replace(&mut p.waiting, false));
            }
            match ack.state {
                AckState::Received => {
                    let pending = &mut entry.queue[at];
                    if !pending.received && pending.shared() {
                        pending.expires = now + self.timing.start_ttl;
                    }
                    pending.received = true;
                }
                AckState::Done => {
                    let mut pending = entry.queue.swap_remove(at);
                    // its last status never came
                    if let Some(tracked) = starts.remove(&ack.id) {
                        tracked.progress.send_modify(|p| p.status = Status::Failed);
                    }
                    if let Some(done) = pending.done.take() {
                        let _ = done.send(ack.error);
                    }
                }
            }
        }
    }

    /// Apply `machine`'s run statuses to its starts' cards; a finished card ignores later ones.
    pub(crate) fn events(&self, machine: &str, events: Vec<Event>) {
        let mut state = self.state.lock().unwrap();
        for event in events {
            let Some(tracked) = state
                .starts
                .get(&event.delivery)
                .filter(|t| t.machine == machine)
            else {
                continue;
            };
            tracked.progress.send_if_modified(|p| {
                let next = Progress {
                    machine: p.machine.clone(),
                    waiting: false,
                    status: event.status,
                    run: event.run.clone().or_else(|| p.run.clone()),
                    epoch: event.epoch.clone().or_else(|| p.epoch.clone()),
                    link: event.link.clone().or_else(|| p.link.clone()),
                    answer: event
                        .answer
                        .as_deref()
                        .map(|a| clip(a, MAX_ANSWER))
                        .or_else(|| p.answer.clone()),
                    model: event.model.clone().or_else(|| p.model.clone()),
                    activity: event.activity.as_deref().map(|a| clip(a, MAX_ACTIVITY)),
                };
                let changed = !p.status.terminal() && *p != next;
                if changed {
                    *p = next;
                }
                changed
            });
            if event.status.terminal() {
                state.starts.remove(&event.delivery);
            }
        }
    }

    /// Every `(machine, bot)` the runners offer.
    pub(crate) fn inventory(&self) -> Vec<(String, String)> {
        let state = self.state.lock().unwrap();
        let mut all: Vec<_> = state
            .machines
            .iter()
            .flat_map(|(m, e)| e.bots.iter().map(|b| (m.clone(), b.clone())))
            .collect();
        all.sort_unstable();
        all
    }

    /// `(machine, bot, task, asked)` for a mention: a bot name unique across machines picks its machine.
    pub(crate) fn route(&self, text: &str) -> Result<(String, String, String, Asked), String> {
        let inventory = self.inventory();
        let mut names: Vec<String> = inventory.iter().map(|(_, b)| b.clone()).collect();
        names.dedup();
        let (bot, task, asked) = super::bots::route(&names, text)?;
        let machines: Vec<&str> = inventory
            .iter()
            .filter(|(_, b)| *b == bot)
            .map(|(m, _)| m.as_str())
            .collect();
        match machines.as_slice() {
            [machine] => Ok(((*machine).to_owned(), bot, task, asked)),
            _ => Err(format!(
                "{bot} is offered by several machines ({}); rename one of them.",
                machines.join(", ")
            )),
        }
    }

    /// Queue a start for `machine`; the receiver follows its card.
    fn start(
        &self,
        machine: &str,
        bot: String,
        text: String,
        from: String,
        asked: Asked,
        came: Option<Came>,
        slack: Option<(String, Scope)>,
    ) -> (String, watch::Receiver<Progress>) {
        let now = Instant::now();
        let mut state = self.state.lock().unwrap();
        state.prune(now, self.native.as_ref());
        let entry = state.machines.entry(machine.to_owned()).or_default();
        // a shared start waits briefly for its machine; once received it lasts like any other
        let ttl = if matches!(slack.as_ref(), Some((_, Scope::Shared { .. }))) {
            self.timing.shared_wait
        } else {
            self.timing.start_ttl
        };
        let (id, _) = queue(
            entry,
            Kind::Start {
                bot,
                text,
                from,
                agent: asked.agent.map(|a| a.name().to_owned()),
                model: asked.model,
                effort: asked.effort,
                came,
                target: slack.as_ref().map(|(id, scope)| {
                    Box::new(SlackTarget {
                        id: id.clone(),
                        revision: match scope {
                            Scope::Shared { revision } => Some(*revision),
                            _ => None,
                        },
                    })
                }),
            },
            now + ttl,
            false,
            slack,
        );
        let (progress, rx) = watch::channel(Progress {
            machine: machine.to_owned(),
            waiting: !entry.online(now, &self.timing),
            status: Status::Starting,
            run: None,
            epoch: None,
            link: None,
            answer: None,
            model: None,
            activity: None,
        });
        state.starts.insert(
            id.clone(),
            Tracked {
                machine: machine.to_owned(),
                progress,
            },
        );
        (id, rx)
    }

    /// Stop the first turn of start `delivery`'s run, refused once that turn is over.
    pub(crate) fn stop(
        &self,
        delivery: &str,
    ) -> Result<oneshot::Receiver<Option<String>>, &'static str> {
        let (machine, run, epoch) = {
            let mut state = self.state.lock().unwrap();
            state.prune(Instant::now(), self.native.as_ref());
            let tracked = state.starts.get(delivery).ok_or("this run is over")?;
            let progress = tracked.progress.borrow();
            let (Some(run), Some(epoch)) = (&progress.run, &progress.epoch) else {
                return Err("this run has not started");
            };
            if !matches!(progress.status, Status::Working | Status::NeedsUser) {
                return Err("this turn is over");
            }
            (tracked.machine.clone(), run.clone(), epoch.clone())
        };
        Ok(self.stop_turn(&machine, run, epoch, 1))
    }

    /// Queue a stop of turn `turn` of `run` on `machine`; the receiver gets the runner's refusal, if any.
    pub(crate) fn stop_turn(
        &self,
        machine: &str,
        run: String,
        epoch: String,
        turn: u64,
    ) -> oneshot::Receiver<Option<String>> {
        let now = Instant::now();
        let mut state = self.state.lock().unwrap();
        let entry = state.machines.entry(machine.to_owned()).or_default();
        let (_, done) = queue(
            entry,
            Kind::Stop { run, epoch, turn },
            now + self.timing.stop_ttl,
            true,
            None,
        );
        done.unwrap_or_else(|| oneshot::channel().1)
    }
}

fn queue(
    machine: &mut Machine,
    kind: Kind,
    expires: Instant,
    report: bool,
    slack: Option<(String, Scope)>,
) -> (String, Option<oneshot::Receiver<Option<String>>>) {
    let id = uuid::Uuid::new_v4().to_string();
    let (done, rx) = if report {
        let (tx, rx) = oneshot::channel();
        (Some(tx), Some(rx))
    } else {
        (None, None)
    };
    machine.queue.push(Pending {
        delivery: Delivery {
            id: id.clone(),
            kind,
        },
        expires,
        leased: None,
        received: false,
        done,
        slack,
    });
    machine.notify.notify_one();
    (id, rx)
}

/// A poll in progress: the machine counts as online until it returns.
struct Polling<'a> {
    connector: &'a Connector,
    machine: &'a str,
}

impl Drop for Polling<'_> {
    fn drop(&mut self) {
        let mut state = self.connector.state.lock().unwrap();
        if let Some(entry) = state.machines.get_mut(self.machine) {
            entry.polling = entry.polling.saturating_sub(1);
            entry.seen = Some(Instant::now());
        }
    }
}

#[derive(Clone, Copy)]
enum Offers {
    LocalConnector,
    DedicatedApps,
    RemoteConnector,
}

fn offered(native: Native, offers: Offers) -> Offered {
    Arc::new(move || {
        crate::db::Db::connect(
            &native.root.join("socket"),
            &native.origin,
            Some(native.settings.clone()),
        )
        .and_then(|mut db| super::bots::offered_to_slack(&mut db))
        .unwrap_or_default()
        .into_iter()
        .filter(|bot| {
            let scope = shared_slack::scope(Some(&native.root), &bot.id);
            match offers {
                Offers::LocalConnector => scope != Scope::Blocked,
                Offers::DedicatedApps => matches!(scope, Scope::Shared { .. }),
                Offers::RemoteConnector => scope == Scope::Local,
            }
        })
        .collect()
    })
}

/// Hold this machine's Slack apps or run for a remote connector, keeping shared bots local.
pub(crate) async fn bridge(native: Native) {
    // Socket Mode needs a TLS provider, and sync (which installs one) may not have run
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    let machine = match crate::startup::node_id() {
        Ok(machine) => machine,
        Err(error) => return eprintln!("connector: {error}"),
    };
    let place = (native.port, native.root.clone());
    let ledger = Ledger::db(&native);
    let remote = match http::Remote::from_env().await {
        Ok(remote) => remote,
        Err(error) => return eprintln!("connector: {error}"),
    };
    let remote_mode = remote.is_some();
    let local_offered = offered(
        native.clone(),
        if remote_mode {
            Offers::DedicatedApps
        } else {
            Offers::LocalConnector
        },
    );
    let mut connector = Connector::new(Timing::default());
    connector.native = Some(native.clone());
    let connector = Arc::new(connector);
    let apps = Arc::new(own::Apps::new(
        connector.clone(),
        machine.clone(),
        ledger.clone(),
        own::Apps::db_loader(native.clone()),
        remote_mode,
    ));
    let _ = own::APPS.set(apps.clone());
    apps.reconcile().await;
    let shared = async {
        if let Some(remote) = remote {
            return runner::serve(
                Arc::new(remote),
                machine.clone(),
                offered(native, Offers::RemoteConnector),
                place.clone(),
                runner::RETRY,
            )
            .await;
        }
        let config = match Config::load().await {
            Ok(Some(config)) => Arc::new(config),
            Ok(None) => return std::future::pending().await,
            Err(error) => {
                eprintln!("Slack configuration: {error}");
                return std::future::pending().await;
            }
        };
        if let Access::Channel { channel, .. } = &config.access {
            let _ = SHARED.set(channel.clone());
        }
        let Ok(api) = Api::new(config.clone()).map(Arc::new) else {
            eprintln!("Slack HTTP client could not be started");
            return std::future::pending().await;
        };
        hold_slack(api, connector.clone(), ledger, None, Arc::default()).await;
    };
    let local = Arc::new(Local::new(connector.clone(), machine.clone()));
    tokio::select! {
        () = shared => {}
        () = runner::serve(local, machine.clone(), local_offered, place.clone(), runner::RETRY) => {}
    }
}

/// The channel of the shared @Trame app this machine holds, once it is configured.
static SHARED: std::sync::OnceLock<String> = std::sync::OnceLock::new();

pub(crate) fn shared_channel() -> Option<&'static str> {
    SHARED.get().map(String::as_str)
}

/// The bot a bot's own Slack app starts, and the machine it runs on.
#[derive(Clone)]
pub(super) struct Own {
    pub machine: String,
    pub bot: String,
    /// the bot's id, which keys its incoming log
    pub id: String,
}

/// The Stop buttons on live cards: button → (channel, card message, start delivery).
type Buttons = Mutex<HashMap<String, (String, String, String)>>;

/// The cards of one Slack app's accepted runs and their Stop buttons: they outlive its listener.
#[derive(Default)]
pub(super) struct Cards {
    tasks: Mutex<JoinSet<()>>,
    buttons: Arc<Buttons>,
}

impl Cards {
    fn live(&self) -> usize {
        let mut tasks = self.tasks.lock().unwrap();
        while tasks.try_join_next().is_some() {}
        tasks.len()
    }

    fn follow(&self, card: impl Future<Output = ()> + Send + 'static) {
        self.tasks.lock().unwrap().spawn(card);
    }
}

/// Listen to Slack and turn mentions and Stop clicks into deliveries until Slack refuses a token,
/// which it returns. `own` is the bot of a bot's own app; the shared app routes by bot name.
/// Accepted runs go on in `cards` after this stops; mentions not started yet end with it.
pub(super) async fn hold_slack(
    api: Arc<Api>,
    connector: Arc<Connector>,
    ledger: Ledger,
    own: Option<Own>,
    cards: Arc<Cards>,
) -> &'static str {
    let (input, mut recv) = mpsc::channel(64);
    let dispatch = async {
        let mut asks = JoinSet::new();
        loop {
            let event = tokio::select! {
                event = recv.recv() => event,
                _ = asks.join_next(), if !asks.is_empty() => continue,
            };
            match event {
                None => return,
                Some(Input::Stop(stop)) => {
                    // another machine listens for this bot now
                    if own
                        .as_ref()
                        .is_some_and(|own| connector.slack_scope(&own.id) == Scope::Blocked)
                    {
                        continue;
                    }
                    let delivery = cards
                        .buttons
                        .lock()
                        .unwrap()
                        .get(&stop.button)
                        .filter(|(channel, message, _)| {
                            *channel == stop.channel && *message == stop.message
                        })
                        .map(|(_, _, delivery)| delivery.clone());
                    let Some(delivery) = delivery else { continue };
                    match connector.stop(&delivery) {
                        Ok(done) => drop(tokio::spawn(async move {
                            if let Ok(Some(error)) = done.await {
                                eprintln!("Slack Stop refused: {error}");
                            }
                        })),
                        Err(error) => eprintln!("Slack Stop refused: {error}"),
                    }
                }
                Some(Input::Refused(mention)) => {
                    if let Some(own) = own.clone()
                        && connector.slack_scope(&own.id) != Scope::Blocked
                        && matches!(ledger.claim(&mention).await, Ok(true))
                    {
                        tokio::spawn(refused(api.clone(), own, mention));
                    }
                }
                Some(Input::Mention(mention)) if asks.len() + cards.live() < MAX_TRACKED_RUNS => {
                    asks.spawn(ask(
                        api.clone(),
                        connector.clone(),
                        cards.clone(),
                        ledger.clone(),
                        mention,
                        own.clone(),
                    ));
                }
                Some(Input::Mention(_)) => eprintln!("Slack run limit reached"),
            }
        }
    };
    tokio::select! {
        refused = api.listen(&input) => refused,
        () = dispatch => "the Slack listener stopped",
    }
}

/// Keep a mention from someone off `own`'s list in its incoming log.
async fn refused(api: Arc<Api>, own: Own, mention: Mention) {
    let (sender, origin) = api.whence(&mention).await;
    let reason = format!("{sender} is not among the people who may ask {}", own.bot);
    let event = bots::Event {
        source: "slack",
        origin: &origin,
        sender: &sender,
        said: &mention.text,
        decision: "rejected",
        reason: Some(&reason),
        ..Default::default()
    };
    bots::log(&own.id, event);
}

/// Answer `mention` in its thread with plain `text`.
async fn reply(api: &Api, mention: &Mention, text: &str) {
    let reply = json!({"channel":mention.channel,"thread_ts":mention.thread,"text":text,
        "unfurl_links":false,"unfurl_media":false});
    let _ = api.message(&reply, false).await;
}

/// Look up configured shared bots as well as today's advertised inventory.
async fn shared_targets(
    connector: &Connector,
    text: &str,
    routed: Option<&str>,
) -> anyhow::Result<(bool, Option<String>)> {
    let Some(native) = &connector.native else {
        return Ok((false, None));
    };
    let (stripped, _) = bots::tagged(text);
    let (addressed, _, _) = bots::addressed(&stripped);
    let addressed = addressed.map(str::to_owned);
    let chosen = routed.map(str::to_owned);
    super::with_db(native, move |db| {
        let found = db.query(
            "select id::text as id, name from agent_bots where name = $1 or name = $2",
            &[json!(addressed), json!(chosen)],
        )?;
        let id_for = |name| {
            found.iter().find_map(|row| {
                (name == row["name"].as_str())
                    .then(|| row["id"].as_str())
                    .flatten()
            })
        };
        let blocked = id_for(addressed.as_deref())
            .is_some_and(|id| super::sharing::state(id).is_some() && addressed != chosen);
        let id = id_for(chosen.as_deref()).map(str::to_owned);
        Ok((blocked || (chosen.is_some() && id.is_none()), id))
    })
    .await
}

/// Record the claim before any reply or delivery.
async fn admit(
    connector: &Connector,
    ledger: &Ledger,
    mention: &Mention,
    id: Option<&str>,
    scope: &Scope,
) -> anyhow::Result<bool> {
    let still_allowed = || id.is_none_or(|id| connector.slack_scope(id) == *scope);
    if !mention.is_current()? || !still_allowed() {
        return Ok(false);
    }
    match scope {
        Scope::Local => {}
        Scope::Shared { revision } => {
            let (Some(native), Some(id)) = (&connector.native, id) else {
                return Ok(false);
            };
            if !shared_slack::claim(native, id, *revision, &mention.event_id).await? {
                return Ok(false);
            }
        }
        Scope::Blocked => return Ok(false),
    }
    Ok(ledger.claim(mention).await? && still_allowed())
}

/// Route a mention and queue its start, whose thread card then lives in `cards`.
async fn ask(
    api: Arc<Api>,
    connector: Arc<Connector>,
    cards: Arc<Cards>,
    ledger: Ledger,
    mention: Mention,
    own: Option<Own>,
) {
    let own_id = own.as_ref().map(|own| own.id.clone());
    let routed = match own {
        Some(own) => {
            let (task, asked) = bots::own_task(&own.bot, &mention.text);
            Ok((own.machine, own.bot, task, asked))
        }
        None => connector.route(&mention.text),
    };
    let id = if own_id.is_some() {
        own_id.clone()
    } else {
        let name = routed.as_ref().ok().map(|(_, bot, _, _)| bot.as_str());
        match shared_targets(&connector, &mention.text, name).await {
            Ok((false, id)) => id,
            Ok((true, _)) => return,
            Err(_) => return eprintln!("Slack could not read the bot assignment"),
        }
    };
    let scope = id
        .as_deref()
        .map_or(Scope::Local, |id| connector.slack_scope(id));
    if scope == Scope::Blocked || !matches!(mention.is_current(), Ok(true)) {
        return;
    }
    let still_allowed = || {
        id.as_deref()
            .is_none_or(|id| connector.slack_scope(id) == scope)
    };
    let claim = || async {
        admit(&connector, &ledger, &mention, id.as_deref(), &scope)
            .await
            .unwrap_or_else(|_| {
                eprintln!("Slack event claim could not be saved");
                false
            })
    };
    if scope == Scope::Local && !claim().await {
        return;
    }
    let (machine, bot, task, asked) = match routed {
        Ok(routed) => routed,
        Err(reason) => {
            // several bots and no name: `help` still gets the usage
            let text = if bots::wants_help(&bots::tagged(&mention.text).0) {
                format!("{reason}\n{}", bots::usage())
            } else {
                reason
            };
            return reply(&api, &mention, &text).await;
        }
    };
    let said = task.clone();
    let (task, warning) = match api.context(&mention).await {
        Earlier::Read(Some(context)) => (format!("{context}\n\n{task}"), None),
        Earlier::Read(None) => (task, None),
        Earlier::Refused => (format!("{UNREAD}\n\n{task}"), Some(UNREAD_WARNING)),
        Earlier::NotAsked { heard } => {
            if let (true, Some(id)) = (heard, own_id)
                && still_allowed()
                && (scope == Scope::Local || matches!(ledger.claim(&mention).await, Ok(true)))
            {
                let (sender, origin) = api.whence(&mention).await;
                let event = bots::Event {
                    source: "slack",
                    origin: &origin,
                    sender: &sender,
                    said: &said,
                    decision: "ignored",
                    reason: Some("A reply that follows someone else's message, without a mention"),
                    ..Default::default()
                };
                bots::log(&id, event);
            }
            return;
        }
    };
    // after the context: a reply that is not for the bot gets no usage
    if bots::wants_help(&said) {
        if scope != Scope::Local && !claim().await {
            return;
        }
        if let Some(id) = own_id {
            let (sender, origin) = api.whence(&mention).await;
            let event = bots::Event {
                source: "slack",
                origin: &origin,
                sender: &sender,
                said: &said,
                decision: "ignored",
                reason: Some("Asked for help"),
                ..Default::default()
            };
            bots::log(&id, event);
        }
        if still_allowed() {
            reply(&api, &mention, &bots::usage()).await;
        }
        return;
    }
    let from = format!("Slack user {}", mention.user);
    let avatar = api.avatar(&mention.user).await;
    let (sender, origin) = api.whence(&mention).await;
    let came = Came {
        origin,
        sender,
        said,
        warning: warning.map(str::to_owned),
    };
    if scope != Scope::Local && !claim().await {
        return;
    }
    if !still_allowed() {
        return;
    }
    let (delivery, progress) = connector.start(
        &machine,
        bot.clone(),
        task,
        from,
        asked,
        Some(came),
        id.as_ref().map(|id| (id.clone(), scope.clone())),
    );
    // no await since the start: a queued run always has its card
    cards.follow(card(
        api,
        cards.buttons.clone(),
        mention,
        bot,
        avatar,
        delivery,
        progress,
    ));
}

/// Keep the thread card of start `delivery` current, whatever happens to the bot's assignment.
async fn card(
    api: Arc<Api>,
    buttons: Arc<Buttons>,
    mention: Mention,
    bot: String,
    avatar: Option<String>,
    delivery: String,
    mut progress: watch::Receiver<Progress>,
) {
    let button = uuid::Uuid::new_v4().simple().to_string();
    let initial = progress.borrow_and_update().clone();
    let first = status_card(&mention, &bot, &initial, avatar.as_deref(), None);
    let Some(reply) = api.message(&first, false).await else {
        return;
    };
    let Some(message) = reply["ts"].as_str().filter(|ts| timestamp(ts)) else {
        return;
    };
    if reply["channel"] != mention.channel {
        return;
    }
    let mut next = initial;
    // the Stop message's ts, posted while a turn runs
    let mut stop: Option<String> = None;
    loop {
        let running = !next.waiting && matches!(next.status, Status::Working | Status::NeedsUser);
        if running && stop.is_none() {
            let posted = api
                .message(&stop_card(&mention, &bot, &button), false)
                .await;
            if let Some(ts) = posted
                .as_ref()
                .and_then(|r| r["ts"].as_str())
                .filter(|ts| timestamp(ts))
            {
                buttons.lock().unwrap().insert(
                    button.clone(),
                    (mention.channel.clone(), ts.to_owned(), delivery.clone()),
                );
                stop = Some(ts.to_owned());
            }
        } else if !running && let Some(ts) = stop.take() {
            buttons.lock().unwrap().remove(&button);
            api.delete(&mention.channel, &ts).await;
        }
        if next.status.terminal() || progress.changed().await.is_err() {
            break;
        }
        next = progress.borrow_and_update().clone();
        let update = status_card(&mention, &bot, &next, avatar.as_deref(), Some(message));
        if api.message(&update, true).await.is_none() {
            break;
        }
    }
    if let Some(ts) = stop {
        buttons.lock().unwrap().remove(&button);
        api.delete(&mention.channel, &ts).await;
    }
}

#[cfg(test)]
mod tests {
    use super::super::run::Provider;
    use super::*;

    fn hello(machine: &str, bots: &[&str], rev: &str) -> Hello {
        Hello {
            version: VERSION,
            machine: machine.into(),
            bots: bots.iter().map(|b| (*b).to_owned()).collect(),
            rev: rev.into(),
        }
    }

    fn connector() -> Connector {
        Connector::new(Timing {
            lease: Duration::from_millis(50),
            offline: Duration::from_millis(50),
            hold: Duration::from_millis(200),
            start_ttl: Duration::from_millis(300),
            shared_wait: Duration::from_millis(100),
            stop_ttl: Duration::from_millis(300),
        })
    }

    #[test]
    fn a_bot_name_picks_its_machine_unless_two_offer_it() {
        let connector = connector();
        connector
            .hello("m1", hello("m1", &["alpha", "both"], "1"))
            .unwrap();
        connector
            .hello("m2", hello("m2", &["beta", "both", "Not A Name"], "1"))
            .unwrap();
        for (text, want) in [
            ("alpha: x", Ok(("m1", "alpha", "x", None))),
            ("beta: y", Ok(("m2", "beta", "y", None))),
            (
                "beta with codex: y",
                Ok(("m2", "beta", "y", Some(Provider::Codex))),
            ),
            ("both: z", Err("several machines (m1, m2)")),
            ("gamma: z", Err("alpha, beta, both")),
        ] {
            let got = connector.route(text);
            match want {
                Ok((m, b, t, a)) => {
                    let asked = Asked {
                        agent: a,
                        ..Asked::default()
                    };
                    assert_eq!(got, Ok((m.into(), b.into(), t.into(), asked)), "{text}");
                }
                Err(part) => assert!(got.unwrap_err().contains(part), "{text}"),
            }
        }
        assert_eq!(
            connector.hello("m1", hello("m2", &[], "1")),
            Err(Refusal::Machine)
        );
        let mut old = hello("m1", &[], "1");
        old.version = 0;
        assert_eq!(connector.hello("m1", old), Err(Refusal::Version));
    }

    #[tokio::test]
    async fn a_poll_under_a_stale_revision_needs_a_hello() {
        let connector = connector();
        assert_eq!(connector.poll("m1", "1").await, Err(Refusal::HelloRequired));
        connector.hello("m1", hello("m1", &["alpha"], "1")).unwrap();
        assert_eq!(connector.poll("m1", "1").await, Ok(Vec::new()));
        connector.hello("m1", hello("m1", &["alpha"], "2")).unwrap();
        assert_eq!(connector.poll("m1", "1").await, Err(Refusal::HelloRequired));
    }

    #[tokio::test]
    async fn an_unacked_delivery_comes_back_with_its_id_until_received() {
        let connector = connector();
        connector.hello("m1", hello("m1", &["alpha"], "1")).unwrap();
        let (id, progress) = connector.start(
            "m1",
            "alpha".into(),
            "x".into(),
            "u".into(),
            Asked::default(),
            None,
            None,
        );
        assert!(progress.borrow().waiting, "m1 never polled");
        let first = connector.poll("m1", "1").await.unwrap();
        assert_eq!(first.iter().map(|d| &d.id).collect::<Vec<_>>(), [&id]);
        let again = connector.poll("m1", "1").await.unwrap();
        assert_eq!(again, first, "redelivered after the lease");
        connector.acks(
            "m1",
            vec![Ack {
                id: id.clone(),
                state: AckState::Received,
                error: None,
            }],
        );
        assert!(!progress.borrow().waiting);
        assert_eq!(connector.poll("m1", "1").await, Ok(Vec::new()));
    }

    #[tokio::test]
    async fn a_queued_shared_start_cannot_outlive_its_listener_assignment() {
        let connector = connector();
        connector.hello("m1", hello("m1", &["alpha"], "1")).unwrap();
        let (_, progress) = connector.start(
            "m1",
            "alpha".into(),
            "x".into(),
            "u".into(),
            Asked::default(),
            None,
            Some((
                uuid::Uuid::new_v4().to_string(),
                Scope::Shared { revision: 1 },
            )),
        );
        assert_eq!(connector.poll("m1", "1").await, Ok(Vec::new()));
        assert_eq!(progress.borrow().status, Status::Failed);
    }

    #[tokio::test]
    async fn a_received_shared_start_outlives_its_short_wait_and_its_assignment() {
        let connector = connector();
        connector.hello("m1", hello("m1", &["alpha"], "1")).unwrap();
        let shared = Scope::Shared { revision: 1 };
        let (id, progress) = connector.start(
            "m1",
            "alpha".into(),
            "x".into(),
            "u".into(),
            Asked::default(),
            None,
            // no such shared bot: its assignment is already gone at the first prune
            Some((uuid::Uuid::new_v4().to_string(), shared)),
        );
        let received = Ack {
            id: id.clone(),
            state: AckState::Received,
            error: None,
        };
        connector.acks("m1", vec![received]);
        tokio::time::sleep(Duration::from_millis(150)).await;
        // any stop prunes
        assert!(connector.stop("no such start").is_err());
        let done = Event {
            delivery: id,
            status: Status::Completed,
            run: Some("r".into()),
            epoch: Some("e".into()),
            link: None,
            answer: Some("late".into()),
            model: None,
            activity: None,
        };
        connector.events("m1", vec![done]);
        let progress = progress.borrow();
        assert_eq!(
            (progress.status, progress.answer.as_deref()),
            (Status::Completed, Some("late"))
        );
    }

    #[tokio::test]
    async fn a_start_nobody_picks_up_fails_and_a_finished_one_refuses_stop() {
        let connector = connector();
        connector.hello("m1", hello("m1", &["alpha"], "1")).unwrap();
        let (_, lost) = connector.start(
            "m1",
            "alpha".into(),
            "x".into(),
            "u".into(),
            Asked::default(),
            None,
            None,
        );
        tokio::time::sleep(Duration::from_millis(350)).await;
        let (id, progress) = connector.start(
            "m1",
            "alpha".into(),
            "y".into(),
            "u".into(),
            Asked::default(),
            None,
            None,
        );
        assert_eq!(lost.borrow().status, Status::Failed);
        let event = |status| Event {
            delivery: id.clone(),
            status,
            run: Some("r".into()),
            epoch: Some("e".into()),
            link: None,
            answer: None,
            model: None,
            activity: None,
        };
        connector.events("m2", vec![event(Status::Working)]);
        assert_eq!(progress.borrow().status, Status::Starting, "not m2's run");
        let long = Event {
            activity: Some("a".repeat(100)),
            answer: Some("é".repeat(MAX_ANSWER + 1)),
            ..event(Status::Working)
        };
        connector.events("m1", vec![long]);
        {
            let progress = progress.borrow();
            let answer = progress.answer.as_deref().unwrap();
            assert_eq!(answer.chars().count(), MAX_ANSWER + 1);
            assert!(answer.ends_with("é…"), "cut on a character, not a byte");
            assert_eq!(
                progress.activity.as_deref().map(|a| a.chars().count()),
                Some(MAX_ACTIVITY + 1)
            );
        }
        connector.events("m1", vec![event(Status::Working)]);
        assert!(
            progress.borrow().answer.is_some(),
            "a reply is kept until replaced"
        );
        assert!(connector.stop(&id).is_ok());
        connector.events("m1", vec![event(Status::Completed), event(Status::Working)]);
        assert_eq!(progress.borrow().status, Status::Completed);
        assert_eq!(connector.stop(&id).unwrap_err(), "this run is over");

        // a run whose last status got lost ends its card too
        let (id, progress) = connector.start(
            "m1",
            "alpha".into(),
            "z".into(),
            "u".into(),
            Asked::default(),
            None,
            None,
        );
        let done = Ack {
            id,
            state: AckState::Done,
            error: None,
        };
        connector.acks("m1", vec![done]);
        assert_eq!(progress.borrow().status, Status::Failed);
    }
}
