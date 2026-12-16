//! Private operator storage for project preferences, never the global Memory or Knowledge file.
use std::{io::ErrorKind, path::Path};

use crate::{
    Error, Records, Result, StoragePaths,
    engine::{
        schema::{Migration, Schema, open_database, validate_schema},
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
    migration: Some(Migration { upgrade, validate }),
    set_id: c"PRAGMA application_id = 0x4841504d",
};

const PROJECT_PREFERENCES_DDL: &std::ffi::CStr = c"CREATE TABLE records (
        domain TEXT NOT NULL CHECK (domain = 'project_memory'),
        project TEXT NOT NULL CHECK (length(project) = 64 AND project NOT GLOB '*[^0-9a-f]*'),
        key TEXT NOT NULL CHECK (key IN ('sealed-test-scope', 'sealed-review-order', 'sealed-reference-order')),
        value TEXT NOT NULL CHECK (length(CAST(value AS BLOB)) <= 256),
        revision TEXT NOT NULL CHECK (length(revision) = 32),
        PRIMARY KEY (domain, project, key)
    ) STRICT, WITHOUT ROWID";

fn upgrade(connection: &Connection) -> Result<()> {
    // open_database validates the exact legacy schema and holds its writer
    // lock. Copy stored facts and revisions without decoding or resealing.
    connection.execute(c"ALTER TABLE records RENAME TO legacy_records")?;
    connection.execute(PROJECT_PREFERENCES_DDL)?;
    connection.execute(
        c"INSERT INTO records SELECT domain, project, key, value, revision FROM legacy_records",
    )?;
    connection.execute(c"DROP TABLE legacy_records")
}

fn validate(connection: &Connection) -> Result<()> {
    validate_schema(connection, PROJECT_PREFERENCES_DDL)
}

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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Key, engine::sqlite::Param};
    use std::{ffi::CString, fs, os::unix::ffi::OsStrExt, time::SystemTime};

    #[test]
    fn project_preferences_upgrade_preserves_legacy_bytes_and_revision() {
        let temp = std::env::temp_dir().join(format!(
            "harmony-project-memory-migration-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&temp).unwrap();
        fs::File::create(temp.join("fixture.sqlite3")).unwrap();
        let file = CString::new(temp.join("fixture.sqlite3").as_os_str().as_bytes()).unwrap();
        let legacy = Connection::open(&file).unwrap();
        legacy.execute(c"PRAGMA secure_delete = OFF").unwrap();
        legacy.execute(SCHEMA.ddl).unwrap();
        legacy.execute(SCHEMA.set_id).unwrap();
        legacy.execute(c"PRAGMA user_version = 1").unwrap();
        let project = "a".repeat(64);
        let revision = "b".repeat(32);
        let marker = "legacy-project-memory-synthetic-marker";
        legacy
            .statement(
                c"INSERT INTO records VALUES ('project_memory', ?1, 'sealed-test-scope', ?2, ?3)",
                &[
                    Param::Text(&project),
                    Param::Text(marker),
                    Param::Text(&revision),
                ],
            )
            .unwrap()
            .step()
            .unwrap();
        drop(legacy);
        let old = open_database(&file, &SCHEMA, false, true).unwrap();
        assert_eq!(old.number(c"PRAGMA user_version").unwrap(), 1);
        drop(old);
        let store = ProjectMemoryStore(open_database(&file, &SCHEMA, false, false).unwrap());
        let records = store.preferences(&project).unwrap();
        let stored = records
            .get(&Key::parse("sealed-test-scope").unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(stored.value, marker);
        assert_eq!(stored.revision.as_str(), revision);
        assert!(
            records
                .put(&Key::parse("sealed-review-order").unwrap(), "fixture", None)
                .is_ok()
        );
        assert!(
            records
                .put(&Key::parse("sealed-language").unwrap(), "fixture", None)
                .is_err()
        );
        assert_eq!(store.0.number(c"PRAGMA user_version").unwrap(), 2);
        records
            .remove(&Key::parse("sealed-test-scope").unwrap(), &stored.revision)
            .unwrap();
        drop(store);
        let bytes = fs::read(temp.join("fixture.sqlite3")).unwrap();
        assert!(
            !bytes
                .windows(marker.len())
                .any(|window| window == marker.as_bytes()),
            "forget must not leave a copy from the dropped legacy table in the database"
        );
        fs::remove_dir_all(temp).unwrap();
    }
}
