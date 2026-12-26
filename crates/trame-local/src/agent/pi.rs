use serde_json::{Value, json};

use super::{claude::Launch, images};

// `pi --mode rpc`: one JSON command per line on stdin, responses and events on stdout.

/// Arguments for a pi child; `--session-id` opens the folder's session of that ID or creates it.
pub(crate) fn args(session: &str, launch: &Launch) -> Vec<String> {
    let mut out: Vec<String> = ["--mode", "rpc", "--session-id", session]
        .map(str::to_owned)
        .to_vec();
    if let Some(model) = &launch.model {
        out.extend(["--model".into(), model.clone()]);
    }
    if let Some(effort) = &launch.effort {
        out.extend(["--thinking".into(), effort.clone()]);
    }
    if let Some(instructions) = launch
        .instructions
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    {
        out.extend(["--append-system-prompt".into(), instructions.to_owned()]);
    }
    out
}

pub(crate) fn decode(line: &str) -> Option<Value> {
    let v: Value = serde_json::from_str(line).ok()?;
    v["type"].is_string().then_some(v)
}

pub(crate) fn command(kind: &str) -> Value {
    json!({"id":kind,"type":kind})
}

pub(crate) fn prompt(text: &str, images: Vec<Value>) -> Value {
    let mut line = json!({"id":"prompt","type":"prompt","message":text});
    if !images.is_empty() {
        line["images"] = images.into();
    }
    line
}

/// `set_model` for a `provider/id` choice.
pub(crate) fn set_model(choice: &str) -> Option<Value> {
    let (provider, id) = choice.split_once('/')?;
    Some(json!({"id":"set_model","type":"set_model","provider":provider,"modelId":id}))
}

/// pi's name for an effort is a thinking level.
pub(crate) fn set_thinking(level: &str) -> Value {
    json!({"id":"set_thinking_level","type":"set_thinking_level","level":level})
}

/// The thinking levels a model takes: its `thinkingLevelMap` drops and adds levels over pi's usual five.
fn efforts(m: &Value) -> Vec<&'static str> {
    const LEVELS: [&str; 7] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
    if m["reasoning"] != true {
        return Vec::new();
    }
    let map = m["thinkingLevelMap"].as_object();
    LEVELS
        .into_iter()
        .enumerate()
        .filter(|(i, level)| match map.and_then(|map| map.get(*level)) {
            Some(mapped) => !mapped.is_null(),
            None => *i < 5,
        })
        .map(|(_, level)| level)
        .collect()
}

/// A model as the pickers name it: `provider/id`.
pub(crate) fn model(m: &Value) -> Option<String> {
    Some(format!("{}/{}", m["provider"].as_str()?, m["id"].as_str()?))
}

pub(crate) fn models(data: &Value) -> Vec<Value> {
    data["models"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| Some(json!({"value":model(m)?,"label":m["name"],"description":m["provider"],"efforts":efforts(m),"images":images::taken(&m["input"])})))
        .collect()
}

/// A finished assistant message as history items: the same shapes the Claude transcript reader produces.
pub(crate) fn items(message: &Value) -> Vec<Value> {
    message["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|c| {
            let text = |k: &str| c[k].as_str().filter(|t| !t.trim().is_empty());
            match c["type"].as_str()? {
                "text" => Some(json!({"kind":"assistant","text":text("text")?,"truncated":false})),
                "thinking" => {
                    Some(json!({"kind":"thinking","text":text("thinking")?,"truncated":false}))
                }
                "toolCall" => {
                    let name = if c["name"] == "bash" {
                        json!("Bash")
                    } else {
                        c["name"].clone()
                    };
                    Some(json!({"kind":"tool","id":c["id"],"name":name,"input":c["arguments"]}))
                }
                _ => None,
            }
        })
        .collect()
}

/// A `tool_execution_end` event as a history item.
pub(crate) fn result(event: &Value) -> Value {
    let text = event["result"]["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|c| c["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n");
    json!({"kind":"result","toolId":event["toolCallId"],"text":text,"error":event["isError"] == true,"truncated":false})
}

/// The answer to an extension's dialog: `confirmed` for a confirm, cancelled otherwise.
pub(crate) fn ui_response(id: &str, confirmed: Option<bool>) -> Value {
    match confirmed {
        Some(yes) => json!({"type":"extension_ui_response","id":id,"confirmed":yes}),
        None => json!({"type":"extension_ui_response","id":id,"cancelled":true}),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn messages_and_tool_results_map_to_history_items() {
        let message = json!({"role":"assistant","content":[
            {"type":"thinking","thinking":"run it"},
            {"type":"text","text":" "},
            {"type":"toolCall","id":"c1","name":"bash","arguments":{"command":"echo hi"}},
        ]});
        assert_eq!(
            items(&message),
            vec![
                json!({"kind":"thinking","text":"run it","truncated":false}),
                json!({"kind":"tool","id":"c1","name":"Bash","input":{"command":"echo hi"}}),
            ]
        );
        let end = json!({"toolCallId":"c1","result":{"content":[{"type":"text","text":"hi\n"}]},"isError":true});
        assert_eq!(
            result(&end),
            json!({"kind":"result","toolId":"c1","text":"hi\n","error":true,"truncated":false})
        );
    }

    #[test]
    fn a_model_choice_is_provider_slash_id() {
        let listed = json!({"models":[{"provider":"openrouter","id":"x/y","name":"Y"}]});
        assert_eq!(models(&listed)[0]["value"], "openrouter/x/y");
        assert_eq!(set_model("openrouter/x/y").unwrap()["modelId"], "x/y");
        assert_eq!(set_model("bare"), None);
        let argv = args(
            "s1",
            &Launch {
                instructions: Some("Be brief.".into()),
                ..Launch::default()
            },
        );
        let pos = argv
            .iter()
            .position(|a| a == "--append-system-prompt")
            .unwrap();
        assert_eq!(argv[pos + 1], "Be brief.");
    }

    #[test]
    fn a_model_takes_the_thinking_levels_pi_gives_it() {
        let listed = json!({"models":[
            {"provider":"p","id":"plain","reasoning":false},
            {"provider":"p","id":"usual","reasoning":true},
            {"provider":"p","id":"mapped","reasoning":true,
             "thinkingLevelMap":{"off":null,"minimal":null,"medium":null,"xhigh":null,"max":"max"}},
        ]});
        let efforts: Vec<Value> = models(&listed)
            .into_iter()
            .map(|m| m["efforts"].clone())
            .collect();
        assert_eq!(
            efforts,
            [
                json!([]),
                json!(["off", "minimal", "low", "medium", "high"]),
                json!(["low", "high", "max"]),
            ]
        );
        let launch = Launch {
            effort: Some("max".into()),
            ..Launch::default()
        };
        assert!(args("s1", &launch).ends_with(&["--thinking".into(), "max".into()]));
    }
}
