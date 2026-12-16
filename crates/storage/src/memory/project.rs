//! Private operator storage for project preferences, never the global Memory or Knowledge file.
use std::{io::ErrorKind, path::Path};

use crate::{
    Error, Records, Result, StoragePaths,
    engine::{
        schema::{Schema, open_database},
        sqlite::Connection,
    },
};

use super::location;

const SCHEMA: Schema = Schema {
    id: 0x4841504d, // HAPM
    setup: None,
    validate: None,
    ddl: c"CREATE TABLE records (
        domain TEXT NOT NULL CHECK (domain = 'project_memory'),
        project TEXT NOT NULL CHECK (length(project) = 64 AND project NOT GLOB '*[^0-9a-f]*'),
        key TEXT NOT NULL CHECK (key = 'sealed-test-scope'),
        value TEXT NOT NULL CHECK (length(CAST(value AS BLOB)) <= 256),
        revision TEXT NOT NULL CHECK (length(revision) = 32),
        PRIMARY KEY (domain, project, key)
    ) STRICT, WITHOUT ROWID",
    migration: None,
    set_id: c"PRAGMA application_id = 0x4841504d",
};

pub struct ProjectMemoryStore(Connection);

impl ProjectMemoryStore {
    pub fn open(harmony_home: &Path, create: bool, read_only: bool) -> Result<Option<Self>> {
        let paths = StoragePaths::resolve(harmony_home)?;
        let file = match location::database(&paths, create, location::File::Project) {
            Ok(file) => file,
            Err(Error::Io(error)) if !create && error.kind() == ErrorKind::NotFound => {
                return Ok(None);
            }
            Err(error) => return Err(error),
        };
        open_database(&file, &SCHEMA, create, read_only)
            .map(Self)
            .map(Some)
    }

    pub fn validate_project(project: &str) -> Result<()> {
        if project.len() != 64
            || !project
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        {
            return Err(Error::InvalidKey);
        }
        Ok(())
    }

    pub fn preferences<'a>(&'a self, project: &'a str) -> Result<Records<'a>> {
        Self::validate_project(project)?;
        Ok(Records {
            connection: &self.0,
            domain: "project_memory",
            project,
            value_limit: 256,
        })
    }
}
