use axum::extract::ws::Message;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering},
    },
};
use tokio::sync::mpsc;

// a viewer that falls this far behind loses its stream instead of backing up the hub
pub(crate) const QUEUE: usize = 256;
const MAX_PER_VIEWER: usize = 16;
const MAX_ID: usize = 64;

struct Peer {
    user: String,
    conn: u64,
    tx: mpsc::Sender<Message>,
}

struct Stream {
    viewer: String,
    target: String,
}

/// Routes run streams between one user's machines; it holds the sockets, never the frames.
#[derive(Default)]
pub(crate) struct Streams {
    peers: Mutex<HashMap<String, Peer>>,
    open: Mutex<HashMap<String, Stream>>,
    next_conn: AtomicU64,
}

fn text(message: &Value) -> Message {
    Message::Text(message.to_string().into())
}

fn closed(stream: &str, reason: &str) -> Value {
    json!({"type":"stream.close","streamId":stream,"reason":reason})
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
        // a machine only ever reaches its own user's machines; another user's looks offline
        let same_user = self.user(node).is_some() && self.user(node) == self.user(target);
        if !same_user || target == node {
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
