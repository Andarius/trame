//! Images waiting for the prompt that sends them: in memory only, never in a run's state, record or events.

use super::bots::image_type;
use axum::{
    body::{Body, Bytes, to_bytes},
    http::Request,
};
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
