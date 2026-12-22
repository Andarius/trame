use axum::extract::ws::Message;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering},
    },
};
use tokio::{
    sync::mpsc,
    time::{Duration, Instant},
};

// a viewer that falls this far behind loses its stream instead of backing up the hub
pub(crate) const QUEUE: usize = 256;
const MAX_PER_VIEWER: usize = 16;
const MAX_ID: usize = 64;
const MAX_CALLS: usize = 16;
// a call its target never answered stops counting against its caller
const CALL_TTL: Duration = Duration::from_mins(3);

struct Peer {
    user: String,
    conn: u64,
    tx: mpsc::Sender<Message>,
}

struct Stream {
    viewer: String,
    target: String,
}

/// A request one machine made to another, until its answer passes.
struct Call {
    caller: String,
    target: String,
    at: Instant,
}

/// Routes run streams and calls between one user's machines; it holds the sockets, never the frames.
#[derive(Default)]
pub(crate) struct Streams {
    peers: Mutex<HashMap<String, Peer>>,
    open: Mutex<HashMap<String, Stream>>,
    calls: Mutex<HashMap<String, Call>>,
    next_conn: AtomicU64,
}

fn text(message: &Value) -> Message {
    Message::Text(message.to_string().into())
}

fn closed(stream: &str, reason: &str) -> Value {
    json!({"type":"stream.close","streamId":stream,"reason":reason})
}

fn failed(call: &str, error: &str) -> Value {
    json!({"type":"rpc.res","reqId":call,"error":error})
}

fn id(value: &Value) -> Option<&str> {
    value
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= MAX_ID)
}

impl Streams {
    /// Registers a member machine's socket; a newer one from the same machine replaces it and its streams.
    pub(crate) fn join(&self, node: &str, user: &str, tx: mpsc::Sender<Message>) -> u64 {
        let conn = self.next_conn.fetch_add(1, Ordering::SeqCst);
        let replaced = self.peers.lock().unwrap().insert(
            node.to_owned(),
            Peer {
                user: user.to_owned(),
                conn,
                tx,
            },
        );
        if replaced.is_some() {
            self.close_all(node);
        }
        conn
    }

    /// Forgets `node`'s socket `conn` and closes its streams on the other side.
    pub(crate) fn leave(&self, node: &str, conn: u64) {
        {
            let mut peers = self.peers.lock().unwrap();
            if peers.get(node).is_none_or(|p| p.conn != conn) {
                return;
            }
            peers.remove(node);
        }
        self.close_all(node);
    }

    /// Closes `node`'s streams, telling the machine at the other end.
    fn close_all(&self, node: &str) {
        let gone: Vec<(String, Stream)> = {
            let mut streams = self.open.lock().unwrap();
            let ids: Vec<String> = streams
                .iter()
                .filter(|(_, s)| s.viewer == node || s.target == node)
                .map(|(k, _)| k.clone())
                .collect();
            ids.into_iter()
                .filter_map(|k| streams.remove(&k).map(|s| (k, s)))
                .collect()
        };
        for (stream, s) in gone {
            let other = if s.viewer == node { s.target } else { s.viewer };
            self.deliver(&other, &closed(&stream, "machine offline"));
        }
        let unanswered: Vec<(String, Call)> = self
            .calls
            .lock()
            .unwrap()
            .extract_if(|_, c| c.caller == node || c.target == node)
            .collect();
        for (call, c) in unanswered {
            if c.target == node {
                self.deliver(&c.caller, &failed(&call, "machine offline"));
            }
        }
    }

    pub(crate) fn notify(&self, node: &str, message: &Value) -> bool {
        self.deliver(node, message)
    }

    fn deliver(&self, node: &str, message: &Value) -> bool {
        let tx = self.peers.lock().unwrap().get(node).map(|p| p.tx.clone());
        tx.is_some_and(|tx| tx.try_send(text(message)).is_ok())
    }

