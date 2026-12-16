use std::collections::BTreeSet;

use harmony_core::{Error, knowledge::ProjectActor};
use harmony_storage::{Key, Revision};
use serde::{Deserialize, Deserializer, Serialize};

pub(crate) const CAPACITY: usize = 500;
pub(crate) const PAGE_LIMIT: usize = 32;

macro_rules! typed_id {
    ($name:ident, $prefix:literal) => {
        #[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd, Serialize)]
        #[serde(transparent)]
        pub struct $name(String);

        impl $name {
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
                Key::parse(&format!(concat!($prefix, "{}"), self.0))
            }
        }

        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
                let raw = String::deserialize(de)?;
                Self::parse(&raw)
                    .map_err(|_| serde::de::Error::custom("Invalid project record ID."))
            }
        }
    };
}
typed_id!(TaskId, "task-");
typed_id!(PlanId, "plan-");

impl TaskId {
    pub(crate) fn from_key(key: &Key) -> harmony_storage::Result<Self> {
        let slug = key
            .as_str()
            .strip_prefix("task-")
            .ok_or(harmony_storage::Error::InvalidKey)?;
        Self::parse(slug).map_err(|_| harmony_storage::Error::InvalidKey)
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    #[serde(alias = "todo")]
    Pending,
    #[serde(alias = "doing")]
    InProgress,
    #[serde(alias = "done")]
    Completed,
    Cancelled,
}

impl State {
    pub(crate) const fn terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Cancelled)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Access<'a> {
    List,
    Read(&'a TaskId),
    ReadPlan(&'a PlanId),
    Create(&'a TaskId),
    Edit(&'a TaskId),
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Draft {
    pub title: String,
    pub body: String,
    pub state: State,
    #[serde(default)]
    pub plan: Option<PlanId>,
    #[serde(default)]
    pub dependencies: Vec<TaskId>,
}

impl Draft {
    pub(crate) fn valid(&self) -> bool {
        let forbidden = |ch: char| {
            ch.is_control()
                || matches!(ch, '\u{2028}' | '\u{2029}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        };
        !self.title.is_empty()
            && self.title.trim() == self.title
            && self.title.len() <= 640
            && self.title.encode_utf16().count() <= 160
            && !self.title.chars().any(forbidden)
            && self.body.len() <= 4_000
            && !self.body.trim().is_empty()
            && self.body.encode_utf16().count() <= 1_000
            && !self
                .body
                .chars()
                .any(|ch| !matches!(ch, '\n' | '\t') && forbidden(ch))
            && self.dependencies.len() < CAPACITY
            && (self.plan.is_some() || self.dependencies.is_empty())
            && self.dependencies.iter().collect::<BTreeSet<_>>().len() == self.dependencies.len()
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Stored {
    pub content: Draft,
    pub updated_utc: String,
    pub origin: Option<ProjectActor>,
    #[serde(default)]
    pub terminal_since_unix: Option<i64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LegacyTask {
    content: LegacyContent,
    updated_utc: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LegacyContent {
    title: String,
    body: String,
    state: State,
    #[serde(rename = "visibility")]
    _visibility: Option<LegacyVisibility>,
    reference: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum LegacyVisibility {
    Private,
    Versionable,
}

impl Stored {
    pub(crate) fn decode(value: &str) -> harmony_storage::Result<Self> {
        let fail = || harmony_storage::Error::InvalidDatabase;
        let task = if let Ok(native) = serde_json::from_str::<Self>(value) {
            if native.origin.as_ref().is_none_or(|actor| !actor.valid())
                || native.content.state.terminal() != native.terminal_since_unix.is_some()
                || native.terminal_since_unix.is_some_and(|ts| {
                    ts < 0 || time::OffsetDateTime::from_unix_timestamp(ts).is_err()
                })
            {
                return Err(fail());
            }
            native
        } else {
            let legacy: LegacyTask = serde_json::from_str(value).map_err(|_| fail())?;
            let LegacyContent {
                title,
                body,
                state,
                reference,
                ..
            } = legacy.content;
            if reference.is_some() || state == State::Cancelled {
                return Err(fail());
            }
            Self {
                content: Draft {
                    title,
                    body,
                    state,
                    plan: None,
                    dependencies: Vec::new(),
                },
                updated_utc: legacy.updated_utc,
                origin: None,
                terminal_since_unix: None,
            }
        };
        if !task.content.valid()
            || task.updated_utc.len() != 10
            || time::Date::parse(
                &task.updated_utc,
                time::macros::format_description!("[year]-[month]-[day]"),
            )
            .is_err()
        {
            return Err(fail());
        }
        Ok(task)
    }
}

pub(crate) fn terminal_since(before: Option<&Stored>, next: State, now: i64) -> Option<i64> {
    next.terminal().then(|| {
        before
            .filter(|old| old.content.state == next)
            .and_then(|old| old.terminal_since_unix)
            .unwrap_or(now)
    })
}

#[derive(Debug)]
pub struct Summary {
    pub id: TaskId,
    pub title: String,
    pub plan: Option<PlanId>,
    pub state: State,
    pub ready: bool,
    pub updated_utc: String,
    pub terminal_since_unix: Option<i64>,
    pub origin: Option<ProjectActor>,
    pub revision: Revision,
}

#[derive(Debug)]
pub struct Task {
    pub summary: Summary,
    pub body: String,
    pub dependencies: Vec<TaskId>,
}

#[derive(Debug)]
pub struct Page {
    pub items: Vec<Summary>,
    pub next_after: Option<TaskId>,
}

#[derive(Debug)]
pub struct WriteReceipt {
    pub revision: Revision,
    pub active_tasks: usize,
}

pub(crate) fn invalid() -> Error {
    Error::new(
        "todo_invalid",
        "Expected a valid task ID, state, title, body and dependency list.",
    )
}
pub(crate) fn missing() -> Error {
    Error::new("todo_missing", "No active native task has that ID.")
}
pub(crate) fn denied() -> Error {
    Error::new(
        "todo_denied",
        "The current project authority does not permit this task operation.",
    )
}
pub(crate) fn storage_error(error: harmony_storage::Error) -> Error {
    match error {
        harmony_storage::Error::EvidenceStale => Error::new(
            "knowledge_evidence_stale",
            "A bound Knowledge record changed or is no longer active. No write was made.",
        ),
        harmony_storage::Error::Conflict => {
            Error::new("todo_stale", "The task changed or its ID is already used.")
        }
        harmony_storage::Error::Limit => {
            Error::new("todo_limit", "Todo has reached the 500 active-task quota.")
        }
        harmony_storage::Error::MissingFts5 => Error::new(
            "todo_fts5",
            "Project tasks require SQLite with FTS5 secure-delete support.",
        ),
        _ => Error::new("todo_store", "Private project task storage is unavailable."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn editing_without_a_transition_never_moves_the_terminal_clock() {
        let mut before = Stored {
            content: Draft {
                title: "Task".into(),
                body: "Body".into(),
                plan: None,
                dependencies: Vec::new(),
                state: State::Completed,
            },
            updated_utc: String::new(),
            origin: Some(ProjectActor::Operator),
            terminal_since_unix: Some(100),
        };
        assert_eq!(
            terminal_since(Some(&before), State::Completed, 200),
            Some(100)
        );
        assert_eq!(
            terminal_since(Some(&before), State::Cancelled, 200),
            Some(200)
        );
        assert_eq!(terminal_since(Some(&before), State::Pending, 200), None);
        before.content.state = State::Pending;
        before.terminal_since_unix = None;
        assert_eq!(
            terminal_since(Some(&before), State::Completed, 300),
            Some(300)
        );
    }
}
