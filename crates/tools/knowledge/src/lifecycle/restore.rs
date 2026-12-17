//! Archived record discovery and reviewed restoration for a verified project.
use crate::{
    error::storage_error,
    lifecycle::retention::allowed,
    project::{Project, project_at, unchanged},
    records::model::{format_resource, parse_resource},
};
use harmony_core::Error;
use harmony_storage::{
    ArchivedDetails, ArchivedEntry, Error as StorageError, ProjectKnowledge, Revision,
};
use serde::Serialize;
use std::path::Path;
use time::OffsetDateTime;

const PAGE: usize = 16;
const SCAN_LIMIT: usize = 1024;

fn date(entry: &ArchivedEntry) -> Option<String> {
    entry
        .archived_at_unix
        .and_then(|time| OffsetDateTime::from_unix_timestamp(time).ok())
        .map(|stamp| stamp.date().to_string())
}

#[derive(Serialize)]
pub struct Item {
    resource: String,
    archived_utc: Option<String>,
}

#[derive(Default, Serialize)]
pub struct Page {
    items: Vec<Item>,
    next_after: Option<String>,
}

pub fn list(
    home: &Path,
    root: &Path,
    after: Option<&str>,
    verify: impl Fn() -> Result<(), Error>,
    mut visible: impl FnMut(&str) -> Result<bool, Error>,
    token: impl Fn(&ArchivedEntry) -> String,
) -> Result<Page, Error> {
    let (mut cursor, resume) = match after {
        Some(raw)
            if raw.len() == 65
                && raw.starts_with('a')
                && raw[1..]
                    .bytes()
                    .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)) =>
        {
            (None, Some(raw))
        }
        Some(value) => (Some(parse_resource(value)?.key()?), None),
        None => (None, None),
    };
    allowed(home, &verify)?;
    let project = project_at(root).map_err(storage_error)?;
    let Some(db) = ProjectKnowledge::open_existing(root, true).map_err(storage_error)? else {
        return Ok(Page::default());
    };
    let mut refusal = None;
    let page = db
        .records()
        .snapshot(|| {
            if let Some(resume) = resume {
                // Resolve only index metadata. Cap work independently of the
                // current retention setting (lowering it preserves archives).
                let mut matched = false;
                for _ in 0..=10_000 / 64 {
                    let rows = db.archived_page(cursor.as_ref(), 64)?;
                    if let Some(entry) = rows.iter().find(|row| token(row) == resume) {
                        cursor = Some(entry.key.clone());
                        matched = true;
                        break;
                    }
                    if rows.len() < 64 {
                        return Err(StorageError::Conflict);
                    }
                    cursor = rows.last().map(|entry| entry.key.clone());
                }
                if !matched {
                    return Err(StorageError::Conflict);
                }
            }
            let mut page = Page::default();
            for index in 0..(SCAN_LIMIT / 64) {
                let rows = db.archived_page(cursor.as_ref(), 64)?;
                let complete = rows.len() < 64;
                cursor = rows.last().map(|entry| entry.key.clone());
                if !complete
                    && index + 1 == SCAN_LIMIT / 64
                    && !db.archived_page(cursor.as_ref(), 1)?.is_empty()
                {
                    page.next_after = rows.last().map(&token);
                }
                for entry in rows {
                    let Some(resource) = format_resource(&entry.key) else {
                        continue;
                    };
                    if !visible(&resource).map_err(|error| {
                        refusal = Some(error);
                        StorageError::UnsafeLocation
                    })? {
                        continue;
                    }
                    if page.items.len() == PAGE {
                        page.next_after = page.items.last().map(|item| item.resource.clone());
                        return Ok(page);
                    }
                    page.items.push(Item {
                        resource,
                        archived_utc: date(&entry),
                    });
                }
                if complete {
                    return Ok(page);
                }
            }
            Ok(page)
        })
        .map_err(|error| refusal.unwrap_or_else(|| storage_error(error)))?;
    allowed(home, &verify)?;
    unchanged(root, &project).map_err(storage_error)?;
    Ok(page)
}

#[derive(Serialize)]
pub struct Details {
    pub resource: String,
    pub revision: String,
    pub title: String,
    pub archived_utc: Option<String>,
    pub linked_plan: Option<String>,
    pub retirement_reason: Option<String>,
    pub replacement: Option<String>,
}

pub struct RestorePreview {
    project: Project,
    details: Details,
}

impl RestorePreview {
    pub fn details(&self) -> &Details {
        &self.details
    }
}

