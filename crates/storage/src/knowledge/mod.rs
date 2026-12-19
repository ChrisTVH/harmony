//! Project-scoped Knowledge database, separated from operator Memory.
mod archive;
mod location;
mod overview;
mod search;
pub use archive::{ActiveArchiveHeader, ArchivedDetails, ArchivedEntry, LifecycleFact};

use crate::{
    Error, IndexEntry, Key, Record, Records, Result, Revision, SearchHit, SearchQuery,
    engine::{
        schema::{Migration, Schema, open_database},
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
    migration: Some(Migration {
        upgrade: archive::upgrade,
        validate: archive::validate,
    }),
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
    search::validate(db, SCHEMA.ddl, None)
}

pub struct LinkedTask {
    pub key: Key,
    pub revision: Revision,
    pub state: String,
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

    /// Physical identity for an existing database once the project location
    /// has passed the same private-path checks as a normal open.
    pub fn existing_identity(root: &Path) -> Result<Option<(u64, u64)>> {
        use std::{
            ffi::OsStr,
            fs,
            os::unix::{ffi::OsStrExt, fs::MetadataExt},
        };
        let Some(file) = project_database(root, false)? else {
            return Ok(None);
        };
        let info = fs::symlink_metadata(Path::new(OsStr::from_bytes(file.as_bytes())))?;
        if !info.is_file() {
            return Err(Error::UnsafeLocation);
        }
        Ok(Some((info.dev(), info.ino())))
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
        search::find(&self.0, query, None)
    }

    /// Limit FTS results to the authorized active keys from the current snapshot.
    pub fn search_visible(&self, query: &SearchQuery, allowed: &[Key]) -> Result<Vec<SearchHit>> {
        if allowed.len() > 1200 {
            return Err(Error::Limit);
        }
        search::find(&self.0, query, Some(allowed))
    }

    pub fn list_active(&self, after: Option<&Key>, limit: usize) -> Result<Vec<IndexEntry>> {
        self.records().list_with(
            after,
            limit,
            c"SELECT key,revision FROM records
            WHERE domain=?1 AND project=?2 AND key>?3 AND archived=0
              AND key NOT GLOB 'planbase-*' ORDER BY key LIMIT ?4",
        )
    }

    pub fn get_active(&self, key: &Key) -> Result<Option<Record>> {
        self.records().get_with(
            key,
            c"SELECT value,revision FROM records
            WHERE domain=?1 AND project=?2 AND key=?3 AND archived=0",
        )
    }

    /// Read a sorted, already-authorized note page inside its original snapshot.
    /// Project one note at a time rather than retaining a whole page of bodies.
    pub fn map_active_notes<T>(
        &self,
        page: &[IndexEntry],
        mut project: impl FnMut(&Key, Record) -> Result<T>,
    ) -> Result<Vec<T>> {
        if page.len() > 32 {
            return Err(Error::Limit);
        }
        if page
            .iter()
            .any(|row| !row.key.as_str().starts_with("note-"))
        {
            return Err(Error::InvalidKey);
        }
        if page.is_empty() {
            return Ok(Vec::new());
        }
        if let [row] = page {
            let note = self.get_active(&row.key)?.ok_or(Error::InvalidDatabase)?;
            if note.revision != row.revision {
                return Err(Error::InvalidDatabase);
            }
            return Ok(vec![project(&row.key, note)?]);
        }
        // Key's closed ASCII grammar excludes JSON delimiters.
        let keys = page
            .iter()
            .map(|row| format!("\"{}\"", row.key.as_str()))
            .collect::<Vec<_>>()
            .join(",");
        let keys = format!("[{keys}]");
        let params = [Param::Text(&keys)];
        let mut stmt = self.0.statement(
            c"SELECT key,value,revision FROM records WHERE domain='knowledge' AND project='' AND archived=0
                AND key IN (SELECT value FROM json_each(?1)) ORDER BY key",
            &params,
        )?;
        let mut projected = Vec::with_capacity(page.len());
        for expected in page {
            let row = stmt.step()?.ok_or(Error::InvalidDatabase)?;
            if row.text(0, 64)? != expected.key.as_str()
                || row.text(2, 32)? != expected.revision.as_str()
            {
                return Err(Error::InvalidDatabase);
            }
            projected.push(project(
                &expected.key,
                Record {
                    revision: expected.revision.clone(),
                    value: row.text(1, LIMIT)?,
                },
            )?);
        }
        Ok(projected)
    }

    /// Check bounded active revisions, without opening any record bodies.
    /// For a guarded write, call this on the connection inside the same atomic transaction.
    pub fn verify_active_revisions(&self, guards: &[(Key, Revision)]) -> Result<()> {
        if guards.len() > 8 {
            return Err(Error::Limit);
        }
        for (key, expected) in guards {
            let params = [Param::Text(key.as_str())];
            let mut stmt = self.0.statement(
                c"SELECT revision FROM records WHERE domain='knowledge' AND project='' AND key=?1 AND archived=0",
                &params,
            )?;
            let Some(row) = stmt.step()? else {
                return Err(Error::EvidenceStale);
            };
            if row.text(0, 32)? != expected.as_str() {
                return Err(Error::EvidenceStale);
            }
        }
        Ok(())
    }

    // '{' follows every valid Key byte in SQLite BINARY order; both bounds
    // therefore use the (domain, project, key) index for an exact prefix.
    /// Scope a bounded page before applying its limit; never scan other families.
    pub fn list_active_family(
        &self,
        family: &Key,
        after: Option<&Key>,
        limit: usize,
    ) -> Result<Vec<IndexEntry>> {
        self.records().list_filtered_with(
            after,
            limit,
            Some(family),
            c"SELECT key,revision FROM records
            WHERE domain=?1 AND project=?2 AND key>?3 AND archived=0
              AND key>=?5 AND key<(?5 || '{')
            ORDER BY key LIMIT ?4",
        )
    }

    /// Count only visible keys towards a page. The caller holds a read snapshot.
    pub fn list_visible_family(
        &self,
        family: &Key,
        after: Option<&Key>,
        limit: usize,
        mut visible: impl FnMut(&Key) -> Result<bool>,
    ) -> Result<Vec<IndexEntry>> {
        if !(1..=64).contains(&limit) {
            return Err(Error::Limit);
        }
        let mut cursor = after.cloned();
        let mut page = Vec::new();
        loop {
            let rows = self.list_active_family(family, cursor.as_ref(), 64)?;
            let complete = rows.len() < 64;
            cursor = rows.last().map(|row| row.key.clone());
            for row in rows {
                if visible(&row.key)? {
                    page.push(row);
                    if page.len() == limit {
                        return Ok(page);
                    }
                }
            }
            if complete {
                return Ok(page);
            }
        }
    }

    /// Identify references even from archived tasks, which may be restored.
    pub fn has_linked_plan_tasks(&self, slug: &str) -> Result<bool> {
        self.validate_task_links()?;
        let params = [Param::Text(slug)];
        let mut stmt = self.0.statement(
            c"SELECT 1 FROM records WHERE key GLOB 'task-*' AND json_extract(value,'$.content.plan')=?1 LIMIT 1",
            &params,
        )?;
        Ok(stmt.step()?.is_some())
    }

    /// Fetch only the bounded title and the parent plan used for visibility checks.
    pub fn active_handoff_header(&self, key: &Key) -> Result<Option<Record>> {
        if !["note-", "task-", "plan-"]
            .iter()
            .any(|prefix| key.as_str().starts_with(prefix))
        {
            return Err(Error::InvalidKey);
        }
        self.records().get_with(
            key,
            c"SELECT json_object('title',substr(json_extract(value,'$.content.title'),1,96),
                'plan',CASE WHEN key GLOB 'task-*' THEN json_extract(value,'$.content.plan') END),revision
            FROM records WHERE domain=?1 AND project=?2 AND key=?3 AND archived=0",
        )
    }

    /// Read plan metadata without materializing the Markdown body in the caller.
    pub fn active_plan_header(&self, key: &Key) -> Result<Option<Record>> {
        if !key.as_str().starts_with("plan-") {
            return Err(Error::InvalidKey);
        }
        self.records().get_with(
            key,
            c"SELECT json_object('title', json_extract(value,'$.content.title'),
                'updated_utc', json_extract(value,'$.updated_utc'),
                'native', json_extract(value,'$.native')), revision
            FROM records WHERE domain=?1 AND project=?2 AND key=?3 AND archived=0",
        )
    }

    /// The approved document remains separate from the editable and archivable head.
    pub fn approved_plan_baseline_revision(&self, slug: &str) -> Result<Option<Revision>> {
        let key = Key::parse(&format!("planbase-{slug}"))?;
        let params = [Param::Text(key.as_str())];
        let mut statement = self.0.statement(
            c"SELECT json_extract(value,'$.revision') FROM records
            WHERE key=?1 AND archived=0 AND json_valid(value)",
            &params,
        )?;
        statement
            .step()?
            .map(|row| Revision::parse(&row.text(0, 32)?))
            .transpose()
    }

    /// Project a bounded set of active linked tasks without returning their bodies.
    /// Domain authorization and state interpretation remain with the caller.
    pub fn active_linked_task_states(&self, slug: &str) -> Result<Vec<(Key, String)>> {
        Ok(self
            .active_linked_tasks(slug)?
            .into_iter()
            .map(|row| (row.key, row.state))
            .collect())
    }

    pub fn active_linked_tasks(&self, slug: &str) -> Result<Vec<LinkedTask>> {
        let params = [Param::Text(slug)];
        let mut statement = self.0.statement(
            c"SELECT key, revision, json_extract(value,'$.content.state') FROM records
            WHERE archived=0 AND key GLOB 'task-*' AND CASE WHEN json_valid(value)
                THEN json_extract(value,'$.content.plan')=?1 ELSE 0 END
            ORDER BY key LIMIT 501",
            &params,
        )?;
        let mut rows = Vec::new();
        while let Some(row) = statement.step()? {
            if rows.len() == 500 {
                return Err(Error::InvalidDatabase);
            }
            rows.push(LinkedTask {
                key: Key::parse(&row.text(0, 64)?)?,
                revision: Revision::parse(&row.text(1, 32)?)?,
                state: row.text(2, 32)?,
            });
        }
        Ok(rows)
    }

    pub fn active_count(&self, prefix: &Key) -> Result<usize> {
        let params = [Param::Text(prefix.as_str())];
        let mut stmt = self.0.statement(
            c"SELECT count(*) FROM records
            WHERE domain='knowledge' AND project='' AND archived=0 AND key>=?1 AND key<(?1 || '{')",
            &params,
        )?;
        let count = stmt.step()?.ok_or(Error::InvalidDatabase)?.number(0);
        usize::try_from(count).map_err(|_| Error::InvalidDatabase)
    }

    /// Called by the trusted cleanup transaction, not a model-facing operation.
    pub fn optimize_search(&self) -> Result<()> {
        self.0
            .execute(c"INSERT INTO knowledge_fts(knowledge_fts) VALUES('optimize')")
    }

    /// Explicit operator repair. The active-content view is the source of truth.
    pub fn rebuild_search(&self) -> Result<()> {
        self.rebuild_search_verified(|| Ok(()))
    }

    /// Recheck live authority under the writer lock and verify the rebuilt
    /// external-content index before committing it.
    pub fn rebuild_search_verified(&self, mut verify: impl FnMut() -> Result<()>) -> Result<()> {
        self.0.transaction(|| {
            verify()?;
            search::secure_delete(&self.0)?;
            self.0
                .execute(c"INSERT INTO knowledge_fts(knowledge_fts) VALUES('rebuild')")?;
            self.0.execute(
                c"INSERT INTO knowledge_fts(knowledge_fts,rank) VALUES('integrity-check',1)",
            )?;
            verify()?;
            Ok(())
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
