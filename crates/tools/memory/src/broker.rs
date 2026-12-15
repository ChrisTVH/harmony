use std::{
    fs,
    io::{self, Read, Write},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

use harmony_storage::{Error, Records, Revision, Storage};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use time::{Date, OffsetDateTime};

use crate::{
    catalog::{Slot, Topic},
    documents,
};

const MAX_INPUT: u64 = 1024;
const MAX_CAPTURE: usize = 5;
const MAX_STORED_SLOT_BYTES: usize = 128;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    Snapshot,
    Compact,
    Topic {
        topic: Topic,
    },
    Inspect {
        slot: Slot,
    },
    Set {
        slot: Slot,
        value: String,
        expected: Option<String>,
    },
    Capture {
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

#[derive(Clone, Copy, Deserialize, Serialize, Default, Eq, PartialEq, Ord, PartialOrd)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Source {
    #[default]
    PiOperator,
    PiConversation,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Stored {
    value: String,
    updated_utc: String,
    #[serde(default)]
    source: Source,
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

fn harmony_home(home: &Path) -> harmony_storage::Result<PathBuf> {
    let pi = home.join(".pi");
    let harmony = pi.join("harmony");
    // The operator HOME is trusted; never follow links for the two Memory app components.
    let owner = fs::symlink_metadata(home)?.uid();
    if home.canonicalize()?.as_os_str() != home.as_os_str() {
        return Err(Error::UnsafeLocation);
    }
    for path in [home, pi.as_path(), harmony.as_path()] {
        let info = fs::symlink_metadata(path)?;
        if !info.is_dir() || info.uid() != owner || info.mode() & 0o022 != 0 {
            return Err(Error::UnsafeLocation);
        }
    }
    Ok(harmony)
}

enum Open {
    Create,
    Existing,
    Read,
}

fn db(home: &Path, access: Open) -> harmony_storage::Result<Option<Storage>> {
    let harmony = match harmony_home(home) {
        Err(Error::Io(error))
            if !matches!(access, Open::Create) && error.kind() == io::ErrorKind::NotFound =>
        {
            return Ok(None);
        }
        other => other?,
    };
    match access {
        Open::Create => Storage::open(&harmony).map(Some),
        Open::Existing => Storage::open_existing(&harmony, false),
        Open::Read => Storage::open_existing(&harmony, true),
    }
}

fn entry(records: &Records<'_>, slot: Slot) -> harmony_storage::Result<Option<Entry>> {
    let Some(record) = records.get(&slot.key())? else {
        return Ok(None);
    };
    if record.value.len() > MAX_STORED_SLOT_BYTES {
        return Err(Error::InvalidDatabase);
    }
    let stored: Stored = serde_json::from_str(&record.value).map_err(|_| Error::InvalidDatabase)?;
    if !slot.accepts(&stored.value)
        || stored.updated_utc.len() != 10
        || Date::parse(
            &stored.updated_utc,
            time::macros::format_description!("[year]-[month]-[day]"),
        )
        .is_err()
    {
        return Err(Error::InvalidDatabase);
    }
    Ok(Some(Entry {
        slot,
        value: stored.value,
        updated_utc: stored.updated_utc,
        revision: record.revision.as_str().into(),
        source: stored.source,
        provenance: "stated",
    }))
}

pub(crate) fn entries(
    records: &Records<'_>,
    slots: &[Slot],
) -> harmony_storage::Result<Vec<Entry>> {
    slots.iter().try_fold(Vec::new(), |mut found, &slot| {
        found.extend(entry(records, slot)?);
        Ok(found)
    })
}

fn snapshot(records: Option<&Records<'_>>) -> harmony_storage::Result<Value> {
    let mut base = Vec::new();
    let mut index = Vec::new();
    if let Some(records) = records {
        base = entries(records, &Slot::BASE)?;
        for topic in Topic::ALL {
            index.extend(documents::index(records, topic)?);
        }
    }
    Ok(json!({ "base": base, "index": index }))
}

fn dispatch(home: &Path, request: Request) -> harmony_storage::Result<Value> {
    match request {
        Request::Set {
            slot,
            value,
            expected,
        } => {
            if !slot.accepts(&value) {
                return Err(Error::Limit);
            }
            let expected = expected.as_deref().map(Revision::parse).transpose()?;
            let storage = db(
                home,
                if expected.is_none() {
                    Open::Create
                } else {
                    Open::Existing
                },
            )?
            .ok_or(Error::Conflict)?;
            let records = storage.memory();
            records.atomic(|| {
                if let Some(prior) = entry(&records, slot)?
                    && expected
                        .as_ref()
                        .is_some_and(|expected| expected.as_str() == prior.revision)
                    && value == prior.value
                {
                    return Ok(json!({ "unchanged": true }));
                }
                let updated_utc = OffsetDateTime::now_utc().date().to_string();
                let value = serde_json::to_string(&Stored {
                    value,
                    updated_utc: updated_utc.clone(),
                    source: Source::PiOperator,
                })
                .map_err(|_| Error::InvalidDatabase)?;
                records.put(&slot.key(), &value, expected.as_ref())?;
                if let Some(topic) = slot.topic() {
                    documents::refresh(&records, topic, Some(&updated_utc))?;
                }
                Ok(json!({ "unchanged": false }))
            })
        }
        Request::Capture { preferences } => {
            if preferences.is_empty() || preferences.len() > MAX_CAPTURE {
                return Err(Error::Limit);
            }
            let mut changes = Vec::with_capacity(preferences.len());
            let mut seen = std::collections::BTreeSet::new();
            let mut topics = std::collections::BTreeSet::new();
            let today = OffsetDateTime::now_utc().date().to_string();
            for Captured {
                slot,
                value,
                expected,
            } in preferences
            {
                let key = slot.key();
                if !slot.accepts(&value) || !seen.insert(key.as_str().to_owned()) {
                    return Err(Error::Limit);
                }
                let revision = expected.as_deref().map(Revision::parse).transpose()?;
                let stored = serde_json::to_string(&Stored {
                    value,
                    updated_utc: today.clone(),
                    source: Source::PiConversation,
                })
                .map_err(|_| Error::InvalidDatabase)?;
                topics.extend(slot.topic());
                changes.push((key, stored, revision));
            }
            let db = db(
                home,
                if changes.iter().all(|(_, _, revision)| revision.is_none()) {
                    Open::Create
                } else {
                    Open::Existing
                },
            )?
            .ok_or(Error::Conflict)?;
            let records = db.memory();
            records.atomic(|| {
                for (key, value, expected) in &changes {
                    records.put(key, value, expected.as_ref())?;
                }
                for topic in topics {
                    documents::refresh(&records, topic, Some(&today))?;
                }
                Ok(json!({ "saved": changes.len() }))
            })
        }
        Request::Forget { slot, expected } => {
            let revision = Revision::parse(&expected)?;
            let storage = db(home, Open::Existing)?.ok_or(Error::Conflict)?;
            let records = storage.memory();
            records.atomic(|| {
                records.remove(&slot.key(), &revision)?;
                if let Some(topic) = slot.topic() {
                    let today = OffsetDateTime::now_utc().date().to_string();
                    documents::refresh(&records, topic, Some(&today))?;
                }
                Ok(json!({ "forgotten": true }))
            })
        }
        Request::Snapshot => match db(home, Open::Read)? {
            Some(db) => {
                let records = db.memory();
                records.snapshot(|| snapshot(Some(&records)))
            }
            None => snapshot(None),
        },
        Request::Compact => {
            let Some(db) = db(home, Open::Existing)? else {
                return Ok(json!({ "updated": 0 }));
            };
            let records = db.memory();
            records.atomic(|| {
                let mut updated = 0;
                for topic in Topic::ALL {
                    updated += usize::from(documents::refresh(&records, topic, None)?);
                }
                Ok(json!({ "updated": updated }))
            })
        }
        Request::Topic { topic } => {
            let storage = db(home, Open::Read)?;
            let (entries, document) = match storage {
                Some(db) => {
                    let records = db.memory();
                    records.snapshot(|| documents::open(&records, topic))?
                }
                None => (Vec::new(), None),
            };
            Ok(json!({ "entries": entries, "document": document }))
        }
        Request::Inspect { slot } => {
            let storage = db(home, Open::Read)?;
            let entry = match storage {
                Some(db) => entry(&db.memory(), slot)?,
                None => None,
            };
            Ok(json!({ "entry": entry }))
        }
    }
}

/// Standalone operator protocol, never routed through the workspace/model JSONL interface.
pub fn serve(home: &Path, input: impl Read, mut output: impl Write) -> io::Result<()> {
    let mut bytes = Vec::new();
    input.take(MAX_INPUT + 1).read_to_end(&mut bytes)?;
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
                    Error::Limit | Error::InvalidRevision => "unsupported_preference",
                    _ => "unavailable",
                };
                json!({ "error": code })
            }
        },
    };
    serde_json::to_writer(&mut output, &response).map_err(io::Error::other)
}
