//! A bot's Grafana token, made with the user's own `gcx` login.

use serde_json::{Map, Value, json};
use std::{
    os::unix::fs::DirBuilderExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

use super::{Tool, valid_host, vars_object};

const SERVER: &str = "GRAFANA_SERVER";
/// What gcx needs next to its server, by config key: self-hosted Grafana, then Grafana Cloud.
const IDS: [(&str, &str); 2] = [
    ("org-id", "GRAFANA_ORG_ID"),
    ("stack-id", "GRAFANA_STACK_ID"),
];

/// The Grafana `gcx` is logged in to.
#[derive(Debug, PartialEq)]
pub(super) struct Stack {
    /// None: not at `https://<name>` on port 443, the only place a sandbox reaches
    host: Option<String>,
    vars: Vec<(&'static str, String)>,
}

impl Stack {
    pub(super) fn current(gcx: &Path) -> Result<Self, String> {
        Self::parse(&run(gcx, &["config", "view", "--minify"])?)
    }

    fn parse(config: &Value) -> Result<Self, String> {
        let stacks = config["stacks"].as_object();
        let grafana = stacks
            .and_then(|s| s.values().next())
            .map_or(&Value::Null, |s| &s["grafana"]);
        let url = grafana["server"]
            .as_str()
            .and_then(|s| reqwest::Url::parse(s).ok())
            .ok_or("gcx is not logged in to a Grafana: run gcx login")?;
        let host = url
            .host_str()
            .filter(|h| url.scheme() == "https" && url.port().is_none() && valid_host(h))
            .map(str::to_owned);
        let id = |(key, var): (&str, &'static str)| {
            let id = grafana[key].as_u64().filter(|id| *id > 0)?;
            Some((var, id.to_string()))
        };
        let mut vars: Vec<_> = IDS.into_iter().filter_map(id).collect();
        // a Grafana under a path: its address is more than the host
        let path = url.path().trim_end_matches('/');
        if let Some(host) = host.as_ref().filter(|_| !path.is_empty()) {
            vars.push((SERVER, format!("https://{host}{path}")));
        }
        Ok(Self { host, vars })
    }

    /// The save request of a tool on this Grafana: `hosts`, else `current`'s, else this one's.
    pub(super) fn tool(&self, hosts: &Value, current: Option<&Tool>) -> Result<Value, String> {
        let given = |v: &Value| !v.is_null() && v.as_array().is_none_or(|l| !l.is_empty());
        let mut request = json!({});
        if given(hosts) {
            request["hosts"] = hosts.clone();
        } else if current.is_none_or(|t| t.hosts.is_empty()) {
            let host = self.host.as_ref().ok_or(
                "a sandbox cannot reach the Grafana gcx is logged in to: give the host that serves it over https on port 443",
            )?;
            request["hosts"] = json!([host]);
        }
        let mut vars = match current.map(vars_object) {
            Some(Value::Object(vars)) => vars,
            _ => Map::new(),
        };
        for var in [SERVER, IDS[0].1, IDS[1].1] {
            vars.remove(var);
        }
        vars.extend(self.vars.iter().map(|(k, v)| ((*k).to_owned(), json!(v))));
        request["vars"] = vars.into();
        Ok(request)
    }

    /// Refuse to send this Grafana's token to another host first.
    pub(super) fn check(&self, hosts: &[String]) -> Result<(), String> {
        match (&self.host, hosts.first()) {
            (Some(own), Some(first)) if own != first => Err(format!(
                "gcx is logged in to {own}, not {first}: a token made there does not work here"
            )),
            _ => Ok(()),
        }
    }
}

/// A token just made, for the service account `account` named `bot`.
pub(super) struct Minted {
    pub key: String,
    account: String,
    bot: String,
    name: String,
}

/// Make a token without expiry for the read-only service account named `bot`, created if need be.
pub(super) fn mint(gcx: &Path, bot: &str) -> Result<Minted, String> {
    let account = account(gcx, bot)?;
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let mut token = Minted {
        key: String::new(),
        account,
        bot: bot.to_owned(),
        // Grafana refuses a name twice
        name: format!("{bot}-{}", &suffix[..8]),
    };
    match token.create(gcx) {
        Ok(key) => token.key = key,
        // it may exist all the same, as after a timeout
        Err(why) => return Err(why + &token.revoke(gcx)),
    }
    Ok(token)
}

impl Minted {
    fn create(&self, gcx: &Path) -> Result<String, String> {
        let dir = PrivateDir::new().ok_or("no private folder to receive the token in")?;
        let file = dir.0.join("token");
        let path = file
            .to_str()
            .ok_or("the private folder has no usable name")?;
        run(
            gcx,
            &[
                "org",
                "service-accounts",
                "create-token",
                &self.account,
                &self.name,
                "--ttl",
                "0",
                "--output-file",
                path,
            ],
        )?;
        let key = std::fs::read_to_string(&file).map_err(|_| "gcx wrote no token")?;
        Ok(key.trim_end().to_owned())
    }

    /// Revoke it if Grafana has it; what came of that, to end an error with.
    pub(super) fn revoke(&self, gcx: &Path) -> String {
        match self.delete(gcx) {
            Ok(true) => "; the new token was revoked".to_owned(),
            Ok(false) => String::new(),
            Err(_) => format!(
                "; if the service account {} in Grafana has a token named {}, delete it",
                self.bot, self.name
            ),
        }
    }

    fn delete(&self, gcx: &Path) -> Result<bool, String> {
        // creating it answers without its id, and no other command lists tokens
        let path = format!("/api/serviceaccounts/{}/tokens", self.account);
        let tokens = run(gcx, &["api", &path])?;
        let tokens = tokens.as_array().ok_or("gcx listed no tokens")?;
        let Some(found) = tokens.iter().find(|t| t["name"] == self.name.as_str()) else {
            return Ok(false);
        };
        let id = id(&found["id"]).ok_or("the token has no id")?;
        let delete = ["org", "service-accounts", "delete-token"];
        run(
            gcx,
            &[&delete[..], &[&self.account, &id, "--force"]].concat(),
        )?;
        Ok(true)
    }
}

/// The id of the Viewer service account named `bot`.
fn account(gcx: &Path, bot: &str) -> Result<String, String> {
    let list = run(gcx, &["org", "service-accounts", "list", "--limit", "0"])?;
    let mut accounts = list["items"].as_array().into_iter().flatten();
    let made;
    let found = if let Some(found) = accounts.find(|a| a["name"] == bot) {
        // a token does what its account may do
        if found["role"] != "Viewer" {
            let role = found["role"].as_str().unwrap_or("another role");
            return Err(format!(
                "Grafana has a service account named {bot} that is not read-only ({role}): make it a Viewer, or delete it"
            ));
        }
        &found["id"]
    } else {
        let create = ["org", "service-accounts", "create", bot, "--role", "Viewer"];
        made = run(gcx, &create)?;
        &made["target"]["id"]
    };
    id(found).ok_or_else(|| "gcx gave no id for the service account".to_owned())
}

/// A Grafana id, which gcx writes as a number or as text.
fn id(value: &Value) -> Option<String> {
    let id = match value {
        Value::String(id) => id.parse().ok()?,
        id => id.as_u64()?,
    };
    Some(id.to_string())
}

/// The JSON `gcx args` answers, on the login and the stack its config holds.
fn run(gcx: &Path, args: &[&str]) -> Result<Value, String> {
    let mut command = Command::new(gcx);
    // agent mode: errors come as JSON, and nothing waits for an answer
    command.arg("--agent").args(args).args(["-o", "json"]);
    command.stdin(Stdio::null()).stderr(Stdio::piped());
    // a `.gcx.yaml` here, or these variables, would point it at another Grafana
    command.current_dir("/");
    for (name, _) in std::env::vars_os() {
        if name.to_string_lossy().starts_with("GRAFANA_") {
            command.env_remove(name);
        }
    }
    let out = crate::cli::output_within(&mut command, crate::cli::NETWORK_TIMEOUT)
        .map_err(|e| format!("gcx did not answer: {e}"))?;
    let answer = serde_json::from_slice(&out.stdout).unwrap_or(Value::Null);
    if out.status.success() {
        return Ok(answer);
    }
    Err(why(&answer, &String::from_utf8_lossy(&out.stderr)))
}

/// Why gcx failed, on one line.
fn why(answer: &Value, stderr: &str) -> String {
    let error = &answer["error"];
    let said = [&error["summary"], &error["details"]]
        .into_iter()
        .filter_map(Value::as_str)
        // after a blank line comes an excerpt of its config
        .map(|text| text.split("\n\n").next().unwrap_or_default())
        .collect::<Vec<_>>()
        .join(": ");
    let said = if said.is_empty() { stderr } else { &said };
    let line = said.split_whitespace().collect::<Vec<_>>().join(" ");
    let line: String = line.chars().filter(|c| !c.is_control()).take(300).collect();
    if line.is_empty() {
        return "gcx failed without saying why".to_owned();
    }
    format!("gcx: {line}")
}

/// A folder only this user can enter, removed with what it holds when dropped.
struct PrivateDir(PathBuf);

impl PrivateDir {
    fn new() -> Option<Self> {
        let name = format!("mint-{}", uuid::Uuid::new_v4().simple());
        let dir = crate::agent::sandbox::runtime_dir()?.join(name);
        std::fs::DirBuilder::new().mode(0o700).create(&dir).ok()?;
        Some(Self(dir))
    }
}

impl Drop for PrivateDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_stack_comes_from_gcx_s_config() {
        let org = ("GRAFANA_ORG_ID", "1".to_owned());
        let cases = [
            (
                json!({"server":"https://acme.grafana.net/","org-id":1}),
                Some((Some("acme.grafana.net"), vec![org.clone()])),
            ),
            (
                json!({"server":"https://acme.grafana.net","stack-id":42,"org-id":0}),
                Some((
                    Some("acme.grafana.net"),
                    vec![("GRAFANA_STACK_ID", "42".to_owned())],
                )),
            ),
            (
                json!({"server":"https://example.com/grafana/","org-id":1}),
                Some((
                    Some("example.com"),
                    vec![
                        org.clone(),
                        (SERVER, "https://example.com/grafana".to_owned()),
                    ],
                )),
            ),
            // out of a sandbox's reach: the user must give the host
            (
                json!({"server":"http://localhost:3000","org-id":1}),
                Some((None, vec![org.clone()])),
            ),
            (
                json!({"server":"https://grafana.example.com:3000","org-id":1}),
                Some((None, vec![org])),
            ),
            (json!({}), None),
        ];
        for (grafana, want) in cases {
            let config = json!({"stacks":{"acme":{"grafana":grafana}}});
            let want = want.map(|(host, vars)| Stack {
                host: host.map(str::to_owned),
                vars,
            });
            assert_eq!(Stack::parse(&config).ok(), want, "{grafana}");
        }
        assert!(Stack::parse(&json!({"contexts":{"default":{}}})).is_err());
    }
}
