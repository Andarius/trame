#![allow(
    clippy::cast_possible_truncation,
    reason = "pixel, cell and index values are small and in range"
)]
use anyhow::{Context, Result, bail};
use async_channel::{Receiver, Sender};
use futures_util::{SinkExt, StreamExt};
use reqwest::{Client, Url};
use serde::Deserialize;
use serde_json::json;
use std::{sync::Arc, time::Duration};
use tokio::{
    runtime::Handle,
    sync::{OwnedSemaphorePermit, Semaphore, mpsc, watch},
    task::JoinHandle,
};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{Bytes, Message, protocol::WebSocketConfig},
};

const REPLAY_BYTES: usize = 1 << 20;
const BUFFER_BYTES: usize = 4 * REPLAY_BYTES;

pub(crate) struct BufferedOutput {
    pub(crate) bytes: Bytes,
    _permit: OwnedSemaphorePermit,
}

pub(crate) enum Update {
    Bytes(BufferedOutput),
    Reset { skipped: u64 },
    Connection(&'static str),
    Exit(Option<u32>),
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum Control {
    Attach { offset: u64, reset: bool },
    Exit { code: Option<u32> },
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Size(u16, u16);

impl Size {
    fn auth(self, token: &str, from: Option<u64>) -> Message {
        json!({"type":"auth", "token":token, "from":from, "cols":self.0, "rows":self.1})
            .to_string()
            .into()
    }

    fn resize(self) -> Message {
        json!({"type":"resize", "cols":self.0, "rows":self.1})
            .to_string()
            .into()
    }
}

pub(crate) struct Attachment {
    pub(crate) input: watch::Receiver<Option<mpsc::UnboundedSender<Vec<u8>>>>,
    size: watch::Sender<Size>,
    task: JoinHandle<()>,
}

impl Attachment {
    pub(crate) fn start(
        runtime: &Handle,
        client: Client,
        token_url: Url,
        ws_url: Url,
    ) -> (Self, Receiver<Update>) {
        let (keyboard, input) = watch::channel(None);
        let (size, dimensions) = watch::channel(Size(80, 24));
        let (updates, output) = async_channel::unbounded();
        let task = runtime.spawn(async move {
            let mut stream = Stream {
                keyboard,
                dimensions,
                updates,
                budget: Arc::new(Semaphore::new(BUFFER_BYTES)),
                offset: None,
            };
            let mut delay = Duration::from_millis(200);
            loop {
                let result = async {
                    #[derive(Deserialize)]
                    struct Token {
                        token: String,
                    }
                    let body = client
                        .get(token_url.clone())
                        .send()
                        .await?
                        .error_for_status()?
                        .bytes()
                        .await?;
                    let token: Token = serde_json::from_slice(&body)?;
                    stream
                        .connect(ws_url.as_str(), &token.token, &mut delay)
                        .await
                }
                .await;
                if matches!(result, Ok(true)) || stream.updates.is_closed() {
                    break;
                }
                if let Err(error) = result {
                    eprintln!("Terminal attachment: {error}");
                }
                if stream
                    .updates
                    .send(Update::Connection("reconnecting"))
                    .await
                    .is_err()
                {
                    break;
                }
                tokio::time::sleep(delay).await;
                delay = (delay * 2).min(Duration::from_secs(5));
            }
        });
        (Self { input, size, task }, output)
    }

    pub(crate) fn resize(&self, cols: u16, rows: u16) {
        self.size.send_if_modified(|size| {
            let next = Size(cols, rows);
            let changed = *size != next;
            *size = next;
            changed
        });
    }
}

impl Drop for Attachment {
    fn drop(&mut self) {
        self.task.abort();
    }
}

struct Stream {
    keyboard: watch::Sender<Option<mpsc::UnboundedSender<Vec<u8>>>>,
    dimensions: watch::Receiver<Size>,
    updates: Sender<Update>,
    budget: Arc<Semaphore>,
    offset: Option<u64>,
}

enum SessionEnd {
    Done,
    Retry,
    Lagged,
}

impl Stream {
    async fn connect(&mut self, url: &str, token: &str, delay: &mut Duration) -> Result<bool> {
        loop {
            match self.session(url, token, delay).await? {
                SessionEnd::Done => return Ok(true),
                SessionEnd::Retry => return Ok(false),
                // Reclaim the unread offset before it leaves the backend's replay ring.
                SessionEnd::Lagged => {}
            }
        }
    }

    async fn session(
        &mut self,
        url: &str,
        token: &str,
        delay: &mut Duration,
    ) -> Result<SessionEnd> {
        let config = WebSocketConfig::default().max_message_size(Some(REPLAY_BYTES));
        let (mut ws, _) = connect_async_with_config(url, Some(config), true).await?;
        let auth = self.dimensions.borrow_and_update().auth(token, self.offset);
        ws.send(auth).await?;
        let (mut writer, reader) = ws.split();
        let mut incoming = reader.ready_chunks(64);
        // A disconnected socket drops its own input queue before a reattach.
        let (input, mut keyboard) = mpsc::unbounded_channel::<Vec<u8>>();
        let mut attached = false;
        let trace = std::env::var_os("TRAME_DESKTOP_TRACE_XTEST").is_some();
        let (mut high_water, mut blocked) = (0, 0usize);
        loop {
            let batch = tokio::select! {
                batch = incoming.next() => batch.context("WebSocket disconnected")?,
                data = keyboard.recv(), if attached => {
                    let Some(data) = data else { return Ok(SessionEnd::Done) };
                    writer.send(Message::Binary(data.into())).await?;
                    continue;
                }
                changed = self.dimensions.changed(), if attached => {
                    if changed.is_err() { return Ok(SessionEnd::Done); }
                    let resize = self.dimensions.borrow_and_update().resize();
                    writer.send(resize).await?;
                    continue;
                }
            };
            let mut frames = batch.into_iter().peekable();
            while let Some(frame) = frames.next() {
                match frame? {
                    Message::Text(text) => match serde_json::from_str::<Control>(&text)? {
                        Control::Attach { offset, reset } => {
                            let skipped = self.offset.map_or(0, |from| offset.saturating_sub(from));
                            if trace {
                                eprintln!(
                                    "trame_pty_attach offset={offset} reset={reset} skipped={skipped}"
                                );
                            }
                            self.offset = Some(offset);
                            attached = true;
                            self.keyboard.send_replace(Some(input.clone()));
                            *delay = Duration::from_millis(200);
                            if reset {
                                self.updates.send(Update::Reset { skipped }).await?;
                            }
                            self.updates.send(Update::Connection("connected")).await?;
                        }
                        Control::Exit { code } => {
                            self.updates.send(Update::Exit(code)).await?;
                            return Ok(SessionEnd::Done);
                        }
                    },
                    Message::Binary(mut bytes) if attached => {
                        if matches!(frames.peek(), Some(Ok(Message::Binary(_)))) {
                            let mut joined = bytes.to_vec();
                            while let Some(Ok(Message::Binary(next))) =
                                frames.next_if(|f| matches!(f, Ok(Message::Binary(b)) if joined.len() + b.len() <= BUFFER_BYTES))
                            {
                                joined.extend_from_slice(&next);
                            }
                            bytes = joined.into();
                        }
                        let size = bytes.len() as u64;
                        if size != 0 {
                            // Charge small frames at least 1 KiB to bound queue overhead too.
                            let charge = bytes.len().max(1024);
                            if trace {
                                let available = self.budget.available_permits();
                                high_water = high_water.max(BUFFER_BYTES - available);
                                blocked += usize::from(available < charge);
                            }
                            let permit = self
                                .budget
                                .clone()
                                .acquire_many_owned(charge as u32)
                                .await?;
                            self.updates
                                .send(Update::Bytes(BufferedOutput {
                                    bytes,
                                    _permit: permit,
                                }))
                                .await?;
                            *self.offset.as_mut().expect("attach offset") += size;
                        }
                    }
                    Message::Binary(_) => bail!("PTY output before attach"),
                    Message::Ping(_) => writer.flush().await?,
                    Message::Close(frame) => {
                        let state = match frame.map(|frame| u16::from(frame.code)) {
                            Some(4000) => "superseded",
                            Some(4002) if attached => {
                                if trace {
                                    eprintln!(
                                        "trame_pty_lag peak_charged_bytes={high_water} queue_full={blocked}"
                                    );
                                }
                                return Ok(SessionEnd::Lagged);
                            }
                            Some(4404) => "gone",
                            Some(4503) => "stopping",
                            _ => return Ok(SessionEnd::Retry),
                        };
                        self.updates.send(Update::Connection(state)).await?;
                        return Ok(SessionEnd::Done);
                    }
                    _ => {}
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;
    use tokio_tungstenite::accept_async;

    #[tokio::test]
    async fn terminal_reconnect_resumes_binary_stream_and_resizes_the_pty() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            for (index, from) in [None, Some(13), Some(13)].into_iter().enumerate() {
                let (socket, _) = listener.accept().await.unwrap();
                let mut ws = accept_async(socket).await.unwrap();
                let auth = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let (cols, rows) = if from.is_none() { (80, 24) } else { (112, 37) };
                assert_eq!(
                    serde_json::from_str::<serde_json::Value>(&auth).unwrap(),
                    json!({"type":"auth","token":"private","from":from,"cols":cols,"rows":rows})
                );
                ws.send(
                    json!({"type":"attach","offset":if index == 2 { 42 } else { from.unwrap_or(10) },"reset":index != 1})
                        .to_string()
                        .into(),
                )
                .await
                .unwrap();
                if index == 1 {
                    let lagged = tokio_tungstenite::tungstenite::protocol::CloseFrame {
                        code: 4002.into(),
                        reason: "lagged".into(),
                    };
                    ws.close(Some(lagged)).await.unwrap();
                    continue;
                }
                if index == 2 {
                    ws.send(r#"{"type":"exit","code":15}"#.into())
                        .await
                        .unwrap();
                    break;
                }
                ws.send(Message::Binary(vec![0, 255, 128].into()))
                    .await
                    .unwrap();
                let mut received_resize = false;
                let mut received_input = false;
                for _ in 0..2 {
                    match ws.next().await.unwrap().unwrap() {
                        Message::Binary(bytes) => {
                            assert_eq!(&bytes[..], &[27, 91, 65]);
                            received_input = true;
                        }
                        Message::Text(text) => {
                            assert_eq!(
                                serde_json::from_str::<serde_json::Value>(&text).unwrap(),
                                json!({"type":"resize","cols":112,"rows":37})
                            );
                            received_resize = true;
                        }
                        other => panic!("unexpected {other:?}"),
                    }
                }
                assert!(received_resize && received_input);
                ws.close(None).await.unwrap();
            }
        });
        let (keyboard, keyboard_tx) = watch::channel(None);
        let (resize, dimensions) = watch::channel(Size(80, 24));
        let (updates, received) = async_channel::bounded(10);
        let client = tokio::spawn(async move {
            let mut stream = Stream {
                keyboard,
                dimensions,
                updates,
                budget: Arc::new(Semaphore::new(BUFFER_BYTES)),
                offset: None,
            };
            let mut delay = Duration::ZERO;
            assert!(!stream.connect(&url, "private", &mut delay).await.unwrap());
            assert!(stream.connect(&url, "private", &mut delay).await.unwrap());
        });
        tokio::time::timeout(Duration::from_secs(5), async {
            assert!(matches!(received.recv().await.unwrap(), Update::Reset { skipped: 0 }));
            assert!(matches!(received.recv().await.unwrap(), Update::Connection("connected")));
            assert!(matches!(received.recv().await.unwrap(), Update::Bytes(b) if b.bytes[..] == [0, 255, 128]));
            resize.send(Size(112, 37)).unwrap();
            keyboard_tx.borrow().as_ref().unwrap().send(vec![27, 91, 65]).unwrap();
            assert!(matches!(received.recv().await.unwrap(), Update::Connection("connected")));
            assert!(matches!(received.recv().await.unwrap(), Update::Reset { skipped: 29 }));
            assert!(matches!(received.recv().await.unwrap(), Update::Connection("connected")));
            assert!(matches!(received.recv().await.unwrap(), Update::Exit(Some(15))));
            server.await.unwrap();
            client.await.unwrap();
        }).await.expect("PTY framing test timed out");
    }
}
