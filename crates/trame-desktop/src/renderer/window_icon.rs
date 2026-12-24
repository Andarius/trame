#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_precision_loss,
    clippy::cast_sign_loss,
    reason = "pixel values are small and in range"
)]
// A window's own taskbar icon: Trame's with a badge. Taskbars take a window's icon from the launcher its app id names,
// so each badge gets a hidden launcher of its own, made from the installed one.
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
const BADGE: u32 = 308;
// the gap that keeps the badge apart from the icon
const RING: f32 = 18.;
const FONT: &[u8] = include_bytes!("../../assets/fonts/Inter-Bold.ttf");
const ICON: &[u8] = include_bytes!("../../packaging/linux/trame-desktop.png");
const DISC: Rgba<u8> = Rgba([0x1b, 0x1d, 0x24, 0xff]);
/// Plasma looks for new launchers at most every 1.5 s: windows restored in one go would fall under one icon.
const LAUNCHERS_READ: Duration = Duration::from_millis(1700);

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Hash)]
pub(crate) struct Badge {
    pub id: String,
    pub name: String,
    /// A data URL; else the name's first letter on `color`.
    pub image: Option<String>,
    pub color: Option<String>,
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
    badge.hash(&mut hasher);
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

/// Trame's icon with the badge in a disc on its lower right corner, as a PNG.
fn draw(badge: &Badge) -> Result<Vec<u8>> {
    let mut out = decode_rgba(ICON, 0)?;
    let logo = badge.image.as_deref().map(logo).transpose();
    let badge = match logo {
        Ok(Some(logo)) => disc(&logo),
        // a logo that does not decode: the letter still tells the project
        Ok(None) | Err(_) => letter(&badge.name, badge.color.as_deref()),
    };
    let radius = BADGE as f32 / 2.;
    let center = SIDE as f32 - radius;
    for (x, y, pixel) in out.enumerate_pixels_mut() {
        let cut = coverage(x, y, center, radius + RING);
        pixel.0[3] = (f32::from(pixel.0[3]) * (1. - cut)) as u8;
    }
    let at = i64::from(SIDE - BADGE);
    imageops::overlay(&mut out, &round(badge), at, at);
    let mut png = Cursor::new(Vec::new());
    out.write_to(&mut png, ImageFormat::Png)?;
    Ok(png.into_inner())
}

fn logo(src: &str) -> Result<RgbaImage> {
    let url = DataUrl::process(src).map_err(|error| anyhow!("badge: {error:?}"))?;
    let (bytes, _) = url
        .decode_to_vec()
        .map_err(|error| anyhow!("badge: {error:?}"))?;
    decode_rgba(&bytes, BADGE)
}

/// The name's first letter on a colour (`#rrggbb`), black or white by what reads best.
fn letter(name: &str, color: Option<&str>) -> RgbaImage {
    let rgb = color
        .and_then(|hex| hex.strip_prefix('#'))
        .filter(|hex| hex.len() == 6)
        .and_then(|hex| u32::from_str_radix(hex, 16).ok())
        .map_or([0x8a, 0x8d, 0x98], |hex| {
            let [_, rgb @ ..] = hex.to_be_bytes();
            rgb
        });
    let mut out = RgbaImage::from_pixel(BADGE, BADGE, Rgba([rgb[0], rgb[1], rgb[2], 0xff]));
    let glyph = name
        .chars()
        .find(|c| c.is_alphanumeric())
        .and_then(|c| c.to_uppercase().next())
        .and_then(|c| glyph(c, BADGE as f32 * 0.72));
    let Some((width, height, mask)) = glyph else {
        return out;
    };
    let light = 299 * u32::from(rgb[0]) + 587 * u32::from(rgb[1]) + 114 * u32::from(rgb[2]);
    let ink = if light > 140_000 { 0x16 } else { 0xff };
    if let Some(ink) = RgbaImage::from_raw(
        width,
        height,
        mask.iter().flat_map(|&a| [ink, ink, ink, a]).collect(),
    ) {
        let at = |length: u32| (i64::from(BADGE) - i64::from(length)) / 2;
        imageops::overlay(&mut out, &ink, at(width), at(height));
    }
    out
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

/// How much of the pixel the circle around (`center`, `center`) covers.
fn coverage(x: u32, y: u32, center: f32, radius: f32) -> f32 {
    let distance = (x as f32 + 0.5 - center).hypot(y as f32 + 0.5 - center);
    (radius - distance + 0.5).clamp(0., 1.)
}

/// The image filling the badge's disc, or whole on a dark one when it is transparent there.
fn disc(image: &RgbaImage) -> RgbaImage {
    let (width, height) = image.dimensions();
    let fit = |side: u32| {
        let scale = side as f32 / width.max(height).max(1) as f32;
        let sized = |length: u32| ((length as f32 * scale).round() as u32).max(1);
        imageops::resize(
            image,
            sized(width),
            sized(height),
            imageops::FilterType::Lanczos3,
        )
    };
    let radius = BADGE as f32 / 2.;
    let full = fit(BADGE);
    let fills = full.dimensions() == (BADGE, BADGE)
        && full
            .enumerate_pixels()
            .all(|(x, y, pixel)| coverage(x, y, radius, radius * 0.96) < 1. || pixel.0[3] > 250);
    let mut out = RgbaImage::from_pixel(BADGE, BADGE, DISC);
    // 0.7: the square inside the disc
    let image = if fills {
        full
    } else {
        fit((BADGE as f32 * 0.7) as u32)
    };
    let at = |length: u32| i64::from((BADGE - length) / 2);
    imageops::overlay(&mut out, &image, at(image.width()), at(image.height()));
    out
}

fn round(mut badge: RgbaImage) -> RgbaImage {
    let radius = BADGE as f32 / 2.;
    for (x, y, pixel) in badge.enumerate_pixels_mut() {
        pixel.0[3] = (255. * coverage(x, y, radius, radius)) as u8;
    }
    badge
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
    fn the_badge_sits_on_the_lower_right_corner() {
        let center = SIDE - BADGE / 2;
        let own = decode_rgba(ICON, 0).unwrap();
        for (name, badge, middle, side) in [
            (
                "logo",
                badge("Shop", Some("red")),
                [255, 0, 0, 255],
                [255, 0, 0, 255],
            ),
            ("letter", badge("ibis", None), [255; 4], [0, 0, 255, 255]),
            (
                "no letter",
                badge("🛒", None),
                [0, 0, 255, 255],
                [0, 0, 255, 255],
            ),
        ] {
            let icon = decode_rgba(&draw(&badge).unwrap(), 0).unwrap();
            assert_eq!(icon.get_pixel(center, center).0, middle, "{name}");
            assert_eq!(icon.get_pixel(center + 120, center).0, side, "{name}");
            assert_eq!(
                icon.get_pixel(SIDE - BADGE - 8, center).0[3],
                0,
                "{name}: gap"
            );
            assert_eq!(icon.get_pixel(100, 100), own.get_pixel(100, 100), "{name}");
        }
    }
}
