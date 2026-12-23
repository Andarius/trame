//! The only way out of a bot's sandbox: HTTPS tunnels (`CONNECT`) to listed `host:port` pairs whose
//! every address is public, so a listed name that resolves to this machine or its network is refused,
//! and whose TLS server name is that host, so a shared front (a CDN) cannot carry other sites.

use std::{
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::Path,
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpStream, UnixListener, UnixStream},
    sync::Semaphore,
    task::{JoinHandle, JoinSet},
};

use super::swap::{self, Swaps};

const HEAD_MAX: usize = 8 << 10;
const ESTABLISHED: &[u8] = b"HTTP/1.1 200 Connection established\r\n\r\n";
/// A TLS record's largest body, and its header.
const RECORD_MAX: usize = (16 << 10) + 256;
pub(super) const TIMEOUT: Duration = Duration::from_secs(10);
/// Tunnels one sandbox may hold open at once.
const TUNNELS: usize = 64;

/// Told of each refused request: its target, then why.
pub(crate) type OnDeny = Arc<dyn Fn(&str, &str) + Send + Sync>;

/// `host:port` pairs; a host written `*.example.com` covers its subdomains, not `example.com`.
#[derive(Clone, Debug, Default)]
pub(crate) struct Allow(pub Vec<(String, u16)>);

impl Allow {
    fn permits(&self, host: &str, port: u16) -> bool {
        self.0.iter().any(|(name, p)| {
            *p == port
                && match name.strip_prefix("*.") {
                    Some(parent) => host
                        .strip_suffix(parent)
                        .is_some_and(|sub| sub.len() > 1 && sub.ends_with('.')),
                    None => host == name,
                }
        })
    }
}

