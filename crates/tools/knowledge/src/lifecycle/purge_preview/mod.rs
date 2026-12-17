//! Reviewed purge of isolated archives past their recovery window.
mod apply;
mod selection;

use self::selection::evaluate;
use crate::{
    error::storage_error,
    lifecycle::retention::{DAY, retention},
    project::{Project, project_at, unchanged},
    records::model::{Kind, parse_resource},
};
pub use apply::apply_reviewed;
use harmony_core::Error;
use harmony_storage::{Error as StorageError, Key, ProjectKnowledge};
use serde::Serialize;
use std::path::Path;
use time::OffsetDateTime;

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

#[derive(Serialize)]
pub struct Receipt {
    purged: usize,
    compacted: bool,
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
    let exact = parse_resource(target)?.key()?;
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
    let plan = parse_resource(target)?;
    if plan.kind != Kind::Plan {
        return Err(crate::records::model::invalid());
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
                .ok_or_else(crate::records::model::invalid)?;
            if format!("p{position}") != value {
                return Err(crate::records::model::invalid());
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
            .map_err(|err| match err {
                StorageError::Limit if matches!(selection, Selection::Group { .. }) => Error::new(
                    "knowledge_group_limit",
                    "The plan exceeds the safe batch limit. Nothing was deleted.",
                ),
                other => storage_error(other),
            })?,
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

#[cfg(test)]
mod tests {
    use super::{
        selection::{SCAN_PAGE, SCAN_PAGES},
        *,
    };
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
    fn damaged_relations_stop_preview_and_writer_revalidation() {
        let root = std::env::temp_dir().join(format!(
            "harmony-purge-links-{}-{}",
            std::process::id(),
            OffsetDateTime::now_utc().unix_timestamp_nanos()
        ));
        fs::create_dir(&root).unwrap();
        let db = ProjectKnowledge::open(&root).unwrap();
        let plan = Key::parse("plan-test").unwrap();
        let revision = db
            .records()
            .put(
                &plan,
                r#"{"content":{"title":"Test","body":"Fixture"}}"#,
                None,
            )
            .unwrap();
        db.archive_at(&plan, &revision, 10).unwrap();
        let reviewed = preview(&root, &root, None, || Ok(()), |_| true)
            .ok()
            .unwrap();
        assert_eq!(reviewed.page.items.len(), 1);
        let task = Key::parse("task-test").unwrap();
        for invalid in [
            r#"{"content":{"plan":23}}"#,
            r#"{"content":{"dependencies":[null]}}"#,
            r#"{"content":{"plan":"a","plan":"b"}}"#,
            r#"{"content":{"dependencies":"task"}}"#,
        ] {
            let revision = db.records().put(&task, invalid, None).unwrap();
            assert!(preview(&root, &root, None, || Ok(()), |_| true).is_err());
            assert!(apply_reviewed(&root, &root, &reviewed, || Ok(()), |_| true).is_err());
            assert!(db.get_archived(&plan).unwrap().is_some());
            db.records().remove(&task, &revision).unwrap();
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
        let list = |after: Option<&str>| {
            crate::restore::list(
                &root,
                &root,
                after,
                || Ok(()),
                |resource| Ok(resource == "note:fixture-999"),
                |entry| format!("a{0}{0}", entry.revision.as_str()),
            )
        };
        let first = serde_json::to_value(list(None).ok().unwrap()).unwrap();
        assert_eq!(first["items"], json!([]));
        let cursor = first["next_after"].as_str().unwrap();
        assert!(!cursor.contains("fixture"));
        let next = serde_json::to_value(list(Some(cursor)).ok().unwrap()).unwrap();
        assert_eq!(next["items"][0]["resource"], "note:fixture-999");
        assert!(next["next_after"].is_null());
        assert_eq!(
            list(Some(&format!("a{}", "0".repeat(64))))
                .err()
                .unwrap()
                .code,
            "knowledge_stale"
        );
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }
}
