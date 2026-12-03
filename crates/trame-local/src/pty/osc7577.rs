use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, path::Path};

const PREFIX: &[u8] = b"\x1b]7577;";
const MAC_PREFIX: &[u8] = b":mac=";
const MAC_LEN: usize = 64;
const BODY_LIMIT: usize = 8192;
const TIME_WINDOW: u64 = 60;
const PROGRAMS: &[&str] = &[
    "claude", "codex", "agy", "vibe", "vibe-acp", "pi", "nvim", "vim", "lazygit",
];
const SUPPORTED_KEYS: &[&str] = &["pid", "time", "argv", "cwd", "clear", "need", "mac"];

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(super) struct Record {
    pub argv: Vec<String>,
    pub cwd: Option<String>,
    pub pid: i32,
}

impl Record {
    pub(super) fn program(&self) -> Option<&'static str> {
        let program = self.argv.first()?;
        if program.contains('/') && !Path::new(program).is_absolute() {
            return None;
        }
        let basename = program.rsplit('/').next()?;
        PROGRAMS
            .iter()
            .copied()
            .find(|&allowed| allowed == basename)
    }

    pub(super) fn valid(&self) -> bool {
        self.pid > 0
            && self.program().is_some()
            && self
                .argv
                .iter()
                .all(|arg| !arg.chars().any(char::is_control))
            && self.cwd.as_deref().is_none_or(valid_cwd)
    }
}

#[derive(Clone, Copy)]
enum State {
    Prefix(usize),
    Body,
    BodyEscape,
    Discard,
    DiscardEscape,
}

pub(super) struct Parser {
    state: State,
    body: Vec<u8>,
    token: String,
    last_times: HashMap<i32, u64>,
    last_pruned: u64,
}

impl Parser {
    pub(super) fn new(token: String) -> Self {
        Self {
            state: State::Prefix(0),
            body: Vec::new(),
            token,
            last_times: HashMap::new(),
            last_pruned: 0,
        }
    }

    pub(super) fn feed(
        &mut self,
        data: &[u8],
        now: u64,
        mut update: impl FnMut(i32, Option<Record>),
    ) {
        for &byte in data {
            self.state = match self.state {
                State::Prefix(index) if byte == PREFIX[index] => {
                    if index + 1 == PREFIX.len() {
                        self.body.clear();
                        State::Body
                    } else {
                        State::Prefix(index + 1)
                    }
                }
                State::Prefix(_) => State::Prefix(usize::from(byte == b'\x1b')),
                State::Body if byte == b'\x1b' => State::BodyEscape,
                State::Body if byte == b'\x07' => {
                    self.finish(now, &mut update);
                    State::Prefix(0)
                }
                State::Body if self.body.len() == BODY_LIMIT => State::Discard,
                State::Body => {
                    self.body.push(byte);
                    State::Body
                }
                State::Discard if byte == b'\x1b' => State::DiscardEscape,
                State::Discard if byte == b'\x07' => State::Prefix(0),
                State::Discard => State::Discard,
                State::BodyEscape | State::DiscardEscape => match byte {
                    b'\\' => {
                        if matches!(self.state, State::BodyEscape) {
                            self.finish(now, &mut update);
                        }
                        State::Prefix(0)
                    }
                    b']' => State::Prefix(2),
                    b'\x1b' => State::Prefix(1),
                    _ => State::Prefix(0),
                },
            };
        }
    }

    fn finish(&mut self, now: u64, update: &mut impl FnMut(i32, Option<Record>)) {
        let Some(body) = authenticated_body(&self.body, &self.token) else {
            return;
        };
        let Some(time) = header(body, b"time=")
            .filter(|value| value.bytes().all(|byte| byte.is_ascii_digit()))
            .and_then(|value| value.parse::<u64>().ok())
            .filter(|time| time.abs_diff(now) <= TIME_WINDOW)
        else {
            return;
        };
        let Some(pid) = header(body, b"pid=")
            .filter(|value| {
                matches!(value.as_bytes().first(), Some(b'1'..=b'9'))
                    && value.bytes().all(|byte| byte.is_ascii_digit())
            })
            .and_then(|value| value.parse::<i32>().ok())
        else {
            return;
        };
        if now.saturating_sub(self.last_pruned) > TIME_WINDOW {
            self.last_times.retain(|pid, last| {
                now.saturating_sub(*last) <= TIME_WINDOW || unsafe { libc::kill(*pid, 0) } == 0
            });
            self.last_pruned = now;
        }
        if self.last_times.get(&pid).is_some_and(|last| time < *last) {
            return;
        }
        let parsed = parse_fields(body, pid);
        if parsed.is_ok() {
            self.last_times.insert(pid, time);
        }
        update(pid, parsed.ok().flatten());
    }
}

