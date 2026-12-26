use serde_json::{Value, json};
use std::{
    fs::File,
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    path::Path,
};

const HEAD: usize = 524_288;
const TAIL: usize = 262_144;

#[allow(
    clippy::cast_possible_truncation,
    reason = "values fit by construction (timestamps, ids, pids, JS-number parity)"
)]
pub fn read_chunks(path: &Path) -> std::io::Result<(String, String)> {
    let mut file = File::open(path)?;
    let size = file.metadata()?.len();
    let mut head = vec![0; size.min(HEAD as u64) as usize];
    file.read_exact(&mut head)?;
    let tail = if size > HEAD as u64 {
        file.seek(SeekFrom::Start(size.saturating_sub(TAIL as u64)))?;
        let mut tail = vec![0; size.min(TAIL as u64) as usize];
        file.read_exact(&mut tail)?;
        tail
    } else {
        head.clone()
    };
    Ok((
        String::from_utf8_lossy(&head).into_owned(),
        String::from_utf8_lossy(&tail).into_owned(),
    ))
}

/// The last `max` bytes of a transcript, from its first whole line.
pub fn read_tail(path: &Path, max: u64) -> std::io::Result<String> {
    let mut file = File::open(path)?;
    let start = file.metadata()?.len().saturating_sub(max);
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    let text = String::from_utf8_lossy(&bytes);
    Ok(if start == 0 {
        text.into_owned()
    } else {
        text.split_once('\n')
            .map_or_else(String::new, |(_, rest)| rest.to_owned())
    })
}

fn lines(text: &str) -> impl Iterator<Item = Value> + '_ {
    text.split('\n')
        .filter_map(|line| serde_json::from_str(line).ok())
}

/// What `user` first finds in a transcript's start.
pub(crate) fn first_prompt(path: &Path, user: fn(&Value) -> Option<String>) -> Option<String> {
    BufReader::new(File::open(path).ok()?.take(HEAD as u64))
        .split(b'\n')
        .map_while(Result::ok)
        .filter_map(|line| serde_json::from_slice(&line).ok())
        .find_map(|event| user(&event))
}

