use std::{collections::HashMap, sync::Arc, time::Duration};

use futures_util::{SinkExt, StreamExt};
use reqwest::{Client, Response, Url};
use serde_json::{Value, json};
use tokio::{
    sync::{Mutex, mpsc},
    time::{Instant, sleep, sleep_until, timeout},
};
use tokio_tungstenite::{connect_async, tungstenite::Message};

use super::{Config, Input, Mention, parse_event, slack_id};

const TIMEOUT: Duration = Duration::from_secs(15);

pub(in crate::agent) struct Api {
    config: Arc<Config>,
    client: Client,
    endpoint: String,
    next_message: Mutex<Instant>,
    /// pause between two posts, under Slack's one message per second
    gap: Duration,
}

pub(in crate::agent) struct Bot {
    pub(super) user: String,
    pub(super) id: String,
}

#[derive(Clone, Copy)]
enum Failure {
    RateLimited(Duration),
    Temporary,
    Rejected,
    /// the app's install lacks a scope the method needs
    MissingScope,
}

/// What Slack gave of the conversation a mention follows.
pub(in crate::agent) enum Earlier {
    /// quoted for the agent; none when nothing precedes the mention
    Read(Option<String>),
    /// the app may not read conversations: it lacks its history scopes
    Refused,
    /// a thread reply that names nobody, and does not answer the bot; `heard` when the bot
    /// took part in that thread
    NotAsked { heard: bool },
}

impl Api {
    pub(in crate::agent) fn new(config: Arc<Config>) -> anyhow::Result<Self> {
        Ok(Self {
            config,
            client: Client::builder()
                .timeout(TIMEOUT)
                .redirect(reqwest::redirect::Policy::none())
                .build()?,
            endpoint: "https://slack.com/api/".into(),
            next_message: Mutex::new(Instant::now()),
            gap: Duration::from_millis(1250),
        })
    }

    #[cfg(test)]
    pub(in crate::agent) fn with_test_endpoint(mut self, address: std::net::SocketAddr) -> Self {
        assert!(address.ip().is_loopback());
        self.endpoint = format!("http://{address}/api/");
        self.gap = Duration::from_millis(20);
        self
    }

    async fn call(&self, method: &str, token: &str, body: &Value) -> Result<Value, Failure> {
        let request = self
            .client
            .post(format!("{}{method}", self.endpoint))
            .bearer_auth(token)
            .json(body);
        Self::answer(request).await
    }

