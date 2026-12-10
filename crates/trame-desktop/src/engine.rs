#![allow(unsafe_code, reason = "Hermes JSI FFI")]
use crate::bridge::{Id, Tree};
use std::{
    ffi::{CStr, CString, c_char, c_void},
    path::Path,
    ptr::NonNull,
    time::{Duration, Instant},
};

type Flush = extern "C" fn(*mut c_void, *const u8, usize) -> *const c_char;
unsafe extern "C" {
    fn engine_open(
        bytes: *const u8,
        len: usize,
        source_name: *const c_char,
        test: bool,
        flush: Flush,
        context: *mut c_void,
    ) -> *mut c_void;
    fn engine_turn(
        vm: *mut c_void,
        node: Id,
        event: *const c_char,
        payload: *const u8,
        len: usize,
        fire_timer: bool,
        delay: *mut f64,
    ) -> bool;
    fn engine_test_done(vm: *mut c_void, done: *mut bool) -> bool;
    fn engine_close(vm: *mut c_void);
    fn engine_heap(vm: *mut c_void, heap: *mut f64, live: *mut f64) -> bool;
    fn engine_error() -> *const c_char;
}

struct State {
    tree: Tree,
    trace_commits: bool,
    error: Option<CString>,
    commits: CommitStats,
}

/// Commits applied during the current turn, for `TRAME_DESKTOP_TRACE_PERF`.
#[derive(Clone, Copy, Default)]
pub(crate) struct CommitStats {
    pub count: u32,
    pub ops: usize,
    pub bytes: usize,
    pub apply: Duration,
}

// The VM borrows this boxed state only for synchronous calls on the GPUI thread.
extern "C" fn flush(context: *mut c_void, bytes: *const u8, len: usize) -> *const c_char {
    let state = unsafe { &mut *context.cast::<State>() };
    let bytes = unsafe { std::slice::from_raw_parts(bytes, len) };
    let started = Instant::now();
    let ops = state.tree.ops;
    let result = state.tree.commit(bytes);
    state.commits.count += 1;
    state.commits.ops += state.tree.ops - ops;
    state.commits.bytes += len;
    state.commits.apply += started.elapsed();
    match result {
        Ok(()) => {
            if state.trace_commits {
                eprintln!("trame_commit={}", state.tree.revision);
            }
            std::ptr::null()
        }
        Err(error) => {
            let error = CString::new(error.replace('\0', "\\0")).expect("sanitized error");
            state.error.insert(error).as_ptr()
        }
    }
}

pub(crate) struct Engine {
    vm: NonNull<c_void>,
    state: Box<State>,
}

pub(crate) enum Turn<'a> {
    Checkpoint,
    Timer,
    Event(Id, &'static CStr, &'a str),
}

fn last_error() -> String {
    unsafe { CStr::from_ptr(engine_error()) }
        .to_string_lossy()
        .into_owned()
}

impl Engine {
    pub(crate) fn open(self_test: bool) -> Result<Self, String> {
        match std::env::var_os("TRAME_DESKTOP_BUNDLE") {
            Some(path) => Self::load(Path::new(&path), self_test),
            #[cfg(hermes_source)]
            None => Self::load(
                Path::new(concat!(env!("OUT_DIR"), "/gallery.js")),
                self_test,
            ),
            #[cfg(not(hermes_source))]
            None => Self::from_bytes(
                include_bytes!(concat!(env!("OUT_DIR"), "/gallery.hbc")),
                c"gallery.hbc",
                self_test,
            ),
        }
    }

    fn load(path: &Path, self_test: bool) -> Result<Self, String> {
        let bytes = std::fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?;
        let name = CString::new(path.as_os_str().as_encoded_bytes()).map_err(|e| e.to_string())?;
        Self::from_bytes(&bytes, &name, self_test)
    }

    fn from_bytes(bytes: &[u8], name: &CStr, self_test: bool) -> Result<Self, String> {
        let mut state = Box::new(State {
            tree: Tree::default(),
            trace_commits: std::env::var_os("TRAME_DESKTOP_TRACE_COMMITS").is_some(),
            error: None,
            commits: CommitStats::default(),
        });
        let vm = NonNull::new(unsafe {
            engine_open(
                bytes.as_ptr(),
                bytes.len(),
                name.as_ptr(),
                self_test,
                flush,
                (&raw mut *state).cast(),
            )
        })
        .ok_or_else(last_error)?;
        Ok(Self { vm, state })
    }

    pub(crate) fn tree(&self) -> &Tree {
        &self.state.tree
    }

    /// The JS heap's footprint and live bytes.
    pub(crate) fn heap(&self) -> Option<(f64, f64)> {
        let (mut heap, mut live) = (0.0, 0.0);
        unsafe { engine_heap(self.vm.as_ptr(), &raw mut heap, &raw mut live) }
            .then_some((heap, live))
    }

    /// The commits applied since the last call.
    pub(crate) fn take_commits(&mut self) -> CommitStats {
        std::mem::take(&mut self.state.commits)
    }

    #[allow(clippy::needless_pass_by_value, reason = "`Turn` is a one-shot event")]
    pub(crate) fn turn(&mut self, turn: Turn<'_>) -> Result<Option<Duration>, String> {
        let (id, event, payload) = match turn {
            Turn::Event(id, name, json) => (id, name.as_ptr(), json),
            _ => (0, std::ptr::null(), ""),
        };
        let mut delay = -1.0;
        if !unsafe {
            engine_turn(
                self.vm.as_ptr(),
                id,
                event,
                payload.as_ptr(),
                payload.len(),
                matches!(turn, Turn::Timer),
                &raw mut delay,
            )
        } {
            return Err(last_error());
        }
        Ok((delay >= 0.0).then(|| Duration::from_secs_f64(delay / 1000.0)))
    }

    pub(crate) fn self_test() -> Result<(), String> {
        let mut engine = Self::open(true)?;
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut delay = engine.turn(Turn::Checkpoint)?;
        while let Some(wait) = delay {
            if Instant::now() + wait >= deadline {
                return Err("self-test timers timed out".into());
            }
            std::thread::sleep(wait);
            delay = engine.turn(Turn::Timer)?;
        }
        let mut done = false;
        if !unsafe { engine_test_done(engine.vm.as_ptr(), &raw mut done) } {
            return Err(last_error());
        }
        if !done || engine.tree().nodes.len() != 1 || engine.tree().revision < 2 {
            return Err("self-test did not complete its mount, update and unmount".into());
        }
        Ok(())
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        unsafe { engine_close(self.vm.as_ptr()) }
    }
}

#[cfg(test)]
mod tests {
    #[cfg(hermes_source)]
    #[test]
    fn bridge_errors_include_javascript_stack() {
        let source = br#"function brokenCommit() { nativeFlushOps('[["unknown",1]]'); }
            globalThis.dispatchEvent = brokenCommit;"#;
        let mut engine = super::Engine::from_bytes(source, c"invalid.js", false).unwrap();
        let error = engine
            .turn(super::Turn::Event(1, c"onClick", "{}"))
            .unwrap_err();
        assert!(
            error.contains("unknown op")
                && error.contains("brokenCommit")
                && error.contains("invalid.js"),
            "{error}"
        );
        assert_eq!(engine.tree().revision, 0);
    }

    #[test]
    fn reconciler_and_callbacks_on_hermes() {
        super::Engine::self_test().unwrap();
    }
}
