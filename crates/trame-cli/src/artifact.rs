use crate::{
    cli::read_json_input,
    target::{Target, local_target},
};
use anyhow::{Result, bail};
use reqwest::Url;
use serde_json::{Value, json};
use std::{env, fs};

const NEEDS_APP: &str =
    "artifacts need the running Trame app (the hub does not serve them); start it and retry";

fn field<'a>(input: &'a Value, key: &str) -> Option<&'a str> {
    input
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
}

/// Checks a write before any request: `html` or `html_file`, and a title for a new artifact.
pub fn validate(input: &Value) -> Result<()> {
    match (field(input, "html"), field(input, "html_file")) {
        (Some(_), Some(_)) => bail!("use html or html_file, not both"),
        (None, None) => bail!("html or html_file is required"),
        _ => {}
    }
    if field(input, "artifact_id").is_some() {
        if ["session_id", "project_id", "repo_path"]
            .iter()
            .any(|k| field(input, k).is_some())
        {
            bail!(
                "a new version keeps its artifact's project: drop session_id, project_id and repo_path"
            );
        }
    } else if field(input, "title").is_none() {
        bail!("title is required for a new artifact");
    }
    Ok(())
}

/// The running app; artifacts are not on the hub.
pub async fn target() -> Result<Target> {
    local_target()
        .await?
        .ok_or_else(|| anyhow::anyhow!(NEEDS_APP))
}

/// Creates an artifact, or publishes a new version of `artifact_id`: `{id, version, link}`.
pub async fn write(input: &Value, target: &Target) -> Result<Value> {
    validate(input)?;
    let html = match field(input, "html_file") {
        Some(path) => fs::read_to_string(path)?,
        None => field(input, "html").unwrap_or_default().to_owned(),
    };
    let mut body = json!({"html": html});
    for key in ["title", "note"] {
        if let Some(value) = field(input, key) {
            body[key] = json!(value);
        }
    }
    let saved = if let Some(id) = field(input, "artifact_id") {
        target.post(&format!("/api/artifacts/{id}"), &body).await?
    } else {
        for key in ["session_id", "project_id"] {
            if let Some(value) = field(input, key) {
                body[key] = json!(value);
            }
        }
        // like a page, it files under the project owning the working directory
        if body["session_id"].is_null() && body["project_id"].is_null() {
            body["repo_path"] = json!(field(input, "repo_path").map_or_else(
                || {
                    env::current_dir()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .into_owned()
                },
                str::to_owned
            ));
        }
        target.post("/api/artifacts", &body).await?
    };
    let id = saved["id"].as_str().unwrap_or_default();
    Ok(json!({"id": id, "version": saved["version"], "link": format!("trame://artifact/{id}")}))
}

/// What the artifact saved with `trame.storage`: one key, the keys under a prefix, or all.
pub async fn state(
    target: &Target,
    id: &str,
    key: Option<&str>,
    prefix: Option<&str>,
) -> Result<Value> {
    if key.is_some() && prefix.is_some() {
        bail!("use key or prefix, not both");
    }
    let params: Vec<_> = [("key", key), ("prefix", prefix)]
        .into_iter()
        .filter_map(|(k, v)| v.map(|v| (k, v)))
        .collect();
    let url = Url::parse_with_params("http://localhost/", &params)?;
    let query = url.query().map(|q| format!("?{q}")).unwrap_or_default();
    target
        .get(&format!("/api/artifacts/{id}/state{query}"))
        .await
}

/// The `share` body: `--version <n>` or `--latest` (default: the current version), `--private`.
fn share_options(args: &[String]) -> Result<Value> {
    let latest = args.iter().any(|a| a == "--latest");
    let version = match flag(args, "--version") {
        Some(_) if latest => bail!("--version and --latest exclude each other"),
        Some(v) => match v.parse::<u32>() {
            Ok(n) if n > 0 => json!(n),
            _ => bail!("--version takes a version number, got {v:?}"),
        },
        None if latest => json!("latest"),
        None => Value::Null,
    };
    Ok(json!({"version": version, "private": args.iter().any(|a| a == "--private")}))
}

