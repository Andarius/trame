//! Requests the proxy opens to put a tool's token in. The sandbox trusts a certificate authority made
//! for its run, so the proxy reads a request to a tool's host, swaps the placeholder for the token
//! in its `Authorization` header, and sends it on to the real host; the token never enters the
//! sandbox.

use std::{
    collections::HashMap,
    convert::Infallible,
    net::SocketAddr,
    sync::{Arc, Mutex},
};

use axum::body::Body;
use base64::Engine as _;
use hyper::{
    Method, Request, Response, StatusCode,
    body::Incoming,
    header::{self, HeaderMap, HeaderName, HeaderValue},
    service::service_fn,
};
use hyper_util::rt::TokioIo;
use rcgen::{
    BasicConstraints, CertificateParams, DnType, ExtendedKeyUsagePurpose, IsCa, Issuer, KeyPair,
    KeyUsagePurpose,
};
use rustls::{
    ServerConfig,
    pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer},
};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_rustls::TlsAcceptor;

use super::proxy::TIMEOUT;
use crate::agent::tools::Tool;

/// Headers that belong to one connection, never forwarded.
const HOP: [HeaderName; 9] = [
    header::CONNECTION,
    header::PROXY_AUTHENTICATE,
    header::PROXY_AUTHORIZATION,
    header::TE,
    header::TRAILER,
    header::TRANSFER_ENCODING,
    header::UPGRADE,
    header::EXPECT,
    HeaderName::from_static("keep-alive"),
];

/// The largest request body sent on.
const BODY_MAX: usize = 32 << 20;

/// One tool's token and where it goes.
struct Swap {
    hosts: Vec<String>,
    placeholder: Vec<u8>,
    secret: Vec<u8>,
}

/// A run's tools as its proxy needs them, and the authority its sandbox trusts.
pub(crate) struct Swaps {
    tools: Vec<Swap>,
    issuer: Issuer<'static, KeyPair>,
    configs: Mutex<HashMap<String, Arc<ServerConfig>>>,
    /// A test's stand-in for every host and the root it answers with; None outside tests.
    upstream: Option<(SocketAddr, reqwest::Certificate)>,
}

impl Swap {
    fn goes_to(&self, host: &str) -> bool {
        self.hosts.iter().any(|h| h == host)
    }
}

impl Swaps {
    /// The swaps of `tools`, and the PEM certificate their sandbox must trust.
    pub(crate) fn new(tools: &[Tool]) -> anyhow::Result<(Self, String)> {
        let key = KeyPair::generate()?;
        let mut params = CertificateParams::default();
        params
            .distinguished_name
            .push(DnType::CommonName, "Trame sandbox");
        params.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
        params.key_usages = vec![KeyUsagePurpose::KeyCertSign];
        valid_for_a_year(&mut params);
        let authority = params.self_signed(&key)?.pem();
        let tools = tools
            .iter()
            .map(|tool| Swap {
                hosts: tool.hosts.clone(),
                placeholder: tool.placeholder().into_bytes(),
                secret: tool.secret.clone().into_bytes(),
            })
            .collect();
        let swaps = Self {
            tools,
            issuer: Issuer::new(params, key),
            configs: Mutex::default(),
            #[cfg(not(test))]
            upstream: None,
            #[cfg(test)]
            upstream: tests::STAND_IN.take(),
        };
        Ok((swaps, authority))
    }

    /// Whether requests to `host` are opened.
    pub(super) fn opens(&self, host: &str) -> bool {
        self.tools.iter().any(|t| t.goes_to(host))
    }

    /// Where a test's stand-in for every host listens.
    pub(super) fn pinned(&self) -> Option<SocketAddr> {
        self.upstream.as_ref().map(|(addr, _)| *addr)
    }

