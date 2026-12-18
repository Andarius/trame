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

fn prepare() -> Result<(PathBuf, String)> {
    let mut exe = crate::exe()?;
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
    Ok((path, command))
}

impl Handoff {
    fn create(path: PathBuf, record: Option<&ResumeRecord>) -> Result<Self> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)?;
        let handoff = Self(path);
        if let Some(record) = record {
            serde_json::to_writer(&mut file, record)?;
        }
        Ok(handoff)
    }
}

pub(super) fn handoff(record: &ResumeRecord) -> Result<(Handoff, String)> {
    let (path, command) = prepare()?;
    Ok((Handoff::create(path, Some(record))?, command))
}

/// Codex exits successfully after its startup updater, before opening the thread.
pub(super) struct CodexStartup {
    path: PathBuf,
    file: Option<Handoff>,
    record: Option<ResumeRecord>,
    fragment: Vec<u8>,
    remaining: usize,
    cleared: bool,
}

impl CodexStartup {
    pub(super) fn guard(
        command: &mut String,
        osc: Option<&ResumeRecord>,
        keep: &str,
    ) -> Option<Self> {
        if let Some(saved) = osc {
            super::codex_resume_id(&saved.record)?;
            if saved.record.argv.len() != 3 {
                return None;
            }
        } else if command != "codex"
            && !["codex resume ", "codex fork "].iter().any(|prefix| {
                command
                    .strip_prefix(prefix)
                    .is_some_and(crate::routes::valid_uuid)
            })
        {
            return None;
        }
        let (path, helper) = prepare().ok()?;
        let marker = crate::terminal::shq(path.to_str()?);
        let retry = if osc.is_some() {
            &helper
        } else {
            command.as_str()
        };
        *command =
            format!("{command} && if test ! -e {keep} && test -f {marker}; then {retry}; fi");
        Some(Self {
            path,
            file: None,
            record: osc.cloned(),
            fragment: Vec::new(),
            remaining: 65536,
            cleared: false,
        })
    }

    /// Retain the guard until startup ends or the shell consumes the retry.
    pub(super) fn feed(&mut self, data: &[u8]) -> bool {
        const CLEAR: &[u8] = b"\x1b]7501;state=clear:id=startup/update";
        const IDLE: &[u8] = b"\x1b]7501;state=idle:app=codex";
        const UPDATE: &[u8] = b"\nUpdating Codex via `";
        if self.file.is_some() {
            return true;
        }
        for &byte in data {
            if self.remaining == 0 {
                return false;
            }
            self.remaining -= 1;
            if matches!(byte, b'\x1b' | b'\n') {
                self.fragment.clear();
            }
            if self.fragment.len() >= CLEAR.len() {
                continue;
            }
            self.fragment.push(byte);
            if self.fragment == IDLE {
                return false;
            }
            if self.fragment == CLEAR {
                // Skip and Update both dismiss the prompt. Only Update prints the installer line.
                self.cleared = true;
                self.remaining = 1024;
            } else if self.cleared && self.fragment == UPDATE {
                self.file =
                    Handoff::create(std::mem::take(&mut self.path), self.record.as_ref()).ok();
                return self.file.is_some();
            }
        }
        true
    }
}

/// Standalone Codex reports a release-specific executable, which upgrades can remove.
fn current_codex(record: &Record) -> Option<PathBuf> {
    super::codex_resume_id(record)?;
    let root = super::codex_home()?.join("packages/standalone");
    let path = Path::new(&record.argv[0])
        .strip_prefix(root.join("releases"))
        .ok()?;
    let current = root.join("current/bin/codex");
    (path.components().count() == 3 && path.ends_with("bin/codex") && current.is_file())
        .then_some(current)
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
        let argv = &saved.record.argv;
        let mut command = Command::new(
            current_codex(&saved.record)
                .as_deref()
                .unwrap_or_else(|| Path::new(&argv[0])),
        );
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
    fn codex_retries_only_a_successful_startup_update_once() {
        const CLEAR: &[u8] = b"\x1b]7501;state=clear:id=startup/update\x1b\\";
        const INSTALL: &[u8] = b"\x1b[?25h\r\nUpdating Codex via `test`...\r\n";
        const IDLE: &[u8] = b"\x1b]7501;state=idle:app=codex\x1b\\";
        let session = "6f0a2c1e-0000-4000-8000-0000000000aa";
        for (command, output, status, launches) in [
            ("codex".to_owned(), [CLEAR, INSTALL], 0, 2),
            (format!("codex resume {session}"), [CLEAR, INSTALL], 1, 1),
            (format!("codex fork {session}"), [CLEAR, IDLE], 0, 1),
            ("codex".to_owned(), [IDLE, INSTALL], 0, 1),
        ] {
            let mut script = command.clone();
            let mut guard = CodexStartup::guard(&mut script, None, "/dev/null/missing").unwrap();
            for byte in output.concat() {
                if !guard.feed(&[byte]) {
                    break;
                }
            }
            let result = Command::new("/bin/sh")
                .arg("-c")
                .arg(format!(
                    "codex() {{ echo \"$*\"; return {status}; }}; {script}"
                ))
                .output()
                .unwrap();
            assert_eq!(result.status.code(), Some(status));
            let args = command.strip_prefix("codex").unwrap().trim();
            assert_eq!(
                result.stdout,
                format!("{args}\n").repeat(launches).as_bytes()
            );
        }
        for mut script in [
            "codex exec task".to_owned(),
            format!("codex resume {session} -- prompt"),
            format!("codex fork {session} && echo done"),
        ] {
            assert!(CodexStartup::guard(&mut script, None, "keep").is_none());
        }
    }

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
