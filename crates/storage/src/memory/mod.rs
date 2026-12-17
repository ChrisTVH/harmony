//! Operator-wide Memory database and its stable on-disk schema.
mod location;
mod project;
mod recovery;
pub use project::ProjectMemoryStore;
mod search;

use crate::{
    Error, MAX_VALUE_BYTES, Records, Result, StoragePaths,
    engine::{
        schema::{Schema, open_database},
        sqlite::Connection,
    },
};
pub use search::search_ephemeral;
use std::path::Path;

const APPLICATION_ID: i64 = 0x4841_524d; // HARM

// Keep the existing SQLite DDL byte-for-byte. MemoryStore exposes only
// the memory scope; the old project discriminator is never queried here.
const RECORDS: &std::ffi::CStr = c"CREATE TABLE records (
    domain TEXT NOT NULL, project TEXT NOT NULL, key TEXT NOT NULL,
    value TEXT NOT NULL, revision TEXT NOT NULL,
    CHECK ((domain = 'memory' AND project = '') OR
           (domain = 'knowledge' AND length(project) BETWEEN 1 AND 64)),
    CHECK (length(key) BETWEEN 1 AND 64),
    CHECK (length(CAST(value AS BLOB)) <= 8192),
    CHECK (length(revision) = 32),
    PRIMARY KEY (domain, project, key)
) STRICT, WITHOUT ROWID";

const OPERATOR_SCHEMA: Schema = Schema {
    id: APPLICATION_ID,
    setup: None,
    validate: None,
    ddl: RECORDS,
    migration: None,
    set_id: c"PRAGMA application_id = 0x4841524d",
};

/// Owns one local SQLite connection. Operator subsystems enforce domain policy
/// before reading or writing records; the workspace protocol does not expose it.
pub struct MemoryStore(Connection);

impl MemoryStore {
    /// Open a private database below an existing, trusted Harmony home.
    pub fn open(harmony_home: &Path) -> Result<Self> {
        let paths = StoragePaths::resolve(harmony_home)?;
        let filename = location::database(&paths, true, location::File::Global)?;
        Ok(Self(open_database(
            &filename,
            &OPERATOR_SCHEMA,
            true,
            false,
        )?))
    }

    /// Open an existing database without creating it, acquiring a writer reservation,
    /// or migrating an uninitialized schema. No database means `None`.
    pub fn open_existing(harmony_home: &Path, read_only: bool) -> Result<Option<Self>> {
        let paths = StoragePaths::resolve(harmony_home)?;
        let filename = match location::database(&paths, false, location::File::Global) {
            Ok(filename) => filename,
            Err(Error::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(None);
            }
            Err(error) => return Err(error),
        };
        open_database(&filename, &OPERATOR_SCHEMA, false, read_only)
            .map(Self)
            .map(Some)
    }

    pub fn memory(&self) -> Records<'_> {
        Records {
            connection: &self.0,
            domain: "memory",
            project: "",
            value_limit: MAX_VALUE_BYTES,
        }
    }
}
#[cfg(test)]
#[path = "../../tests/support/mod.rs"]
mod support;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tagged_database_rejects_incompatible_schema_without_rewriting() {
        let home = support::Home::new();
        drop(MemoryStore::open(home.path()).unwrap());
        let paths = StoragePaths::resolve(home.path()).unwrap();
        let filename = location::database(&paths, false, location::File::Global).unwrap();
        let db = Connection::open(&filename).unwrap();
        db.execute(c"CREATE TABLE obsolete (value TEXT)").unwrap();
        drop(db);
        let before = std::fs::read(paths.state_database()).unwrap();
        assert!(matches!(
            MemoryStore::open(home.path()),
            Err(Error::InvalidDatabase)
        ));
        assert_eq!(std::fs::read(paths.state_database()).unwrap(), before);

        let db = Connection::open(&filename).unwrap();
        db.execute(c"DROP TABLE obsolete").unwrap();
        db.execute(c"DROP TABLE records").unwrap();
        db.execute(c"CREATE TABLE records (value TEXT)").unwrap();
        drop(db);
        assert!(matches!(
            MemoryStore::open(home.path()),
            Err(Error::InvalidDatabase)
        ));
    }
}
