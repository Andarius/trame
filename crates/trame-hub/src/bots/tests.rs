use crate::{
    auth,
    testing::{MEMBER, TestPg, auth as headers, refs},
};
use axum::Router;
use serde_json::{Value, json};

pub(super) const BOT: &str = "00000000-0000-4000-8000-000000000201";
pub(super) const SCHEDULE: &str = "00000000-0000-4000-8000-000000000202";
const OTHER_BOT: &str = "00000000-0000-4000-8000-000000000203";

pub(super) struct Fixture {
    pub(super) pg: TestPg,
    pub(super) api: Router,
    pub(super) preferred: String,
    pub(super) alternate: String,
    pub(super) preferred_token: String,
    pub(super) alternate_token: String,
}

impl Fixture {
    pub(super) fn new(test: &str) -> Self {
        let pg = TestPg::new();
        let (api, _) = pg.routers();
        let mut client = pg.client();
        let preferred = format!("bots-{test}-preferred");
        let alternate = format!("bots-{test}-alternate");
        let preferred_token = auth::mint(&mut client, &preferred, Some(MEMBER)).unwrap();
        let alternate_token = auth::mint(&mut client, &alternate, Some(MEMBER)).unwrap();
        Self {
            pg,
            api,
            preferred,
            alternate,
            preferred_token,
            alternate_token,
        }
    }

    pub(super) fn definition(&self) -> Value {
        json!({
            "name": "scout", "provider": "claude", "sandbox": true,
            "slack": false, "tools": [], "schedules": [{
                "id": SCHEDULE, "name": "daily", "cron": "* * * * *", "prompt": "Check status",
                "enabled": true, "zone": "UTC", "preferred": self.preferred, "alternate": self.alternate,
            }],
        })
    }

    pub(super) fn send(&self, token: &str, body: &Value) -> (u16, Value) {
        let (status, reply, _) = self.pg.call(
            &self.api,
            "POST",
            "/api/bot-sync",
            &refs(&headers(token)),
            Some(body),
        );
        (status, reply)
    }

    pub(super) fn share(&self, definition: &Value) {
        let (status, reply) = self.send(
            &self.preferred_token,
            &json!({"op":"save", "id":BOT, "revision":0, "definition": definition}),
        );
        assert_eq!((status, &reply["revision"]), (200, &json!(1)), "{reply}");
    }

    pub(super) fn ready(
        &self,
        token: &str,
        revision: i64,
        enabled: bool,
        ready: bool,
        slack_ready: bool,
    ) {
        let body = json!({"bots": [{"id": BOT, "revision": revision, "enabled": enabled, "ready": ready, "slackReady": slack_ready, "reason": null}]});
        let (status, reply, _) = self.pg.call(
            &self.api,
            "POST",
            "/api/fleet",
            &refs(&headers(token)),
            Some(&body),
        );
        assert_eq!(status, 200, "{reply}");
    }
}

#[test]
fn definitions_are_member_scoped_and_compare_and_swap_survives_unsharing() {
    let f = Fixture::new("definitions");
    let mut client = f.pg.client();
    let (_, guest) = auth::invite(&mut client, "Guest", "bots-definitions-guest").unwrap();
    let other: String = client
        .query_one(
            "INSERT INTO users (role) VALUES ('member') RETURNING id::text",
            &[],
        )
        .unwrap()
        .get(0);
    let other_token = auth::mint(&mut client, "bots-definitions-other", Some(&other)).unwrap();
    let list = json!({"op":"list"});
    assert_eq!(f.send("invalid", &list).0, 401);
    assert_eq!(f.send(&guest, &list).0, 403);

    let definition = f.definition();
    f.share(&definition);
    let (status, response) = f.send(&f.alternate_token, &list);
    assert_eq!(
        (status, &response["device"], &response["user"]),
        (200, &json!(f.alternate), &json!(MEMBER))
    );
    assert_eq!(response["bots"][0]["source"], f.preferred);
    assert_eq!(response["bots"][0]["definition"], definition);
    let devices = response["bots"][0]["devices"].as_array().unwrap();
    assert_eq!(devices.len(), 2);
    assert!(devices.iter().all(|d| d["online"] == false));
    assert_eq!(f.send(&other_token, &list).1["bots"], json!([]));

    let save =
        |id, revision| json!({"op":"save", "id":id, "revision":revision, "definition":definition});
    assert_eq!(f.send(&other_token, &save(BOT, 0)).0, 200);
    assert_eq!(f.send(&f.alternate_token, &save(OTHER_BOT, 0)).0, 409);
    assert_eq!(
        f.send(&f.alternate_token, &list).1["bots"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let stale = f.send(&f.alternate_token, &save(BOT, 0));
    assert_eq!(
        (stale.0, &stale.1["revision"], &stale.1["definition"]),
        (409, &json!(1), &definition)
    );
    client.execute(
        "UPDATE shared_bots SET effective_minute = 0 WHERE user_id = $1::text::uuid AND id = $2::text::uuid",
        &[&MEMBER, &BOT],
    ).unwrap();
    let mut renamed = save(BOT, 1);
    renamed["definition"]["name"] = json!("daily-scout");
    assert_eq!(f.send(&f.alternate_token, &renamed).1["revision"], 2);
    assert_eq!(
        super::load(&mut client, MEMBER, BOT)
            .unwrap()
            .unwrap()
            .effective_minute,
        0
    );
    let mut rescheduled = save(BOT, 2);
    rescheduled["definition"]["schedules"][0]["cron"] = json!("0 8 * * *");
    assert_eq!(f.send(&f.alternate_token, &rescheduled).1["revision"], 3);
    let next = super::load(&mut client, MEMBER, BOT)
        .unwrap()
        .unwrap()
        .effective_minute;
    let now = super::server_now(&mut client).unwrap();
    assert!((now..=now + 60).contains(&next));
    let delete = json!({"op":"delete", "id":BOT, "revision":3});
    assert_eq!(f.send(&f.alternate_token, &delete).0, 403);
    assert_eq!(f.send(&f.preferred_token, &delete).1["revision"], 4);
    assert_eq!(f.send(&f.alternate_token, &list).1["bots"], json!([]));
    assert_eq!(f.send(&f.preferred_token, &save(BOT, 3)).0, 409);
    assert_eq!(f.send(&f.alternate_token, &save(BOT, 4)).0, 409);
    let mut reshare = save(BOT, 4);
    let local_through = now.div_euclid(60) * 60 + 120;
    reshare["localThrough"] = json!(local_through);
    assert_eq!(f.send(&f.preferred_token, &reshare).1["revision"], 5);
    assert_eq!(
        super::load(&mut client, MEMBER, BOT)
            .unwrap()
            .unwrap()
            .effective_minute,
        local_through + 60
    );
}
