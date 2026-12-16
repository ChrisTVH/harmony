//! Reviewed purge of isolated archives past their recovery window.
use crate::{
    cleanup::{DAY, Project, allowed, project_at, retention},
    dispatch::storage_error,
    model::{Id, Kind},
    restore::{id, resource, unchanged},
};
use harmony_core::Error;
use harmony_storage::{ArchivedEntry, Error as StorageError, Key, ProjectKnowledge, Revision};
use serde::Serialize;
use std::path::Path;
use time::OffsetDateTime;

const PAGE: usize = 16;
const SCAN_PAGE: usize = 64;
const SCAN_PAGES: usize = 16;

#[derive(Eq, PartialEq, Serialize)]
pub struct Candidate {
    resource: String,
    revision: String,
    archived_utc: String,
    archived_at_unix: i64,
    baseline_revision: Option<String>,
}

#[derive(Eq, PartialEq, Serialize)]
pub struct Page {
    items: Vec<Candidate>,
    next_after: Option<String>,
    scan_limited: bool,
    purge_after_days: u16,
}

impl Page {
    fn empty(purge_after_days: u16) -> Self {
        Self {
            items: Vec::new(),
            next_after: None,
            scan_limited: false,
            purge_after_days,
        }
    }
}

enum Selection {
    Page { after: Option<i64> },
    Early { exact: Key },
    Group { plan: Key },
}

impl Selection {
    fn window(&self, now: i64, purge_after_days: u16) -> (i64, i64) {
        let boundary = now.saturating_sub(i64::from(purge_after_days) * DAY);
        match self {
            Self::Page { .. } | Self::Group { .. } => (0, boundary),
            Self::Early { .. } => (boundary.saturating_add(1).max(0), now),
        }
    }
}

pub struct Review {
    project: Project,
    selection: Selection,
    page: Page,
}

impl Review {
    pub fn page(&self) -> &Page {
        &self.page
    }
}

pub fn preview(
    home: &Path,
    root: &Path,
    after: Option<&str>,
    verify: impl Fn() -> Result<(), Error>,
    visible: impl Fn(&str) -> bool,
) -> Result<Review, Error> {
    preview_at(
        home,
        root,
        after,
        OffsetDateTime::now_utc().unix_timestamp(),
        verify,
        visible,
    )
}

pub fn preview_early(
    home: &Path,
    root: &Path,
    target: &str,
    verify: impl Fn() -> Result<(), Error>,
    visible: impl Fn(&str) -> bool,
) -> Result<Review, Error> {
    let exact = id(target)?.key()?;
    review_at(
        home,
        root,
        Selection::Early { exact },
        OffsetDateTime::now_utc().unix_timestamp(),
        verify,
        visible,
    )
}

pub fn preview_group(
    home: &Path,
    root: &Path,
    target: &str,
    verify: impl Fn() -> Result<(), Error>,
    visible: impl Fn(&str) -> bool,
) -> Result<Review, Error> {
    let plan = id(target)?;
    if plan.kind != Kind::Plan {
        return Err(crate::model::invalid());
    }
    review_at(
        home,
        root,
        Selection::Group { plan: plan.key()? },
        OffsetDateTime::now_utc().unix_timestamp(),
        verify,
        visible,
    )
}

fn preview_at(
    home: &Path,
    root: &Path,
    after: Option<&str>,
    now: i64,
    verify: impl Fn() -> Result<(), Error>,
    visible: impl Fn(&str) -> bool,
) -> Result<Review, Error> {
    let after = after
        .map(|value| {
            let position = value
                .strip_prefix('p')
                .and_then(|value| value.parse::<i64>().ok())
                .filter(|position| *position > 0)
                .ok_or_else(crate::model::invalid)?;
            if format!("p{position}") != value {
                return Err(crate::model::invalid());
            }
            Ok(position)
        })
        .transpose()?;
    review_at(home, root, Selection::Page { after }, now, verify, visible)
}

fn check_window(
    home: &Path,
    verify: &impl Fn() -> Result<(), Error>,
    expected: u16,
) -> Result<(), Error> {
    if retention(home, verify)?.purge_after_days == expected {
        Ok(())
    } else {
        Err(storage_error(StorageError::Conflict))
    }
}