/// Serve `allow` on a new Unix socket at `socket` until the task is aborted, its tunnels with it;
/// requests to the hosts of `swaps` are opened to put their tokens in.
pub(crate) fn serve(
    socket: &Path,
    allow: Allow,
    swaps: Option<Arc<Swaps>>,
    on_deny: OnDeny,
) -> std::io::Result<JoinHandle<()>> {
    let listener = UnixListener::bind(socket)?;
    let allow = Arc::new(allow);
    let tunnels = Arc::new(Semaphore::new(TUNNELS));
    Ok(tokio::spawn(async move {
        let mut open = JoinSet::new();
        while let Ok((conn, _)) = listener.accept().await {
            while open.try_join_next().is_some() {}
            let Ok(permit) = tunnels.clone().try_acquire_owned() else {
                let _ = conn
                    .try_write(b"HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
                continue;
            };
            let (allow, swaps, on_deny) = (allow.clone(), swaps.clone(), on_deny.clone());
            open.spawn(async move {
                handle(conn, allow, swaps, on_deny).await;
                drop(permit);
            });
        }
    }))
}

async fn handle(
    mut conn: UnixStream,
    allow: Arc<Allow>,
    swaps: Option<Arc<Swaps>>,
    on_deny: OnDeny,
) {
    let Ok(Some((head, early))) = tokio::time::timeout(TIMEOUT, read_head(&mut conn)).await else {
        return;
    };
    let target = head.split(' ').nth(1).unwrap_or("?").to_owned();
    let opened = |host: &str, port: u16| swaps.clone().filter(|s| port == 443 && s.opens(host));
    let found = match listed(&head, &allow) {
        Ok((host, port)) => {
            let swaps = opened(&host, port);
            let addr = match swaps.as_ref().and_then(|s| s.pinned()) {
                Some(stand_in) => Ok(stand_in),
                None => resolve(&host, port).await,
            };
            addr.map(|addr| (host, addr, swaps))
        }
        Err(reason) => Err(reason),
    };
    let (host, addr, swaps) = match found {
        Ok(found) => found,
        Err(reason) => {
            on_deny(&target, reason);
            let refusal = format!(
                "HTTP/1.1 403 Forbidden\r\nX-Trame-Sandbox: {reason}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            let _ = conn.write_all(refusal.as_bytes()).await;
            return;
        }
    };
    if let Some(swaps) = swaps {
        if conn.write_all(ESTABLISHED).await.is_err() {
            return;
        }
        // what the client sent after its CONNECT is read first
        let (read, write) = conn.into_split();
        let stream = tokio::io::join(std::io::Cursor::new(early).chain(read), write);
        if let Err(reason) = swap::open(stream, &host, addr, swaps).await {
            on_deny(&target, reason);
        }
        return;
    }
    let upstream = tokio::time::timeout(TIMEOUT, TcpStream::connect(addr)).await;
    let Ok(Ok(mut upstream)) = upstream else {
        let _ = conn
            .write_all(
                b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            )
            .await;
        return;
    };
    if conn.write_all(ESTABLISHED).await.is_err() {
        return;
    }
    let Ok(Some(hello)) = tokio::time::timeout(TIMEOUT, first_record(&mut conn, early)).await
    else {
        on_deny(&target, "no TLS handshake in the tunnel");
        return;
    };
    match server_name(&hello) {
        Some(name) if name == host => {}
        Some(name) => {
            on_deny(
                &target,
                &format!("TLS server name {name} is not the tunnel's host"),
            );
            return;
        }
        None => {
            on_deny(&target, "no TLS server name in the tunnel");
            return;
        }
    }
    if upstream.write_all(&hello).await.is_ok() {
        let _ = tokio::io::copy_bidirectional(&mut conn, &mut upstream).await;
    }
}

/// The client's bytes up to the end of its first TLS record, read on from `buf`.
async fn first_record(conn: &mut UnixStream, mut buf: Vec<u8>) -> Option<Vec<u8>> {
    let mut chunk = [0u8; 4096];
    loop {
        if let [_, _, _, hi, lo, ..] = buf[..] {
            let need = 5 + usize::from(u16::from_be_bytes([hi, lo]));
            if buf.len() >= need {
                return Some(buf);
            }
        }
        if buf.len() > RECORD_MAX {
            return None;
        }
        let n = conn.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

/// The server name a TLS `ClientHello` asks for, lower-cased, if `bytes` start with one.
fn server_name(bytes: &[u8]) -> Option<String> {
    // record: type 22 (handshake), version, length; handshake: type 1 (ClientHello), length
    let (&[22, _, _, hi, lo], rest) = bytes.split_first_chunk::<5>()? else {
        return None;
    };
    let body = rest.get(..usize::from(u16::from_be_bytes([hi, lo])))?;
    if *body.first()? != 1 {
        return None;
    }
    let u16_at = |at: usize| {
        Some(usize::from(u16::from_be_bytes([
            *body.get(at)?,
            *body.get(at + 1)?,
        ])))
    };
    // past the handshake header, the client's version and random, then the session id,
    // the cipher suites and the compression methods
    let mut at = 4 + 2 + 32;
    at += 1 + usize::from(*body.get(at)?);
    at += 2 + u16_at(at)?;
    at += 1 + usize::from(*body.get(at)?);
    let end = at + 2 + u16_at(at)?;
    at += 2;
    while at + 4 <= end {
        let (kind, len) = (u16_at(at)?, u16_at(at + 2)?);
        at += 4;
        if kind == 0 {
            // a list of (type, length, name): the first entry is the host name
            let list = body.get(at..at + len)?;
            let name =
                list.get(5..5 + usize::from(u16::from_be_bytes([*list.get(3)?, *list.get(4)?])))?;
            return (*list.get(2)? == 0)
                .then(|| std::str::from_utf8(name).ok())
                .flatten()
                .map(|n| n.trim_end_matches('.').to_ascii_lowercase());
        }
        at += len;
    }
    None
}

/// The request head as text, and whatever the client sent after it.
async fn read_head(conn: &mut UnixStream) -> Option<(String, Vec<u8>)> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    loop {
        let n = conn.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let early = buf.split_off(end + 4);
            return Some((String::from_utf8(buf).ok()?, early));
        }
        if buf.len() > HEAD_MAX {
            return None;
        }
    }
}

/// The listed `host:port` a `CONNECT` asks for.
fn listed(head: &str, allow: &Allow) -> Result<(String, u16), &'static str> {
    let mut words = head.split("\r\n").next().unwrap_or_default().split(' ');
    if words.next() != Some("CONNECT") {
        return Err("only HTTPS tunnels (CONNECT) go out");
    }
    let (host, port) = authority(words.next().unwrap_or_default())?;
    if !allow.permits(&host, port) {
        return Err("not on the allow-list");
    }
    Ok((host, port))
}

/// The first address of `host`, a name whose every address is public.
async fn resolve(host: &str, port: u16) -> Result<SocketAddr, &'static str> {
    // looked up as an absolute name: the resolver's search domains never apply
    let absolute = format!("{host}.");
    let found = tokio::time::timeout(TIMEOUT, tokio::net::lookup_host((absolute.as_str(), port)))
        .await
        .map_err(|_| "name lookup timed out")?
        .map_err(|_| "name does not resolve")?;
    let addrs: Vec<SocketAddr> = found.collect();
    if addrs.iter().any(|a| !public(a.ip())) {
        return Err("resolves to a non-public address");
    }
    addrs.first().copied().ok_or("name does not resolve")
}

