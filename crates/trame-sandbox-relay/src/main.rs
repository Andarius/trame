//! Runs inside a bot's sandbox, which has no network: it opens the agent's proxy port on the
//! sandbox's own loopback, passes each connection to Trame's proxy over a Unix socket, then starts
//! the agent and exits with its status.
#![allow(
    clippy::print_stderr,
    clippy::exit,
    reason = "a launcher reports on stderr and exits with its child's code"
)]

use std::io;
use std::net::{Shutdown, TcpListener, TcpStream};
use std::os::unix::net::UnixStream;
use std::os::unix::process::ExitStatusExt;
use std::process::Command;
use std::thread;

const USAGE: &str = "usage: trame-sandbox-relay PORT SOCKET -- COMMAND [ARG]...";

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (Some(port), Some(socket), Some("--")) = (
        args.first().and_then(|p| p.parse::<u16>().ok()),
        args.get(1).cloned(),
        args.get(2).map(String::as_str),
    ) else {
        fail(USAGE)
    };
    let Some((program, rest)) = args[3..].split_first() else {
        fail(USAGE)
    };
    // listening before the agent starts: its first request never races the relay
    let listener = TcpListener::bind(("127.0.0.1", port))
        .unwrap_or_else(|e| fail(&format!("cannot listen on 127.0.0.1:{port}: {e}")));
    thread::spawn(move || {
        for client in listener.incoming().flatten() {
            let socket = socket.clone();
            thread::spawn(move || relay(client, &socket));
        }
    });
    match Command::new(program).args(rest).status() {
        Ok(status) => std::process::exit(
            status
                .code()
                .unwrap_or_else(|| 128 + status.signal().unwrap_or(0)),
        ),
        Err(e) => fail(&format!("cannot start {program}: {e}")),
    }
}

/// Copy both ways until each side has said all it had; a refused socket just closes the client.
fn relay(client: TcpStream, socket: &str) {
    let Ok(upstream) = UnixStream::connect(socket) else {
        return;
    };
    let (Ok(mut from_client), Ok(mut to_upstream)) = (client.try_clone(), upstream.try_clone())
    else {
        return;
    };
    let up = thread::spawn(move || {
        let _ = io::copy(&mut from_client, &mut to_upstream);
        let _ = to_upstream.shutdown(Shutdown::Write);
    });
    let (mut from_upstream, mut to_client) = (upstream, client);
    let _ = io::copy(&mut from_upstream, &mut to_client);
    let _ = to_client.shutdown(Shutdown::Write);
    let _ = up.join();
}

fn fail(message: &str) -> ! {
    eprintln!("trame-sandbox-relay: {message}");
    std::process::exit(126)
}
