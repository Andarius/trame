use chrono::NaiveDate;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    process::{Command, Stdio},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};

static CACHE: OnceLock<Mutex<HashMap<String, (Instant, Value)>>> = OnceLock::new();
static DEFAULTS: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
fn run(program: &str, args: &[&str], host: Option<&str>) -> Option<String> {
    run_at(program, args, host, None)
}
/// `run` in folder `cwd`, for commands that read its checkout (`gh pr view` without a number).
fn run_at(program: &str, args: &[&str], host: Option<&str>, cwd: Option<&str>) -> Option<String> {
    let mut command = Command::new(program);
    if let Some(cwd) = cwd {
        command.current_dir(cwd);
    }
    command
        .args(args)
        .env("PATH", crate::cli::user_path())
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    if let Some(host) = host {
        command.env("GITLAB_HOST", host);
    }
    let out = crate::cli::output_within(&mut command, crate::cli::NETWORK_TIMEOUT).ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_owned())
}
fn glab(host: &str, path: &str) -> Option<Value> {
    let value: Value = serde_json::from_str(&run("glab", &["api", path], Some(host))?).ok()?;
    if value["message"].is_string() {
        None
    } else {
        Some(value)
    }
}
fn encoded(value: &str) -> String {
    value
        .as_bytes()
        .iter()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(b) {
                (*b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}
fn stacked(refs: &[String]) -> String {
    let more = if refs.len() > 3 {
        format!(" +{} more", refs.len() - 3)
    } else {
        String::new()
    };
    format!(
        "{}{more} stacked on top",
        refs.iter().take(3).cloned().collect::<Vec<_>>().join(", ")
    )
}
fn default_branch(key: &str, fetch: impl FnOnce() -> Option<String>) -> Option<String> {
    let cache = DEFAULTS.get_or_init(Default::default);
    if let Some(value) = cache.lock().unwrap().get(key) {
        return Some(value.clone());
    }
    let value = fetch().filter(|v| !v.is_empty())?;
    cache.lock().unwrap().insert(key.to_owned(), value.clone());
    Some(value)
}
fn lookup(url: &str) -> Option<Value> {
    let (row, repo, host, github) = if url.starts_with("https://github.com/") {
        let row = serde_json::from_str::<Value>(&run(
            "gh",
            &[
                "pr",
                "view",
                url,
                "--json",
                "state,isDraft,title,baseRefName,headRefName,mergedAt,statusCheckRollup",
            ],
            None,
        )?)
        .ok()?;
        let repo = url
            .trim_start_matches("https://github.com/")
            .split('/')
            .take(2)
            .collect::<Vec<_>>()
            .join("/");
        (row, repo, String::new(), true)
    } else {
        let captures = regex::Regex::new(r"^https://([^/]+)/(.+?)/-/merge_requests/(\d+)")
            .ok()?
            .captures(url)?;
        let host = captures[1].to_owned();
        let repo = encoded(&captures[2]);
        let row = glab(
            &host,
            &format!("projects/{repo}/merge_requests/{}", &captures[3]),
        )?;
        if !row["state"].is_string() || !row["target_branch"].is_string() {
            return None;
        }
        (row, repo, host, false)
    };
    let raw = row["state"].as_str()?;
    let state = match raw {
        "merged" | "MERGED" => "merged",
        "closed" | "CLOSED" => "closed",
        _ => {
            if row[if github { "isDraft" } else { "draft" }] == true {
                "draft"
            } else {
                "open"
            }
        }
    };
    let base = row[if github {
        "baseRefName"
    } else {
        "target_branch"
    }]
    .as_str()?;
    let head = row[if github {
        "headRefName"
    } else {
        "source_branch"
    }]
    .as_str()
    .unwrap_or("");
    let key = if github {
        repo.clone()
    } else {
        format!("{host}/{repo}")
    };
    let def = default_branch(&key, || {
        if github {
            run(
                "gh",
                &[
                    "repo",
                    "view",
                    &repo,
                    "--json",
                    "defaultBranchRef",
                    "-q",
                    ".defaultBranchRef.name",
                ],
                None,
            )
        } else {
            glab(&host, &format!("projects/{repo}"))?["default_branch"]
                .as_str()
                .map(str::to_owned)
        }
    });
    let merged_at = row[if github { "mergedAt" } else { "merged_at" }].clone();
    let checks = if github {
        checks(&row["statusCheckRollup"])
    } else {
        // the MR's latest pipeline; a finished MR's jobs are not worth a request
        row["head_pipeline"]["id"]
            .as_i64()
            .filter(|_| matches!(state, "open" | "draft"))
            .and_then(|id| {
                glab(
                    &host,
                    &format!("projects/{repo}/pipelines/{id}/jobs?per_page=100"),
                )
            })
            .map_or_else(Vec::new, |jobs| gitlab_checks(&jobs))
    };
    let mut info = json!({
        "state": state, "title": row["title"], "base": base, "head": head,
        "merged_at": merged_at, "checks": checks,
    });
    if let Some(def) = def {
        if base != def {
            info["stack"] = json!(format!("stacked on {base}"));
        } else if matches!(state, "open" | "draft") {
            let deps = if github {
                run(
                    "gh",
                    &[
                        "pr", "list", "-R", &repo, "--base", head, "--json", "number",
                    ],
                    None,
                )
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            } else {
                glab(
                    &host,
                    &format!(
                        "projects/{repo}/merge_requests?state=opened&target_branch={}",
                        encoded(head)
                    ),
                )
            };
            if let Some(deps) = deps
                .and_then(|v| v.as_array().cloned())
                .filter(|v| !v.is_empty())
            {
                info["stack"] = json!(stacked(
                    &deps
                        .iter()
                        .map(|v| format!(
                            "{}{}",
                            if github { "#" } else { "!" },
                            v[if github { "number" } else { "iid" }]
                        ))
                        .collect::<Vec<String>>()
                ));
            }
        }
    }
    Some(info)
}
/// A PR or MR link's repo: `owner/name` on GitHub, `host/path` on GitLab.
pub fn pr_repo(url: &str) -> Option<String> {
    if let Some(rest) = url.trim().strip_prefix("https://github.com/") {
        let parts: Vec<_> = rest.split('/').take(3).collect();
        return (parts.len() == 3 && parts[2] == "pull")
            .then(|| format!("{}/{}", parts[0], parts[1]));
    }
    let captures = regex::Regex::new(r"^https://([^/]+)/(.+?)/-/merge_requests/\d+")
        .ok()?
        .captures(url.trim())?;
    Some(format!("{}/{}", &captures[1], &captures[2]))
}

/// A merged PR or MR: its link, repo (as `pr_repo`) and merge time (RFC 3339).
pub struct Merged {
    pub url: String,
    pub repo: String,
    pub at: String,
}

/// The user's GitHub PRs merged from `since` to `until` (inclusive); None when `gh` fails.
pub fn merged_github(since: NaiveDate, until: NaiveDate) -> Option<Vec<Merged>> {
    const QUERY: &str = "query($q:String!,$after:String){search(query:$q,type:ISSUE,first:100,after:$after){issueCount pageInfo{hasNextPage endCursor} nodes{... on PullRequest{url mergedAt repository{nameWithOwner}}}}}";
    let q = format!("q=author:@me is:pr is:merged merged:{since}..{until}");
    let query = format!("query={QUERY}");
    let (mut out, mut after) = (Vec::new(), None::<String>);
    loop {
        let cursor = after.as_ref().map(|a| format!("after={a}"));
        let mut args = vec!["api", "graphql", "-f", &query, "-f", &q];
        if let Some(cursor) = &cursor {
            args.extend(["-f", cursor]);
        }
        // paced: GitHub throttles bursts of search calls
        std::thread::sleep(Duration::from_millis(300));
        let page: Value = serde_json::from_str(&run("gh", &args, None)?).ok()?;
        let search = &page["data"]["search"];
        // a search returns at most 1000 results: split the range until each half fits
        if after.is_none() && search["issueCount"].as_u64()? > 1000 && since < until {
            let mid =
                since + chrono::Days::new(u64::try_from((until - since).num_days() / 2).ok()?);
            let mut first = merged_github(since, mid)?;
            first.extend(merged_github(mid + chrono::Days::new(1), until)?);
            return Some(first);
        }
        for n in search["nodes"].as_array()? {
            if let (Some(url), Some(repo), Some(at)) = (
                n["url"].as_str(),
                n["repository"]["nameWithOwner"].as_str(),
                n["mergedAt"].as_str(),
            ) {
                out.push(Merged {
                    url: url.into(),
                    repo: repo.into(),
                    at: at.into(),
                });
            }
        }
        if search["pageInfo"]["hasNextPage"] != true {
            return Some(out);
        }
        after = Some(search["pageInfo"]["endCursor"].as_str()?.to_owned());
    }
}

/// The user's MRs on a GitLab `host` merged since `since`; None when `glab` fails.
pub fn merged_gitlab(host: &str, since: NaiveDate) -> Option<Vec<Merged>> {
    let mut out = Vec::new();
    for page in 1..=20 {
        let path = format!(
            "merge_requests?scope=created_by_me&state=merged&updated_after={since}T00:00:00Z&per_page=100&page={page}"
        );
        let rows = glab(host, &path)?;
        let rows = rows.as_array()?;
        for r in rows {
            if let (Some(url), Some(at)) = (r["web_url"].as_str(), r["merged_at"].as_str())
                && let Some(repo) = pr_repo(url)
            {
                out.push(Merged {
                    url: url.into(),
                    repo,
                    at: at.into(),
                });
            }
        }
        if rows.len() < 100 {
            break;
        }
    }
    Some(out)
}

/// The pull request of the branch checked out in `cwd`, with its CI checks; null when there is none (or no `gh`).
pub fn branch_pr(cwd: &str, offline: bool) -> Value {
    if offline {
        return Value::Null;
    }
    pr_view(&format!("branch:{cwd}"), None, Some(cwd))
}

/// Incremental scanner for GitHub PRs a Claude transcript opened or linked.
#[derive(Default)]
pub struct SessionPrScan {
    pending_create: HashSet<String>,
    urls: Vec<String>,
}

impl SessionPrScan {
    /// Feed one JSONL line from a Claude transcript.
    pub fn line(&mut self, raw: &[u8]) {
        let Ok(s) = std::str::from_utf8(raw) else {
            return;
        };
        let relevant = s.contains("\"pr-link\"")
            || s.contains("gh pr create")
            || (!self.pending_create.is_empty()
                && s.contains("\"tool_result\"")
                && s.contains("/pull/"));
        if !relevant {
            return;
        }
        let Ok(entry) = serde_json::from_str::<Value>(s) else {
            return;
        };
        match entry["type"].as_str() {
            Some("pr-link") => {
                if let Some(url) = entry["prUrl"].as_str() {
                    self.push(url.trim());
                }
            }
            // Claude's `pr-link` only records the last PR of a multi-PR Bash call; track `gh pr create` too
            Some("assistant") => {
                for block in entry["message"]["content"].as_array().into_iter().flatten() {
                    if block["type"] == "tool_use"
                        && block["name"] == "Bash"
                        && block["input"]["command"]
                            .as_str()
                            .is_some_and(|c| c.contains("gh pr create"))
                        && let Some(id) = block["id"].as_str()
                    {
                        self.pending_create.insert(id.to_owned());
                    }
                }
            }
            Some("user") if !self.pending_create.is_empty() => {
                for block in entry["message"]["content"].as_array().into_iter().flatten() {
                    if block["type"] == "tool_result"
                        && let Some(id) = block["tool_use_id"].as_str()
                        && self.pending_create.remove(id)
                    {
                        self.push_tool_output(&block["content"]);
                    }
                }
            }
            _ => {}
        }
    }

    /// Distinct GitHub PR URLs seen so far, newest first, at most `max`.
    #[must_use]
    pub fn urls(&self, max: usize) -> Vec<String> {
        self.urls.iter().rev().take(max).cloned().collect()
    }

    fn push(&mut self, url: &str) {
        if is_github_pr(url) {
            self.urls.retain(|u| u != url);
            self.urls.push(url.to_owned());
        }
    }

    fn push_tool_output(&mut self, content: &Value) {
        if let Some(text) = content.as_str() {
            for line in text.lines() {
                self.push(line.trim());
            }
        } else if let Some(parts) = content.as_array() {
            for part in parts {
                if let Some(text) = part["text"].as_str() {
                    for line in text.lines() {
                        self.push(line.trim());
                    }
                }
            }
        }
    }
}

fn is_github_pr(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://github.com/") else {
        return false;
    };
    let mut parts = rest.split('/');
    let seg = |s: Option<&str>| {
        s.is_some_and(|s| {
            !s.is_empty()
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
        })
    };
    seg(parts.next())
        && seg(parts.next())
        && parts.next() == Some("pull")
        && parts
            .next()
            .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
        && parts.next().is_none()
}

/// The GitHub pull requests a Claude JSONL transcript opened or linked, newest first, at most `max`.
pub fn pr_links(text: &str, max: usize) -> Vec<String> {
    let mut scan = SessionPrScan::default();
    for line in text.lines() {
        scan.line(line.as_bytes());
    }
    scan.urls(max)
}

/// The pull requests at `urls` (see [`pr_links`]), with their CI checks; those `gh` can't read are left out.
pub fn prs_at(urls: &[String], offline: bool) -> Vec<Value> {
    if offline {
        return Vec::new();
    }
    urls.iter()
        .map(|url| pr_view(&format!("pr:{url}"), Some(url), None))
        .filter(|pr| !pr.is_null())
        .collect()
}

/// `gh pr view [target]` in `cwd`, cached a minute under `key`.
fn pr_view(key: &str, target: Option<&str>, cwd: Option<&str>) -> Value {
    let cache = CACHE.get_or_init(Default::default);
    if let Some((at, value)) = cache.lock().unwrap().get(key) {
        if at.elapsed() < Duration::from_mins(1) {
            return value.clone();
        }
    }
    let fields = "number,title,url,state,isDraft,headRefName,baseRefName,additions,deletions,statusCheckRollup,author";
    let mut args = vec!["pr", "view"];
    args.extend(target);
    args.extend(["--json", fields]);
    let value = run_at("gh", &args, None, cwd)
        .and_then(|out| serde_json::from_str::<Value>(&out).ok())
        .map_or(Value::Null, |pr| {
            json!({
                "number": pr["number"], "title": pr["title"], "url": pr["url"], "state": pr["state"],
                "draft": pr["isDraft"], "head": pr["headRefName"], "base": pr["baseRefName"],
                "additions": pr["additions"], "deletions": pr["deletions"],
                "checks": checks(&pr["statusCheckRollup"]),
                "author": author(&pr["author"]),
            })
        });
    cache
        .lock()
        .unwrap()
        .insert(key.to_owned(), (Instant::now(), value.clone()));
    value
}

/// `gh`'s PR author as `{login, avatar}`; a bot (`app/…`) has no avatar URL, an unknown author is null.
fn author(author: &Value) -> Value {
    let Some(login) = author["login"].as_str().filter(|l| !l.is_empty()) else {
        return Value::Null;
    };
    let bot = author["is_bot"].as_bool().unwrap_or(false) || login.contains('/');
    let avatar = (!bot).then(|| format!("https://github.com/{login}.png?size=48"));
    json!({"login": login, "avatar": avatar})
}

/// `gh`'s status check rollup as `{name, state: done|failed|running|skipped, seconds}`: check runs and commit statuses.
fn checks(rollup: &Value) -> Vec<Value> {
    let ms = |v: &Value| {
        v.as_str()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|t| t.timestamp_millis())
    };
    rollup
        .as_array()
        .into_iter()
        .flatten()
        .map(|c| {
            let name = c["name"]
                .as_str()
                .or(c["context"].as_str())
                .unwrap_or("check");
            let state = match (
                c["status"].as_str(),
                c["conclusion"].as_str(),
                c["state"].as_str(),
            ) {
                (Some(status), _, _) if status != "COMPLETED" => "running",
                (_, Some("SUCCESS"), _) | (_, _, Some("SUCCESS")) => "done",
                (_, Some("SKIPPED" | "NEUTRAL"), _) => "skipped",
                (_, _, Some("PENDING" | "EXPECTED")) => "running",
                _ => "failed",
            };
            let seconds = ms(&c["startedAt"])
                .zip(ms(&c["completedAt"]))
                .filter(|_| state != "running")
                .map(|(a, b)| (b - a).max(0) / 1000);
            let url = c["detailsUrl"]
                .as_str()
                .or(c["targetUrl"].as_str())
                .filter(|u| !u.is_empty());
            let workflow = c["workflowName"].as_str().filter(|w| !w.is_empty());
            json!({"name": name, "state": state, "seconds": seconds, "started": ms(&c["startedAt"]),
                   "url": url, "workflow": workflow})
        })
        .collect()
}

