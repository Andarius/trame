#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "pixel, cell and index values are small and in range"
)]
use super::Host;
use crate::{
    bridge::{Id, ROOT},
    data_host::with_bytes,
    engine::Turn,
};
use gpui::{Context, PathPromptOptions};

use serde_json::{Value, json};
use std::{
    io::{Cursor, ErrorKind, Read as _},
    path::PathBuf,
    time::{SystemTime, UNIX_EPOCH},
};

// Tests and headless captures pick these paths instead of opening the dialog.
const PICK_OVERRIDE: &str = "TRAME_DESKTOP_PICK_FILES";
const SAVE_OVERRIDE: &str = "TRAME_DESKTOP_SAVE_PATH";

impl Host {
    /// Opens the file dialog for an `<input type="file">` and sends `onChange` with the chosen files.
    pub(super) fn pick_files(&mut self, id: Id, cx: &mut Context<Self>) {
        let Some(node) = self.engine.tree().nodes.get(&id) else {
            return;
        };
        if node.props.disabled {
            return;
        }
        let chosen = std::env::var_os(PICK_OVERRIDE);
        let dialog = chosen.is_none().then(|| {
            cx.prompt_for_paths(PathPromptOptions {
                files: true,
                directories: false,
                multiple: node.props.multiple,
                prompt: None,
            })
        });
        cx.spawn(async move |host, app| {
            let paths: Vec<PathBuf> = match (chosen, dialog) {
                (Some(list), _) => std::env::split_paths(&list).collect(),
                (None, Some(dialog)) => match dialog.await {
                    Ok(Ok(Some(paths))) => paths,
                    Ok(Err(error)) => {
                        eprintln!("trame-desktop: file dialog failed: {error}");
                        return;
                    }
                    _ => return,
                },
                (None, None) => return,
            };
            if paths.is_empty() {
                return;
            }
            let (payload, bytes) = app
                .background_executor()
                .spawn(async move { read_files(&paths) })
                .await;
            let _ = host.update(app, |host, cx| {
                if host.engine.tree().nodes.contains_key(&id) {
                    with_bytes(bytes, || {
                        host.turn(Turn::Event(id, c"onChange", &payload.to_string()), cx);
                    });
                }
            });
        })
        .detach();
    }

