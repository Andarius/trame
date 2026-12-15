use anyhow::{Context, Result, ensure};
use std::{
    env, fs,
    os::unix::{fs::DirBuilderExt, process::CommandExt},
    path::{Component, Path, PathBuf},
    process::Command,
};

// Environment inherited from a Trame terminal can point at another workspace.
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

fn data_root(home: &Path, data: &Path) -> Result<PathBuf> {
    ensure!(
        home.is_absolute() && data.is_absolute(),
        "absolute HOME and XDG_DATA_HOME required"
    );
    let root = data.join("trame");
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
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&root)?;
    Ok(root)
}

/// The `Contents` dir when running from a macOS `.app` bundle.
fn app_contents(exe: &Path) -> Option<&Path> {
    let macos = exe.parent()?;
    let contents = macos.parent()?;
    (macos.file_name()? == "MacOS" && contents.file_name()? == "Contents").then_some(contents)
}

pub(super) fn resources() -> Result<PathBuf> {
    let exe = env::current_exe()?;
    if let Some(contents) = app_contents(&exe) {
        return Ok(contents.join("Resources"));
    }
    Ok(exe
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
    let main = data_root(&home, &data)?;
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
    fn opens_trame_data_fresh_or_existing_and_refuses_aliases() {
        let temp = tempfile::tempdir().unwrap();
        // macOS temp dirs sit under the /var symlink
        let home = &temp.path().canonicalize().unwrap();
        let share = home.join(".local/share");
        let live = share.join("trame");
        let alias = home.join("alias");
        std::os::unix::fs::symlink(&share, &alias).unwrap();
        assert!(data_root(home, &alias).is_err());
        assert!(data_root(home, &share.join("../share")).is_err());
        assert!(!live.exists());
        assert_eq!(data_root(home, &share).unwrap(), live);
        fs::create_dir_all(live.join("postgres")).unwrap();
        fs::write(live.join("postgres/PG_VERSION"), "18\n").unwrap();
        assert_eq!(data_root(home, &share).unwrap(), live);
    }

    #[test]
    fn finds_the_bundle_contents() {
        for (exe, contents) in [
            (
                "/Applications/Trame.app/Contents/MacOS/trame",
                Some("/Applications/Trame.app/Contents"),
            ),
            ("/usr/lib/trame-desktop/trame-desktop", None),
            ("/x/MacOS/trame", None),
        ] {
            assert_eq!(
                app_contents(Path::new(exe)),
                contents.map(Path::new),
                "{exe}"
            );
        }
    }
}
