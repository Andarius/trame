use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::Path,
};

use super::transcript::{Source, agy_user_raw, codex_said, harness_note};

/// Bytes read per page when paging back; doubled while one line is longer.
const PAGE: u64 = 1 << 20;
const TEXT_CAP: usize = 64 << 10;
const RESULT_CAP: usize = 8 << 10;
const INPUT_CAP: usize = 16 << 10;

/// A window of a transcript's history: `items` read from whole lines in `[start, end)`.
pub struct Page {
    pub items: Vec<Value>,
    pub start: u64,
    pub end: u64,
    pub reset: bool,
}

impl Page {
    pub fn to_json(&self) -> Value {
        let mut page = json!({"items": self.items, "start": self.start, "end": self.end, "more": self.start > 0});
        if self.reset {
            page["reset"] = true.into();
        }
        page
    }
}

/// The page ending at byte `before` (or the end of the file), reaching back about one page of whole lines.
pub fn before(path: &Path, before: Option<u64>, source: Source) -> std::io::Result<Page> {
    let mut file = File::open(path)?;
    let size = file.metadata()?.len();
    // a partial last line is still being written: stop at the last newline
    let tail = last_newline(&mut file, size)?;
    let end = before.unwrap_or(tail).min(tail);
    page_before(&mut file, end, tail, source)
}

fn page_before(file: &mut File, end: u64, tail: u64, source: Source) -> std::io::Result<Page> {
    let (start, bytes) = window_before(file, 0, end)?;
    let items = match source {
        Source::Codex => items(&bytes, codex_items),
        Source::Agy => items(&bytes, agy_items),
        Source::Claude => {
            let mut lineage = Lineage::default();
            // Older pages use the current tip so rewound branches stay out of every page.
            visit_links(file, end, tail, |link| {
                lineage.includes(link);
                !lineage.found_tip || lineage.parent.is_some()
            })?;
            lineage.items(&bytes)
        }
    };
    Ok(Page {
        items,
        start,
        end,
        reset: false,
    })
}

fn window_before(file: &mut File, floor: u64, end: u64) -> std::io::Result<(u64, Vec<u8>)> {
    let mut want = PAGE;
    loop {
        let start = end.saturating_sub(want).max(floor);
        let mut bytes = read_range(file, start, end)?;
        // the window starts mid-line: drop that fragment, unless it is all there is
        let skip = if start == floor {
            0
        } else {
            match bytes.iter().position(|&b| b == b'\n') {
                Some(i) if i + 1 < bytes.len() => i + 1,
                _ => {
                    want *= 2;
                    continue;
                }
            }
        };
        drop(bytes.drain(..skip));
        return Ok((start + skip as u64, bytes));
    }
}

/// Every whole line appended since byte `after`, for following a live session.
pub fn after(path: &Path, after: u64, source: Source) -> std::io::Result<Page> {
    let mut file = File::open(path)?;
    let size = file.metadata()?.len();
    let end = last_newline(&mut file, size)?;
    if after > end {
        let mut page = page_before(&mut file, end, end, source)?;
        page.reset = true;
        return Ok(page);
    }
    let bytes = read_range(&mut file, after, end)?;
    let items = match source {
        Source::Codex => items(&bytes, codex_items),
        Source::Agy => items(&bytes, agy_items),
        Source::Claude => {
            let mut lineage = Lineage::default();
            let items = lineage.items(&bytes);
            if lineage.found_tip {
                let mut previous = None;
                visit_links(&mut file, 0, after, |link| {
                    previous = link.uuid;
                    false
                })?;
                if previous.is_some() && previous != lineage.parent {
                    let mut page = page_before(&mut file, end, end, source)?;
                    page.reset = true;
                    return Ok(page);
                }
            }
            items
        }
    };
    Ok(Page {
        items,
        start: after,
        end,
        reset: false,
    })
}

fn read_range(file: &mut File, start: u64, end: u64) -> std::io::Result<Vec<u8>> {
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::new();
    file.take(end - start).read_to_end(&mut bytes)?;
    Ok(bytes)
}

/// The offset just past the file's last newline.
fn last_newline(file: &mut File, size: u64) -> std::io::Result<u64> {
    let mut end = size;
    while end > 0 {
        let start = end.saturating_sub(64 << 10);
        let bytes = read_range(file, start, end)?;
        if let Some(i) = bytes.iter().rposition(|&b| b == b'\n') {
            return Ok(start + i as u64 + 1);
        }
        end = start;
    }
    Ok(0)
}

