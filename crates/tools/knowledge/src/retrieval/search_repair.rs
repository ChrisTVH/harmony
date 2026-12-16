//! Operator-only repair of the active Knowledge full-text index.
use crate::{
    error::storage_error,
    lifecycle::retention::allowed,
    project::{Project, project_at, unchanged},
};
use harmony_core::Error;
use harmony_storage::{Error as StorageError, ProjectKnowledge};
use std::path::Path;

pub struct Review {
    project: Project,
    database: (u64, u64),
}

fn missing() -> Error {
    Error::new(
        "knowledge_missing",
        "No Knowledge database exists in the verified project.",
    )
}

fn current(root: &Path, review: &Review) -> Result<(), Error> {
    unchanged(root, &review.project).map_err(storage_error)?;
    if ProjectKnowledge::existing_identity(root).map_err(storage_error)? != Some(review.database) {
        return Err(storage_error(StorageError::Conflict));
    }
    Ok(())
}

pub fn prepare(
    home: &Path,
    root: &Path,
    verify: impl Fn() -> Result<(), Error>,
) -> Result<Review, Error> {
    allowed(home, &verify)?;
    let review = Review {
        project: project_at(root).map_err(storage_error)?,
        database: ProjectKnowledge::existing_identity(root)
            .map_err(storage_error)?
            .ok_or_else(missing)?,
    };
    // Validate the existing schema without taking a writer lock or migrating it.
    ProjectKnowledge::open_existing(root, true)
        .map_err(storage_error)?
        .ok_or_else(missing)?;
    allowed(home, &verify)?;
    current(root, &review)?;
    Ok(review)
}

pub fn rebuild(
    home: &Path,
    root: &Path,
    review: &Review,
    verify: impl Fn() -> Result<(), Error>,
) -> Result<(), Error> {
    let check = || {
        allowed(home, &verify)?;
        current(root, review)
    };
    check()?;
    let db = ProjectKnowledge::open_existing(root, false)
        .map_err(storage_error)?
        .ok_or_else(|| storage_error(StorageError::Conflict))?;
    let mut refusal = None;
    db.rebuild_search_verified(|| {
        check().map_err(|error| {
            refusal = Some(error);
            StorageError::UnsafeLocation
        })
    })
    .map_err(|error| refusal.unwrap_or_else(|| storage_error(error)))?;
    if check().is_err() {
        return Err(Error::new(
            "knowledge_outcome_unknown",
            "Check search in the original project before retrying repair.",
        ));
    }
    Ok(())
}