pub fn preview(
    home: &Path,
    root: &Path,
    resource: &str,
    verify: impl Fn() -> Result<(), Error>,
    authorize: impl Fn(&str, Option<&str>) -> Result<(), Error>,
) -> Result<RestorePreview, Error> {
    let id = parse_resource(resource)?;
    allowed(home, &verify)?;
    authorize(resource, None)?;
    let project = project_at(root).map_err(storage_error)?;
    let missing = || {
        Error::new(
            "knowledge_missing",
            "No matching archived Knowledge record.",
        )
    };
    let db = ProjectKnowledge::open_existing(root, true)
        .map_err(storage_error)?
        .ok_or_else(missing)?;
    let ArchivedDetails {
        entry,
        title,
        linked_plan,
        retirement_reason,
        replacement,
    } = db
        .archived_details(&id.key()?)
        .map_err(storage_error)?
        .ok_or_else(missing)?;
    let linked_plan = linked_plan.map(|slug| format!("plan:{slug}"));
    if let Some(plan) = &linked_plan {
        parse_resource(plan)?;
    }
    authorize(resource, linked_plan.as_deref())?;
    // Historical links are never needed to restore the original record.
    // An unreadable or malformed replacement is omitted from the operator view.
    let replacement = replacement
        .filter(|next| parse_resource(next).is_ok() && authorize(resource, Some(next)).is_ok());
    allowed(home, &verify)?;
    unchanged(root, &project).map_err(storage_error)?;
    Ok(RestorePreview {
        project,
        details: Details {
            resource: resource.into(),
            revision: entry.revision.as_str().into(),
            title,
            archived_utc: date(&entry),
            linked_plan,
            retirement_reason,
            replacement,
        },
    })
}