    async fn answer(request: reqwest::RequestBuilder) -> Result<Value, Failure> {
        let response = request.send().await.map_err(|_| Failure::Temporary)?;
        if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
            return Err(Failure::RateLimited(retry_after(&response)));
        }
        if !response.status().is_success() {
            return Err(if response.status().is_server_error() {
                Failure::Temporary
            } else {
                Failure::Rejected
            });
        }
        let body: Value = response.json().await.map_err(|_| Failure::Temporary)?;
        match (body["ok"].as_bool(), body["error"].as_str()) {
            (Some(true), _) => Ok(body),
            (_, Some("ratelimited" | "rate_limited")) => {
                Err(Failure::RateLimited(Duration::from_secs(60)))
            }
            (
                _,
                Some("internal_error" | "fatal_error" | "service_unavailable" | "request_timeout"),
            ) => Err(Failure::Temporary),
            (_, Some("missing_scope")) => Err(Failure::MissingScope),
            _ => Err(Failure::Rejected),
        }
    }

    async fn authenticate(&self) -> Result<Bot, Failure> {
        let body = self
            .call("auth.test", &self.config.bot_token, &json!({}))
            .await?;
        if body["team_id"] != self.config.team {
            return Err(Failure::Rejected);
        }
        let (Some(user), Some(id)) = (body["user_id"].as_str(), body["bot_id"].as_str()) else {
            return Err(Failure::Rejected);
        };
        if !slack_id(user, "UW") || !slack_id(id, "B") {
            return Err(Failure::Rejected);
        }
        Ok(Bot {
            user: user.to_owned(),
            id: id.to_owned(),
        })
    }

    pub(in crate::agent) async fn message(&self, body: &Value, update: bool) -> Option<Value> {
        let method = if update {
            "chat.update"
        } else {
            "chat.postMessage"
        };
        self.send(method, body, update).await
    }

    pub(in crate::agent) async fn delete(&self, channel: &str, ts: &str) -> bool {
        let body = json!({"channel":channel,"ts":ts});
        self.send("chat.delete", &body, true).await.is_some()
    }

    /// A read-only method; these take no JSON body.
    async fn read(&self, method: &str, query: &str) -> Result<Value, Failure> {
        let request = self
            .client
            .get(format!("{}{method}?{query}", self.endpoint))
            .bearer_auth(&self.config.bot_token);
        Self::answer(request).await
    }

    /// `user`'s profile, when the app may read profiles (`users:read`).
    async fn user(&self, user: &str) -> Option<Value> {
        if !slack_id(user, "UW") {
            return None;
        }
        let mut body = self
            .read("users.info", &format!("user={user}"))
            .await
            .ok()?;
        Some(body["user"].take())
    }

    /// `user`'s profile picture, when the app may read profiles (`users:read`).
    pub(in crate::agent) async fn avatar(&self, user: &str) -> Option<String> {
        self.user(user).await?["profile"]["image_48"]
            .as_str()
            .filter(|url| url.starts_with("https://") && url.len() <= 1024)
            .map(str::to_owned)
    }

    /// The conversation `mention` follows, quoted for its agent.
    pub(in crate::agent) async fn context(&self, mention: &Mention) -> Earlier {
        let (method, query) = if mention.threaded() {
            let query = format!(
                "channel={}&ts={}&limit=200",
                mention.channel, mention.thread
            );
            ("conversations.replies", query)
        } else {
            let query = format!("channel={}&latest={}&limit=15", mention.channel, mention.ts);
            ("conversations.history", query)
        };
        let body = match self.read(method, &query).await {
            Ok(body) => body,
            // a reply that names nobody starts nothing unless its thread says it is the bot's
            Err(_) if mention.reply_to.is_some() => return Earlier::NotAsked { heard: false },
            Err(Failure::MissingScope) => {
                eprintln!("Slack {method} refused: the app lacks its history scopes");
                return Earlier::Refused;
            }
            Err(_) => {
                eprintln!("Slack {method} failed");
                return Earlier::Read(None);
            }
        };
        let messages = body["messages"].as_array().map_or(&[][..], Vec::as_slice);
        if let Some(bot) = &mention.reply_to
            && !super::answers(mention, messages, bot)
        {
            let heard = messages.iter().any(|m| m["user"] == bot.as_str());
            return Earlier::NotAsked { heard };
        }
        let mut ids: Vec<&str> = messages
            .iter()
            .filter_map(|m| m["user"].as_str())
            .filter(|u| slack_id(u, "UW"))
            .collect();
        ids.sort_unstable();
        ids.dedup();
        ids.truncate(20);
        let profiles = futures_util::future::join_all(ids.iter().map(|id| self.user(id))).await;
        let names: HashMap<String, String> = ids
            .iter()
            .zip(profiles)
            .filter_map(|(id, user)| Some(((*id).to_owned(), display_name(&user?)?)))
            .collect();
        Earlier::Read(super::context(mention, messages, &names))
    }

    /// Who sent `mention` and where, by name when the app may read them (`users:read`,
    /// `channels:read`, `groups:read`).
    pub(in crate::agent) async fn whence(&self, mention: &Mention) -> (String, String) {
        let query = format!("channel={}", mention.channel);
        let (user, channel) = tokio::join!(
            self.user(&mention.user),
            self.read("conversations.info", &query)
        );
        let sender = user
            .as_ref()
            .and_then(display_name)
            .unwrap_or_else(|| format!("Slack user {}", mention.user));
        let channel = channel.ok().map(|mut c| c["channel"].take());
        let place = match &channel {
            _ if mention.channel.starts_with('D') => "a direct message".to_owned(),
            Some(c) => match c["name"]
                .as_str()
                .filter(|n| !n.is_empty() && n.len() <= 80)
            {
                Some(name) => format!("#{name}"),
                None => "a channel".to_owned(),
            },
            None => "a channel".to_owned(),
        };
        let origin = if mention.threaded() {
            format!("{place} · thread")
        } else {
            place
        };
        (sender, origin)
    }

    /// Post `body` to `method` one message at a time; `retry` also retries a temporary failure.
    async fn send(&self, method: &str, body: &Value, retry: bool) -> Option<Value> {
        for attempt in 0..4 {
            let response = {
                let mut next = self.next_message.lock().await;
                sleep_until(*next).await;
                let response = self.call(method, &self.config.bot_token, body).await;
                let wait = match response {
                    Err(Failure::RateLimited(wait)) => wait,
                    _ => self.gap,
                };
                *next = Instant::now() + wait;
                response
            };
            match response {
                Ok(response) => return Some(response),
                Err(Failure::RateLimited(_)) => {}
                Err(Failure::Temporary) if retry => sleep(backoff(attempt)).await,
                _ => break,
            }
        }
        eprintln!("Slack {method} failed");
        None
    }

    /// Hold the Socket Mode connection until Slack refuses a token, which it returns.
    pub(in crate::agent) async fn listen(&self, input: &mpsc::Sender<Input>) -> &'static str {
        let mut attempt = 0;
        let bot = loop {
            let wait = match self.authenticate().await {
                Ok(bot) => break bot,
                Err(Failure::Rejected | Failure::MissingScope) => {
                    eprintln!("Slack auth.test failed");
                    return "Slack refused the bot token";
                }
                Err(Failure::Temporary) => backoff(attempt),
                Err(Failure::RateLimited(wait)) => wait,
            };
            attempt = attempt.saturating_add(1);
            sleep(wait).await;
        };
        let mut attempt = 0;
        loop {
            let opened_at = Instant::now();
            let wait = match self.socket(input, &bot).await {
                Ok(()) | Err(Failure::Temporary) => backoff(attempt),
                Err(Failure::RateLimited(wait)) => wait,
                Err(Failure::Rejected | Failure::MissingScope) => {
                    eprintln!("Slack apps.connections.open failed");
                    return "Slack refused the app token";
                }
            };
            attempt = if opened_at.elapsed() >= Duration::from_secs(60) {
                0
            } else {
                attempt.saturating_add(1)
            };
            sleep(wait).await;
        }
    }

    async fn socket(&self, input: &mpsc::Sender<Input>, bot: &Bot) -> Result<(), Failure> {
        let response = self
            .call("apps.connections.open", &self.config.app_token, &json!({}))
            .await?;
        let url = response["url"]
            .as_str()
            .and_then(|url| {
                #[cfg(test)]
                if self.endpoint.starts_with("http://") {
                    let url = Url::parse(url).ok()?;
                    let mut origin = Url::parse(&self.endpoint).ok()?;
                    origin.set_scheme("ws").ok()?;
                    return (url.origin() == origin.origin()
                        && url.username().is_empty()
                        && url.password().is_none())
                    .then_some(url);
                }
                socket_url(url)
            })
            .ok_or(Failure::Rejected)?;
        let (mut ws, _) = timeout(TIMEOUT, connect_async(url.as_str()))
            .await
            .map_err(|_| Failure::Temporary)?
            .map_err(|_| Failure::Temporary)?;
        loop {
            let frame = timeout(Duration::from_secs(90), ws.next())
                .await
                .map_err(|_| Failure::Temporary)?;
            let Some(frame) = frame else { return Ok(()) };
            let frame = frame.map_err(|_| Failure::Temporary)?;
            let reply = match frame {
                Message::Text(text) => {
                    let Ok(frame) = serde_json::from_str::<Value>(&text) else {
                        continue;
                    };
                    if frame["type"] == "disconnect" {
                        return Ok(());
                    }
                    let Some(id) = frame["envelope_id"].as_str().filter(|s| s.len() <= 128) else {
                        continue;
                    };
                    if let Some(event) = parse_event(&self.config, bot, &frame)
                        && input.try_send(event).is_err()
                    {
                        continue;
                    }
                    Message::Text(json!({"envelope_id":id}).to_string().into())
                }
                Message::Ping(bytes) => Message::Pong(bytes),
                Message::Close(_) => return Ok(()),
                _ => continue,
            };
            timeout(Duration::from_secs(2), ws.send(reply))
                .await
                .map_err(|_| Failure::Temporary)?
                .map_err(|_| Failure::Temporary)?;
        }
    }
}

