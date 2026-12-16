//! SQLite initialization and validation for fixed Harmony schemas.
use super::sqlite::Connection;
use crate::{Error, Result};
const SCHEMA_VERSION: i64 = 1;
pub(crate) struct Migration {
    pub(crate) upgrade: fn(&Connection) -> Result<()>,
    pub(crate) validate: fn(&Connection) -> Result<()>,
}

pub(crate) struct Schema {
    pub(crate) id: i64,
    pub(crate) ddl: &'static std::ffi::CStr,
    pub(crate) setup: Option<fn(&Connection) -> Result<()>>,
    pub(crate) validate: Option<fn(&Connection) -> Result<()>>,
    pub(crate) migration: Option<Migration>,
    pub(crate) set_id: &'static std::ffi::CStr,
}

pub(crate) fn open_database(
    file: &std::ffi::CStr,
    schema: &Schema,
    create: bool,
    read_only: bool,
) -> Result<Connection> {
    let connection = if read_only {
        Connection::read_only(file)?
    } else {
        Connection::open(file)?
    };
    connection.execute(c"PRAGMA trusted_schema = OFF")?;
    // An upgrade can drop an old table containing private records. Enable
    // secure deletion before any schema transaction, not only normal writes.
    if !read_only {
        connection.execute(c"PRAGMA secure_delete = ON")?;
    }
    let legacy = || match schema.validate {
        Some(validate) => validate(&connection),
        None => validate_schema(&connection, schema.ddl),
    };
    let upgrade = |migration: &Migration| {
        (migration.upgrade)(&connection)?;
        (migration.validate)(&connection)?;
        connection.execute(c"PRAGMA user_version = 2")
    };
    let verify = |write_locked| {
        let identity = connection.number(c"PRAGMA application_id")?;
        let version = connection.number(c"PRAGMA user_version")?;
        match (identity, version) {
            (id, SCHEMA_VERSION) if id == schema.id => {
                legacy()?;
                match &schema.migration {
                    Some(migration) if write_locked => upgrade(migration),
                    _ => Ok(()),
                }
            }
            (id, 2) if id == schema.id => {
                let migration = schema.migration.as_ref().ok_or(Error::InvalidDatabase)?;
                (migration.validate)(&connection)
            }
            (0, 0) if create && connection.number(c"SELECT count(*) FROM sqlite_schema")? == 0 => {
                connection.execute(schema.ddl)?;
                if let Some(setup) = schema.setup {
                    setup(&connection)?;
                }
                connection.execute(schema.set_id)?;
                match &schema.migration {
                    Some(migration) => upgrade(migration),
                    None => connection.execute(c"PRAGMA user_version = 1"),
                }
            }
            _ => Err(Error::InvalidDatabase),
        }
    };
    // A writable legacy database upgrades under the writer lock. Read-only
    // callers continue to understand the old layout without changing it.
    if create
        || (!read_only
            && schema.migration.is_some()
            && connection.number(c"PRAGMA user_version")? == SCHEMA_VERSION)
    {
        connection.transaction(|| verify(true))?;
    } else {
        connection.read_transaction(|| verify(false))?;
    }
    Ok(connection)
}

pub(crate) fn validate_schema(connection: &Connection, ddl: &std::ffi::CStr) -> Result<()> {
    // This layout owns the entire schema. The WITHOUT ROWID primary key adds no
    // separate sqlite_schema row; all other objects are unexpected.
    let mut statement = connection.statement(
        c"SELECT sql FROM main.sqlite_schema
          WHERE type = 'table' AND name = 'records' AND tbl_name = 'records'
            AND (SELECT count(*) FROM main.sqlite_schema) = 1",
        &[],
    )?;
    let sql = ddl.to_bytes();
    let stored = statement.step()?.ok_or(Error::InvalidDatabase)?;
    if stored.text(0, sql.len())?.as_bytes() != sql {
        return Err(Error::InvalidDatabase);
    }
    Ok(())
}
