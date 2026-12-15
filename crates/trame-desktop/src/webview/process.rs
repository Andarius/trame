#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_precision_loss,
    clippy::cast_sign_loss,
    reason = "pixel, cell and index values are small and in range"
)]
use super::{Command, Event, Update, document};
use anyhow::{Context, ensure};
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::HashMap,
    fs,
    io::{BufReader, Read, Write},
    os::unix::fs::PermissionsExt,
    process::{ChildStdin, Stdio},
    sync::{Arc, Mutex, mpsc},
    thread,
};

pub(super) struct Worker(mpsc::Sender<Command>);

// App pages send damaged rectangles: the reader keeps each page's whole frame.
type Frames = Arc<Mutex<HashMap<u64, image::RgbaImage>>>;

impl Worker {
    /// Starts the helper; `app` runs it for loopback plugin pages, with network access.
    pub(super) fn start(events: async_channel::Sender<Event>, app: bool) -> anyhow::Result<Self> {
        let dir = tempfile::Builder::new()
            .prefix("trame-webview-")
            .tempdir()?;
        let path = dir.path().join("trame-webview");
        fs::write(
            &path,
            include_bytes!(concat!(env!("OUT_DIR"), "/trame-webview")),
        )?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700))?;
        let mut child = std::process::Command::new(path)
            .args(app.then_some("--app"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        // AppKit faults if its executable goes before launch: the macOS helper removes its own copy
        if cfg!(target_os = "macos") {
            let _ = dir.keep();
        } else {
            drop(dir);
        }
        let stdout = child.stdout.take().context("missing worker stdout")?;
        let stdin = child.stdin.take().context("missing worker stdin")?;
        let (tx, rx) = mpsc::channel();
        let replies = events.clone();
        let frames = Frames::default();
        let kept = frames.clone();
        thread::spawn(move || {
            if let Err(e) = write_commands(stdin, rx, replies, kept) {
                eprintln!("Webview command stream closed: {e}");
            }
        });
        thread::spawn(move || {
            let mut stream = BufReader::new(stdout);
            while let Ok(updates) = read_event(&mut stream, &frames) {
                if updates
                    .into_iter()
                    .any(|event| events.send_blocking(event).is_err())
                {
                    break;
                }
            }
            let _ = child.kill();
            let status = child.wait();
            eprintln!("WebKit helper stopped: {status:?}");
            let _ = events.send_blocking(Event::Closed(
                "WebKit could not keep the preview open".into(),
                app,
            ));
        });
        Ok(Self(tx))
    }
    pub(super) fn send(&self, command: Command) {
        let _ = self.0.send(command);
    }

    pub(super) fn sender(&self) -> mpsc::Sender<Command> {
        self.0.clone()
    }
}

#[allow(clippy::needless_pass_by_value, reason = "owned by the writer thread")]
fn write_commands(
    mut stdin: ChildStdin,
    rx: mpsc::Receiver<Command>,
    events: async_channel::Sender<Event>,
    frames: Frames,
) -> anyhow::Result<()> {
    let mut queue = std::collections::VecDeque::new();
    while let Ok(first) = rx.recv() {
        queue.push_back(first);
        queue.extend(rx.try_iter());
        while let Some(command) = queue.pop_front() {
            // a later pointer motion supersedes this one
            if let Command::Motion { id, .. } = command
                && matches!(queue.front(), Some(Command::Motion { id: next, .. }) if *next == id)
            {
                continue;
            }
            write_command(&mut stdin, command, &events, &frames)?;
        }
    }
    Ok(())
}

