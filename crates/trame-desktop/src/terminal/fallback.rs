use std::{
    cell::{OnceCell, RefCell},
    collections::{HashMap, HashSet},
    process::Command,
    sync::{LazyLock, Mutex, Once},
};

use gpui::{FontId, SharedString, Window, font, px};
use unicode_properties::emoji::{EmojiStatus, UnicodeEmoji};

use crate::fonts;

// What the web UI's JetBrains Mono (fontsource's latin subset) covers; xterm.js finds every other glyph elsewhere.
const WEB_MONO: &[(u32, u32)] = &[
    (0x20, 0x7e),
    (0xa0, 0xff),
    (0x102, 0x102),
    (0x131, 0x131),
    (0x152, 0x153),
    (0x2bc, 0x2bc),
    (0x2c6, 0x2c6),
    (0x2da, 0x2da),
    (0x2dc, 0x2dc),
    (0x300, 0x301),
    (0x303, 0x304),
    (0x308, 0x309),
    (0x323, 0x323),
    (0x2013, 0x2014),
    (0x2018, 0x201a),
    (0x201c, 0x201e),
    (0x2022, 0x2022),
    (0x2026, 0x2026),
    (0x2032, 0x2033),
    (0x2039, 0x203a),
    (0x2044, 0x2044),
    (0x20ac, 0x20ac),
    (0x2122, 0x2122),
    (0x2191, 0x2191),
    (0x2193, 0x2193),
    (0x2212, 0x2212),
    (0x2215, 0x2215),
    (0xfeff, 0xfeff),
];

// Without fc-match: common Linux families, `monospace` first, then fontconfig's usual default order.
const FIXED: [&str; 9] = [
    "DejaVu Sans Mono",
    "Noto Sans Mono",
    "DejaVu Sans",
    "Noto Sans",
    "Noto Color Emoji",
    "Noto Sans Symbols",
    "Noto Sans Symbols2",
    "Noto Sans Math",
    "Noto Sans CJK SC",
];

struct Face {
    family: SharedString,
    charset: Option<Vec<(u32, u32)>>,
}

/// The rest of the web font stack as `WebKitGTK` resolves it: CSS `monospace`, then its system fallback sort.
static FONTCONFIG: LazyLock<Vec<Face>> = LazyLock::new(|| stack("monospace"));

/// The interface's equivalent, from CSS `sans-serif`.
static SANS: LazyLock<Vec<Face>> = LazyLock::new(|| stack("sans-serif"));

fn stack(generic: &str) -> Vec<Face> {
    let mut faces = fc_match(&[generic]);
    // FontSetCache::bestForCharacters: no family, regular upright, scalable, sorted with trimming.
    faces.extend(fc_match(&["-s", ":scalable=true:slant=0:weight=80"]));
    if faces.is_empty() {
        faces = FIXED
            .map(|family| Face {
                family: family.into(),
                charset: None,
            })
            .into();
    }
    faces
}

/// Runs fontconfig once in the background, before the first frame needs it.
pub(crate) fn warm_up() {
    static STARTED: Once = Once::new();
    if cfg!(target_os = "linux") {
        STARTED.call_once(|| {
            std::thread::spawn(|| {
                LazyLock::force(&FONTCONFIG);
                // the symbols the interface draws, so the first frame finds them cached
                for c in "→←↑↓✓✕✦⚑⎈⌗◌☸●○▸▾…·⋯⌘⌥⇧".chars()
                {
                    interface_family(c, None);
                }
            });
        });
    }
}

/// The family fontconfig picks for `c` in the interface's sans-serif stack, cached per character and presentation.
pub(crate) fn interface_family(c: char, next: Option<char>) -> Option<SharedString> {
    type Cache = Mutex<HashMap<(char, bool), Option<SharedString>>>;
    static CACHE: LazyLock<Cache> = LazyLock::new(Mutex::default);
    if !cfg!(target_os = "linux") {
        return None;
    }
    let emoji = emoji_presentation(c, next);
    if let Some(family) = CACHE.lock().ok()?.get(&(c, emoji)) {
        return family.clone();
    }
    let family = SANS
        .iter()
        .filter(|face| face.family.contains("Emoji") == emoji)
        .find(|face| {
            face.charset
                .as_deref()
                .is_some_and(|charset| covers(charset, c))
        })
        .map(|face| face.family.clone());
    CACHE.lock().ok()?.insert((c, emoji), family.clone());
    family
}

/// Unicode's rule: `Emoji_Presentation` draws in colour, other characters as text unless VS16 follows; VS15 forces text.
fn emoji_presentation(c: char, next: Option<char>) -> bool {
    match next {
        Some('\u{fe0e}') => false,
        Some('\u{fe0f}') => c.is_emoji_char(),
        _ => matches!(
            c.emoji_status(),
            EmojiStatus::EmojiPresentation
                | EmojiStatus::EmojiPresentationAndModifierBase
                | EmojiStatus::EmojiPresentationAndEmojiComponent
                | EmojiStatus::EmojiPresentationAndModifierAndEmojiComponent
        ),
    }
}

