use super::{
    Running, Term, agy_dir, agy_transcript, codex_rollout, codex_sessions_dir, get, relay_graph_of,
    running_in_shells, vibe_sessions_dir,
};
use crate::imports::transcript::{agy_turn, read_tail};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

/// How often the relay's store is checked for new mail.
const EVERY: Duration = Duration::from_secs(2);
/// How often an agent that can't take its mail yet is looked at again.
const RETRY: Duration = Duration::from_secs(10);
/// Younger mail (ms) may still be read by the agent's own `local listen` or hook.
const SETTLE: i64 = 4_000;
/// Older mail (ms) waits for the agent's next prompt.
const FRESH: i64 = 3_600_000;
/// An agent at its prompt draws nothing; nor does anyone type.
const QUIET: Duration = Duration::from_secs(4);
/// Times an agent is woken in an hour: two agents must not keep each other going for ever.
const HOURLY: usize = 12;
const HOUR: Duration = Duration::from_hours(1);
/// How much of a session's end is read; a turn still open further back counts as unknown.
const TAIL: u64 = 4 << 20;
const PASTE_END: &[u8] = b"\x1b[201~";

/// What the user typed in a shell and has not sent: a draft, or a menu a slash command or a shortcut opened.
#[derive(Default)]
pub(super) struct Typed {
    line: bool,
    slash: bool,
    menu: bool,
    any: bool,
}

impl Typed {
    pub(super) fn feed(&mut self, data: &[u8]) {
        let mut rest = data;
        while let Some((&byte, tail)) = rest.split_first() {
            rest = tail;
            match byte {
                b'\x1b' => rest = self.escape(tail),
                b'\r' => {
                    *self = Self {
                        menu: self.line && self.slash,
                        any: true,
                        ..Self::default()
                    }
                }
                // Ctrl+C, Ctrl+U
                3 | 21 => {
                    *self = Self {
                        any: true,
                        ..Self::default()
                    }
                }
                // Backspace, Tab, Ctrl+L
                b'\x7f' | 8 | 9 | 12 => {}
                b'\n' | 32.. => {
                    self.slash |= !self.line && byte == b'/';
                    (self.line, self.any) = (true, true);
                }
                _ => (self.menu, self.any) = (true, true),
            }
        }
    }

    /// Reads what follows an Escape byte: a key, or a report the terminal sends by itself.
    fn escape<'a>(&mut self, tail: &'a [u8]) -> &'a [u8] {
        let Some((&kind, rest)) = tail.split_first() else {
            (self.menu, self.any) = (false, true); // the Escape key
            return tail;
        };
        match kind {
            b'[' => {
                let end = rest.iter().position(|b| (0x40..=0x7e).contains(b));
                let Some(end) = end else { return &[] };
                let after = &rest[end + 1..];
                match (&rest[..end], rest[end]) {
                    // a paste: its line breaks send nothing
                    (b"200", b'~') => {
                        (self.line, self.any) = (true, true);
                        let close = after.windows(PASTE_END.len()).position(|w| w == PASTE_END);
                        return close.map_or(&[], |at| &after[at + PASTE_END.len()..]);
                    }
                    // the end of one that came in pieces, the prompt history
                    (b"201", b'~') | (_, b'A' | b'B') => (self.line, self.any) = (true, true),
                    (b"27", b'u') => (self.menu, self.any) = (false, true),
                    (b"99;5" | b"117;5", b'u') => {
                        *self = Self {
                            any: true,
                            ..Self::default()
                        }
                    }
                    (_, b'u') => (self.line, self.any) = (true, true),
                    _ => {}
                }
                after
            }
            b'O' => {
                if matches!(rest.first(), Some(b'A' | b'B')) {
                    (self.line, self.any) = (true, true);
                }
                rest.get(1..).unwrap_or_default()
            }
            // the terminal's own answers, up to their end mark
            b']' | b'P' | b'_' => {
                let end = rest.iter().position(|&b| b == 7 || b == b'\\');
                end.map_or(&[], |end| &rest[end + 1..])
            }
            _ => rest,
        }
    }

    /// The agent works: a slash command that was sent has run.
    pub(super) fn turn(&mut self) {
        self.menu = false;
    }

    /// Unsent text, which an interrupt would clear.
    pub(super) fn draft(&self) -> bool {
        self.line
    }

    fn held(&self) -> bool {
        self.line || self.menu
    }
}

fn epoch_ms(at: SystemTime) -> Option<u64> {
    u64::try_from(at.duration_since(UNIX_EPOCH).ok()?.as_millis()).ok()
}