    fn user(&self, node: &str) -> Option<String> {
        self.peers.lock().unwrap().get(node).map(|p| p.user.clone())
    }

    /// Whether `target` is another connected machine of `node`'s user: another user's looks offline.
    fn reaches(&self, node: &str, target: &str) -> bool {
        target != node && self.user(node).is_some() && self.user(node) == self.user(target)
    }

    /// Handles one `rpc.*` message from `node`; the answer, if any, goes back to `node` only.
    pub(crate) fn call(&self, node: &str, message: &Value) -> Option<Value> {
        let call = id(&message["reqId"])?;
        if message["type"] == "rpc.res" {
            let caller = {
                let mut calls = self.calls.lock().unwrap();
                calls.get(call).filter(|c| c.target == node)?;
                calls.remove(call)?.caller
            };
            let answer = json!({"type":"rpc.res","reqId":call,"result":message["result"],"error":message["error"]});
            self.deliver(&caller, &answer);
            return None;
        }
        if message["type"] != "rpc.req" {
            return None;
        }
        let Some(target) = id(&message["to"]).filter(|to| self.reaches(node, to)) else {
            return Some(failed(call, "machine offline"));
        };
        {
            let mut calls = self.calls.lock().unwrap();
            calls.retain(|_, c| c.at.elapsed() < CALL_TTL);
            if calls.contains_key(call) {
                return Some(failed(call, "request id in use"));
            }
            if calls.values().filter(|c| c.caller == node).count() >= MAX_CALLS {
                return Some(failed(call, "too many requests"));
            }
            let entry = Call {
                caller: node.to_owned(),
                target: target.to_owned(),
                at: Instant::now(),
            };
            calls.insert(call.to_owned(), entry);
        }
        let forward = json!({
            "type": "rpc.req",
            "reqId": call,
            "from": node,
            "cmdId": message["cmdId"],
            "op": message["op"],
            "params": message["params"],
        });
        if self.deliver(target, &forward) {
            None
        } else {
            self.calls.lock().unwrap().remove(call);
            Some(failed(call, "machine offline"))
        }
    }

    /// Handles one `stream.*` message from `node`; the answer, if any, goes back to `node` only.
    pub(crate) fn handle(&self, node: &str, message: &Value) -> Option<Value> {
        let stream = id(&message["streamId"])?;
        match message["type"].as_str()? {
            "stream.open" => self.open(node, stream, message),
            "stream.frame" => {
                let viewer = {
                    let streams = self.open.lock().unwrap();
                    // a target still sending to a stream that is gone stops
                    let Some(s) = streams.get(stream).filter(|s| s.target == node) else {
                        return Some(closed(stream, "no such stream"));
                    };
                    s.viewer.clone()
                };
                let frame =
                    json!({"type":"stream.frame","streamId":stream,"frame":message["frame"]});
                if !self.deliver(&viewer, &frame) {
                    self.open.lock().unwrap().remove(stream);
                    self.deliver(&viewer, &closed(stream, "too slow"));
                    return Some(closed(stream, "viewer too slow"));
                }
                None
            }
            // the target decides whether its viewer may command the run
            "stream.cmd" => {
                let target = {
                    let streams = self.open.lock().unwrap();
                    let Some(s) = streams.get(stream).filter(|s| s.viewer == node) else {
                        return Some(closed(stream, "no such stream"));
                    };
                    s.target.clone()
                };
                let cmd = json!({"type":"stream.cmd","streamId":stream,"cmd":message["cmd"]});
                if !self.deliver(&target, &cmd) {
                    self.open.lock().unwrap().remove(stream);
                    return Some(closed(stream, "machine offline"));
                }
                None
            }
            "stream.close" => {
                let s = {
                    let mut streams = self.open.lock().unwrap();
                    let s = streams.get(stream)?;
                    if s.viewer != node && s.target != node {
                        return None;
                    }
                    streams.remove(stream)?
                };
                let other = if s.viewer == node { s.target } else { s.viewer };
                let reason = message["reason"].as_str().unwrap_or("closed");
                self.deliver(&other, &closed(stream, reason));
                None
            }
            _ => None,
        }
    }

