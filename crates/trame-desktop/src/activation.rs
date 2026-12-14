use anyhow::{Result, ensure};
use std::{
    collections::HashMap,
    fs, io,
    os::unix::{fs::FileTypeExt, net::UnixDatagram},
    path::{Path, PathBuf},
};

const LIMIT: usize = 4096;

pub fn link(arg: &str) -> Result<&str> {
    ensure!(
        arg.len() <= LIMIT && (arg.starts_with("trame-desktop://") || arg.starts_with("trame://")),
        "expected a trame:// or trame-desktop:// URL"
    );
    Ok(arg)
}

/// The `trame://` link of a POST /api/open query (Trame's `open::query` or a saved view's), for the link handler.
fn query_link(query: &str) -> Option<String> {
    let params: HashMap<_, _> = url::form_urlencoded::parse(query.as_bytes()).collect();
    let get = |key: &str| params.get(key).map(|value| &**value);
    if let Some(id) = get("page") {
        return Some(format!("trame://page/{id}"));
    }
    match get("view")? {
        "card" => Some(format!("trame://card/{}", get("card")?)),
        "terminals" => get("term")?
            .strip_prefix("agent:")
            .map(|run| format!("trame://agent/{run}")),
        "board" => {
            let mut link = url::form_urlencoded::Serializer::new(String::new());
            link.append_pair("q", get("q").unwrap_or_default());
            if let Some(group) = get("group") {
                link.append_pair("group", group);
            }
            Some(format!("trame://board?{}", link.finish()))
        }
        _ => None,
    }
}

// Each workspace has its own socket, independent of desktop services and Trame's port file.
pub(crate) struct Activation {
    path: PathBuf,
    socket: tokio::net::UnixDatagram,
}

impl Activation {
    pub(crate) fn forward(main: &Path, url: &str) -> Result<bool> {
        let socket = UnixDatagram::unbound()?;
        match socket.send_to(url.as_bytes(), main.join(".gpui-open")) {
            Ok(_) => Ok(true),
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
                ) =>
            {
                Ok(false)
            }
            Err(e) => Err(e.into()),
        }
    }

    pub(crate) fn listen(
        main: &Path,
        runtime: &tokio::runtime::Runtime,
        initial: Option<String>,
        mut open: tokio::sync::mpsc::UnboundedReceiver<String>,
    ) -> Result<(
        async_channel::Sender<String>,
        async_channel::Receiver<String>,
    )> {
        let path = main.join(".gpui-open");
        // The caller holds the workspace lock, so only a stale socket can remain.
        if let Ok(meta) = path.symlink_metadata() {
            ensure!(
                meta.file_type().is_socket(),
                "unexpected file at {}",
                path.display()
            );
            fs::remove_file(&path)?;
        }
        let _guard = runtime.enter();
        let listener = Self {
            socket: tokio::net::UnixDatagram::bind(&path)?,
            path,
        };
        let (send, receive) = async_channel::bounded(16);
        let opened = send.clone();
        let links = send.clone();
        runtime.spawn(async move {
            while let Some(query) = open.recv().await {
                if let Some(url) = query_link(&query)
                    && opened.send(url).await.is_err()
                {
                    break;
                }
            }
        });
        runtime.spawn(async move {
            if let Some(url) = initial {
                let _ = send.send(url).await;
            }
            let mut buf = [0; LIMIT + 1];
            while let Ok(n) = listener.socket.recv(&mut buf).await {
                if let Ok(url) = std::str::from_utf8(&buf[..n])
                    && link(url).is_ok()
                    && send.send(url.to_owned()).await.is_err()
                {
                    break;
                }
            }
        });
        Ok((links, receive))
    }
}

impl Drop for Activation {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_queries_become_trame_links() {
        let run = "0123456789abcdef0123456789abcdef";
        for (query, link) in [
            ("page=0199a", Some("trame://page/0199a".to_owned())),
            (
                "view=card&card=0199c",
                Some("trame://card/0199c".to_owned()),
            ),
            (
                &format!("view=terminals&term=agent:{run}"),
                Some(format!("trame://agent/{run}")),
            ),
            (
                "view=board&group=none&q=status%3Aactive%20repo",
                Some("trame://board?q=status%3Aactive+repo&group=none".to_owned()),
            ),
            ("view=settings", None),
        ] {
            assert_eq!(query_link(query), link, "{query}");
        }
    }
}