    /// Asks where to save a square PNG of an image or SVG, writes it, and answers with a `hostSave` event.
    #[allow(
        clippy::unused_self,
        clippy::needless_pass_by_value,
        reason = "host-op signature; the request moves into a task"
    )]
    pub(super) fn save_image(
        &mut self,
        request: u64,
        data: String,
        mime: String,
        size: u32,
        name: String,
        cx: &mut Context<Self>,
    ) {
        let chosen = std::env::var_os(SAVE_OVERRIDE).map(PathBuf::from);
        let dialog = chosen.is_none().then(|| {
            let directory = std::env::var_os("HOME").map_or_else(std::env::temp_dir, PathBuf::from);
            let directory = Some(directory.join("Downloads"))
                .filter(|d| d.is_dir())
                .unwrap_or(directory);
            cx.prompt_for_new_path(&directory, Some(&name))
        });
        cx.spawn(async move |host, app| {
            let path = match (chosen, dialog) {
                (Some(path), _) => Some(path),
                (None, Some(dialog)) => match dialog.await {
                    Ok(Ok(path)) => path,
                    Ok(Err(error)) => {
                        let payload = json!({"request": request, "error": error.to_string()});
                        let _ = host.update(app, |host, cx| {
                            host.turn(Turn::Event(ROOT, c"hostSave", &payload.to_string()), cx);
                        });
                        return;
                    }
                    Err(_) => None,
                },
                (None, None) => None,
            };
            let result = match path {
                Some(path) => {
                    app.background_executor()
                        .spawn(async move {
                            let bytes = decode_base64(&data).ok_or("invalid base64 image data")?;
                            save_icon(&bytes, mime == "image/svg+xml", size, &path).map(|()| true)
                        })
                        .await
                }
                None => Ok(false),
            };
            let payload = match result {
                Ok(saved) => json!({"request": request, "saved": saved}),
                Err(error) => json!({"request": request, "error": error}),
            };
            let _ = host.update(app, |host, cx| {
                host.turn(Turn::Event(ROOT, c"hostSave", &payload.to_string()), cx);
            });
        })
        .detach();
    }

    /// Asks where to save UTF-8 text, writes it, and answers with a `hostSave` event.
    #[allow(
        clippy::unused_self,
        clippy::needless_pass_by_value,
        reason = "host-op signature; the request moves into a task"
    )]
    pub(super) fn save_file(
        &mut self,
        request: u64,
        data: String,
        name: String,
        cx: &mut Context<Self>,
    ) {
        let chosen = std::env::var_os(SAVE_OVERRIDE).map(PathBuf::from);
        let dialog = chosen.is_none().then(|| {
            let directory = std::env::var_os("HOME").map_or_else(std::env::temp_dir, PathBuf::from);
            let directory = Some(directory.join("Downloads"))
                .filter(|d| d.is_dir())
                .unwrap_or(directory);
            cx.prompt_for_new_path(&directory, Some(&name))
        });
        cx.spawn(async move |host, app| {
            let path = match (chosen, dialog) {
                (Some(path), _) => Some(path),
                (None, Some(dialog)) => match dialog.await {
                    Ok(Ok(path)) => path,
                    Ok(Err(error)) => {
                        let payload = json!({"request": request, "error": error.to_string()});
                        let _ = host.update(app, |host, cx| {
                            host.turn(Turn::Event(ROOT, c"hostSave", &payload.to_string()), cx);
                        });
                        return;
                    }
                    Err(_) => None,
                },
                (None, None) => None,
            };
            let result = match path {
                Some(path) => {
                    app.background_executor()
                        .spawn(async move {
                            std::fs::write(&path, data.as_bytes())
                                .map(|()| true)
                                .map_err(|e| e.to_string())
                        })
                        .await
                }
                None => Ok(false),
            };
            let payload = match result {
                Ok(saved) => json!({"request": request, "saved": saved}),
                Err(error) => json!({"request": request, "error": error}),
            };
            let _ = host.update(app, |host, cx| {
                host.turn(Turn::Event(ROOT, c"hostSave", &payload.to_string()), cx);
            });
        })
        .detach();
    }

    /// Downscales an encoded image off the main thread and answers with a `hostImage` event.
    #[allow(
        clippy::unused_self,
        clippy::needless_pass_by_value,
        reason = "host-op signature; the request moves into a task"
    )]
    pub(super) fn resize_image(
        &mut self,
        request: u64,
        data: String,
        max_side: u32,
        mime: String,
        quality: Option<f32>,
        cx: &mut Context<Self>,
    ) {
        cx.spawn(async move |host, app| {
            let result = app
                .background_executor()
                .spawn(async move {
                    let bytes = decode_base64(&data).ok_or("invalid base64 image data")?;
                    resize(&bytes, max_side, &mime, quality.unwrap_or(0.92))
                })
                .await;
            let (payload, bytes) = match result {
                Ok((bytes, mime)) => (json!({"request": request, "type": mime}), vec![bytes]),
                Err(error) => (json!({"request": request, "error": error}), Vec::new()),
            };
            let _ = host.update(app, |host, cx| {
                with_bytes(bytes, || {
                    host.turn(Turn::Event(ROOT, c"hostImage", &payload.to_string()), cx);
                });
            });
        })
        .detach();
    }
}

/// The `event.target` of a file input's change, and each file's bytes.
fn read_files(paths: &[PathBuf]) -> (Value, Vec<Vec<u8>>) {
    let (files, bytes): (Vec<Value>, Vec<_>) = paths
        .iter()
        .filter_map(|path| {
            let bytes = std::fs::read(path)
                .inspect_err(|error| {
                    eprintln!("trame-desktop: could not read {}: {error}", path.display());
                })
                .ok()?;
            let modified = std::fs::metadata(path).and_then(|meta| meta.modified());
            let name = path.file_name()?.to_string_lossy();
            Some(file(&name, mime_type(path), bytes, modified.ok()))
        })
        .unzip();
    let value = files
        .first()
        .and_then(|file| file["name"].as_str())
        .map_or_else(String::new, |name| format!("C:\\fakepath\\{name}"));
    let payload = json!({ "target": { "value": value, "files": files } });
    (payload, bytes)
}

/// A `PickedFile` of the reconciler, and the bytes that come with it.
pub(super) type File = (Value, Vec<u8>);

fn file(name: &str, mime: &str, bytes: Vec<u8>, modified: Option<SystemTime>) -> File {
    let modified = modified
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |time| time.as_millis() as u64);
    let about = json!({
        "name": name,
        "type": mime,
        "lastModified": modified,
    });
    (about, bytes)
}

