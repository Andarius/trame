use crate::{
    db::Db,
    imports,
    routes::{Native, json_response, valid_uuid},
    share, terminal,
};
use anyhow::Result;
use axum::{
    body::Body,
    http::{Request, StatusCode},
    response::{IntoResponse, Response},
};
use base64::Engine;
use serde_json::{Value, json};
use std::{
    fs,
    path::Path,
    process::{Command, Stdio},
};

pub fn owns(method: &str, path: &str) -> bool {
    method == "POST"
        && (matches!(
            path,
            "/api/open"
                | "/api/resume"
                | "/api/resume-all"
                | "/api/pick-image"
                | "/api/pages/import"
                | "/api/watcher/start"
        ) || matches!(path.split('/').collect::<Vec<_>>().as_slice(),["","api","pages",id,"export"] if !id.is_empty()))
}
pub async fn serve(state: Native, req: Request<Body>) -> Response {
    let path = req.uri().path().to_owned();
    // agents launched from the demo would write to the real app or hub
    if state.demo.active
        && matches!(
            path.as_str(),
            "/api/resume" | "/api/resume-all" | "/api/watcher/start"
        )
    {
        return crate::routes::json_response(
            409,
            json!({"error":"not available in the demo workspace"}),
        );
    }
    let Ok(bytes) = axum::body::to_bytes(req.into_body(), usize::MAX).await else {
        return (StatusCode::BAD_REQUEST, "body unavailable").into_response();
    };
    let body = if path == "/api/pick-image" || path.ends_with("/export") {
        Value::Null
    } else {
        match serde_json::from_slice::<Value>(&bytes) {
            Ok(v) => v,
            Err(_) if path == "/api/pages/import" => json!({}),
            Err(_) => {
                return (StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error")
                    .into_response();
            }
        }
    };
    // {target} opens a browser; {page_id|card_id|id} shows that view in the desktop window
    if path == "/api/open" && body.get("target").is_none() {
        return crate::open::serve(state, body).await;
    }
    let result = crate::blocking::spawn(move || {
        let mut db = Db::connect(
            &state.root.join("socket"),
            &state.origin,
            Some(state.settings),
        )?;
        db.exclusive(|db| handle_in(db, Some(&state.root), state.port, &path, &body))
    })
    .await;
    match result {
        Ok(Ok((status, value))) => json_response(status, value),
        _ => (StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error").into_response(),
    }
}

/// What `/api/open` hands to the OS: an app path, a web URL, or a `file://` URL of a local file that exists.
fn open_target(target: &str, port: u16) -> Option<String> {
    if target.starts_with('/') {
        return Some(format!("http://127.0.0.1:{port}{target}"));
    }
    if target.starts_with("http://") || target.starts_with("https://") {
        return Some(target.to_owned());
    }
    let path = reqwest::Url::parse(target)
        .ok()
        .filter(|u| u.scheme() == "file")?
        .to_file_path()
        .ok()?;
    path.exists().then(|| target.to_owned())
}

fn open(target: &str) -> Result<()> {
    let mut child = Command::new(if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    })
    .arg(target)
    .stdout(Stdio::null())
    .stderr(Stdio::null())
    .spawn()?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[allow(
    clippy::case_sensitive_file_extension_comparisons,
    reason = "case-sensitive match is intentional for parity"
)]
pub fn handle(db: &mut Db, port: u16, path: &str, body: &Value) -> Result<(u16, Value)> {
    handle_in(db, None, port, path, body)
}

#[allow(
    clippy::case_sensitive_file_extension_comparisons,
    reason = "case-sensitive match is intentional for parity"
)]
fn handle_in(
    db: &mut Db,
    root: Option<&Path>,
    port: u16,
    path: &str,
    body: &Value,
) -> Result<(u16, Value)> {
    let result = match path {
        "/api/open" => {
            let Some(target) = open_target(body["target"].as_str().unwrap_or(""), port) else {
                return Ok((400, json!({"error":"invalid target"})));
            };
            open(&target)?;
            json!({"ok":true})
        }
        "/api/pick-image" => pick_image(),
        "/api/pages/import" => {
            let picked = pick_bundle(None);
            let Some(path) = picked.as_str() else {
                return Ok((200, picked));
            };
            let Some(bundle) = fs::read(path)
                .ok()
                .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            else {
                return Ok((400, json!({"error":"cannot read file"})));
            };
            return Ok(match share::import(db, &bundle, &body["parent_id"]) {
                Ok(id) => {
                    if id.is_null() {
                        (200, json!({}))
                    } else {
                        (200, json!({"id":id}))
                    }
                }
                Err(e) => (400, json!({"error":e.to_string()})),
            });
        }
        "/api/resume" => return resume(db, root, body),
        "/api/resume-all" => return resume_all(root, body),
        "/api/watcher/start" => return watcher(db, body),
        _ => {
            let id = path.split('/').nth(3).unwrap_or("");
            let bundle = share::export(db, id)?;
            if bundle.is_null() {
                return Ok((404, json!({"error":"page not found"})));
            }
            let title = bundle["pages"]
                .as_array()
                .unwrap()
                .iter()
                .find(|p| p["id"] == bundle["root"])
                .and_then(|p| p["title"].as_str())
                .map(trame_core::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("page");
            let safe = regex::Regex::new(r"[^A-Za-z0-9_.-]+")
                .unwrap()
                .replace_all(title, "-")
                .trim_matches('-')
                .chars()
                .take(60)
                .collect::<String>();
            let picked = pick_bundle(Some(&format!(
                "{}.trame.json",
                if safe.is_empty() { "page" } else { &safe }
            )));
            let Some(path) = picked.as_str() else {
                return Ok((200, picked));
            };
            let dest = if path.ends_with(".json") {
                path.to_owned()
            } else {
                format!("{path}.json")
            };
            fs::write(&dest, serde_json::to_string_pretty(&bundle)?)?;
            json!({"path":dest})
        }
    };
    Ok((200, result))
}

fn dialog(commands: Vec<Vec<String>>, image: bool) -> Value {
    for command in commands {
        let Ok(output) = Command::new(&command[0])
            .args(&command[1..])
            .stderr(Stdio::null())
            .output()
        else {
            continue;
        };
        let path = String::from_utf8_lossy(&output.stdout).trim().to_owned();
        if !output.status.success() || path.is_empty() {
            return if image {
                json!({"error":"cancelled","cancelled":true})
            } else {
                json!({"cancelled":true})
            };
        }
        return json!(path);
    }
    json!({"error":"no file dialog available (install zenity or kdialog)"})
}
fn strings(values: &[&str]) -> Vec<String> {
    values.iter().map(|s| (*s).to_owned()).collect()
}
fn pick_bundle(name: Option<&str>) -> Value {
    let commands = if cfg!(target_os = "macos") {
        vec![strings(&["osascript","-e",&match name{Some(name)=>format!("POSIX path of (choose file name with prompt \"Export page\" default name \"{name}\")"),None=>"POSIX path of (choose file with prompt \"Import page\" of type {\"json\",\"public.json\"})".into()}])]
    } else if let Some(name) = name {
        let filename = format!(
            "{}/{}",
            std::env::var("HOME").unwrap_or_else(|_| ".".into()),
            name
        );
        vec![
            strings(&[
                "zenity",
                "--file-selection",
                "--save",
                "--confirm-overwrite",
                "--title=Export page",
                &format!("--filename={filename}"),
            ]),
            strings(&["kdialog", "--getsavefilename", &filename, "*.json"]),
        ]
    } else {
        vec![
            strings(&[
                "zenity",
                "--file-selection",
                "--title=Import page",
                "--file-filter=Trame page | *.json",
            ]),
            strings(&["kdialog", "--getopenfilename", ".", "*.json"]),
        ]
    };
    dialog(commands, false)
}
/// Native folder chooser opened at `start` (an existing folder, else home): the path, or `{cancelled}`.
pub(crate) fn pick_folder(prompt: &str, start: Option<&str>) -> Value {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
    let start = start
        .filter(|s| s.starts_with('/') && std::path::Path::new(s).is_dir())
        .unwrap_or(&home);
    let commands = if cfg!(target_os = "macos") {
        let prompt = prompt.replace(['"', '\\'], "");
        let start = start.replace(['"', '\\'], "");
        vec![strings(&[
            "osascript",
            "-e",
            &format!(
                "POSIX path of (choose folder with prompt \"{prompt}\" default location POSIX file \"{start}\")"
            ),
        ])]
    } else {
        let zenity = strings(&[
            "zenity",
            "--file-selection",
            "--directory",
            &format!("--filename={}/", start.trim_end_matches('/')),
            &format!("--title={prompt}"),
        ]);
        let kdialog = strings(&[
            "kdialog",
            "--getexistingdirectory",
            start,
            "--title",
            prompt,
        ]);
        // KDE's own dialog (Dolphin's places) on Plasma, GTK's elsewhere
        let kde =
            std::env::var("XDG_CURRENT_DESKTOP").is_ok_and(|d| d.to_uppercase().contains("KDE"));
        if kde {
            vec![kdialog, zenity]
        } else {
            vec![zenity, kdialog]
        }
    };
    dialog(commands, false)
}
/// The media type of an image file the app displays, from its extension.
pub fn image_mime(path: &str) -> Option<&'static str> {
    let ext = path.rsplit_once('.')?.1.to_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        _ => return None,
    })
}