    /// The TLS setup that answers as `host`, made once per run.
    fn config(&self, host: &str) -> anyhow::Result<Arc<ServerConfig>> {
        if let Some(config) = self.configs.lock().unwrap().get(host) {
            return Ok(config.clone());
        }
        let key = KeyPair::generate()?;
        let mut params = CertificateParams::new(vec![host.to_owned()])?;
        params.distinguished_name.push(DnType::CommonName, host);
        params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
        // Python 3.13 and later refuse a certificate without it
        params.use_authority_key_identifier_extension = true;
        valid_for_a_year(&mut params);
        let cert = params.signed_by(&key, &self.issuer)?;
        let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key.serialize_der()));
        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        let mut config = ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()?
            .with_no_client_auth()
            .with_single_cert(vec![cert.der().clone()], key)?;
        // HTTP/1.1 only: the one form read here
        config.alpn_protocols = vec![b"http/1.1".to_vec()];
        let config = Arc::new(config);
        self.configs
            .lock()
            .unwrap()
            .insert(host.to_owned(), config.clone());
        Ok(config)
    }

    /// A client that reaches `host` at `addr` only, and follows nothing.
    fn client(&self, host: &str, addr: SocketAddr) -> reqwest::Result<reqwest::Client> {
        let builder = reqwest::Client::builder()
            .resolve(host, addr)
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .referer(false)
            .http1_only()
            .connect_timeout(TIMEOUT);
        let builder = match &self.upstream {
            Some((_, root)) => builder.tls_certs_only([root.clone()]),
            None => builder,
        };
        builder.build()
    }

    /// An `Authorization` value on its way to `host`, each placeholder replaced by its token.
    fn authorization(&self, host: &str, value: &HeaderValue) -> Option<HeaderValue> {
        let mut bytes = value.as_bytes().to_vec();
        for tool in self.tools.iter().filter(|t| t.goes_to(host)) {
            // git and curl send `user:token` encoded
            let swapped = replaced(&bytes, &tool.placeholder, &tool.secret)
                .or_else(|| basic(&bytes, &tool.placeholder, &tool.secret));
            if let Some(swapped) = swapped {
                bytes = swapped;
            }
        }
        let mut value = HeaderValue::from_bytes(&bytes).ok()?;
        value.set_sensitive(true);
        Some(value)
    }

    /// `value` on its way back into the sandbox, any token in it replaced by its placeholder.
    fn hide(&self, value: &HeaderValue) -> HeaderValue {
        let mut bytes = value.as_bytes().to_vec();
        for tool in &self.tools {
            if let Some(hidden) = replaced(&bytes, &tool.secret, &tool.placeholder) {
                bytes = hidden;
            }
        }
        HeaderValue::from_bytes(&bytes).unwrap_or_else(|_| value.clone())
    }
}

/// Set `params` valid from two days ago for a year: a run restarts with new certificates.
fn valid_for_a_year(params: &mut CertificateParams) {
    use chrono::{Datelike, Days, Utc};
    let today = Utc::now().date_naive();
    let date = |d: chrono::NaiveDate| {
        let month = u8::try_from(d.month()).unwrap_or(1);
        let day = u8::try_from(d.day()).unwrap_or(1);
        rcgen::date_time_ymd(d.year(), month, day)
    };
    params.not_before = date(today.checked_sub_days(Days::new(2)).unwrap_or(today));
    params.not_after = date(today.checked_add_days(Days::new(365)).unwrap_or(today));
}

