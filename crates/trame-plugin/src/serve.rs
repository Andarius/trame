// The plugin's process: HTTP/1.1 on the listener Trame passes as stdin.
use crate::{
    CONTROL, Command, ENV_ORIGIN, ENV_ROOT, ENV_SETTINGS, Manifest, Native, PROTOCOL, Plugin,
    json_response, settings,
};
use axum::{
    Router,
    body::{Body, Bytes},
    http::Request,
    response::Response,
};
use serde_json::{Value, json};
use std::{
    convert::Infallible,
    os::fd::AsFd,
    process::ExitCode,
    sync::{
        Once,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

/// Trame opens `events` right after starting the process; without it, nobody is watching us.
const LEASE_WITHIN: Duration = Duration::from_secs(10);
/// From losing a stream to Trame's next one, when it is still there.
const LEASE_GAP: Duration = Duration::from_secs(1);
/// The UI asks Trame for badges every 5 s.
const BADGE_EVERY: Duration = Duration::from_secs(2);
const BODY_LIMIT: usize = 32 << 20;
/// How many `events` streams were opened; the last one is the lease.
static LEASES: AtomicU64 = AtomicU64::new(0);

/// What `--manifest` prints.
pub fn manifest(p: &dyn Plugin) -> Manifest {
    let pair = |(a, b): (&str, &str)| (a.to_owned(), b.to_owned());
    Manifest {
        protocol: PROTOCOL,
        id: p.id().to_owned(),
        label: p.label().to_owned(),
        glyph: p.glyph().to_owned(),
        description: p.description().to_owned(),
        version: p.version().map(pair),
        page_icon: p.page_icon().map(pair),
        card_faces: p.card_faces().map(str::to_owned),
        commands: p
            .commands()
            .iter()
            .map(|c| Command {
                name: c.name.to_owned(),
                usage: c.usage.to_owned(),
                summary: c.summary.to_owned(),
            })
            .collect(),
    }
}

// Trame is gone or asked: the hook may block (it kills what the plugin started)
fn shutdown(p: &'static dyn Plugin) {
    // Trame's stop call also ends the lease: one hook run, not two at once
    static ONE: Once = Once::new();
    ONE.call_once(|| {
        std::thread::spawn(move || {
            p.stop();
            #[allow(clippy::exit, reason = "the process ends with its lease")]
            std::process::exit(0);
        });
    });
}

/// Held by the `events` stream: losing the last one means Trame ended, however it ended.
struct Lease(u64, &'static dyn Plugin);
impl Drop for Lease {
    fn drop(&mut self) {
        let (lease, p) = (self.0, self.1);
        std::thread::spawn(move || {
            // the first may be a dead stream, queued for a process that crashed before us
            std::thread::sleep(LEASE_GAP);
            if LEASES.load(Ordering::SeqCst) == lease {
                shutdown(p);
            }
        });
    }
}

/// `{"badge": n}` lines, one at once and one per change.
fn events(p: &'static dyn Plugin, native: Native) -> Response {
    let lease = Lease(LEASES.fetch_add(1, Ordering::SeqCst) + 1, p);
    let stream = futures_util::stream::unfold(
        (lease, native, None::<Option<u64>>),
        |(lease, native, last)| async move {
            loop {
                let p = lease.1;
                let badge = p.badge(&settings::plugin(&native.settings, p.id()));
                if last != Some(badge) {
                    let line = Bytes::from(format!("{}\n", json!({"badge": badge})));
                    return Some((Ok::<_, Infallible>(line), (lease, native, Some(badge))));
                }
                tokio::time::sleep(BADGE_EVERY).await;
            }
        },
    );
    Response::new(Body::from_stream(stream))
}

async fn control(
    p: &'static dyn Plugin,
    native: Native,
    call: &str,
    req: Request<Body>,
) -> Response {
    if call == "events" {
        return events(p, native);
    }
    let body = axum::body::to_bytes(req.into_body(), BODY_LIMIT)
        .await
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok());
    let Some(mut body) = body else {
        return json_response(400, json!({"error": "expected a JSON body"}));
    };
    let out = match call {
        "sanitize" => p.sanitize(&body["raw"], &body["current"]),
        "settings-view" => p.settings_view(&body),
        "ungated" => json!(p.ungated(body.as_str().unwrap_or(""))),
        "enabled" => {
            p.on_enabled(&native);
            Value::Null
        }
        "command" => {
            let name = body["name"].as_str().unwrap_or("").to_owned();
            let args = serde_json::from_value(body["args"].take()).unwrap_or_default();
            json!(p.command(native, name, args).await)
        }
        "stop" => {
            shutdown(p);
            Value::Null
        }
        _ => return json_response(404, json!({"error": format!("unknown call {call}")})),
    };
    json_response(200, out)
}

fn router(p: &'static dyn Plugin, native: Native) -> Router {
    let prefix = format!("/api/plugins/{}", p.id());
    Router::new().fallback(move |req: Request<Body>| {
        let native = native.clone();
        let path = req.uri().path().to_owned();
        let sub = path.strip_prefix(&prefix).map(|sub| match sub {
            "" => "/".to_owned(),
            sub => sub.to_owned(),
        });
        async move {
            match (path.strip_prefix(CONTROL), sub) {
                (Some(call), _) => control(p, native, call, req).await,
                (None, Some(sub)) => p.route(native, sub, req).await,
                (None, None) => json_response(404, json!({"error": "not found"})),
            }
        }
    })
}

/// A plugin's whole `main`: answers `--manifest`, else serves until Trame stops it.
#[allow(clippy::print_stderr, reason = "a program's output")]
pub fn serve(p: &'static dyn Plugin) -> ExitCode {
    match run(p) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("plugin {}: {e:#}", p.id());
            ExitCode::FAILURE
        }
    }
}

#[allow(
    clippy::print_stdout,
    clippy::print_stderr,
    reason = "a program's output"
)]
fn run(p: &'static dyn Plugin) -> anyhow::Result<()> {
    if std::env::args().nth(1).as_deref() == Some("--manifest") {
        println!("{}", serde_json::to_string_pretty(&manifest(p))?);
        return Ok(());
    }
    let Some(root) = std::env::var_os(ENV_ROOT) else {
        anyhow::bail!("a Trame plugin: Trame starts it (`--manifest` prints what it declares)");
    };
    let native = Native {
        root: root.into(),
        origin: std::env::var(ENV_ORIGIN).unwrap_or_default(),
        settings: std::env::var_os(ENV_SETTINGS).unwrap_or_default().into(),
    };
    // Trame keeps this listener open, so requests queue across a restart of ours
    let listener =
        std::os::unix::net::UnixListener::from(std::io::stdin().as_fd().try_clone_to_owned()?);
    listener.set_nonblocking(true)?;
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        // each may hold a database session: as many as Trame's own blocking work
        .max_blocking_threads(16)
        .enable_all()
        .build()?
        .block_on(async move {
            let listener = tokio::net::UnixListener::from_std(listener)?;
            let _task = p.start(native.clone());
            tokio::spawn(async move {
                tokio::time::sleep(LEASE_WITHIN).await;
                if LEASES.load(Ordering::SeqCst) == 0 {
                    eprintln!("plugin {}: Trame never connected", p.id());
                    shutdown(p);
                }
            });
            axum::serve(listener, router(p, native)).await?;
            Ok(())
        })
}