fn mac(body: &[u8], token: &str) -> String {
    let mut digest = Sha256::new();
    digest.update(body);
    digest.update(b":");
    digest.update(token);
    crate::assets::hex(&digest.finalize())
}

fn authenticated_body<'a>(frame: &'a [u8], token: &str) -> Option<&'a [u8]> {
    let (body, received) = frame.split_at(frame.len().checked_sub(MAC_PREFIX.len() + MAC_LEN)?);
    let received = received.strip_prefix(MAC_PREFIX)?;
    let expected = mac(body, token);
    received
        .iter()
        .zip(expected.bytes())
        .fold(0, |diff, (a, b)| diff | (a ^ b))
        .eq(&0)
        .then_some(body)
}

fn header<'a>(body: &'a [u8], prefix: &[u8]) -> Option<&'a str> {
    let value = body
        .split(|&byte| byte == b':')
        .find_map(|pair| pair.strip_prefix(prefix))?;
    std::str::from_utf8(value).ok()
}

fn parse_fields(body: &[u8], pid: i32) -> Result<Option<Record>, ()> {
    let mut fields = HashMap::new();
    for pair in std::str::from_utf8(body).map_err(|_| ())?.split(':') {
        let (key, value) = pair.split_once('=').ok_or(())?;
        if key.is_empty()
            || key == "mac"
            || !key.bytes().all(|byte| byte.is_ascii_lowercase())
            || !value
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"_.,+/=-".contains(&byte))
            || fields.insert(key, value).is_some()
        {
            return Err(());
        }
    }
    if fields
        .get("need")
        .is_some_and(|need| need.split(',').any(|key| !SUPPORTED_KEYS.contains(&key)))
    {
        return Err(());
    }
    let cwd = fields.get("cwd").map(|value| decode(value)).transpose()?;
    match (fields.get("argv"), fields.get("clear")) {
        (Some(argv), None) => {
            let argv = argv.split(',').map(decode).collect::<Result<_, _>>()?;
            let record = Record { argv, cwd, pid };
            record.valid().then_some(Some(record)).ok_or(())
        }
        (None, Some(&"1")) if cwd.as_deref().is_none_or(valid_cwd) => Ok(None),
        _ => Err(()),
    }
}

fn decode(value: &str) -> Result<String, ()> {
    let engine = if value.contains('=') {
        STANDARD
    } else {
        STANDARD_NO_PAD
    };
    let decoded = engine.decode(value).map_err(|_| ())?;
    String::from_utf8(decoded).map_err(|_| ())
}

