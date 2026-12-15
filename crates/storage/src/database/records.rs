use std::path::Path;

use super::{
    location,
    sqlite::{Connection, Param},
};
use crate::{Error, Result, StoragePaths};

const APPLICATION_ID: i64 = 0x4841_524d; // HARM
const SCHEMA_VERSION: i64 = 1;
pub const MAX_KEY_BYTES: usize = 64;
pub const MAX_VALUE_BYTES: usize = 8 * 1024;
pub const MAX_PAGE_SIZE: usize = 64;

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

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Key(String);

impl Key {
    pub fn parse(value: &str) -> Result<Self> {
        if value.is_empty()
            || value.len() > MAX_KEY_BYTES
            || !value.as_bytes()[0].is_ascii_alphanumeric()
            || !value
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        {
            return Err(Error::InvalidKey);
        }
        Ok(Self(value.into()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Revision(String);

impl Revision {
    pub fn parse(value: &str) -> Result<Self> {
        if value.len() != 32
            || !value
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        {
            return Err(Error::InvalidRevision);
        }
        Ok(Self(value.into()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Eq, PartialEq)]
pub struct Record {
    pub value: String,
    pub revision: Revision,
}

#[derive(Debug, Eq, PartialEq)]
pub struct IndexEntry {
    pub key: Key,
    pub revision: Revision,
}

/// Owns one local SQLite connection. Operator subsystems enforce domain policy
/// before reading or writing records; the workspace protocol does not expose it.
pub struct Storage(Connection);

impl Storage {
    /// Open a private database below an existing, trusted Harmony home.
    pub fn open(harmony_home: &Path) -> Result<Self> {
        let paths = StoragePaths::resolve(harmony_home)?;
        let filename = location::database(&paths, true)?;
        let connection = Connection::open(&filename)?;
        connection.execute(c"PRAGMA trusted_schema = OFF")?;
        connection.transaction(|| {
            let identity = connection.number(c"PRAGMA application_id")?;
            let version = connection.number(c"PRAGMA user_version")?;
            match (identity, version) {
                (APPLICATION_ID, SCHEMA_VERSION) => validate_schema(&connection),
                (0, 0) if connection.number(c"SELECT count(*) FROM sqlite_schema")? == 0 => {
                    connection.execute(RECORDS)?;
                    connection.execute(c"PRAGMA application_id = 0x4841524d")?;
                    connection.execute(c"PRAGMA user_version = 1")
                }
                _ => Err(Error::InvalidDatabase),
            }
        })?;
        connection.execute(c"PRAGMA secure_delete = ON")?;
        Ok(Self(connection))
    }

    /// Open an existing database without creating it, acquiring a writer reservation,
    /// or migrating an uninitialized schema. No database means `None`.
    pub fn open_existing(harmony_home: &Path, read_only: bool) -> Result<Option<Self>> {
        let paths = StoragePaths::resolve(harmony_home)?;
        let filename = match location::database(&paths, false) {
            Ok(filename) => filename,
            Err(Error::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(None);
            }
            Err(error) => return Err(error),
        };
        let connection = if read_only {
            Connection::read_only(&filename)?
        } else {
            Connection::open(&filename)?
        };
        connection.execute(c"PRAGMA trusted_schema = OFF")?;
        connection.read_transaction(|| {
            if connection.number(c"PRAGMA application_id")? != APPLICATION_ID
                || connection.number(c"PRAGMA user_version")? != SCHEMA_VERSION
            {
                return Err(Error::InvalidDatabase);
            }
            validate_schema(&connection)
        })?;
        if !read_only {
            connection.execute(c"PRAGMA secure_delete = ON")?;
        }
        Ok(Some(Self(connection)))
    }

    pub fn memory(&self) -> Records<'_> {
        Records {
            connection: &self.0,
            domain: "memory",
            project: "",
        }
    }

    /// The caller must authenticate the project before selecting its stable key.
    pub fn knowledge<'a>(&'a self, project: &'a Key) -> Records<'a> {
        Records {
            connection: &self.0,
            domain: "knowledge",
            project: project.as_str(),
        }
    }
}

fn validate_schema(connection: &Connection) -> Result<()> {
    // v1 owns the entire schema. The WITHOUT ROWID primary key adds no
    // separate sqlite_schema row; all other objects are unexpected.
    let mut statement = connection.statement(
        c"SELECT sql FROM main.sqlite_schema
          WHERE type = 'table' AND name = 'records' AND tbl_name = 'records'
            AND (SELECT count(*) FROM main.sqlite_schema) = 1",
        &[],
    )?;
    let sql = RECORDS.to_bytes();
    let stored = statement.step()?.ok_or(Error::InvalidDatabase)?;
    if stored.text(0, sql.len())?.as_bytes() != sql {
        return Err(Error::InvalidDatabase);
    }
    Ok(())
}

/// A scoped handle with no SQL, alternate database paths, or cross-scope queries.
pub struct Records<'a> {
    connection: &'a Connection,
    domain: &'static str,
    project: &'a str,
}

impl Records<'_> {
    pub fn get(&self, key: &Key) -> Result<Option<Record>> {
        let params = [
            Param::Text(self.domain),
            Param::Text(self.project),
            Param::Text(key.as_str()),
        ];
        let mut statement = self.connection.statement(
            c"SELECT value, revision FROM records
            WHERE domain=?1 AND project=?2 AND key=?3",
            &params,
        )?;
        statement
            .step()?
            .map(|row| {
                Ok(Record {
                    value: row.text(0, MAX_VALUE_BYTES)?,
                    revision: Revision::parse(&row.text(1, 32)?)?,
                })
            })
            .transpose()
    }

    /// List only keys and revisions. Pass the last key back as the exclusive cursor.
    pub fn list(&self, after: Option<&Key>, limit: usize) -> Result<Vec<IndexEntry>> {
        if !(1..=MAX_PAGE_SIZE).contains(&limit) {
            return Err(Error::Limit);
        }
        let params = [
            Param::Text(self.domain),
            Param::Text(self.project),
            Param::Text(after.map_or("", Key::as_str)),
            Param::Number(i64::try_from(limit).map_err(|_| Error::Limit)?),
        ];
        let mut statement = self.connection.statement(
            c"SELECT key, revision FROM records
            WHERE domain=?1 AND project=?2 AND key>?3 ORDER BY key LIMIT ?4",
            &params,
        )?;
        let mut page = Vec::with_capacity(limit);
        while let Some(row) = statement.step()? {
            page.push(IndexEntry {
                key: Key::parse(&row.text(0, MAX_KEY_BYTES)?)?,
                revision: Revision::parse(&row.text(1, 32)?)?,
            });
        }
        Ok(page)
    }

    /// Create only when absent, or replace only the specified revision.
    pub fn put(&self, key: &Key, value: &str, expected: Option<&Revision>) -> Result<Revision> {
        if value.len() > MAX_VALUE_BYTES {
            return Err(Error::Limit);
        }
        let base = [
            Param::Text(self.domain),
            Param::Text(self.project),
            Param::Text(key.as_str()),
            Param::Text(value),
        ];
        if let Some(expected) = expected {
            let [domain, project, key, value] = base;
            let params = [domain, project, key, value, Param::Text(expected.as_str())];
            self.write(
                c"UPDATE records SET value=?4, revision=lower(hex(randomblob(16)))
                WHERE domain=?1 AND project=?2 AND key=?3 AND revision=?5 RETURNING revision",
                &params,
            )
        } else {
            self.write(
                c"INSERT INTO records (domain, project, key, value, revision)
                VALUES (?1, ?2, ?3, ?4, lower(hex(randomblob(16))))
                ON CONFLICT (domain, project, key) DO NOTHING RETURNING revision",
                &base,
            )
        }
    }

    /// Store a value derived from the exact revision SQLite will publish. The
    /// callback runs before writing; expected-revision checks still govern the write.
    pub fn put_bound(
        &self,
        key: &Key,
        expected: Option<&Revision>,
        build: impl FnOnce(&Revision) -> Result<String>,
    ) -> Result<Revision> {
        let mut statement = self
            .connection
            .statement(c"SELECT lower(hex(randomblob(16)))", &[])?;
        let revision = Revision::parse(
            &statement
                .step()?
                .ok_or(Error::InvalidDatabase)?
                .text(0, 32)?,
        )?;
        drop(statement);
        let value = build(&revision)?;
        if value.len() > MAX_VALUE_BYTES {
            return Err(Error::Limit);
        }
        let base = [
            Param::Text(self.domain),
            Param::Text(self.project),
            Param::Text(key.as_str()),
            Param::Text(&value),
            Param::Text(revision.as_str()),
        ];
        if let Some(expected) = expected {
            let [domain, project, key, value, revision] = base;
            self.write(
                c"UPDATE records SET value=?4, revision=?5
                WHERE domain=?1 AND project=?2 AND key=?3 AND revision=?6 RETURNING revision",
                &[
                    domain,
                    project,
                    key,
                    value,
                    revision,
                    Param::Text(expected.as_str()),
                ],
            )
        } else {
            self.write(
                c"INSERT INTO records (domain, project, key, value, revision)
                VALUES (?1, ?2, ?3, ?4, ?5)
                ON CONFLICT (domain, project, key) DO NOTHING RETURNING revision",
                &base,
            )
        }
    }

    /// Keep related scoped record changes atomic. A returned error rolls back all writes.
    pub fn atomic<T>(&self, run: impl FnOnce() -> Result<T>) -> Result<T> {
        self.connection.transaction(run)
    }

    /// Read related records from a single consistent snapshot without reserving a writer lock.
    pub fn snapshot<T>(&self, run: impl FnOnce() -> Result<T>) -> Result<T> {
        self.connection.read_transaction(run)
    }

    pub fn remove(&self, key: &Key, expected: &Revision) -> Result<()> {
        let params = [
            Param::Text(self.domain),
            Param::Text(self.project),
            Param::Text(key.as_str()),
            Param::Text(expected.as_str()),
        ];
        self.write(
            c"DELETE FROM records WHERE domain=?1 AND project=?2 AND key=?3 AND revision=?4
            RETURNING revision",
            &params,
        )
        .map(|_| ())
    }

    fn write(&self, sql: &std::ffi::CStr, params: &[Param<'_>]) -> Result<Revision> {
        let mut statement = self.connection.statement(sql, params)?;
        let revision = Revision::parse(&statement.step()?.ok_or(Error::Conflict)?.text(0, 32)?)?;
        if statement.step()?.is_some() {
            return Err(Error::InvalidDatabase);
        }
        Ok(revision)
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
        drop(Storage::open(home.path()).unwrap());
        let paths = StoragePaths::resolve(home.path()).unwrap();
        let filename = location::database(&paths, false).unwrap();
        let db = Connection::open(&filename).unwrap();
        db.execute(c"CREATE TABLE obsolete (value TEXT)").unwrap();
        drop(db);
        let before = std::fs::read(paths.state_database()).unwrap();
        assert!(matches!(
            Storage::open(home.path()),
            Err(Error::InvalidDatabase)
        ));
        assert_eq!(std::fs::read(paths.state_database()).unwrap(), before);

        let db = Connection::open(&filename).unwrap();
        db.execute(c"DROP TABLE obsolete").unwrap();
        db.execute(c"DROP TABLE records").unwrap();
        db.execute(c"CREATE TABLE records (value TEXT)").unwrap();
        drop(db);
        assert!(matches!(
            Storage::open(home.path()),
            Err(Error::InvalidDatabase)
        ));
    }
}
