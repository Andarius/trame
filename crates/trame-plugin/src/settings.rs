use crate::{ENV_HOST, db::call_on};
use serde_json::{Value, json};
use std::{
    os::unix::net::UnixStream,
    path::Path,
    sync::{Mutex, PoisonError},
    time::Duration,
};

/// This plugin's own slice, asked of Trame each time: it owns the file, and may be asked from
/// any thread. `{}` (so not enabled) when Trame is gone.
pub fn plugin(_path: &Path, _id: &str) -> Value {
    static HOST: Mutex<Option<UnixStream>> = Mutex::new(None);
    let mut host = HOST.lock().unwrap_or_else(PoisonError::into_inner);
    // a kept connection may be the previous Trame's: ask once more on a new one
    for _ in 0..2 {
        if host.is_none() {
            *host = connect();
        }
        let Some(io) = host.as_mut() else { break };
        match call_on(io, "settings", &Value::Null) {
            Ok(slice) => return slice,
            Err(_) => *host = None,
        }
    }
    json!({})
}

fn connect() -> Option<UnixStream> {
    let io = UnixStream::connect(std::env::var_os(ENV_HOST)?).ok()?;
    io.set_read_timeout(Some(Duration::from_secs(5))).ok()?;
    Some(io)
}
