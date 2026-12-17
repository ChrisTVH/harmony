use harmony_core::knowledge::record_visible;
use std::path::Path;

use harmony_core::{
    Error,
    knowledge::{ProjectActor, ProjectOperation},
};
use harmony_storage::{Error as StorageError, Key, ProjectKnowledge, Revision};
use time::OffsetDateTime;

use crate::model::{
    Access, Baseline, CAPACITY, Draft, Header, Metadata, PAGE_LIMIT, Page, PlanDocument, PlanId,
    Progress, Stored, Version, denied, invalid, missing, storage_error,
};

/// Only the trusted host supplies the project, actor and authorization callback.
pub struct Plan<'a, V> {
    home: &'a Path,
    project: &'a Path,
    actor: ProjectActor,
    verify: V,
    write_guards: &'a [(Key, Revision)],
}

enum Change {
    Create(Draft),
    Revise(Draft),
    Approve,
}

impl<'a, V> Plan<'a, V>
where
    V: for<'b> Fn(Access<'b>) -> Result<(), Error>,
{
    pub fn new(home: &'a Path, project: &'a Path, actor: ProjectActor, verify: V) -> Self {
        Self {
            home,
            project,
            actor,
            verify,
            write_guards: &[],
        }
    }

    /// Add exact revisions supplied and authorized by the trusted host.
    pub fn with_write_guards(mut self, guards: &'a [(Key, Revision)]) -> Self {
        self.write_guards = guards;
        self
    }

    fn authorize(&self, access: Access<'_>) -> Result<(), Error> {
        if !harmony_storage::load_preferences(Some(self.home))
            .1
            .features
            .knowledge
        {
            return Err(Error::new(
                "knowledge_disabled",
                "Knowledge is disabled in Harmony preferences.",
            ));
        }
        if !self.actor.valid()
            || matches!(access, Access::Approve(..))
                && !self.actor.allows(ProjectOperation::ControlPlan)
        {
            return Err(denied());
        }
        (self.verify)(access)
    }

    pub fn list(&self, after: Option<&PlanId>, limit: usize) -> Result<Page, Error> {
        if !(1..=PAGE_LIMIT).contains(&limit) {
            return Err(Error::new(
                "plan_page",
                "A Plan page must contain 1–32 summaries.",
            ));
        }
        self.authorize(Access::List)?;
        let Some(db) =
            ProjectKnowledge::open_existing(self.project, true).map_err(storage_error)?
        else {
            self.authorize(Access::List)?;
            return Ok(Page {
                items: Vec::new(),
                next_after: None,
            });
        };
        let after = after.map(PlanId::key).transpose().map_err(storage_error)?;
        let prefix = Key::parse("plan-").map_err(storage_error)?;
        let mut refusal = None;
        let page = db
            .records()
            .snapshot(|| {
                let mut entries =
                    db.list_visible_family(&prefix, after.as_ref(), limit + 1, |key| {
                        let id = PlanId::from_key(key)?;
                        let allowed =
                            record_visible((self.verify)(Access::Read(&id, Version::Latest)));
                        allowed.map_err(|error| {
                            refusal = Some(error);
                            StorageError::UnsafeLocation
                        })
                    })?;
                let has_more = entries.len() > limit;
                entries.truncate(limit);
                let mut items = Vec::with_capacity(entries.len());
                for entry in entries {
                    let row = db
                        .active_plan_header(&entry.key)?
                        .ok_or(StorageError::InvalidDatabase)?;
                    let header: Header = serde_json::from_str(&row.value)
                        .map_err(|_| StorageError::InvalidDatabase)?;
                    items.push(header.summary(PlanId::from_key(&entry.key)?, row.revision)?);
                }
                let next_after = if has_more {
                    items.last().map(|item| item.id.clone())
                } else {
                    None
                };
                Ok(Page { items, next_after })
            })
            .map_err(|error| refusal.unwrap_or_else(|| storage_error(error)))?;
        for item in &page.items {
            (self.verify)(Access::Read(&item.id, Version::Latest))?;
        }
        self.authorize(Access::List)?;
        Ok(page)
    }

    pub fn show(&self, id: &PlanId, version: Version) -> Result<PlanDocument, Error> {
        let access = Access::Read(id, version);
        self.authorize(access)?;
        let db = ProjectKnowledge::open_existing(self.project, true)
            .map_err(storage_error)?
            .ok_or_else(missing)?;
        let key = id.key().map_err(storage_error)?;
        let result = db
            .records()
            .snapshot(|| {
                let doc = match version {
                    Version::Latest => {
                        let Some(row) = db.get_active(&key)? else {
                            return Ok(None);
                        };
                        let (content, updated_utc, native) = Stored::decode(&row.value)?;
                        let summary = Header {
                            title: content.title.clone(),
                            updated_utc,
                            native,
                        }
                        .summary(id.clone(), row.revision)?;
                        Some(PlanDocument {
                            document_revision: summary.revision.clone(),
                            summary,
                            content,
                            version,
                            approved_by: None,
                        })
                    }
                    Version::Approved => {
                        let Some(row) = db.active_plan_header(&key)? else {
                            return Ok(None);
                        };
                        let header: Header = serde_json::from_str(&row.value)
                            .map_err(|_| StorageError::InvalidDatabase)?;
                        let summary = header.summary(id.clone(), row.revision)?;
                        let Some(approved) = &summary.approved_revision else {
                            return Ok(Some(None));
                        };
                        let baseline_row = db
                            .records()
                            .get(&id.baseline_key()?)?
                            .ok_or(StorageError::InvalidDatabase)?;
                        let baseline = Baseline::decode(&baseline_row.value, approved)?;
                        Some(PlanDocument {
                            document_revision: approved.clone(),
                            summary,
                            content: baseline.content,
                            version,
                            approved_by: Some(baseline.approved_by),
                        })
                    }
                };
                Ok(Some(doc))
            })
            .map_err(storage_error)?;
        self.authorize(access)?;
        result.ok_or_else(missing)?.ok_or_else(|| {
            Error::new(
                "plan_no_baseline",
                "No approved baseline is available for that plan.",
            )
        })
    }

    pub fn progress(&self, id: &PlanId) -> Result<Progress, Error> {
        let access = Access::Read(id, Version::Latest);
        self.authorize(access)?;
        let key = id.key().map_err(storage_error)?;
        let db = ProjectKnowledge::open_existing(self.project, true)
            .map_err(storage_error)?
            .ok_or_else(missing)?;
        let tasks = db
            .records()
            .snapshot(|| {
                if db.active_plan_header(&key)?.is_none() {
                    return Ok(None);
                }
                Ok(Some(db.active_linked_task_states(id.as_str())?))
            })
            .map_err(storage_error)?;
        self.authorize(access)?;
        let mut progress = Progress::default();
        for (key, state) in tasks.ok_or_else(missing)? {
            let slug = key
                .as_str()
                .strip_prefix("task-")
                .ok_or_else(|| storage_error(StorageError::InvalidKey))?;
            if !record_visible((self.verify)(Access::ReadTask(slug)))? {
                continue;
            }
            let count = match state.as_str() {
                "pending" => &mut progress.pending,
                "in_progress" => &mut progress.in_progress,
                "completed" => &mut progress.completed,
                "cancelled" => &mut progress.cancelled,
                _ => return Err(storage_error(StorageError::InvalidDatabase)),
            };
            *count += 1;
        }
        self.authorize(access)?;
        Ok(progress)
    }

    pub fn create(&self, id: &PlanId, draft: Draft) -> Result<Revision, Error> {
        self.mutate(id, Change::Create(draft), None)
    }

    pub fn revise(
        &self,
        id: &PlanId,
        draft: Draft,
        expected: &Revision,
    ) -> Result<Revision, Error> {
        self.mutate(id, Change::Revise(draft), Some(expected))
    }

    /// Expected must identify the precise draft that was reviewed.
    pub fn approve(&self, id: &PlanId, expected: &Revision) -> Result<Revision, Error> {
        self.mutate(id, Change::Approve, Some(expected))
    }

    fn mutate(
        &self,
        id: &PlanId,
        change: Change,
        expected: Option<&Revision>,
    ) -> Result<Revision, Error> {
        let access = match change {
            Change::Create(_) => Access::Create(id),
            Change::Revise(_) => Access::Revise(id),
            Change::Approve => Access::Approve(id, expected.ok_or_else(invalid)?),
        };
        self.authorize(access)?;
        if matches!(&change, Change::Create(draft) | Change::Revise(draft) if !draft.valid()) {
            return Err(invalid());
        }
        let db = if expected.is_none() && self.write_guards.is_empty() {
            ProjectKnowledge::open(self.project).map_err(storage_error)?
        } else {
            ProjectKnowledge::open_existing(self.project, false)
                .map_err(storage_error)?
                .ok_or_else(|| {
                    storage_error(if self.write_guards.is_empty() {
                        StorageError::Conflict
                    } else {
                        StorageError::EvidenceStale
                    })
                })?
        };
        let key = id.key().map_err(storage_error)?;
        let records = db.records();
        let mut refusal = None;
        let receipt = records.atomic(|| {
            let mut stop = |error| { refusal = Some(error); StorageError::UnsafeLocation };
            self.authorize(access).map_err(&mut stop)?;
            db.verify_active_revisions(self.write_guards)?;
            let now = OffsetDateTime::now_utc();
            let today = now.date().to_string();
            let before = if let Some(expected) = expected {
                let row = db.get_active(&key)?.ok_or(StorageError::Conflict)?;
                if &row.revision != expected {
                    return Err(StorageError::Conflict);
                }
                let (content, day, native) = Stored::decode(&row.value)?;
                let native = native.ok_or_else(|| stop(Error::new("plan_legacy",
                    "Draft-era plans without verified provenance cannot be changed through Plan.")))?;
                if !self.actor.may_edit(&native.origin) {
                    return Err(stop(denied()));
                }
                Some((content, day, native, row.revision))
            } else {
                if records.get(&key)?.is_some() {
                    return Err(StorageError::Conflict);
                }
                if db.active_count(&Key::parse("plan-")?)? >= CAPACITY {
                    return Err(StorageError::Limit);
                }
                None
            };
            let stored = match (change, before) {
                (Change::Create(content), None) => Stored {
                    content, updated_utc: today,
                    native: Metadata { origin: self.actor.clone(), changed_unix: now.unix_timestamp(),
                        approved_revision: None, pending_review: true },
                },
                (Change::Revise(content), Some((old, _, mut native, revision))) => {
                    if old == content {
                        return Ok(revision);
                    }
                    native.changed_unix = now.unix_timestamp();
                    native.pending_review = true;
                    Stored { content, updated_utc: today, native }
                }
                (Change::Approve, Some((content, day, mut native, revision))) => {
                    if !native.pending_review {
                        return Ok(revision);
                    }
                    let baseline_key = id.baseline_key()?;
                    let existing = records.get(&baseline_key)?;
                    match (&native.approved_revision, &existing) {
                        (Some(approved), Some(row)) => {
                            Baseline::decode(&row.value, &Revision::parse(approved)?)?;
                        }
                        (None, None) => {}
                        _ => return Err(StorageError::InvalidDatabase),
                    }
                    let baseline = Baseline { content, revision: revision.as_str().into(),
                        approved_by: self.actor.clone() };
                    let value = serde_json::to_string(&baseline).map_err(|_| StorageError::InvalidDatabase)?;
                    self.authorize(access).map_err(&mut stop)?;
                    records.put(&baseline_key, &value, existing.as_ref().map(|row| &row.revision))?;
                    native.approved_revision = Some(baseline.revision);
                    native.pending_review = false;
                    Stored { content: baseline.content, updated_utc: day, native }
                }
                _ => return Err(StorageError::InvalidDatabase),
            };
            let value = serde_json::to_string(&stored).map_err(|_| StorageError::InvalidDatabase)?;
            self.authorize(access).map_err(&mut stop)?;
            records.put(&key, &value, expected)
        }).map_err(|error| refusal.unwrap_or_else(|| storage_error(error)))?;
        self.authorize(access).map_err(|_| {
            Error::new(
                "plan_outcome_unknown",
                "Authority changed after the write. Inspect the original plan before retrying.",
            )
        })?;
        Ok(receipt)
    }
}
