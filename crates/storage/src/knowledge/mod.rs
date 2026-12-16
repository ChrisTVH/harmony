//! Project-scoped Knowledge database, separated from operator Memory.
mod location;
mod search;
use crate::{
    Error, IndexEntry, Key, Record, Records, Result, Revision, SearchHit, SearchQuery,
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
              AND substr(key,1,length(?5))=?5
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
        let params = [Param::Text(slug)];
        let mut stmt = self.0.statement(
            c"SELECT 1 FROM records WHERE key GLOB 'task-*' AND CASE WHEN json_valid(value)
              THEN json_extract(value,'$.content.plan')=?1 ELSE 0 END LIMIT 1",
            &params,
        )?;
        Ok(stmt.step()?.is_some())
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

    /// Project a bounded set of active linked tasks without returning their bodies.
    /// Domain authorization and state interpretation remain with the caller.
    pub fn active_linked_task_states(&self, slug: &str) -> Result<Vec<(Key, String)>> {
        let params = [Param::Text(slug)];
        let mut statement = self.0.statement(
            c"SELECT key, json_extract(value,'$.content.state') FROM records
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
            rows.push((Key::parse(&row.text(0, 64)?)?, row.text(1, 32)?));
        }
        Ok(rows)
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
