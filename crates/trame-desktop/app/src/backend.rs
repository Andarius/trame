mod package;
mod workspaces;
use anyhow::{Context, Result, bail, ensure};
use std::{
    fs::{self, File},
    os::unix::fs::{DirBuilderExt, MetadataExt},
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{runtime::Runtime, sync::oneshot, task::JoinHandle};

fn isolated_root(path: &Path) -> Result<PathBuf> {
    let scratch = trame_local::workspace().join(".scratch");
    trame_local::scratch_root(path).with_context(|| {
        format!(
            "TRAME_LOCAL_DIR must be an isolated app directory under {}",
            scratch.display()
        )
    })
}

fn check_port_files(root: &Path) -> Result<()> {
    for name in ["webview-port", "port.json"] {
        match root.join(name).symlink_metadata() {
            Ok(meta) => ensure!(
                meta.is_file() && meta.nlink() == 1,
                "unsafe {name} in {}",
                root.display()
            ),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

fn prepare_workspace(root: &Path, demo: bool) -> Result<File> {
    let main = if demo {
        root.parent().context("missing demo parent")?
    } else {
        root
    };
    let owner = File::open(main)?;
    owner
        .try_lock()
        .with_context(|| format!("GPUI workspace already in use: {}", main.display()))?;
    check_port_files(root)?;
    let _pg_owner = trame_local::pg::lock_root(root)?;
    if demo {
        ensure!(
            root.join("bundle.json").is_file(),
            "missing demo bundle; run scripts/dev-data.sh"
        );
        if root.join("postgres/PG_VERSION").is_file() && !root.join("seeded").exists() {
            // Preserve interrupted replays before seeding an empty database.
            let stamp = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
            let backup = main.join(format!("demo-incomplete-{stamp}"));
            fs::create_dir(&backup)?;
            let previous = backup.join("demo");
            fs::rename(root, &previous)?;
            eprintln!("Preserved incomplete demo at {}", previous.display());
            fs::DirBuilder::new().mode(0o700).create(root)?;
            fs::copy(previous.join("bundle.json"), root.join("bundle.json"))?;
        }
    }
    Ok(owner)
}

pub(crate) struct Backend {
    pub runtime: Runtime,
    pub base: String,
    pub preferences: PathBuf,
    pub root: PathBuf,
    stop: Option<oneshot::Sender<()>>,
    task: Option<JoinHandle<Result<()>>>,
    _owner: File,
}

impl Backend {
    pub(crate) fn termination(&self) -> Result<JoinHandle<()>> {
        use tokio::signal::unix::{SignalKind, signal};
        let _runtime = self.runtime.enter();
        let mut term = signal(SignalKind::terminate())?;
        let mut interrupt = signal(SignalKind::interrupt())?;
        Ok(self.runtime.spawn(async move {
            tokio::select! {
                _ = term.recv() => {}
                _ = interrupt.recv() => {}
            }
        }))
    }

    pub(crate) fn configuration() -> Result<(trame_local::Config, PathBuf)> {
        let isolated = trame_local::isolated_mode();
        if !isolated {
            package::clean_environment()?;
        }
        let mut config = trame_local::Config::from_env()?;
        ensure!(config.port == 0, "the GPUI host requires TRACKER_PORT=0");
        let main = if isolated {
            let requested =
                std::env::var_os("TRAME_LOCAL_DIR").context("run scripts/dev-data.sh")?;
            let main = isolated_root(Path::new(&requested))?;
            ensure!(!config.root.is_symlink(), "unsafe workspace root");
            config.root = isolated_root(&config.root)?;
            config.desktop = true;
            // Packaged smoke tests use the shipped server even in checkout-confined demo mode.
            let pg = package::resources()?.join("postgres/lib/postgresql/18/bin");
            if pg.is_dir() {
                config.pg_bin = pg;
            }
            main
        } else {
            package::configure(&mut config)?
        };
        ensure!(!config.root.is_symlink(), "unsafe workspace root");
        Ok((config, main))
    }

    pub(crate) fn start(config: trame_local::Config, main: PathBuf) -> Result<Self> {
        ensure!(
            ["initdb", "postgres"]
                .iter()
                .all(|name| config.pg_bin.join(name).is_file()),
            "PostgreSQL 18 missing from {}",
            config.pg_bin.display()
        );
        let owner = prepare_workspace(&config.root, config.demo)?;
        check_port_files(&main)?;
        let preferences = main.join("gpui-preferences.json");
        let root = config.root.clone();
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .worker_threads(2)
            .build()?;
        let (ready_tx, ready_rx) = oneshot::channel();
        let (stop_tx, stop_rx) = oneshot::channel();
        let task = runtime.spawn(workspaces::supervise(config, main, ready_tx, stop_rx));
        let ready = runtime
            .block_on(async { tokio::time::timeout(Duration::from_secs(45), ready_rx).await });
        let port = match ready {
            Ok(Ok(port)) => port,
            failed => {
                let _ = stop_tx.send(());
                let stopped = runtime
                    .block_on(async { tokio::time::timeout(Duration::from_secs(5), task).await });
                runtime.shutdown_timeout(Duration::from_secs(1));
                if let Ok(result) = stopped {
                    result.context("backend supervisor")??;
                }
                bail!("backend did not report a bound port: {failed:?}");
            }
        };
        let base = format!("http://127.0.0.1:{port}");
        Ok(Self {
            runtime,
            base,
            preferences,
            root,
            stop: Some(stop_tx),
            task: Some(task),
            _owner: owner,
        })
    }

    pub(crate) fn shutdown(&mut self) -> Result<()> {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        if let Some(task) = self.task.take() {
            self.runtime
                .block_on(task)
                .context("backend supervisor")??;
        }
        Ok(())
    }
}

impl Drop for Backend {
    fn drop(&mut self) {
        if let Err(error) = self.shutdown() {
            eprintln!("Backend shutdown: {error:#}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_a_root_outside_the_backend_checkout_scratch() {
        let outside =
            std::env::temp_dir().join(format!("trame-desktop-outside-{}", std::process::id()));
        assert!(isolated_root(&outside).is_err());
        assert!(!outside.exists());
    }

    #[test]
    fn saved_port_cannot_follow_a_link_outside_the_root() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::NamedTempFile::new().unwrap();
        std::os::unix::fs::symlink(outside.path(), root.path().join("webview-port")).unwrap();
        assert!(check_port_files(root.path()).is_err());
    }

    #[test]
    fn interrupted_demo_is_preserved_and_a_running_workspace_is_exclusive() {
        let main = tempfile::tempdir().unwrap();
        let root = main.path().join("demo");
        fs::create_dir_all(root.join("postgres")).unwrap();
        fs::write(root.join("postgres/PG_VERSION"), b"18").unwrap();
        fs::write(root.join("bundle.json"), b"recorded operations").unwrap();
        let lock = prepare_workspace(&root, true).unwrap();
        assert!(!root.join("postgres").exists());
        assert_eq!(
            fs::read(root.join("bundle.json")).unwrap(),
            b"recorded operations"
        );
        let backup = main
            .path()
            .read_dir()
            .unwrap()
            .map(|e| e.unwrap().path())
            .find(|p| *p != root)
            .unwrap();
        assert_eq!(
            fs::read(backup.join("demo/postgres/PG_VERSION")).unwrap(),
            b"18"
        );
        assert!(prepare_workspace(&root, true).is_err());
        drop(lock);
        assert!(prepare_workspace(&root, true).is_ok());
    }
}