fn pick_image() -> Value {
    let commands = if cfg!(target_os = "macos") {
        vec![strings(&[
            "osascript",
            "-e",
            "POSIX path of (choose file with prompt \"Choose an icon\" of type {\"public.image\"})",
        ])]
    } else {
        vec![
            strings(&[
                "zenity",
                "--file-selection",
                "--title=Choose an icon",
                "--file-filter=Images | *.png *.jpg *.jpeg *.gif *.webp *.svg",
            ]),
            strings(&["kdialog", "--getopenfilename", ".", "image/*"]),
        ]
    };
    let picked = dialog(commands, true);
    let Some(path) = picked.as_str() else {
        return picked;
    };
    let Ok(bytes) = fs::read(path) else {
        return json!({"error":format!("cannot read {path}")});
    };
    if bytes.len() > 10_000_000 {
        return json!({"error":"file too large (max 10 MB)"});
    }
    let Some(mime) = image_mime(path) else {
        let ext = path.rsplit('.').next().unwrap_or("");
        return json!({"error":format!("not an image: .{ext}")});
    };
    json!({"dataUri":format!("data:{mime};base64,{}",base64::engine::general_purpose::STANDARD.encode(bytes))})
}

fn resume(db: &mut Db, root: Option<&Path>, body: &Value) -> Result<(u16, Value)> {
    let Some(id) = body["id"].as_str().filter(|id| valid_uuid(id)) else {
        return Ok((400, json!({"error":"invalid id"})));
    };
    let mode = match body["mode"].as_str() {
        Some("tab") => "tab",
        Some("existing") => "existing",
        Some("desktop") => "desktop",
        _ => "window",
    };
    // `open` picks the agent: resume its own local transcript, else start it on the card
    let pick = body["open"]
        .as_str()
        .filter(|a| matches!(*a, "claude" | "codex" | "agy"));
    let transcript_repo = body["repoPath"].as_str().filter(|s| !s.is_empty());
    let probe = trame_core::truthy(&body["probe"]);
    let (repo, cid, agent, local, home, fresh) = if let Some(repo) = transcript_repo {
        (
            Some(json!(repo)),
            id.to_owned(),
            match body["agent"].as_str() {
                Some("codex") => "codex",
                Some("agy") => "agy",
                _ => "claude",
            },
            true,
            Value::Null,
            None,
        )
    } else {
        let rows = db.query(
            "select s.repo_path,s.claude_id,s.agent,s.title,s.next_step,s.branch,s.pr_url,s.summary,p.title as page_title \
             from sessions s left join pages p on p.id=s.page_id where s.id=$1 and not s.deleted",
            &[json!(id)],
        )?;
        let row = rows.first();
        let repo = row.map(|r| r["repo_path"].clone());
        let cid = row
            .and_then(|r| r["claude_id"].as_str())
            .filter(|s| valid_uuid(s))
            .unwrap_or(id)
            .to_owned();
        let events=db.query("select summary from session_events where session_id=$1 and kind='import' and not deleted order by at limit 1",&[json!(id)])?;
        let summary = events
            .first()
            .and_then(|e| e["summary"].as_str())
            .unwrap_or("");
        let agent = if row.is_some_and(|r| r["agent"] == "codex")
            || summary.starts_with("Imported from Codex")
        {
            "codex"
        } else if row.is_some_and(|r| r["agent"] == "agy")
            || summary.starts_with("Imported from Gemini")
            || summary.starts_with("Imported from Antigravity")
        {
            "agy"
        } else {
            "claude"
        };
        let home = summary
            .contains('·')
            .then(|| {
                summary
                    .rsplit('·')
                    .next()
                    .map(trame_core::trim)
                    .filter(|s| !s.is_empty())
            })
            .flatten();
        let local = imports::transcript_is_local(db, agent, &cid)?;
        // Claude Desktop can't resume a CLI transcript, so it always starts on the card
        match (pick, row) {
            (Some(pick), Some(row))
                if pick != agent || !local || (mode == "desktop" && pick == "claude") =>
            {
                (
                    repo,
                    cid,
                    pick,
                    true,
                    json!(home),
                    Some(agent_prompt(pick, id, row)),
                )
            }
            _ => (repo, cid, agent, local, json!(home), None),
        }
    };
    let command = if let Some(prompt) = &fresh {
        if agent == "agy" {
            format!("agy -i {}", terminal::shq(prompt))
        } else {
            format!("{agent} {}", terminal::shq(prompt))
        }
    } else if agent == "codex" {
        format!("codex resume {cid}")
    } else if agent == "agy" {
        format!("agy --resume {cid}")
    } else {
        format!(
            "{}claude --resume {cid}",
            crate::claude_accounts::resume_prefix(&cid)
        )
    };
    let command = root.map_or(command.clone(), |r| {
        crate::settings::agy_command(r, &command)
    });
    let cwd = repo
        .as_ref()
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let full = cwd
        .map(|p| format!("cd {} && {command}", terminal::shq(p)))
        .unwrap_or_else(|| command.clone());
    let mut result = json!({"local":local,"homeNode":home,"cmd":full,"command":command});
    if let Some(repo) = &repo {
        result["repo"] = repo.clone();
    }
    result["agent"] = json!(agent);
    result["fresh"] = json!(fresh.is_some());
    if probe && transcript_repo.is_none() && local && fresh.is_none() {
        result["transcriptId"] = json!(cid);
    }
    result["desktop"] = json!({
        "claude": desktop_installed("claude"),
        "codex": desktop_installed("codex"),
        "agy": false,
    });
    let url = cwd
        .filter(|_| mode == "desktop" && agent != "agy")
        .map(|cwd| desktop_url(agent, cwd, fresh.as_deref(), &cid));
    if let Some(url) = &url {
        result["url"] = json!(url);
    }
    if probe || cwd.is_none() || !local {
        result["ok"] = json!(local && cwd.is_some());
        result["launched"] = json!(false);
        return Ok((200, result));
    }
    if agent == "codex" && fresh.is_none() {
        crate::imports::ensure_codex_unarchived(db, &cid);
    }
    if mode == "desktop" && agent == "agy" {
        result["ok"] = json!(false);
        result["launched"] = json!(false);
        result["mode"] = json!(mode);
        result["reason"] = json!("no-desktop-app");
        return Ok((200, result));
    }
    if let Some(url) = url {
        let installed = desktop_installed(agent);
        let launched = installed && open(&url).is_ok();
        result["ok"] = json!(launched);
        result["launched"] = json!(launched);
        result["mode"] = json!(mode);
        if !installed {
            result["reason"] = json!("no-desktop-app");
        }
        return Ok((200, result));
    }
    let cwd = cwd.unwrap();
    if mode == "existing"
        || (mode == "tab" && cfg!(target_os = "linux") && !terminal::ghostty_running())
    {
        let r = terminal::in_existing(cwd, &command, mode == "tab");
        if mode == "existing" || r["ok"] == true || r["reason"] == "api-disabled" {
            result["ok"] = r["ok"].clone();
            result["launched"] = r["ok"].clone();
            result["local"] = json!(true);
            result["mode"] = json!(mode);
            if let Some(reason) = r.get("reason") {
                result["reason"] = reason.clone();
            }
            return Ok((200, result));
        }
    }
    let launched = terminal::spawn_terminal(cwd, &command, mode);
    result["ok"] = json!(launched);
    result["launched"] = json!(launched);
    result["local"] = json!(true);
    result["mode"] = json!(mode);
    Ok((200, result))
}
/// Deep link into the agent's desktop app: a new session on `prompt`, else the existing thread.
fn desktop_url(agent: &str, cwd: &str, prompt: Option<&str>, cid: &str) -> String {
    let (base, folder, text) = match (agent, prompt) {
        ("codex", None) => return format!("codex://threads/{cid}"),
        ("codex", Some(_)) => ("codex://threads/new", "path", "prompt"),
        _ => ("claude://code/new", "folder", "q"),
    };
    let mut url = reqwest::Url::parse(base).unwrap();
    url.query_pairs_mut().append_pair(folder, cwd);
    if let Some(prompt) = prompt {
        url.query_pairs_mut().append_pair(text, prompt);
    }
    url.as_str().replace('+', "%20")
}
/// Whether the agent's desktop app is installed (macOS bundles only).
fn desktop_installed(agent: &str) -> bool {
    if !cfg!(target_os = "macos") {
        return false;
    }
    let bundles: &[&str] = if agent == "codex" {
        &["Codex.app", "ChatGPT.app/Contents/Resources/codex-cli"]
    } else {
        &["Claude.app"]
    };
    let home = std::env::var("HOME").unwrap_or_default();
    ["/Applications".to_owned(), format!("{home}/Applications")]
        .iter()
        .any(|dir| {
            bundles
                .iter()
                .any(|b| std::path::Path::new(dir).join(b).exists())
        })
}
/// Opening prompt for a freshly started agent: the `trame` skill on the card, else its context inline.
fn agent_prompt(agent: &str, id: &str, row: &Value) -> String {
    let (dirs, sigil): (&[&str], char) = match agent {
        "codex" => (&[".agents/skills/trame"], '$'),
        "agy" => (
            &[".gemini/config/skills/trame", ".agents/skills/trame"],
            '/',
        ),
        _ => (&[".claude/skills/trame"], '/'),
    };
    let home = std::env::var("HOME").unwrap_or_default();
    if dirs.iter().any(|dir| {
        std::path::Path::new(&home)
            .join(dir)
            .join("SKILL.md")
            .is_file()
    }) {
        return format!("{sigil}trame {id}");
    }
    let field = |key: &str| {
        row[key]
            .as_str()
            .map(|s| s.split_whitespace().collect::<Vec<_>>().join(" "))
            .filter(|s| !s.is_empty())
    };
    let mut parts = vec![format!(
        "Work on the Trame card \"{}\" (id {id}).",
        field("title").unwrap_or_default()
    )];
    for (key, label) in [
        ("page_title", "Story"),
        ("next_step", "Next step"),
        ("branch", "Branch"),
        ("pr_url", "PR"),
        ("summary", "Summary so far"),
    ] {
        if let Some(value) = field(key) {
            let value = if value.chars().count() > 800 {
                format!("{}…", value.chars().take(800).collect::<String>())
            } else {
                value
            };
            parts.push(format!("{label}: {value}"));
        }
    }
    parts.join(" ")
}
#[allow(
    clippy::unnecessary_wraps,
    reason = "signature kept for parity with sibling handlers"
)]
fn resume_all(root: Option<&Path>, body: &Value) -> Result<(u16, Value)> {
    let Some(items) = body["sessions"]
        .as_array()
        .filter(|items| !items.is_empty())
    else {
        return Ok((400, json!({"error":"no sessions"})));
    };
    let items = items
        .iter()
        .filter_map(|s| {
            let id = s["id"].as_str().filter(|id| valid_uuid(id))?;
            let repo = s["repoPath"]
                .as_str()
                .filter(|r| r.starts_with('/') && std::path::Path::new(r).is_dir())?;
            Some((
                repo,
                match s["agent"].as_str() {
                    Some("codex") => format!("codex resume {id}"),
                    Some("agy") => {
                        let cmd = format!("agy --resume {id}");
                        root.map_or(cmd.clone(), |r| crate::settings::agy_command(r, &cmd))
                    }
                    _ => format!(
                        "{}claude --resume {id}",
                        crate::claude_accounts::resume_prefix(id)
                    ),
                },
            ))
        })
        .collect::<Vec<_>>();
    if items.is_empty() {
        return Ok((400, json!({"error":"no resumable sessions"})));
    }
    if cfg!(target_os = "linux") && !terminal::ghostty_running() && terminal::konsole_can_type() {
        let tabbed = items
            .iter()
            .filter(|(repo, cmd)| terminal::in_existing(repo, cmd, true)["ok"] == true)
            .count();
        if tabbed > 0 {
            return Ok((
                200,
                json!({"ok":true,"launched":tabbed,"mode":"konsole-tabs"}),
            ));
        }
    }
    let launched = items
        .iter()
        .filter(|(repo, cmd)| terminal::spawn_terminal(repo, cmd, "window"))
        .count();
    Ok((
        200,
        json!({"ok":launched>0,"launched":launched,"mode":if terminal::ghostty_running(){"ghostty-windows"}else{"windows"}}),
    ))
}
fn watcher(db: &mut Db, body: &Value) -> Result<(u16, Value)> {
    let agent = body
        .get("agent")
        .filter(|v| !v.is_null())
        .map(trame_core::js_string)
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    if !regex::Regex::new(r"^[a-z0-9][a-z0-9._-]{0,31}$")
        .unwrap()
        .is_match(&agent)
    {
        return Ok((400, json!({"error":"invalid agent"})));
    }
    let page = body["page"].as_str().filter(|s| valid_uuid(s));
    let model = body["model"].as_str().filter(|s| !s.is_empty());
    if model.is_some_and(|m| {
        !regex::Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$")
            .unwrap()
            .is_match(m)
    }) {
        return Ok((400, json!({"error":"invalid model"})));
    }
    let repo = if let Some(cwd) = body["cwd"].as_str().filter(|s| !s.is_empty()) {
        Some(std::path::PathBuf::from(cwd))
    } else if let Some(page) = page {
        db.query("select repo_path from sessions where not deleted and origin=$2 and (page_id=$1 or specs_page_id=$1) and repo_path is not null and repo_path<>'' order by last_touched desc limit 1", &[json!(page),json!(db.origin)])?
            .first().and_then(|row| row["repo_path"].as_str()).map(std::path::PathBuf::from)
    } else {
        None
    };
    let cwd = repo
        .or_else(|| std::env::var_os("TRAME_WORKSPACE_DIR").map(std::path::PathBuf::from))
        .or_else(|| {
            std::env::current_dir()
                .ok()
                .filter(|p| p.join(".git").exists())
        });
    let Some(cwd) = cwd.filter(|p| p.is_absolute() && p.is_dir()) else {
        return Ok((
            400,
            json!({"error":"working directory unavailable; provide cwd or TRAME_WORKSPACE_DIR"}),
        ));
    };
    let exe = crate::exe()?.with_file_name("tramecli");
    let command = format!(
        "{} answer --agents {agent}{}{} --cwd {}",
        terminal::shq(exe.to_str().unwrap_or("tramecli")),
        page.map(|p| format!(" --page {p}")).unwrap_or_default(),
        model.map(|m| format!(" --model {m}")).unwrap_or_default(),
        terminal::shq(&cwd.to_string_lossy())
    );
    let full = format!("cd {} && {command}", terminal::shq(&cwd.to_string_lossy()));
    if crate::sessions::list_presence(page.unwrap_or(""))
        .as_array()
        .into_iter()
        .flatten()
        .any(|p| {
            p["id"] == format!("watcher:{agent}")
                || page.is_some_and(|page| p["id"] == format!("watcher:{agent}:{page}"))
        })
    {
        return Ok((
            200,
            json!({"ok":false,"launched":false,"cmd":full,"reason":"already-watching"}),
        ));
    }
    let installed = exe.is_file();
    let launched = installed
        && body["probe"] != true
        && terminal::spawn_terminal(&cwd.to_string_lossy(), &command, "window");
    let mut result = json!({"ok":launched,"launched":launched,"cmd":full});
    if !launched {
        result["reason"] = json!(if installed {
            "no-terminal"
        } else {
            "no-script"
        });
    }
    Ok((200, result))
}

#[cfg(test)]
mod tests {
    use super::open_target;

    #[test]
    fn open_target_accepts_app_web_and_existing_file_urls() {
        let here = std::env::current_dir().unwrap();
        let file = format!("file://{}", here.join("Cargo.toml").display());
        for (target, expected) in [
            ("/?card=1", Some("http://127.0.0.1:7/?card=1".to_owned())),
            ("https://github.com", Some("https://github.com".to_owned())),
            (file.as_str(), Some(file.clone())),
            ("file:///no/such/file", None),
            ("file://remote-host/etc/passwd", None),
            ("javascript:alert(1)", None),
            ("ftp://example.com", None),
            ("", None),
        ] {
            assert_eq!(open_target(target, 7), expected, "{target}");
        }
    }
}
