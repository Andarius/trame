#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_precision_loss,
    clippy::cast_sign_loss,
    reason = "pixel values are small and in range"
)]
// A window's own taskbar icon: its project's picture with Trame's mark on a corner. Taskbars take a window's icon from
// the launcher its app id names, so each badge gets a hidden launcher of its own, made from the installed one.
use super::media::decode_rgba;
use anyhow::{Context as _, Result, anyhow};
use data_url::DataUrl;
use gpui::{App, Task};
use image::{ImageFormat, Rgba, RgbaImage, imageops};
use serde::Deserialize;
use std::{
    fmt::Write as _,
    fs,
    hash::{DefaultHasher, Hash as _, Hasher as _},
    io::Cursor,
    path::{Path, PathBuf},
    time::Duration,
};
use swash::{
    FontRef,
    scale::{Render, ScaleContext, Source},
};

const SIDE: u32 = 512;
// pixels per unit: the icon is drawn on a grid of 128
const UNIT: u32 = SIDE / 128;
/// Raise it when the drawing changes: a picture already on disk is kept as is.
const LOOK: u32 = 2;
const FONT: &[u8] = include_bytes!("../../assets/fonts/Inter-Bold.ttf");
const DARK: &str = "#1b1d24";
const LIGHT: &str = "#e6e9ef";
const EDGE: &str = "#2b1f17";
/// Trame's logo in the upper left corner, and the gap around it.
const STAMP: &str = "<rect x='4' y='4' width='46' height='46' rx='13' fill='#c98a63' stroke='#2b1f17' stroke-width='2.5'/><rect x='13' y='19' width='28' height='7' rx='3.5' fill='#2b1f17'/><rect x='24' y='13' width='7' height='27' rx='3.5' fill='#5a4130'/>";
const GAP: &str = "<rect width='58' height='58' rx='18'/>";
/// The tab with an arrow out of a single terminal's card.
const TAB: &str = "<path d='M84 36H112A12 12 0 0 1 124 48V80A12 12 0 0 1 112 92H84Z' fill='#c98a63' stroke='#2b1f17' stroke-width='3'/><path d='M97 74L113 58M101 58H113V70' fill='none' stroke='#1b1d24' stroke-width='6.5' stroke-linecap='round' stroke-linejoin='round'/>";
/// Plasma looks for new launchers at most every 1.5 s: windows restored in one go would fall under one icon.
const LAUNCHERS_READ: Duration = Duration::from_millis(1700);

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Hash)]
pub(crate) struct Badge {
    pub id: String,
    pub name: String,
    /// A data URL; else the name's first letter on `color`.
    pub image: Option<String>,
    pub color: Option<String>,
    /// A window with one terminal, not a project's.
    pub single: bool,
}

pub(crate) fn app_id() -> String {
    std::env::var("TRAME_DESKTOP_APP_ID").unwrap_or_else(|_| "trame-desktop".into())
}

/// The app id a `<window>` shows its badge under. Each window has one of its own (`nth` of those with this badge): a
/// taskbar groups windows by the id they open with.
pub(super) fn identity(
    badge: Option<Badge>,
    nth: usize,
    restoring: bool,
    cx: &App,
) -> Task<String> {
    let base = app_id();
    if !cfg!(target_os = "linux") {
        return Task::ready(base);
    }
    let executor = cx.background_executor().clone();
    cx.background_executor().spawn(async move {
        match launcher(&base, badge.as_ref(), nth, &data_dirs()) {
            Ok(Some((id, new))) => {
                if new && restoring {
                    executor.timer(LAUNCHERS_READ).await;
                }
                id
            }
            Ok(None) => base,
            Err(error) => {
                eprintln!("Window icon: {error:#}");
                base
            }
        }
    })
}

/// The user's data directory, then the system's.
fn data_dirs() -> Vec<PathBuf> {
    let set = |name: &str| std::env::var(name).ok().filter(|value| !value.is_empty());
    let home = set("XDG_DATA_HOME")
        .map(PathBuf::from)
        .or_else(|| set("HOME").map(|home| Path::new(&home).join(".local/share")));
    let system = set("XDG_DATA_DIRS").unwrap_or_else(|| "/usr/local/share:/usr/share".into());
    home.into_iter()
        .chain(system.split(':').map(PathBuf::from))
        .collect()
}

