// What Trame and a plugin process agree on; both compile it, `PROTOCOL` guards builds of different ages.
use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::io::{ErrorKind, Read, Write as _};

/// Bumped when an older Trame or an older plugin would misread the other side.
pub const PROTOCOL: u32 = 1;

/// Environment of a plugin process; its listener is stdin.
pub const ENV_HOST: &str = "TRAME_PLUGIN_HOST";
pub const ENV_ROOT: &str = "TRAME_PLUGIN_ROOT";
pub const ENV_ORIGIN: &str = "TRAME_PLUGIN_ORIGIN";
pub const ENV_SETTINGS: &str = "TRAME_PLUGIN_SETTINGS";

/// Path prefix of the trait's own calls; every other path is the plugin's route, unchanged.
pub const CONTROL: &str = "/_trame/";

/// An id is a folder name and a URL segment: lowercase letters, digits and `-`. `/api/plugins/web` is Trame's.
pub fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && !id.starts_with('-')
        && id != "web"
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// A plugin's `plugin.json`, printed by `<plugin> --manifest`: what Trame needs without running it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub protocol: u32,
    pub id: String,
    pub label: String,
    pub glyph: String,
    pub description: String,
    /// Semver and GitHub `owner/name`, for the update check.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<(String, String)>,
    /// `(block type, icon)`, see `Plugin::page_icon`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_icon: Option<(String, String)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card_faces: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub commands: Vec<Command>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Command {
    pub name: String,
    pub usage: String,
    pub summary: String,
}

/// A `tramecli <plugin id> <name> …` subcommand, listed in the manifest and the plugin's help.
#[derive(Debug, Clone, Copy)]
pub struct CliCommand {
    pub name: &'static str,
    /// Arguments as shown in help, e.g. `<context> [--all]`.
    pub usage: &'static str,
    pub summary: &'static str,
}

/// What a plugin command prints: `text`, or `json` under tramecli's `--json`, and the exit code.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CliReply {
    pub code: i32,
    pub text: String,
    pub json: Value,
}
impl CliReply {
    pub fn ok(text: impl Into<String>, json: Value) -> Self {
        Self {
            code: 0,
            text: text.into(),
            json,
        }
    }
    pub fn fail(text: impl Into<String>) -> Self {
        let text = text.into();
        Self {
            code: 1,
            json: json!({"error": text}),
            text,
        }
    }
}

/// One write in a plan for `apply`; on the wire `{"op": "create_page", "args": …}`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", content = "args", rename_all = "snake_case")]
pub enum Write {
    /// `create_page`'s fields; yields the new page id.
    CreatePage(Value),
    UpdatePage {
        id: String,
        patch: Value,
    },
    DeletePage(String),
    /// `upsert_session`'s card; yields the stored card.
    UpsertSession(Value),
    SetSessionStatus {
        id: String,
        status: Value,
    },
    /// A tag label (and optional color); yields the tag.
    EnsureTag {
        label: String,
        color: Option<Value>,
    },
    /// A line on a card's worklog; `body` is the event's payload.
    AddSessionEvent {
        id: String,
        summary: String,
        kind: String,
        body: Value,
    },
    /// A user-database column (`{name, type, config}`); yields `{id}`.
    CreateProp {
        db_id: String,
        fields: Value,
    },
    /// `{name?, config?, width?, sort_key?}`; `config` merges into the current one.
    UpdateProp {
        id: String,
        patch: Value,
    },
    /// Removes these config keys from a column.
    DropPropConfig {
        id: String,
        keys: Vec<String>,
    },
    /// A user-database row (`{vals, icon?}`); yields `{id}`.
    CreateRow {
        db_id: String,
        fields: Value,
    },
    /// `{vals?, icon?}`; `vals` merges into the row's, a null value clears that cell.
    PatchRow {
        id: String,
        patch: Value,
    },
    DeleteRow(String),
}

/// One session frame: a little-endian length, then JSON.
pub fn write_frame(io: &mut impl std::io::Write, value: &Value) -> Result<()> {
    let mut frame = vec![0; 4];
    serde_json::to_writer(&mut frame, value)?;
    let len = u32::try_from(frame.len() - 4).context("frame over 4 GiB")?;
    frame[..4].copy_from_slice(&len.to_le_bytes());
    io.write_all(&frame)?;
    Ok(())
}

/// The next frame, or `None` once the other side closed between two frames.
pub fn read_frame(io: &mut impl Read) -> Result<Option<Value>> {
    let mut len = [0; 4];
    match io.read_exact(&mut len) {
        Ok(()) => {}
        Err(e) if e.kind() == ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e.into()),
    }
    let len = u64::from(u32::from_le_bytes(len));
    // grown as bytes arrive: a bad length must not allocate gigabytes
    let mut body = Vec::new();
    io.take(len).read_to_end(&mut body)?;
    if body.len() as u64 != len {
        bail!("frame cut short");
    }
    Ok(Some(serde_json::from_slice(&body)?))
}

/// `value` as a form-encoded query value, as `URLSearchParams` writes it.
pub fn encode(value: &str) -> String {
    let mut out = Vec::with_capacity(value.len());
    for b in value.bytes() {
        match b {
            b' ' => out.push(b'+'),
            b if b.is_ascii_alphanumeric() || b"*-._".contains(&b) => out.push(b),
            b => {
                let _ = write!(out, "%{b:02X}");
            }
        }
    }
    String::from_utf8(out).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_round_trip_and_a_cut_one_is_an_error() {
        let mut wire = Vec::new();
        write_frame(&mut wire, &json!(["query", ["é", null]])).unwrap();
        write_frame(&mut wire, &json!({"ok": 1})).unwrap();
        let mut io = wire.as_slice();
        assert_eq!(
            read_frame(&mut io).unwrap(),
            Some(json!(["query", ["é", null]]))
        );
        assert_eq!(read_frame(&mut io).unwrap(), Some(json!({"ok": 1})));
        assert_eq!(read_frame(&mut io).unwrap(), None);
        assert!(read_frame(&mut &wire[..9]).is_err());
        assert!(read_frame(&mut [255; 8].as_slice()).is_err());
    }

    #[test]
    fn ids_are_one_safe_path_component() {
        for (id, valid) in [
            ("k8s", true),
            ("notebook-cells", true),
            ("", false),
            (".", false),
            ("..", false),
            ("a/b", false),
            ("-rf", false),
            ("Cockpit", false),
            ("web", false),
        ] {
            assert_eq!(valid_id(id), valid, "{id:?}");
        }
    }

    #[test]
    fn encode_matches_url_search_params() {
        for (raw, want) in [
            ("a b", "a+b"),
            ("*-._~", "*-._%7E"),
            ("é&=/", "%C3%A9%26%3D%2F"),
        ] {
            assert_eq!(encode(raw), want);
        }
    }
}
