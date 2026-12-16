//! Explicit inspection and removal of damaged records, without exposing their values.
use super::store::{Open, db};
use crate::{catalog::Slot, documents, provenance};
use harmony_storage::{Error, Revision};
use serde_json::{Value, json};
use std::path::Path;
use time::OffsetDateTime;

pub(super) fn inspect(home: &Path, slot: Slot) -> harmony_storage::Result<Value> {
    let Some(db) = db(home, Open::Read)? else {
        return Ok(json!({ "revisions": [] }));
    };
    let records = db.memory();
    records.snapshot(|| {
                let rows = provenance::damaged(&records, slot)?;
                Ok(json!({ "revisions": rows.iter().map(|(_, revision)| revision.as_str()).collect::<Vec<_>>() }))
            })
}

pub(super) fn forget(
    home: &Path,
    slot: Slot,
    expected: Vec<String>,
) -> harmony_storage::Result<Value> {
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
