// Remote images and page scripts as a browser loads them: async, size-capped, cached in memory and on disk.
use std::{
    collections::HashMap,
    fs,
    net::IpAddr,
    path::PathBuf,
    sync::{Arc, LazyLock, Mutex, OnceLock},
    time::{Duration, SystemTime},
};

use anyhow::{Context as _, Result, anyhow, bail};
use futures_util::StreamExt;
use reqwest::{Client, Url, redirect};
use tokio::{runtime::Handle, sync::oneshot};

const FRESH: Duration = Duration::from_hours(168);
const DISK_LIMIT: u64 = 256 * 1024 * 1024;
const MEMORY_LIMIT: usize = 64 * 1024 * 1024;

static RUNTIME: OnceLock<Handle> = OnceLock::new();
type Entry = Result<Arc<[u8]>, String>;
static MEMORY: LazyLock<Mutex<HashMap<String, Entry>>> = LazyLock::new(Mutex::default);

/// The runtime remote fetches run on; without it they fail.
pub(crate) fn init(runtime: Handle) {
    let _ = RUNTIME.set(runtime);
}

fn loopback(url: &Url) -> bool {
    url.host_str().is_some_and(|host| {
        let host = host.trim_matches(['[', ']']);
        host.eq_ignore_ascii_case("localhost")
            || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
    })
}

/// An http(s) URL on another machine, without credentials: what a page may load from the network.
pub(crate) fn remote(src: &str) -> Option<Url> {
    let url = Url::parse(src.trim()).ok()?;
    (matches!(url.scheme(), "http" | "https")
        && url.host_str().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && !loopback(&url))
    .then_some(url)
}

/// What this session already holds for `url`: its bytes, its failure, or None while unknown.
pub(crate) fn cached(url: &Url) -> Option<Entry> {
    MEMORY.lock().unwrap().get(url.as_str()).cloned()
}

fn remember(url: &Url, entry: Entry) {
    let mut memory = MEMORY.lock().unwrap();
    let used: usize = memory
        .values()
        .filter_map(|e| e.as_ref().ok())
        .map(|b| b.len())
        .sum();
    if used > MEMORY_LIMIT {
        memory.clear();
    }
    memory.insert(url.as_str().to_owned(), entry);
}

/// The app's folder for `what` it can fetch or compute again.
pub(crate) fn cache_dir(what: &str) -> Option<PathBuf> {
    let base = std::env::var_os("XDG_CACHE_HOME")
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".cache")))?;
    Some(base.join("trame-desktop").join(what))
}

/// FNV-1a: a stable file name for a URL (the URL is stored beside it and checked).
pub(crate) fn cache_key(url: &str) -> String {
    let hash = url.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |h, b| {
        (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3)
    });
    format!("{hash:016x}")
}

fn read_disk(url: &Url, fresh_only: bool) -> Option<Vec<u8>> {
    let dir = cache_dir("remote")?;
    let key = cache_key(url.as_str());
    if fs::read_to_string(dir.join(format!("{key}.url"))).ok()? != url.as_str() {
        return None;
    }
    let body = dir.join(format!("{key}.body"));
    let age = fs::metadata(&body)
        .ok()?
        .modified()
        .ok()?
        .elapsed()
        .unwrap_or_default();
    if fresh_only && age > FRESH {
        return None;
    }
    fs::read(body).ok()
}

fn write_disk(url: &Url, bytes: &[u8]) -> Result<()> {
    let dir = cache_dir("remote").context("no cache directory")?;
    fs::create_dir_all(&dir)?;
    let key = cache_key(url.as_str());
    let temp = dir.join(format!(".{key}.{}", std::process::id()));
    fs::write(&temp, bytes)?;
    fs::write(dir.join(format!("{key}.url")), url.as_str())?;
    fs::rename(temp, dir.join(format!("{key}.body")))?;
    prune(&dir);
    Ok(())
}

