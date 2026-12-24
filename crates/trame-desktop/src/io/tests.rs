use super::*;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::oneshot,
    time::timeout,
};
use tokio_tungstenite::{
    accept_async, accept_hdr_async,
    tungstenite::{
        Message,
        handshake::server::{Request, Response},
        http::header::SEC_WEBSOCKET_PROTOCOL,
        protocol::CloseFrame,
    },
};

const DEADLINE: Duration = Duration::from_secs(4);

async fn listener() -> (TcpListener, String) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    (listener, origin)
}

async fn request_headers(socket: &mut TcpStream) -> String {
    let mut headers = Vec::new();
    while !headers.ends_with(b"\r\n\r\n") {
        headers.push(socket.read_u8().await.unwrap());
    }
    String::from_utf8(headers).unwrap().to_ascii_lowercase()
}

#[allow(
    clippy::needless_pass_by_value,
    reason = "call sites pass `json!` temporaries"
)]
fn submit(io: &mut Io, command: Value) {
    io.submit(&command.to_string(), None).unwrap();
}

async fn event(events: &Receiver<String>) -> Value {
    let json = timeout(DEADLINE, events.recv()).await.unwrap().unwrap();
    serde_json::from_str(&json).unwrap()
}

#[tokio::test]
async fn fetch_round_trips_bytes_without_following_redirects() {
    let (listener, origin) = listener().await;
    let (other, other_origin) = self::listener().await;
    let redirect_location = format!("{other_origin}/target");
    let location = redirect_location.clone();
    let fixture = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let headers = request_headers(&mut socket).await;
        assert!(headers.starts_with("post /api/upload?name=raw http/1.1\r\n"));
        assert!(headers.contains("\r\ncontent-type: application/octet-stream\r\n"));
        let mut body = [0; 3];
        socket.read_exact(&mut body).await.unwrap();
        assert_eq!(body, [0, 1, 255]);
        let response = format!(
            "HTTP/1.1 307 Temporary Redirect\r\nLocation: {location}\r\nETag: abc\r\nContent-Length: 3\r\n\r\n"
        );
        socket.write_all(response.as_bytes()).await.unwrap();
        socket.write_all(&[255, 2, 0]).await.unwrap();
    });
    let (mut io, events) = Io::new(Handle::current(), &origin).unwrap();
    let upload = json!({ "op": "fetch", "id": 1, "url": "/api/upload?name=raw", "method": "POST", "headers": [["content-type", "application/octet-stream"]] });
    io.submit(&upload.to_string(), Some(vec![0, 1, 255]))
        .unwrap();
    let mut result = event(&events).await;
    result["headers"]
        .as_array_mut()
        .unwrap()
        .sort_by_key(|header| header[0].as_str().unwrap().to_owned());
    assert_eq!(
        result,
        json!({ "type": "fetchResponse", "id": 1, "status": 307, "statusText": "Temporary Redirect", "url": format!("{origin}/api/upload?name=raw"), "headers": [["content-length", "3"], ["etag", "abc"], ["location", redirect_location]], "bytes": [255, 2, 0] })
    );
    timeout(DEADLINE, fixture).await.unwrap().unwrap();

    submit(
        &mut io,
        json!({ "op": "fetch", "id": 2, "url": other_origin, "method": "GET" }),
    );
    let result = event(&events).await;
    assert_eq!(result["type"], "fetchError");
    assert_eq!(result["id"], 2);
    assert!(
        timeout(Duration::from_millis(25), other.accept())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn abort_and_host_drop_release_in_flight_operations() {
    let (listener, origin) = listener().await;
    let (fetch_connected, fetch_active) = oneshot::channel();
    let (ws_connected, ws_active) = oneshot::channel();
    let fixture = tokio::spawn(async move {
        let (mut fetch, _) = listener.accept().await.unwrap();
        assert!(
            request_headers(&mut fetch)
                .await
                .starts_with("get /pending ")
        );
        fetch_connected.send(()).unwrap();
        assert_eq!(fetch.read(&mut [0; 1]).await.unwrap(), 0);
        let (mut ws, _) = listener.accept().await.unwrap();
        assert!(request_headers(&mut ws).await.starts_with("get /pending "));
        ws_connected.send(()).unwrap();
        assert_eq!(ws.read(&mut [0; 1]).await.unwrap(), 0);
        let (mut sse, _) = listener.accept().await.unwrap();
        assert!(request_headers(&mut sse).await.starts_with("get /events "));
        sse.write_all(
            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n",
        )
        .await
        .unwrap();
        assert_eq!(sse.read(&mut [0; 1]).await.unwrap(), 0);
    });
    let (mut io, events) = Io::new(Handle::current(), &origin).unwrap();
    submit(
        &mut io,
        json!({ "op": "fetch", "id": 1, "url": "/pending", "method": "GET" }),
    );
    timeout(DEADLINE, fetch_active).await.unwrap().unwrap();
    submit(&mut io, json!({ "op": "abortFetch", "id": 1 }));
    submit(
        &mut io,
        json!({ "op": "wsOpen", "id": 2, "url": "/pending" }),
    );
    timeout(DEADLINE, ws_active).await.unwrap().unwrap();
    submit(&mut io, json!({ "op": "wsClose", "id": 2 }));
    assert_eq!(event(&events).await["type"], "wsError");
    assert_eq!(
        event(&events).await,
        json!({ "type": "wsClose", "id": 2, "code": 1006, "reason": "", "wasClean": false })
    );
    submit(
        &mut io,
        json!({ "op": "sseOpen", "id": 3, "url": "/events" }),
    );
    assert_eq!(event(&events).await, json!({ "type": "sseOpen", "id": 3 }));
    drop(io);
    assert!(events.recv().await.is_err());
    timeout(DEADLINE, fixture).await.unwrap().unwrap();
}

#[tokio::test]
async fn websocket_round_trips_frames_and_closes_cleanly() {
    let (listener, origin) = listener().await;
    let fixture = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let mut ws = accept_async(socket).await.unwrap();
        let text = ws.next().await.unwrap().unwrap();
        assert_eq!(text, Message::Text("auth 🪪".into()));
        ws.send(text).await.unwrap();
        let bytes = ws.next().await.unwrap().unwrap();
        assert_eq!(bytes, Message::Binary(vec![0, 255, 128].into()));
        ws.send(bytes).await.unwrap();
        assert!(matches!(
            ws.next().await.unwrap().unwrap(),
            Message::Close(_)
        ));
        let _ = ws.flush().await;
    });
    let (mut io, events) = Io::new(Handle::current(), &origin).unwrap();
    submit(
        &mut io,
        json!({ "op": "wsOpen", "id": 1, "url": "/terminal" }),
    );
    assert_eq!(
        event(&events).await,
        json!({ "type": "wsOpen", "id": 1, "protocol": "" })
    );
    submit(
        &mut io,
        json!({ "op": "wsSend", "id": 1, "text": "auth 🪪" }),
    );
    submit(
        &mut io,
        json!({ "op": "wsSend", "id": 1, "bytes": [0, 255, 128] }),
    );
    assert_eq!(
        event(&events).await,
        json!({ "type": "wsMessage", "id": 1, "text": "auth 🪪" })
    );
    assert_eq!(
        event(&events).await,
        json!({ "type": "wsMessage", "id": 1, "bytes": [0, 255, 128] })
    );
    submit(
        &mut io,
        json!({ "op": "wsClose", "id": 1, "code": 4000, "reason": "detached" }),
    );
    assert_eq!(
        event(&events).await,
        json!({ "type": "wsClose", "id": 1, "code": 4000, "reason": "detached", "wasClean": true })
    );
    timeout(DEADLINE, fixture).await.unwrap().unwrap();
}

