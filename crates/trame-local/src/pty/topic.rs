use super::{
    Running, agy_dir, agy_transcript, codex_rollout, codex_sessions_dir, pi_agent_dir, pi_files,
    transcript_path, vibe_sessions_dir,
};
use crate::imports::{
    cut,
    transcript::{agy_user, claude_user, codex_user, first_prompt, pi_user, vibe_user},
};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
};

/// Where each agent keeps its sessions.
struct Homes {
    claude: Vec<PathBuf>,
    codex: Option<PathBuf>,
    agy: Option<PathBuf>,
    vibe: Option<PathBuf>,
    pi: Option<PathBuf>,
}

/// Tells what each conversation without a title is about: its first prompt, as in the Recent list. Read once.
pub(super) fn name_untitled(running: &mut [Running]) {
    static READ: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(Default::default);
    let mut read = READ.lock().unwrap();
    let homes = LazyLock::new(|| Homes {
        claude: crate::claude_accounts::dirs(),
        codex: codex_sessions_dir(),
        agy: agy_dir(),
        vibe: vibe_sessions_dir(),
        pi: pi_agent_dir(),
    });
    for r in running.iter_mut().filter(|r| !r.session.named) {
        let id = &r.session.id;
        if !read.contains_key(id)
            && let Some(prompt) = topic(&homes, r.agent, id)
        {
            read.insert(id.clone(), prompt);
        }
        r.topic = read.get(id).cloned();
    }
}

fn topic(homes: &Homes, agent: &str, id: &str) -> Option<String> {
    let prompt = match agent {
        "claude" => {
            let path = homes.claude.iter().find_map(|d| transcript_path(d, id))?;
            first_prompt(&path, claude_user)
        }
        "codex" => first_prompt(&codex_rollout(homes.codex.as_deref()?, id)?, codex_user),
        "agy" => first_prompt(&agy_transcript(homes.agy.as_deref()?, id), agy_user),
        "vibe" => first_prompt(&vibe_journal(homes.vibe.as_deref()?, id)?, vibe_user),
        "pi" => first_prompt(&pi_file(homes.pi.as_deref()?, id)?, pi_user),
        _ => None,
    }?;
    Some(cut(&prompt, 80))
}

/// The first journal of a Vibe session, where its first prompt is.
fn vibe_journal(sessions: &Path, id: &str) -> Option<PathBuf> {
    if !crate::routes::valid_uuid(id) {
        return None;
    }
    std::fs::read_dir(sessions.join("unified").join(id).join("journal"))
        .ok()?
        .flatten()
        .map(|e| e.path())
        .min()
}

fn pi_file(agent_dir: &Path, id: &str) -> Option<PathBuf> {
    std::fs::read_dir(agent_dir.join("sessions"))
        .ok()?
        .flatten()
        .find_map(|folder| pi_files(&folder.path()).into_iter().find(|f| f.id == id))
        .map(|f| f.path)
}

#[cfg(test)]
mod tests {
    use super::{Homes, topic};
    use serde_json::json;

    #[test]
    fn an_untitled_conversation_is_told_by_its_first_prompt() {
        let home = std::env::temp_dir().join(format!("trame-topic-{}", uuid::Uuid::new_v4()));
        let id = "01a2a30a-3259-7091-a933-f4d0009144fd"; // its time gives Codex's day folder
        let codex = {
            let (at, _) = uuid::Uuid::parse_str(id)
                .unwrap()
                .get_timestamp()
                .unwrap()
                .to_unix();
            let at = chrono::DateTime::from_timestamp(i64::try_from(at).unwrap(), 0).unwrap();
            at.with_timezone(&chrono::Local)
                .format("%Y/%m/%d")
                .to_string()
        };
        let prompt = "Fix the export\nand its test";
        let said = json!({"role":"user","content":[{"type":"text","text":prompt}]});
        for (path, lines) in [
            (
                format!("claude/projects/-api/{id}.jsonl"),
                vec![json!({"type":"user","message":said})],
            ),
            (
                format!("codex/{codex}/rollout-x-{id}.jsonl"),
                vec![
                    json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>"}]}}),
                    json!({"type":"event_msg","payload":{"type":"user_message","message":prompt}}),
                ],
            ),
            (
                format!("agy/brain/{id}/.system_generated/logs/transcript.jsonl"),
                vec![
                    json!({"type":"USER_INPUT","content":format!("<USER_REQUEST>{prompt}</USER_REQUEST>")}),
                ],
            ),
            (
                format!("vibe/unified/{id}/journal/0000000000000001.jsonl"),
                vec![
                    json!({"type":"core_input","payload":{"input":{}}}),
                    json!({"type":"projection_delta","payload":{"delta":[{"entry":{}},{"state":{"session":{"title":null,"preview":prompt}}}]}}),
                ],
            ),
            (
                format!("pi/sessions/--api--/2026-12-23T10-00-00-000Z_{id}.jsonl"),
                vec![
                    json!({"type":"message","message":{"role":"system","content":"You are pi"}}),
                    json!({"type":"message","message":{"role":"user","content":format!("<file name=\"a.csv\">\nweek,total\n</file>\n{prompt}")}}),
                ],
            ),
        ] {
            let path = home.join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            let lines: Vec<String> = lines.iter().map(ToString::to_string).collect();
            std::fs::write(path, lines.join("\n")).unwrap();
        }
        let homes = Homes {
            claude: vec![home.join("claude")],
            codex: Some(home.join("codex")),
            agy: Some(home.join("agy")),
            vibe: Some(home.join("vibe")),
            pi: Some(home.join("pi")),
        };
        for agent in ["claude", "codex", "agy", "vibe", "pi"] {
            assert_eq!(
                topic(&homes, agent, id).as_deref(),
                Some("Fix the export"),
                "{agent}"
            );
            assert_eq!(
                topic(&homes, agent, &format!("{agent}-12")),
                None,
                "{agent}"
            );
        }
        std::fs::remove_dir_all(home).unwrap();
    }
}