fn valid_cwd(path: &str) -> bool {
    Path::new(path).is_absolute() && !path.chars().any(char::is_control)
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "dummy-token-replace-me";
    const NOW: u64 = 1_795_543_200;
    const PID: i32 = 74_877;
    const CLEAR: &str = "pid=74877:time=1795543200:clear=1";
    const LAZYGIT: &str =
        "pid=74877:time=1795543200:argv=bGF6eWdpdA==:cwd=L2hvbWUvdXNlci9zcmMvcHJvamVjdA==";
    const CLEAR_MAC: &str = "c30603369f98fef581a4098be889175b0c74f0641e49f8b25f4326cb38f97c93";
    const LAZYGIT_MAC: &str = "35cb909805c380336efd3689a125acc774a9dec8422a1d21492ebec06ca758e1";

    fn frame(body: &str) -> String {
        format!("\x1b]7577;{body}:mac={}\x1b\\", mac(body.as_bytes(), TOKEN))
    }

    #[test]
    fn spec_examples_across_read_boundaries() {
        assert_eq!(mac(CLEAR.as_bytes(), TOKEN), CLEAR_MAC);
        assert_eq!(mac(LAZYGIT.as_bytes(), TOKEN), LAZYGIT_MAC);

        let mut parser = Parser::new(TOKEN.to_owned());
        let mut updates = Vec::new();
        let report = format!("prompt\x1b]7577;{LAZYGIT}:mac={LAZYGIT_MAC}\x1b\\");
        for byte in report.bytes() {
            parser.feed(&[byte], NOW, |pid, record| updates.push((pid, record)));
        }
        parser.feed(
            format!("\x1b]7577;{CLEAR}:mac={CLEAR_MAC}\x07").as_bytes(),
            NOW,
            |pid, record| updates.push((pid, record)),
        );
        assert_eq!(
            updates,
            [
                (
                    PID,
                    Some(Record {
                        argv: vec!["lazygit".to_owned()],
                        cwd: Some("/home/user/src/project".to_owned()),
                        pid: PID,
                    })
                ),
                (PID, None),
            ]
        );
    }

    #[test]
    fn ignored_reports_leave_the_current_record_alone() {
        let mut parser = Parser::new(TOKEN.to_owned());
        let mut updates = Vec::new();
        let too_long = frame(&format!("{CLEAR}:future={}", "a".repeat(BODY_LIMIT)));
        let preceding = frame(&format!("pid={PID}:time={}:clear=1", NOW - 1));
        let reports = [
            frame(LAZYGIT),
            format!("\x1b]7577;{CLEAR}:mac={LAZYGIT_MAC}\x07"),
            frame(&format!("pid={PID}:time={}:clear=1", NOW - 61)),
            frame(&format!("pid={PID}:time={}:clear=1", NOW + 61)),
            frame(&format!("pid={PID}:time=+{NOW}:clear=1")),
            frame(&format!("pid={PID}:clear=1")),
            too_long,
            format!("\x1b]7577;{CLEAR}:mac={CLEAR_MAC}:extra=1\x07"),
            "\x1b]7577;?\x07".to_owned(),
            preceding,
            format!("\x1b]7577;{CLEAR}:mac={CLEAR_MAC}\x1b"),
        ];
        for report in reports {
            parser.feed(report.as_bytes(), NOW, |pid, record| {
                updates.push((pid, record));
            });
        }
        assert!(matches!(updates.as_slice(), [(PID, Some(_))]));
    }

    #[test]
    fn authenticated_invalid_fields_remove_only_the_reporting_owner() {
        for fields in [
            "argv=Li9sYXp5Z2l0",
            "argv=bGF6eWdpdA==:clear=1",
            "argv=bGF6eWdpdA:need=unknown",
            "argv=bGF6eWdpdA,AA",
            "argv=bGF6eWdpdA,woU",
            "argv=bGF6eWdpdA,/w",
            "argv=bGF6eWdpdA=",
            "argv=bGF6eWdpdA:cwd=cmVsYXRpdmU",
            "argv=",
            "argv=ZWNobw",
            "clear=0",
            "clear=1:clear=1",
            "clear=1:mac=ignored",
            "clear=1:future=bad value",
        ] {
            let mut parser = Parser::new(TOKEN.to_owned());
            let mut updates = Vec::new();
            for report in [
                frame(LAZYGIT),
                frame(&format!("pid={PID}:time={NOW}:{fields}")),
            ] {
                parser.feed(report.as_bytes(), NOW, |pid, record| {
                    updates.push((pid, record));
                });
            }
            assert!(
                matches!(updates.as_slice(), [(PID, Some(_)), (PID, None)]),
                "{fields}"
            );
        }
    }

    #[test]
    fn accepts_a_long_report_and_preserves_every_argument() {
        let program = "/tmp/staging tools/lazygit";
        let literal = "text with shell syntax: '$HOME' && hi";
        let mut args = vec![
            program.to_owned(),
            String::new(),
            literal.to_owned(),
            "x".repeat(1600),
        ];
        args.resize(64, String::new());
        let encoded = args
            .iter()
            .map(|arg| STANDARD_NO_PAD.encode(arg))
            .collect::<Vec<_>>()
            .join(",");
        let report = frame(&format!(
            "argv={encoded}:future=ignored:need=argv,pid:time={NOW}:pid={PID}"
        ));
        assert!(report.len() > 2048);
        let mut result = None;
        Parser::new(TOKEN.to_owned()).feed(report.as_bytes(), NOW, |_, record| result = record);
        assert_eq!(
            result,
            Some(Record {
                argv: args,
                cwd: None,
                pid: PID
            })
        );
    }

    #[test]
    fn monotonic_times_are_per_owner_and_only_advance_on_acceptance() {
        let mut parser = Parser::new(TOKEN.to_owned());
        let mut updates = Vec::new();
        let reports = [
            frame(LAZYGIT),
            frame(&format!("pid={PID}:time={}:clear=wrong", NOW + 1)),
            frame(CLEAR),
            frame(&format!("pid=1:time={}:clear=1", NOW - 1)),
        ];
        for report in reports {
            parser.feed(report.as_bytes(), NOW, |pid, record| {
                updates.push((pid, record));
            });
        }
        assert!(matches!(
            updates.as_slice(),
            [(PID, Some(_)), (PID, None), (PID, None), (1, None)]
        ));
    }
}
