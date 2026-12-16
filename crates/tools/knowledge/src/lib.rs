//! Operator-reviewed records. The launcher verifies the physical project before calling this domain.
#![cfg(target_os = "linux")]

mod model;

use std::path::Path;

use harmony_core::Error;
use harmony_storage::{ProjectKnowledge, Records, Revision, SearchQuery};
use serde::Deserialize;
use serde_json::{Value, json};
use time::OffsetDateTime;

use model::{Content, Id, Stored, Visibility, invalid};

const LIMIT: usize = 64;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Input {
    List {
        after: Option<Id>,
    },
    Search {
        query: String,
    },
    Show {
        id: Id,
    },
    Set {
        id: Id,
        content: Content,
        expected: Option<String>,
    },
    Remove {
        id: Id,
        expected: String,
    },
    Export {
        id: Id,
    },
}

fn unavailable() -> Error {
    Error::new(
        "knowledge_store",
        "Private Knowledge storage is unavailable.",
    )
}
fn missing() -> Error {
    Error::new(
        "knowledge_missing",
        "No matching Knowledge record in this project.",
    )
}
fn storage_error(error: harmony_storage::Error) -> Error {
    match error {
        harmony_storage::Error::MissingFts5 => Error::new(
            "knowledge_fts5",
            "Knowledge needs SQLite with FTS5 and secure-delete support.",
        ),
        harmony_storage::Error::InvalidSearch => Error::new(
            "knowledge_search_invalid",
            "Search requires 1–16 words and at most 512 UTF-8 bytes.",
        ),
        harmony_storage::Error::Conflict => Error::new(
            "knowledge_stale",
            "The record changed. Review it again before writing.",
        ),
        _ => unavailable(),
    }
}

fn revision(value: &str) -> Result<Revision, Error> {
    Revision::parse(value).map_err(|_| invalid())
}

fn located(records: &Records<'_>, id: &Id) -> Result<(Stored, Revision), Error> {
    let row = records
        .get(&id.key()?)
        .map_err(storage_error)?
        .ok_or_else(missing)?;
    let stored: Stored = serde_json::from_str(&row.value).map_err(|_| unavailable())?;
    stored.valid(id.kind).map_err(|_| unavailable())?;
    Ok((stored, row.revision))
}

fn sanitize(text: &str) -> String {
    // A versionable export is inert Markdown text, not executable markup or an embedded link.
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn inline_text(text: &str) -> String {
    use std::fmt::Write as _;

    let mut escaped = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            ':' | '(' | ')' | '[' | ']' | '!' | '*' | '_' | '`' | '~' | '#' | '\\' | '.' | '@' => {
                write!(escaped, "&#{};", u32::from(ch)).expect("writing to a String");
            }
            _ => escaped.push(ch),
        }
    }
    escaped
}

fn markdown(id: &Id, stored: &Stored) -> String {
    let content = &stored.content;
    let mut lines = vec![
        format!("## {}", inline_text(&content.title)),
        format!(
            "ID: `{}\u{3a}{}`",
            serde_json::to_value(id.kind)
                .unwrap_or_default()
                .as_str()
                .unwrap_or("record"),
            id.slug
        ),
    ];
    if let Some(state) = &content.state {
        let value = serde_json::to_value(state).unwrap_or_default();
        lines.push(format!("Status: {}", value.as_str().unwrap_or_default()));
    }
    if let Some(reference) = content.reference.as_deref() {
        lines.push(format!("Reference: {}", inline_text(reference)));
    }
    lines.extend([
        String::new(),
        "<pre>".to_owned(),
        sanitize(&content.body),
        "</pre>".to_owned(),
    ]);
    lines.join("\n") + "\n"
}

