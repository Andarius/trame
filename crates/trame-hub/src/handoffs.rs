//! Packages of runs moving between one member's machines, held in memory only: never in the database or its backups.

use axum::body::Bytes;
use std::{
    collections::HashMap,
    sync::{Mutex, PoisonError},
    time::{Duration, Instant},
};

/// The largest package taken; the apps refuse to build a bigger one.
pub(crate) const MAX_PACKAGE: usize = 128 * 1024 * 1024;
const MAX_TOTAL: usize = 512 * 1024 * 1024;
const KEEP: Duration = Duration::from_hours(1);

struct Package {
    member: String,
    from: String,
    to: String,
    bytes: Bytes,
    at: Instant,
}

/// What waits to be picked up, by id; a machine's new package replaces its previous one.
#[derive(Default)]
pub(crate) struct Handoffs(Mutex<HashMap<String, Package>>);

impl Handoffs {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Package>> {
        let mut held = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        held.retain(|_, p| p.at.elapsed() < KEEP);
        held
    }

    /// Keeps `bytes` for the machine `to` of the same member, or `None` when the hub holds too much.
    pub(crate) fn put(&self, member: &str, from: &str, to: &str, bytes: Bytes) -> Option<String> {
        let mut held = self.lock();
        held.retain(|_, p| p.from != from);
        if held.values().map(|p| p.bytes.len()).sum::<usize>() + bytes.len() > MAX_TOTAL {
            return None;
        }
        let id = trame_local::token::generate().ok()?;
        held.insert(
            id.clone(),
            Package {
                member: member.to_owned(),
                from: from.to_owned(),
                to: to.to_owned(),
                bytes,
                at: Instant::now(),
            },
        );
        Some(id)
    }

    /// The package `id`, for the machine it was sent to only.
    pub(crate) fn get(&self, member: &str, node: &str, id: &str) -> Option<Bytes> {
        self.lock()
            .get(id)
            .filter(|p| p.member == member && p.to == node)
            .map(|p| p.bytes.clone())
    }

    /// Forgets the package `id`, for either end of the move.
    pub(crate) fn remove(&self, member: &str, node: &str, id: &str) {
        let mut held = self.lock();
        if held
            .get(id)
            .is_some_and(|p| p.member == member && (p.to == node || p.from == node))
        {
            held.remove(id);
        }
    }

    /// Drops what nobody picked up in time.
    pub(crate) fn expire(&self) {
        drop(self.lock());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_machine_it_was_sent_to_gets_a_package() {
        let held = Handoffs::default();
        let put =
            |from: &str, to: &str| held.put("ju", from, to, Bytes::from_static(b"x")).unwrap();
        let first = put("laptop", "server");
        for (member, node, found) in [
            ("ju", "server", true),
            ("ju", "laptop", false),
            ("ju", "mac", false),
            ("other", "server", false),
        ] {
            assert_eq!(
                held.get(member, node, &first).is_some(),
                found,
                "{member} {node}"
            );
        }
        // another machine or member can't drop it; its sender's next move replaces it
        held.remove("ju", "mac", &first);
        held.remove("other", "server", &first);
        assert!(held.get("ju", "server", &first).is_some());
        let second = put("laptop", "server");
        assert!(held.get("ju", "server", &first).is_none());
        held.remove("ju", "server", &second);
        assert!(held.get("ju", "server", &second).is_none());
        let big = Bytes::from(vec![0; MAX_TOTAL / 2 + 1]);
        assert!(held.put("ju", "a", "b", big.clone()).is_some());
        assert!(held.put("ju", "c", "b", big).is_none());
    }
}
