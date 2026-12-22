//! Public webhook URLs over Tailscale Funnel: a listener of its own that takes webhooks, nothing else.

use std::{
    collections::HashMap,
    path::PathBuf,
    process::Stdio,
    sync::{
        Arc, LazyLock,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use anyhow::{Context as _, Result, bail};
use axum::{
    Router,
    body::{Body, to_bytes},
    extract::{Path, State},
    http::HeaderMap,
    response::Response,
    routing::post,
};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt as _, AsyncReadExt as _, BufReader},
    net::TcpListener,
    process::Command,
    sync::{Notify, Semaphore, watch},
    time::{sleep, timeout},
};

use super::{bots, json_response, webhook, with_db};
use crate::{routes::Native, settings};

/// The only ports Tailscale opens to the internet.
const PORTS: [u64; 3] = [443, 8443, 10000];
const DEFAULT_PORT: u64 = 8443;
const MAX_BODY: usize = 1 << 20;
const MAX_AT_ONCE: usize = 8;
const RETRY: Duration = Duration::from_secs(60);
/// Runs its arguments until they end or Trame does, however it ends: its side of stdin then closes.
const LEASH: &str = r#"exec 3<&0
"$@" 3<&- &
child=$!
{ cat; kill "$child"; } <&3 >/dev/null 2>&1 &
watcher=$!
wait "$child"
kill "$watcher""#;

#[derive(Clone, Default)]
struct Status {
    base: Option<String>,
    error: Option<String>,
    /// Where the user allows Funnel for this machine, when Tailscale asks for it.
    allow_url: Option<String>,
}

impl Status {
    fn failed(error: String) -> Self {
        Self {
            error: Some(error),
            ..Self::default()
        }
    }
}

static STATUS: LazyLock<watch::Sender<Status>> =
    LazyLock::new(|| watch::Sender::new(Status::default()));
static WAKE: LazyLock<Notify> = LazyLock::new(Notify::new);
static RUNNING: AtomicBool = AtomicBool::new(false);

/// What the app shows for a webhook reachable at `token`: its public URL, or why it has none.
pub(crate) fn summary(token: &str) -> Value {
    if !RUNNING.load(Ordering::Relaxed) {
        return json!({"url": null, "error": "Funnel is off in this Trame instance", "allowUrl": null});
    }
    let status = STATUS.borrow();
    json!({
        "url": status.base.as_ref().map(|base| format!("{base}/w/{token}")),
        "error": status.error,
        "allowUrl": status.allow_url,
    })
}

/// Look again at which webhooks use the funnel: one was switched on or off, or deleted.
pub(crate) fn wake() {
    WAKE.notify_one();
}

/// Retry now and wait until the funnel is open or says why it is not.
pub(crate) async fn opened() {
    if !RUNNING.load(Ordering::Relaxed) {
        return;
    }
    // an approval still to give stays shown: nothing new is said until the user gives it
    STATUS.send_if_modified(|s| s.allow_url.is_none() && s.error.take().is_some());
    let mut status = STATUS.subscribe();
    wake();
    let settled = status.wait_for(|s| s.base.is_some() || s.error.is_some());
    let _ = timeout(Duration::from_secs(10), settled).await;
}

