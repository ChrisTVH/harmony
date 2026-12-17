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
    records.snapshot(|| review(&records, None, slot))
}

pub(super) fn review(
    records: &harmony_storage::Records<'_>,
    scope: Option<&str>,
    slot: Slot,
) -> harmony_storage::Result<Value> {
    let tokens = provenance::damaged(records, scope, slot, None)?;
    Ok(json!({ "revisions": tokens.iter().map(Revision::as_str).collect::<Vec<_>>() }))
}

pub(super) fn forget(
    home: &Path,
    slot: Slot,
    expected: Vec<String>,
) -> harmony_storage::Result<Value> {
    let expected = parse(&expected)?;
    let db = db(home, Open::Existing)?.ok_or(Error::Conflict)?;
    records_forget(&db, slot, &expected)
}

pub(super) fn parse(expected: &[String]) -> harmony_storage::Result<Vec<Revision>> {
    if !(1..=2).contains(&expected.len()) {
        return Err(Error::Conflict);
    }
    expected
        .iter()
        .map(|token| Revision::parse(token))
        .collect()
}

fn records_forget(
    db: &harmony_storage::MemoryStore,
    slot: Slot,
    expected: &[Revision],
) -> harmony_storage::Result<Value> {
    let records = db.memory();
    records.atomic(|| {
        provenance::damaged(&records, None, slot, Some(expected))?;
        if let Some(topic) = slot.topic() {
            let today = OffsetDateTime::now_utc().date().to_string();
            documents::refresh_after_recovery(&records, topic, &today)?;
        }
        Ok(json!({ "forgotten": true }))
    })
}