/// A GitLab pipeline's jobs in the same shape as `checks`; the stage stands for the workflow.
fn gitlab_checks(jobs: &Value) -> Vec<Value> {
    let ms = |v: &Value| {
        v.as_str()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|t| t.timestamp_millis())
    };
    jobs.as_array()
        .into_iter()
        .flatten()
        .map(|j| {
            let state = match j["status"].as_str().unwrap_or("") {
                "success" => "done",
                "failed" if j["allow_failure"] == true => "skipped",
                "skipped" | "manual" => "skipped",
                "created"
                | "pending"
                | "running"
                | "preparing"
                | "scheduled"
                | "waiting_for_resource" => "running",
                _ => "failed",
            };
            #[allow(clippy::cast_possible_truncation, reason = "a job's seconds fit i64")]
            let seconds = j["duration"]
                .as_f64()
                .filter(|_| state != "running")
                .map(|d| d.round() as i64);
            json!({"name": j["name"].as_str().unwrap_or("job"), "state": state, "seconds": seconds,
                   "started": ms(&j["started_at"]), "url": j["web_url"], "workflow": j["stage"]})
        })
        .collect()
}

pub fn pr_info(url: &str, offline: bool) -> Value {
    if offline {
        return json!({"state":"unknown"});
    }
    let cache = CACHE.get_or_init(Default::default);
    if let Some((at, value)) = cache.lock().unwrap().get(url) {
        if at.elapsed() < Duration::from_mins(1) {
            return value.clone();
        }
    }
    let value = lookup(url).unwrap_or_else(|| json!({"state":"unknown"}));
    cache
        .lock()
        .unwrap()
        .insert(url.into(), (Instant::now(), value.clone()));
    value
}
#[cfg(test)]
mod tests {
    #[test]
    fn author_has_an_avatar_unless_a_bot() {
        for (input, expected) in [
            (
                json!({"login": "octo", "is_bot": false}),
                json!({"login": "octo", "avatar": "https://github.com/octo.png?size=48"}),
            ),
            (
                json!({"login": "app/renovate", "is_bot": true}),
                json!({"login": "app/renovate", "avatar": null}),
            ),
            (Value::Null, Value::Null),
        ] {
            assert_eq!(author(&input), expected);
        }
    }