fn first_line(text: &str, codex: bool) -> Option<String> {
    let line = text.trim().lines().next()?.trim();
    if line.is_empty()
        || line.starts_with('<')
        || line.starts_with("Caveat:")
        || line.starts_with("This session is being continued")
        || codex && line.starts_with('#')
    {
        None
    } else {
        Some(line.to_owned())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    Claude,
    Codex,
    Agy,
}

impl Source {
    pub fn parse(s: &str) -> Self {
        match s {
            "codex" => Self::Codex,
            "agy" => Self::Agy,
            _ => Self::Claude,
        }
    }
}

pub(crate) fn agy_user_raw(event: &Value) -> Option<String> {
    if event["type"] != "USER_INPUT" {
        return None;
    }
    let raw = event["content"].as_str()?;
    let body = if let Some((_, after)) = raw.split_once("<USER_REQUEST>") {
        after
            .split_once("</USER_REQUEST>")
            .map_or(after, |(b, _)| b)
    } else {
        raw
    };
    let trimmed = body.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

pub(crate) fn agy_user(event: &Value) -> Option<String> {
    agy_user_raw(event).and_then(|t| first_line(&t, false))
}

fn agy_arg(input: &Value, key: &str) -> Option<String> {
    let raw = input.get(key)?.as_str()?;
    Some(serde_json::from_str::<String>(raw).unwrap_or_else(|_| raw.to_owned()))
}

fn agy_question(input: &Value) -> Option<String> {
    let parsed;
    let list = if let Some(arr) = input["questions"].as_array() {
        arr
    } else {
        parsed = serde_json::from_str::<Value>(input["questions"].as_str()?).ok()?;
        parsed.as_array()?
    };
    list.first()?.get("question")?.as_str().map(str::to_owned)
}

pub(crate) fn claude_user(event: &Value) -> Option<String> {
    if event["type"] != "user" {
        return None;
    }
    first_line(&message_text(&event["message"]), false)
}

pub(crate) fn pi_user(event: &Value) -> Option<String> {
    if event["type"] != "message" || event["message"]["role"] != "user" {
        return None;
    }
    let text = message_text(&event["message"]);
    // the files given with a prompt come before it
    first_line(text.rsplit_once("</file>").map_or(&text, |(_, t)| t), false)
}

pub(crate) fn vibe_user(event: &Value) -> Option<String> {
    event["payload"]["delta"]
        .as_array()?
        .iter()
        .find_map(|d| first_line(d["state"]["session"]["preview"].as_str()?, false))
}

fn message_text(message: &Value) -> String {
    let content = &message["content"];
    if let Some(s) = content.as_str() {
        s.to_owned()
    } else if let Some(parts) = content.as_array() {
        parts
            .iter()
            .filter(|p| p["type"] == "text")
            .filter_map(|p| p["text"].as_str())
            .collect::<Vec<_>>()
            .join(" ")
    } else {
        String::new()
    }
}

/// What a Codex user message says, and its images: a file's comes between an `<image …>` and an `</image>` text.
pub(crate) fn codex_said(content: &Value) -> (String, usize) {
    let parts = content.as_array().map_or(&[][..], Vec::as_slice);
    let is = |i: usize, kind: &str| parts.get(i).is_some_and(|p| p["type"] == kind);
    let text = |i: usize| {
        parts.get(i)?["text"]
            .as_str()
            .filter(|_| is(i, "input_text"))
    };
    let wrapped = |i: usize| {
        text(i).is_some_and(|t| t.starts_with("<image") && t.ends_with('>'))
            && is(i + 1, "input_image")
            && text(i + 2) == Some("</image>")
    };
    let said: Vec<&str> = (0..parts.len())
        .filter(|&i| !(wrapped(i) || i > 1 && wrapped(i - 2)))
        .filter_map(text)
        .collect();
    let images = (0..parts.len()).filter(|&i| is(i, "input_image")).count();
    (said.join("\n"), images)
}

pub(crate) fn codex_user(event: &Value) -> Option<String> {
    let p = &event["payload"];
    let text = if event["type"] == "event_msg" && p["type"] == "user_message" {
        p["message"].as_str()?.to_owned()
    } else if event["type"] == "response_item" && p["type"] == "message" && p["role"] == "user" {
        codex_said(&p["content"]).0
    } else {
        return None;
    };
    first_line(&text, true)
}

/// A message's full text, or None for tool results, command echoes and injected context.
fn said(text: &str) -> Option<String> {
    let text = text.trim();
    if text.is_empty() || text.starts_with('<') || text.starts_with("Caveat:") {
        return None;
    }
    let mut out: String = text.chars().take(TAIL_TEXT).collect();
    if out.len() < text.len() {
        // end on a sentence or a line when one ends late enough, not mid-word
        if let Some(cut) = out.rfind(['\n', '.']).filter(|&i| i > out.len() * 3 / 5) {
            out.truncate(cut + 1);
        }
        out.push_str(" …");
    }
    Some(out)
}

/// A user turn the harness wrote (another session's message, a context summary): a short note instead.
pub(crate) fn harness_note(text: &str) -> Option<&'static str> {
    [
        (
            "Another Claude session sent a message",
            "message from another session",
        ),
        (
            "This session is being continued",
            "continued from a previous conversation",
        ),
        ("[SYSTEM NOTIFICATION", "background task finished"),
    ]
    .into_iter()
    .find(|(start, _)| text.trim_start().starts_with(start))
    .map(|(_, note)| note)
}

/// A tool call as Claude Code prints it: `Bash(cargo test)`, `Edit(pty.rs)`, or the bare name.
fn tool_label(name: &str, input: &Value) -> String {
    let basename = |p: String| p.rsplit('/').next().unwrap_or(&p).to_owned();
    let arg = match name {
        "Bash" | "shell" | "exec_command" => input["command"]
            .as_str()
            .map(str::to_owned)
            .or_else(|| input["cmd"].as_str().map(str::to_owned))
            .or_else(|| {
                input["command"].as_array().map(|parts| {
                    let parts: Vec<&str> = parts.iter().filter_map(Value::as_str).collect();
                    parts.join(" ")
                })
            }),
        "run_command" => agy_arg(input, "CommandLine"),
        "Edit" | "Write" | "Read" | "NotebookEdit" => input["file_path"]
            .as_str()
            .map(|p| p.rsplit('/').next().unwrap_or(p).to_owned()),
        "read_file" | "view_file" | "edit_file" | "write_file" => agy_arg(input, "Path")
            .or_else(|| agy_arg(input, "AbsolutePath"))
            .or_else(|| agy_arg(input, "TargetFile"))
            .map(basename),
        "list_dir" => agy_arg(input, "DirectoryPath").map(basename),
        "Grep" | "Glob" => input["pattern"].as_str().map(str::to_owned),
        "grep_search" => agy_arg(input, "Query"),
        "Agent" | "Task" => input["description"].as_str().map(str::to_owned),
        "invoke_subagent" => agy_arg(input, "Role"),
        "WebFetch" => input["url"].as_str().map(str::to_owned),
        "read_url_content" => agy_arg(input, "Url"),
        "WebSearch" => input["query"].as_str().map(str::to_owned),
        "search_web" => agy_arg(input, "query"),
        "ask_question" => agy_question(input),
        "Skill" => input["skill"].as_str().map(str::to_owned),
        _ => None,
    };
    let Some(arg) = arg.and_then(|a| a.lines().next().map(str::trim).map(str::to_owned)) else {
        return name.to_owned();
    };
    let mut short: String = arg.chars().take(TOOL_ARG).collect();
    if short.len() < arg.len() {
        short.push('…');
    }
    format!("{name}({short})")
}

const TOOL_ARG: usize = 60;
const TAIL_TEXT: usize = 600;

/// One step of the conversation: who spoke and what, with tool calls folded into one `tools` step.
fn steps(event: &Value, source: Source) -> Vec<Value> {
    let texts = |parts: &Value, kind: &str| -> Option<String> {
        let joined = parts
            .as_array()?
            .iter()
            .filter(|p| p["type"] == kind)
            .filter_map(|p| p["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n");
        said(&joined)
    };
    if source == Source::Agy {
        return match event["type"].as_str() {
            Some("USER_INPUT") => agy_user_raw(event)
                .and_then(|t| said(&t))
                .map(|t| vec![json!({"role":"user","text":t})])
                .unwrap_or_default(),
            Some("PLANNER_RESPONSE") => {
                let mut out = Vec::new();
                if let Some(t) = event["content"].as_str().and_then(said) {
                    out.push(json!({"role":"agent","text":t}));
                }
                if let Some(calls) = event["tool_calls"].as_array() {
                    for tc in calls {
                        if let Some(n) = tc["name"].as_str() {
                            out.push(json!({"role":"tools","tools":[tool_label(n, &tc["args"])]}));
                        }
                    }
                }
                out
            }
            _ => Vec::new(),
        };
    }
    if source == Source::Codex {
        let p = &event["payload"];
        if event["type"] != "response_item" {
            return Vec::new();
        }
        return match (p["type"].as_str(), p["role"].as_str()) {
            (Some("message"), Some("user")) => said(&codex_said(&p["content"]).0)
                .filter(|t| !t.starts_with('#'))
                .map(|t| vec![json!({"role":"user","text":t})])
                .unwrap_or_default(),
            (Some("message"), Some("assistant")) => texts(&p["content"], "output_text")
                .map(|t| vec![json!({"role":"agent","text":t})])
                .unwrap_or_default(),
            (Some("function_call"), _) => p["name"]
                .as_str()
                .map(|n| {
                    let args = p["arguments"]
                        .as_str()
                        .and_then(|a| serde_json::from_str::<Value>(a).ok())
                        .unwrap_or(Value::Null);
                    vec![json!({"role":"tools","tools":[tool_label(n, &args)]})]
                })
                .unwrap_or_default(),
            _ => Vec::new(),
        };
    }
    let content = &event["message"]["content"];
    match event["type"].as_str() {
        Some("user") => content
            .as_str()
            .and_then(said)
            .or_else(|| texts(content, "text"))
            .map(|t| match harness_note(&t) {
                Some(note) => vec![json!({"role":"note","text":note})],
                None => vec![json!({"role":"user","text":t})],
            })
            .unwrap_or_default(),
        Some("assistant") => content
            .as_array()
            .map(|parts| {
                parts
                    .iter()
                    .filter_map(|p| match p["type"].as_str() {
                        Some("text") => p["text"]
                            .as_str()
                            .and_then(said)
                            .map(|t| json!({"role":"agent","text":t})),
                        Some("tool_use") => p["name"]
                            .as_str()
                            .map(|n| json!({"role":"tools","tools":[tool_label(n, &p["input"])]})),
                        _ => None,
                    })
                    .collect()
            })
            .unwrap_or_default(),
        _ => Vec::new(),
    }
}

/// How a session's last turn ended: `asked` you something, `done`, or `stopped` mid-work (a tool call or your prompt unanswered, an interrupt).
pub fn ending(tail: &str, source: Source) -> Value {
    let mut end = json!({"kind":"stopped","text":null});
    // a reply whose last line is a question asked you something
    let replied = |text: &str| match text
        .lines()
        .map(str::trim)
        .rfind(|l| !l.is_empty())
        .filter(|l| l.ends_with('?'))
    {
        Some(q) => json!({"kind":"asked","text":q.chars().take(ENDING_TEXT).collect::<String>()}),
        None => json!({"kind":"done","text":null}),
    };
    let interrupted = json!({"kind":"stopped","text":"interrupted"});
    for event in lines(tail) {
        if source == Source::Agy {
            if event["status"] == "CANCELED" {
                end = interrupted.clone();
                continue;
            }
            if event["type"] == "PLANNER_RESPONSE" {
                if let Some(t) = event["content"].as_str().and_then(said) {
                    end = replied(&t);
                }
                if let Some(calls) = event["tool_calls"].as_array().filter(|c| !c.is_empty()) {
                    if let Some(q) = calls
                        .iter()
                        .find(|tc| tc["name"] == "ask_question")
                        .map(|tc| agy_question(&tc["args"]))
                    {
                        let text = q.map(|s| s.chars().take(ENDING_TEXT).collect::<String>());
                        end = json!({"kind":"asked","text":text});
                    } else {
                        end = json!({"kind":"stopped","text":null});
                    }
                }
            } else if event["type"] == "USER_INPUT" && agy_user_raw(&event).is_some() {
                end = json!({"kind":"stopped","text":null});
            }
            continue;
        }
        if source == Source::Codex {
            if event["type"] == "event_msg" && event["payload"]["type"] == "turn_aborted" {
                end = interrupted.clone();
            }
            for step in steps(&event, Source::Codex) {
                end = match step["role"].as_str() {
                    Some("agent") => replied(step["text"].as_str().unwrap_or("")),
                    _ => json!({"kind":"stopped","text":null}),
                };
            }
            continue;
        }
        let content = &event["message"]["content"];
        let text = content.as_str().map(str::to_owned).or_else(|| {
            content.as_array().map(|parts| {
                let texts: Vec<&str> = parts
                    .iter()
                    .filter(|p| p["type"] == "text")
                    .filter_map(|p| p["text"].as_str())
                    .collect();
                texts.join("\n")
            })
        });
        if event["type"] == "user"
            && text
                .as_deref()
                .is_some_and(|t| t.starts_with("[Request interrupted"))
        {
            end = interrupted.clone();
            continue;
        }
        for step in steps(&event, Source::Claude) {
            end = match step["role"].as_str() {
                Some("agent") => replied(step["text"].as_str().unwrap_or("")),
                Some("note") => continue,
                _ => json!({"kind":"stopped","text":null}),
            };
        }
    }
    end
}

/// Live `(busy, waiting)` state of a running Antigravity session from its transcript tail.
pub fn agy_live_state(tail: &str) -> (bool, Option<String>) {
    agy_turn(tail).unwrap_or_default()
}

/// The same, `None` when the tail shows no turn.
pub fn agy_turn(tail: &str) -> Option<(bool, Option<String>)> {
    let mut state = None;
    let mut compacting = false;
    for event in lines(tail) {
        if event["status"] == "CANCELED" {
            state = Some((false, None));
            continue;
        }
        match event["type"].as_str() {
            Some("USER_INPUT") => {
                if let Some(text) = agy_user_raw(&event) {
                    compacting = text.split_whitespace().next() == Some("/compact");
                    state = Some((true, None));
                }
            }
            // a typed `/compact` ends there, with no reply; a compaction mid-turn goes on
            Some("CHECKPOINT") if compacting => state = Some((false, None)),
            Some("PLANNER_RESPONSE") => {
                let calls = event["tool_calls"].as_array().filter(|c| !c.is_empty());
                if let Some(calls) = calls {
                    if let Some(ask) = calls.iter().find(|tc| tc["name"] == "ask_question") {
                        let q = agy_question(&ask["args"])
                            .map(|s| s.chars().take(ENDING_TEXT).collect::<String>())
                            .unwrap_or_else(|| "input needed".to_owned());
                        state = Some((false, Some(q)));
                    } else {
                        state = Some((true, None));
                    }
                } else {
                    state = Some((event["status"] == "RUNNING", None));
                }
            }
            Some("GENERIC" | "RUN_COMMAND" | "VIEW_FILE" | "LIST_DIRECTORY") => {
                state = Some((true, None));
            }
            _ => {}
        }
    }
    state
}

const ENDING_TEXT: usize = 120;

/// The last `limit` turns of a transcript tail: what you said (or a harness note), its tool calls folded, then the agent's final reply.
pub fn conversation_tail(tail: &str, source: Source, limit: usize) -> Value {
    #[derive(Default)]
    struct Turn {
        user: Option<Value>,
        tools: Vec<Value>,
        reply: Option<Value>,
    }
    let mut turns: Vec<Turn> = Vec::new();
    for step in lines(tail).flat_map(|e| steps(&e, source)) {
        if step["role"] == "user" || step["role"] == "note" || turns.is_empty() {
            turns.push(Turn::default());
        }
        let turn = turns.last_mut().unwrap();
        match step["role"].as_str() {
            Some("user" | "note") => turn.user = Some(step),
            Some("tools") => turn.tools.push(step["tools"][0].clone()),
            _ => turn.reply = Some(step["text"].clone()),
        }
    }
    let more = turns.len() > limit;
    let start = turns.len().saturating_sub(limit);
    let steps: Vec<Value> = turns
        .split_off(start)
        .into_iter()
        .flat_map(|t| {
            let user = t.user;
            let tools = (!t.tools.is_empty()).then(|| json!({"role":"tools","tools":t.tools}));
            let reply = t.reply.map(|text| json!({"role":"agent","text":text}));
            [user, tools, reply].into_iter().flatten()
        })
        .collect();
    json!({"steps": steps, "more": more})
}

pub fn codex_meta(head: &str, tail: &str) -> Value {
    let (mut id, mut cwd, mut branch, mut prompt) = (None, None, None, None);
    let mut subagent = false;
    for event in lines(head) {
        if event["type"] == "session_meta" {
            let p = &event["payload"];
            id = p["id"]
                .as_str()
                .or_else(|| p["session_id"].as_str())
                .map(str::to_owned)
                .or(id);
            cwd = p["cwd"].as_str().map(str::to_owned).or(cwd);
            branch = p["git"]["branch"].as_str().map(str::to_owned).or(branch);
            subagent = trame_core::truthy(&p["parent_thread_id"])
                || p["thread_source"] == "subagent"
                || p["source"].get("subagent").is_some();
        }
        if prompt.is_none() {
            prompt = codex_user(&event);
        }
    }
    let (mut last, mut active) = (None, prompt.is_some());
    for event in lines(tail) {
        if let Some(s) = event["timestamp"].as_str() {
            last = Some(s.to_owned());
        }
        if codex_user(&event).is_some() {
            active = true;
        }
    }
    if matches!(branch.as_deref(), Some("HEAD" | "")) {
        branch = None;
    }
    json!({"id":id,"cwd":cwd,"firstPrompt":prompt,"branch":branch,"lastTs":last,"hasActivity":active,"subagent":subagent})
}

fn rename(event: &Value) -> Option<&str> {
    match event["type"].as_str()? {
        "custom-title" => event["customTitle"].as_str(),
        "agent-name" => event["agentName"].as_str(),
        _ => None,
    }
    .filter(|s| !s.trim().is_empty())
}

pub fn claude_meta(head: &str, tail: &str) -> Value {
    let (mut cwd, mut prompt) = (None, None);
    for event in lines(head) {
        if cwd.is_none() {
            cwd = event["cwd"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
        }
        if prompt.is_none() {
            prompt = claude_user(&event);
        }
        if cwd.is_some() && prompt.is_some() {
            break;
        }
    }
    let (mut title, mut last_prompt, mut branch, mut last) = (None, None, None, None);
    let mut active = prompt.is_some();
    // the /rename name: Claude Code appends it again as the session grows, so the last one wins
    let mut name = None;
    for line in head.split('\n').chain(tail.split('\n')) {
        if !line.contains("\"custom-title\"") && !line.contains("\"agent-name\"") {
            continue;
        }
        if let Some(s) = serde_json::from_str::<Value>(line)
            .ok()
            .as_ref()
            .and_then(rename)
        {
            name = Some(s.to_owned());
        }
    }
    for event in lines(tail) {
        if event["type"] == "ai-title" {
            if let Some(s) = event["aiTitle"].as_str() {
                title = Some(s.to_owned());
            }
        }
        if event["type"] == "last-prompt" {
            if let Some(s) = event["lastPrompt"].as_str() {
                last_prompt = Some(s.to_owned());
            }
        }
        if event["type"] == "user" || event["type"] == "assistant" {
            active = true;
        }
        if let Some(s) = event["gitBranch"].as_str() {
            branch = Some(s.to_owned());
        }
        if let Some(s) = event["timestamp"].as_str() {
            last = Some(s.to_owned());
        }
        if cwd.is_none() {
            cwd = event["cwd"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
        }
    }
    if matches!(branch.as_deref(), Some("HEAD" | "")) {
        branch = None;
    }
    json!({"cwd":cwd,"name":name,"aiTitle":title,"lastPrompt":last_prompt,"firstPrompt":prompt,"branch":branch,"lastTs":last,"hasActivity":active})
}

pub fn agy_meta(head: &str, tail: &str) -> Value {
    let mut prompt = None;
    for event in lines(head) {
        if prompt.is_none() {
            prompt = agy_user(&event);
            if prompt.is_some() {
                break;
            }
        }
    }
    let (mut last_prompt, mut last) = (None, None);
    let mut active = prompt.is_some();
    for event in lines(tail) {
        if let Some(p) = agy_user(&event) {
            last_prompt = Some(p);
            active = true;
        } else if event["type"] == "PLANNER_RESPONSE" {
            active = true;
        }
        if let Some(s) = event["created_at"].as_str() {
            last = Some(s.to_owned());
        }
    }
    json!({"firstPrompt":prompt,"lastPrompt":last_prompt,"lastTs":last,"hasActivity":active})
}
