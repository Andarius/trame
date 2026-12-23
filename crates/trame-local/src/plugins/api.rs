// The contract every backend plugin implements; the registry in `plugins.rs` owns the
// manifest list, `/enable`, `/settings` and the enabled gate, and calls the rest.
// the surface an out-of-tree plugin reaches Trame through, besides this trait
#[allow(unused_imports, reason = "re-exported for composed plugins")]
pub(crate) use crate::{
    blocking::spawn as blocking,
    cli::{NETWORK_TIMEOUT, output_within},
    db::Db,
    json::stringify as json_stringify,
    plugins::encode,
    routes::json_response,
    scratch_path, settings,
    terminal::spawn_terminal,
};
// a test's scratch directory, confined like the app's own
#[cfg(test)]
#[allow(unused_imports, reason = "re-exported for composed plugins")]
pub(crate) use crate::{scratch_root, workspace};
// core helpers for plugins that write pages, sessions, tags and marks; a new write capability
// becomes a `Write` variant below, not another re-export, so the contract stays a plan of writes
#[allow(unused_imports, reason = "re-exported for composed plugins")]
pub(crate) use crate::{
    pages::{
        MarkRule, add_mark_roles, create as create_page, delete as delete_page, get as get_page,
        project_above, update as update_page,
    },
    sessions::{
        add_event as add_session_event, ensure_specs_page, ensure_tag,
        set_status as set_session_status, tag_key, upsert as upsert_session,
    },
    // a user database as `(status, {properties, rows, …})`; 404 once it is gone
    udb::read as read_database,
};
use serde_json::{Value, json};
#[allow(unused_imports, reason = "re-exported for composed plugins")]
pub(crate) use trame_core::{
    JS_SPACE, js_string,
    page_markdown::{is_folder_block, markdown_to_page_blocks},
    page_merge::merge_page_blocks,
    todo_marks::{read_marks, strip_marks, write_mark},
    trim as js_trim, truthy,
};

pub use trame_plugin::{CliCommand, CliFuture, CliReply, Native, Plugin, RouteFuture, Write};

/// Applies `plan` in one transaction, in order: a failure leaves nothing written.
/// Returns one value per write (`null` for writes that yield nothing).
pub fn apply(db: &mut Db, plan: &[Write]) -> anyhow::Result<Vec<Value>> {
    db.transaction(|db| {
        plan.iter()
            .map(|write| {
                Ok(match write {
                    Write::CreatePage(fields) => create_page(db, fields)?,
                    Write::UpdatePage { id, patch } => {
                        update_page(db, id, patch)?;
                        Value::Null
                    }
                    Write::DeletePage(id) => {
                        delete_page(db, id)?;
                        Value::Null
                    }
                    Write::UpsertSession(card) => upsert_session(db, card, None)?,
                    Write::SetSessionStatus { id, status } => {
                        set_session_status(db, id, status)?;
                        Value::Null
                    }
                    Write::EnsureTag { label, color } => ensure_tag(db, label, color.as_ref())?,
                    Write::AddSessionEvent {
                        id,
                        summary,
                        kind,
                        body,
                    } => {
                        add_session_event(db, id, summary, kind, body)?;
                        Value::Null
                    }
                    Write::CreateProp { db_id, fields } => {
                        crate::udb::create_prop(db, db_id, fields)?
                    }
                    Write::UpdateProp { id, patch } => {
                        crate::udb::update_prop(db, id, patch)?;
                        Value::Null
                    }
                    Write::DropPropConfig { id, keys } => {
                        crate::udb::drop_prop_config(db, id, keys)?;
                        Value::Null
                    }
                    Write::CreateRow { db_id, fields } => {
                        crate::udb::create_row(db, db_id, fields)?
                    }
                    Write::PatchRow { id, patch } => {
                        crate::udb::patch_row(db, id, patch)?;
                        Value::Null
                    }
                    Write::DeleteRow(id) => {
                        crate::udb::delete_row(db, id)?;
                        Value::Null
                    }
                })
            })
            .collect()
    })
}

