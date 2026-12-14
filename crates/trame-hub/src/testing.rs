use crate::api::{Hub, routers};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::Request,
};
use postgres::{Client, Config, NoTls};
use serde_json::Value;
use std::{
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};
use tower::ServiceExt as _;
use trame_local::udb::formula::Executor;

pub(crate) const MEMBER: &str = "00000000-0000-4000-8000-000000000101";

/// A throwaway PostgreSQL cluster (`TRAME_PG_BIN`) holding the shared schema and the hub tables.
pub(crate) struct TestPg {
    root: PathBuf,
    child: Child,
    pub(crate) config: Config,
    pub(crate) rt: tokio::runtime::Runtime,
}

impl TestPg {
    pub(crate) fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let bin = PathBuf::from(std::env::var_os("TRAME_PG_BIN").expect("TRAME_PG_BIN"));
        let root =
            PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../.scratch")).join(format!(
                "hub-test-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::SeqCst)
            ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        // a Unix socket path holds at most 107 bytes
        let root = root.canonicalize().unwrap();
        let data = root.join("data");
        let status = Command::new(bin.join("initdb"))
            .args(["-D", data.to_str().unwrap(), "-U", "hub", "-A", "trust"])
            .args(["--no-locale", "--encoding=UTF8", "--no-sync"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap();
        assert!(status.success(), "initdb failed");
        let log = std::fs::File::create(root.join("postgres.log")).unwrap();
        let child = Command::new(bin.join("postgres"))
            .args(["-D", data.to_str().unwrap(), "-k", root.to_str().unwrap()])
            .args(["-c", "listen_addresses=", "-c", "fsync=off"])
            .stdout(Stdio::from(log.try_clone().unwrap()))
            .stderr(Stdio::from(log))
            .spawn()
            .unwrap();
        let mut config = Config::new();
        config
            .host_path(&root)
            .port(5432)
            .user("hub")
            .dbname("postgres");
        let deadline = Instant::now() + Duration::from_secs(30);
        let mut client = loop {
            if let Ok(client) = config.connect(NoTls) {
                break client;
            }
            assert!(Instant::now() < deadline, "postgres did not start");
            std::thread::sleep(Duration::from_millis(50));
        };
        client
            .batch_execute(include_str!("../../../db/schema.sql"))
            .unwrap();
        crate::ensure_schema(&mut client).unwrap();
        Self {
            root,
            child,
            config,
            rt: tokio::runtime::Runtime::new().unwrap(),
        }
    }

    /// A directory removed with the cluster.
    pub(crate) fn dir(&self, name: &str) -> PathBuf {
        let dir = self.root.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    pub(crate) fn client(&self) -> Client {
        self.config.connect(NoTls).unwrap()
    }

    /// The API and link routers on this database, with `limits` on public comment writes.
    pub(crate) fn hub_with(
        &self,
        links: Option<crate::links::Bundle>,
        limits: &[(usize, Duration)],
    ) -> (Arc<Hub>, Router, Router) {
        let mut client = self.client();
        let formula = Executor::for_hub(&mut client, &self.config, None).unwrap();
        let hub = Hub::new(self.config.clone(), client, formula, links, limits);
        let (api, links) = routers(&hub);
        (hub, api, links)
    }

    pub(crate) fn routers(&self) -> (Router, Router) {
        let (_, api, links) = self.hub_with(None, &crate::comment_links::WRITE_LIMITS);
        (api, links)
    }

    /// Sends one request; the body is JSON unless it is a string, then sent as-is.
    pub(crate) fn call(
        &self,
        router: &Router,
        method: &str,
        path: &str,
        headers: &[(&str, &str)],
        body: Option<&Value>,
    ) -> (u16, Value, axum::http::HeaderMap) {
        let mut request = Request::builder().method(method).uri(path);
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let body = match body {
            None => Body::empty(),
            Some(Value::String(raw)) => Body::from(raw.clone()),
            Some(json) => Body::from(json.to_string()),
        };
        let response = self
            .rt
            .block_on(router.clone().oneshot(request.body(body).unwrap()))
            .unwrap();
        let status = response.status().as_u16();
        let headers = response.headers().clone();
        let bytes = self
            .rt
            .block_on(to_bytes(response.into_body(), usize::MAX))
            .unwrap();
        let value = serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()));
        (status, value, headers)
    }
}

impl Drop for TestPg {
    fn drop(&mut self) {
        let _ = Command::new("kill")
            // fast shutdown: a smart one (TERM) waits for clients a test left open
            .args(["-INT", &self.child.id().to_string()])
            .status();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

/// A protocol-versioned member or guest request's headers.
pub(crate) fn auth(token: &str) -> Vec<(&'static str, String)> {
    vec![
        ("authorization", format!("Bearer {token}")),
        (
            "x-trame-protocol",
            trame_protocol::registry().version.to_string(),
        ),
        ("content-type", "application/json".into()),
    ]
}

pub(crate) fn refs<'a>(headers: &'a [(&'static str, String)]) -> Vec<(&'static str, &'a str)> {
    headers.iter().map(|(k, v)| (*k, v.as_str())).collect()
}
