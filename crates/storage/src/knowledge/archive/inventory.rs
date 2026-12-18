//! Read-only metadata and bounded candidate queries for archived records.
use super::{ArchivedDetails, ArchivedEntry, ProjectKnowledge};
use crate::{Error, Key, Record, Result, Revision, engine::sqlite::Param};

impl ProjectKnowledge {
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
}
