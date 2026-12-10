use alacritty_terminal::term::TermMode;
use gpui::Keystroke;

pub(super) fn encode(key: &Keystroke, mode: TermMode) -> Option<Vec<u8>> {
    let modifiers = key.modifiers;
    if modifiers.platform {
        return None;
    }
    let name = key.key.as_str();
    let modifier = 1
        + u8::from(modifiers.shift)
        + u8::from(modifiers.alt) * 2
        + u8::from(modifiers.control) * 4;
    let letter = match name {
        "up" => Some(b'A'),
        "down" => Some(b'B'),
        "right" => Some(b'C'),
        "left" => Some(b'D'),
        "end" => Some(b'F'),
        "home" => Some(b'H'),
        "f1" => Some(b'P'),
        "f2" => Some(b'Q'),
        "f3" => Some(b'R'),
        "f4" => Some(b'S'),
        _ => None,
    };
    if let Some(letter) = letter {
        return Some(if modifier > 1 {
            format!("\x1b[1;{modifier}{}", char::from(letter)).into_bytes()
        } else {
            let prefix = if letter >= b'P' || mode.contains(TermMode::APP_CURSOR) {
                b'O'
            } else {
                b'['
            };
            vec![0x1b, prefix, letter]
        });
    }
    let number = match name {
        "insert" => Some(2),
        "delete" => Some(3),
        "pageup" => Some(5),
        "pagedown" => Some(6),
        _ => name
            .strip_prefix('f')
            .and_then(|n| n.parse::<usize>().ok())
            .and_then(|n| n.checked_sub(5))
            .and_then(|index| {
                [
                    15, 17, 18, 19, 20, 21, 23, 24, 25, 26, 28, 29, 31, 32, 33, 34,
                ]
                .get(index)
                .copied()
            }),
    };
    if let Some(number) = number {
        return Some(if modifier > 1 {
            format!("\x1b[{number};{modifier}~").into_bytes()
        } else {
            format!("\x1b[{number}~").into_bytes()
        });
    }
    if name == "iso_left_tab" || (name == "tab" && modifiers.shift) {
        return Some(b"\x1b[Z".to_vec());
    }
    // Trame's default send-now binding from term/key-bindings.ts.
    if matches!(name, "enter" | "return") && modifier == 5 {
        return Some(vec![0x18, 0x13]);
    }
    let byte = match name {
        "tab" => Some(b'\t'),
        "enter" | "return" if modifiers.shift && !modifiers.alt && !modifiers.control => {
            Some(b'\n')
        }
        "enter" | "return" => Some(b'\r'),
        "escape" => Some(0x1b),
        "backspace" | "back" => Some(if modifiers.control { 0x08 } else { 0x7f }),
        _ if modifiers.control => {
            let text = key
                .key_char
                .as_deref()
                .filter(|text| !text.chars().any(char::is_control));
            control_char(text.unwrap_or(name)).or_else(|| control_char(name))
        }
        _ => None,
    };
    if let Some(byte) = byte {
        return Some(if modifiers.alt {
            vec![0x1b, byte]
        } else {
            vec![byte]
        });
    }
    if modifiers.alt && !modifiers.control && !cfg!(target_os = "macos") {
        let text = key.key_char.as_deref().unwrap_or(name);
        let byte = match (name, text.as_bytes()) {
            ("space", _) => b' ',
            (_, [byte]) if byte.is_ascii_graphic() => {
                if modifiers.shift {
                    byte.to_ascii_uppercase()
                } else {
                    *byte
                }
            }
            _ => return None,
        };
        return Some(vec![0x1b, byte]);
    }
    None
}

fn control_char(key: &str) -> Option<u8> {
    match key.as_bytes() {
        [byte] if byte.is_ascii_alphabetic() => Some(byte.to_ascii_uppercase() & 0x1f),
        _ => match key {
            " " | "space" | "@" | "2" => Some(0),
            "[" | "3" => Some(0x1b),
            "\\" | "4" => Some(0x1c),
            "]" | "5" => Some(0x1d),
            "^" | "6" => Some(0x1e),
            "_" | "7" | "-" => Some(0x1f),
            "?" | "8" => Some(0x7f),
            _ => None,
        },
    }
}