#[tokio::test]
async fn websocket_reports_negotiated_protocol_and_peer_close() {
    let (listener, origin) = listener().await;
    let fixture = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        #[expect(
            clippy::result_large_err,
            reason = "Tungstenite fixes the callback error type"
        )]
        let mut ws = accept_hdr_async(socket, |req: &Request, mut response: Response| {
            assert_eq!(req.headers()[SEC_WEBSOCKET_PROTOCOL], "trame.v1, trame.v2");
            response
                .headers_mut()
                .insert(SEC_WEBSOCKET_PROTOCOL, "trame.v2".parse().unwrap());
            Ok(response)
        })
        .await
        .unwrap();
        ws.close(Some(CloseFrame {
            code: 4404.into(),
            reason: "no such terminal".into(),
        }))
        .await
        .unwrap();
    });
    let (mut io, events) = Io::new(Handle::current(), &origin).unwrap();
    submit(
        &mut io,
        json!({ "op": "wsOpen", "id": 1, "url": "/api/term/stale/ws", "protocols": ["trame.v1", "trame.v2"] }),
    );
    assert_eq!(
        event(&events).await,
        json!({ "type": "wsOpen", "id": 1, "protocol": "trame.v2" })
    );
    let closing = event(&events).await;
    assert_eq!(closing["type"], "wsClose");
    assert_eq!(closing["code"], 4404);
    assert_eq!(closing["reason"], "no such terminal");
    timeout(DEADLINE, fixture).await.unwrap().unwrap();
}

