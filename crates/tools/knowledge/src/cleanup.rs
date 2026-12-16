//! Reversible retention preview and transaction for a verified project.
//! No background execution, automatic purge, or agent-facing approval.
use crate::{
    dispatch::storage_error,
    model::{Id, Kind},
};
use harmony_core::{Error, knowledge::ProjectActor};
use harmony_storage::{Error as StorageError, Key, KnowledgeRetention, ProjectKnowledge, Revision};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};
use time::OffsetDateTime;

pub(super) const DAY: i64 = 86_400;

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct ArchiveTiming {
    pub max_archived_records: u16,
    pub task_archive_after_days: u16,
    pub draft_archive_after_days: u16,
}

impl From<KnowledgeRetention> for ArchiveTiming {
    fn from(value: KnowledgeRetention) -> Self {
        Self {
            max_archived_records: value.max_archived_records,
            task_archive_after_days: value.task_archive_after_days,
            draft_archive_after_days: value.draft_archive_after_days,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    TerminalTask,
    InactiveDraft,
}

#[derive(Debug, Eq, PartialEq, Serialize)]
pub struct Candidate {
    kind: &'static str,
    id: String,
    revision: String,
    reason: Reason,
}

impl Candidate {
    pub fn resource(&self) -> String {
        format!("{}:{}", self.kind, self.id)
    }
}

#[derive(Debug, Default, Eq, PartialEq, Serialize)]
pub struct ArchiveChanges {
    archives: Vec<Candidate>,
    #[serde(skip_serializing_if = "Option::is_none")]
    note_capacity_warning: Option<usize>,
}

impl ArchiveChanges {
    pub fn archives(&self) -> &[Candidate] {
        &self.archives
    }
    pub fn note_capacity_warning(&self) -> Option<usize> {
        self.note_capacity_warning
    }
}

#[derive(Debug, Eq, PartialEq)]
pub(super) struct Project {
    root: PathBuf,
    device: u64,
    inode: u64,
}

#[derive(Debug)]
pub struct Preview {
    project: Project,
    changes: ArchiveChanges,
    timing: ArchiveTiming,
    fits: bool,
}

impl Preview {
    pub fn timing(&self) -> &ArchiveTiming {
        &self.timing
    }

    /// Call only after the candidate resources have been authorized.
    pub fn ensure_capacity(&self) -> Result<(), Error> {
        if self.fits {
            Ok(())
        } else {
            Err(archive_full())
        }
    }

    pub fn changes(&self) -> &ArchiveChanges {
        &self.changes
    }
}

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

pub(super) fn project_at(root: &Path) -> harmony_storage::Result<Project> {
    if !root.is_absolute() || root.canonicalize()? != root {
        return Err(StorageError::UnsafeLocation);
    }
    let meta = fs::symlink_metadata(root)?;
    if !meta.is_dir() {
        return Err(StorageError::UnsafeLocation);
    }
    Ok(Project {
        root: root.to_owned(),
        device: meta.dev(),
        inode: meta.ino(),
    })
}

pub(super) fn allowed(home: &Path, verify: &impl Fn() -> Result<(), Error>) -> Result<(), Error> {
    retention(home, verify).map(|_| ())
}

pub(super) fn retention(
    home: &Path,
    verify: &impl Fn() -> Result<(), Error>,
) -> Result<KnowledgeRetention, Error> {
    verify()?;
    let (_, settings) = harmony_storage::load_preferences(Some(home));
    if !settings.features.knowledge {
        return Err(Error::new(
            "knowledge_disabled",
            "Knowledge is disabled in Harmony preferences.",
        ));
    }
    Ok(settings.knowledge_retention)
}

pub(super) fn archive_full() -> Error {
    Error::new(
        "knowledge_archive_full",
        "The project archive has no room for this operation. Restore an archive, explicitly purge an eligible archive, or raise the archive limit. Nothing was deleted.",
    )
}

pub(super) fn fits_archive(
    db: &ProjectKnowledge,
    limit: u16,
    incoming: usize,
) -> harmony_storage::Result<bool> {
    if incoming == 0 {
        return Ok(true);
    }
    Ok(db
        .archived_record_count()?
        .checked_add(incoming)
        .is_some_and(|total| total <= usize::from(limit)))
}

pub(super) fn checked_archive_limit(
    home: &Path,
    verify: &impl Fn() -> Result<(), Error>,
    expected: u16,
) -> Result<(), Error> {
    if retention(home, verify)?.max_archived_records == expected {
        Ok(())
    } else {
        Err(storage_error(StorageError::Conflict))
    }
}

fn archive_timing(
    home: &Path,
    verify: &impl Fn() -> Result<(), Error>,
) -> Result<ArchiveTiming, Error> {
    retention(home, verify).map(ArchiveTiming::from)
}

fn checked_timing(
    home: &Path,
    verify: &impl Fn() -> Result<(), Error>,
    expected: &ArchiveTiming,
) -> Result<(), Error> {
    if &archive_timing(home, verify)? == expected {
        Ok(())
    } else {
        Err(storage_error(StorageError::Conflict))
    }
}

fn due(since: i64, grace: i64, now: i64) -> bool {
    since >= 0
        && now
            .checked_sub(since)
            .is_some_and(|elapsed| elapsed >= grace)
}

fn evaluate(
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

/// Read-only; a nonexistent store is an empty project, not an implicit create.
pub fn preview(
    home: &Path,
    root: &Path,
    verify: impl Fn() -> Result<(), Error>,
) -> Result<Preview, Error> {
    preview_at(
        home,
        root,
        OffsetDateTime::now_utc().unix_timestamp(),
        verify,
    )
}

fn preview_at(
    home: &Path,
    root: &Path,
    now: i64,
    verify: impl Fn() -> Result<(), Error>,
) -> Result<Preview, Error> {
    let timing = archive_timing(home, &verify)?;
    let project = project_at(root).map_err(storage_error)?;
    let (changes, fits) = match ProjectKnowledge::open_existing(root, true)
        .map_err(storage_error)?
    {
        Some(db) => db
            .records()
            .snapshot(|| {
                let changes = evaluate(&db, now, &timing)?;
                let fits = fits_archive(&db, timing.max_archived_records, changes.archives.len())?;
                Ok((changes, fits))
            })
            .map_err(storage_error)?,
        None => (ArchiveChanges::default(), true),
    };
    checked_timing(home, &verify, &timing)?;
    if project_at(root).map_err(storage_error)? != project {
        return Err(storage_error(StorageError::Conflict));
    }
    Ok(Preview {
        project,
        changes,
        timing,
        fits,
    })
}

/// The trusted operator caller supplies the exact preview after consent.
/// Recompute the whole set under the writer lock; never apply a stale subset.
pub fn apply_reviewed(
    home: &Path,
    root: &Path,
    reviewed: &Preview,
    verify: impl Fn() -> Result<(), Error>,
) -> Result<usize, Error> {
    apply_at(
        home,
        root,
        reviewed,
        OffsetDateTime::now_utc().unix_timestamp(),
        true,
        verify,
    )
}

/// The host must explicitly authorize automatic archival. Defer search
/// optimization to manual cleanup rather than adding that work to startup.
pub fn apply_at_startup(
    home: &Path,
    root: &Path,
    preview: &Preview,
    verify: impl Fn() -> Result<(), Error>,
) -> Result<usize, Error> {
    apply_at(
        home,
        root,
        preview,
        OffsetDateTime::now_utc().unix_timestamp(),
        false,
        verify,
    )
}

fn apply_at(
    home: &Path,
    root: &Path,
    reviewed: &Preview,
    now: i64,
    optimize: bool,
    verify: impl Fn() -> Result<(), Error>,
) -> Result<usize, Error> {
    checked_timing(home, &verify, &reviewed.timing)?;
    let same_project = || -> harmony_storage::Result<()> {
        if project_at(root)? == reviewed.project {
            Ok(())
        } else {
            Err(StorageError::Conflict)
        }
    };
    same_project().map_err(storage_error)?;
    let Some(db) = ProjectKnowledge::open_existing(root, reviewed.changes.archives.is_empty())
        .map_err(storage_error)?
    else {
        return if reviewed.changes.archives.is_empty() {
            Ok(0)
        } else {
            Err(storage_error(StorageError::Conflict))
        };
    };
    let records = db.records();
    let mut refusal = None;
    let mut verify_locked = || {
        checked_timing(home, &verify, &reviewed.timing).map_err(|error| {
            refusal = Some(error);
            StorageError::UnsafeLocation
        })
    };
    let mut quota_refused = false;
    let operation = || {
        verify_locked()?;
        same_project()?;
        if evaluate(&db, now, &reviewed.timing)?.archives != reviewed.changes.archives {
            return Err(StorageError::Conflict);
        }
        if !fits_archive(
            &db,
            reviewed.timing.max_archived_records,
            reviewed.changes.archives.len(),
        )? {
            quota_refused = true;
            return Err(StorageError::Limit);
        }
        for candidate in &reviewed.changes.archives {
            let key = Key::parse(&format!("{}-{}", candidate.kind, candidate.id))?;
            db.archive_at(&key, &Revision::parse(&candidate.revision)?, now)?;
        }
        if optimize && !reviewed.changes.archives.is_empty() {
            db.optimize_search()?;
        }
        verify_locked()?;
        same_project()?;
        Ok(reviewed.changes.archives.len())
    };
    let applied = if reviewed.changes.archives.is_empty() {
        records.snapshot(operation)
    } else {
        records.atomic(operation)
    }
    .map_err(|error| {
        if quota_refused {
            archive_full()
        } else {
            refusal.unwrap_or_else(|| storage_error(error))
        }
    })?;
    if applied > 0 && (allowed(home, &verify).is_err() || same_project().is_err()) {
        return Err(Error::new(
            "knowledge_outcome_unknown",
            "Reopen the original project and inspect archived records before retrying.",
        ));
    }
    Ok(applied)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "harmony-cleanup-{}-{}",
            std::process::id(),
            OffsetDateTime::now_utc().unix_timestamp_nanos()
        ));
        fs::create_dir(&dir).unwrap();
        dir
    }

