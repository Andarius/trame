//! Images waiting for the prompt that sends them, in memory only: a run's state and events get their small pictures.

use super::bots::image_type;
use axum::{
    body::{Body, Bytes, to_bytes},
    http::Request,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::VecDeque,
    time::{Duration, Instant},
};

/// The largest image taken; in base64 it stays under the 5 MB the model APIs allow.
pub(crate) const MAX_BYTES: usize = 7 << 19;
const PER_PROMPT: usize = 6;
/// A run holds two prompts' worth; past that the oldest goes.
const HELD: usize = 2 * PER_PROMPT;
pub(super) const KEEP: Duration = Duration::from_mins(10);

/// Why an image is refused, with its HTTP status.
type Refusal = (u16, &'static str);
const TOO_LARGE: Refusal = (413, "an image is up to 3.5 MiB");
const NOT_ONE: Refusal = (415, "an image is a PNG, JPEG, WebP or GIF");
const OTHER_TYPE: Refusal = (415, "this image is not the type it says it is");
const GONE: &str = "an image of this message is no longer held: send it again";
const TOO_MANY: &str = "a message takes up to 6 images";
const BAD_PICTURE: &str = "a small picture of this message is not one";
/// The most text one small picture takes: every view of the run gets it.
const THUMB: usize = 16 << 10;
const NAME: usize = 200;

/// The type `bytes` hold, when it is an image agents take.
pub(crate) fn check(bytes: &[u8]) -> Result<&'static str, Refusal> {
    if bytes.len() > MAX_BYTES {
        return Err(TOO_LARGE);
    }
    image_type(bytes).ok_or(NOT_ONE)
}

/// The image a request carries, and its type.
pub(crate) async fn read(req: Request<Body>) -> Result<(&'static str, Bytes), Refusal> {
    let declared = req
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .map(|v| v.trim().to_owned());
    let bytes = to_bytes(req.into_body(), MAX_BYTES)
        .await
        .map_err(|_| TOO_LARGE)?;
    let kind = check(&bytes)?;
    if declared.as_deref() != Some(kind) {
        return Err(OTHER_TYPE);
    }
    Ok((kind, bytes))
}

/// The image ids a prompt's payload names.
pub(super) fn named(payload: &Value) -> Result<Vec<&str>, &'static str> {
    match &payload["images"] {
        Value::Null => Ok(Vec::new()),
        Value::Array(ids) if ids.len() > PER_PROMPT => Err(TOO_MANY),
        Value::Array(ids) => {
            let ids: Option<_> = ids.iter().map(Value::as_str).collect();
            ids.ok_or(GONE)
        }
        _ => Err(GONE),
    }
}

/// Whether a model takes images, by the `inputs` its agent lists for it; unknown when it lists none.
pub(super) fn taken(inputs: &Value) -> Option<bool> {
    let inputs = inputs.as_array()?;
    Some(inputs.iter().any(|kind| kind == "image"))
}

/// What the conversation shows of a sent image.
#[derive(Deserialize, Serialize)]
struct Picture {
    name: String,
    width: u32,
    height: u32,
    /// a data URL
    thumb: String,
}

impl Picture {
    fn is_one(&self) -> bool {
        let data = self.thumb.strip_prefix("data:image/").and_then(|rest| {
            ["png", "jpeg", "webp"]
                .iter()
                .find_map(|kind| rest.strip_prefix(kind)?.strip_prefix(";base64,"))
        });
        let base64 = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=');
        self.thumb.len() <= THUMB
            && self.name.chars().count() <= NAME
            && data.is_some_and(|d| !d.is_empty() && d.bytes().all(base64))
    }
}

/// The small pictures a prompt's payload has, one for each of its `count` images; null when it has none.
pub(super) fn pictures(payload: &Value, count: usize) -> Result<Value, &'static str> {
    let given = &payload["pictures"];
    if given.is_null() {
        return Ok(Value::Null);
    }
    let pictures = Vec::<Picture>::deserialize(given).map_err(|_| BAD_PICTURE)?;
    if pictures.len() != count || !pictures.iter().all(Picture::is_one) {
        return Err(BAD_PICTURE);
    }
    serde_json::to_value(pictures).map_err(|_| BAD_PICTURE)
}

struct Image {
    id: String,
    /// as the run's agent takes it, encoded before the run's lock is taken
    block: Value,
    until: Instant,
}

/// The images a run holds, oldest first.
#[derive(Default)]
pub(super) struct Held(VecDeque<Image>);

