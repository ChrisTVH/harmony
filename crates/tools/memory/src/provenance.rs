//! Internal integrity for approved, canonical facts. An unkeyed, revision-bound
//! checksum detects corruption and mismatched rows; it is not authentication
//! against the operator account that owns the database.
use std::fmt::Write;

use harmony_storage::{Error, Key, Records, Result, Revision};
use ring::digest::{Context, SHA256};
use serde::{Deserialize, Serialize};
use time::Date;

use crate::{
    broker::Source,
    catalog::{Admitted, Slot},
};

const DOMAIN: &[u8] = b"harmony-memory-stated-v1\0";
const MAX_RECORD_BYTES: usize = 256;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Fact {
    pub(crate) value: String,
    pub(crate) updated_utc: String,
    // Do not silently turn an unlabelled legacy record into an operator statement.
    pub(crate) source: Source,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Sealed {
    fact: Fact,
    seal: String,
}

pub(crate) struct Located {
    pub(crate) fact: Fact,
    pub(crate) revision: Revision,
    sealed: bool,
}

fn sealed_key(slot: Slot) -> Key {
    Key::parse(&format!("sealed-{}", slot.key().as_str())).expect("static Memory key")
}

fn validate(fact: &Fact, slot: Slot) -> Result<()> {
    if slot.admit(&fact.value).is_none()
        || fact.updated_utc.len() != 10
        || Date::parse(
            &fact.updated_utc,
            time::macros::format_description!("[year]-[month]-[day]"),
        )
        .is_err()
    {
        return Err(Error::InvalidDatabase);
    }
    Ok(())
}

fn seal(slot: Slot, fact: &Fact, revision: &Revision) -> Result<String> {
    let mut hash = Context::new(&SHA256);
    hash.update(DOMAIN);
    hash.update(
        &serde_json::to_vec(&(slot, fact, revision.as_str()))
            .map_err(|_| Error::InvalidDatabase)?,
    );
    let digest = hash.finish();
    let mut output = String::with_capacity(64);
    for byte in digest.as_ref() {
        write!(output, "{byte:02x}").map_err(|_| Error::InvalidDatabase)?;
    }
    Ok(output)
}

pub(crate) fn load(records: &Records<'_>, slot: Slot) -> Result<Option<Located>> {
    let sealed = records.get(&sealed_key(slot))?;
    let legacy = records.get(&slot.key())?;
    match (sealed, legacy) {
        (Some(row), None) => {
            if row.value.len() > MAX_RECORD_BYTES {
                return Err(Error::InvalidDatabase);
            }
            let record: Sealed =
                serde_json::from_str(&row.value).map_err(|_| Error::InvalidDatabase)?;
            validate(&record.fact, slot)?;
            if record.seal != seal(slot, &record.fact, &row.revision)? {
                return Err(Error::InvalidDatabase);
            }
            Ok(Some(Located {
                fact: record.fact,
                revision: row.revision,
                sealed: true,
            }))
        }
        (None, Some(row)) => {
            if row.value.len() > MAX_RECORD_BYTES {
                return Err(Error::InvalidDatabase);
            }
            let fact: Fact =
                serde_json::from_str(&row.value).map_err(|_| Error::InvalidDatabase)?;
            validate(&fact, slot)?;
            Ok(Some(Located {
                fact,
                revision: row.revision,
                sealed: false,
            }))
        }
        (None, None) => Ok(None),
        (Some(_), Some(_)) => Err(Error::InvalidDatabase),
    }
}

/// Caller holds a write transaction for the statement and any affected index.
pub(crate) fn put(
    records: &Records<'_>,
    admission: &Admitted,
    day: Date,
    source: Source,
    expected: Option<&Revision>,
) -> Result<()> {
    let slot = admission.slot();
    let fact = &Fact {
        value: admission.value().into(),
        updated_utc: day.to_string(),
        source,
    };
    validate(fact, slot)?;
    let current = load(records, slot)?;
    if current.as_ref().map(|row| &row.revision) != expected {
        return Err(Error::Conflict);
    }
    let key = sealed_key(slot);
    let previous_seal = current
        .as_ref()
        .filter(|row| row.sealed)
        .map(|row| &row.revision);
    if let Some(legacy) = current.as_ref().filter(|row| !row.sealed) {
        records.remove(&slot.key(), &legacy.revision)?;
    }
    #[derive(Serialize)]
    struct BorrowedSealed<'a> {
        fact: &'a Fact,
        seal: String,
    }
    records.put_bound(&key, previous_seal, |revision| {
        serde_json::to_string(&BorrowedSealed {
            fact,
            seal: seal(slot, fact, revision)?,
        })
        .map_err(|_| Error::InvalidDatabase)
    })?;
    Ok(())
}

/// Caller holds a write transaction for the statement and any affected index.
pub(crate) fn remove(records: &Records<'_>, slot: Slot, expected: &Revision) -> Result<()> {
    let current = load(records, slot)?.ok_or(Error::Conflict)?;
    let key = if current.sealed {
        sealed_key(slot)
    } else {
        slot.key()
    };
    records.remove(&key, expected)
}

/// Report only revisions for an invalid slot; its contents remain withheld.
pub(crate) fn damaged(records: &Records<'_>, slot: Slot) -> Result<Vec<(Key, Revision)>> {
    match load(records, slot) {
        Ok(_) => return Ok(Vec::new()),
        Err(Error::InvalidDatabase) => {}
        Err(error) => return Err(error),
    }
    let mut rows = Vec::new();
    for key in [sealed_key(slot), slot.key()] {
        if let Some(row) = records.get(&key)? {
            rows.push((key, row.revision));
        }
    }
    Ok(rows)
}

pub(crate) fn remove_damaged(
    records: &Records<'_>,
    slot: Slot,
    expected: &[Revision],
) -> Result<()> {
    let rows = damaged(records, slot)?;
    if rows.is_empty()
        || rows
            .iter()
            .map(|(_, revision)| revision)
            .ne(expected.iter())
    {
        return Err(Error::Conflict);
    }
    for (key, revision) in rows {
        records.remove(&key, &revision)?;
    }
    Ok(())
}
