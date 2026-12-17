//! Private operator protocol. Its feature gate precedes all record operations.
mod project;
pub use project::serve_project;
mod read;
mod recovery;
mod store;
mod write;

use crate::catalog::{Slot, Topic};
use harmony_storage::Error;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    io::{self, Read, Write},
    path::Path,
};
use store::{Open, db};

pub(crate) use read::entries;
const MAX_INPUT: u64 = 1024;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    Snapshot,
    Search {
        query: String,
        topics: Option<Vec<Topic>>,
    },
    Compact,
    Topic {
        topic: Topic,
    },
    Inspect {
        slot: Slot,
    },
    InspectMany {
        slots: Vec<Slot>,
    },
    InspectDamaged {
        slot: Slot,
    },
    ForgetDamaged {
        slot: Slot,
        expected: Vec<String>,
    },
    Set {
        slot: Slot,
        value: String,
        expected: Option<String>,
    },
    Capture {
        preferences: Vec<Captured>,
    },
    SaveDraft {
        preferences: Vec<Captured>,
    },
    Forget {
        slot: Slot,
        expected: String,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Captured {
    slot: Slot,
    value: String,
    expected: Option<String>,
}

#[derive(Clone, Copy, Deserialize, Serialize, Eq, PartialEq, Ord, PartialOrd)]
pub(crate) enum Source {
    #[serde(rename = "pi-operator")]
    Operator,
    #[serde(rename = "pi-conversation")]
    Conversation,
    #[serde(rename = "pi-draft")]
    Draft,
}

#[derive(Serialize)]
pub(crate) struct Entry {
    pub(crate) slot: Slot,
    pub(crate) value: String,
    pub(crate) updated_utc: String,
    pub(crate) revision: String,
    pub(crate) source: Source,
    pub(crate) provenance: &'static str,
}

fn dispatch(home: &Path, request: Request) -> harmony_storage::Result<Value> {
    match request {
        Request::Search { query, topics } => read::search(home, query, topics),
        Request::Set {
            slot,
            value,
            expected,
        } => write::set(home, slot, value, expected),
        Request::Capture { preferences } => write::capture(home, preferences, Source::Conversation),
        Request::SaveDraft { preferences } => write::capture(home, preferences, Source::Draft),
        Request::Forget { slot, expected } => write::forget(home, slot, expected),
        Request::InspectDamaged { slot } => recovery::inspect(home, slot),
        Request::ForgetDamaged { slot, expected } => recovery::forget(home, slot, expected),
        Request::Snapshot => match db(home, Open::Read)? {
            Some(db) => {
                let records = db.memory();
                records.snapshot(|| read::snapshot(Some(&records)))
            }
            None => read::snapshot(None),
        },
        Request::Compact => write::compact(home),
        Request::Topic { topic } => read::topic(home, topic),
        Request::Inspect { slot } => read::inspect(home, slot),
        Request::InspectMany { slots } => read::inspect_many(home, slots),
    }
}

/// Standalone operator protocol, never routed through the workspace/model JSONL interface.
pub fn serve(home: &Path, input: impl Read, mut output: impl Write) -> io::Result<()> {
    let mut bytes = Vec::new();
    input.take(MAX_INPUT + 1).read_to_end(&mut bytes)?;
    let (source, preferences) = harmony_storage::load_preferences(Some(home));
    if !preferences.features.memory {
        let error = if source == harmony_storage::PreferencesSource::Invalid {
            "unavailable"
        } else {
            "disabled"
        };
        return serde_json::to_writer(&mut output, &json!({ "error": error }))
            .map_err(io::Error::other);
    }
    let request = (bytes.len() as u64 <= MAX_INPUT)
        .then(|| serde_json::from_slice::<Request>(&bytes).ok())
        .flatten();
    let response = match request {
        None => json!({ "error": "invalid_request" }),
        Some(request) => match dispatch(home, request) {
            Ok(value) => json!({ "ok": value }),
            Err(error) => {
                let code = match error {
                    Error::Conflict => "conflict",
                    Error::InvalidSearch => "invalid_search",
                    Error::MissingFts5 => "fts5_unavailable",
                    Error::Limit | Error::InvalidRevision => "unsupported_preference",
                    _ => "unavailable",
                };
                json!({ "error": code })
            }
        },
    };
    serde_json::to_writer(&mut output, &response).map_err(io::Error::other)
}