fn review_at(
    home: &Path,
    root: &Path,
    selection: Selection,
    now: i64,
    verify: impl Fn() -> Result<(), Error>,
    visible: impl Fn(&str) -> bool,
) -> Result<Review, Error> {
    let days = retention(home, &verify)?.purge_after_days;
    let project = project_at(root).map_err(storage_error)?;
    let page = match ProjectKnowledge::open_existing(root, true).map_err(storage_error)? {
        Some(db) => db
            .records()
            .snapshot(|| evaluate(&db, &selection, now, days, &visible))
            .map_err(storage_error)?,
        None => Page::empty(days),
    };
    check_window(home, &verify, days)?;
    unchanged(root, &project).map_err(storage_error)?;
    Ok(Review {
        project,
        selection,
        page,
    })
}

fn candidate(
    db: &ProjectKnowledge,
    entry: ArchivedEntry,
    visible: &impl Fn(&str) -> bool,
    isolated: bool,
) -> harmony_storage::Result<Option<Candidate>> {
    let Some(label) = resource(&entry.key) else {
        return Ok(None);
    };
    if !visible(&label) {
        return Ok(None);
    }
    let Some(stamp) = entry.archived_at_unix else {
        return Ok(None);
    };
    let Some(date) = OffsetDateTime::from_unix_timestamp(stamp)
        .ok()
        .map(|value| value.date())
    else {
        return Ok(None);
    };
    let item = Id::from_key(&entry.key).map_err(|_| StorageError::InvalidDatabase)?;
    let referenced = isolated
        && match item.kind {
            Kind::Note => false,
            Kind::Task => db.has_task_dependents(&item.slug)?,
            Kind::Plan => db.has_linked_plan_tasks(&item.slug)?,
            Kind::Evidence => return Ok(None),
        };
    if referenced {
        return Ok(None);
    }
    let baseline_revision = if item.kind == Kind::Plan {
        db.plan_baseline_storage_revision(&item.slug)?
            .map(|revision| revision.as_str().into())
    } else {
        None
    };
    Ok(Some(Candidate {
        resource: label,
        revision: entry.revision.as_str().into(),
        archived_utc: date.to_string(),
        archived_at_unix: stamp,
        baseline_revision,
    }))
}

fn evaluate_group(
    db: &ProjectKnowledge,
    plan: &Key,
    cutoff: i64,
    purge_after_days: u16,
    visible: &impl Fn(&str) -> bool,
) -> harmony_storage::Result<Page> {
    let mut page = Page::empty(purge_after_days);
    let Some(head) = group_member(db, plan, cutoff, visible)? else {
        return Ok(page);
    };
    let id = Id::from_key(plan).map_err(|_| StorageError::InvalidDatabase)?;
    let tasks = db.plan_task_group(&id.slug)?;
    if tasks.is_empty() || db.has_external_plan_dependencies(&id.slug)? {
        return Ok(page);
    }
    page.items.push(head);
    for key in tasks {
        let Some(task) = group_member(db, &key, cutoff, visible)? else {
            // Do not expose IDs or counts for denied members, nor offer a partial group.
            return Ok(Page::empty(purge_after_days));
        };
        page.items.push(task);
    }
    Ok(page)
}

fn group_member(
    db: &ProjectKnowledge,
    key: &Key,
    cutoff: i64,
    visible: &impl Fn(&str) -> bool,
) -> harmony_storage::Result<Option<Candidate>> {
    let Some(entry) = db.dated_archive(key)?.filter(|entry| {
        entry
            .archived_at_unix
            .is_some_and(|stamp| (0..=cutoff).contains(&stamp))
    }) else {
        return Ok(None);
    };
    candidate(db, entry, visible, false)
}

