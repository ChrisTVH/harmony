use std::{
    fs,
    io::{self, Read, Write},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

use harmony_storage::{
    Error, MemoryStore, Records, Revision, SearchQuery, search_ephemeral, verify_fts5,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use time::OffsetDateTime;

use crate::{
    catalog::{Slot, Topic},
    documents, provenance,
};

const MAX_INPUT: u64 = 1024;
const MAX_CAPTURE: usize = 8;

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

fn db(home: &Path, access: Open) -> harmony_storage::Result<Option<MemoryStore>> {
    let harmony = match harmony_home(home) {
        Err(Error::Io(error))
            if !matches!(access, Open::Create) && error.kind() == io::ErrorKind::NotFound =>
        {
            return Ok(None);
        }
        other => other?,
    };
    match access {
        Open::Create => MemoryStore::open(&harmony).map(Some),
        Open::Existing => MemoryStore::open_existing(&harmony, false),
        Open::Read => MemoryStore::open_existing(&harmony, true),
    }
}

fn entry(records: &Records<'_>, slot: Slot) -> harmony_storage::Result<Option<Entry>> {
    provenance::load(records, slot).map(|row| {
        row.map(|row| Entry {
            slot,
            value: row.fact.value,
            updated_utc: row.fact.updated_utc,
            revision: row.revision.as_str().into(),
            source: row.fact.source,
            provenance: "stated",
        })
    })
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
    let mut degraded = false;
    if let Some(records) = records {
        for slot in Slot::BASE {
            match entry(records, slot) {
                Ok(value) => base.extend(value),
                Err(Error::InvalidDatabase | Error::InvalidRevision) => degraded = true,
                Err(error) => return Err(error),
            }
        }
        for topic in Topic::ALL {
            match documents::index(records, topic) {
                Ok(value) => index.extend(value),
                Err(Error::InvalidDatabase | Error::InvalidRevision) => degraded = true,
                Err(error) => return Err(error),
            }
        }
    }
    if degraded {
        Ok(json!({ "base": base, "index": index, "degraded": true }))
    } else {
        Ok(json!({ "base": base, "index": index }))
    }
}

fn capture(
    home: &Path,
    preferences: Vec<Captured>,
    source: Source,
) -> harmony_storage::Result<Value> {
    if preferences.is_empty() || preferences.len() > MAX_CAPTURE {
        return Err(Error::Limit);
    }
    let mut changes = Vec::with_capacity(preferences.len());
    let mut seen = std::collections::BTreeSet::new();
    let mut topics = std::collections::BTreeSet::new();
    let today = OffsetDateTime::now_utc().date();
    for Captured {
        slot,
        value,
        expected,
    } in preferences
    {
        let admission = slot.admit(&value).ok_or(Error::Limit)?;
        if !seen.insert(slot) {
            return Err(Error::Limit);
        }
        let revision = expected.as_deref().map(Revision::parse).transpose()?;
        topics.extend(slot.topic());
        changes.push((admission, revision));
    }
    let db = db(
        home,
        if changes.iter().all(|(_, revision)| revision.is_none()) {
            Open::Create
        } else {
            Open::Existing
        },
    )?
    .ok_or(Error::Conflict)?;
    let records = db.memory();
    records.atomic(|| {
        for (admission, expected) in &changes {
            provenance::put(&records, admission, today, source, expected.as_ref())?;
        }
        let updated_utc = today.to_string();
        for topic in topics {
            documents::refresh(&records, topic, Some(&updated_utc))?;
        }
        Ok(json!({ "saved": changes.len() }))
    })
}

fn dispatch(home: &Path, request: Request) -> harmony_storage::Result<Value> {
    match request {
        Request::Search { query, topics } => {
            let search = SearchQuery::parse(&query)?;
            verify_fts5()?;
            let Some(db) = db(home, Open::Read)? else {
                return Ok(json!({ "items": [] }));
            };
            let records = db.memory();
            records.snapshot(|| {
                let mut documents = Vec::new();
                let mut degraded = false;
                if topics.is_none() {
                    for slot in Slot::BASE {
                        match entry(&records, slot) {
                            Ok(Some(entry)) => {
                                let key = slot.key();
                                let title = key.as_str().to_owned();
                                documents.push((key, title, entry.value));
                            }
                            Ok(None) => {}
                            Err(Error::InvalidDatabase | Error::InvalidRevision) => degraded = true,
                            Err(error) => return Err(error),
                        }
                    }
                }
                let topics = topics.unwrap_or_else(|| Topic::ALL.to_vec());
                if topics.len() > Topic::ALL.len() {
                    return Err(Error::InvalidSearch);
                }
                for topic in topics
                    .into_iter()
                    .collect::<std::collections::BTreeSet<_>>()
                {
                    // Only current admitted, provenance-verified facts. Never
                    // index raw records, user prompts or tool output.
                    let (entries, doc) = match documents::open(&records, topic) {
                        Ok(result) => result,
                        Err(Error::InvalidDatabase | Error::InvalidRevision) => {
                            degraded = true;
                            continue;
                        }
                        Err(error) => return Err(error),
                    };
                    if doc.is_none() {
                        continue;
                    }
                    let (name, description, aliases) = topic.metadata();
                    let body =
                        std::iter::once(description.to_owned())
                            .chain(aliases.iter().map(|alias| (*alias).to_owned()))
                            .chain(entries.into_iter().map(|entry| {
                                format!("{} {}", entry.slot.key().as_str(), entry.value)
                            }))
                            .collect::<Vec<_>>()
                            .join(" · ");
                    documents.push((topic.search_key(), name.to_owned(), body));
                }
                let hits = search_ephemeral(
                    documents
                        .iter()
                        .map(|(key, title, body)| (key, title.as_str(), body.as_str())),
                    &search,
                )?;
                let items = hits.into_iter().map(|hit| json!({
                    "type":"memory", "id":hit.key.as_str(), "title":hit.title, "snippet":hit.snippet
                })).collect::<Vec<_>>();
                if degraded {
                    Ok(json!({ "items": items, "degraded": true }))
                } else {
                    Ok(json!({ "items": items }))
                }
            })
        }
        Request::Set {
            slot,
            value,
            expected,
        } => {
            let admission = slot.admit(&value).ok_or(Error::Limit)?;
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
                    && admission.value() == prior.value
                {
                    return Ok(json!({ "unchanged": true }));
                }
                let today = OffsetDateTime::now_utc().date();
                provenance::put(
                    &records,
                    &admission,
                    today,
                    Source::Operator,
                    expected.as_ref(),
                )?;
                if let Some(topic) = slot.topic() {
                    documents::refresh(&records, topic, Some(&today.to_string()))?;
                }
                Ok(json!({ "unchanged": false }))
            })
        }
        Request::Capture { preferences } => capture(home, preferences, Source::Conversation),
        Request::SaveDraft { preferences } => capture(home, preferences, Source::Draft),
        Request::Forget { slot, expected } => {
            let revision = Revision::parse(&expected)?;
            let storage = db(home, Open::Existing)?.ok_or(Error::Conflict)?;
            let records = storage.memory();
            records.atomic(|| {
                provenance::remove(&records, slot, &revision)?;
                if let Some(topic) = slot.topic() {
                    let today = OffsetDateTime::now_utc().date().to_string();
                    documents::refresh(&records, topic, Some(&today))?;
                }
                Ok(json!({ "forgotten": true }))
            })
        }
        Request::InspectDamaged { slot } => {
            let Some(db) = db(home, Open::Read)? else {
                return Ok(json!({ "revisions": [] }));
            };
            let records = db.memory();
            records.snapshot(|| {
                let rows = provenance::damaged(&records, slot)?;
                Ok(json!({ "revisions": rows.iter().map(|(_, revision)| revision.as_str()).collect::<Vec<_>>() }))
            })
        }
        Request::ForgetDamaged { slot, expected } => {
            if !(1..=2).contains(&expected.len()) {
                return Err(Error::Conflict);
            }
            let expected = expected
                .iter()
                .map(|revision| Revision::parse(revision))
                .collect::<harmony_storage::Result<Vec<_>>>()?;
            let db = db(home, Open::Existing)?.ok_or(Error::Conflict)?;
            let records = db.memory();
            records.atomic(|| {
                provenance::remove_damaged(&records, slot, &expected)?;
                if let Some(topic) = slot.topic() {
                    let today = OffsetDateTime::now_utc().date().to_string();
                    documents::refresh_after_recovery(&records, topic, &today)?;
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
                Some(db) => {
                    let records = db.memory();
                    records.snapshot(|| entry(&records, slot))?
                }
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
