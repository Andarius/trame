use crate::{CliCommand, CliReply};
use axum::{
    body::Body,
    http::{Request, StatusCode},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::{future::Future, path::PathBuf, pin::Pin};

pub use tokio::task::spawn_blocking as blocking;
pub use trame_core::{
    JS_SPACE, js_string,
    json::stringify as json_stringify,
    page_markdown::{is_folder_block, markdown_to_page_blocks},
    page_merge::merge_page_blocks,
    tag_key,
    todo_marks::{read_marks, strip_marks, write_mark},
    trim as js_trim, truthy,
};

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

/// trame-local's `Plugin` trait; its documentation is the reference.
pub trait Plugin: Send + Sync + 'static {
    fn id(&self) -> &'static str;
    fn label(&self) -> &'static str;
    fn glyph(&self) -> &'static str;
    fn description(&self) -> &'static str;
    fn version(&self) -> Option<(&'static str, &'static str)> {
        None
    }
    /// Read once, when the package is built.
    fn page_icon(&self) -> Option<(&'static str, &'static str)> {
        None
    }
    fn card_faces(&self) -> Option<&'static str> {
        None
    }
    fn badge(&self, _slice: &Value) -> Option<u64> {
        None
    }
    fn ungated(&self, _sub: &str) -> bool {
        false
    }
    fn sanitize(&self, _raw: &Value, _current: &Value) -> Value {
        json!({})
    }
    fn settings_view(&self, slice: &Value) -> Value {
        slice.clone()
    }
    fn route(&'static self, native: Native, sub: String, req: Request<Body>) -> RouteFuture;
    fn start(&'static self, _native: Native) -> Option<tokio::task::JoinHandle<()>> {
        None
    }
    fn commands(&self) -> &'static [CliCommand] {
        &[]
    }
    fn command(&'static self, _native: Native, _name: String, _args: Vec<String>) -> CliFuture {
        Box::pin(async { CliReply::fail("this plugin has no commands") })
    }
    fn on_enabled(&'static self, _native: &Native) {}
    fn stop(&'static self) {}
}

pub struct MarkRule {
    pub mark: String,
    pub value: regex::Regex,
    pub role: String,
}

/// Nothing to do here: Trame reads the package's `mark-roles.json` before the plugin starts.
pub fn add_mark_roles(_: Vec<MarkRule>) {}

#[allow(clippy::needless_pass_by_value, reason = "trame-local's signature")]
pub fn json_response(status: u16, value: Value) -> Response {
    (
        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        [("content-type", "application/json")],
        json_stringify(&value),
    )
        .into_response()
}
