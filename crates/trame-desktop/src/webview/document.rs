use data_url::DataUrl;
#[cfg(all(target_os = "linux", feature = "webview"))]
use std::fmt::Write as _;

const MAX_SOURCE: usize = 10 * 1024 * 1024;

pub(super) fn decode_html(src: &str) -> anyhow::Result<String> {
    anyhow::ensure!(src.len() <= MAX_SOURCE * 3 + 128, "HTML URL is too large");
    let data = DataUrl::process(src).map_err(|_| anyhow::anyhow!("Expected an HTML data URL"))?;
    anyhow::ensure!(
        data.mime_type().matches("text", "html"),
        "Expected text/html"
    );
    let mut bytes = Vec::new();
    data.decode(|chunk| {
        if bytes.len() + chunk.len() > MAX_SOURCE {
            return Err(());
        }
        bytes.extend_from_slice(chunk);
        Ok(())
    })
    .map_err(|_| anyhow::anyhow!("Invalid or oversized HTML data URL"))?;
    Ok(String::from_utf8(bytes)?)
}

#[cfg(all(target_os = "linux", feature = "webview"))]
pub(super) fn document(
    html: Option<&str>,
    src: Option<&str>,
    kind: Option<&str>,
    dark: bool,
) -> anyhow::Result<String> {
    let decoded;
    let source = match (html, src) {
        (Some(html), None) => html,
        (None, Some(src)) => {
            decoded = decode_html(src)?;
            &decoded
        }
        _ => anyhow::bail!("Supply exactly one of html or src"),
    };
    anyhow::ensure!(source.len() <= MAX_SOURCE, "Block source exceeds 10 MiB");
    let theme = if dark { "dark" } else { "light" };
    let (bg, fg) = if dark {
        ("#16181d", "#ecedf0")
    } else {
        ("#ffffff", "#23262c")
    };
    let policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'";
    let mut doc = format!(
        r#"<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="{policy}"><meta name="color-scheme" content="{theme}"><style>:root{{color-scheme:{theme};background:{bg};color:{fg};font:14px system-ui}}body{{margin:0;display:flow-root}}svg,img{{max-width:100%}}</style><script>{}</script>"#,
        include_str!("bootstrap.js")
    );
    match kind {
        None | Some("html") => {
            doc.push_str(
                "<script>window.addEventListener('load',window.trameReady,{once:true})</script>",
            );
            doc.push_str(source);
        }
        Some(kind) => {
            let script = match kind {
                "mermaid" => include_str!(concat!(env!("OUT_DIR"), "/mermaid.js")),
                "excalidraw" => include_str!(concat!(env!("OUT_DIR"), "/excalidraw.js")),
                _ => anyhow::bail!("Unknown diagram kind"),
            };
            let literal = serde_json::to_string(source)?.replace('<', "\\u003c");
            doc.push_str("<body><main id='diagram'></main><script>");
            doc.push_str(script);
            doc.push_str("</script><script>");
            write!(
                doc,
                "trameRenderDiagram(document.getElementById('diagram'),{literal},{dark}).then(trameReady).catch(e=>webkit.messageHandlers.error.postMessage(String(e)))"
            )?;
            doc.push_str("</script>");
        }
    }
    Ok(doc)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_decode_html_data() {
        assert_eq!(
            decode_html("data:text/html;base64,PGI+T0s8L2I+").unwrap(),
            "<b>OK</b>"
        );
        for url in [
            "file:///tmp/index.html",
            "http://127.0.0.1/api/status",
            "data:image/svg+xml,<svg/>",
        ] {
            assert!(decode_html(url).is_err());
        }
    }

    #[cfg(all(target_os = "linux", feature = "webview"))]
    #[test]
    fn source_is_data_in_diagram_script() {
        let doc = document(Some("</ScRiPt><b>"), None, Some("mermaid"), false).unwrap();
        assert!(doc.contains(r"\u003c/ScRiPt>\u003cb>"));
        assert!(!doc.contains("</ScRiPt>"));
        assert!(document(Some("hello"), Some("data:text/html,hi"), None, false).is_err());
    }
}