impl Held {
    pub(super) fn hold(&mut self, id: String, block: Value) {
        if self.0.len() >= HELD {
            self.0.pop_front();
        }
        self.0.push_back(Image {
            id,
            block,
            until: Instant::now() + KEEP,
        });
    }

    pub(super) fn forget(&mut self, id: &str) {
        self.0.retain(|i| i.id != id);
    }

    #[cfg(test)]
    pub(super) fn len(&self) -> usize {
        self.0.len()
    }

    pub(super) fn expire(&mut self) {
        let now = Instant::now();
        self.0.retain(|i| i.until > now);
    }

    /// Uses up the images `ids`; when one is missing, all stay.
    pub(super) fn take(&mut self, ids: &[&str]) -> Result<Vec<Value>, &'static str> {
        self.expire();
        let at = |held: &VecDeque<Image>, id: &str| held.iter().position(|i| i.id == id);
        if ids.iter().any(|id| at(&self.0, id).is_none()) {
            return Err(GONE);
        }
        Ok(ids
            .iter()
            .filter_map(|id| at(&self.0, id).and_then(|i| self.0.remove(i)))
            .map(|i| i.block)
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn only_an_image_of_the_type_it_says_and_a_fair_size_is_taken() {
        let png = |len: usize| {
            let mut bytes = b"\x89PNG\r\n\x1a\n".to_vec();
            bytes.resize(len, 0);
            bytes
        };
        for (declared, bytes, want) in [
            ("image/png", png(MAX_BYTES), Ok("image/png")),
            ("image/png", png(MAX_BYTES + 1), Err(TOO_LARGE)),
            ("image/jpeg", vec![0xff, 0xd8, 0xff, 0xe0], Ok("image/jpeg")),
            ("image/gif", b"GIF89a..".to_vec(), Ok("image/gif")),
            (
                "image/webp",
                b"RIFF\0\0\0\0WEBPVP8 ".to_vec(),
                Ok("image/webp"),
            ),
            ("image/jpeg", png(20), Err(OTHER_TYPE)),
            ("image/png", b"#!/bin/sh".to_vec(), Err(NOT_ONE)),
            ("image/svg+xml", b"<svg/>".to_vec(), Err(NOT_ONE)),
            ("image/png", Vec::new(), Err(NOT_ONE)),
        ] {
            let len = bytes.len();
            let req = Request::builder()
                .header("content-type", declared)
                .body(Body::from(bytes))
                .unwrap();
            let got = read(req).await;
            assert_eq!(got.map(|(kind, _)| kind), want, "{declared}, {len} bytes");
        }
    }

    #[test]
    fn a_small_picture_is_an_image_of_a_fair_size_and_nothing_else() {
        let one = |name: &str, thumb: &str| json!({"name":name,"width":900,"height":1200,"thumb":thumb,"id":"secret"});
        let png = "data:image/png;base64,iVBORw0KGgo=";
        let long = format!("data:image/webp;base64,{}", "A".repeat(THUMB));
        let good = json!([{"name":"é.png","width":900,"height":1200,"thumb":png}]);
        for (given, count, want) in [
            (json!(null), 1, Ok(json!(null))),
            (json!([one("é.png", png)]), 1, Ok(good)),
            (json!([one("a", png)]), 2, Err(BAD_PICTURE)),
            (
                json!([one(&"é".repeat(NAME + 1), png)]),
                1,
                Err(BAD_PICTURE),
            ),
            (json!([one("a", &long)]), 1, Err(BAD_PICTURE)),
            (
                json!([one("a", "https://example.com/a.png")]),
                1,
                Err(BAD_PICTURE),
            ),
            (
                json!([one("a", "data:image/svg+xml;base64,AAAA")]),
                1,
                Err(BAD_PICTURE),
            ),
            (
                json!([one("a", "data:image/png;base64,\"><svg>")]),
                1,
                Err(BAD_PICTURE),
            ),
            (json!([{"name":"a"}]), 1, Err(BAD_PICTURE)),
            (json!("a"), 1, Err(BAD_PICTURE)),
        ] {
            let payload = json!({"pictures":given});
            assert_eq!(pictures(&payload, count), want, "{given}");
        }
    }

    #[test]
    fn a_run_holds_few_images_and_not_for_long() {
        let mut held = Held::default();
        for i in 0..=HELD {
            held.hold(i.to_string(), json!(i));
        }
        assert_eq!(held.take(&["0"]), Err(GONE), "the oldest made room");
        held.0[0].until = Instant::now();
        assert_eq!(held.take(&["1"]), Err(GONE), "expired");
        assert_eq!(held.take(&["3", "2"]), Ok(vec![json!(3), json!(2)]));
    }
}