/// Whether a Vibe session's last turn is over, from its journal; right after a compaction, from its checkpoint.
fn vibe_turn_over(journal: &Path, tail: &str) -> Option<bool> {
    let turn = tail
        .lines()
        .rev()
        .filter(|l| l.contains("\"core_input\""))
        .find_map(|l| {
            let record: Value = serde_json::from_str(l).ok()?;
            let turn = &record["payload"]["transition_shape"]["turn"];
            (record["type"] == "core_input").then(|| turn.as_str().map(str::to_owned))?
        });
    if let Some(turn) = turn {
        return Some(turn != "running");
    }
    if journal.metadata().ok()?.len() > TAIL {
        return None;
    }
    let session = journal.parent()?.parent()?;
    let json = |path: PathBuf| serde_json::from_slice::<Value>(&std::fs::read(path).ok()?).ok();
    let current = json(session.join("CURRENT"))?;
    let checkpoint = session
        .join("generations")
        .join(current["generation"].as_str()?);
    let state = json(checkpoint.join("projection-state.json"))?;
    Some(state["snapshot"]["session"]["status"]["type"] == "idle")
}

/// The file agent `r` records its turns in, when that file says it is back at its prompt.
fn idle_file(r: &Running) -> Option<PathBuf> {
    let id = &r.session.id;
    match r.agent {
        "codex" => codex_rollout(&codex_sessions_dir()?, id),
        "agy" => {
            let path = agy_transcript(&agy_dir()?, id);
            (agy_turn(&read_tail(&path, TAIL).ok()?)? == (false, None)).then_some(path)
        }
        "vibe" => {
            let journal = vibe_sessions_dir()?
                .join("unified")
                .join(id)
                .join("journal");
            let newest = std::fs::read_dir(journal)
                .ok()?
                .flatten()
                .map(|e| e.path())
                .max()?;
            vibe_turn_over(&newest, &read_tail(&newest, TAIL).ok()?)?.then_some(newest)
        }
        _ => None,
    }
}

/// Whether agent `r` is known to be at its prompt: Enter anywhere else could accept a permission or an update. One that
/// neither ran a turn nor got a key since it started may still show a startup question.
fn at_prompt(r: &Running, touched: bool) -> bool {
    if r.asleep || r.session.busy || r.session.waiting.is_some() {
        return false;
    }
    let written = match r.agent {
        // it reports each prompt it shows
        "claude" => return r.session.updated_at.is_some(),
        "pi" => r.session.updated_at,
        _ => idle_file(r).and_then(|f| epoch_ms(f.metadata().ok()?.modified().ok()?)),
    };
    written.is_some_and(|at| {
        touched
            || crate::diagnostics::processes()
                .iter()
                .find(|p| p.pid == r.pid)
                .and_then(|p| p.started_at)
                .is_some_and(|started| at > started)
    })
}

/// Types the relay's notice into an agent and sends it.
pub(super) async fn type_notice(term: &Term, line: &str) {
    term.write(line.as_bytes());
    // a separate Enter, so the agent doesn't take it as part of a paste
    tokio::time::sleep(Duration::from_millis(200)).await;
    term.write(b"\r");
}

/// The mail of terminal `term`'s agent to wake it for: unread, recent, not told yet; and whether all of it has settled.
fn to_tell(graph: &Value, term: &str, told: &HashSet<String>, now: i64) -> (Vec<String>, bool) {
    let mut settled = true;
    let ids = crate::relay_graph::unread(graph, term)
        .filter(|m| m["at"].as_i64().is_some_and(|at| now - at < FRESH))
        .filter_map(|m| {
            let id = m["id"].as_str().filter(|id| !told.contains(*id))?;
            settled &= m["at"].as_i64().is_some_and(|at| now - at >= SETTLE);
            Some(id.to_owned())
        })
        .collect();
    (ids, settled)
}