/// The app id of the window's launcher, and whether it was missing and is now written. None when Trame has no launcher of its own.
fn launcher(
    base: &str,
    badge: Option<&Badge>,
    nth: usize,
    dirs: &[PathBuf],
) -> Result<Option<(String, bool)>> {
    let Some(home) = dirs.first() else {
        return Ok(None);
    };
    let Some(own) = dirs
        .iter()
        .find_map(|dir| fs::read_to_string(dir.join(format!("applications/{base}.desktop"))).ok())
    else {
        return Ok(None);
    };
    let mut window = format!("{base}-window");
    if let Some(badge) = badge {
        let part = |c: &char| c.is_ascii_alphanumeric() || *c == '-';
        window.push('-');
        window.extend(badge.id.chars().filter(part));
    }
    if nth > 1 {
        let _ = write!(window, "-{nth}");
    }
    // a new picture is a new id: desktops read an icon once per id
    let mut hasher = DefaultHasher::new();
    (LOOK, badge).hash(&mut hasher);
    let id = format!("{window}.{:016x}", hasher.finish());
    let (apps, icons) = (
        home.join("applications"),
        home.join("trame-desktop/window-icons"),
    );
    let icon = icons.join(format!("{id}.png"));
    let entry = entry(&own, &id, badge.map(|badge| (badge, icon.as_path())));
    let path = apps.join(format!("{id}.desktop"));
    if (badge.is_none() || icon.exists()) && fs::read_to_string(&path).is_ok_and(|now| now == entry)
    {
        return Ok(Some((id, false)));
    }
    let picture = badge.map(draw).transpose()?;
    let old = format!("{window}.");
    for dir in [&apps, &icons] {
        fs::create_dir_all(dir)?;
        for file in fs::read_dir(dir)?.flatten() {
            if file.file_name().to_string_lossy().starts_with(&old) {
                let _ = fs::remove_file(file.path());
            }
        }
    }
    if let Some(picture) = picture {
        fs::write(&icon, picture)?;
    }
    fs::write(&path, entry).with_context(|| path.display().to_string())?;
    Ok(Some((id, true)))
}

/// Trame's launcher under another id, left out of the menus, with the badge's name and icon; its actions stay.
fn entry(own: &str, id: &str, badge: Option<(&Badge, &Path)>) -> String {
    let mut out = format!("[Desktop Entry]\nStartupWMClass={id}\nNoDisplay=true\n");
    if let Some((badge, icon)) = badge {
        let name: String = badge.name.chars().filter(|c| !c.is_control()).collect();
        let name = name.replace('\\', "\\\\");
        let _ = write!(out, "Name=Trame · {name}\nIcon={}\n", icon.display());
    }
    let mut main = true;
    let lines = own
        .lines()
        .skip_while(|line| line.trim() != "[Desktop Entry]")
        .skip(1);
    for line in lines {
        main &= !line.starts_with('[');
        let key = line.split(['=', '[']).next().unwrap_or_default().trim();
        let replaced = match key {
            "StartupWMClass" | "NoDisplay" | "MimeType" => true,
            "Name" | "Icon" => badge.is_some(),
            _ => false,
        };
        if !(main && replaced) {
            let _ = writeln!(out, "{line}");
        }
    }
    out
}