/// The images among copied files, at most `limit` bytes in all, and why others could not be read.
pub(super) fn copied_images(paths: &[PathBuf], mut limit: u64) -> (Vec<File>, Vec<ErrorKind>) {
    let mut read = |path: &PathBuf| -> std::io::Result<Option<File>> {
        // not a pipe or a device, whose open or read may never end
        let meta = std::fs::metadata(path)?;
        if !meta.is_file() {
            return Ok(None);
        }
        let mut source = std::fs::File::open(path)?.take(meta.len());
        let mut bytes = Vec::new();
        source.by_ref().take(64).read_to_end(&mut bytes)?;
        let (Some(mime), Some(name)) = (image_type(&bytes), path.file_name()) else {
            return Ok(None);
        };
        if meta.len() > limit {
            return Err(ErrorKind::FileTooLarge.into());
        }
        source.read_to_end(&mut bytes)?;
        limit -= meta.len();
        let name = name.to_string_lossy();
        Ok(Some(file(&name, mime, bytes, meta.modified().ok())))
    };
    let (mut files, mut errors) = (Vec::new(), Vec::new());
    for path in paths {
        match read(path) {
            Ok(file) => files.extend(file),
            Err(error) => {
                eprintln!("trame-desktop: could not paste {}: {error}", path.display());
                errors.push(error.kind());
            }
        }
    }
    (files, errors)
}

/// An image copied by itself, named as browsers do. TIFF, which some macOS apps copy, and BMP become PNG.
pub(super) fn copied_image(bytes: Vec<u8>) -> Option<File> {
    let (bytes, mime) = match image_type(&bytes) {
        Some("image/tiff" | "image/bmp") => resize(&bytes, u32::MAX, "image/png", 1.).ok()?,
        mime => (bytes, mime?),
    };
    let name = mime.replace('/', ".");
    Some(file(&name, mime, bytes, Some(SystemTime::now())))
}

/// An image's MIME type, from its first bytes.
fn image_type(bytes: &[u8]) -> Option<&'static str> {
    use image::ImageFormat::{Avif, Bmp, Gif, Jpeg, Png, Tiff, WebP};
    image::guess_format(bytes)
        .ok()
        .filter(|format| matches!(format, Png | Jpeg | WebP | Gif | Bmp | Tiff | Avif))
        .map(|format| format.to_mime_type())
}

/// The MIME type a browser reports for a picked file, from its extension.
fn mime_type(path: &std::path::Path) -> &'static str {
    let extension = path
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "pdf" => "application/pdf",
        "json" => "application/json",
        "txt" => "text/plain",
        "md" => "text/markdown",
        "csv" => "text/csv",
        "html" | "htm" => "text/html",
        _ => "",
    }
}

/// Fits an image within `max_side` pixels and encodes it as `mime`; PNG when that can't be written.
fn resize(
    bytes: &[u8],
    max_side: u32,
    mime: &str,
    quality: f32,
) -> Result<(Vec<u8>, &'static str), String> {
    use image::{ImageFormat, codecs::jpeg::JpegEncoder, imageops::FilterType};
    let image = image::load_from_memory(bytes).map_err(|e| e.to_string())?;
    let max_side = max_side.max(1);
    let image = if image.width().max(image.height()) > max_side {
        image.resize(max_side, max_side, FilterType::Triangle)
    } else {
        image
    };
    let mut out = Cursor::new(Vec::new());
    let mime = match mime {
        "image/jpeg" => {
            let quality = (quality.clamp(0.0, 1.0) * 100.0).round().max(1.0) as u8;
            image
                .to_rgb8()
                .write_with_encoder(JpegEncoder::new_with_quality(&mut out, quality))
                .map_err(|e| e.to_string())?;
            "image/jpeg"
        }
        "image/webp" => {
            image
                .to_rgba8()
                .write_to(&mut out, ImageFormat::WebP)
                .map_err(|e| e.to_string())?;
            "image/webp"
        }
        _ => {
            image
                .write_to(&mut out, ImageFormat::Png)
                .map_err(|e| e.to_string())?;
            "image/png"
        }
    };
    Ok((out.into_inner(), mime))
}

/// Draws an image or SVG to cover a `size` square and writes it to `path` as PNG.
fn save_icon(bytes: &[u8], svg: bool, size: u32, path: &std::path::Path) -> Result<(), String> {
    let size = size.clamp(1, 4096);
    let image = if svg {
        super::media::decode_svg(bytes, 0).map_err(|e| e.to_string())?
    } else {
        image::load_from_memory(bytes)
            .map_err(|e| e.to_string())?
            .into_rgba8()
    };
    image::DynamicImage::ImageRgba8(image)
        .resize_to_fill(size, size, image::imageops::FilterType::Triangle)
        .save_with_format(path, image::ImageFormat::Png)
        .map_err(|e| e.to_string())
}

