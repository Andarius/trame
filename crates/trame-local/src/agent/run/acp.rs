use super::{Inner, Msg, Reply, Rpc, Run, now, resolve};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Preset {
    pub name: &'static str,
    pub label: &'static str,
    pub bin: &'static str,
    pub(super) env: &'static str,
    pub(super) args: &'static [&'static str],
    pub(super) resume: Option<&'static str>,
}

pub const ACP_PRESETS: &[Preset] = &[
    Preset {
        name: "agy",
        label: "Antigravity",
        bin: "agy",
        env: "TRAME_AGY_BIN",
        args: &["acp"],
        resume: Some("agy --conversation"),
    },
    Preset {
        name: "vibe",
        label: "Mistral Vibe",
        bin: "vibe-acp",
        env: "TRAME_VIBE_BIN",
        args: &[],
        resume: Some("vibe --resume"),
    },
    Preset {
        name: "omp",
        label: "Oh My Pi",
        bin: "omp",
        env: "TRAME_OMP_BIN",
        args: &["acp"],
        resume: Some("omp --resume"),
    },
    // commands from each agent's ACP docs; none documents a terminal resume of an ACP session
    Preset {
        name: "gemini",
        label: "Gemini CLI",
        bin: "gemini",
        env: "TRAME_GEMINI_BIN",
        args: &["--acp"],
        resume: None,
    },
    Preset {
        name: "opencode",
        label: "OpenCode",
        bin: "opencode",
        env: "TRAME_OPENCODE_BIN",
        args: &["acp"],
        resume: None,
    },
    Preset {
        name: "copilot",
        label: "GitHub Copilot",
        bin: "copilot",
        env: "TRAME_COPILOT_BIN",
        args: &["--acp", "--stdio"],
        resume: None,
    },
    Preset {
        name: "kimi",
        label: "Kimi",
        bin: "kimi",
        env: "TRAME_KIMI_BIN",
        args: &["acp"],
        resume: None,
    },
    Preset {
        name: "kiro",
        label: "Kiro",
        bin: "kiro-cli",
        env: "TRAME_KIRO_BIN",
        args: &["acp"],
        resume: None,
    },
    Preset {
        name: "qwen",
        label: "Qwen Code",
        bin: "qwen",
        env: "TRAME_QWEN_BIN",
        args: &["--acp"],
        resume: None,
    },
];

impl Preset {
    pub(super) fn has_terminal(&self) -> bool {
        self.resume.is_some() && resolve(self.name).is_some()
    }
}

pub(super) fn request(id: u64, method: &str, params: Value) -> Value {
    let mut message = json!({"jsonrpc":"2.0","id":id,"method":method});
    message["params"] = params;
    message
}

