use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};

/// A Claude Code config dir with its own login: the default one, and each `~/.claude-*` logged in to Claude.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Account {
    pub dir: PathBuf,
    /// Claude Code's own default: launched without a `CLAUDE_CONFIG_DIR` of Trame's
    pub default: bool,
    pub email: Option<String>,
}

impl Account {
    /// The dir to pass as `CLAUDE_CONFIG_DIR`, for an account other than the default.
    pub fn config_dir(&self) -> Option<&Path> {
        (!self.default).then_some(self.dir.as_path())
    }
}

const TTL: Duration = Duration::from_secs(30);

/// This machine's Claude accounts, the default first.
pub fn all() -> Vec<Account> {
    static CACHE: Mutex<Option<(Instant, Vec<Account>)>> = Mutex::new(None);
    let mut cache = CACHE.lock().unwrap();
    if let Some((_, accounts)) = cache.as_ref().filter(|(at, _)| at.elapsed() < TTL) {
        return accounts.clone();
    }
    let Some(home) = std::env::var_os("HOME").map(PathBuf::from) else {
        return Vec::new();
    };
    let configured = std::env::var_os("CLAUDE_CONFIG_DIR").map(PathBuf::from);
    let accounts = discover(&home, configured.as_deref());
    *cache = Some((Instant::now(), accounts.clone()));
    accounts
}

/// Every account's config dir, the default first.
pub fn dirs() -> Vec<PathBuf> {
    all().into_iter().map(|a| a.dir).collect()
}

/// The account whose config dir is `dir`, as an API names it.
pub fn find(dir: &str) -> Option<Account> {
    all().into_iter().find(|a| a.dir.as_os_str() == dir)
}

/// The account holding session `id`'s transcript.
pub fn holding(id: &str) -> Option<Account> {
    uuid::Uuid::parse_str(id).ok()?;
    let name = format!("{id}.jsonl");
    all().into_iter().find(|a| {
        fs::read_dir(a.dir.join("projects"))
            .into_iter()
            .flatten()
            .flatten()
            .any(|p| p.path().join(&name).is_file())
    })
}

/// What a shell command starts with to run Claude Code on the account of `dir` (none for the default).
pub fn env_prefix(dir: Option<&Path>) -> String {
    dir.and_then(Path::to_str)
        .filter(|d| !d.chars().any(char::is_control))
        .map(|d| format!("CLAUDE_CONFIG_DIR={} ", crate::terminal::shq(d)))
        .unwrap_or_default()
}

/// The prefix that resumes session `id` on the account holding it.
pub fn resume_prefix(id: &str) -> String {
    env_prefix(holding(id).as_ref().and_then(Account::config_dir))
}

/// The colors a non-default account's mark can take; the web maps each to a theme color.
pub const COLORS: [&str; 4] = ["blue", "violet", "pink", "teal"];
const NAME_MAX: usize = 24;
// a webmail domain names no organization
const WEBMAIL: [&str; 12] = [
    "gmail",
    "googlemail",
    "outlook",
    "hotmail",
    "live",
    "icloud",
    "me",
    "yahoo",
    "proton",
    "protonmail",
    "gmx",
    "fastmail",
];

/// Every account with its display name and, unless it is the default, its mark's color: set in settings, else derived.
pub fn named(settings: &Path) -> Value {
    let chosen = &crate::settings::read(settings)["claudeAccounts"];
    let mut taken: Vec<String> = Vec::new();
    let mut extra = 0;
    let accounts = all()
        .into_iter()
        .map(|a| {
            let set = &chosen[a.dir.to_string_lossy().as_ref()];
            let name = set["name"]
                .as_str()
                .map_or_else(|| default_name(&a, &taken), str::to_owned);
            taken.push(name.clone());
            let color = (!a.default).then(|| {
                extra += 1;
                set["color"]
                    .as_str()
                    .filter(|c| COLORS.contains(c))
                    .unwrap_or(COLORS[(extra - 1) % COLORS.len()])
            });
            json!({"dir": a.dir, "default": a.default, "email": a.email, "name": name, "color": color})
        })
        .collect();
    Value::Array(accounts)
}

/// Saves the name and color chosen for account `dir`; a blank name or no color goes back to the derived one.
pub fn save(settings: &Path, body: &Value) -> anyhow::Result<Result<(), &'static str>> {
    let Some(account) = body["dir"].as_str().and_then(find) else {
        return Ok(Err("unknown Claude account"));
    };
    let name = trame_core::trim(body["name"].as_str().unwrap_or(""));
    if name.chars().count() > NAME_MAX || name.chars().any(char::is_control) {
        return Ok(Err("name too long or not printable"));
    }
    let color = body["color"].as_str().filter(|c| COLORS.contains(c));
    let mut set = serde_json::Map::new();
    if !name.is_empty() {
        set.insert("name".into(), name.into());
    }
    if let Some(color) = color.filter(|_| !account.default) {
        set.insert("color".into(), color.into());
    }
    crate::settings::update(settings, |s| {
        if !s["claudeAccounts"].is_object() {
            s["claudeAccounts"] = json!({});
        }
        if let Some(all) = s["claudeAccounts"].as_object_mut() {
            let key = account.dir.to_string_lossy().into_owned();
            if set.is_empty() {
                all.remove(&key);
            } else {
                all.insert(key, Value::Object(set));
            }
        }
        Ok(())
    })?;
    Ok(Ok(()))
}