pub(super) fn paste(text: &str, mode: TermMode) -> Vec<u8> {
    if mode.contains(TermMode::BRACKETED_PASTE) {
        let mut bytes = b"\x1b[200~".to_vec();
        bytes.extend(text.bytes().filter(|byte| !matches!(byte, 0x1b | 0x03)));
        bytes.extend_from_slice(b"\x1b[201~");
        bytes
    } else {
        text.replace("\r\n", "\r").replace('\n', "\r").into_bytes()
    }
}

/// A POSIX shell word: as is when safe, else single-quoted.
pub(super) fn shell_word(text: &str) -> String {
    let safe = !text.is_empty()
        && text
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || "@%+=:,./-".contains(c));
    if safe {
        text.to_owned()
    } else {
        format!("'{}'", text.replace('\'', "'\\''"))
    }
}

/// A binding from Settings › Terminal keys: a key combination sent to the shell as other input.
#[derive(Debug, PartialEq)]
pub(super) struct Binding {
    control: bool,
    alt: bool,
    shift: bool,
    platform: bool,
    key: String,
    send: Vec<u8>,
}

/// Bindings from the stored JSON array of `{keys, send}`; malformed entries are skipped.
pub(super) fn parse_bindings(json: &str) -> Vec<Binding> {
    let entries: Vec<serde_json::Value> = serde_json::from_str(json).unwrap_or_default();
    entries
        .iter()
        .filter_map(|entry| {
            let (keys, send) = (entry.get("keys")?.as_str()?, entry.get("send")?.as_str()?);
            let mut binding = Binding {
                control: false,
                alt: false,
                shift: false,
                platform: false,
                key: String::new(),
                send: decode_send(send),
            };
            let mut rest = keys;
            while let Some((modifier, tail)) = rest
                .split_once('+')
                .filter(|(m, t)| !t.is_empty() && !m.is_empty())
            {
                match modifier {
                    "Ctrl" => binding.control = true,
                    "Alt" => binding.alt = true,
                    "Shift" => binding.shift = true,
                    "Meta" => binding.platform = true,
                    _ => break,
                }
                rest = tail;
            }
            binding.key = match rest.to_lowercase().as_str() {
                "arrowup" => "up".into(),
                "arrowdown" => "down".into(),
                "arrowleft" => "left".into(),
                "arrowright" => "right".into(),
                "" => return None,
                other => other.into(),
            };
            (!binding.send.is_empty()).then_some(binding)
        })
        .collect()
}

pub(super) fn custom<'a>(bindings: &'a [Binding], key: &Keystroke) -> Option<&'a [u8]> {
    let m = key.modifiers;
    let name = key.key.to_lowercase();
    bindings
        .iter()
        .find(|b| {
            b.key == name
                && (b.control, b.alt, b.shift, b.platform)
                    == (m.control, m.alt, m.shift, m.platform)
        })
        .map(|b| b.send.as_slice())
}