/// Who a bot token speaks for, as auth.test tells.
#[derive(Debug)]
pub(in crate::agent) struct Identity {
    pub team: String,
    pub team_name: String,
    pub user: String,
    pub user_name: String,
    pub bot: String,
}

/// Slack's Web API; an isolated (dev or test) instance may point it at a loopback fake.
pub(super) fn endpoint() -> String {
    std::env::var("TRAME_SLACK_API_URL")
        .ok()
        .filter(|_| crate::isolated_mode())
        .filter(|u| {
            Url::parse(u).is_ok_and(|u| u.scheme() == "http" && u.host_str() == Some("127.0.0.1"))
        })
        .unwrap_or_else(|| "https://slack.com/api/".into())
}

/// Check a bot app's tokens: auth.test with the bot token, then apps.connections.open with the
/// app token, which proves Socket Mode is on. The error is what to show the user.
pub(in crate::agent) async fn verify(app_token: &str, bot_token: &str) -> Result<Identity, String> {
    let client = Client::builder()
        .timeout(TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "the HTTP client could not be started".to_owned())?;
    let endpoint = endpoint();
    let call = async |method: &str, token: &str, which: &str| -> Result<Value, String> {
        let body: Value = client
            .post(format!("{endpoint}{method}"))
            .bearer_auth(token)
            .json(&json!({}))
            .send()
            .await
            .map_err(|_| "Slack could not be reached".to_owned())?
            .json()
            .await
            .map_err(|_| "Slack sent an unexpected answer".to_owned())?;
        if body["ok"] == true {
            return Ok(body);
        }
        let error = body["error"].as_str().unwrap_or("unknown_error");
        let error: String = error
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
            .take(64)
            .collect();
        Err(format!("Slack refused the {which} token: {error}"))
    };
    let auth = call("auth.test", bot_token, "bot").await?;
    let text = |k: &str| auth[k].as_str().unwrap_or_default().to_owned();
    let identity = Identity {
        team: text("team_id"),
        team_name: auth["team"]
            .as_str()
            .unwrap_or_default()
            .chars()
            .take(80)
            .collect(),
        user: text("user_id"),
        user_name: auth["user"]
            .as_str()
            .unwrap_or_default()
            .chars()
            .take(80)
            .collect(),
        bot: text("bot_id"),
    };
    if !slack_id(&identity.team, "TE")
        || !slack_id(&identity.user, "UW")
        || !slack_id(&identity.bot, "B")
    {
        return Err("that is not a bot token: copy the Bot User OAuth Token".into());
    }
    let open = call("apps.connections.open", app_token, "app").await?;
    if !open["url"].is_string() {
        return Err("Slack sent no Socket Mode address".into());
    }
    Ok(identity)
}