/// A name for `a` not in `taken`: its email's organization, else its folder's suffix, else its email's user.
fn default_name(a: &Account, taken: &[String]) -> String {
    let (user, domain) = a.email.as_deref().and_then(|e| e.split_once('@')).unzip();
    let org = domain
        .and_then(|d| d.split('.').next())
        .filter(|o| !WEBMAIL.contains(&o.to_lowercase().as_str()));
    let suffix = a
        .dir
        .file_name()
        .and_then(|n| n.to_str())
        .and_then(|n| n.strip_prefix(".claude-"));
    let folder = a
        .dir
        .file_name()
        .map(|n| n.to_string_lossy().trim_start_matches('.').to_owned());
    [org, suffix, user]
        .into_iter()
        .flatten()
        .filter(|n| !n.is_empty())
        .map(str::to_owned)
        .chain(folder)
        .find(|n| !taken.contains(n))
        .unwrap_or_else(|| a.dir.to_string_lossy().into_owned())
}

fn discover(home: &Path, configured: Option<&Path>) -> Vec<Account> {
    let default_dir = configured.map_or_else(|| home.join(".claude"), Path::to_path_buf);
    // the login lives in the config dir's `.claude.json`, but in the home's for the unset default
    let default_login = match configured {
        Some(_) => default_dir.join(".claude.json"),
        None => home.join(".claude.json"),
    };
    let mut extra: Vec<Account> = fs::read_dir(home)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| {
            e.file_name()
                .to_str()
                .is_some_and(|n| n.starts_with(".claude-"))
        })
        .map(|e| e.path())
        .filter(|dir| dir.is_dir() && *dir != default_dir)
        // a backend dir (an API key, another provider) has no Claude login
        .filter_map(|dir| {
            let login = login(&dir.join(".claude.json"))?;
            Some(Account {
                dir,
                default: false,
                email: login.email,
            })
        })
        .collect();
    extra.sort_by(|a, b| a.dir.cmp(&b.dir));
    let default = Account {
        email: login(&default_login).and_then(|l| l.email),
        dir: default_dir,
        default: true,
    };
    std::iter::once(default).chain(extra).collect()
}

#[derive(Deserialize)]
struct Login {
    #[serde(rename = "emailAddress")]
    email: Option<String>,
}

/// The Claude account the Claude Code config at `path` is logged in to, if any.
fn login(path: &Path) -> Option<Login> {
    #[derive(Deserialize)]
    struct Config {
        #[serde(rename = "oauthAccount")]
        oauth: Option<Login>,
    }
    let config: Config = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    config.oauth
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(path: &Path, body: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, body).unwrap();
    }

    const LOGGED_IN: &str = r#"{"oauthAccount":{"emailAddress":"me@work.io"},"projects":{}}"#;

    #[test]
    fn discover_lists_logged_in_config_dirs_after_the_default() {
        let root =
            std::env::temp_dir().join(format!("trame-accounts-{}", uuid::Uuid::new_v4().simple()));
        let home = root.as_path();
        write(
            &home.join(".claude.json"),
            r#"{"oauthAccount":{"emailAddress":"me@home.io"}}"#,
        );
        fs::create_dir_all(home.join(".claude")).unwrap();
        write(&home.join(".claude-l/.claude.json"), LOGGED_IN);
        // an API-key backend and a stray file are not accounts
        write(&home.join(".claude-glm/.claude.json"), r#"{"projects":{}}"#);
        fs::create_dir_all(home.join(".claude-kimi")).unwrap();
        write(&home.join(".claude-x.json"), LOGGED_IN);

        let accounts = discover(home, None);
        assert_eq!(
            accounts,
            vec![
                Account {
                    dir: home.join(".claude"),
                    default: true,
                    email: Some("me@home.io".into()),
                },
                Account {
                    dir: home.join(".claude-l"),
                    default: false,
                    email: Some("me@work.io".into()),
                },
            ]
        );
        // a configured default reads its login inside itself, and is not listed twice
        let accounts = discover(home, Some(&home.join(".claude-l")));
        assert_eq!(accounts.len(), 1);
        assert_eq!(accounts[0].email.as_deref(), Some("me@work.io"));
        assert!(accounts[0].default);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn default_name_prefers_the_email_organization_then_the_folder_then_the_user() {
        let account = |dir: &str, email: Option<&str>| Account {
            dir: PathBuf::from(dir),
            default: false,
            email: email.map(str::to_owned),
        };
        let name = |a: &Account, taken: &[&str]| {
            default_name(
                a,
                &taken.iter().map(|t| (*t).to_owned()).collect::<Vec<_>>(),
            )
        };
        assert_eq!(
            name(&account("/h/.claude", Some("me@obitrain.com")), &[]),
            "obitrain"
        );
        assert_eq!(
            name(&account("/h/.claude-l", Some("me@gmail.com")), &[]),
            "l"
        );
        assert_eq!(
            name(&account("/h/.claude", Some("jo@Gmail.com")), &[]),
            "jo"
        );
        // a second account of the same organization takes its folder's suffix
        assert_eq!(
            name(
                &account("/h/.claude-ops", Some("ops@obitrain.com")),
                &["obitrain"]
            ),
            "ops"
        );
        assert_eq!(name(&account("/h/.claude-x", None), &[]), "x");
        assert_eq!(name(&account("/h/.claude", None), &[]), "claude");
    }

    #[test]
    fn env_prefix_quotes_the_dir() {
        assert_eq!(env_prefix(None), "");
        assert_eq!(
            env_prefix(Some(Path::new("/h/it's"))),
            "CLAUDE_CONFIG_DIR='/h/it'\\''s' "
        );
        assert_eq!(env_prefix(Some(Path::new("/h/a\nb"))), "");
    }
}
