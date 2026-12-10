use crate::{
    db::Db,
    routes::{Native, json_response, valid_uuid},
};
use axum::{body::Body, http::Request, response::Response};
use base64::Engine;
use reqwest::{
    Method, Url,
    dns::{Addrs, Name, Resolve, Resolving},
    redirect,
};
use serde_json::{Value, json};
use std::{
    net::{IpAddr, SocketAddr},
    path::Path,
    sync::Arc,
    time::Duration,
};

const TIMEOUT: Duration = Duration::from_secs(30);
/// Largest response body an artifact may fetch.
pub const MAX_BYTES: usize = 5 * 1024 * 1024;
const METHODS: [&str; 7] = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
// the client sets these itself
const SKIPPED_HEADERS: [&str; 9] = [
    "host",
    "content-length",
    "connection",
    "keep-alive",
    "transfer-encoding",
    "te",
    "trailer",
    "upgrade",
    "proxy-authorization",
];

pub fn owns(method: &str, path: &str) -> bool {
    method == "POST" && artifact(path).is_some()
}

fn artifact(path: &str) -> Option<&str> {
    path.strip_prefix("/api/artifacts/")?
        .strip_suffix("/fetch")
        .filter(|id| valid_uuid(id))
}

fn bare(host: &str) -> String {
    host.trim().trim_matches(['[', ']']).to_lowercase()
}

/// The hosts artifacts may call (Settings › Artifacts › Allowed hosts).
pub fn hosts(settings: &Path) -> Vec<String> {
    crate::settings::read(settings)["artifactHosts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(bare)
        .filter(|h| !h.is_empty())
        .collect()
}

/// Loopback, private, link-local, shared (100.64/10) or unspecified.
pub fn private(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, ..] = v4.octets();
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || (a == 100 && b & 0xc0 == 64)
        }
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.segments()[0] & 0xfe00 == 0xfc00
                || v6.segments()[0] & 0xffc0 == 0xfe80
                || v6
                    .to_ipv4_mapped()
                    .is_some_and(|v4| private(IpAddr::V4(v4)))
        }
    }
}

/// Why `url` may not be fetched; None when it may. A private address is never offered for the
/// first-use prompt (`ask`): it must be listed in Settings by address, or as `localhost`.
fn refusal(url: &Url, hosts: &[String], own_port: u16) -> Option<(u16, Value)> {
    if !matches!(url.scheme(), "http" | "https") {
        return Some((400, json!({"error":"only http and https URLs"})));
    }
    let host = bare(url.host_str()?);
    let ip = host.parse::<IpAddr>().ok();
    let local = host == "localhost" || ip.is_some_and(private);
    let canonical = |h: &str| h.parse::<IpAddr>().ok().map(|ip| ip.to_canonical());
    let listed = hosts
        .iter()
        .any(|h| *h == host || (ip.is_some() && canonical(h) == canonical(&host)));
    if !listed {
        let error = if local {
            format!("{host} is a local address: add it in Settings › Artifacts to allow it")
        } else {
            format!("{host} is not an allowed host for artifacts")
        };
        return Some((403, json!({"error": error, "host": host, "ask": !local})));
    }
    let loopback = host == "localhost"
        || ip.is_some_and(|ip| {
            ip.to_canonical().is_loopback() || ip.to_canonical().is_unspecified()
        });
    if loopback && url.port_or_known_default() == Some(own_port) {
        return Some((403, json!({"error":"artifacts cannot call Trame itself"})));
    }
    None
}

/// A name resolving to a private address could reach this machine's network: only listed addresses may.
pub fn check_resolved(host: &str, addrs: &[SocketAddr]) -> Result<(), String> {
    if host != "localhost" && addrs.iter().any(|a| private(a.ip())) {
        return Err(format!(
            "{host} resolves to a local address; add that address itself in Settings › Artifacts to allow it"
        ));
    }
    Ok(())
}

struct Checked;
impl Resolve for Checked {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let host = name.as_str().to_owned();
            let addrs: Vec<SocketAddr> =
                tokio::net::lookup_host((host.as_str(), 0)).await?.collect();
            check_resolved(&host, &addrs)?;
            Ok(Box::new(addrs.into_iter()) as Addrs)
        })
    }
}

// the error and its causes, e.g. the resolver's refusal under reqwest's "error sending request"
fn describe(error: &reqwest::Error) -> String {
    let mut text = error.to_string();
    let mut cause = std::error::Error::source(error);
    while let Some(c) = cause {
        text = format!("{text}: {c}");
        cause = c.source();
    }
    text
}

