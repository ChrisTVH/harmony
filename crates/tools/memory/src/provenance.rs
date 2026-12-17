//! Internal integrity for approved, canonical facts. An unkeyed, revision-bound
//! checksum detects corruption and mismatched rows; it is not authentication
//! against the operator account that owns the database.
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

fn seal(scope: Option<&str>, slot: Slot, fact: &Fact, revision: &Revision) -> Result<String> {
    let mut hash = Context::new(&SHA256);
    match scope {
        Some(project) => {
            hash.update(b"harmony-project-memory-stated\0");
            hash.update(project.as_bytes());
        }
        None => hash.update(DOMAIN),
    }
    hash.update(
        &serde_json::to_vec(&(slot, fact, revision.as_str()))
            .map_err(|_| Error::InvalidDatabase)?,
    );
    let digest = hash.finish();
    Ok(harmony_generic::encoding::hex_lower(digest.as_ref()))
}

pub(crate) fn load(records: &Records<'_>, slot: Slot) -> Result<Option<Located>> {
    load_scoped(records, None, slot)
}

pub(crate) fn load_scoped(
    records: &Records<'_>,
    scope: Option<&str>,
    slot: Slot,
) -> Result<Option<Located>> {
    let sealed = records.get(&sealed_key(slot))?;
    let legacy = records.get(&slot.key())?;
    if scope.is_some() && legacy.is_some() {
        return Err(Error::InvalidDatabase);
    }
    match (sealed, legacy) {
        (Some(row), None) => {
            if row.value.len() > MAX_RECORD_BYTES {
                return Err(Error::InvalidDatabase);
            }
            let record: Sealed =
                serde_json::from_str(&row.value).map_err(|_| Error::InvalidDatabase)?;
            validate(&record.fact, slot)?;
            if record.seal != seal(scope, slot, &record.fact, &row.revision)? {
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
    put_scoped(records, None, admission, day, source, expected)
}

pub(crate) fn put_scoped(
    records: &Records<'_>,
    scope: Option<&str>,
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
    let current = load_scoped(records, scope, slot)?;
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
            seal: seal(scope, slot, fact, revision)?,
        })
        .map_err(|_| Error::InvalidDatabase)
    })?;
    Ok(())
}

/// Caller holds a write transaction for the statement and any affected index.
pub(crate) fn remove(records: &Records<'_>, slot: Slot, expected: &Revision) -> Result<()> {
    remove_scoped(records, None, slot, expected)
}

pub(crate) fn remove_scoped(
    records: &Records<'_>,
    scope: Option<&str>,
    slot: Slot,
    expected: &Revision,
) -> Result<()> {
    let current = load_scoped(records, scope, slot)?.ok_or(Error::Conflict)?;
    let key = if current.sealed {
        sealed_key(slot)
    } else {
        slot.key()
    };
    records.remove(&key, expected)
}

/// Return only opaque review tokens for an invalid slot. The writer repeats
/// the same inspection under its transaction before removing the exact rows.
pub(crate) fn damaged(
    records: &Records<'_>,
    scope: Option<&str>,
    slot: Slot,
    expected: Option<&[Revision]>,
) -> Result<Vec<Revision>> {
    match load_scoped(records, scope, slot) {
        Ok(_) if expected.is_some() => return Err(Error::Conflict),
        Ok(_) => return Ok(Vec::new()),
        Err(Error::InvalidDatabase | Error::InvalidRevision) => {}
        Err(error) => return Err(error),
    }
    let mut rows = Vec::new();
    let mut tokens = Vec::new();
    for key in [sealed_key(slot), slot.key()] {
        if let Some(row) = records.memory_recovery_row(&key)? {
            let mut hash = Context::new(&SHA256);
            hash.update(b"harmony-memory-recovery-v1\0");
            row.feed_digest(|part| hash.update(part));
            // Preserve the broker's 128-bit revision-shaped wire format.
            tokens.push(Revision::parse(&harmony_generic::encoding::hex_lower(
                &hash.finish().as_ref()[..16],
            ))?);
            rows.push(row);
        }
    }
    if let Some(expected) = expected {
        if rows.is_empty() || tokens != expected {
            return Err(Error::Conflict);
        }
        for row in rows {
            row.remove()?;
        }
    }
    Ok(tokens)
}