pub fn dispatch(
    home: &Path,
    project: &Path,
    params: Value,
    verify: impl Fn() -> Result<(), Error>,
) -> Result<Value, Error> {
    if !harmony_storage::load_preferences(Some(home))
        .1
        .features
        .knowledge
    {
        return Err(Error::new(
            "knowledge_disabled",
            "Knowledge is disabled in Harmony preferences.",
        ));
    }
    let input: Input = serde_json::from_value(params).map_err(|_| invalid())?;
    let search = match &input {
        Input::Search { query } => Some(SearchQuery::parse(query).map_err(storage_error)?),
        _ => None,
    };
    let keys = match &input {
        Input::Search { .. } => None,
        Input::Set {
            id,
            content,
            expected,
        } => {
            content.validate(id.kind)?;
            Some((
                id.key()?,
                expected.as_deref().map(revision).transpose()?,
                Some(id.kind),
            ))
        }
        Input::Remove { id, expected } => Some((id.key()?, Some(revision(expected)?), None)),
        Input::Show { id } | Input::Export { id } => {
            id.key()?;
            None
        }
        Input::List { after } => {
            if let Some(id) = after {
                id.key()?;
            }
            None
        }
    };
    verify()?;
    let create = matches!(input, Input::Set { expected: None, .. });
    let write = matches!(input, Input::Set { .. } | Input::Remove { .. });
    let db = if create {
        Some(ProjectKnowledge::open(project).map_err(storage_error)?)
    } else {
        ProjectKnowledge::open_existing(project, !write).map_err(storage_error)?
    };
    let Some(db) = db else {
        return if matches!(input, Input::List { .. }) {
            Ok(json!({ "items": [], "next_after": null }))
        } else if search.is_some() {
            Ok(json!({ "items": [] }))
        } else {
            Err(missing())
        };
    };
    let records = db.records();
    let changed = || {
        Error::new(
            "knowledge_outcome_unknown",
            "Reopen the original project and inspect the record before retrying the write.",
        )
    };
    let out = match input {
        Input::Search { .. } => {
            let hits = db
                .search(&search.ok_or_else(invalid)?)
                .map_err(storage_error)?;
            let items = hits.into_iter().map(|hit| {
                let id = Id::from_key(&hit.key)?;
                Ok(json!({ "type": id.kind, "id": id.slug, "title": hit.title, "snippet": hit.snippet }))
            }).collect::<Result<Vec<_>, Error>>()?;
            json!({ "items": items })
        }
        Input::List { after } => {
            let cursor = after.as_ref().map(Id::key).transpose()?;
            let raw = db
                .list_active(cursor.as_ref(), LIMIT)
                .map_err(storage_error)?;
            let items = raw
                .iter()
                .map(|entry| Id::from_key(&entry.key))
                .collect::<Result<Vec<_>, _>>()?;
            let next_after = (items.len() == LIMIT).then(|| items.last()).flatten();
            json!({ "items": items, "next_after": next_after })
        }
        Input::Show { id } => {
            let (stored, revision) = located(&records, &id)?;
            json!({ "id": id, "content": stored.content, "updated_utc": stored.updated_utc, "revision": revision.as_str() })
        }
        Input::Export { id } => {
            let (stored, _) = located(&records, &id)?;
            if stored.content.visibility != Visibility::Versionable {
                return Err(Error::new(
                    "knowledge_private",
                    "Only records you explicitly mark versionable can be exported.",
                ));
            }
            json!({ "markdown": markdown(&id, &stored) })
        }
        Input::Set { content, .. } => {
            let (key, expected, Some(kind)) = keys.ok_or_else(invalid)? else {
                return Err(invalid());
            };
            let serialized = serde_json::to_string(&Stored {
                content,
                updated_utc: OffsetDateTime::now_utc().date().to_string(),
            })
            .map_err(|_| unavailable())?;
            let prefix = kind.prefix()?;
            let result = records
                .atomic(|| {
                    verify().map_err(|_| harmony_storage::Error::UnsafeLocation)?;
                    if expected.is_none() && db.active_count(&prefix)? >= kind.capacity() {
                        if records.get(&key)?.is_some() {
                            return Err(harmony_storage::Error::Conflict);
                        }
                        return Err(harmony_storage::Error::Limit);
                    }
                    records.put(&key, &serialized, expected.as_ref())
                })
                .map_err(|error| {
                    if matches!(error, harmony_storage::Error::Limit) {
                        Error::new(
                            "knowledge_limit",
                            "Knowledge has reached its per-project record limit.",
                        )
                    } else {
                        storage_error(error)
                    }
                })?;
            json!({ "revision": result.as_str() })
        }
        Input::Remove { .. } => {
            let (key, Some(expected), _) = keys.ok_or_else(invalid)? else {
                return Err(invalid());
            };
            records
                .atomic(|| {
                    verify().map_err(|_| harmony_storage::Error::UnsafeLocation)?;
                    records.remove(&key, &expected)
                })
                .map_err(storage_error)?;
            json!({ "removed": true })
        }
    };
    verify().map_err(|error| if write { changed() } else { error })?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::inline_text;

    #[test]
    fn export_inline_fields_do_not_open_markup_or_autolinks() {
        assert_eq!(
            inline_text("[Example](https://example.com) & <em>"),
            "&#91;Example&#93;&#40;https&#58;//example&#46;com&#41; &amp; &lt;em&gt;"
        );
        assert_eq!(inline_text("**bold**"), "&#42;&#42;bold&#42;&#42;");
    }

    #[test]
    fn knowledge_switch_blocks_dispatch_before_touching_storage() {
        use super::{dispatch, json};
        use std::fs;

        let home = std::env::temp_dir().join(format!(
            "harmony-knowledge-preferences-{}-{}",
            std::process::id(),
            time::OffsetDateTime::now_utc().unix_timestamp_nanos()
        ));
        let folder = home.join(".pi/harmony");
        fs::create_dir_all(&folder).unwrap();
        let path = folder.join("preferences.toml");
        let project = home.join("project");
        fs::create_dir(&project).unwrap();
        fs::write(&path, "version = 1\n[features]\nknowledge = false").unwrap();
        let disabled = dispatch(&home, &project, json!({"action":"list"}), || {
            panic!("disabled Knowledge must not open a project")
        });
        let disabled_code = disabled.err().map(|error| error.code);
        let storage_created = project.join(".harmony").exists();
        fs::write(&path, "version = 1\n[features]\nmemory = false").unwrap();
        let enabled = dispatch(&home, &project, json!({"action":"list"}), || Ok(())).ok();
        fs::remove_dir_all(home).unwrap();
        assert_eq!(disabled_code, Some("knowledge_disabled"));
        assert!(!storage_created);
        assert_eq!(enabled, Some(json!({"items":[],"next_after":null})));
    }
}
