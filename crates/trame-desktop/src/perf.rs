use std::{
    io::Write,
    sync::OnceLock,
    time::{SystemTime, UNIX_EPOCH},
};

/// Whether `TRAME_DESKTOP_TRACE_PERF` asks for `trame_perf` timing lines on stderr.
pub(crate) fn enabled() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    *ON.get_or_init(|| std::env::var_os("TRAME_DESKTOP_TRACE_PERF").is_some())
}

/// Prints one timing line stamped with wall-clock milliseconds, the clock capture scripts read.
pub(crate) fn mark(line: std::fmt::Arguments<'_>) {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs_f64()
        * 1000.;
    // one write, so the helper's lines never split it
    let line = format!("trame_perf t={now:.1} {line}\n");
    let _ = std::io::stderr().write_all(line.as_bytes());
}