/// `host:port` with `host` a DNS name, lower-cased; IP literals and anything odder are refused.
fn authority(target: &str) -> Result<(String, u16), &'static str> {
    let (host, port) = target.rsplit_once(':').ok_or("malformed target")?;
    if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
        return Err("malformed target");
    }
    let port: u16 = port.parse().map_err(|_| "malformed target")?;
    let host = host.to_ascii_lowercase();
    let host = host.strip_suffix('.').unwrap_or(&host);
    if host.parse::<IpAddr>().is_ok() {
        return Err("IP addresses are refused, only names");
    }
    let label = |l: &str| {
        (1..=63).contains(&l.len())
            && l.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            && !l.starts_with('-')
            && !l.ends_with('-')
    };
    let last = host.rsplit('.').next().unwrap_or_default();
    if port == 0
        || host.len() > 253
        || !host.split('.').all(label)
        || last.bytes().all(|b| b.is_ascii_digit())
    {
        return Err("malformed target");
    }
    Ok((host.to_owned(), port))
}

/// Reachable on the public internet: not this machine, its networks, or a range that maps onto them.
fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => public_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return public_v4(v4);
            }
            let s = v6.segments();
            !(v6.is_unspecified()
                || v6.is_loopback()
                || v6.is_multicast()
                || v6.is_unique_local()
                || v6.is_unicast_link_local()
                || s[0] & 0xffc0 == 0xfec0
                || (s[0] == 0x2001 && s[1] == 0x0db8)
                // NAT64, 6to4 and IPv4-compatible addresses carry an IPv4 that may be private
                || (s[0] == 0x0064 && s[1] == 0xff9b)
                || s[0] == 0x2002
                || s[..6].iter().all(|&x| x == 0))
        }
    }
}