    fn open(&self, node: &str, stream: &str, message: &Value) -> Option<Value> {
        let Some(target) = id(&message["to"]) else {
            return Some(closed(stream, "no machine named"));
        };
        if !self.reaches(node, target) {
            return Some(closed(stream, "machine offline"));
        }
        {
            let mut streams = self.open.lock().unwrap();
            if streams.contains_key(stream) {
                return Some(closed(stream, "stream id in use"));
            }
            if streams.values().filter(|s| s.viewer == node).count() >= MAX_PER_VIEWER {
                return Some(closed(stream, "too many streams"));
            }
            streams.insert(
                stream.to_owned(),
                Stream {
                    viewer: node.to_owned(),
                    target: target.to_owned(),
                },
            );
        }
        let forward = json!({
            "type": "stream.open",
            "streamId": stream,
            "from": node,
            "runId": message["runId"],
            "role": message["role"],
            "epoch": message["epoch"],
            "afterSeq": message["afterSeq"],
        });
        if self.deliver(target, &forward) {
            None
        } else {
            self.open.lock().unwrap().remove(stream);
            Some(closed(stream, "machine offline"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn socket(streams: &Streams, node: &str, user: &str) -> (u64, mpsc::Receiver<Message>) {
        let (tx, rx) = mpsc::channel(QUEUE);
        (streams.join(node, user, tx), rx)
    }

    fn next(rx: &mut mpsc::Receiver<Message>) -> Value {
        match rx.try_recv().expect("a message") {
            Message::Text(t) => serde_json::from_str(&t).unwrap(),
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn a_stream_flows_between_one_users_machines_only() {
        let s = Streams::default();
        let (_, mut laptop) = socket(&s, "laptop", "u1");
        let (mac_conn, mut mac) = socket(&s, "mac", "u1");
        let (_, mut stranger) = socket(&s, "stranger", "u2");
        let open =
            |to: &str, id: &str| json!({"type":"stream.open","streamId":id,"to":to,"runId":"r1"});

        // another user's machine, or one not connected, looks offline
        for (to, id) in [("stranger", "s0"), ("nowhere", "s1")] {
            assert_eq!(
                s.handle("laptop", &open(to, id)).unwrap()["reason"],
                "machine offline"
            );
        }
        assert!(stranger.try_recv().is_err());

        assert_eq!(s.handle("laptop", &open("mac", "s2")), None);
        let forwarded = next(&mut mac);
        assert_eq!(
            (forwarded["from"].as_str(), forwarded["runId"].as_str()),
            (Some("laptop"), Some("r1"))
        );

        // only the target may push frames and only the viewer commands, each reaching the other alone
        let frame = json!({"type":"stream.frame","streamId":"s2","frame":{"type":"snapshot"}});
        let cmd = json!({"type":"stream.cmd","streamId":"s2","cmd":{"kind":"prompt"}});
        for (node, message) in [
            ("stranger", &frame),
            ("laptop", &frame),
            ("stranger", &cmd),
            ("mac", &cmd),
        ] {
            assert_eq!(s.handle(node, message).unwrap()["reason"], "no such stream");
        }
        assert!(laptop.try_recv().is_err() && mac.try_recv().is_err());
        assert_eq!(s.handle("mac", &frame), None);
        assert_eq!(next(&mut laptop)["frame"]["type"], "snapshot");
        assert_eq!(s.handle("laptop", &cmd), None);
        assert_eq!(next(&mut mac)["cmd"]["kind"], "prompt");

        // the target going away closes the viewer's stream
        s.leave("mac", mac_conn);
        assert_eq!(next(&mut laptop)["reason"], "machine offline");
        assert_eq!(s.handle("mac", &frame).unwrap()["reason"], "no such stream");
        assert!(laptop.try_recv().is_err());
    }

    #[test]
    fn a_call_is_answered_once_by_its_target_only() {
        let s = Streams::default();
        let (_, mut laptop) = socket(&s, "laptop", "u1");
        let (mac_conn, mut mac) = socket(&s, "mac", "u1");
        let (_, mut stranger) = socket(&s, "stranger", "u2");
        let req = |to: &str, id: &str| json!({"type":"rpc.req","reqId":id,"to":to,"cmdId":"c1","op":"run.start","params":{"cwd":"/x"}});
        for (to, id) in [("stranger", "r0"), ("nowhere", "r1"), ("laptop", "r2")] {
            assert_eq!(
                s.call("laptop", &req(to, id)).unwrap()["error"],
                "machine offline",
                "{to}"
            );
        }
        assert!(stranger.try_recv().is_err());

        assert_eq!(s.call("laptop", &req("mac", "r3")), None);
        assert_eq!(
            next(&mut mac),
            json!({"type":"rpc.req","reqId":"r3","from":"laptop","cmdId":"c1","op":"run.start","params":{"cwd":"/x"}})
        );
        let res = json!({"type":"rpc.res","reqId":"r3","result":{"id":"run1"}});
        // nobody but the target answers, and only once
        for node in ["stranger", "laptop"] {
            assert_eq!(s.call(node, &res), None);
        }
        assert!(laptop.try_recv().is_err());
        for _ in 0..2 {
            assert_eq!(s.call("mac", &res), None);
        }
        assert_eq!(next(&mut laptop)["result"]["id"], "run1");
        assert!(laptop.try_recv().is_err());

        // a target that leaves mid-call fails it at once
        assert_eq!(s.call("laptop", &req("mac", "r4")), None);
        s.leave("mac", mac_conn);
        assert_eq!(next(&mut laptop)["error"], "machine offline");
        let (_, _mac) = socket(&s, "mac", "u1");
        for i in 0..MAX_CALLS {
            assert_eq!(s.call("laptop", &req("mac", &format!("n{i}"))), None);
        }
        assert_eq!(
            s.call("laptop", &req("mac", "one-more")).unwrap()["error"],
            "too many requests"
        );
    }

    #[test]
    fn a_machine_back_on_a_new_socket_loses_its_old_streams() {
        let s = Streams::default();
        let (old, _laptop) = socket(&s, "laptop", "u1");
        let (_, mut mac) = socket(&s, "mac", "u1");
        let open =
            json!({"type":"stream.open","streamId":"s1","to":"mac","runId":"r1","role":"writer"});
        assert_eq!(s.handle("laptop", &open), None);
        assert_eq!(next(&mut mac)["role"], "writer");
        // the hub hasn't noticed yet that the old socket is dead
        let (_, mut laptop) = socket(&s, "laptop", "u1");
        assert_eq!(next(&mut mac)["type"], "stream.close");
        s.leave("laptop", old);
        assert_eq!(s.handle("laptop", &open), None);
        assert!(laptop.try_recv().is_err());
    }

    #[test]
    fn a_slow_viewer_loses_its_stream() {
        let s = Streams::default();
        let (tx, _laptop) = mpsc::channel(1);
        s.join("laptop", "u1", tx);
        let (_, mut mac) = socket(&s, "mac", "u1");
        s.handle(
            "laptop",
            &json!({"type":"stream.open","streamId":"s1","to":"mac","runId":"r1"}),
        );
        next(&mut mac);
        let frame = json!({"type":"stream.frame","streamId":"s1","frame":{}});
        assert_eq!(s.handle("mac", &frame), None);
        assert_eq!(
            s.handle("mac", &frame).unwrap()["reason"],
            "viewer too slow"
        );
        assert_eq!(s.handle("mac", &frame).unwrap()["reason"], "no such stream");
    }
}
