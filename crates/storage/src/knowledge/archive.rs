//! Reversible archive storage. The Knowledge tool owns lifecycle policy.
use super::{ProjectKnowledge, SCHEMA, search};
use crate::{
    Error, Key, Record, Result, Revision,
    engine::sqlite::{Connection, Param},
};

pub(super) fn upgrade(db: &Connection) -> Result<()> {
    db.execute(
        c"ALTER TABLE records ADD COLUMN archived_at_unix INTEGER
        CHECK (archived_at_unix IS NULL OR (archived=1 AND archived_at_unix>=0))",
    )
}

pub(super) fn validate(db: &Connection) -> Result<()> {
    search::validate(db, SCHEMA.ddl, Some(upgrade))
}

#[derive(Debug, Eq, PartialEq)]
pub struct ArchivedEntry {
    pub key: Key,
    pub revision: Revision,
    /// Old archives have no verified timestamp. Never infer one from their age.
    pub archived_at_unix: Option<i64>,
}

pub struct ArchivedDetails {
    pub entry: ArchivedEntry,
    pub title: String,
    pub linked_plan: Option<String>,
    pub retirement_reason: Option<String>,
    pub replacement: Option<String>,
}

#[derive(Debug, Eq, PartialEq)]
pub struct ActiveArchiveHeader {
    pub revision: Revision,
    pub title: String,
    pub linked_plan: Option<String>,
}

#[derive(Debug)]
pub struct LifecycleFact {
    pub key: Key,
    pub revision: Revision,
    pub metadata: String,
}

impl ProjectKnowledge {
    /// Review a note by title and revision without fetching its body.
    pub fn active_note_header(&self, key: &Key) -> Result<Option<Record>> {
        if !key.as_str().starts_with("note-") {
            return Err(Error::InvalidKey);
        }
        self.records().get_with(
            key,
            c"SELECT json_extract(value,'$.content.title'),revision FROM records
              WHERE domain=?1 AND project=?2 AND key=?3 AND archived=0 AND json_valid(value)",
        )
    }

