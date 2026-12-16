use harmony_core::knowledge::record_visible;
use std::path::Path;

use harmony_core::{Error, knowledge::ProjectActor};
use harmony_storage::{Error as StorageError, Key, ProjectKnowledge, Revision};
use time::OffsetDateTime;

use crate::{
    graph,
    model::{
        Access, CAPACITY, Draft, PAGE_LIMIT, Page, State, Stored, Summary, Task, TaskId,
        WriteReceipt, denied, invalid, missing, storage_error, terminal_since,
    },
};

/// The host resolves the verified project and actor, and checks operation scope.
/// Neither constructor authority nor filesystem paths are model arguments.
pub struct Todo<'a, V> {
    home: &'a Path,
    project: &'a Path,
    actor: ProjectActor,
    verify: V,
    write_guards: &'a [(Key, Revision)],
}

impl<'a, V> Todo<'a, V>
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
        if !self.actor.valid() {
            return Err(denied());
        }
        (self.verify)(access)
    }

    pub fn list(&self, after: Option<&TaskId>, limit: usize) -> Result<Page, Error> {
        if !(1..=PAGE_LIMIT).contains(&limit) {
            return Err(Error::new(
                "todo_page",
                "A Todo page must contain 1–32 tasks.",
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
        let after = after.map(TaskId::key).transpose().map_err(storage_error)?;
        let family = graph::family().map_err(storage_error)?;
        let mut refusal = None;
        let page = db
            .records()
            .snapshot(|| {
                let rows = db.list_visible_family(&family, after.as_ref(), limit + 1, |key| {
                    let id = TaskId::from_key(key)?;
                    let allowed = record_visible((self.verify)(Access::Read(&id)));
                    let allowed = match allowed {
                        Ok(true) => {
                            let row = graph::get(&db, &id)?.ok_or(StorageError::InvalidDatabase)?;
                            match row.task.content.plan {
                                Some(plan) => {
                                    record_visible((self.verify)(Access::ReadPlan(&plan)))
                                }
                                None => Ok(true),
                            }
                        }
                        other => other,
                    };
                    allowed.map_err(|error| {
                        refusal = Some(error);
                        StorageError::UnsafeLocation
                    })
                })?;
                let has_more = rows.len() > limit;
                let items = rows
                    .into_iter()
                    .take(limit)
                    .map(|row| {
                        let id = TaskId::from_key(&row.key)?;
                        let task = self.load(&db, id)?.ok_or(StorageError::InvalidDatabase)?;
                        Ok(task.summary)
                    })
                    .collect::<harmony_storage::Result<Vec<_>>>()?;
                let next_after = if has_more {
                    items.last().map(|item| item.id.clone())
                } else {
                    None
                };
                Ok(Page { items, next_after })
            })
            .map_err(|error| refusal.unwrap_or_else(|| storage_error(error)))?;
        self.authorize(Access::List)?;
        for item in &page.items {
            (self.verify)(Access::Read(&item.id))?;
        }
        self.authorize(Access::List)?;
        Ok(page)
    }

    pub fn show(&self, id: &TaskId) -> Result<Task, Error> {
        self.authorize(Access::Read(id))?;
        let db = ProjectKnowledge::open_existing(self.project, true)
            .map_err(storage_error)?
            .ok_or_else(missing)?;
        let task = db
            .records()
            .snapshot(|| self.load(&db, id.clone()))
            .map_err(storage_error)?;
        self.authorize(Access::Read(id))?;
        task.ok_or_else(missing)
    }

    pub fn create(&self, id: &TaskId, draft: Draft) -> Result<WriteReceipt, Error> {
        self.save(id, draft, None)
    }

    pub fn edit(
        &self,
        id: &TaskId,
        draft: Draft,
        expected: &Revision,
    ) -> Result<WriteReceipt, Error> {
        self.save(id, draft, Some(expected))
    }

    fn save(
        &self,
        id: &TaskId,
        draft: Draft,
        expected: Option<&Revision>,
    ) -> Result<WriteReceipt, Error> {
        let access = expected.map_or(Access::Create(id), |_| Access::Edit(id));
        self.authorize(access)?;
        if !draft.valid() || draft.dependencies.contains(id) {
            return Err(invalid());
        }
        let key = id.key().map_err(storage_error)?;
        let family = graph::family().map_err(storage_error)?;
        let db = if expected.is_some() || draft.plan.is_some() || !self.write_guards.is_empty() {
            ProjectKnowledge::open_existing(self.project, false)
                .map_err(storage_error)?
                .ok_or_else(|| {
                    if !self.write_guards.is_empty() {
                        storage_error(StorageError::EvidenceStale)
                    } else if expected.is_some() {
                        storage_error(StorageError::Conflict)
                    } else {
                        Error::new(
                            "todo_dependency",
                            "The linked plan is not active in this project.",
                        )
                    }
                })?
        } else {
            ProjectKnowledge::open(self.project).map_err(storage_error)?
        };
        let records = db.records();
        let mut refusal = None;
        let receipt = records.atomic(|| {
            let mut stop = |error| {
                refusal = Some(error);
                StorageError::UnsafeLocation
            };
            self.authorize(access).map_err(&mut stop)?;
            db.verify_active_revisions(self.write_guards)?;
            let before = if let Some(expected) = expected {
                let current = graph::get(&db, id)?.ok_or(StorageError::Conflict)?;
                if &current.revision != expected {
                    return Err(StorageError::Conflict);
                }
                let owner = current.task.origin.as_ref().ok_or_else(|| stop(Error::new(
                    "todo_legacy", "Draft-era tasks without verified provenance cannot be edited through Todo.",
                )))?;
                if !self.actor.may_edit(owner) {
                    return Err(stop(denied()));
                }
                Some(current.task)
            } else {
                if records.get(&key)?.is_some() {
                    return Err(StorageError::Conflict);
                }
                if db.active_count(&family)? >= CAPACITY {
                    return Err(StorageError::Limit);
                }
                None
            };
            graph::validate(&db, id, &draft, before.as_ref(), &self.verify).map_err(&mut stop)?;
            let now = OffsetDateTime::now_utc();
            let saved = Stored {
                origin: before.as_ref().and_then(|value| value.origin.clone()).or_else(|| Some(self.actor.clone())),
                terminal_since_unix: terminal_since(before.as_ref(), draft.state, now.unix_timestamp()),
                updated_utc: now.date().to_string(),
                content: draft,
            };
            let value = serde_json::to_string(&saved).map_err(|_| StorageError::InvalidDatabase)?;
            self.authorize(access).map_err(&mut stop)?;
            let revision = records.put(&key, &value, expected)?;
            Ok(WriteReceipt { revision, active_tasks: db.active_count(&family)? })
        }).map_err(|error| refusal.unwrap_or_else(|| storage_error(error)))?;
        self.authorize(access).map_err(|_| {
            Error::new(
                "todo_outcome_unknown",
                "Authority changed after the write. Inspect the original task before retrying.",
            )
        })?;
        Ok(receipt)
    }

    fn load(&self, db: &ProjectKnowledge, id: TaskId) -> harmony_storage::Result<Option<Task>> {
        graph::get(db, &id)?
            .map(|row| {
                let stored = row.task;
                let ready = stored.origin.is_some()
                    && stored.content.state == State::Pending
                    && graph::prerequisites(db, &stored.content, &self.verify)?;
                let Draft {
                    title,
                    body,
                    state,
                    dependencies,
                    plan,
                } = stored.content;
                Ok(Task {
                    summary: Summary {
                        id,
                        title,
                        plan,
                        state,
                        ready,
                        updated_utc: stored.updated_utc,
                        terminal_since_unix: stored.terminal_since_unix,
                        origin: stored.origin,
                        revision: row.revision,
                    },
                    body,
                    dependencies,
                })
            })
            .transpose()
    }
}
