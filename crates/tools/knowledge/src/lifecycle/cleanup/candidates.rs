//! Select reversible retention candidates without changing the store.
use super::{ArchiveChanges, ArchiveTiming, Candidate, Reason};
use crate::{
    lifecycle::retention::DAY,
    records::model::{Id, Kind},
};
use harmony_core::knowledge::ProjectActor;
use harmony_storage::{Error as StorageError, Key, ProjectKnowledge};
use serde::Deserialize;
use std::collections::HashSet;

#[derive(Deserialize)]
struct TaskFact {
    origin: Option<ProjectActor>,
    state: Option<String>,
    plan: Option<String>,
    terminal_since_unix: Option<i64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PlanFact {
    origin: ProjectActor,
    changed_unix: i64,
    // Required (including explicit null): incomplete metadata never means draft.
    approved_revision: serde_json::Value,
    pending_review: bool,
}

fn due(since: i64, grace: i64, now: i64) -> bool {
    since >= 0
        && now
            .checked_sub(since)
            .is_some_and(|elapsed| elapsed >= grace)
}

pub(super) fn evaluate(
    db: &ProjectKnowledge,
    now: i64,
    timing: &ArchiveTiming,
) -> harmony_storage::Result<ArchiveChanges> {
    let count = db.active_count(&Key::parse("note-")?)?;
    let mut changes = ArchiveChanges {
        note_capacity_warning: (count >= 160).then_some(count),
        ..Default::default()
    };
    let mut linked = HashSet::new();
    let mut plans = Vec::new();
    for fact in db.lifecycle_facts()? {
        let id = Id::from_key(&fact.key).map_err(|_| StorageError::InvalidDatabase)?;
        match id.kind {
            Kind::Task => {
                // The link is relevant even when the task is not eligible.
                let meta: TaskFact = if fact.metadata == "null" {
                    continue;
                } else {
                    serde_json::from_str(&fact.metadata)
                        .map_err(|_| StorageError::InvalidDatabase)?
                };
                if let Some(plan) = meta.plan {
                    linked.insert(plan);
                }
                if meta.origin.is_some_and(|origin| origin.valid())
                    && matches!(meta.state.as_deref(), Some("completed" | "cancelled"))
                    && meta.terminal_since_unix.is_some_and(|since| {
                        due(since, i64::from(timing.task_archive_after_days) * DAY, now)
                    })
                {
                    changes.archives.push(Candidate {
                        kind: "task",
                        id: id.slug,
                        revision: fact.revision.as_str().into(),
                        reason: Reason::TerminalTask,
                    });
                }
            }
            Kind::Plan => plans.push((id.slug, fact)),
            _ => return Err(StorageError::InvalidDatabase),
        }
    }
    for (id, fact) in plans {
        if fact.metadata == "null" {
            continue;
        }
        let plan: PlanFact =
            serde_json::from_str(&fact.metadata).map_err(|_| StorageError::InvalidDatabase)?;
        // Leave a linked draft active until the plan workflow can review its
        // linked tasks explicitly. Never hide unfinished work in this pass.
        if plan.origin.valid()
            && plan.approved_revision.is_null()
            && plan.pending_review
            && !linked.contains(&id)
            && due(
                plan.changed_unix,
                i64::from(timing.draft_archive_after_days) * DAY,
                now,
            )
        {
            changes.archives.push(Candidate {
                kind: "plan",
                id,
                revision: fact.revision.as_str().into(),
                reason: Reason::InactiveDraft,
            });
        }
    }
    Ok(changes)
}