/// The project's logo on most of the icon, or its letter on its colour, and Trame's mark on the upper left corner. A
/// single terminal is a narrower card with an arrow on its side. As a PNG.
fn draw(badge: &Badge) -> Result<Vec<u8>> {
    let color = rgb(badge.color.as_deref());
    let [r, g, b] = color;
    let color_css = format!("rgb({r},{g},{b})");
    let tile = if badge.single {
        "<rect x='8' y='8' width='84' height='112' rx='22'"
    } else {
        "<rect x='8' y='8' width='112' height='112' rx='26'"
    };
    // a logo that does not decode: the letter still tells the project
    let logo = badge.image.as_deref().and_then(|src| logo(src).ok());
    let fills = logo.as_ref().is_some_and(|logo| {
        logo.width() == logo.height() && logo.pixels().all(|pixel| pixel.0[3] > 250)
    });
    let fill = match &logo {
        Some(logo) if !fills && dark(logo) => LIGHT,
        Some(_) => DARK,
        None => &color_css,
    };
    let mut out = vector(&format!(
        "{}{tile} fill='{fill}'/>",
        if badge.single { TAB } else { "" }
    ))?;
    match (&logo, badge.single) {
        // a picture with its own background: clear of the mark, the background filling the tile
        (Some(logo), false) if fills => {
            let clip = vector(&format!("{tile}/>"))?;
            place(&mut out, logo, (30, 30), 90, Some((&clip, 22)));
        }
        (Some(logo), true) if fills => {
            let clip = vector("<rect x='14' y='42' width='72' height='72' rx='13'/>")?;
            place(&mut out, logo, (14, 42), 72, Some((&clip, 0)));
        }
        (Some(logo), false) => place(&mut out, &trimmed(logo), (32, 32), 78, None),
        (Some(logo), true) => place(&mut out, &trimmed(logo), (17, 42), 66, None),
        (None, single) => {
            let (center, size) = if single {
                ((50, 76), 62.)
            } else {
                ((70, 72), 76.)
            };
            letter(&mut out, &badge.name, color, center, size);
        }
    }
    // a card on the dark tile wears its project's colour
    let edge = if badge.single && logo.is_some() {
        format!("{tile} fill='none' stroke='{color_css}' stroke-width='6'/>")
    } else {
        format!("{tile} fill='none' stroke='{EDGE}' stroke-width='3'/>")
    };
    imageops::overlay(&mut out, &vector(&edge)?, 0, 0);
    for (pixel, gap) in out.pixels_mut().zip(vector(GAP)?.pixels()) {
        pixel.0[3] = scaled(pixel.0[3], 255 - gap.0[3]);
    }
    imageops::overlay(&mut out, &vector(STAMP)?, 0, 0);
    let mut png = Cursor::new(Vec::new());
    out.write_to(&mut png, ImageFormat::Png)?;
    Ok(png.into_inner())
}

/// Shapes on the icon's grid.
fn vector(shapes: &str) -> Result<RgbaImage> {
    let svg = format!(
        "<svg xmlns='http://www.w3.org/2000/svg' width='128' height='128' viewBox='0 0 128 128'>{shapes}</svg>"
    );
    decode_rgba(svg.as_bytes(), SIDE)
}

fn scaled(value: u8, by: u8) -> u8 {
    (u32::from(value) * u32::from(by) / 255) as u8
}

fn logo(src: &str) -> Result<RgbaImage> {
    let url = DataUrl::process(src).map_err(|error| anyhow!("badge: {error:?}"))?;
    let (bytes, _) = url
        .decode_to_vec()
        .map_err(|error| anyhow!("badge: {error:?}"))?;
    decode_rgba(&bytes, SIDE)
}

/// The image as large as it fits in a square of `side` units.
fn fit(image: &RgbaImage, side: u32) -> RgbaImage {
    let (width, height) = image.dimensions();
    let scale = (side * UNIT) as f32 / width.max(height).max(1) as f32;
    let sized = |length: u32| ((length as f32 * scale).round() as u32).max(1);
    imageops::resize(
        image,
        sized(width),
        sized(height),
        imageops::FilterType::Lanczos3,
    )
}

/// The image without its transparent margins.
fn trimmed(image: &RgbaImage) -> RgbaImage {
    let seen = |(x, y, pixel): (u32, u32, &Rgba<u8>)| (pixel.0[3] > 8).then_some((x, y));
    let (left, top, right, bottom) = image.enumerate_pixels().filter_map(seen).fold(
        (u32::MAX, u32::MAX, 0, 0),
        |(left, top, right, bottom), (x, y)| {
            (left.min(x), top.min(y), right.max(x + 1), bottom.max(y + 1))
        },
    );
    if left == u32::MAX {
        return image.clone();
    }
    imageops::crop_imm(image, left, top, right - left, bottom - top).to_image()
}

/// The image in the middle of the square at `at`. With a clip, inside it and its first row and column repeated over
/// that many units above and to the left.
fn place(
    out: &mut RgbaImage,
    image: &RgbaImage,
    at: (u32, u32),
    side: u32,
    clip: Option<(&RgbaImage, u32)>,
) {
    let mut image = fit(image, side);
    let middle = |at: u32, length: u32| at * UNIT + (side * UNIT - length) / 2;
    let (mut left, mut top) = (middle(at.0, image.width()), middle(at.1, image.height()));
    if let Some((clip, more)) = clip {
        let more = more * UNIT;
        (left, top) = (left - more, top - more);
        image = RgbaImage::from_fn(image.width() + more, image.height() + more, |x, y| {
            let mut pixel = *image.get_pixel(x.saturating_sub(more), y.saturating_sub(more));
            pixel.0[3] = scaled(pixel.0[3], clip.get_pixel(left + x, top + y).0[3]);
            pixel
        });
    }
    imageops::overlay(out, &image, left.into(), top.into());
}

