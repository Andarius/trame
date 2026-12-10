use crate::routes::{Native, json_response};
use axum::{
    body::{Body, to_bytes},
    http::{Method, Request},
    response::Response,
};
use serde_json::{Value, json};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
};

const MAX_BODY: usize = 1 << 20;

pub fn owns(method: &Method, path: &str) -> bool {
    method == Method::POST && path == "/api/perf"
}

/// Where the UI's performance records go: `TRAME_PERF_DIR`, else `<data dir>/perf`.
fn dir(native: &Native) -> PathBuf {
    std::env::var_os("TRAME_PERF_DIR").map_or_else(|| native.root.join("perf"), PathBuf::from)
}

/// Appends a batch of UI performance records (a JSON array of objects) to today's JSONL file.
pub async fn serve(native: Native, req: Request<Body>) -> Response {
    let Ok(raw) = to_bytes(req.into_body(), MAX_BODY).await else {
        return json_response(413, json!({"error": "batch too large"}));
    };
    let Ok(Value::Array(records)) = serde_json::from_slice::<Value>(&raw) else {
        return json_response(400, json!({"error": "expected a JSON array"}));
    };
    if !records.iter().all(Value::is_object) {
        return json_response(400, json!({"error": "records must be objects"}));
    }
    let dir = dir(&native);
    match crate::blocking::spawn(move || append(&dir, &records)).await {
        Ok(Ok(())) => json_response(200, json!({"ok": true})),
        Ok(Err(e)) => json_response(500, json!({"error": e.to_string()})),
        Err(e) => json_response(500, json!({"error": e.to_string()})),
    }
}

fn append(dir: &Path, records: &[Value]) -> std::io::Result<()> {
    fs::create_dir_all(dir)?;
    let day = chrono::Utc::now().format("%Y-%m-%d");
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join(format!("{day}.jsonl")))?;
    let mut out = String::new();
    for r in records {
        out.push_str(&r.to_string());
        out.push('\n');
    }
    file.write_all(out.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn append_writes_one_line_per_record() {
        let dir =
            std::env::temp_dir().join(format!("trame-perf-{}", uuid::Uuid::new_v4().simple()));
        append(&dir, &[json!({"kind": "nav"}), json!({"kind": "input"})]).unwrap();
        append(&dir, &[json!({"kind": "nav"})]).unwrap();
        let file = fs::read_dir(&dir).unwrap().next().unwrap().unwrap().path();
        let lines: Vec<Value> = fs::read_to_string(file)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(
            lines,
            [
                json!({"kind": "nav"}),
                json!({"kind": "input"}),
                json!({"kind": "nav"})
            ]
        );
    }
}