/// `bytes` with every `from` replaced by `to`, if it holds one.
fn replaced(bytes: &[u8], from: &[u8], to: &[u8]) -> Option<Vec<u8>> {
    if from.is_empty() || !bytes.windows(from.len()).any(|w| w == from) {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at..].starts_with(from) {
            out.extend_from_slice(to);
            at += from.len();
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    Some(out)
}

/// A `Basic` authorization whose encoded `user:password` holds `from`, with `to` in its place.
fn basic(value: &[u8], from: &[u8], to: &[u8]) -> Option<Vec<u8>> {
    let (scheme, encoded) = value.split_at_checked(6)?;
    if !scheme.eq_ignore_ascii_case(b"basic ") {
        return None;
    }
    let engine = base64::engine::general_purpose::STANDARD;
    let plain = engine.decode(encoded.trim_ascii()).ok()?;
    let swapped = replaced(&plain, from, to)?;
    Some([b"Basic ", engine.encode(swapped).as_bytes()].concat())
}

/// One opened tunnel: where its requests go on to.
struct Forward {
    /// The host, with the port a test's stand-in listens on.
    origin: String,
    host: String,
    client: reqwest::Client,
    swaps: Arc<Swaps>,
}

impl Forward {
    async fn send(&self, request: Request<Incoming>) -> Result<Response<Body>, &'static str> {
        let (parts, body) = request.into_parts();
        // TRACE answers with the request, token included
        if [Method::CONNECT, Method::TRACE].contains(&parts.method) {
            return Err("this method is not sent on");
        }
        if parts.uri.authority().is_some() || !parts.uri.path().starts_with('/') {
            return Err("only a path is taken as the request's target");
        }
        let mut hosts = parts.headers.get_all(header::HOST).iter();
        let named = hosts.next().and_then(|h| h.to_str().ok()).map(|h| {
            let h = h.strip_suffix(":443").unwrap_or(h);
            h.eq_ignore_ascii_case(&self.host)
        });
        if named != Some(true) || hosts.next().is_some() {
            return Err("the request names another host than its tunnel");
        }
        let path = parts.uri.path_and_query().map_or("/", |p| p.as_str());
        let url = reqwest::Url::parse(&format!("https://{}{path}", self.origin))
            .ok()
            .filter(|u| u.host_str() == Some(&self.host) && u.username().is_empty())
            .ok_or("the request's target could not be read")?;
        if parts.headers.get_all(header::AUTHORIZATION).iter().count() > 1 {
            return Err("more than one Authorization header");
        }
        let named = named_by_connection(&parts.headers);
        let mut headers = HeaderMap::new();
        for (name, value) in &parts.headers {
            // the body goes on whole, so its length is counted again
            let framing = [header::HOST, header::CONTENT_LENGTH].contains(name);
            if framing || HOP.contains(name) || named.contains(name) {
                continue;
            }
            let value = if *name == header::AUTHORIZATION {
                self.swaps
                    .authorization(&self.host, value)
                    .ok_or("the Authorization header could not be sent on")?
            } else {
                value.clone()
            };
            headers.append(name.clone(), value);
        }
        let has_body = parts.headers.contains_key(header::CONTENT_LENGTH)
            || parts.headers.contains_key(header::TRANSFER_ENCODING);
        let mut going = self.client.request(parts.method, url).headers(headers);
        if has_body {
            let whole = axum::body::to_bytes(Body::new(body), BODY_MAX)
                .await
                .map_err(|_| "the request is too large to send on")?;
            going = going.body(whole);
        }
        let answer = going
            .send()
            .await
            .map_err(|_| "the tool's host could not be reached")?;
        let mut back = Response::builder().status(answer.status());
        let named = named_by_connection(answer.headers());
        for (name, value) in answer.headers() {
            if !HOP.contains(name) && !named.contains(name) {
                back = back.header(name, self.swaps.hide(value));
            }
        }
        back.body(Body::from_stream(answer.bytes_stream()))
            .map_err(|_| "the answer could not be sent back")
    }
}

/// The headers a `Connection` header names as its own.
fn named_by_connection(headers: &HeaderMap) -> Vec<HeaderName> {
    headers
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .filter_map(|n| HeaderName::from_bytes(n.trim().as_bytes()).ok())
        .collect()
}

fn refusal(reason: &'static str) -> Response<Body> {
    let mut response = Response::new(Body::empty());
    *response.status_mut() = StatusCode::BAD_GATEWAY;
    if let Ok(reason) = HeaderValue::from_str(reason) {
        response.headers_mut().insert("x-trame-sandbox", reason);
    }
    response
}

/// Answer the tunnel to `host` as that host, and send each of its requests on to `addr` with its
/// tokens in; an error says why the tunnel was not served.
pub(super) async fn open<S>(
    stream: S,
    host: &str,
    addr: SocketAddr,
    swaps: Arc<Swaps>,
) -> Result<(), &'static str>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let config = swaps
        .config(host)
        .map_err(|_| "no certificate could be made for the host")?;
    let accepted = tokio::time::timeout(TIMEOUT, TlsAcceptor::from(config).accept(stream)).await;
    let Ok(Ok(tls)) = accepted else {
        return Err("the program did not accept the sandbox's certificate");
    };
    let asked = tls.get_ref().1.server_name().map(str::to_ascii_lowercase);
    if asked.as_deref().map(|n| n.trim_end_matches('.')) != Some(host) {
        return Err("TLS server name is not the tunnel's host");
    }
    let client = swaps
        .client(host, addr)
        .map_err(|_| "no client could be made for the host")?;
    let origin = match swaps.pinned() {
        Some(stand_in) => format!("{host}:{}", stand_in.port()),
        None => host.to_owned(),
    };
    let forward = Arc::new(Forward {
        origin,
        host: host.to_owned(),
        client,
        swaps,
    });
    let service = service_fn(move |request| {
        let forward = forward.clone();
        async move {
            let answer = forward.send(request).await.unwrap_or_else(refusal);
            Ok::<_, Infallible>(answer)
        }
    });
    let _ = hyper::server::conn::http1::Builder::new()
        .serve_connection(TokioIo::new(tls), service)
        .await;
    Ok(())
}