/// What the shell gets: `^X` caret notation (chords like `^X^S`), or text with `\e \n \r \t \xHH \\` escapes.
fn decode_send(text: &str) -> Vec<u8> {
    let bytes = text.as_bytes();
    let caret = !bytes.is_empty()
        && bytes.chunks(2).all(|c| {
            c.len() == 2 && c[0] == b'^' && (matches!(c[1], b'@'..=b'_' | b'a'..=b'z' | b'?'))
        });
    if caret {
        return bytes
            .chunks(2)
            .map(|c| {
                if c[1] == b'?' {
                    0x7f
                } else {
                    c[1].to_ascii_uppercase() ^ 0x40
                }
            })
            .collect();
    }
    let mut out = Vec::new();
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\\' {
            out.extend(c.to_string().into_bytes());
            continue;
        }
        let mut lookahead = chars.clone();
        match lookahead.next() {
            Some('e') => out.push(0x1b),
            Some('n') => out.push(b'\n'),
            Some('r') => out.push(b'\r'),
            Some('t') => out.push(b'\t'),
            Some('\\') => out.push(b'\\'),
            Some('x') => {
                let hex: String = lookahead.clone().take(2).collect();
                if let Some(byte) = u8::from_str_radix(&hex, 16).ok().filter(|_| hex.len() == 2) {
                    out.push(byte);
                    chars.nth(2);
                    continue;
                }
                out.push(b'\\');
                continue;
            }
            _ => {
                out.push(b'\\');
                continue;
            }
        }
        chars.next();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn custom_bindings_match_modifiers_and_decode_input() {
        let bindings = parse_bindings(
            r#"[{"keys":"Ctrl+Shift+U","send":"^U"},{"keys":"Ctrl+Enter","send":"^X^S"},{"keys":"Alt+ArrowUp","send":"\\e[A\\x41\\n"},{"keys":"","send":"x"}]"#,
        );
        assert_eq!(bindings.len(), 3);
        for (key, expected) in [
            ("ctrl-shift-u", Some(&b"\x15"[..])),
            ("ctrl-enter", Some(&b"\x18\x13"[..])),
            ("alt-up", Some(&b"\x1b[AA\n"[..])),
            ("ctrl-u", None),
        ] {
            let stroke = Keystroke::parse(key).unwrap();
            assert_eq!(custom(&bindings, &stroke), expected, "{key}");
        }
    }

    #[test]
    fn dropped_paths_are_typed_as_shell_words() {
        for (path, expected) in [
            ("/tmp/shot-1.png", "/tmp/shot-1.png"),
            ("/tmp/my shot.png", "'/tmp/my shot.png'"),
            ("/tmp/it's.png", "'/tmp/it'\\''s.png'"),
        ] {
            assert_eq!(shell_word(path), expected, "{path}");
        }
    }

    #[test]
    fn translates_terminal_keys_and_leaves_text_to_input_method() {
        for (key, mode, expected) in [
            ("up", TermMode::NONE, Some(&b"\x1b[A"[..])),
            ("home", TermMode::APP_CURSOR, Some(&b"\x1bOH"[..])),
            (
                "ctrl-shift-left",
                TermMode::APP_CURSOR,
                Some(&b"\x1b[1;6D"[..]),
            ),
            ("alt-pageup", TermMode::NONE, Some(&b"\x1b[5;3~"[..])),
            ("f4", TermMode::NONE, Some(&b"\x1bOS"[..])),
            ("ctrl-delete", TermMode::NONE, Some(&b"\x1b[3;5~"[..])),
            ("ctrl-c", TermMode::NONE, Some(&b"\x03"[..])),
            ("ctrl-alt-c", TermMode::NONE, Some(&b"\x1b\x03"[..])),
            ("ctrl-backspace", TermMode::NONE, Some(&b"\x08"[..])),
            ("shift-tab", TermMode::NONE, Some(&b"\x1b[Z"[..])),
            ("enter", TermMode::NONE, Some(&b"\r"[..])),
            ("ctrl-enter", TermMode::NONE, Some(&b"\x18\x13"[..])),
            ("ctrl-shift-u", TermMode::NONE, Some(&b"\x15"[..])),
            ("a", TermMode::NONE, None),
        ] {
            let stroke = Keystroke::parse(key).unwrap();
            assert_eq!(encode(&stroke, mode).as_deref(), expected, "{key}");
        }
    }

    #[test]
    fn bracketed_paste_cannot_end_its_own_sequence() {
        assert_eq!(
            paste("a\n\x1b[201~\x03b", TermMode::BRACKETED_PASTE),
            b"\x1b[200~a\n[201~b\x1b[201~"
        );
        assert_eq!(paste("a\nb\r\nc", TermMode::NONE), b"a\rb\rc");
    }
}