    fn task(state: &str, since: Option<i64>, plan: Option<&str>) -> String {
        json!({
            "origin": {"type":"primary","id":"owner"},
            "content": {"title":"Release check","body":"releaseproof","state":state,"plan":plan},
            "terminal_since_unix": since
        })
        .to_string()
    }

    fn plan(changed: i64, approved: Option<&str>) -> String {
        json!({
            "content":{"title":"Draft","body":"releaseproof"},
            "native":{"origin":{"type":"primary","id":"owner"},"changed_unix":changed,
                "approved_revision":approved,"pending_review":true}
        })
        .to_string()
    }

    #[test]
    fn state_and_exact_revision_control_the_whole_archive_batch() {
        let root = temp();
        let home = root.join("home");
        fs::create_dir(&home).unwrap();
        let now = 50 * DAY;
        let defaults = KnowledgeRetention::default();
        let task_grace = i64::from(defaults.task_archive_after_days) * DAY;
        let draft_grace = i64::from(defaults.draft_archive_after_days) * DAY;
        assert_eq!(
            preview_at(&home, &root, now, || Ok(()))
                .unwrap_or_else(|error| panic!("{}", error.message))
                .changes
                .archives
                .len(),
            0
        );
        assert!(!root.join(".harmony").exists());
        let db = ProjectKnowledge::open(&root).unwrap();
        let records = db.records();
        let seed = |key, data: String| records.put(&Key::parse(key).unwrap(), &data, None).unwrap();
        let original = seed(
            "task-reopen",
            task("completed", Some(now - task_grace), None),
        );
        seed("task-due", task("cancelled", Some(now - task_grace), None));
        seed(
            "task-new",
            task("completed", Some(now - task_grace + 1), None),
        );
        seed("task-linked", task("pending", None, Some("linked")));
        seed("plan-due", plan(now - draft_grace, None));
        seed("plan-new", plan(now - draft_grace + 1, None));
        seed(
            "plan-active",
            plan(now - draft_grace, Some("aaaabbbbccccddddaaaabbbbccccdddd")),
        );
        seed("plan-linked", plan(now - draft_grace, None));
        seed("note-old", json!({"content":{"title":"Old note","body":"releaseproof"},"updated_utc":"2000-01-01"}).to_string());

        let reviewed = preview_at(&home, &root, now, || Ok(()))
            .unwrap_or_else(|error| panic!("{}", error.message));
        assert_eq!(
            reviewed
                .changes
                .archives
                .iter()
                .map(Candidate::resource)
                .collect::<Vec<_>>(),
            ["task:due", "task:reopen", "plan:due"]
        );
        assert!(db.archived_page(None, 64).unwrap().is_empty());
        records
            .put(
                &Key::parse("task-reopen").unwrap(),
                &task("pending", None, None),
                Some(&original),
            )
            .unwrap();
        let err = apply_at(&home, &root, &reviewed, now, true, || Ok(())).unwrap_err();
        assert_eq!(err.code, "knowledge_stale");
        assert!(db.archived_page(None, 64).unwrap().is_empty());

        let reviewed = preview_at(&home, &root, now, || Ok(()))
            .unwrap_or_else(|error| panic!("{}", error.message));
        assert_eq!(
            apply_at(&home, &root, &reviewed, now, true, || Ok(()))
                .unwrap_or_else(|error| panic!("{}", error.message)),
            2
        );
        let archived = db.archived_page(None, 64).unwrap();
        assert_eq!(archived.len(), 2);
        assert!(
            archived.iter().all(|row| row.archived_at_unix == Some(now)
                && db.get_active(&row.key).unwrap().is_none())
        );
        let query = harmony_storage::SearchQuery::parse("releaseproof").unwrap();
        assert!(
            db.search(&query)
                .unwrap()
                .iter()
                .all(|hit| !archived.iter().any(|entry| hit.key == entry.key))
        );
        let task = archived
            .iter()
            .find(|row| row.key.as_str() == "task-due")
            .unwrap();
        assert!(matches!(
            db.restore(&task.key, &task.revision, &Key::parse("task-").unwrap(), 3),
            Err(StorageError::Limit)
        ));
        db.restore(
            &task.key,
            &task.revision,
            &Key::parse("task-").unwrap(),
            500,
        )
        .unwrap();
        assert!(db.get_active(&task.key).unwrap().is_some());
        assert!(db.get_archived(&task.key).unwrap().is_none());
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reviewed_batch_cannot_overfill_the_archive_after_another_writer_uses_a_slot() {
        let root = temp();
        let config = root.join(".pi/harmony");
        fs::create_dir_all(&config).unwrap();
        fs::write(
            config.join("preferences.toml"),
            "version = 1\n[knowledge_retention]\nmax_archived_records = 2\n",
        )
        .unwrap();
        let now = 50 * DAY;
        let db = ProjectKnowledge::open(&root).unwrap();
        let key = |value| Key::parse(value).unwrap();
        for slug in ["task-first", "task-second"] {
            db.records()
                .put(&key(slug), &task("completed", Some(1), None), None)
                .unwrap();
        }
        let review = preview_at(&root, &root, now, || Ok(()))
            .unwrap_or_else(|err| panic!("{}", err.message));
        assert!(review.ensure_capacity().is_ok());
        let note = key("note-old");
        let revision = db
            .records()
            .put(
                &note,
                r#"{"content":{"title":"Old","body":"Archived note"}}"#,
                None,
            )
            .unwrap();
        let archived = db.archive_at(&note, &revision, 1).unwrap();
        let error = apply_at(&root, &root, &review, now, true, || Ok(())).unwrap_err();
        assert_eq!(error.code, "knowledge_archive_full");
        assert_eq!(db.archived_record_count().unwrap(), 1);
        for slug in ["task-first", "task-second"] {
            assert!(db.get_active(&key(slug)).unwrap().is_some());
        }
        let blocked = preview_at(&root, &root, now, || Ok(()))
            .unwrap_or_else(|err| panic!("{}", err.message));
        assert_eq!(
            blocked.ensure_capacity().unwrap_err().code,
            "knowledge_archive_full"
        );
        db.restore(&note, &archived, &key("note-"), 200).unwrap();
        assert_eq!(
            apply_at(&root, &root, &review, now, true, || Ok(()))
                .unwrap_or_else(|err| panic!("{}", err.message)),
            2
        );
        assert_eq!(db.archived_record_count().unwrap(), 2);
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn configured_archive_thresholds_and_changed_policy_require_a_fresh_review() {
        let root = temp();
        let config = root.join(".pi/harmony");
        fs::create_dir_all(&config).unwrap();
        let file = config.join("preferences.toml");
        let configure = |task_days, draft_days| {
            fs::write(&file, format!(
                "version = 1\n[knowledge_retention]\ntask_archive_after_days = {task_days}\ndraft_archive_after_days = {draft_days}\n",
            )).unwrap();
        };
        configure(2, 5);
        let now = 50 * DAY;
        let db = ProjectKnowledge::open(&root).unwrap();
        for (key, content) in [
            ("task-due", task("completed", Some(now - 2 * DAY), None)),
            ("task-new", task("cancelled", Some(now - 2 * DAY + 1), None)),
            ("plan-due", plan(now - 5 * DAY, None)),
            ("plan-new", plan(now - 5 * DAY + 1, None)),
        ] {
            db.records()
                .put(&Key::parse(key).unwrap(), &content, None)
                .unwrap();
        }

        let reviewed = preview_at(&root, &root, now, || Ok(()))
            .unwrap_or_else(|error| panic!("{}", error.message));
        assert_eq!(
            reviewed
                .changes
                .archives
                .iter()
                .map(Candidate::resource)
                .collect::<Vec<_>>(),
            ["task:due", "plan:due"]
        );
        configure(3, 5);
        assert_eq!(
            apply_at(&root, &root, &reviewed, now, true, || Ok(()))
                .unwrap_err()
                .code,
            "knowledge_stale"
        );
        assert!(db.archived_page(None, 64).unwrap().is_empty());

        let latest = preview_at(&root, &root, now, || Ok(()))
            .unwrap_or_else(|error| panic!("{}", error.message));
        assert_eq!(
            apply_at(&root, &root, &latest, now, false, || Ok(()))
                .unwrap_or_else(|error| panic!("{}", error.message)),
            1
        );
        assert!(
            db.get_archived(&Key::parse("plan-due").unwrap())
                .unwrap()
                .is_some()
        );
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn review_cannot_cross_a_project_boundary() {
        let first = temp();
        let second = temp();
        let reviewed = preview_at(&first, &first, DAY, || Ok(()))
            .unwrap_or_else(|error| panic!("{}", error.message));
        assert_eq!(
            apply_at(&first, &second, &reviewed, DAY, true, || Ok(()))
                .unwrap_err()
                .code,
            "knowledge_stale"
        );
        assert!(!second.join(".harmony").exists());
        fs::remove_dir_all(first).unwrap();
        fs::remove_dir_all(second).unwrap();
    }
}
