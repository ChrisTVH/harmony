//! Local retrieval and transient search of verified Memory documents.
use super::{
    Entry,
    store::{Open, db},
};
use crate::{
    catalog::{Slot, Topic},
    documents, provenance,
};
use harmony_storage::{Error, Records, SearchQuery, search_ephemeral, verify_fts5};
use serde_json::{Value, json};
use std::path::Path;

pub(super) fn entry(records: &Records<'_>, slot: Slot) -> harmony_storage::Result<Option<Entry>> {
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

pub(super) fn snapshot(records: Option<&Records<'_>>) -> harmony_storage::Result<Value> {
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

pub(super) fn search(
    home: &Path,
    query: String,
    topics: Option<Vec<Topic>>,
) -> harmony_storage::Result<Value> {
    let search = SearchQuery::parse(&query)?;
    let Some(db) = db(home, Open::Read)? else {
        // The actual ephemeral index already checks FTS5 when a store exists.
        verify_fts5()?;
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
            let body = std::iter::once(description.to_owned())
                .chain(aliases.iter().map(|alias| (*alias).to_owned()))
                .chain(
                    entries
                        .into_iter()
                        .map(|entry| format!("{} {}", entry.slot.key().as_str(), entry.value)),
                )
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
        let items = hits
            .into_iter()
            .map(|hit| {
                json!({
                    "type":"memory", "id":hit.key.as_str(), "title":hit.title, "snippet":hit.snippet
                })
            })
            .collect::<Vec<_>>();
        if degraded {
            Ok(json!({ "items": items, "degraded": true }))
        } else {
            Ok(json!({ "items": items }))
        }
    })
}

pub(super) fn topic(home: &Path, topic: Topic) -> harmony_storage::Result<Value> {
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

pub(super) fn inspect(home: &Path, slot: Slot) -> harmony_storage::Result<Value> {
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

/// Read only the requested capture slots, together, without opening unrelated topics.
pub(super) fn inspect_many(home: &Path, slots: Vec<Slot>) -> harmony_storage::Result<Value> {
    if !(1..=super::write::MAX_CAPTURE).contains(&slots.len())
        || slots
            .iter()
            .enumerate()
            .any(|(i, slot)| slots[..i].contains(slot))
    {
        return Err(Error::Limit);
    }
    let entries = match db(home, Open::Read)? {
        Some(db) => {
            let records = db.memory();
            records.snapshot(|| entries(&records, &slots))?
        }
        None => Vec::new(),
    };
    Ok(json!({ "entries": entries }))
}
