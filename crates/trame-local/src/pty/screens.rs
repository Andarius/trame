// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

use super::{RING, Saved, Term, get, idle};
use std::{
    collections::HashSet,
    io::{Read as _, Write as _},
    os::unix::fs::{DirBuilderExt as _, OpenOptionsExt as _},
    path::{Path, PathBuf},
    time::Duration,
};

// a working agent redraws all the time: its screen is saved once it settles, else this often
const SETTLED: Duration = Duration::from_secs(5);
const WORKING_EVERY: u64 = 300;

fn folder(root: &Path) -> PathBuf {
    root.join("term-screens")
}

fn file(root: &Path, id: &str) -> PathBuf {
    folder(root).join(format!("{id}.out"))
}

/// Replaces the file at `path`, readable by the user only.
pub(super) fn write_private(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let result = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)
        .and_then(|mut file| file.write_all(data))
        .and_then(|()| std::fs::rename(&tmp, path));
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

/// The output saved for shell `id`, empty when there is none.
pub(super) fn read(root: &Path, id: &str) -> Vec<u8> {
    let mut out = Vec::new();
    if let Ok(file) = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(file(root, id))
    {
        let _ = file.take(RING as u64).read_to_end(&mut out);
    }
    out
}

/// Saves the output of each shell whose agent comes back at the next launch, and deletes the others'.
pub(super) fn save(root: &Path, shells: &[Saved], last: bool) {
    let kept: HashSet<_> = shells
        .iter()
        .filter(|s| s.agent.is_some())
        .map(|s| file(root, &s.id))
        .collect();
    if !kept.is_empty() {
        let _ = std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(folder(root));
    }
    for shell in shells {
        let Some(term) = get(&shell.id) else {
            continue;
        };
        if shell.agent.is_none() {
            *term.screen_saved.lock().unwrap() = (0, 0);
        } else if let Some((end, screen)) = unsaved(&term, last)
            && write_private(&file(root, &shell.id), &screen).is_ok()
        {
            *term.screen_saved.lock().unwrap() = (end, idle::now());
        }
    }
    for entry in std::fs::read_dir(folder(root))
        .into_iter()
        .flatten()
        .flatten()
    {
        if !kept.contains(&entry.path()) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// The output to save and the offset it goes to, when it changed: an asleep agent's stops at its frozen screen.
fn unsaved(term: &Term, last: bool) -> Option<(u64, Vec<u8>)> {
    let (saved_end, saved_at) = *term.screen_saved.lock().unwrap();
    let buf = term.buf.lock().unwrap();
    let end = buf.sleep.map_or(buf.end, |s| s.at);
    let start = buf.end - buf.data.len() as u64;
    let due = last
        || buf.sleep.is_some()
        || term.quiet_for() >= SETTLED
        || idle::now().saturating_sub(saved_at) >= WORKING_EVERY;
    let len = usize::try_from(end.checked_sub(start)?).ok()?;
    (due && len > 0 && end != saved_end)
        .then(|| (end, buf.data.iter().take(len).copied().collect()))
}
