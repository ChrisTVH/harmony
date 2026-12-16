//! Expose only the configured public fields and withhold credential echoes.
use super::binding::Projection;
use serde_json::{Value, json};

pub(super) fn filter(
    raw: &[u8],
    output: &Projection,
    key: &[u8],
    basic: Option<&str>,
    status: u16,
) -> Option<Value> {
    let parsed: Value = serde_json::from_slice(raw).ok()?;
    let key_text = std::str::from_utf8(key).ok()?;
    let mut projected = Vec::new();
    project(&parsed, &output.path, &mut projected)?;
    if projected.is_empty() {
        return None;
    }
    if projected.iter().any(|value| {
        let matches = |text: &str| {
            text.contains(key_text) || basic.is_some_and(|encoded| text.contains(encoded))
        };
        value
            .as_str()
            .map_or_else(|| matches(&value.to_string()), matches)
    }) {
        return Some(json!({"status":"response-withheld"}));
    }
    Some(json!({"status":"ok","code":status,"field":output.name,"values":projected}))
}

fn project<'a>(value: &'a Value, path: &[String], out: &mut Vec<&'a Value>) -> Option<()> {
    if let Some((part, tail)) = path.split_first() {
        if part == "*" {
            for item in value.as_array()? {
                project(item, tail, out)?;
            }
            return Some(());
        }
        return project(value.get(part)?, tail, out);
    }
    if (value.is_string() || value.is_number() || value.is_boolean() || value.is_null())
        && out.len() < 50
    {
        out.push(value);
        Some(())
    } else {
        None
    }
}