/// The name a Slack profile shows.
fn display_name(user: &Value) -> Option<String> {
    [
        &user["profile"]["display_name"],
        &user["real_name"],
        &user["name"],
    ]
    .into_iter()
    .filter_map(Value::as_str)
    .map(str::trim)
    .find(|n| !n.is_empty())
    .map(|n| n.chars().take(80).collect())
}

fn backoff(attempt: u32) -> Duration {
    let cap = 1000u64 << attempt.min(5);
    let random = u64::from(uuid::Uuid::new_v4().as_bytes()[0]);
    Duration::from_millis(cap * (192 + random / 2) / 256)
}

fn retry_after(response: &Response) -> Duration {
    Duration::from_secs(
        response
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|seconds| (1..=86_400).contains(seconds))
            .unwrap_or(60),
    )
}

fn socket_url(url: &str) -> Option<Url> {
    let url = Url::parse(url).ok()?;
    let host = url.host_str()?;
    (url.scheme() == "wss"
        && host.ends_with(".slack.com")
        && url.port_or_known_default() == Some(443)
        && url.username().is_empty()
        && url.password().is_none())
    .then_some(url)
}

#[cfg(test)]
mod tests {
    use super::socket_url;

    #[test]
    fn socket_only_connects_to_slack_over_tls() {
        for (url, supported) in [
            ("wss://wss-primary.slack.com/link/?ticket=fixture", true),
            ("ws://wss-primary.slack.com/link/", false),
            ("wss://slack.com.example.org/", false),
            ("wss://user@wss.slack.com/", false),
            ("wss://wss.slack.com:8443/", false),
        ] {
            assert_eq!(socket_url(url).is_some(), supported, "{url}");
        }
    }
}