    #[test]
    fn pr_links_read_pr_link_records_and_gh_pr_create_results() {
        let lines = [
            // mentions in prose and unrelated tool results are ignored
            json!({"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t0","content":"https://github.com/acme/web/pull/99\nhttps://github.com/acme/web/pull/100"}]}}),
            json!({"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"See https://github.com/acme/web/pull/101 and https://github.com/acme/web/issues/3"}]}}),
            // structured pr-link records (GitLab MR ignored, GitHub PR kept)
            json!({"type":"pr-link","prUrl":"https://gitlab.com/acme/web/-/merge_requests/5"}),
            json!({"type":"pr-link","prUrl":"https://github.com/acme/web/pull/12"}),
            // multi-PR gh pr create call where Claude only emits pr-link for the last one
            json!({"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"gh pr create --title a && gh pr create --title b"}}]}}),
            json!({"type":"pr-link","prUrl":"https://github.com/acme/api/pull/8"}),
            json!({"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"see https://github.com/acme/web/pull/999\nhttps://github.com/acme/api/pull/7\nhttps://github.com/acme/api/pull/8\n"}]}}),
            // array-shaped tool_result content + re-linking an earlier PR moves it to the top
            json!({"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"t2","name":"Bash","input":{"command":"gh pr create --draft"}}]}}),
            json!({"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t2","content":[{"type":"text","text":"https://github.com/acme/web/pull/40"}]}]}}),
            json!({"type":"pr-link","prUrl":"https://github.com/acme/web/pull/12"}),
        ];
        let transcript = lines
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>()
            .join("\n");
        assert_eq!(
            super::pr_links(&transcript, 6),
            [
                "https://github.com/acme/web/pull/12",
                "https://github.com/acme/web/pull/40",
                "https://github.com/acme/api/pull/8",
                "https://github.com/acme/api/pull/7",
            ]
        );
        assert_eq!(
            super::pr_links(&transcript, 2),
            [
                "https://github.com/acme/web/pull/12",
                "https://github.com/acme/web/pull/40",
            ]
        );
    }

    type Row = (String, String, Option<i64>, Option<String>, Option<String>);
    fn rows(checks: &[Value]) -> Vec<Row> {
        checks
            .iter()
            .map(|c| {
                let s = |k: &str| c[k].as_str().map(str::to_owned);
                (
                    s("name").unwrap(),
                    s("state").unwrap(),
                    c["seconds"].as_i64(),
                    s("url"),
                    s("workflow"),
                )
            })
            .collect()
    }
    fn row(
        name: &str,
        state: &str,
        seconds: Option<i64>,
        url: Option<&str>,
        workflow: Option<&str>,
    ) -> Row {
        (
            name.into(),
            state.into(),
            seconds,
            url.map(Into::into),
            workflow.map(Into::into),
        )
    }

    #[test]
    fn checks_read_check_runs_and_commit_statuses() {
        let rollup = json!([
            {"__typename":"CheckRun","name":"rust","status":"COMPLETED","conclusion":"SUCCESS","workflowName":"CI",
             "detailsUrl":"https://github.com/o/r/actions/runs/1/job/2",
             "startedAt":"2026-12-07T10:00:00Z","completedAt":"2026-12-07T10:04:12Z"},
            {"__typename":"CheckRun","name":"macos","status":"IN_PROGRESS","conclusion":"","startedAt":"2026-12-07T10:00:00Z"},
            {"__typename":"CheckRun","name":"package","status":"COMPLETED","conclusion":"SKIPPED","detailsUrl":""},
            {"__typename":"CheckRun","name":"e2e","status":"COMPLETED","conclusion":"FAILURE"},
            {"__typename":"StatusContext","context":"deploy","state":"PENDING","targetUrl":"https://ci.example.com/7"},
            {"__typename":"StatusContext","context":"lint","state":"SUCCESS"},
        ]);
        assert_eq!(
            rows(&super::checks(&rollup)),
            [
                row(
                    "rust",
                    "done",
                    Some(252),
                    Some("https://github.com/o/r/actions/runs/1/job/2"),
                    Some("CI")
                ),
                row("macos", "running", None, None, None),
                row("package", "skipped", None, None, None),
                row("e2e", "failed", None, None, None),
                row(
                    "deploy",
                    "running",
                    None,
                    Some("https://ci.example.com/7"),
                    None
                ),
                row("lint", "done", None, None, None),
            ]
        );
    }

    #[test]
    fn gitlab_jobs_read_as_checks() {
        let jobs = json!([
            {"name":"test","stage":"test","status":"success","duration":61.6,"web_url":"https://gl/j/1"},
            {"name":"lint","stage":"test","status":"failed","allow_failure":true,"duration":3.0,"web_url":"https://gl/j/2"},
            {"name":"build","stage":"build","status":"failed","allow_failure":false,"duration":40.2,"web_url":"https://gl/j/3"},
            {"name":"e2e","stage":"test","status":"running","duration":12.0,"started_at":"2026-12-07T10:00:00Z"},
            {"name":"deploy","stage":"deploy","status":"manual"},
            {"name":"docs","stage":"build","status":"canceled"},
        ]);
        assert_eq!(
            rows(&super::gitlab_checks(&jobs)),
            [
                row(
                    "test",
                    "done",
                    Some(62),
                    Some("https://gl/j/1"),
                    Some("test")
                ),
                row(
                    "lint",
                    "skipped",
                    Some(3),
                    Some("https://gl/j/2"),
                    Some("test")
                ),
                row(
                    "build",
                    "failed",
                    Some(40),
                    Some("https://gl/j/3"),
                    Some("build")
                ),
                row("e2e", "running", None, None, Some("test")),
                row("deploy", "skipped", None, None, Some("deploy")),
                row("docs", "failed", None, None, Some("build")),
            ]
        );
    }

    use super::*;
    #[test]
    fn pr_repo_names_github_and_gitlab_repos() {
        for (url, want) in [
            ("https://github.com/acme/web/pull/12", Some("acme/web")),
            (
                "https://github.com/acme/web/pull/12/files ",
                Some("acme/web"),
            ),
            ("https://github.com/acme/web/issues/3", None),
            (
                "https://gitlab.example.com/group/sub/api/-/merge_requests/7",
                Some("gitlab.example.com/group/sub/api"),
            ),
            ("https://gitlab.example.com/group/api/-/issues/7", None),
        ] {
            assert_eq!(pr_repo(url).as_deref(), want, "{url}");
        }
    }
    #[test]
    fn unavailable_and_stack_labels() {
        assert_eq!(
            pr_info("https://github.com/fixture/fixture/pull/1", true),
            json!({"state":"unknown"})
        );
        assert_eq!(
            stacked(&["#1".into(), "#2".into(), "#3".into(), "#4".into()]),
            "#1, #2, #3 +1 more stacked on top"
        );
        assert_eq!(
            encoded("group/project feature"),
            "group%2Fproject%20feature"
        );
    }
}
