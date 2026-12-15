use crate::{cli::read_json_input, target::Target};
use anyhow::{Result, bail};
use serde_json::Value;

/// `tramecli rules`: list, save or delete the status rules.
pub async fn main(args: &[String], json_out: bool, target: &Target) -> Result<()> {
    match args.first().map(String::as_str) {
        None => {
            let report = target.get("/api/rules").await?;
            if json_out {
                println!("{report}");
                return Ok(());
            }
            let rules = report["rules"].as_array().cloned().unwrap_or_default();
            if rules.is_empty() {
                println!("no rules — see `tramecli rules --help`");
            }
            for rule in &rules {
                println!("{}", line(rule));
            }
            for error in report["errors"].as_array().into_iter().flatten() {
                println!("unusable: {}", error.as_str().unwrap_or(""));
            }
        }
        Some("save") => {
            let input = read_json_input(
                &args[1..]
                    .iter()
                    .filter(|a| *a != "-")
                    .cloned()
                    .collect::<Vec<_>>(),
            )
            .await?;
            let out = target.post("/api/rules", &input).await?;
            if json_out {
                println!("{out}");
            } else {
                println!("saved rule {}", out["id"].as_str().unwrap_or(""));
            }
        }
        Some("rm") => {
            let Some(id) = args.get(1) else {
                bail!("rules rm needs a rule id");
            };
            target
                .post(&format!("/api/rules/{id}/delete"), &Value::Null)
                .await?;
            if !json_out {
                println!("deleted rule {id}");
            }
        }
        Some(other) => bail!("unknown rules subcommand: {other} — see `tramecli rules --help`"),
    }
    Ok(())
}

fn line(rule: &Value) -> String {
    let id = rule["id"].as_str().unwrap_or("");
    let name = rule["name"].as_str().unwrap_or("");
    if rule["kind"] == "limit" {
        let flag = if rule["over"] == true { "  OVER" } else { "" };
        format!(
            "{id}  {name}: {}/{} `{}`{flag}",
            rule["count"],
            rule["limit"],
            rule["count_query"].as_str().unwrap_or("")
        )
    } else {
        let list = |v: &Value| {
            v.as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(",")
        };
        format!(
            "{id}  {name}: {} → {}",
            list(&rule["from"]),
            list(&rule["to"])
        )
    }
}
