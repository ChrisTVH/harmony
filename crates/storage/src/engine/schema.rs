//! SQLite initialization and validation for fixed Harmony schemas.
use super::sqlite::Connection;
use crate::{Error, Result};
const SCHEMA_VERSION: i64 = 1;
pub(crate) struct Schema {
    pub(crate) id: i64,
    pub(crate) ddl: &'static std::ffi::CStr,
    pub(crate) setup: Option<fn(&Connection) -> Result<()>>,
    pub(crate) validate: Option<fn(&Connection) -> Result<()>>,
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
    let verify = || {
        let identity = connection.number(c"PRAGMA application_id")?;
        let version = connection.number(c"PRAGMA user_version")?;
        match (identity, version) {
            (id, SCHEMA_VERSION) if id == schema.id => match schema.validate {
                Some(validate) => validate(&connection),
                None => validate_schema(&connection, schema),
            },
            (0, 0) if create && connection.number(c"SELECT count(*) FROM sqlite_schema")? == 0 => {
                connection.execute(schema.ddl)?;
                if let Some(setup) = schema.setup {
                    setup(&connection)?;
                }
                connection.execute(schema.set_id)?;
                connection.execute(c"PRAGMA user_version = 1")
            }
            _ => Err(Error::InvalidDatabase),
        }
    };
    if create {
        connection.transaction(verify)?;
    } else {
        connection.read_transaction(verify)?;
    }
    if !read_only {
        connection.execute(c"PRAGMA secure_delete = ON")?;
    }
    Ok(connection)
}

fn validate_schema(connection: &Connection, schema: &Schema) -> Result<()> {
    // v1 owns the entire schema. The WITHOUT ROWID primary key adds no
    // separate sqlite_schema row; all other objects are unexpected.
    let mut statement = connection.statement(
        c"SELECT sql FROM main.sqlite_schema
          WHERE type = 'table' AND name = 'records' AND tbl_name = 'records'
            AND (SELECT count(*) FROM main.sqlite_schema) = 1",
        &[],
    )?;
    let sql = schema.ddl.to_bytes();
    let stored = statement.step()?.ok_or(Error::InvalidDatabase)?;
    if stored.text(0, sql.len())?.as_bytes() != sql {
        return Err(Error::InvalidDatabase);
    }
    Ok(())
}
