use super::{Event, Sender, SocketData, Url, emit};
use futures_util::{SinkExt, StreamExt};
use std::time::Duration;
use tokio::{net::TcpStream, sync::mpsc, time::timeout};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async_with_config,
    tungstenite::{
        Error, Message, client::IntoClientRequest, http::header::SEC_WEBSOCKET_PROTOCOL,
        protocol::CloseFrame,
    },
};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

pub(super) enum Action {
    Send(SocketData),
    Close { code: Option<u16>, reason: String },
}

pub(super) async fn run(
    id: u64,
    url: Result<Url, String>,
    protocols: Vec<String>,
    mut commands: mpsc::UnboundedReceiver<Action>,
    events: Sender<String>,
) {
    let event = match connect(id, url, protocols, &mut commands, &events).await {
        Ok(event) => event,
        Err(message) => {
            let _ = emit(&events, Event::WsError { id, message }).await;
            Event::WsClose {
                id,
                code: 1006,
                reason: String::new(),
                was_clean: false,
            }
        }
    };
    let _ = emit(&events, event).await;
}

fn closed(id: u64, frame: Option<CloseFrame>, was_clean: bool) -> Event {
    let (code, reason) = frame
        .map(|frame| (u16::from(frame.code), frame.reason.to_string()))
        .unwrap_or_else(|| (1005, String::new()));
    Event::WsClose {
        id,
        code,
        reason,
        was_clean,
    }
}

async fn connect(
    id: u64,
    url: Result<Url, String>,
    protocols: Vec<String>,
    commands: &mut mpsc::UnboundedReceiver<Action>,
    events: &Sender<String>,
) -> Result<Event, String> {
    let mut request = url?
        .as_str()
        .into_client_request()
        .map_err(|error| error.to_string())?;
    if !protocols.is_empty() {
        let value = protocols
            .join(", ")
            .parse()
            .map_err(|error| format!("invalid WebSocket protocols: {error}"))?;
        request.headers_mut().insert(SEC_WEBSOCKET_PROTOCOL, value);
    }
    let (mut socket, response) = tokio::select! {
        result = connect_async_with_config(request, None, true) => result.map_err(|error| error.to_string())?,
        _ = commands.recv() => return Err("WebSocket closed during upgrade".into()),
    };
    let protocol = response
        .headers()
        .get(SEC_WEBSOCKET_PROTOCOL)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    emit(events, Event::WsOpen { id, protocol }).await?;
    loop {
        tokio::select! {
            message = socket.next() => {
                let message = message.ok_or("WebSocket ended without a close frame")?
                    .map_err(|error| error.to_string())?;
                let data = match message {
                    Message::Text(text) => SocketData::Text { text: text.to_string() },
                    Message::Binary(bytes) => SocketData::Binary { bytes: bytes.to_vec() },
                    Message::Close(close) => {
                        let was_clean = matches!(socket.flush().await, Ok(()) | Err(Error::ConnectionClosed));
                        return Ok(closed(id, close, was_clean));
                    }
                    Message::Ping(_) => {
                        socket.flush().await.map_err(|error| error.to_string())?;
                        continue;
                    }
                    _ => continue,
                };
                emit(events, Event::WsMessage { id, data }).await?;
            }
            action = commands.recv() => match action {
                Some(Action::Send(data)) => {
                    let message = match data {
                        SocketData::Text { text } => Message::Text(text.into()),
                        SocketData::Binary { bytes } => Message::Binary(bytes.into()),
                    };
                    socket.send(message).await.map_err(|error| error.to_string())?;
                }
                Some(Action::Close { code, reason }) => {
                    let peer = timeout(Duration::from_secs(5), close(&mut socket, code, reason))
                        .await
                        .map_err(|_| "WebSocket close handshake timed out")??;
                    return Ok(closed(id, peer, true));
                }
                None => return Err("WebSocket commands channel closed".into()),
            },
        }
    }
}

async fn close(
    socket: &mut Socket,
    code: Option<u16>,
    reason: String,
) -> Result<Option<CloseFrame>, String> {
    let frame = if code.is_some() || !reason.is_empty() {
        Some(CloseFrame {
            code: code.unwrap_or(1000).into(),
            reason: reason.into(),
        })
    } else {
        None
    };
    socket
        .close(frame)
        .await
        .map_err(|error| error.to_string())?;
    while let Some(message) = socket.next().await {
        if let Message::Close(peer) = message.map_err(|error| error.to_string())? {
            return Ok(peer);
        }
    }
    Err("WebSocket ended without a close frame".into())
}