// oldest bodies first until the cache fits
fn prune(dir: &std::path::Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut bodies: Vec<(SystemTime, u64, PathBuf)> = entries
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|ext| ext == "body"))
        .filter_map(|e| {
            let meta = e.metadata().ok()?;
            Some((meta.modified().ok()?, meta.len(), e.path()))
        })
        .collect();
    let mut total: u64 = bodies.iter().map(|(_, len, _)| len).sum();
    bodies.sort();
    for (_, len, path) in bodies {
        if total <= DISK_LIMIT {
            break;
        }
        let _ = fs::remove_file(path.with_extension("url"));
        if fs::remove_file(path).is_ok() {
            total -= len;
        }
    }
}

async fn download(url: Url, limit: u64) -> Result<Vec<u8>> {
    static CLIENT: LazyLock<reqwest::Result<Client>> = LazyLock::new(|| {
        Client::builder()
            .user_agent(concat!("Trame/", env!("CARGO_PKG_VERSION")))
            .timeout(Duration::from_secs(20))
            // a page on the network never reaches this machine's own servers through a redirect
            .redirect(redirect::Policy::custom(|attempt| {
                if attempt.previous().len() >= 5 || remote(attempt.url().as_str()).is_none() {
                    attempt.stop()
                } else {
                    attempt.follow()
                }
            }))
            .build()
    });
    let client = CLIENT.as_ref().map_err(|e| anyhow!("{e}"))?;
    let response = client.get(url).send().await?.error_for_status()?;
    if response.content_length().is_some_and(|len| len > limit) {
        bail!("response exceeds the size limit");
    }
    let mut body = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk?;
        if (body.len() + chunk.len()) as u64 > limit {
            bail!("response exceeds the size limit");
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

/// `url`'s body, at most `limit` bytes: from memory, a fresh disk copy, the network, then a stale disk copy.
pub(crate) async fn fetch(url: Url, limit: u64) -> Result<Arc<[u8]>> {
    if let Some(entry) = cached(&url) {
        return entry.map_err(|e| anyhow!(e));
    }
    let disk = url.clone();
    if let Some(bytes) = blocking(move || read_disk(&disk, true)).await? {
        let bytes: Arc<[u8]> = bytes.into();
        remember(&url, Ok(bytes.clone()));
        return Ok(bytes);
    }
    let runtime = RUNTIME.get().context("no I/O runtime")?;
    let (tx, rx) = oneshot::channel();
    let target = url.clone();
    runtime.spawn(async move {
        let _ = tx.send(download(target, limit).await);
    });
    let result = match rx.await.map_err(|_| anyhow!("fetch cancelled"))? {
        Ok(bytes) => {
            let (store, body) = (url.clone(), bytes.clone());
            let _ = blocking(move || {
                write_disk(&store, &body).map_err(|e| eprintln!("trame-desktop: remote cache: {e}"))
            })
            .await;
            Ok(bytes)
        }
        Err(error) => {
            let stale = url.clone();
            blocking(move || read_disk(&stale, false))
                .await?
                .ok_or(error)
        }
    };
    let entry: Entry = result.map(Arc::from).map_err(|e| e.to_string());
    remember(&url, entry.clone());
    entry.map_err(|e| anyhow!(e))
}

// file I/O off the caller's thread, on the I/O runtime's blocking pool
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T> {
    let runtime = RUNTIME.get().context("no I/O runtime")?;
    runtime
        .spawn_blocking(work)
        .await
        .map_err(|e| anyhow!("{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_credential_free_network_urls_are_remote() {
        for (src, expected) in [
            ("https://avatars.example.test/a.png", true),
            ("http://cdn.example.test/lib.js", true),
            ("https://user:pass@example.test/a.png", false),
            ("http://127.0.0.1:8787/api/x", false),
            ("https://localhost/a.png", false),
            ("http://[::1]/a.png", false),
            ("file:///tmp/a.png", false),
            ("data:image/png;base64,AA==", false),
        ] {
            assert_eq!(remote(src).is_some(), expected, "{src}");
        }
    }

    #[test]
    fn cache_keys_are_stable() {
        assert_eq!(cache_key(""), "cbf29ce484222325");
        assert_eq!(cache_key("a"), "af63dc4c8601ec8c");
    }
}
