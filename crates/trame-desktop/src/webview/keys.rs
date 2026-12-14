use gpui::Keystroke;

/// A keystroke for the helper: a GDK keyval for named keys, else the character it types.
#[derive(Debug, PartialEq)]
pub(crate) struct Key {
    pub keyval: Option<u32>,
    pub ch: Option<String>,
    pub mods: u8,
}

pub(crate) fn modifiers(m: gpui::Modifiers) -> u8 {
    u8::from(m.shift) | u8::from(m.control) << 1 | u8::from(m.alt) << 2 | u8::from(m.platform) << 3
}

fn named(key: &str, shift: bool) -> Option<u32> {
    Some(match key {
        "enter" => 0xff0d,
        "tab" if shift => 0xfe20,
        "tab" => 0xff09,
        "backspace" => 0xff08,
        "delete" => 0xffff,
        "escape" => 0xff1b,
        "space" => 0x20,
        "left" => 0xff51,
        "up" => 0xff52,
        "right" => 0xff53,
        "down" => 0xff54,
        "pageup" => 0xff55,
        "pagedown" => 0xff56,
        "home" => 0xff50,
        "end" => 0xff57,
        "insert" => 0xff63,
        "menu" => 0xff67,
        _ => {
            let n: u32 = key.strip_prefix('f')?.parse().ok()?;
            return (1..=35).contains(&n).then(|| 0xffbe + n - 1);
        }
    })
}

pub(crate) fn key(k: &Keystroke) -> Option<Key> {
    let m = &k.modifiers;
    let mods = modifiers(*m);
    if let Some(keyval) = named(&k.key, m.shift) {
        return Some(Key {
            keyval: Some(keyval),
            ch: None,
            mods,
        });
    }
    // typed text keeps its character; a command modifier names the key, shifted like GDK's keyval
    let command = m.control || m.alt || m.platform;
    if !command && k.key_char.is_none() {
        // a dead key types nothing until it composes
        return None;
    }
    let typed = (!command).then(|| k.key_char.clone()).flatten();
    let ch = typed.or_else(|| {
        let mut chars = k.key.chars();
        let first = chars.next()?;
        chars.next().is_none().then(|| {
            if m.shift {
                first.to_uppercase().collect()
            } else {
                first.to_string()
            }
        })
    })?;
    (ch.chars().count() == 1).then_some(Key {
        keyval: None,
        ch: Some(ch),
        mods,
    })
}

/// Paste shortcuts, which carry the host clipboard to the page.
pub(crate) fn pastes(k: &Keystroke) -> bool {
    let m = &k.modifiers;
    ((m.control || m.platform) && !m.alt && k.key.eq_ignore_ascii_case("v"))
        || (m.shift && !m.control && k.key == "insert")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stroke(source: &'static str, key_char: Option<&str>) -> Keystroke {
        let mut k = Keystroke::parse(source).unwrap();
        k.key_char = key_char.map(Into::into);
        k
    }

    #[test]
    fn keystrokes_become_gdk_keys() {
        let cases = [
            (stroke("a", Some("a")), None, Some("a"), 0),
            (stroke("shift-a", Some("A")), None, Some("A"), 1),
            (stroke("ctrl-c", None), None, Some("c"), 2),
            (stroke("ctrl-shift-z", None), None, Some("Z"), 3),
            (stroke("shift-enter", None), Some(0xff0d), None, 1),
            (stroke("shift-tab", None), Some(0xfe20), None, 1),
            (stroke("f5", None), Some(0xffc2), None, 0),
            (stroke("eacute", Some("é")), None, Some("é"), 0),
        ];
        for (k, keyval, ch, mods) in cases {
            assert_eq!(
                key(&k),
                Some(Key {
                    keyval,
                    ch: ch.map(Into::into),
                    mods
                }),
                "{k:?}"
            );
        }
        assert_eq!(key(&stroke("f99", None)), None);
        assert_eq!(key(&stroke("'", None)), None, "a composing dead key");
        assert!(pastes(&stroke("ctrl-v", None)));
        assert!(pastes(&stroke("shift-insert", None)));
        assert!(!pastes(&stroke("ctrl-alt-v", None)));
    }
}