fn write_command(
    stdin: &mut ChildStdin,
    command: Command,
    events: &async_channel::Sender<Event>,
    frames: &Frames,
) -> anyhow::Result<()> {
    {
        let data = match command {
            Command::Load {
                id,
                html,
                src,
                kind,
                dark,
                width,
                height,
            } => match document::document(html.as_deref(), src.as_deref(), kind.as_deref(), dark) {
                Ok(doc) => json!({"op":"load","id":id,"html":doc,"width":width,"height":height}),
                Err(e) => {
                    let _ = events.send_blocking(Event::Update(id, Update::Error(e.to_string())));
                    return Ok(());
                }
            },
            Command::App {
                id,
                url,
                scope,
                dark,
                width,
                height,
                scale,
            } => json!({"op":"app","id":id,"url":url,"scope":scope,"dark":dark,
                "width":width,"height":height,"scale":scale}),
            Command::Resize {
                id,
                width,
                height,
                scale,
            } => {
                json!({"op":"resize","id":id,"width":width,"height":height,"scale":scale})
            }
            Command::Key { id, key, shift } => json!({"op":"key", "id":id,"key":key,"shift":shift}),
            Command::Remove(id) => {
                frames.lock().unwrap().remove(&id);
                json!({"op":"remove","id":id})
            }
            Command::Click { id, x, y } => json!({"op":"click","id":id,"x":x,"y":y}),
            Command::Keystroke {
                id,
                key,
                paste,
                seq,
            } => json!({"op":"keystroke","id":id,
                "keyval":key.keyval,"char":key.ch,"mods":key.mods,"paste":paste,"seq":seq}),
            Command::Text { id, text, seq } => json!({"op":"text","id":id,"text":text,"seq":seq}),
            Command::Button {
                id,
                press,
                button,
                x,
                y,
                mods,
                seq,
            } => json!({"op":"button","id":id,"press":press,"button":button,"x":x,"y":y,
                "mods":mods,"seq":seq}),
            Command::Motion { id, x, y, mods } => {
                json!({"op":"motion","id":id,"x":x,"y":y,"mods":mods})
            }
            Command::Scroll {
                id,
                x,
                y,
                dx,
                dy,
                mods,
                seq,
            } => json!({"op":"scroll","id":id,"x":x,"y":y,"dx":dx,"dy":dy,"mods":mods,"seq":seq}),
            Command::Leave { id, x, y } => json!({"op":"leave","id":id,"x":x,"y":y}),
            Command::Focus { id, focused } => json!({"op":"focus","id":id,"focused":focused}),
        };
        let mut bytes = serde_json::to_vec(&data)?;
        bytes.push(b'\n');
        if bytes.len() > 64 * 1024 * 1024 {
            if let Some(id) = data["id"].as_u64() {
                let _ = events.send_blocking(Event::Update(
                    id,
                    Update::Error("Encoded block exceeds 64 MiB".into()),
                ));
            }
            return Ok(());
        }
        stdin.write_all(&bytes)?;
    }
    Ok(())
}

#[derive(Deserialize)]
struct Header {
    id: u64,
    #[serde(flatten)]
    event: WireEvent,
}
#[derive(Deserialize)]
#[serde(tag = "event", rename_all = "lowercase")]
enum WireEvent {
    Frame {
        width: u32,
        height: u32,
        #[serde(flatten)]
        patch: Option<Patch>,
    },
    Height {
        height: u32,
    },
    Message {
        message: String,
    },
    Error {
        message: String,
    },
    Location {
        url: String,
    },
    Cursor {
        cursor: String,
    },
    Open {
        url: String,
    },
    Clipboard {
        text: String,
    },
}

/// An app page's damaged rectangle, and the input it answers.
#[derive(Deserialize)]
struct Patch {
    x: u32,
    y: u32,
    w: u32,
    h: u32,
    seq: u64,
    input_us: u64,
}

