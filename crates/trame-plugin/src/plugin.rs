// The contract every backend plugin implements, compiled into Trame or run as its own program;
// trame-local's registry owns the manifest list, `/enable`, `/settings` and the enabled gate, and calls the rest.
use crate::{CliCommand, CliReply};
use axum::{body::Body, http::Request, response::Response};
use serde_json::{Value, json};
use std::{future::Future, path::PathBuf, pin::Pin};

pub type RouteFuture = Pin<Box<dyn Future<Output = Response> + Send + 'static>>;
pub type CliFuture = Pin<Box<dyn Future<Output = CliReply> + Send + 'static>>;

/// The running Trame, as a plugin sees it.
#[derive(Clone, Debug)]
pub struct Native {
    /// Trame's data folder; a plugin's own files go directly under it.
    pub root: PathBuf,
    pub origin: String,
    pub settings: PathBuf,
}

pub trait Plugin: Send + Sync + 'static {
    /// URL slug and settings key (`plugins.<id>` in settings.json).
    fn id(&self) -> &'static str;
    fn label(&self) -> &'static str;
    fn glyph(&self) -> &'static str;
    /// One line, shown in the plugins manager.
    fn description(&self) -> &'static str;
    /// Semver of this build and its GitHub `owner/name`, for the update check.
    fn version(&self) -> Option<(&'static str, &'static str)> {
        None
    }
    /// `(block type, icon)`: pages holding a block of that type show the icon (a glyph or a `data:`
    /// URL) in lists, unless they set their own.
    fn page_icon(&self) -> Option<(&'static str, &'static str)> {
        None
    }
    /// Sub path answering `{session id: {name, avatar}}` for tramecli's `assigner:` query.
    fn card_faces(&self) -> Option<&'static str> {
        None
    }
    /// Nav badge from in-memory state or the settings slice already read; no other I/O.
    fn badge(&self, _slice: &Value) -> Option<u64> {
        None
    }
    /// Sub paths reachable while the plugin is disabled (a connection test before enabling).
    fn ungated(&self, _sub: &str) -> bool {
        false
    }
    /// Allowlist and coerce a settings patch; what it returns is merged into the slice.
    fn sanitize(&self, _raw: &Value, _current: &Value) -> Value {
        json!({})
    }
    /// The slice as the UI may see it: never a token, `hasToken` booleans instead.
    fn settings_view(&self, slice: &Value) -> Value {
        slice.clone()
    }
    /// `/api/plugins/<id><sub>` (`sub` starts with "/"), after the registry gated it.
    fn route(&'static self, native: Native, sub: String, req: Request<Body>) -> RouteFuture;
    /// Runs once at boot whether enabled or not; own the loop and check the slice each tick.
    fn start(&'static self, _native: Native) -> Option<tokio::task::JoinHandle<()>> {
        None
    }
    /// tramecli subcommands this plugin answers in `command`.
    fn commands(&self) -> &'static [CliCommand] {
        &[]
    }
    /// Runs `tramecli <id> <name> <args…>` once the registry checked the gate and the name.
    fn command(&'static self, _native: Native, _name: String, _args: Vec<String>) -> CliFuture {
        Box::pin(async { CliReply::fail("this plugin has no commands") })
    }
    /// Just switched on: refresh now instead of waiting a tick.
    fn on_enabled(&'static self, _native: &Native) {}
    /// Trame is exiting: stop what the plugin spawned.
    fn stop(&'static self) {}
}
