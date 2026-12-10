use super::check_port_files;
use anyhow::{Context, Result, ensure};
use std::{fs, net::TcpListener, path::Path, sync::Arc, time::Duration};
use tokio::sync::{mpsc, oneshot};
use trame_local::{Config, demo, pg};

fn reset_demo(main: &Path) -> Result<()> {
    let dir = demo::root(main);
    ensure!(!dir.is_symlink(), "unsafe demo root");
    let _lock = pg::lock_root_within(&dir, Duration::from_secs(5))?;
    ensure!(
        dir.join("bundle.json").symlink_metadata()?.is_file(),
        "missing demo bundle"
    );
    for entry in dir.read_dir()? {
        let entry = entry?;
        if entry.file_name() == "bundle.json" || entry.file_name() == ".owner.lock" {
            continue;
        }
        if entry.file_type()?.is_dir() {
            fs::remove_dir_all(entry.path())?;
        } else {
            fs::remove_file(entry.path())?;
        }
    }
    Ok(())
}

// The pinned supervisor's initial and main configs coincide; the native launcher can start in either root.
pub(super) async fn supervise(
    mut config: Config,
    main: std::path::PathBuf,
    ready: oneshot::Sender<u16>,
    mut stop: oneshot::Receiver<()>,
) -> Result<()> {
    let saved = config.root.join("webview-port");
    let bind = |port| TcpListener::bind(("127.0.0.1", port));
    let listener = fs::read_to_string(&saved)
        .ok()
        .and_then(|s| s.trim().parse::<u16>().ok())
        .filter(|p| !matches!(p, 8787 | 5181))
        .and_then(|port| bind(port).ok())
        .map_or_else(|| bind(0), Ok)?;
    listener.set_nonblocking(true)?;
    fs::write(saved, listener.local_addr()?.port().to_string())?;
    config.listener = Some(Arc::new(listener));
    let mut initial = Some(ready);
    let mut main_guard = None;
    loop {
        check_port_files(&config.root)?;
        if config.demo && main_guard.is_none() {
            main_guard = Some(pg::lock_root(&main)?);
        } else if !config.demo {
            main_guard = None;
        }
        // A switch from a stopped generation cannot restart the following workspace.
        let (switch, mut requests) = mpsc::unbounded_channel();
        config.switch = Some(switch);
        let (end, stopped) = oneshot::channel();
        let ready = initial.take().unwrap_or_else(|| oneshot::channel().0);
        let mut running = tokio::spawn(trame_local::run(config.clone(), ready, stopped));
        let next = tokio::select! {
            _ = &mut stop => {
                let _ = end.send(());
                return running.await.context("workspace shutdown")?;
            }
            result = &mut running => return result.context("workspace task")?,
            Some(next) = requests.recv() => next,
        };
        let _ = end.send(());
        running.await.context("workspace switch")??;
        config.demo = matches!(next, demo::Switch::Demo { .. });
        config.root = if config.demo {
            demo::root(&main)
        } else {
            main.clone()
        };
        ensure!(!config.root.is_symlink(), "unsafe workspace root");
        if let demo::Switch::Demo { reset } = next
            && (reset || !demo::seeded(&main))
        {
            let main = main.clone();
            tokio::task::spawn_blocking(move || reset_demo(&main)).await??;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reset_requires_an_unlocked_demo_and_preserves_the_bundle_and_lock() {
        let main = tempfile::tempdir().unwrap();
        let demo = demo::root(main.path());
        fs::create_dir(&demo).unwrap();
        let lock = pg::lock_root(&demo).unwrap();
        fs::write(demo.join("bundle.json"), "sample").unwrap();
        fs::write(demo.join("seeded"), "").unwrap();
        let inode = |p| std::os::unix::fs::MetadataExt::ino(&fs::metadata(p).unwrap());
        let owner = inode(demo.join(".owner.lock"));
        assert!(reset_demo(main.path()).is_err());
        assert!(demo.join("seeded").exists());
        drop(lock);
        reset_demo(main.path()).unwrap();
        assert_eq!(
            fs::read_to_string(demo.join("bundle.json")).unwrap(),
            "sample"
        );
        assert_eq!(owner, inode(demo.join(".owner.lock")));
        assert!(!demo.join("seeded").exists());
    }
}