fn evaluate(
    db: &ProjectKnowledge,
    selection: &Selection,
    now: i64,
    purge_after_days: u16,
    visible: &impl Fn(&str) -> bool,
) -> harmony_storage::Result<Page> {
    let (from, cutoff) = selection.window(now, purge_after_days);
    let mut page = Page::empty(purge_after_days);
    let mut cursor = match selection {
        Selection::Early { exact } => {
            if let Some(entry) = db.dated_archive(exact)?.filter(|entry| {
                entry
                    .archived_at_unix
                    .is_some_and(|stamp| (from..=cutoff).contains(&stamp))
            }) && let Some(item) = candidate(db, entry, visible, true)?
            {
                page.items.push(item);
            }
            return Ok(page);
        }
        Selection::Group { plan } => {
            return evaluate_group(db, plan, cutoff, purge_after_days, visible);
        }
        Selection::Page { after } => *after,
    };
    let mut last_included = None;
    for _ in 0..SCAN_PAGES {
        let rows = db.dated_archives_page(cursor, cutoff, SCAN_PAGE)?;
        let complete = rows.len() < SCAN_PAGE;
        for (position, entry) in rows {
            cursor = Some(position);
            let Some(item) = candidate(db, entry, visible, true)? else {
                continue;
            };
            if page.items.len() == PAGE {
                page.next_after = last_included.map(|position| format!("p{position}"));
                return Ok(page);
            }
            last_included = Some(position);
            page.items.push(item);
        }
        if complete {
            return Ok(page);
        }
    }
    page.scan_limited = true;
    page.next_after = cursor.map(|position| format!("p{position}"));
    Ok(page)
}

#[derive(Serialize)]
pub struct Receipt {
    purged: usize,
    compacted: bool,
}

