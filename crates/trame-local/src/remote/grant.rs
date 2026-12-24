//! The runs this machine's user asked other machines to send here: each such request carries a grant, which
//! lets that one run in whatever this machine's settings let others do.

use super::rpc;
use crate::sync::Sync;
use serde_json::Value;
use std::{
    sync::Mutex,
    time::{Duration, SystemTime},
};

/// How long a run may take to end its turn and come.
pub(super) const TO_ARRIVE: Duration = Duration::from_hours(24);
// a refused package may be asked for again: `node` may not have heard the answer
const REPEATS: Duration = Duration::from_mins(5);

static GRANTS: Mutex<Vec<Grant>> = Mutex::new(Vec::new());

struct Grant {
    id: String,
    node: String,
    run: String,
    /// the command it went out with; none for a preview, which only lets `node` ask if the run could come
    cmd: Option<String>,
    until: SystemTime,
    /// the one package it takes, once that came
    handoff: Option<String>,
    /// used up or called off, and kept so that its command gets no other
    closed: bool,
}

/// The grant for the run `run` of the machine `node`, good for `life`: a repeated `cmd` gets its first one again.
pub(super) fn give(node: &str, run: &str, cmd: Option<&str>, life: Duration) -> String {
    let now = SystemTime::now();
    let mut grants = GRANTS.lock().unwrap();
    grants.retain(|g| g.until > now);
    let same =
        |g: &&Grant| cmd.is_some() && g.cmd.as_deref() == cmd && g.node == node && g.run == run;
    if let Some(known) = grants.iter().find(same) {
        return known.id.clone();
    }
    let id = uuid::Uuid::new_v4().to_string();
    grants.push(Grant {
        id: id.clone(),
        node: node.to_owned(),
        run: run.to_owned(),
        cmd: cmd.map(str::to_owned),
        until: now + life,
        handoff: None,
        closed: false,
    });
    id
}

/// Whether the grant in `params` is good for `node`: for an offer, or for the package `handoff`, its first one.
fn good(node: &str, params: &Value, handoff: Option<&str>) -> bool {
    let now = SystemTime::now();
    let mut grants = GRANTS.lock().unwrap();
    let Some(grant) = grants
        .iter_mut()
        .find(|g| params["grant"] == g.id && g.node == node && !g.closed && g.until > now)
    else {
        return false;
    };
    // offers come first: past its package, nothing but that one is left to ask for
    let Some(handoff) = handoff else {
        return grant.handoff.is_none();
    };
    grant.cmd.is_some() && grant.handoff.get_or_insert_with(|| handoff.to_owned()) == handoff
}

/// Lets `node` bring a run here if this machine asked for it or its settings allow it; one called off stays out.
pub(super) fn welcome(
    sync: &Sync,
    node: &str,
    params: &Value,
    handoff: Option<&str>,
) -> Result<(), String> {
    if good(node, params, handoff) {
        return Ok(());
    }
    let closed = |g: &Grant| params["grant"] == g.id && g.node == node && g.closed;
    if GRANTS.lock().unwrap().iter().any(closed) {
        return Err("that machine no longer waits for this run".to_owned());
    }
    rpc::permitted(sync)?;
    if super::sandboxed(sync) {
        return Err(
            "agents run in the sandbox there, which can't go on with a conversation".to_owned(),
        );
    }
    Ok(())
}

/// Forgets the grant `id` of `node`: a preview is over, or the run was refused and its command starts afresh.
pub(super) fn end(node: &str, id: &str) {
    GRANTS
        .lock()
        .unwrap()
        .retain(|g| g.id != id || g.node != node);
}

/// Closes every grant for the run `run` of `node`: it was called off.
pub(super) fn revoke(node: &str, run: &str) {
    close(&mut GRANTS.lock().unwrap(), node, run);
}

fn close(grants: &mut [Grant], node: &str, run: &str) {
    for grant in grants.iter_mut().filter(|g| g.node == node && g.run == run) {
        grant.closed = true;
    }
}

