// Find in a box (Ctrl+F on a page): a `findQuery` box's text matches, numbered in tree order once per commit and
// highlighted where its text draws. Each run of text nodes is one string, as it draws; a match does not cross runs.
use crate::bridge::{Id, Kind, Tree};
use gpui::{AnyElement, HighlightStyle, IntoElement, StyledText, hsla};
use std::{
    collections::HashMap,
    hash::{Hash, Hasher},
    ops::Range,
};

#[derive(Default)]
pub(super) struct Find {
    scopes: HashMap<Id, Scope>,
}

#[derive(Default)]
struct Scope {
    // lowercased
    query: String,
    current: usize,
    // each text run's first node, and the number of its first match
    runs: HashMap<Id, usize>,
    count: usize,
    // the element whose text holds the current match
    hit: Option<Id>,
    reported: Option<usize>,
    scrolled: Option<(String, usize)>,
}

/// What a find box passes down to its text; it changes with the query and the current match, so cached regions redraw.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(super) struct Key {
    scope: Id,
    stamp: u64,
}

/// What a commit asks of the host: tell boxes their match count, scroll the current match into view.
#[derive(Default)]
pub(super) struct Effects {
    pub counts: Vec<(Id, usize)>,
    pub scroll: Vec<Id>,
}

/// Where `query` (lowercased) occurs in `text`, ignoring case.
pub(super) fn matches(text: &str, query: &str) -> Vec<Range<usize>> {
    if query.is_empty() {
        return Vec::new();
    }
    let lower = text.to_lowercase();
    // lowercasing kept the byte offsets: search it, else search the text as it is
    let haystack = if lower.len() == text.len() {
        &lower
    } else {
        text
    };
    haystack
        .match_indices(query)
        .map(|(at, _)| at..at + query.len())
        .filter(|r| text.is_char_boundary(r.start) && text.is_char_boundary(r.end))
        .collect()
}

fn hidden(tree: &Tree, id: Id) -> bool {
    let props = &tree.nodes[&id].props;
    props
        .style
        .as_ref()
        .is_some_and(|s| s.get("display").and_then(|d| d.as_str()) == Some("none"))
        || props
            .class_name
            .as_deref()
            .is_some_and(|c| c.split_whitespace().any(|c| c == "hidden"))
}

impl Scope {
    fn walk(&mut self, tree: &Tree, id: Id) {
        let mut children = tree.nodes[&id].children.iter().copied().peekable();
        while let Some(child) = children.next() {
            let node = &tree.nodes[&child];
            if node.kind == Kind::Text {
                let mut text = node.text.clone();
                while let Some(next) = children.next_if(|next| tree.nodes[next].kind == Kind::Text)
                {
                    text.push_str(&tree.nodes[&next].text);
                }
                let found = matches(&text, &self.query).len();
                if found > 0 {
                    self.runs.insert(child, self.count);
                    if (self.count..self.count + found).contains(&self.current) {
                        self.hit = Some(id);
                    }
                    self.count += found;
                }
            } else if node.kind != Kind::Window && !node.kind.is_input() && !hidden(tree, child) {
                self.walk(tree, child);
            }
        }
    }
}

impl Find {
    /// Number the matches of every find box anew.
    pub(super) fn committed(&mut self, tree: &Tree) -> Effects {
        let live: Vec<Id> = tree
            .nodes
            .iter()
            .filter(|(_, n)| {
                n.props
                    .find_query
                    .as_deref()
                    .is_some_and(|q| !q.trim().is_empty())
            })
            .map(|(id, _)| *id)
            .collect();
        self.scopes.retain(|id, _| live.contains(id));
        let mut effects = Effects::default();
        for id in live {
            let props = &tree.nodes[&id].props;
            let scope = self.scopes.entry(id).or_default();
            scope.query = props
                .find_query
                .as_deref()
                .unwrap_or("")
                .trim()
                .to_lowercase();
            scope.runs.clear();
            (scope.count, scope.hit) = (0, None);
            // numbered before the walk, which marks the run holding it
            let wanted = props.find_current.unwrap_or(0);
            scope.current = wanted;
            scope.walk(tree, id);
            if scope.count > 0 && wanted >= scope.count {
                scope.current = wanted % scope.count;
                scope.runs.clear();
                scope.count = 0;
                scope.walk(tree, id);
            }
            if props.on_find && scope.reported != Some(scope.count) {
                scope.reported = Some(scope.count);
                effects.counts.push((id, scope.count));
            }
            let at = (scope.query.clone(), scope.current);
            if let Some(hit) = scope.hit
                && scope.scrolled.as_ref() != Some(&at)
            {
                scope.scrolled = Some(at);
                effects.scroll.push(hit);
            }
        }
        effects
    }

    /// What box `id` passes down: set while it searches.
    pub(super) fn key(&self, id: Id) -> Option<Key> {
        let scope = self.scopes.get(&id)?;
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        (&scope.query, scope.current, scope.count).hash(&mut hasher);
        Some(Key {
            scope: id,
            stamp: hasher.finish(),
        })
    }

    /// The matches in a run of text (`first` its first node, `value` as it draws), each marked if it is the current one.
    pub(super) fn highlights(&self, key: Key, first: Id, value: &str) -> Vec<(Range<usize>, bool)> {
        let Some(scope) = self.scopes.get(&key.scope) else {
            return Vec::new();
        };
        let Some(&start) = scope.runs.get(&first) else {
            return Vec::new();
        };
        matches(value, &scope.query)
            .into_iter()
            .enumerate()
            .map(|(n, range)| (range, start + n == scope.current))
            .collect()
    }
}

/// Text with its matches highlighted, the current one stronger.
pub(super) fn text(value: gpui::SharedString, found: Vec<(Range<usize>, bool)>) -> AnyElement {
    let match_bg = hsla(45. / 360., 0.95, 0.55, 0.35);
    let current_bg = hsla(30. / 360., 0.95, 0.55, 1.);
    StyledText::new(value)
        .with_highlights(found.into_iter().map(|(range, current)| {
            let style = if current {
                HighlightStyle {
                    background_color: Some(current_bg),
                    color: Some(hsla(0., 0., 0.05, 1.)),
                    ..HighlightStyle::default()
                }
            } else {
                HighlightStyle {
                    background_color: Some(match_bg),
                    ..HighlightStyle::default()
                }
            };
            (range, style)
        }))
        .into_any_element()
}

#[cfg(test)]
mod tests {
    use super::matches;

    #[test]
    fn matches_ignore_case_and_keep_byte_offsets() {
        for (text, query, want) in [
            ("Décisions et décision", "déci", vec![0..5, 14..19]),
            ("ETL etl Etl", "etl", vec![0..3, 4..7, 8..11]),
            ("aaaa", "aa", vec![0..2, 2..4]),
            ("nothing", "x", vec![]),
            ("anything", "", vec![]),
        ] {
            assert_eq!(matches(text, query), want, "{text:?} / {query:?}");
        }
    }
}
