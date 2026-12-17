use harmony_core::Error;
use harmony_storage::{Key, Revision};
use serde::{Deserialize, Serialize};
use time::Date;

pub(crate) const CAPACITY: usize = 200;
pub(crate) const WARNING_AT: usize = 160;

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(transparent)]
pub struct NoteId(String);

impl NoteId {
    pub fn parse(value: &str) -> Result<Self, Error> {
        if value.is_empty()
            || value.len() > 40
            || !value.as_bytes()[0].is_ascii_alphanumeric()
            || !value
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        {
            return Err(invalid());
        }
        Ok(Self(value.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub(crate) fn key(&self) -> Result<Key, Error> {
        Key::parse(&format!("note-{}", self.0)).map_err(|_| invalid())
    }

    pub(crate) fn from_key(key: &Key) -> Result<Self, Error> {
        Self::parse(key.as_str().strip_prefix("note-").ok_or_else(invalid)?)
    }
}

pub use harmony_core::knowledge::ProjectActor as Origin;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Access<'a> {
    List,
    Read(&'a NoteId),
    Create(&'a NoteId),
    Edit(&'a NoteId),
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Draft {
    pub title: String,
    pub body: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Changes {
    title: Option<String>,
    append: Option<String>,
    replace: Option<Replacement>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Replacement {
    before: String,
    after: String,
}

impl Changes {
    pub(crate) fn apply(self, note: Note) -> Result<Draft, Error> {
        if self.title.is_none() && self.append.is_none() && self.replace.is_none() {
            return Err(invalid());
        }
        let mut body = note.body;
        if let Some(Replacement { before, after }) = self.replace {
            if before.is_empty()
                || body.find(&before).is_none()
                || body.find(&before) != body.rfind(&before)
            {
                return Err(Error::new(
                    "notepad_ambiguous",
                    "Replace requires one unique, exact match. Read the current note and retry.",
                ));
            }
            body = body.replacen(&before, &after, 1);
        }
        if let Some(append) = self.append {
            if append.is_empty() {
                return Err(invalid());
            }
            body.push_str(&append);
        }
        Ok(Draft {
            title: self.title.unwrap_or(note.summary.title),
            body,
        })
    }
}

impl Draft {
    pub(crate) fn validate(&self) -> Result<(), Error> {
        fn forbidden(ch: char) -> bool {
            ch.is_control()
                || matches!(ch, '\u{2028}' | '\u{2029}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        }
        if self.title.is_empty()
            || self.title.trim() != self.title
            || self.title.len() > 640
            || self.title.encode_utf16().count() > 160
            || self.title.chars().any(forbidden)
            || self.body.len() > 12_000
            || self.body.trim().is_empty()
            || self.body.encode_utf16().count() > 3_000
            || self
                .body
                .chars()
                .any(|ch| !matches!(ch, '\n' | '\t') && forbidden(ch))
        {
            return Err(invalid());
        }
        Ok(())
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Stored {
    pub content: Draft,
    pub updated_utc: String,
    pub origin: Origin,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LegacyNote {
    content: LegacyContent,
    updated_utc: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LegacyContent {
    title: String,
    body: String,
    #[serde(rename = "visibility")]
    _visibility: Option<LegacyVisibility>,
    state: Option<String>,
    reference: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum LegacyVisibility {
    Private,
    Versionable,
}

pub(crate) fn decode(value: &str) -> harmony_storage::Result<(Draft, String, Option<Origin>)> {
    let (content, updated, origin) = if let Ok(stored) = serde_json::from_str::<Stored>(value) {
        if !stored.origin.valid() {
            return Err(harmony_storage::Error::InvalidDatabase);
        }
        (stored.content, stored.updated_utc, Some(stored.origin))
    } else {
        let legacy: LegacyNote =
            serde_json::from_str(value).map_err(|_| harmony_storage::Error::InvalidDatabase)?;
        let LegacyContent {
            title,
            body,
            state,
            reference,
            ..
        } = legacy.content;
        if state.is_some() || reference.is_some() {
            return Err(harmony_storage::Error::InvalidDatabase);
        }
        (Draft { title, body }, legacy.updated_utc, None)
    };
    if content.validate().is_err()
        || updated.len() != 10
        || Date::parse(
            &updated,
            time::macros::format_description!("[year]-[month]-[day]"),
        )
        .is_err()
    {
        return Err(harmony_storage::Error::InvalidDatabase);
    }
    Ok((content, updated, origin))
}

#[derive(Debug)]
pub struct Summary {
    pub id: NoteId,
    pub title: String,
    pub updated_utc: String,
    pub origin: Option<Origin>,
    pub revision: Revision,
}

#[derive(Debug)]
pub struct Note {
    pub summary: Summary,
    pub body: String,
}

#[derive(Debug)]
pub struct Page {
    pub items: Vec<Summary>,
    pub next_after: Option<NoteId>,
}

#[derive(Debug)]
pub struct WriteReceipt {
    pub revision: Revision,
    pub active_notes: usize,
    pub near_capacity: bool,
}

pub(crate) fn invalid() -> Error {
    Error::new(
        "notepad_invalid",
        "Expected a valid note ID, title and body within the Notepad limits.",
    )
}

pub(crate) fn denied() -> Error {
    Error::new(
        "notepad_denied",
        "The current project authority does not permit this note operation.",
    )
}

pub(crate) fn missing() -> Error {
    Error::new("notepad_missing", "No active native note has that ID.")
}

pub(crate) fn storage_error(error: harmony_storage::Error) -> Error {
    match error {
        harmony_storage::Error::EvidenceStale => Error::new(
            "knowledge_evidence_stale",
            "A bound Knowledge record changed or is no longer active. No write was made.",
        ),
        harmony_storage::Error::Conflict => Error::new(
            "notepad_stale",
            "The note changed or its ID is already used.",
        ),
        harmony_storage::Error::Limit => Error::new(
            "notepad_limit",
            "Notepad has reached its active-note quota.",
        ),
        harmony_storage::Error::MissingFts5 => Error::new(
            "notepad_fts5",
            "Project notes require SQLite with FTS5 secure-delete support.",
        ),
        _ => Error::new(
            "notepad_store",
            "Private project note storage is unavailable.",
        ),
    }
}