/// Wakes the agents at their prompt that got relay mail, by typing the notice their own hooks would only show at the
/// next prompt. Settings' `relayWake` turns it off.
pub(crate) async fn wake_agents(root: PathBuf) {
    let mut told = HashSet::new();
    let mut woken: HashMap<String, Vec<Instant>> = HashMap::new();
    let mut seen = None;
    let mut again: Option<Instant> = None;
    loop {
        tokio::time::sleep(EVERY).await;
        let changed = crate::relay_graph::changed_at();
        let due = again.is_some_and(|at| Instant::now() >= at);
        if changed.is_none() || (changed == seen && !due) {
            continue;
        }
        (seen, again) = (changed, None);
        if crate::settings::read(&crate::settings_file(&root))["relayWake"] == false {
            continue;
        }
        let running = running_in_shells().await;
        let graph = relay_graph_of(&root, &running).await;
        let now = chrono::Utc::now().timestamp_millis();
        for r in running {
            let (ids, settled) = to_tell(&graph, &r.term, &told, now);
            let Some(term) = get(&r.term).filter(|_| !ids.is_empty() && !r.asleep) else {
                continue;
            };
            let times = woken.entry(r.term.clone()).or_default();
            times.retain(|at| at.elapsed() < HOUR);
            if times.len() >= HOURLY {
                continue;
            }
            let (held, touched) = {
                let typed = term.typed.lock().unwrap();
                (typed.held(), typed.any)
            };
            let free = settled
                && !held
                && term.quiet_for() >= QUIET
                && crate::blocking::spawn(move || at_prompt(&r, touched))
                    .await
                    .unwrap_or(false);
            if !free {
                let wait = if settled { RETRY } else { EVERY };
                again =
                    Some(again.map_or(Instant::now() + wait, |at| at.min(Instant::now() + wait)));
                continue;
            }
            if let Some((line, _)) = crate::relay_graph::notice(&graph, &term.id) {
                type_notice(&term, &line).await;
                times.push(Instant::now());
                told.extend(ids);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_draft_or_an_open_menu_holds_the_mail_back() {
        for (keys, held) in [
            (&["hello"][..], true),
            (&["hello", "\r"], false),
            (&["hello", "\x1b"], true),
            (&["hello", "\x03"], false),
            (&["hello", "\x1b[99;5u"], false),
            (&["/model", "\r"], true),
            (&["/model", "\r", "\r"], false),
            (&["/model", "\r", "\x1b"], false),
            (&["look at a/b", "\r"], false),
            (&["\x12"], true),
            (&["\x1b[A"], true),
            (&["\x1bOB"], true),
            (&["\x1b[200~one\rtwo\r\x1b[201~"], true),
            (&["\x1b[200~one\r", "two\x1b[201~"], true),
            (&["\x1b[200~one\rtwo\x1b[201~\r"], false),
            // the terminal's own reports: focus, mouse, cursor, colours
            (
                &[
                    "\x1b[I",
                    "\x1b[<0;3;4M",
                    "\x1b[12;1R",
                    "\x1b]11;rgb:0a/0a/0a\x1b\\",
                ],
                false,
            ),
        ] {
            let mut typed = Typed::default();
            for key in keys {
                typed.feed(key.as_bytes());
            }
            assert_eq!(typed.held(), held, "{keys:?}");
        }
        let mut typed = Typed::default();
        typed.feed(b"/compact\r");
        typed.turn();
        assert!(!typed.held(), "the command it ran is over");
        typed.feed(b"next");
        typed.turn();
        assert!(typed.held(), "typed while it worked");
    }

    #[test]
    fn a_vibe_turn_is_read_from_its_journal_or_its_checkpoint() {
        let dir = std::env::temp_dir().join(format!("trame-mail-{}", uuid::Uuid::new_v4()));
        let journal = dir.join("journal/0002.jsonl");
        let generation = dir.join("generations/0001");
        for d in [journal.parent().unwrap(), &generation] {
            std::fs::create_dir_all(d).unwrap();
        }
        std::fs::write(&journal, "").unwrap();
        std::fs::write(dir.join("CURRENT"), r#"{"generation":"0001"}"#).unwrap();
        let input = |turn: &str| {
            json!({"type":"core_input","payload":{"transition_shape":{"next":"none","turn":turn}}})
                .to_string()
        };
        let running = input("running");
        for (tail, checkpoint, over) in [
            (running.clone(), "idle", Some(false)),
            (
                format!(
                    "{running}\n{}\n{}",
                    input("completed"),
                    json!({"type":"projection_delta"})
                ),
                "running",
                Some(true),
            ),
            (
                format!("{}\n{running}\n{{\"type\":\"core_in", input("interrupted")),
                "idle",
                Some(false),
            ),
            (String::new(), "idle", Some(true)),
            (String::new(), "running", Some(false)),
        ] {
            let state = json!({"snapshot":{"session":{"status":{"type":checkpoint}}}});
            std::fs::write(generation.join("projection-state.json"), state.to_string()).unwrap();
            assert_eq!(
                vibe_turn_over(&journal, &tail),
                over,
                "{tail} / {checkpoint}"
            );
        }
    }

    #[test]
    fn an_agent_is_told_once_of_recent_mail_that_stayed_unread() {
        let now = 10 * FRESH;
        let message = |id: &str, to: &str, age: i64, read: bool| json!({"id":id,"from":"a","to":to,"at":now - age,"read":read});
        let graph = json!({"agents":[{"name":"b","term":"t1"}], "messages":[
            message("new", "b", SETTLE, false), message("told", "b", SETTLE, false), message("read", "b", SETTLE, true),
            message("old", "b", 2 * FRESH, false), message("other", "c", SETTLE, false),
        ]});
        let told = HashSet::from(["told".to_owned()]);
        assert_eq!(
            to_tell(&graph, "t1", &told, now),
            (vec!["new".to_owned()], true)
        );
        assert_eq!(
            to_tell(&graph, "t1", &told, now - 1),
            (vec!["new".to_owned()], false)
        );
        assert_eq!(to_tell(&graph, "t2", &told, now), (vec![], true));
    }
}
