use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::Value;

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