pub fn apply_reviewed(
    home: &Path,
    root: &Path,
    review: &Review,
    verify: impl Fn() -> Result<(), Error>,
    visible: impl Fn(&str) -> bool,
) -> Result<Receipt, Error> {
    if review.page.items.is_empty() {
        return Err(Error::new(
            "knowledge_purge_empty",
            "There are no reviewed records to purge.",
        ));
    }
    let days = review.page.purge_after_days;
    let check_project = || unchanged(root, &review.project).map_err(storage_error);
    let check = || {
        check_window(home, &verify, days)?;
        check_project()
    };
    check()?;
    let db = ProjectKnowledge::open_existing(root, false)
        .map_err(storage_error)?
        .ok_or_else(|| storage_error(StorageError::Conflict))?;
    let now = OffsetDateTime::now_utc().unix_timestamp();
    let (from, cutoff) = review.selection.window(now, days);
    let mut refused = None;
    db.records()
        .atomic(|| {
            let mut check = || {
                check().map_err(|error| {
                    refused = Some(error);
                    StorageError::UnsafeLocation
                })
            };
            check()?;
            if evaluate(&db, &review.selection, now, days, &visible)? != review.page {
                return Err(StorageError::Conflict);
            }
            for candidate in &review.page.items {
                let item = id(&candidate.resource).map_err(|_| StorageError::InvalidKey)?;
                let key = item.key().map_err(|_| StorageError::InvalidKey)?;
                db.purge_archived_at(&key, &Revision::parse(&candidate.revision)?, from, cutoff)?;
                if let Some(revision) = &candidate.baseline_revision {
                    let key = Key::parse(&format!("planbase-{}", item.slug))?;
                    db.records().remove(&key, &Revision::parse(revision)?)?;
                }
            }
            check()?;
            Ok(())
        })
        .map_err(|error| refused.unwrap_or_else(|| storage_error(error)))?;
    if allowed(home, &verify).is_err() || check_project().is_err() {
        return Err(Error::new(
            "knowledge_outcome_unknown",
            "Inspect the original project's archives before retrying a purge.",
        ));
    }
    let compacted = db.compact_after_purge().is_ok();
    Ok(Receipt {
        purged: review.page.items.len(),
        compacted,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use harmony_storage::{Key, KnowledgeRetention};
    use serde_json::json;
    use std::fs;

    fn default_days() -> u16 {
        KnowledgeRetention::default().purge_after_days
    }

    fn default_window() -> i64 {
        i64::from(default_days()) * DAY
    }

    #[test]
    fn preview_uses_archive_age_and_keeps_referenced_or_hidden_rows_out() {
        let root = std::env::temp_dir().join(format!(
            "harmony-preview-purge-{}-{}",
            std::process::id(),
            OffsetDateTime::now_utc().unix_timestamp_nanos()
        ));
        fs::create_dir(&root).unwrap();
        let db = ProjectKnowledge::open(&root).unwrap();
        let at = 100;
        let put = |key: &str, extra: serde_json::Value, archived_at| {
            let mut content = json!({"title":"Fixture", "body":"never return this body"});
            content
                .as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            let key = Key::parse(key).unwrap();
            let revision = db
                .records()
                .put(&key, &json!({"content":content}).to_string(), None)
                .unwrap();
            if let Some(stamp) = archived_at {
                db.archive_at(&key, &revision, stamp).unwrap();
            }
            key
        };
        let first = put("note-old", json!({}), Some(at));
        put("note-recent", json!({}), Some(at + 1));
        put("note-active", json!({}), None);
        put("note-hidden", json!({}), Some(at));
        put("plan-retained", json!({}), Some(at));
        put("task-prerequisite", json!({}), Some(at));
        put(
            "task-dependent",
            json!({"plan":"retained","dependencies":["prerequisite"]}),
            Some(at + 1),
        );
        let visible = |label: &str| label != "note:hidden";
        let show = |now| {
            preview_at(&root, &root, None, now, || Ok(()), visible)
                .unwrap_or_else(|error| panic!("{}", error.message))
        };
        assert!(show(at + default_window() - 1).page.items.is_empty());
        let review = show(at + default_window());
        let page = review.page;
        assert_eq!(page.items.len(), 1);
        assert_eq!(page.items[0].resource, "note:old");
        let projection = serde_json::to_string(&page).unwrap();
        assert!(!projection.contains("never return"));
        let early = |slug, now| {
            evaluate(
                &db,
                &Selection::Early {
                    exact: Key::parse(slug).unwrap(),
                },
                now,
                default_days(),
                &visible,
            )
            .unwrap()
        };
        assert_eq!(early("note-old", at + default_window() - 1).items.len(), 1);
        assert!(early("note-old", at + default_window()).items.is_empty());
        assert!(early("note-recent", at).items.is_empty()); // future timestamp
        assert!(early("note-active", at).items.is_empty());
        assert!(early("task-prerequisite", at).items.is_empty());
        assert!(early("plan-retained", at).items.is_empty());
        let live = db.get_archived(&first).unwrap().unwrap();
        assert_eq!(live.revision.as_str(), page.items[0].revision);
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn revoked_purge_keeps_plan_and_baseline_then_commits_both() {
        use std::cell::Cell;
        let root = std::env::temp_dir().join(format!(
            "harmony-apply-purge-{}-{}",
            std::process::id(),
            OffsetDateTime::now_utc().unix_timestamp_nanos()
        ));
        fs::create_dir(&root).unwrap();
        let db = ProjectKnowledge::open(&root).unwrap();
        let plan = Key::parse("plan-finish").unwrap();
        let baseline = Key::parse("planbase-finish").unwrap();
        let revision = db
            .records()
            .put(
                &plan,
                r#"{"content":{"title":"Finish","body":"Plan"}}"#,
                None,
            )
            .unwrap();
        db.records()
            .put(
                &baseline,
                r#"{"content":{"title":"Finish","body":"Baseline"}}"#,
                None,
            )
            .unwrap();
        let now = OffsetDateTime::now_utc().unix_timestamp();
        db.archive_at(&plan, &revision, now - default_window() - 1)
            .unwrap();
        let review = preview(&root, &root, None, || Ok(()), |_| true)
            .unwrap_or_else(|error| panic!("{}", error.message));
        let calls = Cell::new(0);
        let verify = || {
            calls.set(calls.get() + 1);
            if calls.get() == 3 {
                Err(Error::new("revoked", "Operator approval revoked."))
            } else {
                Ok(())
            }
        };
        let refusal = apply_reviewed(&root, &root, &review, verify, |_| true);
        assert!(matches!(refusal, Err(error) if error.code == "revoked"));
        assert!(db.get_archived(&plan).unwrap().is_some());
        assert!(db.get_active(&baseline).unwrap().is_some());
        let receipt = apply_reviewed(&root, &root, &review, || Ok(()), |_| true)
            .unwrap_or_else(|error| panic!("{}", error.message));
        assert_eq!(receipt.purged, 1);
        assert!(receipt.compacted);
        assert!(db.get_archived(&plan).unwrap().is_none());
        assert!(db.get_active(&baseline).unwrap().is_none());
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn archived_group_keeps_internal_edges_but_rejects_any_external_dependent() {
        let root = std::env::temp_dir().join(format!(
            "harmony-group-purge-{}-{}",
            std::process::id(),
            OffsetDateTime::now_utc().unix_timestamp_nanos()
        ));
        fs::create_dir(&root).unwrap();
        let db = ProjectKnowledge::open(&root).unwrap();
        let now = OffsetDateTime::now_utc().unix_timestamp();
        let put = |key: &str, body: serde_json::Value, age| {
            let key = Key::parse(key).unwrap();
            let revision = db.records().put(&key, &body.to_string(), None).unwrap();
            if let Some(age) = age {
                db.archive_at(&key, &revision, now - age).unwrap();
            }
            key
        };
        let plan = put(
            "plan-test",
            json!({"content":{"title":"Plan","body":"Fixture"}}),
            Some(default_window()),
        );
        let a = put(
            "task-a",
            json!({"content":{"title":"A","body":"Fixture","plan":"test"}}),
            Some(default_window()),
        );
        let b = put(
            "task-b",
            json!({"content":{"title":"B","body":"Fixture","plan":"test","dependencies":["a"]}}),
            Some(default_window()),
        );
        let baseline = put(
            "planbase-test",
            json!({"content":{"title":"Plan","body":"Baseline"}}),
            None,
        );
        let external = put(
            "task-external",
            json!({"content":{"title":"External","body":"Fixture","dependencies":["a"]}}),
            Some(default_window()),
        );
        let group = || {
            preview_group(&root, &root, "plan:test", || Ok(()), |_| true)
                .unwrap_or_else(|error| panic!("{}", error.message))
        };
        assert!(group().page.items.is_empty());
        let row = db.get_archived(&external).unwrap().unwrap();
        db.records().remove(&external, &row.revision).unwrap();
        let review = group();
        assert_eq!(review.page.items.len(), 3);
        let denied = preview_group(
            &root,
            &root,
            "plan:test",
            || Ok(()),
            |label| label != "task:b",
        )
        .unwrap_or_else(|error| panic!("{}", error.message));
        assert!(denied.page.items.is_empty());
        let receipt = apply_reviewed(&root, &root, &review, || Ok(()), |_| true)
            .unwrap_or_else(|error| panic!("{}", error.message));
        assert_eq!(receipt.purged, 3);
        for key in [plan, a, b, baseline] {
            assert!(db.get_archived(&key).unwrap().is_none());
            assert!(db.get_active(&key).unwrap().is_none());
        }
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn sparse_pages_resume_without_exposing_a_hidden_record_id() {
        let root = std::env::temp_dir().join(format!(
            "harmony-purge-sparse-{}-{}",
            std::process::id(),
            OffsetDateTime::now_utc().unix_timestamp_nanos()
        ));
        fs::create_dir(&root).unwrap();
        let db = ProjectKnowledge::open(&root).unwrap();
        let now = 100 + default_window();
        db.records()
            .atomic(|| {
                for index in 0..=SCAN_PAGES * SCAN_PAGE {
                    let key = Key::parse(&format!("note-fixture-{index}"))?;
                    let revision = db.records().put(
                        &key,
                        r#"{"content":{"title":"Fixture","body":"Fixture"}}"#,
                        None,
                    )?;
                    db.archive_at(&key, &revision, 100)?;
                }
                Ok(())
            })
            .unwrap();
        let visible = |label: &str| label == "note:fixture-1024";
        let first = evaluate(
            &db,
            &Selection::Page { after: None },
            now,
            default_days(),
            &visible,
        )
        .unwrap();
        assert!(first.items.is_empty() && first.scan_limited);
        assert_eq!(first.next_after.as_deref(), Some("p1024"));
        let next = preview_at(
            &root,
            &root,
            first.next_after.as_deref(),
            now,
            || Ok(()),
            visible,
        )
        .unwrap_or_else(|error| panic!("{}", error.message));
        assert_eq!(next.page.items.len(), 1);
        assert_eq!(next.page.items[0].resource, "note:fixture-1024");
        assert!(next.page.next_after.is_none());
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }
}
