use serde_json::{Value, json};
use std::path::{Path, PathBuf};

/// How a run starts: each `None` leaves the user's own Claude Code default.
#[derive(Clone, Debug, Default)]
pub struct Launch {
    pub mode: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    /// Claude Code's config dir for an account other than the default (`CLAUDE_CONFIG_DIR`)
    pub account: Option<PathBuf>,
    /// Launch mode for `agy acp` (maps to `--sandbox` and optionally `--dangerously-skip-permissions`).
    pub agy_mode: crate::settings::AgyLaunchMode,
    /// System prompt appended to the agent's built-in prompt (bots).
    pub instructions: Option<String>,
}

/// Arguments for a Claude Code child speaking NDJSON on stdio, resuming `resume` or starting `session`.
pub(crate) fn args(resume: Option<&str>, session: &str, launch: &Launch) -> Vec<String> {
    let mut out: Vec<String> = [
        "-p",
        "--verbose",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--include-partial-messages",
        "--permission-prompt-tool",
        "stdio",
    ]
    .map(str::to_owned)
    .to_vec();
    // a resumed run states its mode: the CLI does not restore plan mode by itself
    for (flag, value) in [
        ("--permission-mode", &launch.mode),
        ("--model", &launch.model),
        ("--effort", &launch.effort),
    ] {
        if let Some(value) = value {
            out.extend([flag.into(), value.clone()]);
        }
    }
    if resume.is_none()
        && let Some(instructions) = launch
            .instructions
            .as_deref()
            .filter(|s| !s.trim().is_empty())
    {
        out.extend(["--append-system-prompt".into(), instructions.to_owned()]);
    }
    match resume {
        Some(id) => out.extend(["--resume".into(), id.into()]),
        None => out.extend(["--session-id".into(), session.into()]),
    }
    out
}

/// The effort Claude Code starts at when none is passed: `effortLevel` from its settings, the folder's winning.
pub(crate) fn default_effort(cwd: &Path, account: Option<&Path>) -> Option<String> {
    let user = match account {
        Some(dir) => dir.join("settings.json"),
        None => PathBuf::from(std::env::var_os("HOME")?).join(".claude/settings.json"),
    };
    [
        user,
        cwd.join(".claude/settings.json"),
        cwd.join(".claude/settings.local.json"),
    ]
    .iter()
    .rev()
    .find_map(|p| {
        let v: Value = serde_json::from_slice(&std::fs::read(p).ok()?).ok()?;
        v["effortLevel"].as_str().map(str::to_owned)
    })
}

pub(crate) fn initialize(request_id: &str) -> Value {
    json!({"type":"control_request","request_id":request_id,"request":{"subtype":"initialize"}})
}

pub(crate) fn interrupt(request_id: &str) -> Value {
    json!({"type":"control_request","request_id":request_id,"request":{"subtype":"interrupt"}})
}

pub(crate) fn set_mode(request_id: &str, mode: &str) -> Value {
    json!({"type":"control_request","request_id":request_id,"request":{"subtype":"set_permission_mode","mode":mode}})
}

pub(crate) fn set_model(request_id: &str, model: &str) -> Value {
    json!({"type":"control_request","request_id":request_id,"request":{"subtype":"set_model","model":model}})
}

/// A prompt: `content`, the images it carries, then its text, when there is some.
pub(crate) fn user_message(text: &str, mut content: Vec<Value>) -> Value {
    if !text.is_empty() {
        content.push(json!({"type":"text","text":text}));
    }
    let mut line = json!({"type":"user","message":{"role":"user"},"parent_tool_use_id":null});
    // moved in: `json!` would copy the images
    line["message"]["content"] = content.into();
    line
}

pub(crate) fn image(kind: &str, data: &str) -> Value {
    json!({"type":"image","source":{"type":"base64","media_type":kind,"data":data}})
}

pub(crate) fn respond(request_id: &str, response: &Value) -> Value {
    json!({"type":"control_response","response":{"subtype":"success","request_id":request_id,"response":response}})
}

pub(crate) fn refuse(request_id: &str, error: &str) -> Value {
    json!({"type":"control_response","response":{"subtype":"error","request_id":request_id,"error":error}})
}

