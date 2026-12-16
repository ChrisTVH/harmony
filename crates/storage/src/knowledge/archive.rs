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
}

#[derive(Debug)]
pub struct LifecycleFact {
    pub key: Key,
    pub revision: Revision,
    pub metadata: String,
}

impl ProjectKnowledge {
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
            c"UPDATE records SET archived=0, archived_at_unix=NULL, revision=lower(hex(randomblob(16)))
            WHERE key=?1 AND revision=?2 AND archived=1 RETURNING revision", &params,
        )
    }

    /// Read metadata only; never move the archived body across this boundary.
    pub fn archived_details(&self, key: &Key) -> Result<Option<ArchivedDetails>> {
        let params = [Param::Text(key.as_str())];
        let sql = if self.0.number(c"PRAGMA user_version")? == 1 {
            c"SELECT revision,-1,json_extract(value,'$.content.title'),
                CASE WHEN key GLOB 'task-*' THEN coalesce(json_extract(value,'$.content.plan'),'') ELSE '' END
                FROM records WHERE archived=1 AND key=?1 AND json_valid(value)"
        } else {
            c"SELECT revision,coalesce(archived_at_unix,-1),json_extract(value,'$.content.title'),
                CASE WHEN key GLOB 'task-*' THEN coalesce(json_extract(value,'$.content.plan'),'') ELSE '' END
                FROM records WHERE archived=1 AND key=?1 AND json_valid(value)"
        };
        let mut statement = self.0.statement(sql, &params)?;
        statement
            .step()?
            .map(|row| {
                let date = row.number(1);
                let title = row.text(2, 640)?;
                let plan = row.text(3, 40)?;
                Ok(ArchivedDetails {
                    entry: ArchivedEntry {
                        key: key.clone(),
                        revision: Revision::parse(&row.text(0, 32)?)?,
                        archived_at_unix: (date >= 0).then_some(date),
                    },
                    title,
                    linked_plan: (!plan.is_empty()).then_some(plan),
                })
            })
            .transpose()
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
            c"SELECT key,revision,-1 FROM records WHERE archived=1 AND key>?1 ORDER BY key LIMIT ?2"
        } else {
            c"SELECT key,revision,coalesce(archived_at_unix,-1) FROM records
                WHERE archived=1 AND key>?1 ORDER BY key LIMIT ?2"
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
