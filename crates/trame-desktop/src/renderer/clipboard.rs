// What a paste hands to `onPaste`: the image on the clipboard, or the copied files that are images.
#[cfg(any(target_os = "linux", target_os = "freebsd"))]
mod wayland;

use super::files::{File, copied_image, copied_images};
use gpui::{App, ClipboardEntry, ClipboardItem, Window};
use std::{io::ErrorKind, path::PathBuf};

/// The most bytes one paste reads.
const LIMIT: u64 = 64 * 1024 * 1024;

/// The message of a failed paste, shown to the user.
type Failure = &'static str;
pub(super) const IMAGE_UNREAD: Failure = "The clipboard's image could not be read.";
const IMAGE_TOO_LARGE: Failure = "The clipboard's image is over 64 MB.";
const FILES_UNREAD: Failure = "The copied files could not be read.";
const FILES_TOO_LARGE: Failure = "The copied images are over 64 MB in all.";

pub(super) enum Pasted {
    Files(Vec<File>),
    /// What was copied with files of which none is an image.
    Text(String),
}

/// Reads what is pasted; blocks, so it runs off the UI thread.
pub(super) type Read = Box<dyn FnOnce() -> Result<Pasted, Failure> + Send>;

/// Reads the clipboard's image or copied files; None when its text is to be pasted, if it has any.
pub(super) fn files(window: &Window, cx: &App) -> Option<Read> {
    #[cfg(any(target_os = "linux", target_os = "freebsd"))]
    if let Some(offer) = wayland::Offer::current(window) {
        return offer.files();
    }
    #[cfg(not(any(target_os = "linux", target_os = "freebsd")))]
    let _ = window;
    held(cx.read_from_clipboard()?)
}

fn held(item: ClipboardItem) -> Option<Read> {
    let text = item.text();
    let mut image = None;
    for entry in item.into_entries() {
        match entry {
            ClipboardEntry::ExternalPaths(paths) => {
                return Some(Box::new(move || images(paths.paths(), || Ok(text))));
            }
            ClipboardEntry::Image(entry) => image = Some(entry.bytes),
            ClipboardEntry::String(_) => {}
        }
    }
    let bytes = image.filter(|_| text.is_none())?;
    Some(Box::new(move || self::image(bytes)))
}

fn image(bytes: Vec<u8>) -> Result<Pasted, Failure> {
    if bytes.len() as u64 > LIMIT {
        return Err(IMAGE_TOO_LARGE);
    }
    let file = copied_image(bytes).ok_or(IMAGE_UNREAD)?;
    Ok(Pasted::Files(vec![file]))
}

/// The images among copied files, or the `text` copied with them when none is.
fn images(
    paths: &[PathBuf],
    text: impl FnOnce() -> Result<Option<String>, Failure>,
) -> Result<Pasted, Failure> {
    let (files, errors) = copied_images(paths, LIMIT);
    if files.is_empty() {
        if errors.contains(&ErrorKind::FileTooLarge) {
            return Err(FILES_TOO_LARGE);
        }
        if let Some(text) = text()? {
            return Ok(Pasted::Text(text));
        }
        if !errors.is_empty() {
            return Err(FILES_UNREAD);
        }
    }
    Ok(Pasted::Files(files))
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::{ClipboardString, ExternalPaths, Image, ImageFormat};

    #[test]
    fn a_paste_is_images_text_or_a_failure() {
        let dir = tempfile::tempdir().unwrap();
        let file = |name: &str, bytes: &[u8], size: u64| {
            let path = dir.path().join(name);
            std::fs::write(&path, bytes).unwrap();
            let file = std::fs::File::options().write(true).open(&path).unwrap();
            file.set_len(size).unwrap();
            path
        };
        let png = b"\x89PNG\r\n\x1a\n";
        let shot = file("shot.png", png, 8);
        let large = file("large.png", png, LIMIT + 1);
        let notes = file("notes.txt", b"plain", 5);
        let gone = dir.path().join("gone.png");
        let text = || ClipboardEntry::String(ClipboardString::new("copied".into()));
        let image = |bytes: &[u8]| {
            ClipboardEntry::Image(Image::from_bytes(ImageFormat::Png, bytes.to_vec()))
        };
        let files = |paths: &[&PathBuf]| {
            let paths: Vec<_> = paths.iter().copied().cloned().collect();
            ClipboardEntry::ExternalPaths(ExternalPaths(paths.into()))
        };
        for (entries, expected) in [
            (vec![text()], None),
            (vec![text(), image(png)], None),
            (vec![image(b"\xff\xd8\xff\xe0")], Some(Ok("image/jpeg"))),
            (vec![image(b"cut")], Some(Err(IMAGE_UNREAD))),
            (
                vec![files(&[&large, &notes, &shot]), text()],
                Some(Ok("image/png")),
            ),
            (vec![files(&[&large]), text()], Some(Err(FILES_TOO_LARGE))),
            (vec![files(&[&notes, &gone]), text()], Some(Ok("copied"))),
        ] {
            let pasted = held(ClipboardItem { entries }).map(|read| read());
            let pasted = pasted.as_ref().map(|pasted| match pasted {
                Ok(Pasted::Files(files)) => Ok(files[0].0["type"].as_str().unwrap()),
                Ok(Pasted::Text(text)) => Ok(text.as_str()),
                Err(failure) => Err(*failure),
            });
            assert_eq!(pasted, expected);
        }
        // Dolphin copies files without a text
        assert!(matches!(images(&[gone], || Ok(None)), Err(FILES_UNREAD)));
        assert!(
            matches!(images(&[notes], || Ok(None)), Ok(Pasted::Files(files)) if files.is_empty())
        );
    }
}
