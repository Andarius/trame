// GPUI's Wayland clipboard leaves out copied files and reads images on the UI thread, so a paste asks the compositor.
#![allow(unsafe_code, reason = "GPUI's Wayland display")]
use super::{FILES_UNREAD, Failure, IMAGE_UNREAD, LIMIT, Read, image, images};
use anyhow::Result;
use gpui::Window;
use raw_window_handle::{HasDisplayHandle as _, RawDisplayHandle};
use std::{
    os::fd::{AsFd as _, OwnedFd},
    path::PathBuf,
    sync::Mutex,
    time::Duration,
};
use tokio::{io::AsyncReadExt as _, net::unix::pipe, runtime::Handle, time::timeout};
use wayland_client::{
    Connection, Dispatch, Proxy as _, QueueHandle,
    backend::Backend,
    delegate_noop, event_created_child,
    protocol::{
        wl_data_device::{self, WlDataDevice},
        wl_data_device_manager::WlDataDeviceManager,
        wl_data_offer::{self, WlDataOffer},
        wl_registry::{self, WlRegistry},
        wl_seat::WlSeat,
    },
};

const FILE_LIST: &str = "text/uri-list";
/// The text GPUI pastes.
const TEXT: [&str; 2] = ["text/plain;charset=utf-8", "UTF8_STRING"];
const IMAGES: [&str; 6] = [
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "image/bmp",
    "image/tiff",
];
/// How long the app that copied may stay silent.
const STALL: Duration = Duration::from_secs(4);

/// What the clipboard offers.
pub(super) struct Offer {
    connection: Connection,
    offer: WlDataOffer,
}

impl Offer {
    /// None outside Wayland, or with an empty clipboard.
    pub(super) fn current(window: &Window) -> Option<Self> {
        let RawDisplayHandle::Wayland(display) = window.display_handle().ok()?.as_raw() else {
            return None;
        };
        // SAFETY: the display stays open while its window is, and the `Offer` is gone before this paste's key event ends
        let backend = unsafe { Backend::from_foreign_display(display.display.as_ptr().cast()) };
        let connection = Connection::from_backend(backend);
        let mut queue = connection.new_event_queue();
        let mut state = State::default();
        connection.display().get_registry(&queue.handle(), ());
        queue.roundtrip(&mut state).ok()?;
        let seat = state.seat.take()?;
        let device = state
            .manager
            .take()?
            .get_data_device(&seat, &queue.handle(), ());
        // the compositor tells a new device of the focused app what the clipboard holds
        let told = queue.roundtrip(&mut state);
        device.release();
        seat.release();
        told.ok()?;
        let offer = state.selection?;
        Some(Self { connection, offer })
    }

    pub(super) fn files(&self) -> Option<Read> {
        let types = self.offer.data::<Types>()?.lock().ok()?;
        let kind = kind(&types)?;
        let pasted = self.receive(kind)?;
        if kind != FILE_LIST {
            return Some(Box::new(move || {
                image(read(pasted).map_err(|error| failed(&error, IMAGE_UNREAD))?)
            }));
        }
        let text = TEXT
            .into_iter()
            .find(|text| types.iter().any(|t| t == text));
        // asked for now, as the clipboard may be another one once the files are read
        let text = text.and_then(|text| self.receive(text));
        Some(Box::new(move || {
            let list = read(pasted).map_err(|error| failed(&error, FILES_UNREAD))?;
            images(&paths(&list), || {
                let text = text.map(|text| anyhow::Ok(String::from_utf8(read(text)?)?));
                text.transpose()
                    .map_err(|error| failed(&error, FILES_UNREAD))
            })
        }))
    }

    fn receive(&self, kind: &str) -> Option<OwnedFd> {
        let (reader, writer) = std::io::pipe().ok()?;
        self.offer.receive(kind.into(), writer.as_fd());
        self.connection.flush().ok()?;
        Some(reader.into())
    }
}

impl Drop for Offer {
    fn drop(&mut self) {
        self.offer.destroy();
    }
}