fn flag<'a>(args: &'a [String], name: &str) -> Option<&'a str> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1))
        .map(String::as_str)
}

pub async fn main(args: &[String], json_out: bool) -> Result<()> {
    match args.first().map(String::as_str) {
        Some("list") => {
            let list = target().await?.get("/api/artifacts").await?;
            if json_out {
                println!("{}", serde_json::to_string_pretty(&list)?);
                return Ok(());
            }
            for a in list.as_array().into_iter().flatten() {
                println!(
                    "{}  v{}  {}{}",
                    a["id"].as_str().unwrap_or_default(),
                    a["version"],
                    a["title"].as_str().unwrap_or_default(),
                    a["project"]
                        .as_str()
                        .map(|p| format!("  ({p})"))
                        .unwrap_or_default()
                );
            }
        }
        Some(action @ ("share" | "unshare")) => {
            let Some(id) = args.get(1).filter(|a| !a.starts_with("--")) else {
                bail!("usage: tramecli artifact {action} <id>");
            };
            let (route, body) = if action == "share" {
                ("link", share_options(args)?)
            } else {
                ("unlink", json!({}))
            };
            let saved = target()
                .await?
                .post(&format!("/api/artifacts/{id}/{route}"), &body)
                .await?;
            // an older app or hub drops the options and mints a public link
            if body["private"] == json!(true) && saved["passcode"].is_null() {
                bail!(
                    "the Trame app or hub is too old for --private and made a link without a passcode; \
                     revoke it with `tramecli artifact unshare {id}` and update both"
                );
            }
            if json_out {
                println!("{saved}");
            } else if action == "unshare" {
                println!("ok: revoked {} link(s) of artifact {id}", saved["revoked"]);
            } else {
                // no linkBase configured: the hub's path, to prefix with the public host
                let link = saved["url"]
                    .as_str()
                    .or(saved["path"].as_str())
                    .unwrap_or_default();
                let shows = match saved["version"].as_i64() {
                    Some(v) => format!("v{v}"),
                    None => "the latest version".to_owned(),
                };
                println!("ok: artifact {id} shared read-only ({shows}) — {link}");
                if let Some(passcode) = saved["passcode"].as_str() {
                    println!("passcode: {passcode}");
                }
            }
        }
        Some("state") => {
            let Some(id) = args.get(1).filter(|a| !a.starts_with("--")) else {
                bail!("usage: tramecli artifact state <id> [--key <key> | --prefix <prefix>]");
            };
            let saved = state(
                &target().await?,
                id,
                flag(args, "--key"),
                flag(args, "--prefix"),
            )
            .await?;
            println!("{}", serde_json::to_string_pretty(&saved)?);
        }
        _ => {
            let input = read_json_input(args).await?;
            validate(&input)?;
            let saved = write(&input, &target().await?).await?;
            if json_out {
                println!("{saved}");
            } else {
                println!(
                    "ok: artifact {} v{} — {}",
                    saved["id"].as_str().unwrap_or_default(),
                    saved["version"],
                    saved["link"].as_str().unwrap_or_default()
                );
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_need_html_and_a_title_or_an_artifact() {
        for (input, error) in [
            (json!({"title":"T","html":"<p/>"}), None),
            (json!({"artifact_id":"a","html_file":"/x.html"}), None),
            (json!({"title":"T"}), Some("html or html_file is required")),
            (
                json!({"title":"T","html":"<p/>","html_file":"/x.html"}),
                Some("not both"),
            ),
            (json!({"html":"<p/>"}), Some("title is required")),
            (
                json!({"artifact_id":"a","html":"<p/>","repo_path":"/r"}),
                Some("keeps its artifact's project"),
            ),
        ] {
            let got = validate(&input).err().map(|e| e.to_string());
            match error {
                None => assert_eq!(got, None, "{input}"),
                Some(want) => assert!(
                    got.as_deref().is_some_and(|g| g.contains(want)),
                    "{input}: {got:?}"
                ),
            }
        }
    }
}
