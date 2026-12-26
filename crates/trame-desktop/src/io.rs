mod sse;
#[cfg(test)]
mod tests;
mod ws;

use async_channel::{Receiver, Sender};
use reqwest::{Client, Method, Url, header};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, hash_map::Entry},
    future::Future,
    net::IpAddr,
    sync::{Arc, Mutex},
};
use tokio::{
    runtime::Handle,
    sync::mpsc,
    task::{self, AbortHandle},
};

type Headers = Vec<(String, String)>;
type Jobs = Arc<Mutex<HashMap<u64, Job>>>;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum Command {
    Fetch {
        id: u64,
        url: String,
        method: String,
        #[serde(default)]
        headers: Headers,
    },
    AbortFetch {
        id: u64,
    },
    WsOpen {
        id: u64,
        url: String,
        #[serde(default)]
        protocols: Vec<String>,
    },
    WsSend {
        id: u64,
        #[serde(flatten)]
        data: SocketData,
    },
    WsClose {
        id: u64,
        code: Option<u16>,
        #[serde(default)]
        reason: String,
    },
    SseOpen {
        id: u64,
        url: String,
    },
    SseClose {
        id: u64,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
enum SocketData {
    Text { text: String },
    Binary { bytes: Vec<u8> },
}

#[derive(Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Event {
    FetchResponse {
        id: u64,
        status: u16,
        status_text: &'static str,
        url: String,
        headers: Headers,
        #[serde(flatten)]
        body: SocketData,
    },
    FetchError {
        id: u64,
        message: String,
    },
    WsOpen {
        id: u64,
        protocol: String,
    },
    WsMessage {
        id: u64,
        #[serde(flatten)]
        data: SocketData,
    },
    WsError {
        id: u64,
        message: String,
    },
    WsClose {
        id: u64,
        code: u16,
        reason: String,
        was_clean: bool,
    },
    SseOpen {
        id: u64,
    },
    SseMessage {
        id: u64,
        event: String,
        data: String,
        last_event_id: String,
    },
    SseError {
        id: u64,
        message: String,
        closed: bool,
    },
}

async fn emit(events: &Sender<String>, event: Event) -> Result<(), String> {
    let json = serde_json::to_string(&event).map_err(|error| error.to_string())?;
    events.send(json).await.map_err(|error| error.to_string())
}

#[derive(Clone)]
struct Origin(Url);

impl Origin {
    fn new(base: &str) -> Result<Self, String> {
        let url = Url::parse(base).map_err(|error| error.to_string())?;
        let is_loopback = url
            .host_str()
            .and_then(|host| host.trim_matches(['[', ']']).parse::<IpAddr>().ok())
            .is_some_and(|ip| ip.is_loopback());
        if url.scheme() != "http"
            || !is_loopback
            || !url.username().is_empty()
            || url.password().is_some()
            || url.path() != "/"
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err("transport requires a loopback HTTP origin".into());
        }
        Ok(Self(url))
    }

    fn terminal_ws(&self, id: &str) -> Result<Url, String> {
        if id.is_empty()
            || !id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        {
            return Err("Invalid terminal ID".into());
        }
        self.resolve(&format!("/api/term/{id}/ws"), "ws")
    }

    fn resolve(&self, input: &str, scheme: &str) -> Result<Url, String> {
        let mut base = self.0.clone();
        base.set_scheme(scheme)
            .map_err(|()| "invalid transport scheme")?;
        let mut url = base.join(input).map_err(|error| error.to_string())?;
        if url.origin() != base.origin() || !url.username().is_empty() || url.password().is_some() {
            return Err("URL must use the Trame backend origin".into());
        }
        url.set_fragment(None);
        Ok(url)
    }
}

enum JobKind {
    Fetch,
    Socket(mpsc::UnboundedSender<ws::Action>),
    EventSource,
}

struct Job {
    task: AbortHandle,
    kind: JobKind,
}