fn fc_match(args: &[&str]) -> Vec<Face> {
    let output = Command::new("fc-match")
        .args(args)
        .args(["-f", "%{family[0]}\t%{charset}\n"])
        .output();
    let Ok(output) =
        output.inspect_err(|error| eprintln!("Terminal font fallback: fc-match: {error}"))
    else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| {
            let (family, charset) = line.split_once('\t')?;
            Some(Face {
                family: family.replace('\\', "").into(),
                charset: Some(parse_charset(charset)),
            })
        })
        .collect()
}

fn parse_charset(text: &str) -> Vec<(u32, u32)> {
    text.split_ascii_whitespace()
        .filter_map(|range| {
            let (start, end) = range.split_once('-').unwrap_or((range, range));
            Some((
                u32::from_str_radix(start, 16).ok()?,
                u32::from_str_radix(end, 16).ok()?,
            ))
        })
        .collect()
}

fn covers(ranges: &[(u32, u32)], c: char) -> bool {
    let c = u32::from(c);
    let next = ranges.partition_point(|&(start, _)| start <= c);
    next > 0 && ranges[next - 1].1 >= c
}

/// Picks each glyph's font the way xterm.js in `WebKitGTK` does for the web UI's terminal font stack.
pub(crate) struct Fallback {
    /// A configured system font, tried before everything else; None for the bundled `JetBrains` Mono.
    primary: Option<FontId>,
    families: RefCell<HashMap<char, Option<SharedString>>>,
    installed: OnceCell<HashSet<SharedString>>,
}

impl Fallback {
    pub(crate) fn new(primary: Option<FontId>) -> Self {
        Self {
            primary,
            families: RefCell::default(),
            installed: OnceCell::new(),
        }
    }

    /// The family that draws `c`, or None for the terminal font.
    pub(crate) fn family(&self, c: char, window: &Window) -> Option<SharedString> {
        if c.is_ascii() || !cfg!(target_os = "linux") {
            return None;
        }
        if let Some(family) = self.families.borrow().get(&c) {
            return family.clone();
        }
        let family = self.resolve(c, window);
        self.families.borrow_mut().insert(c, family.clone());
        family
    }

    fn resolve(&self, c: char, window: &Window) -> Option<SharedString> {
        let text = window.text_system();
        let has = |id: FontId| text.advance(id, px(16.), c).is_ok();
        let installed = self.installed.get_or_init(|| {
            text.all_font_names()
                .into_iter()
                .map(SharedString::from)
                .collect()
        });
        cascade(c, self.primary.map(has), FONTCONFIG.iter(), |face| {
            installed.contains(&face.family)
                && match &face.charset {
                    Some(charset) => covers(charset, c),
                    None => has(text.resolve_font(&font(face.family.clone()))),
                }
        })
    }
}

/// The CSS stack's order: configured font (`primary` has `c`?), web `JetBrains` Mono, then the first face that draws `c`.
fn cascade<'a>(
    c: char,
    primary: Option<bool>,
    faces: impl IntoIterator<Item = &'a Face>,
    draws: impl Fn(&Face) -> bool,
) -> Option<SharedString> {
    if primary == Some(true) {
        return None;
    }
    if covers(WEB_MONO, c) {
        return primary.map(|_| fonts::MONO.into());
    }
    faces
        .into_iter()
        .find(|face| draws(face))
        .map(|face| face.family.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn emoji_presentation_follows_unicode() {
        for (c, next, expected) in [
            ('✅', None, true),
            ('⭐', None, true),
            ('❌', None, true),
            ('☸', None, false),
            ('⚑', None, false),
            ('✦', None, false),
            ('⎈', None, false),
            ('☸', Some('\u{fe0f}'), true),
            ('⎈', Some('\u{fe0f}'), false),
            ('✅', Some('\u{fe0e}'), false),
        ] {
            assert_eq!(emoji_presentation(c, next), expected, "{c:?} then {next:?}");
        }
    }

    #[test]
    fn glyphs_follow_the_web_font_stack() {
        let faces = [
            Face {
                family: "Hack".into(),
                charset: Some(parse_charset("20-7e a0-ff 2500-257f 276f")),
            },
            Face {
                family: "Noto Sans CJK SC".into(),
                charset: Some(parse_charset("20-7e 2026 23bf 2500-257f 4e00-9fff")),
            },
        ];
        let draws =
            |c: char| move |face: &Face| covers(face.charset.as_deref().unwrap_or_default(), c);
        for (c, primary, expected) in [
            ('é', None, None),
            ('…', None, None),
            // the full JetBrains Mono has these, the web UI's subset does not
            ('❯', None, Some("Hack")),
            ('─', None, Some("Hack")),
            ('⎿', None, Some("Noto Sans CJK SC")),
            ('⚑', None, None),
            ('❯', Some(true), None),
            ('é', Some(false), Some(fonts::MONO)),
            ('⎿', Some(false), Some("Noto Sans CJK SC")),
        ] {
            assert_eq!(
                cascade(c, primary, &faces, draws(c))
                    .as_ref()
                    .map(SharedString::as_ref),
                expected,
                "{c:?} with primary {primary:?}"
            );
        }
    }
}