/// `GET /api/plugins` entry for a plugin.
pub fn manifest(plugin: &dyn Plugin, settings_path: &std::path::Path) -> Value {
    let slice = settings::plugin(settings_path, plugin.id());
    let mut m = json!({
        "id": plugin.id(),
        "label": plugin.label(),
        "glyph": plugin.glyph(),
        "description": plugin.description(),
        "enabled": slice["enabled"] == true,
        "badge": plugin.badge(&slice),
    });
    if let Some(route) = plugin.card_faces() {
        m["cardFaces"] = json!(route);
    }
    if let Some((version, repo)) = plugin.version() {
        m["version"] = json!(version);
        m["repo"] = json!(repo);
    }
    let commands = plugin.commands();
    if !commands.is_empty() {
        m["commands"] = commands
            .iter()
            .map(|c| json!({"name": c.name, "usage": c.usage, "summary": c.summary}))
            .collect();
    }
    m
}

/// The command a `/cli` body names, with its args, if the plugin declares it.
pub(crate) fn cli_call(plugin: &dyn Plugin, body: &Value) -> Result<(String, Vec<String>), String> {
    let name = body["name"].as_str().unwrap_or("");
    if !plugin.commands().iter().any(|c| c.name == name) {
        return Err(format!("{} has no command {name:?}", plugin.id()));
    }
    let args = body["args"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|a| a.as_str().map(str::to_owned).ok_or("args must be strings"))
        .collect::<Result<_, _>>()?;
    Ok((name.to_owned(), args))
}

/// What the registry answers itself for `/api/plugins/<id><sub>`; everything else is the plugin's.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Owned {
    Enable,
    Settings,
    Gated,
    Cli,
    Route,
}

pub(crate) fn classify(plugin: &dyn Plugin, sub: &str, method: &str, enabled: bool) -> Owned {
    match (sub, method) {
        ("/enable", "POST") => Owned::Enable,
        ("/settings", _) => Owned::Settings,
        _ if !enabled && !plugin.ungated(sub) => Owned::Gated,
        ("/cli", "POST") => Owned::Cli,
        _ => Owned::Route,
    }
}

/// The registry's share of a synchronous entry (tests, blocking handlers): `Some(answer)` for
/// `/enable`, `/settings` and a gated route, `None` when the plugin's own route should run.
pub fn handle_sync(
    plugin: &dyn Plugin,
    settings_path: &std::path::Path,
    method: &str,
    sub: &str,
    body: &Value,
) -> anyhow::Result<Option<(u16, Value)>> {
    let slice = settings::plugin(settings_path, plugin.id());
    Ok(
        match classify(plugin, sub, method, slice["enabled"] == true) {
            Owned::Enable => {
                let enabled = body["enabled"] == true;
                settings::save_plugin(settings_path, plugin.id(), &json!({"enabled": enabled}))?;
                Some((200, json!({"enabled": enabled})))
            }
            Owned::Settings => {
                if method == "POST" {
                    settings::save_plugin(
                        settings_path,
                        plugin.id(),
                        &plugin.sanitize(body, &slice),
                    )?;
                }
                let slice = settings::plugin(settings_path, plugin.id());
                let mut view = plugin.settings_view(&slice);
                view["enabled"] = json!(slice["enabled"] == true);
                Some((200, view))
            }
            Owned::Gated => Some((403, json!({"error": "plugin disabled"}))),
            Owned::Cli | Owned::Route => None,
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::Request};

    struct Fake;
    impl Plugin for Fake {
        fn id(&self) -> &'static str {
            "fake"
        }
        fn label(&self) -> &'static str {
            "Fake"
        }
        fn glyph(&self) -> &'static str {
            "f"
        }
        fn description(&self) -> &'static str {
            ""
        }
        fn commands(&self) -> &'static [CliCommand] {
            &[CliCommand {
                name: "pods",
                usage: "<context>",
                summary: "list pods",
            }]
        }
        fn route(&'static self, _: Native, _: String, _: Request<Body>) -> RouteFuture {
            unreachable!()
        }
    }

    #[test]
    fn cli_runs_only_declared_commands_of_an_enabled_plugin() {
        assert_eq!(classify(&Fake, "/cli", "POST", true), Owned::Cli);
        assert_eq!(classify(&Fake, "/cli", "POST", false), Owned::Gated);
        assert_eq!(
            cli_call(&Fake, &json!({"name":"pods","args":["prod"]})),
            Ok(("pods".to_owned(), vec!["prod".to_owned()]))
        );
        for body in [
            json!({"name":"rm","args":[]}),
            json!({"args":["pods"]}),
            json!({"name":"pods","args":[1]}),
        ] {
            assert!(cli_call(&Fake, &body).is_err(), "{body}");
        }
    }
}