/// Makes the call an artifact asked for: `{url, method?, headers?, body?}` gives
/// `{status, statusText, headers: [[name, value]], body: base64}`.
pub async fn fetch(request: &Value, hosts: &[String], own_port: u16) -> (u16, Value) {
    let Some(url) = request["url"].as_str().and_then(|u| Url::parse(u).ok()) else {
        return (400, json!({"error":"url must be an absolute http(s) URL"}));
    };
    if let Some(refused) = refusal(&url, hosts, own_port) {
        return refused;
    }
    let method = request["method"].as_str().unwrap_or("GET").to_uppercase();
    let Some(method) = METHODS
        .contains(&method.as_str())
        .then(|| Method::from_bytes(method.as_bytes()).ok())
        .flatten()
    else {
        return (
            400,
            json!({"error":format!("method {method} is not allowed")}),
        );
    };
    let listed = hosts.to_vec();
    // each hop must pass the same checks as the first URL
    let policy = redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= 10 {
            return attempt.error("too many redirects");
        }
        match refusal(attempt.url(), &listed, own_port) {
            None => attempt.follow(),
            Some((_, refused)) => {
                let error = refused["error"]
                    .as_str()
                    .unwrap_or("redirect refused")
                    .to_owned();
                attempt.error(format!("redirect refused: {error}"))
            }
        }
    });
    let client = match reqwest::Client::builder()
        .timeout(TIMEOUT)
        .redirect(policy)
        .dns_resolver(Arc::new(Checked))
        .no_proxy()
        .build()
    {
        Ok(client) => client,
        Err(error) => return (500, json!({"error": error.to_string()})),
    };
    let mut call = client.request(method, url);
    for (name, value) in request["headers"].as_object().into_iter().flatten() {
        if let Some(value) = value.as_str()
            && !SKIPPED_HEADERS.contains(&name.to_lowercase().as_str())
        {
            call = call.header(name, value);
        }
    }
    if let Some(body) = request["body"].as_str() {
        call = call.body(body.to_owned());
    }
    let mut response = match call.send().await {
        Ok(response) => response,
        Err(error) => return (502, json!({"error": describe(&error)})),
    };
    let status = response.status();
    let headers: Vec<Value> = response
        .headers()
        .iter()
        .filter_map(|(k, v)| Some(json!([k.as_str(), v.to_str().ok()?])))
        .collect();
    let mut bytes = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) if bytes.len() + chunk.len() > MAX_BYTES => {
                return (502, json!({"error":"the response is over 5 MB"}));
            }
            Ok(Some(chunk)) => bytes.extend_from_slice(&chunk),
            Ok(None) => break,
            Err(error) => return (502, json!({"error": describe(&error)})),
        }
    }
    (
        200,
        json!({
            "status": status.as_u16(),
            "statusText": status.canonical_reason().unwrap_or(""),
            "headers": headers,
            "body": base64::engine::general_purpose::STANDARD.encode(bytes),
        }),
    )
}

/// POST /api/artifacts/<id>/fetch: a call for an artifact that exists here, to an allowed host.
pub async fn serve(state: Native, req: Request<Body>) -> Response {
    let Some(id) = artifact(req.uri().path()).map(str::to_owned) else {
        return json_response(404, json!({"error":"not found"}));
    };
    let Ok(bytes) = axum::body::to_bytes(req.into_body(), MAX_BYTES).await else {
        return json_response(413, json!({"error":"the request is over 5 MB"}));
    };
    let Ok(request) = serde_json::from_slice::<Value>(&bytes) else {
        return json_response(400, json!({"error":"the body must be JSON"}));
    };
    let lookup = state.clone();
    let found = crate::blocking::spawn(move || -> anyhow::Result<bool> {
        let mut db = Db::connect(
            &lookup.root.join("socket"),
            &lookup.origin,
            Some(lookup.settings.clone()),
        )?;
        Ok(!db
            .query(
                "select 1 from artifacts where id = $1 and not deleted",
                &[json!(id)],
            )?
            .is_empty())
    })
    .await;
    match found {
        Ok(Ok(true)) => {}
        Ok(Ok(false)) => return json_response(404, json!({"error":"no such artifact"})),
        _ => return json_response(500, json!({"error":"Internal Server Error"})),
    }
    let (status, value) = fetch(&request, &hosts(&state.settings), state.port).await;
    json_response(status, value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_addresses_are_listed_by_address_and_never_trame_itself() {
        let hosts = [
            "api.example.com",
            "127.0.0.1",
            "::1",
            "localhost",
            "::ffff:127.0.0.1",
        ]
        .map(String::from);
        for (url, want) in [
            ("https://api.example.com/x", None),
            ("http://127.0.0.1:3000/", None),
            ("http://[::1]:3000/", None),
            ("http://localhost:3000/", None),
            ("http://127.0.0.1:8787/api/pages", Some((403, None))),
            ("http://localhost:8787/", Some((403, None))),
            ("http://[::ffff:127.0.0.1]:8787/", Some((403, None))),
            ("https://other.example.com/", Some((403, Some(true)))),
            ("http://192.168.1.5/", Some((403, Some(false)))),
            ("http://100.84.0.1/", Some((403, Some(false)))),
            ("http://[fd00::1]/", Some((403, Some(false)))),
            ("ftp://api.example.com/", Some((400, None))),
        ] {
            let got = refusal(&Url::parse(url).unwrap(), &hosts, 8787)
                .map(|(status, v)| (status, v["ask"].as_bool()));
            assert_eq!(got, want, "{url}");
        }
    }

    #[test]
    fn a_name_may_not_resolve_to_a_local_address() {
        let at = |ip: &str| vec![SocketAddr::new(ip.parse().unwrap(), 0)];
        for (host, addrs, ok) in [
            ("api.example.com", at("93.184.216.34"), true),
            ("api.example.com", at("127.0.0.1"), false),
            ("rebound.example.com", at("10.0.0.7"), false),
            ("mapped.example.com", at("::ffff:192.168.1.1"), false),
            ("localhost", at("127.0.0.1"), true),
        ] {
            assert_eq!(check_resolved(host, &addrs).is_ok(), ok, "{host}");
        }
    }
}
