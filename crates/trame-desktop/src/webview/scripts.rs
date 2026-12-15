// A block's `<script src>` from the network, inlined: the preview's policy runs inline scripts only.
use std::ops::Range;

use reqwest::Url;

use crate::remote;

const MAX_SCRIPT: u64 = 8 * 1024 * 1024;

/// Each `<script … src="http(s)://…"></script>` element in `html`, with its network URL.
pub(super) fn external(html: &str) -> Vec<(Range<usize>, Url)> {
    let lower = html.to_ascii_lowercase();
    let mut found = Vec::new();
    let mut at = 0;
    while let Some(start) = lower[at..].find("<script").map(|i| at + i) {
        let Some(open_end) = lower[start..].find('>').map(|i| start + i + 1) else {
            break;
        };
        let Some(close) = lower[open_end..].find("</script").map(|i| open_end + i) else {
            break;
        };
        let end = lower[close..]
            .find('>')
            .map_or(lower.len(), |i| close + i + 1);
        at = end;
        let tag = &html[start..open_end];
        let src = attribute(tag, "src");
        if let Some(url) = src.and_then(|src| remote::remote(&src)) {
            found.push((start..end, url));
        }
    }
    found
}

fn attribute(tag: &str, name: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    let mut from = 0;
    while let Some(i) = lower[from..].find(name).map(|i| from + i) {
        from = i + name.len();
        let before = lower[..i].chars().last();
        if !before.is_some_and(char::is_whitespace) {
            continue;
        }
        let rest = tag[from..].trim_start();
        let Some(value) = rest.strip_prefix('=') else {
            continue;
        };
        let value = value.trim_start();
        let (quote, body) = match value.chars().next()? {
            q @ ('"' | '\'') => (Some(q), &value[1..]),
            _ => (None, value),
        };
        let end = match quote {
            Some(q) => body.find(q)?,
            None => body
                .find(|c: char| c.is_whitespace() || c == '>')
                .unwrap_or(body.len()),
        };
        return Some(body[..end].replace("&amp;", "&"));
    }
    None
}

/// `html` with every fetched script inline; None while one is still loading. A failed one keeps its tag,
/// so the page's own fallback shows, as in a browser without the network.
#[cfg(all(target_os = "linux", feature = "webview"))]
pub(super) fn inline(html: &str) -> Option<String> {
    let scripts = external(html);
    let mut out = String::with_capacity(html.len());
    let mut at = 0;
    for (range, url) in scripts {
        let Ok(body) = remote::cached(&url)? else {
            continue;
        };
        out.push_str(&html[at..range.start]);
        out.push_str("<script>");
        // a script body cannot close its element early
        out.push_str(&String::from_utf8_lossy(&body).replace("</script", "<\\/script"));
        out.push_str("</script>");
        at = range.end;
    }
    out.push_str(&html[at..]);
    Some(out)
}

/// Fetches the scripts `html` names that this session does not hold yet.
pub(super) fn pending(html: &str) -> Vec<Url> {
    external(html)
        .into_iter()
        .map(|(_, url)| url)
        .filter(|url| remote::cached(url).is_none())
        .collect()
}

pub(super) async fn fetch(urls: Vec<Url>) {
    for url in urls {
        let _ = remote::fetch(url, MAX_SCRIPT).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_network_scripts_only() {
        let html = r#"<div id=p></div><script src="https://cdn.example.test/plotly.min.js"></script><SCRIPT type="module" SRC='http://cdn.example.test/a.js?x=1&amp;y=2'></SCRIPT><script>draw()</script><script src="/local.js"></script><script data-src="https://no.example.test/x.js"></script>"#;
        let found: Vec<String> = external(html)
            .into_iter()
            .map(|(range, url)| format!("{} {url}", &html[range][..7]))
            .collect();
        assert_eq!(
            found,
            [
                "<script https://cdn.example.test/plotly.min.js",
                "<SCRIPT http://cdn.example.test/a.js?x=1&y=2",
            ]
        );
    }
}
