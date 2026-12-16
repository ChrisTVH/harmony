//! Recheck the reviewed purge and apply it in one writer transaction.
use super::{Receipt, Review, check_window, evaluate};
use crate::{
    error::storage_error, lifecycle::retention::allowed, project::unchanged,
    records::model::parse_resource,
};
use harmony_core::Error;
use harmony_storage::{Error as StorageError, Key, ProjectKnowledge, Revision};
use std::path::Path;
use time::OffsetDateTime;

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
                let item =
                    parse_resource(&candidate.resource).map_err(|_| StorageError::InvalidKey)?;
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