#[tokio::test]
async fn event_source_delivers_before_eof_and_resumes_with_event_id() {
    let (listener, origin) = listener().await;
    let (release, wait) = oneshot::channel();
    let fixture = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let headers = request_headers(&mut socket).await;
        assert!(headers.contains("\r\naccept: text/event-stream\r\n"));
        socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nConnection: close\r\n\r\n").await.unwrap();
        socket.write_all("\u{feff}: note\r\nretry: 1\nevent: board\rid: 37\r\ndata: Ouvert 🎨\r\ndata: ici\r\n\r\n".as_bytes()).await.unwrap();
        wait.await.unwrap();
        drop(socket);
        let (mut socket, _) = listener.accept().await.unwrap();
        assert!(
            request_headers(&mut socket)
                .await
                .contains("\r\nlast-event-id: 37\r\n")
        );
        socket
            .write_all(b"HTTP/1.1 204 No Content\r\n\r\n")
            .await
            .unwrap();
    });
    let (mut io, events) = Io::new(Handle::current(), &origin).unwrap();
    submit(
        &mut io,
        json!({ "op": "sseOpen", "id": 1, "url": "/events" }),
    );
    assert_eq!(event(&events).await, json!({ "type": "sseOpen", "id": 1 }));
    assert_eq!(
        event(&events).await,
        json!({ "type": "sseMessage", "id": 1, "event": "board", "data": "Ouvert 🎨\nici", "lastEventId": "37" })
    );
    release.send(()).unwrap();
    let reconnecting = event(&events).await;
    assert_eq!(reconnecting["type"], "sseError");
    assert_eq!(reconnecting["closed"], false);
    let closed = event(&events).await;
    assert_eq!(closed["type"], "sseError");
    assert_eq!(closed["closed"], true);
    timeout(DEADLINE, fixture).await.unwrap().unwrap();
}

#[test]
fn origin_allows_only_bound_loopback_and_protocol() {
    assert!(Origin::new("http://localhost:9001").is_err());
    assert!(Origin::new("http://192.0.2.1:9001").is_err());
    assert!(Origin::new("https://127.0.0.1:9001").is_err());
    let origin = Origin::new("http://127.0.0.1:9001").unwrap();
    for id in ["", "../token", "one/two", "id?query", "%2F"] {
        assert!(origin.terminal_ws(id).is_err(), "{id}");
    }
    assert_eq!(
        origin.terminal_ws("term_1-a").unwrap().as_str(),
        "ws://127.0.0.1:9001/api/term/term_1-a/ws"
    );
    for url in [
        "https://127.0.0.1:9001/api",
        "//127.0.0.1:9002/api",
        "http://x@127.0.0.1:9001/api",
        "//outside.example/api",
    ] {
        assert!(origin.resolve(url, "http").is_err(), "{url}");
    }
    assert_eq!(
        origin.resolve("/api?one=1#gone", "ws").unwrap().as_str(),
        "ws://127.0.0.1:9001/api?one=1"
    );
    assert!(origin.resolve("http://127.0.0.1:9001/api", "ws").is_err());
    let ipv6 = Origin::new("http://[::1]:9001").unwrap();
    assert!(ipv6.resolve("/api", "http").is_ok());
}
