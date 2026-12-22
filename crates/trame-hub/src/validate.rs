use serde_json::Value;

/// A validation result whose error is the first issue, worded like zod's.
pub(crate) type Check<T> = Result<T, String>;

// zod's name for a received value
fn kind(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn expected(what: &str, value: Option<&Value>) -> String {
    format!(
        "Invalid input: expected {what}, received {}",
        value.map_or("undefined", kind)
    )
}

pub(crate) fn object(value: Option<&Value>) -> Check<()> {
    if value.is_some_and(Value::is_object) {
        Ok(())
    } else {
        Err(expected("object", value))
    }
}

pub(crate) fn record(value: Option<&Value>) -> Check<()> {
    if value.is_some_and(Value::is_object) {
        Ok(())
    } else {
        Err(expected("record", value))
    }
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

pub(crate) fn string(value: Option<&Value>, min: usize, max: usize) -> Check<String> {
    let Some(text) = value.and_then(Value::as_str) else {
        return Err(expected("string", value));
    };
    let len = utf16_len(text);
    if len < min {
        return Err(format!(
            "Too small: expected string to have >={min} characters"
        ));
    }
    if len > max {
        return Err(format!(
            "Too big: expected string to have <={max} characters"
        ));
    }
    Ok(text.to_owned())
}

pub(crate) fn nullable_string(value: Option<&Value>, max: usize) -> Check<Option<String>> {
    if value.is_some_and(Value::is_null) {
        return Ok(None);
    }
    string(value, 0, max).map(Some)
}

pub(crate) fn option(value: Option<&Value>, options: &[&str]) -> Check<String> {
    match value.and_then(Value::as_str) {
        Some(text) if options.contains(&text) => Ok(text.to_owned()),
        _ => Err(format!(
            "Invalid option: expected one of {}",
            options
                .iter()
                .map(|o| format!("\"{o}\""))
                .collect::<Vec<_>>()
                .join("|")
        )),
    }
}

fn hex(text: &str) -> bool {
    text.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Any 8-4-4-4-12 hex string, case-insensitive.
pub(crate) fn is_uuid(text: &str) -> bool {
    let parts: Vec<_> = text.split('-').collect();
    parts.iter().map(|p| p.len()).eq([8, 4, 4, 4, 12]) && parts.iter().all(|p| hex(p))
}

/// A row id: any UUID Postgres takes, as some are derived with md5 and carry no version.
pub(crate) fn row_id(value: Option<&Value>) -> Check<String> {
    match value.and_then(Value::as_str) {
        Some(text) if is_uuid(text) => Ok(text.to_owned()),
        Some(_) => Err("Invalid UUID".into()),
        None => Err(expected("string", value)),
    }
}

/// zod's `z.uuid()`: an RFC 9562 version and variant, or the nil and max UUIDs.
pub(crate) fn uuid(value: Option<&Value>) -> Check<String> {
    let Some(text) = value.and_then(Value::as_str) else {
        return Err(expected("string", value));
    };
    let lower = text.to_ascii_lowercase();
    let versioned = is_uuid(text)
        && matches!(lower.as_bytes()[14], b'1'..=b'8')
        && matches!(lower.as_bytes()[19], b'8' | b'9' | b'a' | b'b');
    if versioned
        || lower == "00000000-0000-0000-0000-000000000000"
        || lower == "ffffffff-ffff-ffff-ffff-ffffffffffff"
    {
        Ok(text.to_owned())
    } else {
        Err("Invalid UUID".into())
    }
}

/// A JS safe integer, within the optional bounds.
pub(crate) fn integer(value: Option<&Value>, min: Option<i64>, max: Option<i64>) -> Check<i64> {
    const SAFE: f64 = 9_007_199_254_740_991.0;
    let Some(number) = value.and_then(Value::as_f64) else {
        return Err(expected("number", value));
    };
    if number.fract() != 0.0 || number.abs() > SAFE {
        return Err("Invalid input: expected int, received number".into());
    }
    #[expect(clippy::cast_possible_truncation, reason = "a safe integer fits i64")]
    let number = number as i64;
    if let Some(min) = min.filter(|min| number < *min) {
        return Err(format!("Too small: expected number to be >={min}"));
    }
    if let Some(max) = max.filter(|max| number > *max) {
        return Err(format!("Too big: expected number to be <={max}"));
    }
    Ok(number)
}

pub(crate) fn array(value: Option<&Value>, max: usize) -> Check<&Vec<Value>> {
    let Some(items) = value.and_then(Value::as_array) else {
        return Err(expected("array", value));
    };
    if items.len() > max {
        return Err(format!("Too big: expected array to have <={max} items"));
    }
    Ok(items)
}

/// `YYYY-MM-DD` digits, as the hub's day regex checks.
pub(crate) fn is_day(text: &str) -> bool {
    let b = text.as_bytes();
    b.len() == 10
        && b[4] == b'-'
        && b[7] == b'-'
        && b.iter()
            .enumerate()
            .all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit())
}

pub(crate) fn day(value: Option<&Value>) -> Check<String> {
    let text = string(value, 0, usize::MAX)?;
    if is_day(&text) {
        Ok(text)
    } else {
        Err("Invalid string: must match pattern /^\\d{4}-\\d{2}-\\d{2}$/".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn zod_like_checks() {
        let body = json!({"a": null, "n": 1.5, "u": "00000000-0000-4000-8000-0000000000a1"});
        assert_eq!(
            object(body.get("missing")).unwrap_err(),
            "Invalid input: expected object, received undefined"
        );
        assert_eq!(
            object(body.get("a")).unwrap_err(),
            "Invalid input: expected object, received null"
        );
        assert_eq!(
            integer(body.get("n"), None, None).unwrap_err(),
            "Invalid input: expected int, received number"
        );
        assert_eq!(integer(Some(&json!(2.0)), Some(0), None), Ok(2));
        assert!(uuid(body.get("u")).is_ok());
        assert_eq!(
            uuid(Some(&json!("00000000-0000-0000-0000-0000000000a1"))).unwrap_err(),
            "Invalid UUID"
        );
        assert!(is_uuid("00000000-0000-0000-0000-0000000000A1"));
        assert!(!is_day("2026-10-1"));
    }
}