/// `node` got its answer to what it asked with the grant in `params`: the run is here, or was refused.
pub(super) fn answered(node: &str, params: &Value, here: bool) {
    let mut grants = GRANTS.lock().unwrap();
    let Some(grant) = grants
        .iter_mut()
        .find(|g| params["grant"] == g.id && g.node == node && !g.closed)
    else {
        return;
    };
    if here {
        let run = grant.run.clone();
        close(&mut grants, node, &run);
    } else if grant.handoff.is_none() {
        // refused before any package: `node` gives up
        grant.closed = true;
    } else {
        grant.until = grant.until.min(SystemTime::now() + REPEATS);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_grant_lets_in_one_package_from_the_machine_it_was_made_for() {
        let dir = std::env::temp_dir().join(format!("trame-grant-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let set = |name: &str, settings: Value| {
            let path = dir.join(name);
            std::fs::write(&path, settings.to_string()).unwrap();
            Sync::new(dir.clone(), path, "here".into(), true)
        };
        let off = set("off", json!({}));
        let watch = set("watch", json!({"remoteControl":"observe"}));
        let control = set("control", json!({"remoteControl":"control"}));
        let sandbox = set(
            "sandbox",
            json!({"remoteControl":"control","remoteSandbox":true}),
        );
        let hour = Duration::from_hours(1);
        let make = |run: &str, cmd, life| json!({"grant":give("mac", run, cmd, life)});
        let none = json!({});
        let unknown = json!({"grant":"made-up"});
        let fresh = make("fresh", Some("c1"), hour);
        let preview = make("preview", None, hour);
        let expired = make("expired", Some("c1"), Duration::ZERO);
        let (used, twin) = (
            make("used", Some("c1"), hour),
            make("used", Some("c2"), hour),
        );
        assert_eq!(welcome(&off, "mac", &used, Some("h1")), Ok(()));
        answered("mac", &used, true);
        let declined = make("declined", Some("c1"), hour);
        answered("mac", &declined, false);
        let refused = make("refused", Some("c1"), hour);
        assert_eq!(welcome(&off, "mac", &refused, Some("h1")), Ok(()));
        answered("mac", &refused, false);
        let revoked = make("revoked", Some("c1"), hour);
        assert_eq!(welcome(&off, "mac", &revoked, Some("h1")), Ok(()));
        revoke("mac", "revoked");
        // a command sent again: the grant it had, even used up, unless the run was refused
        assert_eq!(make("fresh", Some("c1"), hour), fresh);
        assert_eq!(make("used", Some("c1"), hour), used);
        let ended = make("ended", Some("c1"), hour);
        end("box", ended["grant"].as_str().unwrap());
        assert_eq!(make("ended", Some("c1"), hour), ended);
        end("mac", ended["grant"].as_str().unwrap());
        assert_ne!(make("ended", Some("c1"), hour), ended);
        for (name, sync, node, params, handoff, lets_in) in [
            ("no grant, off", &off, "mac", &none, None, false),
            ("no grant, watching", &watch, "mac", &none, None, false),
            ("no grant, control", &control, "mac", &none, None, true),
            ("no grant, sandboxed", &sandbox, "mac", &none, None, false),
            ("unknown", &off, "mac", &unknown, Some("h1"), false),
            ("another machine's", &off, "box", &fresh, Some("h1"), false),
            ("an offer", &off, "mac", &fresh, None, true),
            ("a package", &watch, "mac", &fresh, Some("h1"), true),
            (
                "it again, sandboxed",
                &sandbox,
                "mac",
                &fresh,
                Some("h1"),
                true,
            ),
            ("an offer past it", &off, "mac", &fresh, None, false),
            ("a second package", &off, "mac", &fresh, Some("h2"), false),
            ("a preview's offer", &off, "mac", &preview, None, true),
            (
                "a preview's package",
                &off,
                "mac",
                &preview,
                Some("h1"),
                false,
            ),
            ("expired", &off, "mac", &expired, None, false),
            ("used", &off, "mac", &used, Some("h1"), false),
            ("ended", &off, "mac", &ended, None, false),
            ("an offer refused", &off, "mac", &declined, None, false),
            (
                "another for a run that came",
                &off,
                "mac",
                &twin,
                Some("h2"),
                false,
            ),
            (
                "refused, asked again",
                &off,
                "mac",
                &refused,
                Some("h1"),
                true,
            ),
            ("refused, another", &off, "mac", &refused, Some("h2"), false),
            ("called off", &off, "mac", &revoked, Some("h1"), false),
            (
                "called off, control",
                &control,
                "mac",
                &revoked,
                Some("h1"),
                false,
            ),
        ] {
            assert_eq!(
                welcome(sync, node, params, handoff).is_ok(),
                lets_in,
                "{name}"
            );
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