/// One decoded stdout line.
#[derive(Debug, PartialEq)]
pub(crate) enum Frame {
    Init {
        session: Option<String>,
        model: Option<String>,
        mode: Option<String>,
    },
    /// streamed assistant text, superseded by the completed message
    Delta(String),
    /// the permission mode the CLI reports it is in now
    Mode(String),
    /// a completed assistant message or tool results, in transcript shape
    Message(Value),
    Result {
        error: bool,
        subtype: String,
        cost: Option<f64>,
    },
    /// a blocking request from the CLI, e.g. `can_use_tool`
    Request {
        id: String,
        subtype: String,
        body: Value,
    },
    /// the CLI's answer to one of our control requests
    Response {
        id: String,
        error: Option<String>,
        body: Value,
    },
    Cancel(String),
    /// valid JSON this adapter does not model
    Other(String),
}

/// Decode one stdout line; `None` when it is not a JSON object.
pub(crate) fn decode(line: &str) -> Option<Frame> {
    let v: Value = serde_json::from_str(line).ok()?;
    let kind = v["type"].as_str()?;
    let s = |v: &Value| v.as_str().map(str::to_owned);
    Some(match kind {
        "system" if v["subtype"] == "init" => Frame::Init {
            session: s(&v["session_id"]),
            model: s(&v["model"]),
            mode: s(&v["permissionMode"]),
        },
        "system" if v["permissionMode"].is_string() => {
            Frame::Mode(s(&v["permissionMode"]).unwrap_or_default())
        }
        "stream_event" => {
            let delta = &v["event"]["delta"];
            match (v["event"]["type"].as_str(), delta["type"].as_str()) {
                (Some("content_block_delta"), Some("text_delta")) => {
                    Frame::Delta(s(&delta["text"]).unwrap_or_default())
                }
                _ => Frame::Other("stream_event".into()),
            }
        }
        "assistant" | "user" => Frame::Message(v),
        "result" => Frame::Result {
            error: v["is_error"] == true,
            subtype: s(&v["subtype"]).unwrap_or_default(),
            cost: v["total_cost_usd"].as_f64(),
        },
        "control_request" => Frame::Request {
            id: s(&v["request_id"]).unwrap_or_default(),
            subtype: s(&v["request"]["subtype"]).unwrap_or_default(),
            body: v["request"].clone(),
        },
        "control_response" => {
            let r = &v["response"];
            Frame::Response {
                id: s(&r["request_id"]).unwrap_or_default(),
                error: (r["subtype"] == "error").then(|| s(&r["error"]).unwrap_or_default()),
                body: r["response"].clone(),
            }
        }
        "control_cancel_request" => Frame::Cancel(s(&v["request_id"]).unwrap_or_default()),
        other => Frame::Other(other.to_owned()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn args_appends_instructions_on_fresh_run_only() {
        let launch = Launch {
            instructions: Some("Stay concise.".into()),
            ..Launch::default()
        };
        let fresh = args(None, "s1", &launch);
        let pos = fresh
            .iter()
            .position(|a| a == "--append-system-prompt")
            .unwrap();
        assert_eq!(fresh[pos + 1], "Stay concise.");
        let resumed = args(Some("s1"), "s1", &launch);
        assert!(!resumed.iter().any(|a| a == "--append-system-prompt"));
    }

    #[test]
    fn decode_reads_the_frames_the_supervisor_acts_on() {
        for (line, want) in [
            (
                r#"{"type":"system","subtype":"init","session_id":"s","model":"m","permissionMode":"plan"}"#,
                Some(Frame::Init {
                    session: Some("s".into()),
                    model: Some("m".into()),
                    mode: Some("plan".into()),
                }),
            ),
            (
                r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}}"#,
                Some(Frame::Delta("hi".into())),
            ),
            (
                r#"{"type":"result","subtype":"error_during_execution","is_error":true}"#,
                Some(Frame::Result {
                    error: true,
                    subtype: "error_during_execution".into(),
                    cost: None,
                }),
            ),
            (
                r#"{"type":"control_response","response":{"subtype":"error","request_id":"r1","error":"no"}}"#,
                Some(Frame::Response {
                    id: "r1".into(),
                    error: Some("no".into()),
                    body: Value::Null,
                }),
            ),
            (
                r#"{"type":"control_cancel_request","request_id":"r2"}"#,
                Some(Frame::Cancel("r2".into())),
            ),
            (
                r#"{"type":"rate_limit"}"#,
                Some(Frame::Other("rate_limit".into())),
            ),
            ("not json", None),
            ("[1]", None),
        ] {
            assert_eq!(decode(line), want, "{line}");
        }
    }
}
