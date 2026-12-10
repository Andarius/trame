use super::{Client, Event, Sender, Url, emit};
use reqwest::{Response, StatusCode, header};
use std::time::Duration;

pub(super) async fn run(id: u64, url: Result<Url, String>, client: Client, events: Sender<String>) {
    let url = match url {
        Ok(url) => url,
        Err(message) => {
            let _ = emit(
                &events,
                Event::SseError {
                    id,
                    message,
                    closed: true,
                },
            )
            .await;
            return;
        }
    };
    let mut last_event_id = String::new();
    let mut retry = Duration::from_secs(3);
    loop {
        let mut request = client
            .get(url.clone())
            .header(header::ACCEPT, "text/event-stream")
            .header(header::CACHE_CONTROL, "no-cache");
        if !last_event_id.is_empty() {
            request = request.header("last-event-id", last_event_id.as_str());
        }
        let message = match request.send().await {
            Ok(response) if is_event_stream(&response) => {
                let mut stream = Stream::new(last_event_id, retry);
                let result = consume(id, response, &mut stream, &events).await;
                last_event_id = stream.last_event_id;
                retry = stream.retry;
                result.err().unwrap_or_else(|| "event stream ended".into())
            }
            Ok(response) => {
                let message = format!("event stream rejected (HTTP {})", response.status());
                let _ = emit(
                    &events,
                    Event::SseError {
                        id,
                        message,
                        closed: true,
                    },
                )
                .await;
                return;
            }
            Err(error) => error.to_string(),
        };
        if emit(
            &events,
            Event::SseError {
                id,
                message,
                closed: false,
            },
        )
        .await
        .is_err()
        {
            return;
        }
        tokio::time::sleep(retry).await;
    }
}

fn is_event_stream(response: &Response) -> bool {
    response.status() == StatusCode::OK
        && response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|mime| {
                mime.split(';')
                    .next()
                    .unwrap_or_default()
                    .trim()
                    .eq_ignore_ascii_case("text/event-stream")
            })
}

async fn consume(
    id: u64,
    mut response: Response,
    stream: &mut Stream,
    events: &Sender<String>,
) -> Result<(), String> {
    emit(events, Event::SseOpen { id }).await?;
    while let Some(chunk) = response.chunk().await.map_err(|error| error.to_string())? {
        for event in chunk.iter().filter_map(|&byte| stream.feed(id, byte)) {
            emit(events, event).await?;
        }
    }
    Ok(())
}

struct Stream {
    line: Vec<u8>,
    skip_lf: bool,
    first_line: bool,
    last_event_id: String,
    pending_id: String,
    retry: Duration,
    event_type: String,
    data: String,
}

impl Stream {
    fn new(last_event_id: String, retry: Duration) -> Self {
        Self {
            line: Vec::new(),
            skip_lf: false,
            first_line: true,
            pending_id: last_event_id.clone(),
            last_event_id,
            retry,
            event_type: String::new(),
            data: String::new(),
        }
    }

    fn feed(&mut self, id: u64, byte: u8) -> Option<Event> {
        let skip_lf = std::mem::replace(&mut self.skip_lf, byte == b'\r');
        match byte {
            b'\n' if skip_lf => return None,
            b'\n' | b'\r' => {}
            _ => {
                self.line.push(byte);
                return None;
            }
        }
        let line = String::from_utf8_lossy(&self.line);
        let line = if std::mem::take(&mut self.first_line) {
            line.strip_prefix('\u{feff}').unwrap_or(&line)
        } else {
            &line
        };
        let event = if line.is_empty() {
            self.last_event_id.clone_from(&self.pending_id);
            let event_type = std::mem::take(&mut self.event_type);
            self.data.pop().map(|_| Event::SseMessage {
                id,
                event: if event_type.is_empty() {
                    "message".into()
                } else {
                    event_type
                },
                data: std::mem::take(&mut self.data),
                last_event_id: self.last_event_id.clone(),
            })
        } else {
            let (field, value) = line.split_once(':').unwrap_or((line, ""));
            let value = value.strip_prefix(' ').unwrap_or(value);
            match field {
                "event" => self.event_type = value.into(),
                "data" => {
                    self.data.push_str(value);
                    self.data.push('\n');
                }
                "id" if !value.contains('\0') => self.pending_id = value.into(),
                "retry" if value.bytes().all(|byte| byte.is_ascii_digit()) => {
                    if let Ok(milliseconds) = value.parse() {
                        self.retry = Duration::from_millis(milliseconds);
                    }
                }
                _ => {}
            }
            None
        };
        self.line.clear();
        event
    }
}