fn public_v4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !(ip.is_unspecified()
        || ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_documentation()
        || ip.is_multicast()
        || a == 0
        || (a == 100 && (64..128).contains(&b))
        || (a == 192 && b == 0 && c == 0)
        || (a == 198 && (b == 18 || b == 19))
        || a >= 240)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[test]
    fn authority_takes_names_and_refuses_the_rest() {
        for (target, want) in [
            (
                "api.anthropic.com:443",
                Ok(("api.anthropic.com".to_owned(), 443)),
            ),
            (
                "API.Anthropic.COM.:443",
                Ok(("api.anthropic.com".to_owned(), 443)),
            ),
            ("127.0.0.1:443", Err("IP addresses are refused, only names")),
            ("[::1]:443", Err("malformed target")),
            ("[::ffff:127.0.0.1]:443", Err("malformed target")),
            ("example.com@127.0.0.1:443", Err("malformed target")),
            ("0x7f.1:443", Err("malformed target")),
            ("example.com:", Err("malformed target")),
            ("example.com:+443", Err("malformed target")),
            ("example.com:0", Err("malformed target")),
            ("example.com:99999", Err("malformed target")),
            ("example.com", Err("malformed target")),
            ("-bad.com:443", Err("malformed target")),
        ] {
            assert_eq!(authority(target), want, "{target}");
        }
    }

    /// A minimal TLS 1.2 `ClientHello` record naming `name`, after another extension.
    fn hello(name: &str) -> Vec<u8> {
        let n = name.len();
        let sni = [
            &[0u8, 0][..],
            &u16::try_from(n + 5).unwrap().to_be_bytes(),
            &u16::try_from(n + 3).unwrap().to_be_bytes(),
            &[0],
            &u16::try_from(n).unwrap().to_be_bytes(),
            name.as_bytes(),
        ]
        .concat();
        let extensions = [&[0u8, 23, 0, 0][..], &sni].concat();
        let body = [
            &[3u8, 3][..],
            &[7; 32],
            &[2, 9, 9],
            &[0, 2, 0x13, 1],
            &[1, 0],
            &u16::try_from(extensions.len()).unwrap().to_be_bytes(),
            &extensions,
        ]
        .concat();
        let len = u32::try_from(body.len()).unwrap().to_be_bytes();
        let handshake = [&[1u8][..], &len[1..], &body].concat();
        [
            &[22u8, 3, 1][..],
            &u16::try_from(handshake.len()).unwrap().to_be_bytes(),
            &handshake,
        ]
        .concat()
    }

    #[test]
    fn server_name_reads_the_client_hello() {
        assert_eq!(
            server_name(&hello("API.openai.com")),
            Some("api.openai.com".into())
        );
        assert_eq!(
            server_name(&hello("discord.com.")),
            Some("discord.com".into())
        );
        let mut truncated = hello("chatgpt.com");
        truncated.truncate(truncated.len() - 3);
        assert_eq!(server_name(&truncated), None);
        assert_eq!(server_name(b"GET / HTTP/1.1\r\n\r\n"), None);
        assert_eq!(server_name(&[22, 3, 1, 0, 0]), None);
    }

    #[test]
    fn allow_matches_exact_names_and_subdomains_on_the_listed_port() {
        let allow = Allow(vec![
            ("api.openai.com".into(), 443),
            ("*.anthropic.com".into(), 443),
        ]);
        for (host, port, want) in [
            ("api.openai.com", 443, true),
            ("api.openai.com", 80, false),
            ("openai.com", 443, false),
            ("api.anthropic.com", 443, true),
            ("a.b.anthropic.com", 443, true),
            ("anthropic.com", 443, false),
            ("evilanthropic.com", 443, false),
        ] {
            assert_eq!(allow.permits(host, port), want, "{host}:{port}");
        }
    }

    #[test]
    fn public_refuses_this_machine_and_its_networks() {
        for (ip, want) in [
            ("1.1.1.1", true),
            ("2606:4700:4700::1111", true),
            ("127.0.0.1", false),
            ("10.42.0.1", false),
            ("172.16.0.1", false),
            ("192.168.1.40", false),
            ("100.65.202.30", false),
            ("169.254.169.254", false),
            ("0.0.0.0", false),
            ("::1", false),
            ("::", false),
            ("::ffff:127.0.0.1", false),
            ("::ffff:1.1.1.1", true),
            ("fd7a:115c:a1e0::1", false),
            ("fe80::1", false),
            ("64:ff9b::a00:1", false),
            ("2002:a00:1::", false),
            ("::10.0.0.1", false),
        ] {
            assert_eq!(public(ip.parse().unwrap()), want, "{ip}");
        }
    }

    #[tokio::test]
    async fn refusals_answer_403_and_are_reported() {
        let socket = std::env::temp_dir().join(format!(
            "trame-proxy-{}.sock",
            uuid::Uuid::new_v4().simple()
        ));
        let denied = Arc::new(Mutex::new(Vec::new()));
        let seen = denied.clone();
        let allow = Allow(vec![("localhost".into(), 443)]);
        let task = serve(
            &socket,
            allow,
            None,
            Arc::new(move |target: &str, reason: &str| {
                seen.lock().unwrap().push(format!("{target} {reason}"));
            }),
        )
        .unwrap();
        for (request, reason) in [
            (
                "CONNECT localhost:443 HTTP/1.1\r\n\r\n",
                "resolves to a non-public address",
            ),
            (
                "CONNECT localhost:80 HTTP/1.1\r\n\r\n",
                "not on the allow-list",
            ),
            (
                "CONNECT 127.0.0.1:443 HTTP/1.1\r\n\r\n",
                "IP addresses are refused, only names",
            ),
            (
                "GET http://localhost:443/ HTTP/1.1\r\n\r\n",
                "only HTTPS tunnels (CONNECT) go out",
            ),
        ] {
            let mut conn = UnixStream::connect(&socket).await.unwrap();
            conn.write_all(request.as_bytes()).await.unwrap();
            let mut answer = String::new();
            conn.read_to_string(&mut answer).await.unwrap();
            assert!(answer.starts_with("HTTP/1.1 403"), "{request}: {answer}");
            assert!(answer.contains(reason), "{request}: {answer}");
        }
        assert_eq!(denied.lock().unwrap().len(), 4);
        task.abort();
        let _ = std::fs::remove_file(&socket);
    }
}
