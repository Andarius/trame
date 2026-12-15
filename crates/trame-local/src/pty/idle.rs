use super::{owner_start, registry, suspend};
use crate::diagnostics::Process;
use std::{
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

/// How often idle agents are looked for.
pub(super) const EVERY: Duration = Duration::from_mins(1);
/// A process an agent starts this long after itself is work it left running (a background shell, a monitor), not
/// one of the MCP servers it starts with.
const STARTUP: u64 = 60;

pub(super) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// Suspends the agents idle past Settings' `autoSuspendMinutes` (off when unset).
pub(super) fn suspend_idle(root: &Path) {
    let minutes = crate::settings::auto_suspend_minutes(
        &crate::settings::read(&crate::settings_file(root))["autoSuspendMinutes"],
    );
    if minutes == 0 {
        return;
    }
    let after = Duration::from_mins(minutes);
    let terms: Vec<_> = registry().terms.lock().unwrap().values().cloned().collect();
    for term in terms {
        if term.quiet_for() >= after {
            let _ = suspend(&term, None, Some(after));
        }
    }
}

/// Whether the agent `pid` left something running it started after its own startup.
pub(super) fn left_running(all: &[Process], pid: u32) -> bool {
    let Some(start) = started(pid) else {
        return true; // unknown: keep it awake
    };
    crate::diagnostics::tree(all, pid)
        .iter()
        .filter(|p| p.pid != pid)
        .any(|p| started(p.pid).is_some_and(|s| late(start, s)))
}

fn late(agent: u64, child: u64) -> bool {
    child.saturating_sub(agent) > STARTUP
}

/// A process's start, in whole seconds on a clock its siblings share.
fn started(pid: u32) -> Option<u64> {
    let raw = owner_start(i32::try_from(pid).ok()?)?;
    if cfg!(target_os = "macos") {
        raw.split_once(':')?.0.parse().ok()
    } else {
        let ticks = u64::try_from(unsafe { libc::sysconf(libc::_SC_CLK_TCK) }).ok()?;
        Some(raw.parse::<u64>().ok()? / ticks.max(1))
    }
}
