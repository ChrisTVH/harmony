//! Revision-bound changes and topic index updates.
use super::{
    Captured, Source,
    read::entry,
    store::{Open, db},
};
use crate::{
    catalog::{Slot, Topic},
    documents, provenance,
};
use harmony_storage::{Error, Revision};
use serde_json::{Value, json};
use std::path::Path;
use time::OffsetDateTime;

pub(super) const MAX_CAPTURE: usize = 8;

pub(super) fn capture(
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

pub(super) fn set(
    home: &Path,
    slot: Slot,
    value: String,
    expected: Option<String>,
) -> harmony_storage::Result<Value> {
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

pub(super) fn forget(home: &Path, slot: Slot, expected: String) -> harmony_storage::Result<Value> {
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

pub(super) fn compact(home: &Path) -> harmony_storage::Result<Value> {
    let Some(db) = db(home, Open::Existing)? else {
        return Ok(json!({ "updated": 0 }));
    };
    let records = db.memory();
    records.atomic(|| {
        let mut updated = 0;
        for topic in Topic::ALL {
            updated += usize::from(documents::repair_index(&records, topic, None)?);
        }
        Ok(json!({ "updated": updated }))
    })
}