fn read_event(stream: &mut impl Read, frames: &Frames) -> anyhow::Result<Vec<Event>> {
    let mut prefix = [0; 4];
    stream.read_exact(&mut prefix)?;
    let length = u32::from_le_bytes(prefix);
    ensure!(
        length > 0 && length <= 512 * 1024,
        "Invalid WebKit event length"
    );
    let mut header = vec![0; length as usize];
    stream.read_exact(&mut header)?;
    let header: Header = serde_json::from_slice(&header)?;
    let update = match header.event {
        WireEvent::Frame {
            width,
            height,
            patch,
        } => {
            ensure!(
                width > 0
                    && height > 0
                    && width <= 4096
                    && height <= 4096
                    && width * height <= 8_388_608,
                "Invalid frame size"
            );
            let Some(patch) = patch else {
                let mut pixels = vec![0; (width * height * 4) as usize];
                stream.read_exact(&mut pixels)?;
                let image =
                    image::RgbaImage::from_raw(width, height, pixels).context("Invalid frame")?;
                return Ok(vec![Event::Update(
                    header.id,
                    Update::Frame(Arc::new(gpui::RenderImage::new([image::Frame::new(image)]))),
                )]);
            };
            ensure!(
                patch.w > 0
                    && patch.h > 0
                    && patch.x + patch.w <= width
                    && patch.y + patch.h <= height,
                "Invalid frame patch"
            );
            let mut pixels = vec![0; (patch.w * patch.h * 4) as usize];
            stream.read_exact(&mut pixels)?;
            let rect =
                image::RgbaImage::from_raw(patch.w, patch.h, pixels).context("Invalid frame")?;
            let mut frames = frames.lock().unwrap();
            let whole = (patch.x, patch.y, patch.w, patch.h) == (0, 0, width, height);
            if whole {
                frames.insert(header.id, rect);
            } else {
                match frames.get_mut(&header.id) {
                    Some(frame) if frame.dimensions() == (width, height) => {
                        image::imageops::replace(frame, &rect, patch.x.into(), patch.y.into());
                    }
                    // a resized page sends a whole frame next
                    _ => return Ok(vec![]),
                }
            }
            let frame = frames[&header.id].clone();
            let image = Arc::new(gpui::RenderImage::new([image::Frame::new(frame)]));
            let mut updates = vec![Event::Update(header.id, Update::Frame(image))];
            if patch.seq > 0 {
                updates.push(Event::Update(
                    header.id,
                    Update::Answered {
                        seq: patch.seq,
                        helper_ms: patch.input_us as f64 / 1000.,
                        read: std::time::Instant::now(),
                    },
                ));
            }
            return Ok(updates);
        }
        WireEvent::Message { message } => Update::Message(
            serde_json::from_str(&message).unwrap_or(serde_json::Value::String(message)),
        ),
        WireEvent::Error { message } => Update::Error(message),
        WireEvent::Height { height } => Update::Height(height.clamp(1, 4096)),
        WireEvent::Location { url } => Update::Location(url),
        WireEvent::Cursor { cursor } => Update::Cursor(cursor),
        WireEvent::Open { url } => Update::Open(url),
        WireEvent::Clipboard { text } => Update::Clipboard(text),
    };
    Ok(vec![Event::Update(header.id, update)])
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    /// Loads `html` in a `width`×`height` view and returns the first update `pick` accepts.
    fn first_update<T>(
        html: &str,
        (width, height): (u32, u32),
        mut pick: impl FnMut(Update) -> Option<T>,
    ) -> T {
        let (events, rx) = async_channel::bounded(16);
        let worker = Worker::start(events, false).unwrap();
        worker.send(Command::Load {
            id: 1,
            html: Some(html.into()),
            src: None,
            kind: None,
            dark: true,
            width,
            height,
        });
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        rt.block_on(async {
            tokio::time::timeout(Duration::from_secs(20), async {
                loop {
                    match rx.recv().await.unwrap() {
                        Event::Closed(error, _) | Event::Update(_, Update::Error(error)) => {
                            panic!("{error}")
                        }
                        Event::Update(1, update) => {
                            if let Some(found) = pick(update) {
                                return found;
                            }
                        }
                        Event::Update(..) => {}
                    }
                }
            })
            .await
            .expect("timed out waiting for the helper")
        })
    }

    fn frame(
        id: u64,
        (width, height): (u32, u32),
        (x, y, w, h): (u32, u32, u32, u32),
        seq: u64,
        fill: u8,
    ) -> Vec<u8> {
        let header =
            json!({"id":id,"event":"frame","width":width,"height":height,"x":x,"y":y,"w":w,"h":h,
            "seq":seq,"input_us":2500})
            .to_string();
        let mut bytes = (header.len() as u32).to_le_bytes().to_vec();
        bytes.extend(header.as_bytes());
        bytes.extend(std::iter::repeat_n(fill, (w * h * 4) as usize));
        bytes
    }

    #[test]
    fn app_frames_patch_the_whole_frame_and_answer_their_input() {
        let frames = Frames::default();
        let mut stream = std::io::Cursor::new(
            [
                frame(7, (2, 2), (1, 1, 1, 1), 0, 9),
                frame(7, (2, 2), (0, 0, 2, 2), 0, 1),
                frame(7, (2, 2), (1, 1, 1, 1), 4, 2),
            ]
            .concat(),
        );
        assert!(
            read_event(&mut stream, &frames).unwrap().is_empty(),
            "a patch before any whole frame"
        );
        assert_eq!(read_event(&mut stream, &frames).unwrap().len(), 1);
        let updates = read_event(&mut stream, &frames).unwrap();
        let [
            Event::Update(7, Update::Frame(image)),
            Event::Update(
                7,
                Update::Answered {
                    seq: 4, helper_ms, ..
                },
            ),
        ] = &updates[..]
        else {
            panic!("expected a frame and its answer");
        };
        assert_eq!(*helper_ms, 2.5);
        let bytes = image.as_bytes(0).unwrap();
        assert_eq!(&bytes[..4], [1; 4]);
        assert_eq!(&bytes[12..], [2; 4]);
    }

    #[test]
    #[ignore = "requires a display and WebKit process sandbox"]
    fn report_content_has_an_opaque_origin_and_no_network() {
        let html = r"<script>
            addEventListener('securitypolicyviolation', e => {
                trame.postMessage([self.origin, e.effectiveDirective, typeof RTCPeerConnection]);
            }, {once:true});
            fetch('https://example.invalid/blocked').catch(() => {});
        </script>";
        let payload = first_update(html, (100, 80), |update| match update {
            Update::Message(payload) => Some(payload),
            _ => None,
        });
        assert_eq!(payload, json!(["null", "connect-src", "undefined"]));
    }

    // WebKit snapshots in device pixels: also run it on a scaled Wayland output.
    #[test]
    #[ignore = "requires a display and WebKit process sandbox"]
    fn snapshots_reach_the_host_at_any_display_scale() {
        let html = "<style>:root{background:#f00}</style>";
        let image = first_update(html, (200, 96), |update| match update {
            Update::Frame(image) => Some(image),
            _ => None,
        });
        let size = image.size(0);
        let (width, height) = (size.width.0 as u32, size.height.0 as u32);
        assert!(
            width >= 200 && (width * 96).abs_diff(height * 200) <= 296,
            "{width}×{height}"
        );
        let bytes = image.as_bytes(0).unwrap();
        let center = ((height / 2 * width + width / 2) * 4) as usize;
        assert_eq!(&bytes[center..center + 4], [0, 0, 255, 255]);
    }
}
