//! Same-plan dependency checks. Call under the project writer transaction.
use std::collections::BTreeSet;

use harmony_core::{Error, knowledge::record_visible};
use harmony_storage::{Error as StorageError, Key, ProjectKnowledge, Revision};

use crate::model::{Access, CAPACITY, Draft, State, Stored, TaskId, storage_error};

pub(crate) fn family() -> harmony_storage::Result<Key> {
    Key::parse("task-")
}

pub(crate) struct Record {
    pub task: Stored,
    pub revision: Revision,
}

pub(crate) fn get(db: &ProjectKnowledge, id: &TaskId) -> harmony_storage::Result<Option<Record>> {
    db.get_active(&id.key()?)?
        .map(|row| {
            Ok(Record {
                task: Stored::decode(&row.value)?,
                revision: row.revision,
            })
        })
        .transpose()
}

fn blocked() -> Error {
    Error::new(
        "todo_blocked",
        "Finish the active prerequisites before starting or completing this task.",
    )
}

fn invalid_dependency() -> Error {
    Error::new(
        "todo_dependency",
        "Dependencies must be active, acyclic tasks in the same plan.",
    )
}

/// Readiness uses live records, never the archived prerequisite's old state.
/// An inaccessible prerequisite is not ready, and its metadata is not disclosed.
pub(crate) fn prerequisites(
    db: &ProjectKnowledge,
    draft: &Draft,
    verify: &impl Fn(Access<'_>) -> Result<(), Error>,
) -> Result<bool, Error> {
    if let Some(plan) = &draft.plan
        && (!record_visible(verify(Access::ReadPlan(plan)))?
            || db
                .get_active(&plan.key().map_err(storage_error)?)
                .map_err(storage_error)?
                .is_none())
    {
        return Ok(false);
    }
    for id in &draft.dependencies {
        if !record_visible(verify(Access::Read(id)))? {
            return Ok(false);
        }
        let Some(target) = get(db, id).map_err(storage_error)? else {
            return Ok(false);
        };
        if target.task.content.state != State::Completed || target.task.content.plan != draft.plan {
            return Ok(false);
        }
    }
    Ok(true)
}

pub(crate) fn validate(
    db: &ProjectKnowledge,
    id: &TaskId,
    draft: &Draft,
    before: Option<&Stored>,
    verify: &impl Fn(Access<'_>) -> Result<(), Error>,
) -> Result<(), Error> {
    let changed_links = before.is_none_or(|old| {
        old.content.plan != draft.plan || old.content.dependencies != draft.dependencies
    });
    if changed_links {
        if let Some(plan) = &draft.plan {
            verify(Access::ReadPlan(plan))?;
            if db
                .get_active(&plan.key().map_err(storage_error)?)
                .map_err(storage_error)?
                .is_none()
            {
                return Err(invalid_dependency());
            }
        }
        if before.is_some_and(|old| old.content.plan != draft.plan)
            && has_active_dependents(db, id).map_err(storage_error)?
        {
            return Err(Error::new(
                "todo_plan_linked",
                "Unlink dependent tasks before moving this task to another plan.",
            ));
        }
        let mut work = draft.dependencies.clone();
        let mut seen: BTreeSet<_> = work.iter().cloned().collect();
        while let Some(next) = work.pop() {
            if &next == id || seen.len() > CAPACITY {
                return Err(invalid_dependency());
            }
            verify(Access::Read(&next))?;
            let target = get(db, &next)
                .map_err(storage_error)?
                .ok_or_else(invalid_dependency)?;
            if target.task.content.plan != draft.plan {
                return Err(invalid_dependency());
            }
            for dependency in target.task.content.dependencies {
                if seen.insert(dependency.clone()) {
                    work.push(dependency);
                }
            }
        }
    }
    if matches!(draft.state, State::InProgress | State::Completed)
        && (changed_links || before.is_none_or(|old| old.content.state != draft.state))
        && !prerequisites(db, draft, verify)?
    {
        return Err(blocked());
    }
    Ok(())
}

fn has_active_dependents(db: &ProjectKnowledge, target: &TaskId) -> harmony_storage::Result<bool> {
    let family = family()?;
    let mut after = None;
    let mut scanned = 0;
    loop {
        let rows = db.list_active_family(&family, after.as_ref(), 64)?;
        for row in &rows {
            scanned += 1;
            if scanned > CAPACITY {
                return Err(StorageError::InvalidDatabase);
            }
            let id = TaskId::from_key(&row.key)?;
            if let Some(record) = get(db, &id)?
                && record.task.content.dependencies.contains(target)
            {
                return Ok(true);
            }
        }
        if rows.len() < 64 {
            return Ok(false);
        }
        after = rows.into_iter().last().map(|row| row.key);
    }
}