/// Whether a logo is made for a light background: it would vanish on the dark tile.
fn dark(logo: &RgbaImage) -> bool {
    let (sum, weight) = logo.pixels().fold((0_u64, 0_u64), |(sum, weight), pixel| {
        let [r, g, b, a] = pixel.0;
        (
            sum + u64::from(light([r, g, b])) * u64::from(a),
            weight + u64::from(a),
        )
    });
    sum < weight * 60
}

/// How light a colour looks, up to 255.
fn light([r, g, b]: [u8; 3]) -> u32 {
    (299 * u32::from(r) + 587 * u32::from(g) + 114 * u32::from(b)) / 1000
}

/// `#rrggbb`, else grey.
fn rgb(color: Option<&str>) -> [u8; 3] {
    color
        .and_then(|hex| hex.strip_prefix('#'))
        .filter(|hex| hex.len() == 6)
        .and_then(|hex| u32::from_str_radix(hex, 16).ok())
        .map_or([0x8a, 0x8d, 0x98], |hex| {
            let [_, rgb @ ..] = hex.to_be_bytes();
            rgb
        })
}

/// The name's first letter around `center`, black or white by what reads best on `color`.
fn letter(out: &mut RgbaImage, name: &str, color: [u8; 3], center: (u32, u32), size: f32) {
    let glyph = name
        .chars()
        .find(|c| c.is_alphanumeric())
        .and_then(|c| c.to_uppercase().next())
        .and_then(|c| glyph(c, size * UNIT as f32));
    let Some((width, height, mask)) = glyph else {
        return;
    };
    let ink = if light(color) > 140 { 0x16 } else { 0xff };
    if let Some(ink) = RgbaImage::from_raw(
        width,
        height,
        mask.iter().flat_map(|&a| [ink, ink, ink, a]).collect(),
    ) {
        let at = |center: u32, length: u32| i64::from(center * UNIT) - i64::from(length / 2);
        imageops::overlay(out, &ink, at(center.0, width), at(center.1, height));
    }
}

/// A letter's coverage mask, cropped to it.
fn glyph(letter: char, size: f32) -> Option<(u32, u32, Vec<u8>)> {
    let font = FontRef::from_index(FONT, 0)?;
    let id = font.charmap().map(letter);
    if id == 0 {
        return None; // not in the font
    }
    let mut context = ScaleContext::new();
    let mut scaler = context.builder(font).size(size).build();
    let image = Render::new(&[Source::Outline]).render(&mut scaler, id)?;
    Some((image.placement.width, image.placement.height, image.data))
}

#[cfg(test)]
mod tests {
    use super::*;

    const OWN: &str = "[Desktop Entry]\nType=Application\nName=Trame\nName[fr]=Trame\nExec=/opt/trame\nIcon=trame-desktop\nStartupWMClass=trame\nActions=agents;\n\n[Desktop Action agents]\nName=Agents window\nExec=/opt/trame --link x\n";

    fn badge(name: &str, logo: Option<&str>) -> Badge {
        Badge {
            id: "01a2/../b".into(),
            name: name.into(),
            image: logo.map(|color| {
                format!(
                    "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='8' height='8'%3E%3Crect width='8' height='8' fill='{color}'/%3E%3C/svg%3E"
                )
            }),
            color: Some("#0000ff".into()),
            single: false,
        }
    }