pub fn apply_reviewed(
    home: &Path,
    root: &Path,
    reviewed: &RestorePreview,
    verify: impl Fn() -> Result<(), Error>,
    authorize: impl Fn(&str, Option<&str>) -> Result<(), Error>,
) -> Result<String, Error> {
    let check = || {
        allowed(home, &verify)?;
        unchanged(root, &reviewed.project).map_err(storage_error)?;
        authorize(
            &reviewed.details.resource,
            reviewed.details.linked_plan.as_deref(),
        )
    };
    check()?;
    let id = parse_resource(&reviewed.details.resource)?;
    let db = ProjectKnowledge::open_existing(root, false)
        .map_err(storage_error)?
        .ok_or_else(|| storage_error(StorageError::Conflict))?;
    let expected = Revision::parse(&reviewed.details.revision).map_err(storage_error)?;
    let mut refusal = None;
    let revision = db
        .restore_verified(
            &id.key()?,
            &expected,
            &id.kind.prefix()?,
            id.kind.capacity(),
            || {
                check().map_err(|error| {
                    refusal = Some(error);
                    StorageError::UnsafeLocation
                })
            },
        )
        .map_err(|error| {
            refusal.unwrap_or_else(|| match error {
                StorageError::Limit => Error::new(
                    "knowledge_limit",
                    "The active family is full. No record was restored.",
                ),
                StorageError::TaskDependenciesChanged => Error::new(
                    "knowledge_task_dependencies_changed",
                    "A prerequisite is missing or no longer in the same plan. The task remains archived.",
                ),
                StorageError::LinkedPlanInactive => Error::new(
                    "knowledge_linked_plan_inactive",
                    "Restore the linked plan before restoring this task.",
                ),
                _ => storage_error(error),
            })
        })?;
    if check().is_err() {
        return Err(Error::new(
            "knowledge_outcome_unknown",
            "Inspect the original project's record before retrying restoration.",
        ));
    }
    Ok(revision.as_str().into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use harmony_storage::Key;
    use serde_json::json;
    use std::{cell::Cell, fs};

    fn verified<T>(result: Result<T, Error>) -> T {
        result.unwrap_or_else(|error| panic!("{}", error.message))
    }

    #[test]
    fn restore_rechecks_link_authority_and_preserves_the_archive_on_refusal() {
        let root = std::env::temp_dir().join(format!(
            "harmony-restore-{}-{}",
            std::process::id(),
            OffsetDateTime::now_utc().unix_timestamp_nanos()
        ));
        fs::create_dir(&root).unwrap();
        let db = ProjectKnowledge::open(&root).unwrap();
        let task = Key::parse("task-linked").unwrap();
        let plan = Key::parse("plan-release").unwrap();
        let plan_revision = db
            .records()
            .put(
                &plan,
                &json!({"content":{"title":"Release","body":"Draft"}}).to_string(),
                None,
            )
            .unwrap();
        let task_revision = db
            .records()
            .put(
                &task,
                &json!({"content":{"title":"Verify","body":"Fixture","plan":"release"}})
                    .to_string(),
                None,
            )
            .unwrap();
        let archive = db.archive_at(&task, &task_revision, 500).unwrap();
        db.archive_at(&plan, &plan_revision, 500).unwrap();
        let permit = |_: &str, _: Option<&str>| Ok(());
        let refused = |_: &str, plan: Option<&str>| {
            if plan.is_some() {
                Err(Error::new("fixture_denied", "Linked plan is private."))
            } else {
                Ok(())
            }
        };
        assert!(
            matches!(preview(&root, &root, "task:linked", || Ok(()), refused), Err(error) if error.code == "fixture_denied")
        );
        let reviewed = verified(preview(&root, &root, "task:linked", || Ok(()), permit));
        assert!(
            matches!(apply_reviewed(&root, &root, &reviewed, || Ok(()), permit), Err(error) if error.code == "knowledge_linked_plan_inactive")
        );
        assert_eq!(db.get_archived(&task).unwrap().unwrap().revision, archive);
        let reviewed_plan = verified(preview(&root, &root, "plan:release", || Ok(()), permit));
        verified(apply_reviewed(
            &root,
            &root,
            &reviewed_plan,
            || Ok(()),
            permit,
        ));

        let calls = Cell::new(0);
        let revoke = || {
            calls.set(calls.get() + 1);
            if calls.get() == 3 {
                Err(Error::new("revoked", "Operator revoked restore authority."))
            } else {
                Ok(())
            }
        };
        assert!(
            matches!(apply_reviewed(&root, &root, &reviewed, revoke, permit), Err(error) if error.code == "revoked")
        );
        assert!(db.get_active(&task).unwrap().is_none());
        assert_eq!(db.get_archived(&task).unwrap().unwrap().revision, archive);

        verified(apply_reviewed(&root, &root, &reviewed, || Ok(()), permit));
        assert!(db.get_active(&task).unwrap().is_some());
        assert!(
            matches!(apply_reviewed(&root, &root, &reviewed, || Ok(()), permit), Err(error) if error.code == "knowledge_stale")
        );
        drop(db);
        fs::remove_dir_all(&root).unwrap();
    }
}

#[cfg(test)]
mod dependencies_tests {
    use super::*;
    use harmony_storage::Key;

    #[test]
    fn archived_dependent_cannot_reenter_with_a_cross_plan_prerequisite() {
        let root = std::env::temp_dir().join(format!(
            "harmony-restore-deps-{}-{}",
            std::process::id(),
            OffsetDateTime::now_utc().unix_timestamp_nanos()
        ));
        std::fs::create_dir(&root).unwrap();
        let db = ProjectKnowledge::open(&root).unwrap();
        let records = db.records();
        let key = |text| Key::parse(text).unwrap();
        let p = key("plan-release");
        let q = key("plan-other");
        let pre = key("task-pre");
        let dep = key("task-dependent");
        records
            .put(&p, r#"{"content":{"title":"Release","body":"Plan"}}"#, None)
            .unwrap();
        records
            .put(&q, r#"{"content":{"title":"Other","body":"Plan"}}"#, None)
            .unwrap();
        let before = records
            .put(
                &pre,
                r#"{"content":{"title":"First","body":"Task","plan":"release"}}"#,
                None,
            )
            .unwrap();
        let dependent = records.put(&dep, r#"{"content":{"title":"Second","body":"Task","plan":"release","dependencies":["pre"]}}"#, None).unwrap();
        let archived = db.archive_at(&dep, &dependent, 500).unwrap();
        records
            .put(
                &pre,
                r#"{"content":{"title":"First","body":"Task","plan":"other"}}"#,
                Some(&before),
            )
            .unwrap();
        let permit = |_: &str, _: Option<&str>| Ok(());
        let reviewed = preview(&root, &root, "task:dependent", || Ok(()), permit)
            .unwrap_or_else(|error| panic!("{}", error.message));
        assert!(
            matches!(apply_reviewed(&root, &root, &reviewed, || Ok(()), permit),
            Err(error) if error.code == "knowledge_task_dependencies_changed")
        );
        assert!(db.get_active(&dep).unwrap().is_none());
        assert_eq!(db.get_archived(&dep).unwrap().unwrap().revision, archived);
        drop(db);
        std::fs::remove_dir_all(root).unwrap();
    }
}
