use super::{AGENTS, Running, Term, get, running_in_shells};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime},
};

/// How long the agent has to write its handoff, a permission prompt included.
const WAIT: Duration = Duration::from_secs(600);
/// A document last written this long ago, by an agent back at its prompt, is taken as finished.
const SETTLED: Duration = Duration::from_secs(2);
/// The same for an agent that does not report its turns: the document alone has to stay still.
const QUIET: Duration = Duration::from_secs(8);
/// How long an agent still finishing its turn may take before it exits.
const EXIT_WAIT: Duration = Duration::from_secs(90);
/// Long enough for a TUI to forget a single Ctrl+C, which some read as half of "press again to exit".
const AFTER_CLEAR: Duration = Duration::from_secs(2);
/// An agent idle this long with no document has given up (a refusal, a usage limit).
const GAVE_UP: Duration = Duration::from_secs(20);

/// The name people know agent `kind` by.
fn label(kind: &str) -> &str {
    AGENTS
        .iter()
        .copied()
        .chain(
            crate::agent::run::ACP_PRESETS
                .iter()
                .map(|p| (p.name, p.label)),
        )
        .find(|(name, _)| *name == kind)
        .map_or(kind, |(_, label)| label)
}

/// What Trame types to an agent so it writes its handoff at `path`: one line, as a newline would send it early.
fn request(path: &str) -> String {
    format!(
        "Another agent with no access to this conversation is taking over this work. Write a handoff document to {path} \
         so it can resume without asking questions: assume zero shared context, name files by absolute path and spell out commands. \
         Use these sections and drop any that would be empty: Goal (my request, verbatim if short), \
         State (done, half-done, untouched; be blunt about what is unverified or broken), \
         Changes so far (absolute paths, one line each, uncommitted ones marked), \
         Next steps (ordered and concrete, the first is what to do now), Constraints & decisions (approaches ruled out and why, my preferences), \
         Gotchas, Commands (build, test, run, with their directory). Keep it dense, then reply with the path and a 2-3 line recap only."
    )
}

/// The first prompt of the agent taking over from `from`.
fn resume(from: &str, path: &str) -> String {
    format!(
        "Resume the work {from} handed off in {path}. Read the whole file before acting, then compare it with the live repository: \
         the repository and command output win where the handoff is stale or incomplete. Continue from the existing state without \
         redoing finished work, and ask me only when a missing decision would change the result."
    )
}

/// Whether the document at `path` is written and has not changed for `quiet`.
fn settled(path: &Path, now: SystemTime, quiet: Duration) -> bool {
    path.metadata().is_ok_and(|m| {
        m.len() > 0
            && m.modified()
                .is_ok_and(|at| now.duration_since(at).is_ok_and(|age| age >= quiet))
    })
}

async fn agent(id: &str) -> Option<Running> {
    running_in_shells()
        .await
        .into_iter()
        .find(|r| r.term == id && !r.asleep)
}

async fn current(source: &Running) -> Option<Running> {
    agent(&source.term).await.filter(|r| r.pid == source.pid)
}

/// Clear the whole draft and check that the same agent still owns the prompt.
async fn clear_prompt(term: &Term, source: &Running) -> bool {
    term.write(match source.agent {
        // Codex quits on Ctrl+C at an empty prompt. Paste a space first so it clears the draft.
        "codex" => b"\x1b[200~ \x1b[201~\x03",
        _ => b"\x03",
    });
    tokio::time::sleep(AFTER_CLEAR).await;
    current(source).await.is_some()
}

/// Where handoff documents go: their own folder, trusted by a Vibe target (--add-dir); day-old ones pruned.
fn docs_dir() -> PathBuf {
    let dir = std::env::temp_dir().join("trame-handoffs");
    let _ = std::fs::create_dir_all(&dir);
    let cutoff = SystemTime::now() - Duration::from_hours(24);
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let ours = path.file_name().and_then(|n| n.to_str()).is_some_and(|n| {
                n.starts_with("trame-handoff-")
                    && Path::new(n)
                        .extension()
                        .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
            });
            let old = entry
                .metadata()
                .and_then(|m| m.modified())
                .is_ok_and(|at| at < cutoff);
            if ours && old {
                let _ = std::fs::remove_file(path);
            }
        }
    }
    dir
}

