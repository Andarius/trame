// What a paste hands to `onPaste`: the image on the clipboard, or the copied files that are images.
#[cfg(any(target_os = "linux", target_os = "freebsd"))]
mod wayland;

use super::files::{copied_image, copied_images};
use gpui::{App, ClipboardEntry, ClipboardItem, Window};
use serde_json::Value;

/// The most bytes one paste reads.
const LIMIT: u64 = 64 * 1024 * 1024;

pub(super) struct Files {
    /// Paste the clipboard's text when none of the copied files is an image.
    pub or_text: bool,
    /// Reads and encodes the images as `PickedFile`s; blocks, so it runs off the UI thread.
    pub read: Box<dyn FnOnce() -> Vec<Value> + Send>,
}

/// The clipboard's image or copied files; None when its text is to be pasted, if it has any.
pub(super) fn files(window: &Window, cx: &App) -> Option<Files> {
    #[cfg(any(target_os = "linux", target_os = "freebsd"))]
    if let Some(offer) = wayland::Offer::current(window) {
        return offer.files();
    }
    #[cfg(not(any(target_os = "linux", target_os = "freebsd")))]
    let _ = window;
    held(cx.read_from_clipboard()?)
}

fn held(item: ClipboardItem) -> Option<Files> {
    let (mut image, mut text) = (None, false);
    for entry in item.into_entries() {
        match entry {
            ClipboardEntry::ExternalPaths(paths) => {
                return Some(Files {
                    or_text: true,
                    read: Box::new(move || copied_images(paths.paths(), LIMIT)),
                });
            }
            ClipboardEntry::Image(entry) => image = Some(entry.bytes),
            ClipboardEntry::String(_) => text = true,
        }
    }
    let bytes = image.filter(|_| !text)?;
    Some(Files {
        or_text: false,
        read: Box::new(move || copied_image(bytes).into_iter().collect()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::{ClipboardString, ExternalPaths, Image, ImageFormat};

    #[test]
    fn text_wins_over_an_image_but_not_over_an_image_file() {
        let dir = tempfile::tempdir().unwrap();
        let shot = dir.path().join("shot.png");
        std::fs::write(&shot, b"\x89PNG\r\n\x1a\n").unwrap();
        let text = || ClipboardEntry::String(ClipboardString::new("shot.png".into()));
        let image = || {
            let bytes = b"\xff\xd8\xff\xe0".to_vec();
            ClipboardEntry::Image(Image::from_bytes(ImageFormat::Png, bytes))
        };
        let files = || ClipboardEntry::ExternalPaths(ExternalPaths(vec![shot.clone()].into()));
        for (entries, expected) in [
            (vec![text()], None),
            (vec![text(), image()], None),
            (vec![image()], Some((false, "image/jpeg"))),
            (vec![files(), text()], Some((true, "image/png"))),
        ] {
            let found = held(ClipboardItem { entries }).map(|f| (f.or_text, (f.read)()));
            let found = found
                .as_ref()
                .map(|(or_text, files)| (*or_text, files[0]["type"].as_str().unwrap()));
            assert_eq!(found, expected);
        }
    }
}
