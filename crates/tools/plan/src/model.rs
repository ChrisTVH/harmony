use harmony_core::{Error, knowledge::ProjectActor};
use harmony_storage::{Key, Revision};
use serde::{Deserialize, Serialize};

pub(crate) const CAPACITY: usize = 500;
pub(crate) const PAGE_LIMIT: usize = 32;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PlanId(String);

impl PlanId {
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

    pub(crate) fn key(&self) -> harmony_storage::Result<Key> {
        Key::parse(&format!("plan-{}", self.0))
    }

    pub(crate) fn baseline_key(&self) -> harmony_storage::Result<Key> {
        Key::parse(&format!("planbase-{}", self.0))
    }

    pub(crate) fn from_key(key: &Key) -> harmony_storage::Result<Self> {
        Self::parse(
            key.as_str()
                .strip_prefix("plan-")
                .ok_or(harmony_storage::Error::InvalidKey)?,
        )
        .map_err(|_| harmony_storage::Error::InvalidKey)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Version {
    Latest,
    Approved,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Access<'a> {
    List,
    Read(&'a PlanId, Version),
    ReadTask(&'a str),
    Create(&'a PlanId),
    Revise(&'a PlanId),
    Approve(&'a PlanId, &'a Revision),
}

#[derive(Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Draft {
    pub title: String,
    pub body: String,
}

fn forbidden(ch: char) -> bool {
    ch.is_control()
        || matches!(ch, '\u{2028}' | '\u{2029}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

fn valid_title(title: &str) -> bool {
    !title.is_empty()
        && title.trim() == title
        && title.len() <= 640
        && title.encode_utf16().count() <= 160
        && !title.chars().any(forbidden)
}

impl Draft {
    pub(crate) fn valid(&self) -> bool {
        valid_title(&self.title)
            && self.body.len() <= 800_000
            && self.body.encode_utf16().count() <= 200_000
            && !self.body.trim().is_empty()
            && !self
                .body
                .chars()
                .any(|ch| !matches!(ch, '\n' | '\t') && forbidden(ch))
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Metadata {
    pub origin: ProjectActor,
    pub changed_unix: i64,
    pub approved_revision: Option<String>,
    pub pending_review: bool,
}

impl Metadata {
    fn valid(&self) -> bool {
        self.origin.valid()
            && self.changed_unix >= 0
            && time::OffsetDateTime::from_unix_timestamp(self.changed_unix).is_ok()
            && match &self.approved_revision {
                Some(value) => Revision::parse(value).is_ok(),
                None => self.pending_review,
            }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Stored {
    pub content: Draft,
    pub updated_utc: String,
    pub native: Metadata,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Legacy {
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
    #[serde(rename = "state")]
    _state: Option<()>,
    #[serde(rename = "reference")]
    _reference: Option<()>,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum LegacyVisibility {
    Private,
    Versionable,
}

fn valid_day(day: &str) -> bool {
    day.len() == 10
        && time::Date::parse(
            day,
            time::macros::format_description!("[year]-[month]-[day]"),
        )
        .is_ok()
}

impl Stored {
    pub(crate) fn decode(
        value: &str,
    ) -> harmony_storage::Result<(Draft, String, Option<Metadata>)> {
        let invalid = harmony_storage::Error::InvalidDatabase;
        let (content, day, native) = if let Ok(row) = serde_json::from_str::<Self>(value) {
            if !row.native.valid() {
                return Err(invalid);
            }
            (row.content, row.updated_utc, Some(row.native))
        } else {
            let Legacy {
                content,
                updated_utc,
            } = serde_json::from_str(value).map_err(|_| harmony_storage::Error::InvalidDatabase)?;
            (
                Draft {
                    title: content.title,
                    body: content.body,
                },
                updated_utc,
                None,
            )
        };
        if !content.valid() || !valid_day(&day) {
            return Err(invalid);
        }
        Ok((content, day, native))
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Baseline {
    pub content: Draft,
    pub revision: String,
    pub approved_by: ProjectActor,
}

impl Baseline {
    pub(crate) fn decode(value: &str, revision: &Revision) -> harmony_storage::Result<Self> {
        let invalid = harmony_storage::Error::InvalidDatabase;
        let baseline: Self =
            serde_json::from_str(value).map_err(|_| harmony_storage::Error::InvalidDatabase)?;
        if baseline.revision != revision.as_str()
            || !baseline.content.valid()
            || !baseline.approved_by.valid()
            || !matches!(baseline.approved_by, ProjectActor::Primary(_))
        {
            return Err(invalid);
        }
        Ok(baseline)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Header {
    pub title: String,
    pub updated_utc: String,
    pub native: Option<Metadata>,
}

impl Header {
    pub(crate) fn summary(
        self,
        id: PlanId,
        revision: Revision,
    ) -> harmony_storage::Result<Summary> {
        let invalid = harmony_storage::Error::InvalidDatabase;
        if !valid_title(&self.title)
            || !valid_day(&self.updated_utc)
            || self.native.as_ref().is_some_and(|native| !native.valid())
        {
            return Err(invalid);
        }
        let (origin, state, approved_revision) = if let Some(native) = self.native {
            let approved = native
                .approved_revision
                .as_deref()
                .map(Revision::parse)
                .transpose()?;
            let state = match (&approved, native.pending_review) {
                (None, _) => State::Draft,
                (Some(_), true) => State::RevisionPending,
                (Some(_), false) => State::Approved,
            };
            (Some(native.origin), state, approved)
        } else {
            (None, State::LegacyDraft, None)
        };
        Ok(Summary {
            id,
            title: self.title,
            revision,
            approved_revision,
            state,
            origin,
            updated_utc: self.updated_utc,
        })
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum State {
    LegacyDraft,
    Draft,
    Approved,
    RevisionPending,
}

#[derive(Debug)]
pub struct Summary {
    pub id: PlanId,
    pub title: String,
    pub revision: Revision,
    pub approved_revision: Option<Revision>,
    pub state: State,
    pub origin: Option<ProjectActor>,
    pub updated_utc: String,
}

#[derive(Debug)]
pub struct PlanDocument {
    /// Uses the current head as the write token, even when showing the baseline.
    pub summary: Summary,
    pub content: Draft,
    pub version: Version,
    pub document_revision: Revision,
    pub approved_by: Option<ProjectActor>,
}

#[derive(Debug)]
pub struct Page {
    pub items: Vec<Summary>,
    pub next_after: Option<PlanId>,
}

#[derive(Debug, Default, Eq, PartialEq)]
pub struct Progress {
    pub pending: usize,
    pub in_progress: usize,
    pub completed: usize,
    pub cancelled: usize,
}

pub(crate) fn invalid() -> Error {
    Error::new(
        "plan_invalid",
        "Expected a valid plan ID, title and Markdown body.",
    )
}

pub(crate) fn missing() -> Error {
    Error::new("plan_missing", "No active plan has that ID.")
}

pub(crate) fn denied() -> Error {
    Error::new(
        "plan_denied",
        "The current project authority does not permit this plan operation.",
    )
}

pub(crate) fn storage_error(error: harmony_storage::Error) -> Error {
    match error {
        harmony_storage::Error::EvidenceStale => Error::new(
            "knowledge_evidence_stale",
            "A bound Knowledge record changed or is no longer active. No write was made.",
        ),
        harmony_storage::Error::Conflict => {
            Error::new("plan_stale", "The plan changed or its ID is already used.")
        }
        harmony_storage::Error::Limit => {
            Error::new("plan_limit", "Plan has reached the 500 active-plan quota.")
        }
        harmony_storage::Error::MissingFts5 => Error::new(
            "plan_fts5",
            "Project plans require SQLite with FTS5 secure-delete support.",
        ),
        _ => Error::new("plan_store", "Private project plan storage is unavailable."),
    }
}
