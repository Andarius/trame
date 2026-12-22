use anyhow::{Context, Result, bail};
use reqwest::Method;
use serde_json::Value;
use std::{
    fs,
    io::{self, Read},
    time::Duration,
};

use crate::target::{Target, local_target};

const USAGE: &str = "usage: tramecli config export [file] [--scope settings,rules,bots] [--bot <name>] [--url <base>]\n       tramecli config import [file] [--bot <name>] [--dry-run] [--replace] [--url <base>] [--json]";
const TIMEOUT: Duration = Duration::from_secs(30);

pub async fn main(args: &[String], json_out: bool) -> Result<i32> {
    match args.first().map(String::as_str) {
        Some("export") => export(&args[1..]).await,
        Some("import") => import(&args[1..], json_out).await,
        _ => bail!(USAGE),
    }
}

async fn resolve_local(url: Option<&str>) -> Result<(Target, String)> {
    let target = match url {
        Some(base) => Target::local(base.trim_end_matches('/').to_owned()),
        None => local_target().await?.context(
            "Trame app is not running (pass --url http://127.0.0.1:<port> for another instance)",
        )?,
    };
    let token = target.get("/api/term/token").await?["token"]
        .as_str()
        .context("missing terminal token from Trame app")?
        .to_owned();
    Ok((target, token))
}

fn encode_query(params: &[(&str, &str)]) -> String {
    let mut url = reqwest::Url::parse("http://localhost/").expect("static base url");
    {
        let mut pairs = url.query_pairs_mut();
        for (k, v) in params {
            pairs.append_pair(k, v);
        }
    }
    url.query().unwrap_or_default().to_owned()
}

pub async fn export(args: &[String]) -> Result<i32> {
    let mut file: Option<String> = None;
    let mut scope: Option<String> = None;
    let mut bot: Option<String> = None;
    let mut url: Option<String> = None;
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--scope" => scope = Some(iter.next().context(USAGE)?.clone()),
            "--bot" => bot = Some(iter.next().context(USAGE)?.clone()),
            "--url" => url = Some(iter.next().context(USAGE)?.clone()),
            s if s.starts_with('-') && s != "-" => bail!("unknown flag: {s}\n{USAGE}"),
            other if file.is_none() => file = Some(other.to_owned()),
            _ => bail!(USAGE),
        }
    }
    let (target, token) = resolve_local(url.as_deref()).await?;
    let mut params: Vec<(&str, &str)> = vec![("token", &token)];
    if let Some(s) = scope.as_deref() {
        params.push(("scope", s));
    }
    if let Some(b) = bot.as_deref() {
        params.push(("bot", b));
    }
    let path = format!("/api/config/export?{}", encode_query(&params));
    let bundle = target
        .request(Method::GET, &path, None, Some(TIMEOUT))
        .await?;
    let rendered = format!("{}\n", serde_json::to_string_pretty(&bundle)?);
    match file.as_deref() {
        None | Some("-") => print!("{rendered}"),
        Some(dest) => {
            fs::write(dest, &rendered).with_context(|| format!("writing {dest}"))?;
            eprintln!("exported config to {dest}");
        }
    }
    Ok(0)
}

pub async fn import(args: &[String], json_out: bool) -> Result<i32> {
    let mut file: Option<String> = None;
    let mut bot: Option<String> = None;
    let mut url: Option<String> = None;
    let mut dry_run = false;
    let mut replace = false;
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--bot" => bot = Some(iter.next().context(USAGE)?.clone()),
            "--url" => url = Some(iter.next().context(USAGE)?.clone()),
            "--dry-run" => dry_run = true,
            "--replace" => replace = true,
            s if s.starts_with('-') && s != "-" => bail!("unknown flag: {s}\n{USAGE}"),
            other if file.is_none() => file = Some(other.to_owned()),
            _ => bail!(USAGE),
        }
    }
    let raw = match file.as_deref() {
        None | Some("-") => {
            let mut buf = String::new();
            io::stdin().read_to_string(&mut buf)?;
            buf
        }
        Some(src) => fs::read_to_string(src).with_context(|| format!("reading {src}"))?,
    };
    let bundle: Value = serde_json::from_str(&raw).context("config bundle is not valid JSON")?;
    let (target, token) = resolve_local(url.as_deref()).await?;
    let mut params: Vec<(&str, &str)> = vec![("token", &token)];
    if dry_run {
        params.push(("dryRun", "1"));
    }
    if replace {
        params.push(("replace", "1"));
    }
    if let Some(b) = bot.as_deref() {
        params.push(("bot", b));
    }
    let path = format!("/api/config/import?{}", encode_query(&params));
    let res = target
        .request(Method::POST, &path, Some(&bundle), Some(TIMEOUT))
        .await?;
    if json_out {
        println!("{res}");
        return Ok(0);
    }
    let prefix = if dry_run { "dry-run: " } else { "" };
    let settings_n = res["settings"]["updated"].as_array().map_or(0, Vec::len);
    let rules_new = res["rules"]["created"].as_array().map_or(0, Vec::len);
    let rules_upd = res["rules"]["updated"].as_array().map_or(0, Vec::len);
    let bots_new = res["bots"]["created"].as_array().map_or(0, Vec::len);
    let bots_upd = res["bots"]["updated"].as_array().map_or(0, Vec::len);
    let ws_files = res["bots"]["workspaceFiles"].as_u64().unwrap_or(0);
    println!(
        "{prefix}settings: {settings_n} updated · rules: {rules_new} created, {rules_upd} updated · bots: {bots_new} created, {bots_upd} updated ({ws_files} workspace files)"
    );
    for warning in res["warnings"].as_array().into_iter().flatten() {
        if let Some(w) = warning.as_str() {
            eprintln!("warning: {w}");
        }
    }
    Ok(0)
}
