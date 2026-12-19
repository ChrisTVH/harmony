//! Scoped, compare-and-swap edits of operator-owned settings.
use std::path::Path;

use rustix::fs::{self, FlockOperation};
use serde::Deserialize;
use toml_edit::{DocumentMut, InlineTable, Item, TableLike, Value};

use super::{PreferenceDiagnostic, Preferences, file, schema::parse};

#[derive(Deserialize)]
#[serde(untagged)]
pub enum PreferenceValue {
    Boolean(bool),
    Integer(i64),
    Text(String),
}

pub fn editable_preferences(home: &Path) -> Result<(String, Preferences), PreferenceDiagnostic> {
    let directory = file::preferences_directory(home, false)?
        .ok_or_else(|| PreferenceDiagnostic::code("io"))?;
    let (raw, revision) =
        file::read_text(&directory, false)?.ok_or_else(|| PreferenceDiagnostic::code("io"))?;
    Ok((revision, parse(&raw)?))
}

pub fn edit_preferences(
    home: &Path,
    revision: &str,
    field: &str,
    next: PreferenceValue,
) -> Result<(), PreferenceDiagnostic> {
    let directory = file::preferences_directory(home, false)?
        .ok_or_else(|| PreferenceDiagnostic::code("io"))?;
    fs::flock(&directory, FlockOperation::NonBlockingLockExclusive)
        .map_err(|_| PreferenceDiagnostic::code("changed"))?;
    let (raw, original_revision) =
        file::read_text(&directory, true)?.ok_or_else(|| PreferenceDiagnostic::code("io"))?;
    if revision != original_revision {
        return Err(PreferenceDiagnostic::code("changed"));
    }
    parse(&raw)?;
    let candidate = update(&raw, field, next)?;
    if candidate != raw {
        file::replace_file(&directory, revision, &candidate)?;
    }
    Ok(())
}

fn update(raw: &str, field: &str, next: PreferenceValue) -> Result<String, PreferenceDiagnostic> {
    let invalid = || PreferenceDiagnostic::code("toml");
    let path: Vec<_> = field.split('.').collect();
    // No immutable fields, arbitrary tables or project scope can be changed here.
    if !(2..=3).contains(&path.len())
        || !matches!(
            path[0],
            "approvals"
                | "tools"
                | "harness"
                | "features"
                | "session_retention"
                | "knowledge_retention"
        )
        || !path
            .iter()
            .all(|key| !key.is_empty() && key.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'))
    {
        return Err(invalid());
    }
    let Some((&key, parents)) = path.split_last() else {
        return Err(invalid());
    };
    let mut document = raw.parse::<DocumentMut>().map_err(|_| invalid())?;
    let mut table: &mut dyn TableLike = document.as_table_mut();
    for parent in parents {
        if !table.contains_key(parent) {
            table.insert(parent, Item::Value(Value::InlineTable(InlineTable::new())));
        }
        table = table
            .get_mut(parent)
            .and_then(Item::as_table_like_mut)
            .ok_or_else(invalid)?;
    }
    let mut value = match next {
        PreferenceValue::Boolean(value) => Value::from(value),
        PreferenceValue::Integer(value) => Value::from(value),
        PreferenceValue::Text(value) if matches!(value.as_str(), "strict" | "permissive") => {
            Value::from(value)
        }
        PreferenceValue::Text(_) => return Err(invalid()),
    };
    if let Some(existing) = table.get_mut(key) {
        let original = existing.as_value().ok_or_else(invalid)?;
        *value.decor_mut() = original.decor().clone();
        *existing = Item::Value(value);
    } else {
        table.insert(key, Item::Value(value));
    }
    let candidate = document.to_string();
    if candidate.len() > file::MAX_BYTES {
        return Err(PreferenceDiagnostic::code("size"));
    }
    parse(&candidate)?;
    Ok(candidate)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn edits_are_scoped_validated_and_keep_other_toml() {
        let from = "version = 1\n[tools.read]\ndefault_lines = 80 # keep this\n[harness]\nannounce_instruction_reload = false\n";
        let to = update(
            from,
            "tools.read.default_lines",
            PreferenceValue::Integer(120),
        )
        .unwrap();
        assert_eq!(to, from.replace("80 #", "120 #"));
        assert!(
            update(
                from,
                "tools.read.default_lines",
                PreferenceValue::Integer(0)
            )
            .is_err()
        );
        assert!(update(from, "harness.fake", PreferenceValue::Boolean(true)).is_err());
        let aside = update(
            from,
            "harness.show_sidebar",
            PreferenceValue::Boolean(false),
        )
        .unwrap();
        let aside = parse(&aside).unwrap();
        assert!(!aside.harness.show_sidebar);
        assert!(!aside.harness.announce_instruction_reload);
        assert!(update(from, "projects.root", PreferenceValue::Text("/".into())).is_err());
        let inline = "version=1\ntools = {read = {default_lines = 120}}\n";
        let result = update(
            inline,
            "tools.terminal.foreground_wait_ms",
            PreferenceValue::Integer(100),
        )
        .unwrap();
        let prefs = parse(&result).unwrap();
        assert_eq!(prefs.tools.read.default_lines, 120);
        assert_eq!(prefs.tools.terminal.foreground_wait_ms, 100);
    }
}