    #[test]
    fn a_window_gets_a_hidden_launcher_of_its_own() {
        let dir = tempfile::tempdir().unwrap();
        let dirs = [dir.path().join("home"), dir.path().join("system")];
        let shop = badge("Shop\nExec=/bin/evil", Some("red"));
        assert!(launcher("trame", Some(&shop), 1, &dirs).unwrap().is_none());
        assert!(!dirs[0].exists(), "not installed: nothing is written");

        fs::create_dir_all(dirs[1].join("applications")).unwrap();
        fs::write(dirs[1].join("applications/trame.desktop"), OWN).unwrap();
        let make = |badge: Option<&Badge>, nth| {
            let id = launcher("trame", badge, nth, &dirs).unwrap().unwrap().0;
            let path = dirs[0].join(format!("applications/{id}.desktop"));
            let icon = dirs[0].join(format!("trame-desktop/window-icons/{id}.png"));
            (id, path, icon)
        };
        let (id, path, icon) = make(Some(&shop), 1);
        assert!(id.starts_with("trame-window-01a2b.") && icon.exists());
        // a name comes from other people too: it adds no line
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            format!(
                "[Desktop Entry]\nStartupWMClass={id}\nNoDisplay=true\nName=Trame · ShopExec=/bin/evil\nIcon={}\nType=Application\nExec=/opt/trame\nActions=agents;\n\n[Desktop Action agents]\nName=Agents window\nExec=/opt/trame --link x\n",
                icon.display()
            )
        );
        assert_eq!(make(Some(&shop), 1).0, id);

        // a second window with this project, and one without: Trame's own name and icon
        let (second, second_path, _) = make(Some(&shop), 2);
        let (plain, plain_path, _) = make(None, 1);
        assert!(second.starts_with("trame-window-01a2b-2.") && plain.starts_with("trame-window."));
        assert!(
            fs::read_to_string(&plain_path)
                .unwrap()
                .contains("\nName=Trame\nName[fr]=Trame\nExec=/opt/trame\nIcon=trame-desktop\n")
        );

        // another logo: another id, and only that window's old files gone
        let (blue, ..) = make(Some(&badge("Shop", Some("blue"))), 1);
        assert_ne!(blue, id);
        assert!(!path.exists() && !icon.exists() && second_path.exists() && plain_path.exists());
    }

    #[test]
    fn the_icon_is_the_projects_picture_with_trames_mark() {
        const DARK: [u8; 4] = [0x1b, 0x1d, 0x24, 255];
        const LIGHT: [u8; 4] = [0xe6, 0xe9, 0xef, 255];
        const RED: [u8; 4] = [255, 0, 0, 255];
        const BLUE: [u8; 4] = [0, 0, 255, 255];
        let mark = |color: &str| {
            Some(format!(
                "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='8' height='8'%3E%3Ccircle cx='4' cy='4' r='3' fill='{color}'/%3E%3C/svg%3E"
            ))
        };
        // the middle of the picture, and the tile beside it
        for (case, badge, picture, tile) in [
            ("a logo of its own", badge("Shop", Some("red")), RED, RED),
            (
                "a mark",
                Badge {
                    image: mark("red"),
                    ..badge("Shop", None)
                },
                RED,
                DARK,
            ),
            (
                "a black mark",
                Badge {
                    image: mark("black"),
                    ..badge("Shop", None)
                },
                [0, 0, 0, 255],
                LIGHT,
            ),
            ("a letter", badge("ibis", None), [255; 4], BLUE),
            ("no letter", badge("🛒", None), BLUE, BLUE),
            (
                "a broken logo",
                Badge {
                    image: Some("data:image/png,x".into()),
                    ..badge("ibis", None)
                },
                [255; 4],
                BLUE,
            ),
        ] {
            for single in [false, true] {
                let icon = draw(&Badge {
                    single,
                    ..badge.clone()
                })
                .unwrap();
                let icon = decode_rgba(&icon, 0).unwrap();
                let at = |x: u32, y: u32| icon.get_pixel(x * UNIT, y * UNIT).0;
                let (center, beside) = if single {
                    ((50, 77), (50, 115))
                } else {
                    ((70, 72), (112, 72))
                };
                // on a card, even a logo that fills a tile keeps some of the dark around it
                let tile = if single && tile == RED { DARK } else { tile };
                assert_eq!(at(center.0, center.1), picture, "{case}, single {single}");
                assert_eq!(at(beside.0, beside.1), tile, "{case}, single {single}");
                assert_eq!(at(10, 30), [0xc9, 0x8a, 0x63, 255], "{case}: Trame's mark");
                assert_eq!(at(55, 20)[3], 0, "{case}: the gap");
                // one terminal is a narrower card
                assert_eq!(at(110, 110)[3] == 0, single, "{case}, single {single}");
            }
        }
    }
}
