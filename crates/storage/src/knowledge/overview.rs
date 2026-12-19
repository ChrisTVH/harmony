//! Count-only summary of permitted Knowledge records in one SQLite snapshot.
use super::ProjectKnowledge;
use crate::{Error, Result};

#[derive(Default)]
pub struct Overview {
    pub plans_draft: usize,
    pub plans_approved: usize,
    pub plans_revision_pending: usize,
    pub tasks_pending: usize,
    pub tasks_in_progress: usize,
    pub tasks_completed: usize,
    pub tasks_cancelled: usize,
    pub notes: usize,
    pub archived_plans: usize,
    pub archived_tasks: usize,
    pub archived_notes: usize,
}

// 200 notes + 500 plans + 500 tasks and up to 10,000 archive records.
const MAX_RECORDS: usize = 11_200;

impl ProjectKnowledge {
    /// The read callback can withhold any record or its related plan.
    /// This returns actual totals, never the size of a capped tool page.
    pub fn overview(
        &self,
        archived: bool,
        mut allowed: impl FnMut(&str, &str, Option<&str>, bool) -> bool,
    ) -> Result<Overview> {
        use crate::engine::sqlite::Param;
        let mut result = Overview::default();
        let params = [
            Param::Number(i64::from(archived)),
            Param::Number((MAX_RECORDS + 1) as i64),
        ];
        let mut scan = self.0.statement(
            c"SELECT key, archived,
                    CASE
                        WHEN archived=0 AND key GLOB 'plan-*' THEN
                            CASE WHEN json_extract(value,'$.native.approved_revision') IS NULL THEN 'draft'
                                 WHEN json_extract(value,'$.native.pending_review')=1 THEN 'revision_pending'
                                 ELSE 'approved' END
                        WHEN archived=0 AND key GLOB 'task-*' THEN coalesce(json_extract(value,'$.content.state'),'')
                        ELSE '' END,
                    CASE WHEN key GLOB 'task-*' THEN coalesce(json_extract(value,'$.content.plan'),'') ELSE '' END
               FROM records
              WHERE domain='knowledge' AND project='' AND (?1=1 OR archived=0)
                AND (key GLOB 'plan-*' OR key GLOB 'task-*' OR key GLOB 'note-*')
              LIMIT ?2",
            &params,
        )?;
        let mut scanned = 0;
        while let Some(row) = scan.step()? {
            scanned += 1;
            if scanned > MAX_RECORDS {
                return Err(Error::Limit);
            }
            let key = row.text(0, 64)?;
            let (family, id) = key.split_once('-').ok_or(Error::InvalidDatabase)?;
            let archived = row.number(1) == 1;
            let related = row.text(3, 40)?;
            if !allowed(
                family,
                id,
                (!related.is_empty()).then_some(related.as_str()),
                archived,
            ) {
                continue;
            }
            if archived {
                match family {
                    "plan" => result.archived_plans += 1,
                    "task" => result.archived_tasks += 1,
                    "note" => result.archived_notes += 1,
                    _ => return Err(Error::InvalidDatabase),
                }
                continue;
            }
            let state = row.text(2, 20)?;
            match (family, state.as_str()) {
                ("plan", "draft") => result.plans_draft += 1,
                ("plan", "approved") => result.plans_approved += 1,
                ("plan", "revision_pending") => result.plans_revision_pending += 1,
                ("task", "pending" | "todo") => result.tasks_pending += 1,
                ("task", "in_progress" | "doing") => result.tasks_in_progress += 1,
                ("task", "completed" | "done") => result.tasks_completed += 1,
                ("task", "cancelled") => result.tasks_cancelled += 1,
                ("note", "") => result.notes += 1,
                _ => return Err(Error::InvalidDatabase),
            }
        }
        Ok(result)
    }
}
