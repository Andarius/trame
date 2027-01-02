use anyhow::Result;
use postgres::Client;
use serde_json::{Value, json};
use trame_local::fleet;
pub(super) fn enrolled_devices(client: &mut Client, user: &str) -> Result<Vec<String>> {
    Ok(client
        .query(
            "SELECT d.node_id FROM devices d
              WHERE d.user_id = $1::text::uuid AND NOT d.deleted
                AND d.id = (SELECT id FROM devices WHERE node_id = d.node_id AND NOT deleted ORDER BY id LIMIT 1)
                AND EXISTS (SELECT 1 FROM api_tokens WHERE node_id = d.node_id AND NOT revoked)
              ORDER BY d.node_id",
            &[&user],
        )?
        .into_iter()
        .map(|r| r.get(0))
        .collect())
}

fn ready_for(status: &Value, revision: i64) -> bool {
    status["revision"].as_i64() == Some(revision)
        && status["enabled"].as_bool() == Some(true)
        && status["ready"].as_bool() == Some(true)
}

pub(super) fn statuses(user: &str, id: &str, revision: i64, devices: &[String]) -> Vec<Value> {
    devices
        .iter()
        .map(|device| match fleet::bot_status(user, device, id) {
            Some(status) => {
                let ready = ready_for(&status, revision);
                let slack_ready = status["revision"].as_i64() == Some(revision)
                    && status["enabled"] == true && status["slackReady"] == true;
                let reason = if status["revision"].as_i64() == Some(revision) {
                    status["reason"].clone()
                } else {
                    json!("waiting for the current bot definition")
                };
                json!({"device": device, "enabled": status["enabled"], "ready": ready,
                       "reason": reason, "at": status["at"], "online": true, "slackReady": slack_ready})
            }
            None => json!({"device": device, "enabled": false, "ready": false,
                           "reason": null, "at": fleet::last_seen(user, device), "online": false, "slackReady": false}),
        })
        .collect()
}