pub(super) fn initialize(id: u64) -> Value {
    request(
        id,
        "initialize",
        json!({"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false}}),
    )
}

fn permission_reply(id: &Value, option: Option<&str>) -> Value {
    let outcome = option.map_or_else(
        || json!({"outcome":"cancelled"}),
        |id| json!({"outcome":"selected","optionId":id}),
    );
    json!({"jsonrpc":"2.0","id":id,"result":{"outcome":outcome}})
}

/// Keep the option ID opaque and prefer a one-time refusal when both kinds are offered.
fn permission_options(options: &Value) -> (serde_json::Map<String, Value>, Value) {
    let offered = options.as_array().map(Vec::as_slice).unwrap_or_default();
    let mut ids = serde_json::Map::new();
    let mut labels = json!({});
    for (kind, decision, fallback) in [
        ("allow_once", "allow", "Allow"),
        ("allow_always", "allowSession", "Always allow"),
        ("reject_once", "deny", "Deny"),
        ("reject_always", "deny", "Always deny"),
    ] {
        if ids.contains_key(decision) {
            continue;
        }
        if let Some(option) = offered
            .iter()
            .find(|o| o["kind"] == kind && o["optionId"].is_string())
        {
            ids.insert(decision.into(), option["optionId"].clone());
            labels[decision] = option["name"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(fallback)
                .into();
        }
    }
    (ids, labels)
}

#[derive(Default)]
pub(super) struct Stream {
    pub(super) previous: Option<(VecDeque<Value>, u64)>,
    chunk: Option<(&'static str, Option<String>)>,
    text: String,
    tool_output: HashMap<String, String>,
    config_ids: HashMap<&'static str, String>,
}

fn options(value: &Value, id: &str) -> Vec<Value> {
    let mut list = Vec::new();
    for choice in value.as_array().into_iter().flatten() {
        if let Some(group) = choice.get("options").filter(|v| v.is_array()) {
            list.extend(options(group, id));
        } else if let Some(value) = choice[id].as_str() {
            list.push(json!({"value":value,"label":choice["name"].as_str().unwrap_or(value),"description":choice["description"]}));
        }
    }
    list
}

impl Stream {
    /// Prefer the agent's config selector when both forms describe a choice.
    fn choices(&mut self, data: &Value, setup: bool) -> Value {
        let mut info = json!({});
        for (field, list, available, current, key) in [
            ("mode", "modes", "availableModes", "currentModeId", "id"),
            (
                "model",
                "models",
                "availableModels",
                "currentModelId",
                "modelId",
            ),
        ] {
            let config = data["configOptions"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|c| {
                    c["type"] == "select"
                        && (c["category"] == field || (c["category"].is_null() && c["id"] == field))
                });
            if let Some(c) = config.filter(|c| c["id"].is_string()) {
                self.config_ids
                    .insert(field, c["id"].as_str().unwrap().into());
                info[list] = json!(options(&c["options"], "value"));
                info[field] = c["currentValue"].clone();
            } else if self.config_ids.remove(field).is_some() || setup {
                info[list] = json!(options(&data[list][available], key));
                info[field] = data[list][current].clone();
            }
        }
        info
    }
}

fn output(update: &Value) -> Option<String> {
    if let Some(parts) = update["content"].as_array() {
        return Some(
            parts
                .iter()
                .filter_map(|p| match p["type"].as_str()? {
                    "content" => p["content"]["text"].as_str().map(str::to_owned),
                    "diff" => Some(format!(
                        "{}\n{}\n{}",
                        p["path"].as_str().unwrap_or_default(),
                        p["oldText"].as_str().unwrap_or_default(),
                        p["newText"].as_str().unwrap_or_default()
                    )),
                    "terminal" => p["terminalId"].as_str().map(str::to_owned),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n"),
        );
    }
    update
        .get("rawOutput")
        .map(|v| v.as_str().map_or_else(|| v.to_string(), str::to_owned))
}

fn tool_input(tool: &Value) -> Value {
    match &tool["rawInput"] {
        v if v.is_object() => v.clone(),
        Value::Null => {
            let mut input = json!({});
            if let Some(locations) = tool.get("locations") {
                input["locations"] = locations.clone();
            }
            if let Some(content) = output(tool) {
                input["content"] = content.into();
            }
            input
        }
        input => json!({"input":input}),
    }
}

impl Run {
    fn acp_complete(&self, inner: &mut Inner, mut item: Value) {
        item["ts"] = now().into();
        self.emit(inner, "item.completed", item);
    }

    pub(super) fn acp_flush(&self, inner: &mut Inner) {
        if let Some((kind, _)) = inner.acp.chunk.take() {
            let text = if kind == "assistant" {
                std::mem::take(&mut inner.state.partial)
            } else {
                std::mem::take(&mut inner.acp.text)
            };
            self.acp_complete(inner, json!({"kind":kind,"text":text,"truncated":false}));
        }
    }

    fn acp_update(&self, inner: &mut Inner, update: &Value) {
        let variant = update["sessionUpdate"].as_str().unwrap_or_default();
        let kind = match variant {
            "user_message_chunk" if inner.resuming && inner.state.status == "starting" => {
                Some("user")
            }
            "agent_message_chunk" => Some("assistant"),
            "agent_thought_chunk" => Some("thinking"),
            _ => None,
        };
        if let Some(kind) = kind {
            let Some(text) = update["content"]["text"]
                .as_str()
                .filter(|_| update["content"]["type"] == "text")
            else {
                return;
            };
            let id = update["messageId"].as_str().map(str::to_owned);
            if inner
                .acp
                .chunk
                .as_ref()
                .is_some_and(|(k, old)| *k != kind || old != &id)
            {
                self.acp_flush(inner);
            }
            inner.acp.chunk = Some((kind, id));
            if kind == "assistant" {
                self.emit(inner, "item.delta", json!({"text":text}));
            } else {
                inner.acp.text.push_str(text);
            }
            return;
        }
        match variant {
            "tool_call" | "tool_call_update" => {
                let Some(id) = update["toolCallId"].as_str() else {
                    return;
                };
                self.acp_flush(inner);
                if variant == "tool_call" {
                    self.acp_complete(inner, json!({"kind":"tool","id":id,"name":update["title"].as_str().unwrap_or("Tool"),"input":tool_input(update)}));
                }
                if let Some(text) = output(update) {
                    inner.acp.tool_output.insert(id.into(), text);
                }
                if matches!(update["status"].as_str(), Some("completed" | "failed")) {
                    let text = inner.acp.tool_output.remove(id).unwrap_or_default();
                    self.acp_complete(inner, json!({"kind":"result","toolId":id,"text":text,"error":update["status"]=="failed","truncated":false}));
                }
            }
            "plan" => {
                self.acp_flush(inner);
                for entry in update["entries"].as_array().into_iter().flatten() {
                    if let Some(text) = entry["content"].as_str() {
                        let status = entry["status"].as_str().unwrap_or("Plan");
                        self.acp_complete(
                            inner,
                            json!({"kind":"note","text":format!("{status} · {text}")}),
                        );
                    }
                }
            }
            "current_mode_update" => {
                self.emit(inner, "run.info", json!({"mode":update["currentModeId"]}));
            }
            "available_commands_update" => {
                let commands: Vec<_> = update["availableCommands"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|c| {
                        let name = c["name"].as_str()?;
                        let description = c["description"].as_str().unwrap_or_default();
                        let hint = c["input"]["hint"].as_str().map(|hint| json!({"hint":hint}));
                        Some(json!({"name":name, "description":description, "input":hint}))
                    })
                    .collect();
                self.emit(inner, "run.info", json!({"commands":commands}));
            }
            "config_option_update" => {
                let info = inner.acp.choices(update, false);
                self.emit(inner, "run.info", info);
            }
            _ => {}
        }
    }

    fn acp_failed(&self, inner: &mut Inner, error: &str) {
        self.emit(inner, "run.state", json!({"status":"failed","error":error}));
        inner.stdin = None;
        if let Some(pid) = inner.child_pid {
            super::signal_group(pid, libc::SIGKILL);
        }
    }

    pub(super) fn acp_message(&self, msg: Msg) {
        let mut inner = self.inner.lock().unwrap();
        match msg {
            Msg::Notification { method, params } if method == "session/update" => {
                let early_commands = inner.state.session.is_empty()
                    && inner.state.status == "starting"
                    && params["update"]["sessionUpdate"] == "available_commands_update";
                if params["sessionId"] == inner.state.session || early_commands {
                    self.acp_update(&mut inner, &params["update"]);
                }
            }
            Msg::Request { id, method, params } => {
                self.acp_request(&mut inner, &id, &method, &params);
            }
            Msg::Response { id, result, error } => {
                let purpose = id.as_u64().and_then(|id| inner.rpc.remove(&id));
                if let Some(purpose) = purpose {
                    let opened = matches!(purpose, Rpc::Thread) && error.is_none();
                    self.acp_response(&mut inner, purpose, &result, error);
                    if opened {
                        drop(inner);
                        crate::agent::save();
                    }
                }
            }
            Msg::Notification { .. } => {}
        }
    }

    fn acp_request(&self, inner: &mut Inner, id: &Value, method: &str, params: &Value) {
        let reply = if method != "session/request_permission" {
            json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not supported by Trame"}})
        } else if params["sessionId"] != inner.state.session || inner.state.status != "busy" {
            permission_reply(id, None)
        } else {
            let tool = &params["toolCall"];
            let (choices, labels) = permission_options(&params["options"]);
            let mut decisions: Vec<_> = choices.keys().cloned().collect();
            if !choices.contains_key("deny") {
                decisions.push("deny".into());
            }
            let key = id.to_string();
            let card = json!({
                "kind":"permission", "requestId":key, "tool":tool["title"].as_str().unwrap_or("Tool"),
                "toolUseId":tool["toolCallId"], "input":tool_input(tool),
                "decisions":decisions, "decisionLabels":labels,
            });
            inner
                .pending
                .insert(key, json!({"rpcId":id,"options":choices}));
            self.emit(inner, "interaction.requested", card);
            return;
        };
        if enqueue(inner, &reply).is_err() {
            self.acp_failed(inner, "could not reply to the ACP agent");
        }
    }

    fn acp_response(&self, inner: &mut Inner, purpose: Rpc, result: &Value, error: Option<String>) {
        match purpose {
            Rpc::Initialize => {
                let load = result["agentCapabilities"]["loadSession"] == true;
                inner.state.can_load = error.is_none().then_some(load);
                let problem = error.as_deref().or_else(|| {
                    if result["protocolVersion"] != 1 {
                        Some("unsupported ACP protocol version")
                    } else if inner.resuming && !load {
                        Some("the agent cannot reload this session")
                    } else {
                        None
                    }
                });
                if let Some(e) = problem {
                    self.emit(inner, "run.info", json!({}));
                    return self.acp_failed(inner, e);
                }
                let mut params = json!({"cwd":self.cwd,"mcpServers":[]});
                let method = if inner.resuming {
                    params["sessionId"] = inner.state.session.clone().into();
                    "session/load"
                } else {
                    "session/new"
                };
                if send_request(inner, Rpc::Thread, method, params).is_err() {
                    self.acp_failed(inner, "could not open ACP session");
                }
            }
            Rpc::Thread => {
                if let Some(e) = error {
                    return self.acp_failed(inner, &e);
                }
                let mut info = inner.acp.choices(result, true);
                if !inner.resuming {
                    let Some(session) = result["sessionId"].as_str().filter(|s| valid_session(s))
                    else {
                        return self.acp_failed(inner, "agent returned an invalid session ID");
                    };
                    info["sessionId"] = session.into();
                }
                inner.acp.previous = None;
                self.acp_flush(inner);
                self.emit(inner, "run.info", info);
                self.emit(inner, "run.state", json!({"status":"ready"}));
                self.pump(inner);
            }
            Rpc::Turn => {
                self.acp_flush(inner);
                inner.acp.tool_output.clear();
                let reason = result["stopReason"].as_str().unwrap_or("rejected");
                let outcome = match reason {
                    "end_turn" if error.is_none() => "success",
                    "cancelled" => "interrupted",
                    _ => "error",
                };
                if outcome == "error" {
                    let text = error.unwrap_or_else(|| format!("Turn ended: {reason}"));
                    self.acp_complete(inner, json!({"kind":"note","text":text}));
                }
                for (key, _) in std::mem::take(&mut inner.pending) {
                    self.emit(inner, "interaction.cancelled", json!({"requestId":key}));
                }
                self.emit(
                    inner,
                    "turn.finished",
                    json!({"outcome":outcome,"subtype":reason}),
                );
                self.pump(inner);
            }
            Rpc::Choice(field, value) => {
                if let Some(e) = error {
                    self.acp_complete(
                        inner,
                        json!({"kind":"note","text":format!("Could not change {field}: {e}")}),
                    );
                } else {
                    let mut info = json!({field:value});
                    if result["configOptions"].is_array() {
                        info = inner.acp.choices(result, false);
                    }
                    self.emit(inner, "run.info", info);
                }
            }
            _ => {}
        }
    }

    pub(super) fn acp_choice(&self, field: &'static str, value: &str) -> Reply {
        let mut inner = self.inner.lock().unwrap();
        let choices = if field == "mode" {
            &inner.state.modes
        } else {
            &inner.state.models
        };
        if !choices.iter().any(|c| c["value"] == value) {
            return Err("choice was not advertised");
        }
        let (method, params) = if let Some(id) = inner.acp.config_ids.get(field) {
            (
                "session/set_config_option",
                json!({"sessionId":inner.state.session,"configId":id,"value":value}),
            )
        } else if field == "mode" {
            (
                "session/set_mode",
                json!({"sessionId":inner.state.session,"modeId":value}),
            )
        } else {
            (
                "session/set_model",
                json!({"sessionId":inner.state.session,"modelId":value}),
            )
        };
        send_request(&mut inner, Rpc::Choice(field, value.into()), method, params)
    }

    pub(super) fn acp_answer(&self, key: &str, decision: &Value) -> Reply {
        let mut inner = self.inner.lock().unwrap();
        let request = inner.pending.get(key).ok_or("no such request")?;
        let decision = decision.as_str().ok_or("unknown decision")?;
        let option = request["options"][decision].as_str();
        if option.is_none() && decision != "deny" {
            return Err("decision was not offered");
        }
        enqueue(&inner, &permission_reply(&request["rpcId"], option))?;
        inner.pending.remove(key);
        self.emit(
            &mut inner,
            "interaction.resolved",
            json!({"requestId":key,"decision":decision}),
        );
        Ok(())
    }

    pub(super) fn acp_interrupt(
        &self,
        inner: &mut Inner,
        permit: tokio::sync::mpsc::Permit<'_, String>,
    ) {
        let cancel = json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":inner.state.session}});
        let lines = std::iter::once(cancel.to_string())
            .chain(
                inner
                    .pending
                    .values()
                    .map(|p| permission_reply(&p["rpcId"], None).to_string()),
            )
            .collect::<Vec<_>>()
            .join("\n");
        permit.send(lines);
        for (key, _) in std::mem::take(&mut inner.pending) {
            self.emit(inner, "interaction.cancelled", json!({"requestId":key}));
        }
    }
}

pub(super) fn valid_session(id: &str) -> bool {
    !id.is_empty() && id.len() <= 4096 && !id.chars().any(char::is_control)
}

fn enqueue(inner: &Inner, msg: &Value) -> Reply {
    inner
        .stdin
        .as_ref()
        .ok_or("not running")?
        .try_send(msg.to_string())
        .map_err(|_| "input queue full")
}

fn send_request(inner: &mut Inner, purpose: Rpc, method: &str, params: Value) -> Reply {
    inner.rpc_next += 1;
    enqueue(inner, &request(inner.rpc_next, method, params))?;
    inner.rpc.insert(inner.rpc_next, purpose);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::{claude::Launch, run::Provider};

    #[test]
    fn permission_keeps_scope_and_opaque_ids() {
        let options = json!([
            {"kind":"reject_always","name":"Never allow","optionId":"remember"},
            {"kind":"allow_always","name":"Allow in this project","optionId":"workspace"}
        ]);
        let (ids, labels) = permission_options(&options);
        assert_eq!(
            json!(ids),
            json!({"deny":"remember","allowSession":"workspace"})
        );
        assert_eq!(labels["allowSession"], "Allow in this project");

        let mut both = options;
        both.as_array_mut()
            .unwrap()
            .push(json!({"kind":"reject_once","optionId":"just-once"}));
        assert_eq!(permission_options(&both).0["deny"], "just-once");
    }

    #[test]
    fn what_trame_sends_follows_the_acp_schema() {
        use agent_client_protocol_schema::v1::{
            ClientNotification, ClientRequest, RequestPermissionResponse,
        };
        let run = Run::new(
            "test".into(),
            "/tmp".into(),
            Provider::Acp(&ACP_PRESETS[0]),
            None,
            Launch::default(),
            None,
            vec![],
        );
        let (tx, mut rx) = tokio::sync::mpsc::channel(16);
        let mut inner = run.inner.lock().unwrap();
        inner.stdin = Some(tx.clone());
        tx.try_send(initialize(1).to_string()).unwrap();
        let ready = json!({"protocolVersion":1,"agentCapabilities":{}});
        run.acp_response(&mut inner, Rpc::Initialize, &ready, None);
        let session = json!({"sessionId":"s1","modes":{"currentModeId":"ask","availableModes":[
            {"id":"ask","name":"Ask"},{"id":"code","name":"Code"}]}});
        run.acp_response(&mut inner, Rpc::Thread, &session, None);
        run.send_prompt(&mut inner, "hi", Some("a hook")).unwrap();
        run.acp_interrupt(&mut inner, tx.try_reserve().unwrap());
        drop(inner);
        run.acp_choice("mode", "code").unwrap();
        for option in [Some("allow-1"), None] {
            tx.try_send(permission_reply(&json!(7), option).to_string())
                .unwrap();
        }

        let mut methods = Vec::new();
        while let Ok(lines) = rx.try_recv() {
            for msg in lines
                .lines()
                .map(|l| serde_json::from_str::<Value>(l).unwrap())
            {
                let Some(method) = msg["method"].as_str() else {
                    serde_json::from_value::<RequestPermissionResponse>(msg["result"].clone())
                        .unwrap_or_else(|e| panic!("{msg}: {e}"));
                    continue;
                };
                let parsed = if msg.get("id").is_some() {
                    ClientRequest::from_method_and_params(method, &msg["params"]).map(drop)
                } else {
                    ClientNotification::from_method_and_params(method, &msg["params"]).map(drop)
                };
                parsed.unwrap_or_else(|e| panic!("{msg}: {e}"));
                methods.push(method.to_owned());
            }
        }
        assert_eq!(
            methods,
            [
                "initialize",
                "session/new",
                "session/prompt",
                "session/cancel",
                "session/set_mode"
            ]
        );
    }

    #[test]
    fn streamed_thought_and_tool_output_keep_their_order_across_updates() {
        let run = Run::new(
            "test".into(),
            std::path::PathBuf::new(),
            Provider::Acp(&ACP_PRESETS[0]),
            Some("session".into()),
            Launch::default(),
            None,
            vec![],
        );
        let mut inner = run.inner.lock().unwrap();
        for update in [
            json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Checking"}}),
            json!({"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"Look "}}),
            json!({"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"closer"}}),
            json!({"sessionUpdate":"tool_call","toolCallId":"a","title":"Read","status":"pending"}),
            json!({"sessionUpdate":"tool_call_update","toolCallId":"a","content":[{"type":"content","content":{"type":"text","text":"unavailable"}}]}),
            json!({"sessionUpdate":"tool_call_update","toolCallId":"a","status":"failed"}),
        ] {
            run.acp_update(&mut inner, &update);
        }
        let items = &inner.state.items;
        assert_eq!(items.len(), 4);
        assert_eq!(
            (&items[0]["kind"], &items[0]["text"]),
            (&json!("assistant"), &json!("Checking"))
        );
        assert_eq!(
            (&items[1]["kind"], &items[1]["text"]),
            (&json!("thinking"), &json!("Look closer"))
        );
        assert_eq!(items[2]["id"], items[3]["toolId"]);
        assert_eq!(
            (&items[3]["text"], &items[3]["error"]),
            (&json!("unavailable"), &json!(true))
        );
    }
}
