use serde_json::Value;
pub use trame_core::query::{Parsed, Term, needs_assigners, parse, project_names};

/// `assigners` maps session id → `{name}` (a plugin's card faces); `Value::Null` when unused.
pub fn matches(session: &Value, board: &Value, assigners: &Value, terms: &[Term]) -> bool {
    trame_core::query::matches(session, board, assigners, terms, chrono::Utc::now())
}