const BASE64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn decode_base64(text: &str) -> Option<Vec<u8>> {
    let text = text.trim_end_matches('=');
    let mut out = Vec::with_capacity(text.len() * 3 / 4);
    let (mut buffer, mut bits) = (0u32, 0);
    for byte in text.bytes() {
        let value = BASE64.iter().position(|b| *b == byte)? as u32;
        buffer = buffer << 6 | value;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buffer >> bits) as u8);
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_decodes() {
        for (bytes, text) in [
            (&b""[..], ""),
            (b"f", "Zg=="),
            (b"fo", "Zm8="),
            (b"foo", "Zm9v"),
            (b"\xff\x00\x10", "/wAQ"),
        ] {
            assert_eq!(decode_base64(text).as_deref(), Some(bytes));
        }
        assert_eq!(decode_base64("Zm9v!"), None);
    }

    #[test]
    fn picked_files_carry_browser_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("Face.PNG");
        std::fs::write(&path, b"png").unwrap();
        let missing = dir.path().join("gone.txt");
        let (payload, bytes) = read_files(&[path, missing]);
        let target = &payload["target"];
        assert_eq!(target["value"], "C:\\fakepath\\Face.PNG");
        let files = target["files"].as_array().unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0]["type"], "image/png");
        assert_eq!(bytes, [b"png"]);
        assert_eq!(mime_type(std::path::Path::new("notes")), "");
    }

    #[test]
    fn copied_files_are_images_by_their_bytes_within_the_limit() {
        let dir = tempfile::tempdir().unwrap();
        let file = |name: &str, bytes: &[u8]| {
            let path = dir.path().join(name);
            std::fs::write(&path, bytes).unwrap();
            path
        };
        let paths = [
            file("text.png", b"P1 not a picture"),
            dir.path().to_path_buf(),
            dir.path().join("gone.png"),
            file("large.gif", &[b"GIF89a".as_slice(), &[0; 100]].concat()),
            file("photo.png", b"\xff\xd8\xff\xe0 jpeg"),
            file("shot", b"\x89PNG\r\n\x1a\n"),
            file("over.gif", b"GIF89a"),
        ];
        let (files, errors) = copied_images(&paths, 20);
        let names: Vec<_> = files
            .iter()
            .map(|(file, bytes)| format!("{} {} {}", file["name"], file["type"], bytes.len()))
            .collect();
        assert_eq!(
            names,
            [r#""photo.png" "image/jpeg" 9"#, r#""shot" "image/png" 8"#]
        );
        assert_eq!(
            errors,
            [
                ErrorKind::NotFound,
                ErrorKind::FileTooLarge,
                ErrorKind::FileTooLarge
            ]
        );
    }

    #[test]
    fn a_copied_tiff_becomes_a_png() {
        let mut tiff = Cursor::new(Vec::new());
        image::RgbImage::new(3, 2)
            .write_to(&mut tiff, image::ImageFormat::Tiff)
            .unwrap();
        let (file, _) = copied_image(tiff.into_inner()).unwrap();
        assert_eq!(
            (&file["name"], &file["type"]),
            (&json!("image.png"), &json!("image/png"))
        );
        assert!(copied_image(b"<svg/>".to_vec()).is_none());
    }

    #[test]
    fn saves_a_square_png_of_an_svg_or_a_picture() {
        let dir = tempfile::tempdir().unwrap();
        let svg = br##"<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#ff0000"/></svg>"##;
        let mut wide = Cursor::new(Vec::new());
        image::RgbImage::from_pixel(80, 40, image::Rgb([0, 0, 255]))
            .write_to(&mut wide, image::ImageFormat::Png)
            .unwrap();
        for (name, bytes, is_svg, pixel) in [
            ("svg.png", svg.to_vec(), true, [255, 0, 0, 255]),
            ("picture.png", wide.into_inner(), false, [0, 0, 255, 255]),
        ] {
            let path = dir.path().join(name);
            save_icon(&bytes, is_svg, 32, &path).unwrap();
            let saved = image::open(&path).unwrap().into_rgba8();
            assert_eq!(saved.dimensions(), (32, 32));
            assert_eq!(saved.get_pixel(16, 16).0, pixel);
        }
        assert!(save_icon(b"not an image", false, 32, &dir.path().join("bad.png")).is_err());
    }

    #[test]
    fn resizes_within_the_longest_side() {
        let mut png = Cursor::new(Vec::new());
        image::RgbImage::from_pixel(800, 400, image::Rgb([200, 80, 40]))
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        let png = png.into_inner();
        for (mime, expected) in [
            ("image/jpeg", "image/jpeg"),
            ("image/webp", "image/webp"),
            ("image/heic", "image/png"),
        ] {
            let (bytes, kind) = resize(&png, 512, mime, 0.9).unwrap();
            assert_eq!(kind, expected);
            let image = image::load_from_memory(&bytes).unwrap();
            assert_eq!((image.width(), image.height()), (512, 256));
        }
        let (bytes, _) = resize(&png, 1024, "image/png", 0.9).unwrap();
        assert_eq!(image::load_from_memory(&bytes).unwrap().width(), 800);
        assert!(resize(b"not an image", 64, "image/png", 0.9).is_err());
    }
}
