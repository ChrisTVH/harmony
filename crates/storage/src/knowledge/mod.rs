//! Project-scoped Knowledge database, separated from operator Memory.
mod location;
mod search;
use crate::{
    Error, IndexEntry, Key, Records, Result, Revision, SearchHit, SearchQuery,
    engine::{
        schema::{Schema, open_database},
        sqlite::{Connection, Param},
    },
};
use location::project_database;
use std::path::Path;
const LIMIT: usize = 1_250_000;
const SCHEMA: Schema = Schema {
    id: 0x484b4e57, // HKNW
    setup: Some(search::create),
    validate: Some(validate),
    set_id: c"PRAGMA application_id = 0x484b4e57",
    ddl: c"CREATE TABLE records (
        id INTEGER PRIMARY KEY,
        archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0,1)),
        domain TEXT NOT NULL, project TEXT NOT NULL, key TEXT NOT NULL,
        value TEXT NOT NULL, revision TEXT NOT NULL,
        CHECK (domain = 'knowledge' AND project = ''),
        CHECK (length(key) BETWEEN 1 AND 64),
        CHECK (length(CAST(value AS BLOB)) <= 1250000),
        CHECK (length(revision) = 32),
        UNIQUE (domain, project, key)
    ) STRICT",
};

fn validate(db: &Connection) -> Result<()> {
    search::validate(db, SCHEMA.ddl)
}

/// The caller must resolve and authenticate the project root from its
/// launcher or session, never from tool arguments.
pub struct ProjectKnowledge(Connection);

impl ProjectKnowledge {
    pub fn open(root: &Path) -> Result<Self> {
        search::verify()?;
        let file = project_database(root, true)?.ok_or(Error::UnsafeLocation)?;
        Self::connect(&file, true, false)
    }

    pub fn open_existing(root: &Path, read_only: bool) -> Result<Option<Self>> {
        project_database(root, false)?
            .map(|file| Self::connect(&file, false, read_only))
            .transpose()
    }

    fn connect(file: &std::ffi::CStr, create: bool, read_only: bool) -> Result<Self> {
        search::verify()?;
        let db = open_database(file, &SCHEMA, create, read_only)?;
        if !read_only {
            search::attach_writer(&db)?;
        }
        Ok(Self(db))
    }

    pub fn search(&self, query: &SearchQuery) -> Result<Vec<SearchHit>> {
        search::find(&self.0, query)
    }

    pub fn list_active(&self, after: Option<&Key>, limit: usize) -> Result<Vec<IndexEntry>> {
        self.records().list_with(
            after,
            limit,
            c"SELECT key,revision FROM records
            WHERE domain=?1 AND project=?2 AND key>?3 AND archived=0 ORDER BY key LIMIT ?4",
        )
    }

    pub fn active_count(&self, prefix: &Key) -> Result<usize> {
        let params = [Param::Text(prefix.as_str())];
        let mut stmt = self.0.statement(
            c"SELECT count(*) FROM records
            WHERE archived=0 AND substr(key,1,length(?1))=?1",
            &params,
        )?;
        let count = stmt.step()?.ok_or(Error::InvalidDatabase)?.number(0);
        usize::try_from(count).map_err(|_| Error::InvalidDatabase)
    }

    /// Archive only the expected active revision; can join a caller's transaction.
    pub fn archive(&self, key: &Key, expected: &Revision) -> Result<Revision> {
        self.set_archived(key, expected, true)
    }

    /// Restore only if the reviewed archived revision still exists and the
    /// record's active family has room. Hold the writer lock across both checks.
    pub fn restore(
        &self,
        key: &Key,
        expected: &Revision,
        family: &Key,
        limit: usize,
    ) -> Result<Revision> {
        // Only the trusted domain supplies the family and quota. An unrelated
        // key or a partial family name cannot satisfy the check.
        let (kind, slug) = key.as_str().split_once('-').ok_or(Error::InvalidKey)?;
        if slug.is_empty() || family.as_str().strip_suffix('-') != Some(kind) {
            return Err(Error::InvalidKey);
        }
        self.0.transaction(|| {
            let params = [Param::Text(key.as_str()), Param::Text(expected.as_str())];
            self.0
                .statement(
                    c"SELECT 1 FROM records WHERE key=?1 AND revision=?2 AND archived=1",
                    &params,
                )?
                .step()?
                .ok_or(Error::Conflict)?;
            if self.active_count(family)? >= limit {
                return Err(Error::Limit);
            }
            self.set_archived(key, expected, false)
        })
    }

    fn set_archived(&self, key: &Key, expected: &Revision, archived: bool) -> Result<Revision> {
        let params = [
            Param::Text(key.as_str()),
            Param::Text(expected.as_str()),
            Param::Number(i64::from(archived)),
        ];
        self.records().write(
            c"UPDATE records SET archived=?3, revision=lower(hex(randomblob(16)))
            WHERE key=?1 AND revision=?2 AND archived<>?3 RETURNING revision",
            &params,
        )
    }

    /// Called by the trusted cleanup transaction, not a model-facing operation.
    pub fn optimize_search(&self) -> Result<()> {
        self.0
            .execute(c"INSERT INTO knowledge_fts(knowledge_fts) VALUES('optimize')")
    }

    /// Explicit operator repair. The active-content view is the source of truth.
    pub fn rebuild_search(&self) -> Result<()> {
        self.0.transaction(|| {
            search::secure_delete(&self.0)?;
            self.0
                .execute(c"INSERT INTO knowledge_fts(knowledge_fts) VALUES('rebuild')")
        })
    }

    pub fn records(&self) -> Records<'_> {
        Records {
            connection: &self.0,
            domain: "knowledge",
            project: "",
            value_limit: LIMIT,
        }
    }
}