/// `TRAME_TAILSCALE_BIN`, else `tailscale` on the user's PATH or in the macOS app.
fn binary() -> Option<PathBuf> {
    if let Some(bin) = std::env::var_os("TRAME_TAILSCALE_BIN") {
        return Some(bin.into());
    }
    std::env::split_paths(&crate::cli::user_path())
        .map(|dir| dir.join("tailscale"))
        .chain([PathBuf::from(
            "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        )])
        .find(|path| path.is_file())
}

fn port(settings: &Value) -> Result<u64> {
    match &settings["funnelPort"] {
        Value::Null => Ok(DEFAULT_PORT),
        value => value
            .as_u64()
            .filter(|port| PORTS.contains(port))
            .with_context(|| "funnelPort must be 443, 8443 or 10000"),
    }
}

async fn wanted(native: &Native) -> Result<bool> {
    with_db(native, webhook::any_funnel).await
}

/// While it lives there is a keeper; a workspace opened after it starts from nothing.
struct Keeping;

impl Keeping {
    fn start() -> Self {
        RUNNING.store(true, Ordering::Relaxed);
        Self
    }
}

impl Drop for Keeping {
    fn drop(&mut self) {
        RUNNING.store(false, Ordering::Relaxed);
        STATUS.send_replace(Status::default());
    }
}

/// Keep the funnel open while a webhook uses it, and only while Trame runs.
pub(crate) async fn keeper(native: Native) {
    let _keeping = Keeping::start();
    loop {
        let ended = match wanted(&native).await {
            Ok(true) => hold(&native).await,
            Ok(false) => {
                STATUS.send_replace(Status::default());
                WAKE.notified().await;
                continue;
            }
            Err(error) => Err(error),
        };
        let status = match ended {
            Ok(None) => continue,
            Ok(Some(status)) => status,
            Err(error) => Status::failed(format!("{error:#}")),
        };
        eprintln!(
            "webhook funnel: {}",
            status.error.as_deref().unwrap_or_default()
        );
        STATUS.send_replace(status);
        tokio::select! {
            () = WAKE.notified() => {}
            () = sleep(RETRY) => {}
        }
    }
}

/// Open the funnel and serve it until no webhook uses it, or say why it did not stay open.
async fn hold(native: &Native) -> Result<Option<Status>> {
    let bin = find_binary().await?;
    let port = port(&settings::read(&native.settings))?;
    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    let target = format!("http://127.0.0.1:{}", listener.local_addr()?.port());
    let port = format!("--https={port}");
    // in the foreground, Tailscale closes the public URL as soon as this process ends
    let mut command = leashed(&bin);
    command.args(["funnel", "--yes", &port, &target]);
    let mut child = command.spawn().context("could not start tailscale")?;
    let (Some(stdout), Some(mut stderr)) = (child.stdout.take(), child.stderr.take()) else {
        bail!("could not read tailscale's output");
    };
    let tunnel = async {
        let (mut asked, mut said) = (None, String::new());
        let announced = async {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if let Some(status) = announcement(line.trim()) {
                    asked = Some(status.clone()).filter(|s| s.allow_url.is_some());
                    STATUS.send_replace(status);
                }
            }
        };
        let _ = tokio::join!(announced, stderr.read_to_string(&mut said));
        // an approval Tailscale asked for says more than its exit
        asked.unwrap_or_else(|| Status::failed(reason(&said).to_owned()))
    };
    let unwanted = async {
        loop {
            match wanted(native).await {
                Ok(true) => WAKE.notified().await,
                Ok(false) => return,
                Err(_) => sleep(Duration::from_secs(5)).await,
            }
        }
    };
    tokio::select! {
        status = tunnel => Ok(Some(status)),
        served = axum::serve(listener, router(native.clone())) => Ok(served.map(|()| None)?),
        () = unwanted => Ok(None),
    }
}

/// What `tailscale` gave as the reason it stopped; its help may follow an `error:` line.
fn reason(said: &str) -> &str {
    let mut lines = said.lines().map(str::trim).filter(|line| !line.is_empty());
    let error = lines.clone().find_map(|line| line.strip_prefix("error: "));
    error
        .or_else(|| lines.next_back())
        .unwrap_or("tailscale funnel stopped")
}

async fn find_binary() -> Result<PathBuf> {
    // the first lookup asks the login shell for its PATH
    crate::blocking::spawn(binary)
        .await?
        .context("Tailscale is not installed on this machine")
}

/// `bin` on a leash: dropping the child ends it. Killing the shell instead could leave `bin` behind.
fn leashed(bin: &std::path::Path) -> Command {
    let mut command = Command::new("/bin/sh");
    command
        .args(["-c", LEASH, "sh"])
        .arg(bin)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command
}

/// The public URL `tailscale funnel` prints, or the page it asks to open when Funnel is not allowed.
fn announcement(line: &str) -> Option<Status> {
    let host = line.strip_prefix("https://")?.split(['/', ':']).next()?;
    Some(if host.ends_with(".ts.net") {
        Status {
            base: Some(line.trim_end_matches('/').to_owned()),
            ..Status::default()
        }
    } else {
        Status {
            allow_url: Some(line.to_owned()),
            ..Status::failed("Allow Funnel for this machine in Tailscale first".to_owned())
        }
    })
}

#[derive(Clone)]
struct Door {
    native: Native,
    slots: Arc<Semaphore>,
}

fn router(native: Native) -> Router {
    Router::new()
        .route("/w/{token}", post(receive))
        .with_state(Door {
            native,
            slots: Arc::new(Semaphore::new(MAX_AT_ONCE)),
        })
}

/// A delivery from the internet: `token` names the webhook, whose own secret must then match.
async fn receive(
    State(door): State<Door>,
    Path(token): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let not_found = || json_response(404, json!({"error":"not found"}));
    let failed = || json_response(500, json!({"error":"could not take the delivery"}));
    if token.len() != 32 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return not_found();
    }
    let Ok(_slot) = door.slots.try_acquire() else {
        return json_response(429, json!({"error":"too many deliveries at once"}));
    };
    // only a known webhook gets its body read
    let named = token.clone();
    match with_db(&door.native, move |db| webhook::by_funnel(db, &named)).await {
        Ok(Some(_)) => {}
        Ok(None) => return not_found(),
        Err(_) => return failed(),
    }
    let Ok(Ok(raw)) = timeout(Duration::from_secs(15), to_bytes(body, MAX_BODY)).await else {
        return json_response(413, json!({"error":"body too large or too slow"}));
    };
    let headers: HashMap<String, String> = headers
        .iter()
        .filter_map(|(k, v)| Some((k.as_str().to_owned(), v.to_str().ok()?.to_owned())))
        .collect();
    let native = door.native.clone();
    let handled = with_db(&door.native, move |db| {
        // again: it may have been switched off while the body came in
        let Some(wh) = webhook::by_funnel(db, &token)? else {
            return Ok(None);
        };
        let Some(bot) = bots::get(db, &wh.bot_id)? else {
            return Ok(None);
        };
        Ok(Some(webhook::receive(
            db, &native, &bot, &wh, &headers, &raw, "funnel",
        )))
    })
    .await;
    match handled {
        // the run's folder and session stay on this machine
        Ok(Some((status, said))) => json_response(
            status,
            json!({"ok": status < 300, "reason": said["reason"], "error": said["error"]}),
        ),
        Ok(None) => not_found(),
        Err(_) => failed(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_tailnet_address_is_taken_for_the_public_url() {
        let base = |line: &str| announcement(line).map(|status| (status.base, status.allow_url));
        let public = "https://box.tail.ts.net:8443";
        assert_eq!(
            base(&format!("{public}/")),
            Some((Some(public.into()), None))
        );
        let approval = "https://login.tailscale.com/f/funnel?node=n";
        assert_eq!(base(approval), Some((None, Some(approval.into()))));
        assert_eq!(base("|-- proxy http://127.0.0.1:4000"), None);
    }

    #[test]
    fn the_reason_is_tailscales_error_not_the_help_after_it() {
        for (said, want) in [
            ("error: bad port\n\nUSAGE\n  tailscale funnel\n", "bad port"),
            (
                "listener already exists for port 443\n",
                "listener already exists for port 443",
            ),
            ("\n", "tailscale funnel stopped"),
        ] {
            assert_eq!(reason(said), want);
        }
    }

    #[tokio::test]
    async fn the_funnel_ends_when_trame_dies_without_a_word() {
        let mut child = leashed(std::path::Path::new("sleep"))
            .arg("600")
            .spawn()
            .unwrap();
        // all a killed Trame does is let go of its end
        drop(child.stdin.take());
        timeout(Duration::from_secs(5), child.wait())
            .await
            .unwrap()
            .unwrap();
    }

    #[test]
    fn only_the_ports_funnel_opens_are_taken() {
        for (settings, want) in [
            (json!({}), Some(8443)),
            (json!({"funnelPort":443}), Some(443)),
            (json!({"funnelPort":41995}), None),
            (json!({"funnelPort":"8443"}), None),
        ] {
            assert_eq!(port(&settings).ok(), want, "{settings}");
        }
    }
}
