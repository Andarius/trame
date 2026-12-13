use super::{osc7577::Record, process_cwd};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    os::unix::{
        fs::{MetadataExt, OpenOptionsExt},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::Command,
};

const HELPER: &str = "__resume-program";

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub(super) struct ResumeRecord {
    #[serde(flatten)]
    pub(super) record: Record,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    owner_cwd: Option<String>,
}

impl ResumeRecord {
    pub(super) fn capture(record: &Record) -> Self {
        Self {
            record: record.clone(),
            owner_cwd: record
                .cwd
                .is_none()
                .then(|| process_cwd(record.pid))
                .flatten(),
        }
    }
}

pub(super) struct Handoff(PathBuf);

impl Drop for Handoff {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

pub(super) fn handoff(record: &ResumeRecord) -> Result<(Handoff, String)> {
    let mut exe = std::env::current_exe()?;
    if std::env::var_os("APPDIR").is_some_and(|dir| exe.starts_with(dir))
        && let Some(image) = std::env::var_os("APPIMAGE")
    {
        exe = PathBuf::from(image);
    }
    let path = std::env::temp_dir().join(format!("trame-resume-{}", uuid::Uuid::new_v4()));
    let quote = |path: &Path| -> Result<String> {
        let value = path.to_str().context("invalid helper path")?;
        ensure!(
            path.is_absolute() && !value.chars().any(char::is_control),
            "invalid helper path"
        );
        Ok(crate::terminal::shq(value))
    };
    let command = format!("{} {HELPER} {}", quote(&exe)?, quote(&path)?);
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)?;
    let handoff = Handoff(path);
    serde_json::to_writer(&mut file, record)?;
    Ok((handoff, command))
}

fn consume(path: &Path) -> Result<ResumeRecord> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let metadata = file.metadata()?;
    ensure!(
        metadata.is_file()
            && metadata.uid() == unsafe { libc::geteuid() }
            && metadata.mode() & 0o777 == 0o600
            && metadata.nlink() == 1,
        "unsafe resume file"
    );
    fs::remove_file(path)?;
    let saved: ResumeRecord = serde_json::from_reader(file)?;
    ensure!(saved.record.valid(), "invalid saved program");
    Ok(saved)
}

/// Executes a terminal's one-shot resume request before either front end starts.
pub fn helper_args() -> Option<Result<()>> {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() != Some(HELPER.as_ref()) {
        return None;
    }
    Some((|| {
        let path = PathBuf::from(args.next().context("missing resume file")?);
        ensure!(
            args.next().is_none()
                && path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .and_then(|n| n.strip_prefix("trame-resume-"))
                    .is_some_and(crate::routes::valid_uuid),
            "invalid resume file"
        );
        let saved = consume(&path)?;
        if let Some(cwd) = &saved.record.cwd {
            if std::env::set_current_dir(cwd).is_err() {
                std::io::stderr().write_all(b"\x1b[2m[trame] cannot resume: the saved working directory is unavailable\x1b[0m\n")?;
                #[expect(
                    clippy::exit,
                    reason = "a failure, so the shell stays; an Err would print twice"
                )]
                std::process::exit(1);
            }
        } else if let Some(cwd) = saved.owner_cwd.filter(|cwd| Path::new(cwd).is_absolute()) {
            let _ = std::env::set_current_dir(cwd);
        }
        let argv = saved.record.argv;
        let mut command = Command::new(&argv[0]);
        for (key, value) in crate::host_env::host_env() {
            if let Some(value) = value {
                command.env(key, value);
            } else {
                command.env_remove(key);
            }
        }
        Err(command.args(&argv[1..]).exec().into())
    })())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn only_a_private_handoff_can_be_consumed_once() {
        let saved = ResumeRecord {
            record: Record {
                pid: 7,
                argv: vec!["vim".to_owned()],
                cwd: None,
            },
            owner_cwd: None,
        };
        let (file, _) = handoff(&saved).unwrap();
        fs::set_permissions(&file.0, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(consume(&file.0).is_err());
        fs::set_permissions(&file.0, fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(consume(&file.0).unwrap(), saved);
        assert!(consume(&file.0).is_err());
    }
}
