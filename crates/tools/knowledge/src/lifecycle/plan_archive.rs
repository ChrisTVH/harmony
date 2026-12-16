//! Reviewed, atomic archival of a closed, rejected, or superseded plan and its active linked tasks.
use crate::{
    error::storage_error,
    lifecycle::retention::{archive_full, checked_archive_limit, fits_archive, retention},
    project::{Project, project_at, unchanged},
    records::model::{Id, Kind, invalid},
};
use harmony_core::{
    Error,
    knowledge::{ProjectActor, ProjectOperation},
};
use harmony_storage::{Error as StorageError, ProjectKnowledge, Revision};
use serde::{Deserialize, Serialize};
use std::path::Path;
use time::OffsetDateTime;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskState {
    Pending,
    InProgress,
    Completed,
    Cancelled,
}

#[derive(Debug, Eq, PartialEq, Serialize)]
pub struct Task {
    id: String,
    state: TaskState,
    revision: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Transition {
    Close,
    Reject,
    Supersede,
}

pub struct Request<'a> {
    pub transition: Transition,
    pub slug: &'a str,
    pub expected: &'a str,
    pub replacement: Option<ReplacementRequest<'a>>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReplacementRequest<'a> {
    pub id: &'a str,
    pub expected: &'a str,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct Replacement {
    id: String,
    title: String,
    revision: String,
    approved_revision: String,
}

#[derive(Debug, Eq, PartialEq, Serialize)]
pub struct Details {
    transition: Transition,
    id: String,
    title: String,
    revision: String,
    approved_revision: Option<String>,
    pending_revision: bool,
    replacement: Option<Replacement>,
    tasks: Vec<Task>,
    max_archived_records: u16,
}

impl Details {
    pub fn resources(&self) -> Vec<String> {
        std::iter::once(format!("plan:{}", self.id))
            .chain(self.tasks.iter().map(|task| format!("task:{}", task.id)))
            .collect()
    }
}

pub struct Preview {
    project: Project,
    details: Details,
}

impl Preview {
    pub fn details(&self) -> &Details {
        &self.details
    }
}

#[derive(Deserialize)]
struct ActivePlan {
    title: String,
    native: Option<NativePlan>,
}

#[derive(Deserialize)]
struct NativePlan {
    origin: ProjectActor,
    approved_revision: Option<String>,
    pending_review: bool,
}

fn read_plan(
    db: &ProjectKnowledge,
    plan: &Id,
    revision: &Revision,
) -> Result<(String, NativePlan), Error> {
    let header = db
        .active_plan_header(&plan.key()?)
        .map_err(storage_error)?
        .ok_or_else(|| storage_error(StorageError::Conflict))?;
    if &header.revision != revision {
        return Err(storage_error(StorageError::Conflict));
    }
    let ActivePlan { title, native } = serde_json::from_str(&header.value)
        .map_err(|_| storage_error(StorageError::InvalidDatabase))?;
    let native = native.filter(|value| value.origin.valid()).ok_or_else(|| {
        Error::new(
            "knowledge_plan_not_native",
            "Only native project plans support reviewed archival.",
        )
    })?;
    let approved_revision = native
        .approved_revision
        .as_deref()
        .map(Revision::parse)
        .transpose()
        .map_err(storage_error)?;
    if db
        .approved_plan_baseline_revision(&plan.slug)
        .map_err(storage_error)?
        != approved_revision
        || (approved_revision.is_none() && !native.pending_review)
    {
        return Err(storage_error(StorageError::InvalidDatabase));
    }
    Ok((title, native))
}

fn evaluate(
    db: &ProjectKnowledge,
    plan: &Id,
    revision: &Revision,
    transition: Transition,
    replacement: Option<ReplacementRequest<'_>>,
    max_archived_records: u16,
) -> Result<Details, Error> {
    let (title, native) = read_plan(db, plan, revision)?;
    let approved = native.approved_revision;
    match (transition, &approved) {
        (Transition::Close | Transition::Supersede, None) => {
            return Err(Error::new(
                "knowledge_plan_not_approved",
                "Only an active plan with an approved revision can be closed or superseded.",
            ));
        }
        (Transition::Reject, Some(_)) => {
            return Err(Error::new(
                "knowledge_plan_already_approved",
                "This plan has an approved baseline. Reject cannot archive it, even if a new revision is pending.",
            ));
        }
        _ => {}
    }
    let replacement = match (transition, replacement) {
        (Transition::Supersede, Some(next)) if next.id != plan.slug => {
            let next_plan = Id {
                kind: Kind::Plan,
                slug: next.id.into(),
            };
            let next_revision = Revision::parse(next.expected).map_err(|_| invalid())?;
            let (next_title, next_native) = read_plan(db, &next_plan, &next_revision)?;
            let approved_revision = next_native.approved_revision
                .filter(|_| !next_native.pending_review)
                .ok_or_else(|| Error::new(
                    "knowledge_replacement_not_approved",
                    "The replacement must be an active approved plan without a pending revision.",
                ))?;
            Some(Replacement {
                id: next.id.into(),
                title: next_title,
                revision: next.expected.into(),
                approved_revision,
            })
        }
        (Transition::Supersede, _) | (_, Some(_)) => return Err(invalid()),
        (_, None) => None,
    };
    let tasks = db
        .active_linked_tasks(&plan.slug)
        .map_err(storage_error)?
        .into_iter()
        .map(|row| {
            let id = Id::from_key(&row.key)?;
            let state = serde_json::from_value(serde_json::Value::String(row.state))
                .map_err(|_| storage_error(StorageError::InvalidDatabase))?;
            Ok(Task {
                id: id.slug,
                state,
                revision: row.revision.as_str().into(),
            })
        })
        .collect::<Result<Vec<_>, Error>>()?;
    Ok(Details {
        transition,
        id: plan.slug.clone(),
        title,
        revision: revision.as_str().into(),
        approved_revision: approved,
        pending_revision: native.pending_review,
        replacement,
        tasks,
        max_archived_records,
    })
}

fn check_actor(actor: &ProjectActor) -> Result<(), Error> {
    if actor.allows(ProjectOperation::ControlPlan) {
        Ok(())
    } else {
        Err(Error::new(
            "knowledge_denied",
            "Only the primary operator flow can archive a project plan.",
        ))
    }
}

pub fn preview(
    home: &Path,
    root: &Path,
    actor: &ProjectActor,
    request: Request<'_>,
    verify: impl Fn() -> Result<(), Error>,
    authorize: impl Fn(&[String]) -> Result<(), Error>,
) -> Result<Preview, Error> {
    check_actor(actor)?;
    let Request {
        transition,
        slug,
        expected,
        replacement,
    } = request;
    let plan = Id {
        kind: Kind::Plan,
        slug: slug.into(),
    };
    plan.key()?;
    let revision = Revision::parse(expected).map_err(|_| invalid())?;
    let limit = retention(home, &verify)?.max_archived_records;
    authorize(&[format!("plan:{slug}")])?;
    let project = project_at(root).map_err(storage_error)?;
    let db = ProjectKnowledge::open_existing(root, true)
        .map_err(storage_error)?
        .ok_or_else(|| storage_error(StorageError::Conflict))?;
    let mut refused = None;
    let details = db
        .records()
        .snapshot(|| {
            evaluate(&db, &plan, &revision, transition, replacement, limit).map_err(|error| {
                refused = Some(error);
                StorageError::Conflict
            })
        })
        .map_err(|error| refused.unwrap_or_else(|| storage_error(error)))?;
    authorize(&details.resources())?;
    checked_archive_limit(home, &verify, limit)?;
    if !fits_archive(&db, limit, details.tasks.len() + 1).map_err(storage_error)? {
        return Err(archive_full());
    }
    unchanged(root, &project).map_err(storage_error)?;
    Ok(Preview { project, details })
}

#[derive(Serialize)]
pub struct ReplacementReceipt {
    id: String,
    revision: String,
    approved_revision: String,
}

#[derive(Serialize)]
pub struct Receipt {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replacement: Option<ReplacementReceipt>,
    pub transition: Transition,
    pub id: String,
    pub archived_revision: String,
    pub archived_tasks: usize,
    pub unfinished_tasks: usize,
}

pub fn apply_reviewed(
    home: &Path,
    root: &Path,
    actor: &ProjectActor,
    reviewed: &Preview,
    verify: impl Fn() -> Result<(), Error>,
    authorize: impl Fn(&[String]) -> Result<(), Error>,
) -> Result<Receipt, Error> {
    check_actor(actor)?;
    let details = &reviewed.details;
    let plan = Id {
        kind: Kind::Plan,
        slug: details.id.clone(),
    };
    let project_key = plan.key()?;
    let revision = Revision::parse(&details.revision).map_err(storage_error)?;
    let resources = details.resources();
    let check = || {
        checked_archive_limit(home, &verify, details.max_archived_records)?;
        unchanged(root, &reviewed.project).map_err(storage_error)?;
        authorize(&resources)
    };
    check()?;
    let db = ProjectKnowledge::open_existing(root, false)
        .map_err(storage_error)?
        .ok_or_else(|| storage_error(StorageError::Conflict))?;
    let mut refused = None;
    let mut quota_refused = false;
    let archived_revision = db
        .records()
        .atomic(|| {
            let mut check = || {
                check().map_err(|error| {
                    refused = Some(error);
                    StorageError::UnsafeLocation
                })
            };
            check()?;
            let replacement = details.replacement.as_ref().map(|next| ReplacementRequest {
                id: &next.id,
                expected: &next.revision,
            });
            let live = evaluate(
                &db,
                &plan,
                &revision,
                details.transition,
                replacement,
                details.max_archived_records,
            )
            .map_err(|_| StorageError::Conflict)?;
            if &live != details {
                return Err(StorageError::Conflict);
            }
            if !fits_archive(&db, details.max_archived_records, live.tasks.len() + 1)? {
                quota_refused = true;
                return Err(StorageError::Limit);
            }
            let now = OffsetDateTime::now_utc().unix_timestamp();
            for task in &live.tasks {
                let key = Id {
                    kind: Kind::Task,
                    slug: task.id.clone(),
                }
                .key()
                .map_err(|_| StorageError::InvalidKey)?;
                db.archive_at(&key, &Revision::parse(&task.revision)?, now)?;
            }
            let reason = match live.transition {
                Transition::Close => "closed",
                Transition::Reject => "rejected",
                Transition::Supersede => "superseded",
            };
            let replacement = live
                .replacement
                .as_ref()
                .map(|next| format!("plan:{}", next.id));
            let new_revision =
                db.retire_at(&project_key, &revision, now, reason, replacement.as_deref())?;
            check()?;
            Ok(new_revision)
        })
        .map_err(|error| {
            if quota_refused {
                archive_full()
            } else {
                refused.unwrap_or_else(|| storage_error(error))
            }
        })?;
    if check().is_err() {
        return Err(Error::new(
            "knowledge_outcome_unknown",
            "Inspect the original project's archive before retrying this plan action.",
        ));
    }
    Ok(Receipt {
        replacement: details.replacement.as_ref().map(|next| ReplacementReceipt {
            id: next.id.clone(),
            revision: next.revision.clone(),
            approved_revision: next.approved_revision.clone(),
        }),
        transition: details.transition,
        id: details.id.clone(),
        archived_revision: archived_revision.as_str().into(),
        archived_tasks: details.tasks.len(),
        unfinished_tasks: details
            .tasks
            .iter()
            .filter(|task| matches!(task.state, TaskState::Pending | TaskState::InProgress))
            .count(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::Cell, fs};

    fn ok<T>(result: Result<T, Error>) -> T {
        result.unwrap_or_else(|error| panic!("{}", error.message))
    }

    #[test]
    fn a_revoked_closure_rolls_back_the_plan_and_every_task() {
        let root = std::env::temp_dir().join(format!(
            "harmony-close-plan-{}-{}",
            std::process::id(),
            OffsetDateTime::now_utc().unix_timestamp_nanos()
        ));
        fs::create_dir(&root).unwrap();
        let db = ProjectKnowledge::open(&root).unwrap();
        let records = db.records();
        let key = |value| harmony_storage::Key::parse(value).unwrap();
        let plan = key("plan-release");
        let a = key("task-a");
        let b = key("task-b");
        records.put(&key("planbase-release"), r#"{"content":{"title":"Release","body":"Approved"},
            "revision":"abcdabcdabcdabcdabcdabcdabcdabcd","approved_by":{"type":"primary","id":"operator"}}"#, None).unwrap();
        let revision = records.put(&plan, r#"{"content":{"title":"Release","body":"Plan"},
            "native":{"origin":{"type":"primary","id":"operator"},"approved_revision":"abcdabcdabcdabcdabcdabcdabcdabcd","pending_review":false}}"#, None).unwrap();
        records.put(&a, r#"{"content":{"title":"Follow-up","body":"Task","state":"pending","plan":"release"}}"#, None).unwrap();
        records.put(&b, r#"{"content":{"title":"Test result","body":"Task","state":"completed","plan":"release"}}"#, None).unwrap();
        let actor = ProjectActor::Primary("operator".into());
        let worker = ProjectActor::Secondary("worker".into());
        let permit = |_: &[String]| Ok(());
        assert!(
            matches!(preview(&root, &root, &worker, Request { transition: Transition::Close, slug: "release", expected: revision.as_str(), replacement: None }, || Ok(()), permit),
            Err(error) if error.code == "knowledge_denied")
        );
        let config = root.join(".pi/harmony");
        fs::create_dir_all(&config).unwrap();
        let prefs = config.join("preferences.toml");
        let set_limit = |max| {
            fs::write(
                &prefs,
                format!("version = 1\n[knowledge_retention]\nmax_archived_records = {max}\n"),
            )
            .unwrap()
        };
        set_limit(2);
        assert!(matches!(preview(&root, &root, &actor,
            Request { transition: Transition::Close, slug: "release", expected: revision.as_str(), replacement: None },
            || Ok(()), permit), Err(error) if error.code == "knowledge_archive_full"));
        assert_eq!(db.archived_record_count().unwrap(), 0);
        set_limit(3);
        let reviewed = ok(preview(
            &root,
            &root,
            &actor,
            Request {
                transition: Transition::Close,
                slug: "release",
                expected: revision.as_str(),
                replacement: None,
            },
            || Ok(()),
            permit,
        ));
        let calls = Cell::new(0);
        let revoke = || {
            calls.set(calls.get() + 1);
            if calls.get() == 3 {
                Err(Error::new("revoked", "Approval revoked."))
            } else {
                Ok(())
            }
        };
        assert!(
            matches!(apply_reviewed(&root, &root, &actor, &reviewed, revoke, permit),
            Err(error) if error.code == "revoked")
        );
        assert_eq!(calls.get(), 3);
        for key in [&plan, &a, &b] {
            assert!(db.get_active(key).unwrap().is_some());
            assert!(db.get_archived(key).unwrap().is_none());
        }
        let note = key("note-reservation");
        let note_revision = records
            .put(&note, r#"{"content":{"title":"Old","body":"Note"}}"#, None)
            .unwrap();
        let archived_note = db.archive_at(&note, &note_revision, 1).unwrap();
        assert_eq!(
            apply_reviewed(&root, &root, &actor, &reviewed, || Ok(()), permit)
                .err()
                .unwrap()
                .code,
            "knowledge_archive_full"
        );
        assert_eq!(db.archived_record_count().unwrap(), 1);
        assert!(
            [&plan, &a, &b]
                .iter()
                .all(|key| db.get_active(key).unwrap().is_some())
        );
        db.restore(&note, &archived_note, &key("note-"), 200)
            .unwrap();
        let receipt = ok(apply_reviewed(
            &root,
            &root,
            &actor,
            &reviewed,
            || Ok(()),
            permit,
        ));
        assert_eq!(receipt.archived_tasks, 2);
        assert_eq!(receipt.unfinished_tasks, 1);
        let details = db.archived_details(&plan).unwrap().unwrap();
        assert_eq!(details.retirement_reason.as_deref(), Some("closed"));
        assert!(details.replacement.is_none());
        let archived = db.archived_page(None, 8).unwrap();
        assert_eq!(archived.len(), 3);
        assert!(
            archived
                .iter()
                .all(|entry| entry.archived_at_unix == archived[0].archived_at_unix)
        );
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }
}
