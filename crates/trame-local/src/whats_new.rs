use serde_json::{Value, json};

include!(concat!(env!("OUT_DIR"), "/releases.rs"));

// a long-skipped upgrade shows its latest releases, not all of them
const MAX_RELEASES: usize = 5;

/// A release note's frontmatter title and its body.
fn split(note: &str) -> (Option<&str>, &str) {
    let Some(rest) = note.strip_prefix("---\n") else {
        return (None, note);
    };
    let Some((front, body)) = rest.split_once("\n---\n") else {
        return (None, note);
    };
    let title = front
        .lines()
        .find_map(|line| line.strip_prefix("title:"))
        .map(|t| t.trim().trim_matches('"'));
    (title, body.trim_start())
}

/// The release notes after `since` up to `current`, newest first; only `current`'s without a `since`.
fn pick<'a>(
    releases: &[(&'a str, &'a str)],
    current: &str,
    since: Option<&str>,
) -> Vec<(&'a str, &'a str)> {
    let mut picked: Vec<_> = releases
        .iter()
        .copied()
        .filter(|(version, _)| match since {
            Some(since) => {
                crate::update::newer(version, since) && !crate::update::newer(version, current)
            }
            None => *version == current,
        })
        .collect();
    picked.sort_by_key(|(version, _)| std::cmp::Reverse(crate::update::parts(version)));
    picked.truncate(MAX_RELEASES);
    picked
}

/// `GET /api/whats-new?since=<version>`: what changed since the version the app last showed.
pub fn serve(since: Option<&str>) -> Value {
    let current = crate::runtime::version();
    let releases: Vec<_> = pick(RELEASES, current, since)
        .into_iter()
        .map(|(version, note)| {
            let (title, body) = split(note);
            json!({"version":version,"title":title,"body":body})
        })
        .collect();
    json!({"current":current,"releases":releases})
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOTES: &[(&str, &str)] = &[
        ("0.9.0", "a"),
        ("0.10.0", "b"),
        ("0.11.0", "c"),
        ("0.12.0", "d"),
    ];

    #[test]
    fn picks() {
        for (since, want) in [
            (None, vec!["0.11.0"]),
            (Some("0.9.0"), vec!["0.11.0", "0.10.0"]),
            (Some("0.11.0"), vec![]),
            (Some("0.12.0"), vec![]),
            (Some("garbage"), vec![]),
        ] {
            let got: Vec<_> = pick(NOTES, "0.11.0", since).iter().map(|r| r.0).collect();
            assert_eq!(got, want, "since {since:?}");
        }
    }

    #[test]
    fn splits_frontmatter() {
        let note = "---\ntitle: \"v1 — Things\"\nsidebar:\n  label: \"v1\"\n---\n\nBody\n";
        assert_eq!(split(note), (Some("v1 — Things"), "Body\n"));
        assert_eq!(split("Body"), (None, "Body"));
    }

    #[test]
    fn embeds_every_release() {
        assert!(
            RELEASES
                .iter()
                .any(|(v, _)| *v == crate::runtime::version())
        );
    }
}
