use anyhow::{Context, Result, ensure};
use std::{
    env, fs,
    os::unix::{fs::DirBuilderExt, process::CommandExt},
    path::{Component, Path, PathBuf},
    process::Command,
};

// Environment inherited from a Trame terminal can point at the running Tauri workspace.
pub(super) fn clean_environment() -> Result<()> {
    let inherited = env::vars_os().map(|(key, _)| key).filter(|key| {
        key.as_encoded_bytes().starts_with(b"TRACKER_")
            || matches!(
                key.to_str(),
                Some(
                    "TRAME_LOCAL_DIR"
                        | "TRAME_PG_BIN"
                        | "TRAME_WEB_DIR"
                        | "TRAME_PLUGINS_FILE"
                        | "TRAME_WORKSPACE_DIR"
                        | "TRAME_MIGRATION_HELPER"
                )
            )
    });
    let mut command = Command::new(env::current_exe()?);
    let mut dirty = false;
    for key in inherited {
        command.env_remove(key);
        dirty = true;
    }
    if dirty {
        return Err(command.args(env::args_os().skip(1)).exec().into());
    }
    Ok(())
}

/// Set by the `trame-desktop-trame` launcher to the installed Trame's version: open Trame's own data.
const TRAME_DATA: &str = "TRAME_DESKTOP_TRAME_DATA";

/// Trame's data is shared only with the Trame version this build embeds (its schema and backend).
fn shared_with(installed: &str) -> Result<()> {
    let embedded = trame_local::runtime::version();
    ensure!(
        installed == embedded,
        "Trame {installed} is installed, but this build embeds Trame {embedded}: rebuild it first"
    );
    Ok(())
}

fn data_root(home: &Path, data: &Path, shared: bool) -> Result<PathBuf> {
    ensure!(
        home.is_absolute() && data.is_absolute(),
        "absolute HOME and XDG_DATA_HOME required"
    );
    let live = home.join(".local/share/trame");
    let root = data.join(if shared { "trame" } else { "trame-desktop" });
    ensure!(
        shared || !root.starts_with(&live),
        "refusing the Trame data directory"
    );
    let mut checked = PathBuf::new();
    for part in root.components() {
        ensure!(
            part != Component::ParentDir,
            "parent traversal in data path"
        );
        checked.push(part);
        ensure!(
            !checked.is_symlink(),
            "symlink in data path: {}",
            checked.display()
        );
    }
    ensure!(
        !root.join("PG_VERSION").exists(),
        "expected an app directory"
    );
    if shared {
        ensure!(
            root.join("postgres/PG_VERSION").is_file(),
            "no Trame data in {}",
            root.display()
        );
        return Ok(root);
    }
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&root)?;
    Ok(root)
}

pub(super) fn resources() -> Result<PathBuf> {
    Ok(env::current_exe()?
        .parent()
        .context("missing executable directory")?
        .to_owned())
}

pub(super) fn configure(config: &mut trame_local::Config) -> Result<PathBuf> {
    let resources = resources()?;
    config.pg_bin = resources.join("postgres/lib/postgresql/18/bin");
    ensure!(
        config.pg_bin.is_dir(),
        "packaged PostgreSQL missing; use scripts/dev-data.sh for a development build"
    );
    config.web_dir = resources.join("web");
    let home = PathBuf::from(env::var_os("HOME").context("HOME is required")?);
    let data = env::var_os("XDG_DATA_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".local/share"));
    let shared = match env::var(TRAME_DATA) {
        Ok(installed) => {
            shared_with(&installed)?;
            true
        }
        Err(env::VarError::NotPresent) => false,
        Err(error) => return Err(error.into()),
    };
    let main = data_root(&home, &data, shared)?;
    config.root = if config.demo {
        trame_local::demo::root(&main)
    } else {
        main.clone()
    };
    config.desktop = true;
    Ok(main)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn separates_the_package_root_and_refuses_aliases_before_creating_files() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let share = home.join(".local/share");
        let live = share.join("trame");
        assert!(data_root(home, &live.join("another"), false).is_err());
        assert!(!live.exists());
        assert_eq!(
            data_root(home, &share, false).unwrap(),
            share.join("trame-desktop")
        );
        let alias = home.join("alias");
        std::os::unix::fs::symlink(&live, &alias).unwrap();
        assert!(data_root(home, &alias, false).is_err());
        assert!(data_root(home, &share.join("../share"), false).is_err());
        assert!(!live.exists());
    }

    #[test]
    fn shares_only_existing_trame_data_of_the_embedded_version() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let share = home.join(".local/share");
        let live = share.join("trame");
        assert!(data_root(home, &share, true).is_err());
        assert!(!live.exists());
        fs::create_dir_all(live.join("postgres")).unwrap();
        fs::write(live.join("postgres/PG_VERSION"), "18\n").unwrap();
        assert_eq!(data_root(home, &share, true).unwrap(), live);
        assert!(shared_with(trame_local::runtime::version()).is_ok());
        assert!(shared_with("0.0.1").is_err());
    }
}