#[cfg(test)]
pub(super) mod tests {
    use super::super::proxy::{self, Allow};
    use super::*;
    use hyper::{body::Bytes, http::request::Parts};
    use rustls::{
        pki_types::{CertificateDer, ServerName},
        server::Acceptor,
    };
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::{TcpListener, UnixStream},
    };
    use tokio_rustls::LazyConfigAcceptor;

    thread_local! {
        /// What stands in for every host of the next `Swaps` made on this thread.
        pub(in super::super) static STAND_IN: std::cell::Cell<Option<(SocketAddr, reqwest::Certificate)>> =
            const { std::cell::Cell::new(None) };
    }

    const HOST: &str = "api.example.com";
    const TOKEN: &str = "ghp_the-real-token";

    fn gh() -> Tool {
        Tool {
            name: "gh".into(),
            hosts: vec![HOST.into()],
            env: vec!["GH_TOKEN".into()],
            set: vec![],
            program: None,
            secret: TOKEN.into(),
        }
    }

    /// A stand-in for every host: it gives `answer` to each request, read whole.
    pub(in super::super) async fn stand_in(
        answer: impl Fn(&Parts, &str) -> Response<Body> + Send + Sync + 'static,
    ) -> (SocketAddr, reqwest::Certificate) {
        let (authority, root) = Swaps::new(&[]).unwrap();
        let (authority, answer) = (Arc::new(authority), Arc::new(answer));
        let root = reqwest::Certificate::from_pem(root.as_bytes()).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((conn, _)) = listener.accept().await {
                let (authority, answer) = (authority.clone(), answer.clone());
                tokio::spawn(async move {
                    let hello = LazyConfigAcceptor::new(Acceptor::default(), conn)
                        .await
                        .unwrap();
                    let host = hello.client_hello().server_name().unwrap().to_owned();
                    let config = authority.config(&host).unwrap();
                    let tls = hello.into_stream(config).await.unwrap();
                    let service = service_fn(|request: Request<Incoming>| {
                        let answer = answer.clone();
                        async move {
                            let (parts, body) = request.into_parts();
                            let body = axum::body::to_bytes(Body::new(body), 1 << 20)
                                .await
                                .unwrap();
                            let body = String::from_utf8_lossy(&body);
                            Ok::<_, Infallible>(answer(&parts, &body))
                        }
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(TokioIo::new(tls), service)
                        .await;
                });
            }
        });
        (addr, root)
    }

    /// What a request held, as the stand-in read it.
    fn echo(parts: &Parts, body: &str) -> Response<Body> {
        let header = |name: &str| {
            let value = parts.headers.get(name).map(HeaderValue::as_bytes);
            String::from_utf8_lossy(value.unwrap_or_default()).into_owned()
        };
        let seen = [
            parts.method.to_string(),
            parts.uri.to_string(),
            header("host"),
            header("authorization"),
            header("x-probe"),
            header("content-length"),
            body.to_owned(),
        ];
        Response::builder()
            .header("x-echo", header("authorization"))
            .body(Body::from(seen.join("\n")))
            .unwrap()
    }

    #[test]
    fn a_placeholder_becomes_the_token_plain_or_encoded() {
        let engine = base64::engine::general_purpose::STANDARD;
        let (swaps, _) = Swaps::new(&[gh()]).unwrap();
        let encoded = |user: &str| format!("Basic {}", engine.encode(user));
        for (host, sent, want) in [
            (
                HOST,
                "token trame_secret_gh_".to_owned(),
                format!("token {TOKEN}"),
            ),
            (
                HOST,
                encoded("x-access-token:trame_secret_gh_"),
                encoded(&format!("x-access-token:{TOKEN}")),
            ),
            (HOST, "Bearer other".to_owned(), "Bearer other".to_owned()),
            // another host never gets it
            (
                "evil.example.com",
                "token trame_secret_gh_".to_owned(),
                "token trame_secret_gh_".to_owned(),
            ),
        ] {
            let value = HeaderValue::from_str(&sent).unwrap();
            let filled = swaps.authorization(host, &value).unwrap();
            assert_eq!(filled.as_bytes(), want.as_bytes(), "{sent}");
        }
        let echoed = HeaderValue::from_str(&format!("token {TOKEN}")).unwrap();
        assert_eq!(swaps.hide(&echoed), "token trame_secret_gh_");
    }

    #[tokio::test]
    async fn an_opened_tunnel_sends_the_token_to_its_host_only() {
        let (addr, root) = stand_in(echo).await;
        STAND_IN.set(Some((addr, root)));
        let (swaps, authority) = Swaps::new(&[gh()]).unwrap();
        let socket =
            std::env::temp_dir().join(format!("trame-swap-{}.sock", uuid::Uuid::new_v4().simple()));
        let denied = Arc::new(Mutex::new(Vec::new()));
        let seen = denied.clone();
        let task = proxy::serve(
            &socket,
            Allow(vec![(HOST.into(), 443)]),
            Some(Arc::new(swaps)),
            Arc::new(move |target: &str, reason: &str| {
                seen.lock().unwrap().push(format!("{target} {reason}"));
            }),
        )
        .unwrap();

        // what a program in the sandbox does: a tunnel, then TLS that trusts the run's authority
        let mut conn = UnixStream::connect(&socket).await.unwrap();
        let connect = format!("CONNECT {HOST}:443 HTTP/1.1\r\n\r\n");
        conn.write_all(connect.as_bytes()).await.unwrap();
        let mut established = [0u8; 39];
        conn.read_exact(&mut established).await.unwrap();
        assert!(established.starts_with(b"HTTP/1.1 200"));
        let mut roots = rustls::RootCertStore::empty();
        let mut pem = authority.as_bytes();
        let certs: Vec<CertificateDer> = rustls_pemfile::certs(&mut pem)
            .map(Result::unwrap)
            .collect();
        roots.add_parsable_certificates(certs);
        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        let config = rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_root_certificates(roots)
            .with_no_client_auth();
        let name = ServerName::try_from(HOST).unwrap();
        let tls = tokio_rustls::TlsConnector::from(Arc::new(config))
            .connect(name, conn)
            .await
            .unwrap();
        // 2.5.29.35, the Authority Key Identifier strict clients ask for
        let leaf = &tls.get_ref().1.peer_certificates().unwrap()[0];
        assert!(leaf.windows(5).any(|w| w == [6, 3, 0x55, 0x1d, 0x23]));
        let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(tls))
            .await
            .unwrap();
        tokio::spawn(connection);
        let mut ask = async |request: Request<Body>| {
            let answer = sender.send_request(request).await.unwrap();
            let (parts, body) = answer.into_parts();
            let body = axum::body::to_bytes(Body::new(body), 1 << 20)
                .await
                .unwrap();
            (parts, String::from_utf8_lossy(&body).into_owned())
        };
        let request = |method: &str, path: &str| {
            Request::builder()
                .method(method)
                .uri(path)
                .header("host", HOST)
        };

        let plain = request("GET", "/user?per_page=1")
            .header("authorization", "token trame_secret_gh_")
            .header("x-probe", "trame_secret_gh_")
            .body(Body::empty())
            .unwrap();
        let (parts, said) = ask(plain).await;
        let port = addr.port();
        assert_eq!(
            said.lines().collect::<Vec<_>>(),
            [
                "GET",
                "/user?per_page=1",
                &format!("{HOST}:{port}"),
                &format!("token {TOKEN}"),
                "trame_secret_gh_",
                "",
            ],
            "only the Authorization header takes the token"
        );
        assert_eq!(parts.headers["x-echo"], "token trame_secret_gh_");

        let engine = base64::engine::general_purpose::STANDARD;
        let pushed = request("POST", "/graphql")
            .header(
                "authorization",
                format!("Basic {}", engine.encode("x:trame_secret_gh_")),
            )
            .body(Body::from(Bytes::from_static(b"{\"query\":1}")))
            .unwrap();
        let (_, said) = ask(pushed).await;
        let lines: Vec<&str> = said.lines().collect();
        let basic = format!("Basic {}", engine.encode(format!("x:{TOKEN}")));
        assert_eq!(lines[3..], [&basic, "", "11", "{\"query\":1}"]);

        for (refused, why) in [
            (
                request("TRACE", "/").body(Body::empty()).unwrap(),
                "this method is not sent on",
            ),
            (
                Request::builder()
                    .uri("/user")
                    .header("host", "evil.example.com")
                    .body(Body::empty())
                    .unwrap(),
                "the request names another host than its tunnel",
            ),
            (
                request("GET", "/user")
                    .header("authorization", "token trame_secret_gh_")
                    .header("authorization", "token other")
                    .body(Body::empty())
                    .unwrap(),
                "more than one Authorization header",
            ),
        ] {
            let (parts, said) = ask(refused).await;
            assert_eq!(parts.status, StatusCode::BAD_GATEWAY);
            assert_eq!(parts.headers["x-trame-sandbox"], why);
            assert_eq!(said, "");
        }
        assert!(denied.lock().unwrap().is_empty());
        task.abort();
        let _ = std::fs::remove_file(&socket);
    }
}
