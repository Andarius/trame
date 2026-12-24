#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "pixel, cell and index values are small and in range"
)]
use super::Host;
use crate::{
    bridge::{Id, ROOT},
    engine::Turn,
};
use gpui::{Context, PathPromptOptions};

use serde_json::{Value, json};
use std::{io::Cursor, path::PathBuf, time::UNIX_EPOCH};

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
            let payload = app
                .background_executor()
                .spawn(async move { read_files(&paths) })
                .await;
            let _ = host.update(app, |host, cx| {
                if host.engine.tree().nodes.contains_key(&id) {
                    host.turn(Turn::Event(id, c"onChange", &payload.to_string()), cx);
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
            let payload = match result {
                Ok((bytes, mime)) => {
                    json!({"request": request, "data": encode_base64(&bytes), "type": mime})
                }
                Err(error) => json!({"request": request, "error": error}),
            };
            let _ = host.update(app, |host, cx| {
                host.turn(Turn::Event(ROOT, c"hostImage", &payload.to_string()), cx);
            });
        })
        .detach();
    }
}

/// The `event.target` of a file input's change: names, types, sizes and base64 bytes.
fn read_files(paths: &[PathBuf]) -> Value {
    let files: Vec<Value> = paths
        .iter()
        .filter_map(|path| {
            let bytes = std::fs::read(path)
                .inspect_err(|error| {
                    eprintln!("trame-desktop: could not read {}: {error}", path.display());
                })
                .ok()?;
            let modified = std::fs::metadata(path)
                .and_then(|meta| meta.modified())
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map_or(0, |time| time.as_millis() as u64);
            Some(json!({
                "name": path.file_name()?.to_string_lossy(),
                "type": mime_type(path),
                "size": bytes.len(),
                "lastModified": modified,
                "data": encode_base64(&bytes),
            }))
        })
        .collect();
    let value = files
        .first()
        .and_then(|file| file["name"].as_str())
        .map_or_else(String::new, |name| format!("C:\\fakepath\\{name}"));
    json!({ "target": { "value": value, "files": files } })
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

fn encode_base64(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = chunk
            .iter()
            .enumerate()
            .fold(0u32, |n, (i, b)| n | u32::from(*b) << (16 - 8 * i));
        for i in 0..4 {
            out.push(if i <= chunk.len() {
                BASE64[(n >> (18 - 6 * i) & 63) as usize] as char
            } else {
                '='
            });
        }
    }
    out
}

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
    fn base64_round_trips() {
        for (bytes, text) in [
            (&b""[..], ""),
            (b"f", "Zg=="),
            (b"fo", "Zm8="),
            (b"foo", "Zm9v"),
            (b"\xff\x00\x10", "/wAQ"),
        ] {
            assert_eq!(encode_base64(bytes), text);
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
        let target = &read_files(&[path, missing])["target"];
        assert_eq!(target["value"], "C:\\fakepath\\Face.PNG");
        let files = target["files"].as_array().unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0]["type"], "image/png");
        assert_eq!(files[0]["size"], 3);
        assert_eq!(files[0]["data"], "cG5n");
        assert_eq!(mime_type(std::path::Path::new("notes")), "");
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
