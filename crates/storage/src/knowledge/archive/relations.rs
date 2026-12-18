//! Storage-side link checks and record facts used by the lifecycle policy.
use super::{LifecycleFact, ProjectKnowledge};
use crate::{Error, Key, Result, Revision, engine::sqlite::Param};

impl ProjectKnowledge {
    /// Missing links are valid in legacy task content. A malformed relation
    /// must never be interpreted as evidence that an archive is isolated.
    pub(in crate::knowledge) fn validate_task_links(&self) -> Result<()> {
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