fn items(bytes: &[u8], parse: fn(&Value) -> Vec<Value>) -> Vec<Value> {
    String::from_utf8_lossy(bytes)
        .split('\n')
        .filter_map(|line| serde_json::from_str(line).ok())
        .flat_map(|event| parse(&event))
        .collect()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClaudeLink {
    uuid: Option<String>,
    parent_uuid: Option<String>,
    logical_parent_uuid: Option<String>,
    compact_metadata: Option<CompactMetadata>,
    subtype: Option<String>,
    #[serde(default)]
    is_sidechain: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompactMetadata {
    preserved_segment: Option<PreservedSegment>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PreservedSegment {
    tail_uuid: Option<String>,
}

#[derive(Default)]
struct Lineage {
    found_tip: bool,
    parent: Option<String>,
}

impl Lineage {
    fn includes(&mut self, link: ClaudeLink) -> bool {
        if link.is_sidechain {
            return false;
        }
        let Some(id) = &link.uuid else {
            return true; // older transcripts can omit message IDs
        };
        if self.found_tip && self.parent.as_ref() != Some(id) {
            return false;
        }
        self.found_tip = true;
        self.parent = if link.subtype.as_deref() == Some("compact_boundary") {
            link.compact_metadata
                .and_then(|meta| meta.preserved_segment)
                .and_then(|segment| segment.tail_uuid)
                .or(link.logical_parent_uuid)
                .or(link.parent_uuid)
        } else {
            link.parent_uuid
        };
        true
    }

    fn items(&mut self, bytes: &[u8]) -> Vec<Value> {
        let mut items = Vec::new();
        for line in String::from_utf8_lossy(bytes).rsplit('\n') {
            let Ok(link) = serde_json::from_str::<ClaudeLink>(line) else {
                continue;
            };
            if self.includes(link)
                && let Ok(event) = serde_json::from_str(line)
            {
                items.extend(claude_items(&event).into_iter().rev());
            }
        }
        items.reverse();
        items
    }
}

fn visit_links(
    file: &mut File,
    floor: u64,
    mut end: u64,
    mut visit: impl FnMut(ClaudeLink) -> bool,
) -> std::io::Result<()> {
    while end > floor {
        let (start, bytes) = window_before(file, floor, end)?;
        for line in String::from_utf8_lossy(&bytes).rsplit('\n') {
            if let Ok(link) = serde_json::from_str::<ClaudeLink>(line)
                && link.uuid.is_some()
                && !link.is_sidechain
                && !visit(link)
            {
                return Ok(());
            }
        }
        end = start;
    }
    Ok(())
}

fn cap(text: &str, max: usize) -> (String, bool) {
    if text.len() <= max {
        return (text.to_owned(), false);
    }
    let mut cut = max;
    while !text.is_char_boundary(cut) {
        cut -= 1;
    }
    (text[..cut].to_owned(), true)
}

fn item(kind: &str, event: &Value, fields: Value) -> Value {
    let mut out = Map::new();
    out.insert("kind".into(), kind.into());
    if let Some(ts) = event["timestamp"]
        .as_str()
        .or_else(|| event["created_at"].as_str())
    {
        out.insert("ts".into(), ts.into());
    }
    if let Value::Object(fields) = fields {
        out.extend(fields);
    }
    Value::Object(out)
}

fn text_item(kind: &str, event: &Value, text: &str) -> Option<Value> {
    let text = text.trim();
    if text.is_empty() {
        return None;
    }
    let (text, cut) = cap(text, TEXT_CAP);
    Some(item(kind, event, json!({"text": text, "truncated": cut})))
}

/// A user turn: injected context and command echoes are dropped, harness messages become notes.
fn user_item(event: &Value, text: &str, images: usize) -> Option<Value> {
    let trimmed = text.trim_start();
    // beside images the text is the user's, and markup or a paste may start it
    let injected = if images > 0 {
        trimmed.starts_with("<system-reminder") || trimmed.starts_with("<command-")
    } else {
        trimmed.starts_with('<')
    };
    if injected || trimmed.starts_with("Caveat:") {
        return None;
    }
    // a skill's instructions arrive as a user message: show which skill, not its text
    if let Some(dir) = trimmed.strip_prefix("Base directory for this skill:") {
        let name = dir
            .lines()
            .next()
            .unwrap_or_default()
            .trim()
            .trim_end_matches('/')
            .rsplit('/')
            .next()
            .unwrap_or_default();
        return Some(item(
            "note",
            event,
            json!({"text": format!("skill: {name}")}),
        ));
    }
    if trimmed.starts_with("[Request interrupted") {
        return Some(item("note", event, json!({"text": "interrupted"})));
    }
    match harness_note(text) {
        Some(note) => Some(item("note", event, json!({"text": note}))),
        None => text_item("user", event, text),
    }
}

/// Tells the user's message among `items` how many images it had: one with images only has an empty text.
fn with_images(event: &Value, mut items: Vec<Value>, images: usize) -> Vec<Value> {
    if images > 0 {
        if !items.iter().any(|i| i["kind"] == "user") {
            items.push(item("user", event, json!({"text":"","truncated":false})));
        }
        if let Some(user) = items.iter_mut().find(|i| i["kind"] == "user") {
            user["images"] = images.into();
        }
    }
    items
}

/// Tool input with long strings cut, so a big `Write` does not ship megabytes.
fn capped_input(input: &Value) -> Value {
    match input {
        Value::String(s) => {
            let (s, _) = cap(s, INPUT_CAP);
            Value::String(s)
        }
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| (k.clone(), capped_input(v)))
                .collect(),
        ),
        Value::Array(list) => Value::Array(list.iter().map(capped_input).collect()),
        other => other.clone(),
    }
}

fn result_item(event: &Value, id: &str, output: &str, error: bool) -> Value {
    let (text, cut) = cap(output, RESULT_CAP);
    item(
        "result",
        event,
        json!({"toolId": id, "text": text, "error": error, "truncated": cut}),
    )
}

/// Text parts of a content value that is either a string or a list of typed blocks.
fn content_text(content: &Value, kinds: &[&str]) -> String {
    if let Some(s) = content.as_str() {
        return s.to_owned();
    }
    content
        .as_array()
        .map(|parts| {
            parts
                .iter()
                .filter(|p| p["type"].as_str().is_some_and(|t| kinds.contains(&t)))
                .filter_map(|p| p["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default()
}

pub(crate) fn claude_items(event: &Value) -> Vec<Value> {
    // subagent turns are folded into their Agent tool call
    if event["isSidechain"] == true || event["isMeta"] == true || event["isCompactSummary"] == true
    {
        return Vec::new();
    }
    let content = &event["message"]["content"];
    match event["type"].as_str() {
        Some("system") if event["subtype"] == "compact_boundary" => vec![compaction_item(event)],
        Some("user") => {
            // the stream's `isMeta`: Claude's own words, of which only the notes are shown
            let own = |i: &Value| event["isSynthetic"] != true || i["kind"] != "user";
            if let Some(text) = content.as_str() {
                return user_item(event, text, 0).filter(own).into_iter().collect();
            }
            let Some(parts) = content.as_array() else {
                return Vec::new();
            };
            let count = |kind: &str| parts.iter().filter(|p| p["type"] == kind).count();
            // one beside a tool's result is that tool's
            let images = if event["isSynthetic"] == true || count("tool_result") > 0 {
                0
            } else {
                count("image")
            };
            let items = parts
                .iter()
                .filter_map(|p| match p["type"].as_str() {
                    Some("text") => user_item(event, p["text"].as_str()?, images).filter(own),
                    Some("tool_result") => Some(result_item(
                        event,
                        p["tool_use_id"].as_str().unwrap_or_default(),
                        &content_text(&p["content"], &["text"]),
                        p["is_error"] == true,
                    )),
                    _ => None,
                })
                .collect();
            with_images(event, items, images)
        }
        Some("assistant") => content
            .as_array()
            .map(|parts| {
                parts
                    .iter()
                    .filter_map(|p| match p["type"].as_str() {
                        Some("text") => text_item("assistant", event, p["text"].as_str()?),
                        Some("thinking") => text_item("thinking", event, p["thinking"].as_str()?),
                        Some("tool_use") => Some(item(
                            "tool",
                            event,
                            json!({"id": p["id"], "name": p["name"], "input": capped_input(&p["input"])}),
                        )),
                        _ => None,
                    })
                    .collect()
            })
            .unwrap_or_default(),
        _ => Vec::new(),
    }
}

fn codex_items(event: &Value) -> Vec<Value> {
    if event["type"] == "compacted" {
        return vec![compaction_item(event)];
    }
    if event["type"] != "response_item" {
        return Vec::new();
    }
    let p = &event["payload"];
    let one = |v: Option<Value>| v.into_iter().collect();
    match (p["type"].as_str(), p["role"].as_str()) {
        (Some("message"), Some("user")) => {
            let (text, images) = codex_said(&p["content"]);
            // AGENTS.md and environment context arrive as user messages
            if images == 0 && text.trim_start().starts_with('#') {
                return Vec::new();
            }
            with_images(event, one(user_item(event, &text, images)), images)
        }
        (Some("message"), Some("assistant")) => one(text_item(
            "assistant",
            event,
            &content_text(&p["content"], &["output_text"]),
        )),
        (Some("reasoning"), _) => one(text_item(
            "thinking",
            event,
            &content_text(&p["summary"], &["summary_text"]),
        )),
        (Some("function_call"), _) => {
            let args = p["arguments"].as_str().unwrap_or_default();
            let input = serde_json::from_str(args).unwrap_or_else(|_| json!({"input": args}));
            one(Some(item(
                "tool",
                event,
                json!({"id": p["call_id"], "name": p["name"], "input": capped_input(&input)}),
            )))
        }
        (Some("custom_tool_call"), _) => one(Some(item(
            "tool",
            event,
            json!({"id": p["call_id"], "name": p["name"], "input": capped_input(&json!({"input": p["input"]}))}),
        ))),
        (Some("function_call_output" | "custom_tool_call_output"), _) => {
            let output = &p["output"];
            let text = match output.as_str() {
                // structured outputs are a JSON list of text blocks
                Some(s) => serde_json::from_str::<Value>(s)
                    .ok()
                    .filter(Value::is_array)
                    .map_or_else(
                        || s.to_owned(),
                        |v| content_text(&v, &["input_text", "output_text", "text"]),
                    ),
                None => content_text(output, &["input_text", "output_text", "text"]),
            };
            one(Some(result_item(
                event,
                p["call_id"].as_str().unwrap_or_default(),
                &text,
                false,
            )))
        }
        _ => Vec::new(),
    }
}

fn agy_unwrap_args(args: &Value) -> Value {
    match args {
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| {
                    let val = v
                        .as_str()
                        .and_then(|s| serde_json::from_str::<Value>(s).ok())
                        .unwrap_or_else(|| v.clone());
                    (k.clone(), val)
                })
                .collect(),
        ),
        other => other.clone(),
    }
}

fn agy_items(event: &Value) -> Vec<Value> {
    if event["status"] == "CANCELED" {
        return vec![item("note", event, json!({"text": "interrupted"}))];
    }
    match event["type"].as_str() {
        Some("USER_INPUT") => {
            let image = |m: &&Value| {
                m["mime_type"]
                    .as_str()
                    .is_some_and(|t| t.starts_with("image/"))
            };
            let media = event["media"].as_array().into_iter().flatten();
            let images = media.filter(image).count();
            let said = agy_user_raw(event).and_then(|t| user_item(event, &t, images));
            with_images(event, said.into_iter().collect(), images)
        }
        Some("PLANNER_RESPONSE") => {
            let mut out = Vec::new();
            if let Some(thinking) = event["thinking"].as_str() {
                if let Some(t) = text_item("thinking", event, thinking) {
                    out.push(t);
                }
            }
            if let Some(calls) = event["tool_calls"].as_array() {
                let step = event["step_index"].as_u64().unwrap_or(0);
                for (i, tc) in calls.iter().enumerate() {
                    if let Some(name) = tc["name"].as_str() {
                        let input = capped_input(&agy_unwrap_args(&tc["args"]));
                        out.push(item(
                            "tool",
                            event,
                            json!({"id": format!("{step}-{i}"), "name": name, "input": input}),
                        ));
                    }
                }
            }
            if let Some(content) = event["content"].as_str() {
                if let Some(t) = text_item("assistant", event, content) {
                    out.push(t);
                }
            }
            out
        }
        _ => Vec::new(),
    }
}

fn compaction_item(event: &Value) -> Value {
    item("compaction", event, Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn user_turns_keep_prompts_and_images_and_name_injected_skills() {
        type Parse = fn(&Value) -> Vec<Value>;
        let claude = |content: Value| json!({"type":"user","message":{"content":content}});
        let codex = |content: Value| json!({"type":"response_item","payload":{"type":"message","role":"user","content":content}});
        let agy = |said: &str, media: Value| json!({"type":"USER_INPUT","media":media,"content":format!("<USER_REQUEST>\n{said}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nuploaded\n</ADDITIONAL_METADATA>")});
        let marked = |mut event: Value, mark: &str| {
            event[mark] = true.into();
            event
        };
        let text = |t: &str| json!({"type":"text","text":t});
        let image = json!({"type":"image","source":{"type":"base64","media_type":"image/png","data":"BYTES"}});
        let typed = |t: &str| json!({"type":"input_text","text":t});
        let url = json!({"type":"input_image","image_url":"data:image/png;base64,BYTES"});
        let file = typed("<image name=[Image #1] path=\"/r/a.png\">");
        let end = typed("</image>");
        let png = json!({"mime_type":"image/png","uri":"/r/BYTES.png"});
        let user = |text: &str, images: usize| {
            let mut item = json!({"kind":"user","text":text,"truncated":false});
            if images > 0 {
                item["images"] = images.into();
            }
            json!([item])
        };
        let note = |text: &str| json!([{"kind":"note","text":text}]);
        let skill = "Base directory for this skill: /home/u/.claude/skills/trame-track\n\n# Track";
        let size = "[Image: original 4000x3000, displayed at 2212x1659.]";
        let result = json!({"type":"tool_result","tool_use_id":"t1","content":[image]});
        for (parse, event, want) in [
            (
                claude_items as Parse,
                claude(json!("fix the cart")),
                user("fix the cart", 0),
            ),
            (
                claude_items,
                claude(json!(skill)),
                note("skill: trame-track"),
            ),
            (
                claude_items,
                claude(json!("<command-name>/clear</command-name>")),
                json!([]),
            ),
            (
                claude_items,
                claude(json!([image, image, text("look")])),
                user("look", 2),
            ),
            (claude_items, claude(json!([image])), user("", 1)),
            (
                claude_items,
                claude(json!([text("<div> is red"), image])),
                user("<div> is red", 1),
            ),
            (
                claude_items,
                claude(json!([image, text("<system-reminder>x</system-reminder>")])),
                user("", 1),
            ),
            // Claude's own: a picture it read, the pages of a PDF, what it is told of them
            (
                claude_items,
                claude(json!([result, image])),
                json!([{"kind":"result","toolId":"t1","text":"","error":false,"truncated":false}]),
            ),
            (
                claude_items,
                marked(claude(json!([image, text(size)])), "isMeta"),
                json!([]),
            ),
            (
                claude_items,
                marked(claude(json!([image, text(size)])), "isSynthetic"),
                json!([]),
            ),
            (
                claude_items,
                marked(claude(json!([text(skill)])), "isSynthetic"),
                note("skill: trame-track"),
            ),
            (
                codex_items,
                codex(json!([url, url, typed("look")])),
                user("look", 2),
            ),
            (codex_items, codex(json!([url])), user("", 1)),
            (
                codex_items,
                codex(json!([file, url, end, typed("# look")])),
                user("# look", 1),
            ),
            (codex_items, codex(json!([file, url, end])), user("", 1)),
            (
                codex_items,
                codex(json!([url, typed("<image> or </image>?")])),
                user("<image> or </image>?", 1),
            ),
            (
                codex_items,
                codex(json!([typed("what is <image>")])),
                user("what is <image>", 0),
            ),
            (
                codex_items,
                codex(json!([
                    typed("# AGENTS.md"),
                    typed("<environment_context>")
                ])),
                json!([]),
            ),
            (
                agy_items,
                agy("look", json!([png, {"mime_type":"audio/wav"}])),
                user("look", 1),
            ),
            (agy_items, agy("", json!([png, png])), user("", 2)),
        ] {
            assert_eq!(Value::Array(parse(&event)), want, "{event}");
        }
    }
}
