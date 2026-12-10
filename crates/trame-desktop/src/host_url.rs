use serde::Deserialize;
use serde_json::json;
use url::{Url, quirks};

#[derive(Deserialize)]
struct Operation {
    input: String,
    base: Option<String>,
    set: Option<(String, String)>,
}

pub(crate) fn parse(input: &str) -> Option<String> {
    let operation: Operation = serde_json::from_str(input).ok()?;
    let base = operation.base.as_deref().map(Url::parse).transpose().ok()?;
    let mut url = Url::options()
        .base_url(base.as_ref())
        .parse(&operation.input)
        .ok()?;
    if let Some((field, value)) = operation.set {
        match field.as_str() {
            "href" => quirks::set_href(&mut url, &value).ok()?,
            "protocol" => quirks::set_protocol(&mut url, &value).ok()?,
            "username" => quirks::set_username(&mut url, &value).ok()?,
            "password" => quirks::set_password(&mut url, &value).ok()?,
            "host" => quirks::set_host(&mut url, &value).ok()?,
            "hostname" => quirks::set_hostname(&mut url, &value).ok()?,
            "port" => quirks::set_port(&mut url, &value).ok()?,
            "pathname" => quirks::set_pathname(&mut url, &value),
            "search" => quirks::set_search(&mut url, &value),
            "hash" => quirks::set_hash(&mut url, &value),
            _ => return None,
        }
    }
    Some(
        json!({
            "href": quirks::href(&url),
            "origin": quirks::origin(&url),
            "protocol": quirks::protocol(&url),
            "username": quirks::username(&url),
            "password": quirks::password(&url),
            "host": quirks::host(&url),
            "hostname": quirks::hostname(&url),
            "port": quirks::port(&url),
            "pathname": quirks::pathname(&url),
            "search": quirks::search(&url),
            "hash": quirks::hash(&url),
        })
        .to_string(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_urls_and_returns_browser_properties() {
        let input = r#"{"input":"../p%C3%A9?x=1#id","base":"https://example.test:443/app/view"}"#;
        let result: serde_json::Value = serde_json::from_str(&parse(input).unwrap()).unwrap();
        assert_eq!(result["href"], "https://example.test/p%C3%A9?x=1#id");
        assert_eq!(result["origin"], "https://example.test");
        assert_eq!(result["protocol"], "https:");
        assert_eq!(result["port"], "");
        assert_eq!(result["search"], "?x=1");
        assert_eq!(result["hash"], "#id");
        assert!(parse(r#"{"input":"/path"}"#).is_none());
    }

    #[test]
    fn edits_search_without_disturbing_fragment() {
        let input = r#"{"input":"http://127.0.0.1:4810/#a","set":["search","?x=a+b#c"]}"#;
        let result: serde_json::Value = serde_json::from_str(&parse(input).unwrap()).unwrap();
        assert_eq!(result["href"], "http://127.0.0.1:4810/?x=a+b%23c#a");
        assert_eq!(result["port"], "4810");
    }
}
