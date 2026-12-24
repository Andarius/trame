#![allow(unsafe_code, reason = "Hermes JSI FFI")]
use crate::{host_url, io::Io};
use std::{
    cell::RefCell,
    ffi::{CStr, CString, c_char},
    fs,
    io::Write,
    path::{Path, PathBuf},
    ptr,
};

struct Connection {
    io: Io,
    base: CString,
    preferences: PathBuf,
    terminal_preferences: crate::terminal::preferences::Preferences,
}

thread_local! {
    static CONNECTION: RefCell<Option<Connection>> = const { RefCell::new(None) };
    static RESULT: RefCell<Option<CString>> = const { RefCell::new(None) };
    static BYTES: RefCell<Vec<Vec<u8>>> = const { RefCell::new(Vec::new()) };
}

/// Sends JS an event that comes with `bytes`, which it takes by index during `turn`.
pub(crate) fn with_bytes(bytes: Vec<Vec<u8>>, turn: impl FnOnce()) {
    BYTES.set(bytes);
    turn();
    BYTES.take();
}

// JSI copies each result before the next call on this thread.
#[allow(
    clippy::needless_pass_by_value,
    reason = "callers hand over a fresh string"
)]
fn result_string(value: String) -> *const c_char {
    RESULT.with_borrow_mut(|slot| {
        slot.insert(CString::new(value.replace('\0', "\\0")).expect("sanitized string"))
            .as_ptr()
    })
}

pub(crate) struct DataHost;

impl DataHost {
    /// Connects the UI to the backend at `base`, whose data dir is `root`.
    pub(crate) fn attach(
        runtime: &tokio::runtime::Handle,
        base: &str,
        root: &Path,
        preferences: PathBuf,
    ) -> Result<(Self, async_channel::Receiver<String>), String> {
        let (io, events) = Io::new(runtime.clone(), base)?;
        let base = CString::new(base).map_err(|e| e.to_string())?;
        let terminal_preferences = crate::terminal::preferences::Preferences::load(root, runtime);
        CONNECTION.with_borrow_mut(|slot| {
            *slot = Some(Connection {
                io,
                base,
                preferences,
                terminal_preferences,
            });
        });
        Ok((Self, events))
    }
}

pub(crate) fn terminal(
    id: &str,
) -> Result<
    (
        crate::terminal::transport::Attachment,
        async_channel::Receiver<crate::terminal::transport::Update>,
    ),
    String,
> {
    CONNECTION.with_borrow(|slot| {
        slot.as_ref()
            .ok_or("No backend connection")?
            .io
            .terminal(id)
    })
}

/// Replaces the transport for a reloaded engine: the old one's requests and sockets end unanswered.
pub(crate) fn reconnect() -> Result<async_channel::Receiver<String>, String> {
    CONNECTION.with_borrow_mut(|slot| {
        let connection = slot.as_mut().ok_or("No backend connection")?;
        let (io, events) = connection.io.renew();
        connection.io = io;
        Ok(events)
    })
}

/// The bound backend's origin, for app pages that must stay on it.
pub(crate) fn base_url() -> Option<String> {
    CONNECTION.with_borrow(|slot| Some(slot.as_ref()?.base.to_str().ok()?.to_owned()))
}

pub(crate) fn set_terminal_preference(key: String, value: String) {
    CONNECTION.with_borrow_mut(|slot| {
        if let Some(connection) = slot {
            connection.terminal_preferences.set(key, value);
        }
    });
}

#[unsafe(no_mangle)]
extern "C" fn terminal_preferences() -> *const c_char {
    CONNECTION.with_borrow(|slot| {
        slot.as_ref().map_or(c"{}".as_ptr(), |c| {
            result_string(c.terminal_preferences.json())
        })
    })
}

impl Drop for DataHost {
    fn drop(&mut self) {
        CONNECTION.with_borrow_mut(Option::take);
    }
}

#[unsafe(no_mangle)]
extern "C" fn data_base() -> *const c_char {
    CONNECTION.with_borrow(|slot| slot.as_ref().map_or(c"".as_ptr(), |c| c.base.as_ptr()))
}

#[unsafe(no_mangle)]
extern "C" fn data_command(
    command: *const c_char,
    body: *const u8,
    body_len: usize,
) -> *const c_char {
    let command = unsafe { CStr::from_ptr(command) }.to_str();
    let body =
        (!body.is_null()).then(|| unsafe { std::slice::from_raw_parts(body, body_len) }.to_vec());
    let result = CONNECTION.with_borrow_mut(|slot| {
        slot.as_mut()
            .ok_or_else(|| "No backend connection".to_string())?
            .io
            .submit(command.map_err(|e| e.to_string())?, body)
    });
    result.err().map_or(ptr::null(), result_string)
}

/// JSI copies the bytes before the event ends.
#[unsafe(no_mangle)]
extern "C" fn data_bytes(index: usize, len: *mut usize) -> *const u8 {
    BYTES.with_borrow(|bytes| {
        bytes.get(index).map_or(ptr::null(), |bytes| {
            unsafe { *len = bytes.len() };
            bytes.as_ptr()
        })
    })
}

#[unsafe(no_mangle)]
extern "C" fn data_url(input: *const c_char) -> *const c_char {
    unsafe { CStr::from_ptr(input) }
        .to_str()
        .ok()
        .and_then(host_url::parse)
        .map_or(ptr::null(), result_string)
}

#[unsafe(no_mangle)]
extern "C" fn data_preferences() -> *const c_char {
    CONNECTION.with_borrow(|slot| {
        let contents = slot.as_ref().and_then(|c| {
            let meta = fs::symlink_metadata(&c.preferences).ok()?;
            (meta.is_file() && meta.len() <= 5_242_880)
                .then(|| fs::read_to_string(&c.preferences).ok())
                .flatten()
        });
        result_string(contents.unwrap_or_else(|| "{}".to_owned()))
    })
}

#[unsafe(no_mangle)]
extern "C" fn data_save_preferences(json: *const c_char) -> *const c_char {
    let bytes = unsafe { CStr::from_ptr(json) }.to_bytes();
    let result = CONNECTION.with_borrow(|slot| -> anyhow::Result<()> {
        let Some(c) = slot.as_ref() else {
            return Ok(());
        };
        anyhow::ensure!(
            bytes.len() <= 5_242_880,
            "Preference storage quota exceeded"
        );
        let mut temp = tempfile::NamedTempFile::new_in(c.preferences.parent().unwrap())?;
        temp.write_all(bytes)?;
        temp.persist(&c.preferences)?;
        Ok(())
    });
    result
        .err()
        .map_or(ptr::null(), |e| result_string(e.to_string()))
}