struct RemoveJob {
    jobs: Jobs,
    id: u64,
}

impl Drop for RemoveJob {
    fn drop(&mut self) {
        let mut jobs = self.jobs.lock().unwrap();
        // A cancellation may have released this ID before its task dropped.
        if let Entry::Occupied(job) = jobs.entry(self.id)
            && job.get().task.id() == task::id()
        {
            job.remove();
        }
    }
}

pub(crate) struct Io {
    runtime: Handle,
    origin: Origin,
    client: Client,
    events: Sender<String>,
    jobs: Jobs,
}

impl Io {
    pub(crate) fn terminal(
        &self,
        id: &str,
    ) -> Result<
        (
            crate::terminal::transport::Attachment,
            Receiver<crate::terminal::transport::Update>,
        ),
        String,
    > {
        Ok(crate::terminal::transport::Attachment::start(
            &self.runtime,
            self.client.clone(),
            self.origin.resolve("/api/term/token", "http")?,
            self.origin.terminal_ws(id)?,
        ))
    }

    pub(crate) fn new(runtime: Handle, base: &str) -> Result<(Self, Receiver<String>), String> {
        let origin = Origin::new(base)?;
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|error| error.to_string())?;
        let (events, receiver) = async_channel::bounded(64);
        let io = Self {
            runtime,
            origin,
            client,
            events,
            jobs: Jobs::default(),
        };
        Ok((io, receiver))
    }

    /// A fresh transport on the same backend, for a reloaded engine; dropping `self` aborts its jobs.
    pub(crate) fn renew(&self) -> (Self, Receiver<String>) {
        let (events, receiver) = async_channel::bounded(64);
        let io = Self {
            runtime: self.runtime.clone(),
            origin: self.origin.clone(),
            client: self.client.clone(),
            events,
            jobs: Jobs::default(),
        };
        (io, receiver)
    }

    /// Runs a command of the JS transport; `body` is a fetch's.
    pub(crate) fn submit(&mut self, command: &str, body: Option<Vec<u8>>) -> Result<(), String> {
        let command = serde_json::from_str(command).map_err(|error| error.to_string())?;
        match command {
            Command::Fetch {
                id,
                url,
                method,
                headers,
            } => {
                let url = self.origin.resolve(&url, "http");
                let client = self.client.clone();
                let events = self.events.clone();
                self.spawn(id, JobKind::Fetch, async move {
                    let perf = crate::perf::enabled().then(|| {
                        let path = url
                            .as_ref()
                            .map_or_else(|_| "?".into(), |u| u.path().to_owned());
                        (std::time::Instant::now(), path)
                    });
                    let event = match fetch(client, url, id, &method, headers, body).await {
                        Ok(event) => event,
                        Err(message) => Event::FetchError { id, message },
                    };
                    if let Some((started, path)) = perf {
                        let bytes = match &event {
                            Event::FetchResponse {
                                body: SocketData::Text { text },
                                ..
                            } => text.len(),
                            Event::FetchResponse {
                                body: SocketData::Binary { bytes },
                                ..
                            } => bytes.len(),
                            _ => 0,
                        };
                        crate::perf::mark(format_args!(
                            "fetch id={id} path={path} ms={:.2} bytes={bytes}",
                            started.elapsed().as_secs_f64() * 1000.
                        ));
                    }
                    let _ = emit(&events, event).await;
                })
            }
            Command::AbortFetch { id } => {
                self.cancel(id, |kind| matches!(kind, JobKind::Fetch));
                Ok(())
            }
            Command::WsOpen { id, url, protocols } => {
                let url = self.origin.resolve(&url, "ws");
                let events = self.events.clone();
                let (commands, receiver) = mpsc::unbounded_channel();
                self.spawn(
                    id,
                    JobKind::Socket(commands),
                    ws::run(id, url, protocols, receiver, events),
                )
            }
            Command::WsSend { id, data } => {
                self.send_socket(id, ws::Action::Send(data));
                Ok(())
            }
            Command::WsClose { id, code, reason } => {
                if code.is_some_and(|code| code != 1000 && !(3000..=4999).contains(&code))
                    || reason.len() > 123
                {
                    return Err("invalid WebSocket close code or reason".into());
                }
                self.send_socket(id, ws::Action::Close { code, reason });
                Ok(())
            }
            Command::SseOpen { id, url } => {
                let url = self.origin.resolve(&url, "http");
                let events = self.events.clone();
                let client = self.client.clone();
                self.spawn(id, JobKind::EventSource, sse::run(id, url, client, events))
            }
            Command::SseClose { id } => {
                self.cancel(id, |kind| matches!(kind, JobKind::EventSource));
                Ok(())
            }
        }
    }

    fn spawn(
        &self,
        id: u64,
        kind: JobKind,
        run: impl Future<Output = ()> + Send + 'static,
    ) -> Result<(), String> {
        let mut jobs = self.jobs.lock().unwrap();
        let Entry::Vacant(entry) = jobs.entry(id) else {
            return Err("transport ID already in use".into());
        };
        let jobs = self.jobs.clone();
        let task = self.runtime.spawn(async move {
            let _remove = RemoveJob { jobs, id };
            run.await;
        });
        entry.insert(Job {
            task: task.abort_handle(),
            kind,
        });
        Ok(())
    }

    fn cancel(&self, id: u64, matches: impl FnOnce(&JobKind) -> bool) {
        let mut jobs = self.jobs.lock().unwrap();
        if let Entry::Occupied(entry) = jobs.entry(id)
            && matches(&entry.get().kind)
        {
            entry.remove().task.abort();
        }
    }

    fn send_socket(&self, id: u64, command: ws::Action) {
        let jobs = self.jobs.lock().unwrap();
        if let Some(Job {
            kind: JobKind::Socket(commands),
            ..
        }) = jobs.get(&id)
        {
            let _ = commands.send(command);
        }
    }
}