/// The type to read files from; None when the text wins, or there is nothing to paste.
fn kind(types: &[String]) -> Option<&'static str> {
    let offered = |kind: &&str| types.iter().any(|t| t == kind);
    let text = TEXT.iter().any(offered);
    let image = IMAGES.into_iter().find(offered).filter(|_| !text);
    image.or_else(|| Some(FILE_LIST).filter(offered))
}

fn paths(list: &[u8]) -> Vec<PathBuf> {
    String::from_utf8_lossy(list)
        .lines()
        .filter_map(|line| url::Url::parse(line).ok()?.to_file_path().ok())
        .collect()
}

/// The bytes the app that copied writes, up to one past the limit.
fn read(pipe: OwnedFd) -> Result<Vec<u8>> {
    let runtime = Handle::try_current()?;
    runtime.block_on(async {
        let mut pipe = pipe::Receiver::from_owned_fd(pipe)?.take(LIMIT + 1);
        let mut bytes = Vec::new();
        while timeout(STALL, pipe.read_buf(&mut bytes)).await?? > 0 {}
        Ok(bytes)
    })
}

fn failed(error: &anyhow::Error, failure: Failure) -> Failure {
    eprintln!("trame-desktop: clipboard: {error:#}");
    failure
}

#[derive(Default)]
struct State {
    manager: Option<WlDataDeviceManager>,
    seat: Option<WlSeat>,
    selection: Option<WlDataOffer>,
}

/// The types an offer announces.
type Types = Mutex<Vec<String>>;

impl Dispatch<WlRegistry, ()> for State {
    fn event(
        state: &mut Self,
        registry: &WlRegistry,
        event: wl_registry::Event,
        (): &(),
        _: &Connection,
        queue: &QueueHandle<Self>,
    ) {
        if let wl_registry::Event::Global {
            name,
            interface,
            version,
        } = event
        {
            // the first versions whose objects can be released
            match interface.as_str() {
                "wl_data_device_manager" if version >= 2 => {
                    state.manager = Some(registry.bind(name, 2, queue, ()));
                }
                "wl_seat" if version >= 5 && state.seat.is_none() => {
                    state.seat = Some(registry.bind(name, 5, queue, ()));
                }
                _ => {}
            }
        }
    }
}

impl Dispatch<WlDataDevice, ()> for State {
    fn event(
        state: &mut Self,
        _: &WlDataDevice,
        event: wl_data_device::Event,
        (): &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if let wl_data_device::Event::Selection { id } = event {
            state.selection = id;
        }
    }

    event_created_child!(State, WlDataDevice, [
        wl_data_device::EVT_DATA_OFFER_OPCODE => (WlDataOffer, Types::default()),
    ]);
}

impl Dispatch<WlDataOffer, Types> for State {
    fn event(
        _: &mut Self,
        _: &WlDataOffer,
        event: wl_data_offer::Event,
        types: &Types,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if let wl_data_offer::Event::Offer { mime_type } = event
            && let Ok(mut types) = types.lock()
        {
            types.push(mime_type);
        }
    }
}

delegate_noop!(State: WlDataDeviceManager);
delegate_noop!(State: ignore WlSeat);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_paste_reads_an_image_or_files_unless_text_wins() {
        let text = "text/plain;charset=utf-8";
        for (offered, expected) in [
            (
                &["image/bmp", "image/png", "text/html"][..],
                Some("image/png"),
            ),
            (&[text, "text/html", "image/png"], None),
            (&[text], None),
            // Dolphin, then GNOME Files, whose text is the path
            (&[FILE_LIST, "application/x-kde4-urilist"], Some(FILE_LIST)),
            (&[text, FILE_LIST], Some(FILE_LIST)),
            (&["application/x-color"], None),
        ] {
            let offered: Vec<String> = offered.iter().map(ToString::to_string).collect();
            assert_eq!(kind(&offered), expected, "{offered:?}");
        }
        assert_eq!(
            paths(b"# two\r\nfile:///a/shot%20%C3%A9.png\r\nhttps://example.test/b.png\r\n"),
            [PathBuf::from("/a/shot \u{e9}.png")]
        );
    }
}