    pub fn archive(&self, key: &Key, expected: &Revision) -> Result<Revision> {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| Error::Conflict)?;
        self.archive_at(
            key,
            expected,
            i64::try_from(now.as_secs()).map_err(|_| Error::Conflict)?,
        )
    }

    /// Join the caller's transaction when applying a reviewed batch.
    pub fn archive_at(&self, key: &Key, expected: &Revision, now: i64) -> Result<Revision> {
        self.records().write(
            c"UPDATE records SET archived=1, archived_at_unix=?3, revision=lower(hex(randomblob(16)))
            WHERE key=?1 AND revision=?2 AND archived=0 RETURNING revision",
            &[Param::Text(key.as_str()), Param::Text(expected.as_str()), Param::Number(now)],
        )
    }

    /// Read only the active fields needed for an exact retirement review.
    pub fn active_archive_header(&self, key: &Key) -> Result<Option<ActiveArchiveHeader>> {
        let params = [Param::Text(key.as_str())];
        let mut stmt = self.0.statement(c"SELECT revision,json_extract(value,'$.content.title'),
             CASE WHEN key GLOB 'task-*' THEN coalesce(json_extract(value,'$.content.plan'),'') ELSE '' END
             FROM records WHERE key=?1 AND archived=0 AND json_valid(value)", &params)?;
        stmt.step()?
            .map(|row| {
                let plan = row.text(2, 40)?;
                Ok(ActiveArchiveHeader {
                    revision: Revision::parse(&row.text(0, 32)?)?,
                    title: row.text(1, 640)?,
                    linked_plan: (!plan.is_empty()).then_some(plan),
                })
            })
            .transpose()
    }

    /// Join the reviewed writer transaction; the archived record retains only bounded
    /// retirement metadata in addition to its original body and provenance.
    pub fn retire_at(
        &self,
        key: &Key,
        expected: &Revision,
        now: i64,
        reason: &str,
        replacement: Option<&str>,
    ) -> Result<Revision> {
        let replacement = replacement.unwrap_or_default();
        if reason.is_empty() || reason.len() > 24 || replacement.len() > 45 {
            return Err(Error::Limit);
        }
        self.records().write(
            c"UPDATE records SET archived=1, archived_at_unix=?3,
          value=json_set(value,'$.retirement',json_object('reason',?4,'replacement',nullif(?5,''))),
          revision=lower(hex(randomblob(16)))
          WHERE key=?1 AND revision=?2 AND archived=0 AND json_valid(value) RETURNING revision",
            &[
                Param::Text(key.as_str()),
                Param::Text(expected.as_str()),
                Param::Number(now),
                Param::Text(reason),
                Param::Text(replacement),
            ],
        )
    }

    /// Metadata for the private approved baseline accompanying a plan.
    pub fn plan_baseline_storage_revision(&self, slug: &str) -> Result<Option<Revision>> {
        let key = Key::parse(&format!("planbase-{slug}"))?;
        let params = [Param::Text(key.as_str())];
        let mut statement = self
            .0
            .statement(c"SELECT revision FROM records WHERE key=?1", &params)?;
        statement
            .step()?
            .map(|row| Revision::parse(&row.text(0, 32)?))
            .transpose()
    }

    /// Join the caller's reviewed writer transaction. Never delete an active
    /// head or an archive outside the reviewed date window.
    pub fn purge_archived_at(
        &self,
        key: &Key,
        expected: &Revision,
        from: i64,
        cutoff: i64,
    ) -> Result<()> {
        self.records().write(
            c"DELETE FROM records WHERE key=?1 AND revision=?2 AND archived=1
              AND archived_at_unix BETWEEN ?3 AND ?4 RETURNING revision",
            &[
                Param::Text(key.as_str()),
                Param::Text(expected.as_str()),
                Param::Number(from),
                Param::Number(cutoff),
            ],
        )?;
        Ok(())
    }

    /// Run only after committing an explicit operator purge.
    pub fn compact_after_purge(&self) -> Result<()> {
        self.0.execute(c"VACUUM")
    }

    pub fn restore(
        &self,
        key: &Key,
        expected: &Revision,
        family: &Key,
        limit: usize,
    ) -> Result<Revision> {
        self.restore_verified(key, expected, family, limit, || Ok(()))
    }

    /// Check live operator authority before and after the update under the writer lock.
    pub fn restore_verified(
        &self,
        key: &Key,
        expected: &Revision,
        family: &Key,
        limit: usize,
        mut verify: impl FnMut() -> Result<()>,
    ) -> Result<Revision> {
        self.records().atomic(|| {
            verify()?;
            let result = self.restore_row(key, expected, family, limit)?;
            verify()?;
            Ok(result)
        })
    }

    fn restore_row(
        &self,
        key: &Key,
        expected: &Revision,
        family: &Key,
        limit: usize,
    ) -> Result<Revision> {
        let (kind, slug) = key.as_str().split_once('-').ok_or(Error::InvalidKey)?;
        if slug.is_empty() || family.as_str().strip_suffix('-') != Some(kind) {
            return Err(Error::InvalidKey);
        }
        let params = [Param::Text(key.as_str()), Param::Text(expected.as_str())];
        let mut current = self.0.statement(
            c"SELECT CASE WHEN ?1 GLOB 'task-*' AND json_valid(value)
                THEN coalesce(json_extract(value,'$.content.plan'),'') ELSE '' END
               FROM records WHERE key=?1 AND revision=?2 AND archived=1",
            &params,
        )?;
        let plan = current.step()?.ok_or(Error::Conflict)?.text(0, 40)?;
        drop(current);
        if !plan.is_empty()
            && self
                .get_active(&Key::parse(&format!("plan-{plan}"))?)?
                .is_none()
        {
            return Err(Error::LinkedPlanInactive);
        }
        if kind == "task" {
            // An active prerequisite can move to another plan while its dependent
            // is archived. A still-archived prerequisite in the same plan is
            // valid, but the restored task remains blocked until it is active.
            let mut invalid = self.0.statement(
                c"SELECT 1 FROM records AS archived, json_each(archived.value, '$.content.dependencies') AS dependency
                LEFT JOIN records AS prerequisite ON prerequisite.key='task-' || dependency.value
                WHERE archived.key=?1 AND archived.revision=?2 AND archived.archived=1
                  AND (dependency.type<>'text' OR prerequisite.key IS NULL OR prerequisite.key=archived.key
                    OR CASE WHEN json_valid(prerequisite.value)
                       THEN json_extract(prerequisite.value,'$.content.plan') IS NOT json_extract(archived.value,'$.content.plan')
                       ELSE 1 END)
                LIMIT 1",
                &params,
            )?;
            if invalid.step()?.is_some() {
                return Err(Error::TaskDependenciesChanged);
            }
        }
        if self.active_count(family)? >= limit {
            return Err(Error::Limit);
        }
        self.records().write(
            c"UPDATE records SET archived=0, archived_at_unix=NULL,
            value=CASE WHEN json_type(value,'$.retirement') IS NULL THEN value ELSE json_remove(value,'$.retirement') END,
            revision=lower(hex(randomblob(16)))
            WHERE key=?1 AND revision=?2 AND archived=1 RETURNING revision", &params,
        )
    }

    /// Read metadata only; never move the archived body across this boundary.
    pub fn archived_details(&self, key: &Key) -> Result<Option<ArchivedDetails>> {
        let params = [Param::Text(key.as_str())];
        let sql = if self.0.number(c"PRAGMA user_version")? == 1 {
            c"SELECT revision,-1,json_extract(value,'$.content.title'),
                CASE WHEN key GLOB 'task-*' THEN coalesce(json_extract(value,'$.content.plan'),'') ELSE '' END
                ,coalesce(json_extract(value,'$.retirement.reason'),''),
                 coalesce(json_extract(value,'$.retirement.replacement'),'')
                FROM records WHERE archived=1 AND key=?1 AND json_valid(value)"
        } else {
            c"SELECT revision,coalesce(archived_at_unix,-1),json_extract(value,'$.content.title'),
                CASE WHEN key GLOB 'task-*' THEN coalesce(json_extract(value,'$.content.plan'),'') ELSE '' END
                ,coalesce(json_extract(value,'$.retirement.reason'),''),
                 coalesce(json_extract(value,'$.retirement.replacement'),'')
                FROM records WHERE archived=1 AND key=?1 AND json_valid(value)"
        };
        let mut statement = self.0.statement(sql, &params)?;
        statement
            .step()?
            .map(|row| {
                let date = row.number(1);
                let title = row.text(2, 640)?;
                let plan = row.text(3, 40)?;
                let reason = row.text(4, 24)?;
                let replacement = row.text(5, 45)?;
                Ok(ArchivedDetails {
                    entry: ArchivedEntry {
                        key: key.clone(),
                        revision: Revision::parse(&row.text(0, 32)?)?,
                        archived_at_unix: (date >= 0).then_some(date),
                    },
                    title,
                    linked_plan: (!plan.is_empty()).then_some(plan),
                    retirement_reason: (!reason.is_empty()).then_some(reason),
                    replacement: (!replacement.is_empty()).then_some(replacement),
                })
            })
            .transpose()
    }

    /// Count archive slots, including undated archives, but never plan baseline rows.
    pub fn archived_record_count(&self) -> Result<usize> {
        let mut statement = self.0.statement(
            c"SELECT count(*) FROM records WHERE archived=1
              AND (key GLOB 'note-*' OR key GLOB 'task-*' OR key GLOB 'plan-*')",
            &[],
        )?;
        let count = statement.step()?.ok_or(Error::InvalidDatabase)?.number(0);
        usize::try_from(count).map_err(|_| Error::InvalidDatabase)
    }

    pub fn get_archived(&self, key: &Key) -> Result<Option<Record>> {
        self.records().get_with(
            key,
            c"SELECT value,revision FROM records
            WHERE domain=?1 AND project=?2 AND key=?3 AND archived=1",
        )
    }

    pub fn archived_page(&self, after: Option<&Key>, limit: usize) -> Result<Vec<ArchivedEntry>> {
        if !(1..=64).contains(&limit) {
            return Err(Error::Limit);
        }
        let params = [
            Param::Text(after.map_or("", Key::as_str)),
            Param::Number(limit as i64),
        ];
        // A read-only inspection must not force migration of an existing project.
        let sql = if self.0.number(c"PRAGMA user_version")? == 1 {
            c"SELECT key,revision,-1 FROM records WHERE domain='knowledge' AND project='' AND archived=1 AND key>?1 ORDER BY key LIMIT ?2"
        } else {
            c"SELECT key,revision,coalesce(archived_at_unix,-1) FROM records
                WHERE domain='knowledge' AND project='' AND archived=1 AND key>?1 ORDER BY key LIMIT ?2"
        };
        let mut statement = self.0.statement(sql, &params)?;
        let mut page = Vec::with_capacity(limit);
        while let Some(row) = statement.step()? {
            let at = row.number(2);
            page.push(ArchivedEntry {
                key: Key::parse(&row.text(0, 64)?)?,
                revision: Revision::parse(&row.text(1, 32)?)?,
                archived_at_unix: (at >= 0).then_some(at),
            });
        }
        Ok(page)
    }

    /// Read the exact archived revision and timestamp without opening its body.
    pub fn dated_archive(&self, key: &Key) -> Result<Option<ArchivedEntry>> {
        if self.0.number(c"PRAGMA user_version")? == 1 {
            return Ok(None);
        }
        let params = [Param::Text(key.as_str())];
        let mut statement = self.0.statement(
            c"SELECT revision,archived_at_unix FROM records
              WHERE key=?1 AND archived=1 AND archived_at_unix>=0",
            &params,
        )?;
        statement
            .step()?
            .map(|row| {
                Ok(ArchivedEntry {
                    key: key.clone(),
                    revision: Revision::parse(&row.text(0, 32)?)?,
                    archived_at_unix: Some(row.number(1)),
                })
            })
            .transpose()
    }

    /// Select archived records with a verified timestamp at or before the
    /// caller's cutoff. Legacy archives without a date are ineligible.
    pub fn dated_archives_page(
        &self,
        after: Option<i64>,
        cutoff: i64,
        limit: usize,
    ) -> Result<Vec<(i64, ArchivedEntry)>> {
        if !(1..=64).contains(&limit) {
            return Err(Error::Limit);
        }
        if cutoff < 0 || self.0.number(c"PRAGMA user_version")? == 1 {
            return Ok(Vec::new());
        }
        let params = [
            Param::Number(after.unwrap_or(0)),
            Param::Number(cutoff),
            Param::Number(limit as i64),
        ];
        let mut statement = self.0.statement(
            c"SELECT id,key,revision,archived_at_unix FROM records
              WHERE archived=1 AND archived_at_unix BETWEEN 0 AND ?2 AND id>?1
              ORDER BY id LIMIT ?3",
            &params,
        )?;
        let mut page = Vec::with_capacity(limit);
        while let Some(row) = statement.step()? {
            page.push((
                row.number(0),
                ArchivedEntry {
                    key: Key::parse(&row.text(1, 64)?)?,
                    revision: Revision::parse(&row.text(2, 32)?)?,
                    archived_at_unix: Some(row.number(3)),
                },
            ));
        }
        Ok(page)
    }

    /// Missing links are valid in legacy task content. A malformed relation
    /// must never be interpreted as evidence that an archive is isolated.
    pub(super) fn validate_task_links(&self) -> Result<()> {
        let malformed = self.0.number(
            c"SELECT EXISTS(
                SELECT 1 FROM records AS task WHERE task.key GLOB 'task-*' AND CASE
                WHEN NOT json_valid(value) THEN 1
                WHEN json_type(value,'$.content') IS NOT 'object' THEN 1
                WHEN (SELECT count(*) FROM json_each(task.value) WHERE key='content') != 1 THEN 1
                WHEN EXISTS(SELECT 1 FROM json_each(task.value,'$.content')
                    WHERE key IN ('plan','dependencies') GROUP BY key HAVING count(*)>1) THEN 1
                WHEN coalesce(json_type(value,'$.content.plan'),'null') NOT IN ('null','text') THEN 1
                WHEN json_type(value,'$.content.plan')='text' AND (
                    length(CAST(json_extract(value,'$.content.plan') AS BLOB)) NOT BETWEEN 1 AND 40
                    OR instr(json_extract(value,'$.content.plan'),char(0))>0
                    OR json_extract(value,'$.content.plan') GLOB '*[^a-z0-9-]*'
                    OR json_extract(value,'$.content.plan') GLOB '-*') THEN 1
                WHEN coalesce(json_type(value,'$.content.dependencies'),'array') != 'array' THEN 1
                WHEN json_array_length(value,'$.content.dependencies') > 499 THEN 1
                ELSE EXISTS(SELECT 1 FROM json_each(task.value,'$.content.dependencies') AS edge
                    WHERE edge.type!='text' OR length(CAST(edge.value AS BLOB)) NOT BETWEEN 1 AND 40
                    OR instr(edge.value,char(0))>0 OR edge.value GLOB '*[^a-z0-9-]*' OR edge.value GLOB '-*')
                END)",
        )?;
        if malformed != 0 {
            return Err(Error::InvalidDatabase);
        }
        Ok(())
    }

    /// Build once per purge snapshot, including restorable task edges.
    pub fn referenced_knowledge_keys(&self) -> Result<std::collections::BTreeSet<String>> {
        self.validate_task_links()?;
        let mut stmt = self.0.statement(
            c"SELECT 'plan-' || json_extract(value,'$.content.plan') FROM records
                WHERE key GLOB 'task-*' AND json_type(value,'$.content.plan')='text'
              UNION SELECT 'task-' || edge.value FROM records AS r,
                json_each(r.value,'$.content.dependencies') AS edge WHERE r.key GLOB 'task-*'
              LIMIT 21001",
            &[],
        )?;
        let mut keys = std::collections::BTreeSet::new();
        while let Some(row) = stmt.step()? {
            // Up to 10,000 archives and 500 active tasks, with plan and task keys.
            if keys.len() == 21000 {
                return Err(Error::InvalidDatabase);
            }
            keys.insert(row.text(0, 64)?);
        }
        Ok(keys)
    }

    /// Read all task links, not just active ones, for an explicitly selected plan.
    /// Oversized groups fail closed rather than returning a partial set.
    pub fn plan_task_group(&self, slug: &str) -> Result<Vec<Key>> {
        self.validate_task_links()?;
        let params = [Param::Text(slug)];
        let mut statement = self.0.statement(
            c"SELECT key FROM records WHERE key GLOB 'task-*'
              AND json_extract(value,'$.content.plan')=?1
              ORDER BY key LIMIT 501",
            &params,
        )?;
        let mut keys = Vec::new();
        while let Some(row) = statement.step()? {
            if keys.len() == 500 {
                return Err(Error::Limit);
            }
            keys.push(Key::parse(&row.text(0, 64)?)?);
        }
        Ok(keys)
    }

    /// Do not delete a task that is still a prerequisite outside the plan group.
    /// This includes links from restorable archived tasks.
    pub fn has_external_plan_dependencies(&self, slug: &str) -> Result<bool> {
        self.validate_task_links()?;
        let params = [Param::Text(slug)];
        let mut statement = self.0.statement(
            c"SELECT 1 FROM records AS dependent
              JOIN json_each(dependent.value, '$.content.dependencies') AS dependency
              JOIN records AS prerequisite ON prerequisite.key='task-' || dependency.value
              WHERE dependent.key GLOB 'task-*' AND dependency.type='text'
              AND json_extract(dependent.value,'$.content.plan') IS NOT ?1
              AND json_extract(prerequisite.value,'$.content.plan')=?1
              LIMIT 1",
            &params,
        )?;
        Ok(statement.step()?.is_some())
    }

    /// Both active and restorable tasks retain their prerequisites.
    pub fn has_task_dependents(&self, slug: &str) -> Result<bool> {
        self.validate_task_links()?;
        let params = [Param::Text(slug)];
        let mut statement = self.0.statement(
            c"SELECT 1 FROM records AS task,
              json_each(task.value, '$.content.dependencies') AS dependency
              WHERE task.key GLOB 'task-*' AND dependency.type='text' AND dependency.value=?1 LIMIT 1",
            &params,
        )?;
        Ok(statement.step()?.is_some())
    }

    /// Domain-neutral projection: no Markdown bodies and no archived rows.
    pub fn lifecycle_facts(&self) -> Result<Vec<LifecycleFact>> {
        let mut statement = self.0.statement(
            c"SELECT key, revision,
            CASE WHEN json_valid(value) THEN CASE
                WHEN key GLOB 'task-*' THEN json_object(
                    'origin',json_extract(value,'$.origin'),
                    'state',json_extract(value,'$.content.state'),
                    'plan',json_extract(value,'$.content.plan'),
                    'terminal_since_unix',json_extract(value,'$.terminal_since_unix'))
                ELSE coalesce(json_extract(value,'$.native'),'null') END ELSE 'null' END
            FROM records WHERE archived=0 AND (key GLOB 'task-*' OR key GLOB 'plan-*')
            ORDER BY key LIMIT 1001",
            &[],
        )?;
        let mut rows = Vec::new();
        while let Some(row) = statement.step()? {
            if rows.len() == 1000 {
                return Err(Error::Limit);
            }
            rows.push(LifecycleFact {
                key: Key::parse(&row.text(0, 64)?)?,
                revision: Revision::parse(&row.text(1, 32)?)?,
                metadata: row.text(2, 4096)?,
            });
        }
        Ok(rows)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::schema::{Schema, open_database};

    #[test]
    fn legacy_read_does_not_migrate_and_upgrade_never_invents_archive_age() {
        let path = std::env::temp_dir().join(format!(
            "harmony-archives-{}-{}.sqlite3",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::File::create_new(&path).unwrap();
        let file = std::ffi::CString::new(path.as_os_str().as_encoded_bytes()).unwrap();
        let old = Schema {
            migration: None,
            ..SCHEMA
        };
        {
            let connection = open_database(&file, &old, true, false).unwrap();
            search::attach_writer(&connection).unwrap();
            let db = ProjectKnowledge(connection);
            let key = Key::parse("note-legacy").unwrap();
            db.records()
                .put(
                    &key,
                    r#"{"content":{"title":"Retained","body":"archiveproof"}}"#,
                    None,
                )
                .unwrap();
            db.0.execute(c"UPDATE records SET archived=1").unwrap();
        }
        {
            let reader = ProjectKnowledge::connect(&file, false, true).unwrap();
            assert_eq!(reader.0.number(c"PRAGMA user_version").unwrap(), 1);
            assert_eq!(
                reader.archived_page(None, 1).unwrap()[0].archived_at_unix,
                None
            );
        }
        {
            let upgraded = ProjectKnowledge::connect(&file, false, false).unwrap();
            assert_eq!(upgraded.0.number(c"PRAGMA user_version").unwrap(), 2);
            let old = upgraded.archived_page(None, 1).unwrap().pop().unwrap();
            assert_eq!(old.archived_at_unix, None);
            let revision = upgraded
                .restore(&old.key, &old.revision, &Key::parse("note-").unwrap(), 200)
                .unwrap();
            let search = crate::SearchQuery::parse("archiveproof").unwrap();
            assert_eq!(upgraded.search(&search).unwrap().len(), 1);
            upgraded.archive_at(&old.key, &revision, 1_000).unwrap();
            assert!(upgraded.search(&search).unwrap().is_empty());
            assert_eq!(
                upgraded.archived_page(None, 1).unwrap()[0].archived_at_unix,
                Some(1_000)
            );
        }
        std::fs::remove_file(path).unwrap();
    }
}