impl Drop for Io {
    fn drop(&mut self) {
        self.events.close();
        for (_, job) in self.jobs.lock().unwrap().drain() {
            job.task.abort();
        }
    }
}

async fn fetch(
    client: Client,
    url: Result<Url, String>,
    id: u64,
    method: &str,
    headers: Headers,
    body: Option<Vec<u8>>,
) -> Result<Event, String> {
    let method = Method::from_bytes(method.as_bytes()).map_err(|error| error.to_string())?;
    if body.is_some() && (method == Method::GET || method == Method::HEAD) {
        return Err("GET and HEAD requests cannot carry a body".into());
    }
    let mut request = client.request(method, url?);
    for (name, value) in headers {
        let name =
            header::HeaderName::from_bytes(name.as_bytes()).map_err(|error| error.to_string())?;
        if matches!(
            name,
            header::HOST | header::CONTENT_LENGTH | header::TRANSFER_ENCODING
        ) {
            return Err(format!("request header {name} is managed by the transport"));
        }
        request = request.header(name, value);
    }
    if let Some(body) = body {
        request = request.body(body);
    }
    let response = request.send().await.map_err(|error| error.to_string())?;
    let status = response.status();
    let url = response.url().to_string();
    let headers = response
        .headers()
        .iter()
        .map(|(name, value)| {
            let value = value.as_bytes().iter().copied().map(char::from).collect();
            (name.to_string(), value)
        })
        .collect();
    let body = response
        .bytes()
        .await
        .map_err(|error| error.to_string())?
        .to_vec();
    // JS parses a JSON string natively; a byte array it would have to decode itself
    let body = match String::from_utf8(body) {
        Ok(text) => SocketData::Text { text },
        Err(error) => SocketData::Binary {
            bytes: error.into_bytes(),
        },
    };
    Ok(Event::FetchResponse {
        id,
        status: status.as_u16(),
        status_text: status.canonical_reason().unwrap_or_default(),
        url,
        headers,
        body,
    })
}