/// Asks the idle agent in shell `id` for a handoff document and waits for it: its path and the prompt another agent resumes from.
pub(super) async fn write(id: &str) -> Result<Value, String> {
    let term = get(id).ok_or("that shell is gone")?;
    let source = agent(id).await.ok_or("no agent runs in that shell")?;
    if source.session.busy || source.session.waiting.is_some() {
        return Err("the agent is busy: let it finish first".into());
    }
    let from = label(source.agent);
    let path = docs_dir().join(format!("trame-handoff-{}.md", uuid::Uuid::new_v4()));
    let file = path.to_str().ok_or("invalid temp folder")?.to_owned();
    if !clear_prompt(&term, &source).await {
        return Err(format!("{from} left when its prompt was cleared"));
    }
    // pasted, then Enter on its own: a TUI takes text and Enter in one burst as a paste with a newline
    term.write(format!("\x1b[200~{}\x1b[201~", request(&file)).as_bytes());
    tokio::time::sleep(Duration::from_millis(300)).await;
    term.write(b"\r");
    let start = Instant::now();
    let mut idle_since = None;
    while start.elapsed() < WAIT {
        tokio::time::sleep(Duration::from_secs(1)).await;
        let Some(now) = current(&source).await else {
            return Err(format!("{from} left before writing the handoff"));
        };
        // only Claude and Gemini report a turn in progress: theirs ends once the document is written
        let reports = matches!(now.agent, "claude" | "agy");
        let idle = reports && !now.session.busy && now.session.waiting.is_none();
        let quiet = if reports { SETTLED } else { QUIET };
        if (idle || !reports) && settled(&path, SystemTime::now(), quiet) {
            return Ok(json!({"file": file, "prompt": resume(from, &file)}));
        }
        idle_since = idle.then(|| idle_since.unwrap_or_else(Instant::now));
        if idle_since.is_some_and(|since: Instant| since.elapsed() >= GAVE_UP) {
            return Err(format!("{from} stopped without writing the handoff"));
        }
    }
    Err(format!(
        "{from} wrote no handoff in {} minutes",
        WAIT.as_secs() / 60
    ))
}

/// The command that ends agent `kind`'s session from its prompt, the way the person would.
fn exit_command(kind: &str) -> &'static str {
    match kind {
        "agy" | "pi" => "/quit",
        _ => "/exit",
    }
}

