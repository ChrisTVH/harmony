//! Shared retention preferences and archive-capacity checks.
use crate::error::storage_error;
use harmony_core::Error;
use harmony_storage::{Error as StorageError, KnowledgeRetention, ProjectKnowledge};
use std::path::Path;

pub(crate) const DAY: i64 = 86_400;

pub(crate) fn allowed(home: &Path, verify: &impl Fn() -> Result<(), Error>) -> Result<(), Error> {
    retention(home, verify).map(|_| ())
}

pub(crate) fn retention(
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

pub(crate) fn archive_full() -> Error {
    Error::new(
        "knowledge_archive_full",
        "The project archive has no room for this operation. Restore an archive, explicitly purge an eligible archive, or raise the archive limit. Nothing was deleted.",
    )
}

pub(crate) fn fits_archive(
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

pub(crate) fn checked_archive_limit(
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
