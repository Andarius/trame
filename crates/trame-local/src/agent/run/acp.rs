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
        label: "Gemini",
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

/// A `session/prompt` with `prompt`, the images it carries, then its text, when there is some.
pub(super) fn prompt(id: u64, session: &str, text: &str, mut prompt: Vec<Value>) -> Value {
    if !text.is_empty() {
        prompt.push(json!({"type":"text","text":text}));
    }
    let mut params = json!({"sessionId":session});
    params["prompt"] = prompt.into();
    request(id, "session/prompt", params)
}

pub(super) fn image(kind: &str, data: &str) -> Value {
    json!({"type":"image","mimeType":kind,"data":data})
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
    pub(super) desired_mode: Option<String>,
    pub(super) desired_model: Option<String>,
    pub(super) desired_effort: Option<String>,
    /// the levels of the agent's `thought_level` selector, its effort
    efforts: Vec<Value>,
    /// Fallback bot instructions for ACP servers without native systemPrompt.append.
    pub(super) pending_instructions: Option<String>,
    /// the agent says it takes images
    pub(super) images: bool,
    chunk: Option<(&'static str, Option<String>)>,
    text: String,
    /// images in the user message being replayed
    replayed: usize,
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
        // the effort is a selector of its own; the pickers read it off each model
        if data["configOptions"].is_array() || setup {
            let level = data["configOptions"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|c| {
                    c["type"] == "select" && c["category"] == "thought_level" && c["id"].is_string()
                });
            self.config_ids.remove("effort");
            self.efforts.clear();
            if let Some(c) = level {
                self.config_ids
                    .insert("effort", c["id"].as_str().unwrap().into());
                self.efforts = options(&c["options"], "value")
                    .into_iter()
                    .map(|o| o["value"].clone())
                    .collect();
                info["effort"] = c["currentValue"].clone();
            }
        }
        for model in info["models"].as_array_mut().into_iter().flatten() {
            model["efforts"] = json!(self.efforts);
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
            let mut item = json!({"kind":kind,"text":text,"truncated":false});
            let images = std::mem::take(&mut inner.acp.replayed);
            if images > 0 {
                item["images"] = images.into();
            }
            self.acp_complete(inner, item);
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
            let content = &update["content"];
            let text = match content["type"].as_str() {
                Some("text") => content["text"].as_str(),
                Some("image") if kind == "user" => Some(""),
                _ => None,
            };
            let Some(text) = text else {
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
                inner.acp.replayed += usize::from(content["type"] == "image");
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
                inner.acp.images =
                    result["agentCapabilities"]["promptCapabilities"]["image"] == true;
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
                    if let Some(text) = inner
                        .state
                        .instructions
                        .as_deref()
                        .filter(|s| !s.trim().is_empty())
                    {
                        if result["agentCapabilities"]["_meta"]["antigravity"]["systemPrompt"]["append"]
                            == true
                        {
                            params["_meta"] =
                                json!({"antigravity":{"systemPrompt":{"append":text}}});
                        } else {
                            inner.acp.pending_instructions = Some(text.to_owned());
                        }
                    }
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
                let desired_mode = inner.acp.desired_mode.take();
                let desired_model = inner.acp.desired_model.take();
                let desired_effort = inner.acp.desired_effort.take();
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
                for (field, desired, current) in [
                    ("mode", desired_mode, inner.state.mode.clone()),
                    ("model", desired_model, inner.state.model.clone()),
                    ("effort", desired_effort, inner.state.effort.clone()),
                ] {
                    if let Some(value) = desired.filter(|v| current.as_deref() != Some(v.as_str()))
                    {
                        let _ = send_acp_choice(inner, field, &value);
                    }
                }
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
        send_acp_choice(&mut inner, field, value)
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

    pub(super) fn acp_interrupt(&self, inner: &mut Inner) -> Reply {
        let stdin = inner.stdin.clone().ok_or("not running")?;
        // the cancel and the answers it owes, all or none
        let permits = stdin
            .try_reserve_many(1 + inner.pending.len())
            .map_err(|_| "input queue full")?;
        let cancel = json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":inner.state.session}});
        let answers = inner
            .pending
            .values()
            .map(|p| permission_reply(&p["rpcId"], None));
        for (permit, line) in permits.zip(std::iter::once(cancel).chain(answers)) {
            permit.send(line);
        }
        for (key, _) in std::mem::take(&mut inner.pending) {
            self.emit(inner, "interaction.cancelled", json!({"requestId":key}));
        }
        Ok(())
    }
}

fn send_acp_choice(inner: &mut Inner, field: &'static str, value: &str) -> Reply {
    let advertised = match field {
        "mode" => inner.state.modes.iter().any(|c| c["value"] == value),
        "model" => inner.state.models.iter().any(|c| c["value"] == value),
        _ => inner.acp.efforts.iter().any(|e| e == value),
    };
    if field == "effort" && !inner.acp.config_ids.contains_key(field) {
        return Err("no effort control");
    }
    if !advertised {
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
    send_request(inner, Rpc::Choice(field, value.into()), method, params)
}

pub(super) fn valid_session(id: &str) -> bool {
    !id.is_empty() && id.len() <= 4096 && !id.chars().any(char::is_control)
}

fn enqueue(inner: &Inner, msg: &Value) -> Reply {
    inner
        .stdin
        .as_ref()
        .ok_or("not running")?
        .try_send(msg.clone())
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
