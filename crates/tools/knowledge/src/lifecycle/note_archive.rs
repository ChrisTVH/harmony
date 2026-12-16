//! Reversible archival of one operator-selected active note.
use crate::{
    error::storage_error,
    lifecycle::retention::{archive_full, checked_archive_limit, fits_archive, retention},
    project::{Project, project_at, unchanged},
    records::model::{Id, Kind, invalid, parse_resource},
};
use harmony_core::Error;
use harmony_storage::{Error as StorageError, ProjectKnowledge, Revision};
use serde::Serialize;
use std::path::Path;

#[derive(Serialize)]
pub struct Details {
    resource: String,
    revision: String,
    title: String,
    max_archived_records: u16,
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

fn note(resource: &str) -> Result<Id, Error> {
    let id = parse_resource(resource)?;
    if id.kind != Kind::Note {
        return Err(invalid());
    }
    Ok(id)
}

pub fn preview(
    home: &Path,
    root: &Path,
    resource: &str,
    verify: impl Fn() -> Result<(), Error>,
) -> Result<Preview, Error> {
    let note = note(resource)?;
    let limit = retention(home, &verify)?.max_archived_records;
    let project = project_at(root).map_err(storage_error)?;
    let missing = || Error::new("knowledge_missing", "No matching active Knowledge note.");
    let db = ProjectKnowledge::open_existing(root, true)
        .map_err(storage_error)?
        .ok_or_else(missing)?;
    let header = db
        .active_note_header(&note.key()?)
        .map_err(storage_error)?
        .ok_or_else(missing)?;
    if header.value.trim().is_empty() || header.value.encode_utf16().count() > 160 {
        return Err(storage_error(StorageError::InvalidDatabase));
    }
    checked_archive_limit(home, &verify, limit)?;
    if !fits_archive(&db, limit, 1).map_err(storage_error)? {
        return Err(archive_full());
    }
    unchanged(root, &project).map_err(storage_error)?;
    Ok(Preview {
        project,
        details: Details {
            resource: resource.into(),
            revision: header.revision.as_str().into(),
            title: header.value,
            max_archived_records: limit,
        },
    })
}

pub fn apply_reviewed(
    home: &Path,
    root: &Path,
    reviewed: &Preview,
    verify: impl Fn() -> Result<(), Error>,
) -> Result<String, Error> {
    let check = || {
        checked_archive_limit(home, &verify, reviewed.details.max_archived_records)?;
        unchanged(root, &reviewed.project).map_err(storage_error)
    };
    check()?;
    let key = note(&reviewed.details.resource)?.key()?;
    let expected = Revision::parse(&reviewed.details.revision).map_err(storage_error)?;
    let db = ProjectKnowledge::open_existing(root, false)
        .map_err(storage_error)?
        .ok_or_else(|| storage_error(StorageError::Conflict))?;
    let mut refusal = None;
    let mut quota_refused = false;
    let revision = db
        .records()
        .atomic(|| {
            let mut check = || {
                check().map_err(|error| {
                    refusal = Some(error);
                    StorageError::UnsafeLocation
                })
            };
            check()?;
            if !fits_archive(&db, reviewed.details.max_archived_records, 1)? {
                quota_refused = true;
                return Err(StorageError::Limit);
            }
            let revision = db.archive(&key, &expected)?;
            check()?;
            Ok(revision)
        })
        .map_err(|error| {
            if quota_refused {
                archive_full()
            } else {
                refusal.unwrap_or_else(|| storage_error(error))
            }
        })?;
    if check().is_err() {
        return Err(Error::new(
            "knowledge_outcome_unknown",
            "Inspect the original project's archives before retrying.",
        ));
    }
    Ok(revision.as_str().into())
}
