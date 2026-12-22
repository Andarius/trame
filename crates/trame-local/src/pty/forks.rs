// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

use anyhow::{Context as _, bail};
use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use std::{
    path::Path,
    process::{Command, Stdio},
};

/// The setting naming the forks the user closed: job → when.
const CLOSED: &str = "closedForks";

/// A background session started by `/fork`, from Claude Code's `jobs/<job>/state.json` (an internal format: unreadable records are skipped).
#[derive(Debug, PartialEq, serde::Serialize)]
pub(super) struct Fork {
    job: String, // what `claude attach` takes
    id: String,
    parent: String,
    name: Option<String>,
    intent: Option<String>,
    state: Option<String>, // e.g. blocked (waits on you), done, stopped
    cwd: Option<String>,
    updated_at: Option<String>, // ISO 8601
    account: Option<String>,    // the config dir `claude attach` needs, when not the default
    closed: bool,               // closed by the user, with no activity since
}

/// Every account's forks.
pub(super) fn all(root: &Path) -> Vec<Fork> {
    let closed = crate::settings::read(&crate::settings_file(root))[CLOSED].take();
    crate::claude_accounts::all()
        .iter()
        .flat_map(|a| forks_in(&a.dir.join("jobs"), a.config_dir(), &closed))
        .collect()
}

fn forks_in(jobs: &Path, account: Option<&Path>, closed: &Value) -> Vec<Fork> {
    let Ok(dirs) = std::fs::read_dir(jobs) else {
        return Vec::new();
    };
    let text = |v: &Value| v.as_str().map(str::to_owned);
    let time = |v: &Value| DateTime::parse_from_rfc3339(v.as_str()?).ok();
    dirs.flatten()
        .filter_map(|d| {
            let state: Value =
                serde_json::from_slice(&std::fs::read(d.path().join("state.json")).ok()?).ok()?;
            let job = d.file_name().into_string().ok()?;
            Some(Fork {
                id: text(&state["sessionId"])?,
                parent: text(&state["forkParentSessionId"])?,
                name: text(&state["name"]),
                intent: text(&state["intent"]),
                state: text(&state["state"]),
                cwd: text(&state["cwd"]),
                updated_at: text(&state["updatedAt"]),
                account: account.map(|a| a.to_string_lossy().into_owned()),
                closed: time(&closed[&job]).is_some_and(|at| time(&state["updatedAt"]) <= Some(at)),
                job,
            })
        })
        .collect()
}

/// Stops background session `job`, which outlives the shell it is attached in, and marks it closed.
pub(super) fn close(root: &Path, job: &str) -> anyhow::Result<()> {
    let accounts = crate::claude_accounts::all();
    let known = |job: &str| {
        accounts
            .iter()
            .find(|a| super::valid_job(job) && a.dir.join("jobs").join(job).is_dir())
    };
    let account = known(job).context("no such fork")?;
    let mut stop = Command::new("claude");
    for (key, value) in crate::host_env::host_env() {
        match value {
            Some(value) => stop.env(key, value),
            None => stop.env_remove(key),
        };
    }
    if let Some(dir) = account.config_dir() {
        stop.env("CLAUDE_CONFIG_DIR", dir);
    }
    stop.args(["stop", job])
        .env("PATH", crate::cli::user_path())
        .stdin(Stdio::null())
        .stderr(Stdio::piped());
    let out = crate::cli::output_within(&mut stop, crate::cli::NETWORK_TIMEOUT)
        .context("claude stop did not run")?;
    if !out.status.success() {
        bail!(
            "the fork did not stop: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    // a finished fork stays `done` once stopped: only this mark takes it off the lists
    crate::settings::update(&crate::settings_file(root), |settings| {
        let mut closed = settings[CLOSED].as_object().cloned().unwrap_or_default();
        closed.retain(|job, _| known(job).is_some());
        closed.insert(job.to_owned(), json!(Utc::now().to_rfc3339()));
        settings[CLOSED] = json!(closed);
        Ok(())
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_closed_fork_is_listed_again_once_it_runs() {
        let jobs =
            std::env::temp_dir().join(format!("trame-forks-{}", uuid::Uuid::new_v4().simple()));
        let record = |job: &str, updated: &str| {
            std::fs::create_dir_all(jobs.join(job)).unwrap();
            let state = json!({"sessionId": job, "forkParentSessionId": "p", "state": "done", "updatedAt": updated});
            std::fs::write(jobs.join(job).join("state.json"), state.to_string()).unwrap();
        };
        record("open", "2026-12-22T14:00:00.000Z");
        record("closed", "2026-12-22T14:00:00.000Z");
        record("reopened", "2026-12-22T14:00:00.001Z");
        let at = "2026-12-22T14:00:00+00:00";
        let mut forks: Vec<_> = forks_in(
            &jobs,
            None,
            &json!({"closed": at, "reopened": at, "gone": at}),
        )
        .into_iter()
        .map(|f| (f.job, f.closed))
        .collect();
        forks.sort();
        std::fs::remove_dir_all(&jobs).unwrap();
        assert_eq!(
            forks,
            [
                ("closed".to_owned(), true),
                ("open".to_owned(), false),
                ("reopened".to_owned(), false)
            ]
        );
    }
}
