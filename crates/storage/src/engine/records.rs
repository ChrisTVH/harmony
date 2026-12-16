//! Shared scoped records and compare-and-set operations.
use super::sqlite::{Connection, Param};
use crate::{Error, Result};
pub const MAX_KEY_BYTES: usize = 64;
pub const MAX_VALUE_BYTES: usize = 8 * 1024;
pub const MAX_PAGE_SIZE: usize = 64;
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

/// A scoped handle with no SQL, alternate database paths, or cross-scope queries.
pub struct Records<'a> {
    pub(crate) connection: &'a Connection,
    pub(crate) domain: &'static str,
    pub(crate) project: &'a str,
    pub(crate) value_limit: usize,
}

impl Records<'_> {
    pub fn get(&self, key: &Key) -> Result<Option<Record>> {
        self.get_with(
            key,
            c"SELECT value, revision FROM records
            WHERE domain=?1 AND project=?2 AND key=?3",
        )
    }

    pub(crate) fn get_with(&self, key: &Key, sql: &std::ffi::CStr) -> Result<Option<Record>> {
        let params = [
            Param::Text(self.domain),
            Param::Text(self.project),
            Param::Text(key.as_str()),
        ];
        let mut statement = self.connection.statement(sql, &params)?;
        statement
            .step()?
            .map(|row| {
                Ok(Record {
                    value: row.text(0, self.value_limit)?,
                    revision: Revision::parse(&row.text(1, 32)?)?,
                })
            })
            .transpose()
    }

    /// List only keys and revisions. Pass the last key back as the exclusive cursor.
    pub fn list(&self, after: Option<&Key>, limit: usize) -> Result<Vec<IndexEntry>> {
        self.list_with(
            after,
            limit,
            c"SELECT key, revision FROM records
            WHERE domain=?1 AND project=?2 AND key>?3 ORDER BY key LIMIT ?4",
        )
    }

    pub(crate) fn list_with(
        &self,
        after: Option<&Key>,
        limit: usize,
        sql: &std::ffi::CStr,
    ) -> Result<Vec<IndexEntry>> {
        self.list_filtered_with(after, limit, None, sql)
    }

    pub(crate) fn list_filtered_with(
        &self,
        after: Option<&Key>,
        limit: usize,
        family: Option<&Key>,
        sql: &std::ffi::CStr,
    ) -> Result<Vec<IndexEntry>> {
        if !(1..=MAX_PAGE_SIZE).contains(&limit) {
            return Err(Error::Limit);
        }
        let params = [
            Param::Text(self.domain),
            Param::Text(self.project),
            Param::Text(after.map_or("", Key::as_str)),
            Param::Number(i64::try_from(limit).map_err(|_| Error::Limit)?),
            Param::Text(family.map_or("", Key::as_str)),
        ];
        let mut statement = self.connection.statement(
            sql,
            if family.is_some() {
                &params
            } else {
                &params[..4]
            },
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
        if value.len() > self.value_limit {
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
        if value.len() > self.value_limit {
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

    pub(crate) fn write(&self, sql: &std::ffi::CStr, params: &[Param<'_>]) -> Result<Revision> {
        let mut statement = self.connection.statement(sql, params)?;
        let revision = Revision::parse(&statement.step()?.ok_or(Error::Conflict)?.text(0, 32)?)?;
        if statement.step()?.is_some() {
            return Err(Error::InvalidDatabase);
        }
        Ok(revision)
    }
}