/// Ends the agent in shell `id` with its own exit command once it is idle again (it may still be writing its recap).
pub(super) async fn exit(id: &str) -> Result<(), String> {
    let mut source = agent(id).await.ok_or("no agent runs in that shell")?;
    let start = Instant::now();
    while source.session.busy || source.session.waiting.is_some() {
        if start.elapsed() >= EXIT_WAIT {
            return Err(format!("{} never went idle to exit", label(source.agent)));
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
        let Some(now) = current(&source).await else {
            return Ok(());
        };
        source = now;
    }
    let term = get(id).ok_or("that shell is gone")?;
    if !clear_prompt(&term, &source).await {
        return Ok(());
    }
    // typed, not pasted, so the agent's command menu sees it; a second Enter when that menu took the first
    term.write(exit_command(source.agent).as_bytes());
    for _ in 0..2 {
        tokio::time::sleep(Duration::from_secs(1)).await;
        term.write(b"\r");
        for _ in 0..10 {
            tokio::time::sleep(Duration::from_millis(500)).await;
            if current(&source).await.is_none() {
                return Ok(());
            }
        }
    }
    Err(format!("{} did not exit", label(source.agent)))
}

#[cfg(test)]
mod tests {
    use super::{QUIET, SETTLED, docs_dir, exit_command, label, request, resume, settled};
    use crate::pty;
    use std::fs;
    use std::time::{Duration, SystemTime};

    #[tokio::test]
    async fn codex_stays_open_until_it_has_written_the_handoff() {
        let dir = std::env::temp_dir().join(format!("trame-brief-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        fs::write(
            dir.join("codex"),
            r#"# DESCRIPTION Simulate Codex quitting on Ctrl+C at an empty prompt.
# USAGE bash ./codex
set -euo pipefail
stty -echo intr undef
touch ready
for step in write exit; do
    IFS= read -rt 20 -d $'\003' draft
    [[ -n "$draft" ]] || exit 0
    IFS= read -rt 10 input
    if [[ $step == write ]]; then
        [[ $input =~ (/.*/trame-handoff-[a-f0-9-]+\.md) ]]
        printf 'handoff' > "${BASH_REMATCH[1]}"
        touch -t 200001010000 "${BASH_REMATCH[1]}" # already settled
    elif [[ $input == /exit ]]; then
        touch done
    fi
done
"#,
        )
        .unwrap();
        let term = pty::spawn(
            None,
            dir.to_str().unwrap(),
            Some("bash ./codex"),
            "handoff",
            None,
            None,
        )
        .unwrap();
        tokio::time::timeout(Duration::from_secs(10), async {
            while !dir.join("ready").exists() {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .unwrap();
        let result = super::write(&term.id).await.unwrap();
        let file = result["file"].as_str().unwrap();
        assert_eq!(result["prompt"], resume("Codex", file));
        fs::remove_file(file).unwrap();
        super::exit(&term.id).await.unwrap();
        pty::kill(&term.id);
        assert!(dir.join("done").exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn prompts_name_the_document_on_one_line() {
        let path = "/tmp/trame-handoff-1.md";
        for prompt in [request(path), resume(label("agy"), path)] {
            assert!(prompt.contains(path), "{prompt}");
            assert!(!prompt.chars().any(char::is_control), "{prompt}");
        }
        assert!(resume(label("agy"), path).starts_with("Resume the work Gemini handed off"));
        assert_eq!(label("unknown"), "unknown");
    }

    #[test]
    fn a_document_settles_once_written_and_left_alone() {
        let path = std::env::temp_dir().join(format!(
            "trame-handoff-test-{}.md",
            uuid::Uuid::new_v4().simple()
        ));
        for quiet in [SETTLED, QUIET] {
            let late = SystemTime::now() + quiet + Duration::from_secs(5);
            let _ = std::fs::remove_file(&path);
            assert!(!settled(&path, late, quiet), "missing");
            std::fs::write(&path, "").unwrap();
            assert!(!settled(&path, late, quiet), "empty");
            std::fs::write(&path, "# Handoff").unwrap();
            assert!(
                !settled(&path, SystemTime::now(), quiet),
                "still being written"
            );
            // quiet for one window but not the longer one
            assert_eq!(
                settled(&path, SystemTime::now() + SETTLED, quiet),
                quiet == SETTLED,
                "{quiet:?}"
            );
            assert!(
                settled(&path, SystemTime::now() + quiet, quiet),
                "left alone"
            );
        }
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn day_old_documents_are_pruned_from_their_folder() {
        let dir = docs_dir();
        let name = |tag: &str| dir.join(format!("trame-handoff-{tag}.md"));
        let (old, new, other) = (name("old"), name("new"), dir.join("keep.txt"));
        for path in [&old, &new, &other] {
            fs::write(path, "x").unwrap();
        }
        fs::File::options()
            .write(true)
            .open(&old)
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_hours(25))
            .unwrap();
        docs_dir();
        assert!(!old.exists(), "pruned");
        assert!(new.exists(), "kept");
        assert!(other.exists(), "not ours");
        fs::remove_file(&new).unwrap();
        fs::remove_file(&other).unwrap();
    }

    #[test]
    fn each_agent_exits_with_its_own_command() {
        for (kind, want) in [
            ("claude", "/exit"),
            ("codex", "/exit"),
            ("vibe", "/exit"),
            ("agy", "/quit"),
            ("pi", "/quit"),
        ] {
            assert_eq!(exit_command(kind), want, "{kind}");
        }
    }
}
