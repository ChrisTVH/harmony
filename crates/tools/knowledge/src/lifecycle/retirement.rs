//! Explicit, reversible retirement of one note or task.
use crate::{
    error::storage_error,
    lifecycle::retention::{archive_full, checked_archive_limit, fits_archive, retention},
    project::{Project, project_at, unchanged},
    records::model::{Kind, invalid, parse_resource},
};
use harmony_core::Error;
use harmony_storage::{Error as StorageError, ProjectKnowledge, Revision};
use serde::{Deserialize, Serialize};
use std::path::Path;
use time::OffsetDateTime;

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    Obsolete,
    Duplicate,
    Superseded,
}

impl Reason {
    fn as_str(self) -> &'static str {
        match self {
            Self::Obsolete => "obsolete",
            Self::Duplicate => "duplicate",
            Self::Superseded => "superseded",
        }
    }
}

#[derive(Serialize)]
pub struct Details {
    pub resource: String,
    pub revision: String,
    pub title: String,
    pub reason: Reason,
    pub replacement: Option<String>,
    replacement_revision: Option<String>,
    linked_plan: Option<String>,
    max_archived_records: u16,
}

pub struct Preview {
    project: Project,
    pub details: Details,
}

fn readable_title(title: &str) -> Result<(), Error> {
    if title.trim().is_empty() || title.encode_utf16().count() > 160 {
        return Err(storage_error(StorageError::InvalidDatabase));
    }
    Ok(())
}

type Authorize<'a> = dyn Fn(&str, Option<&str>, Option<&str>) -> Result<(), Error> + 'a;

pub fn preview(
    home: &Path,
    root: &Path,
    resource: &str,
    reason: Reason,
    replacement: Option<&str>,
    verify: &impl Fn() -> Result<(), Error>,
    authorize: &Authorize<'_>,
) -> Result<Preview, Error> {
    let source = parse_resource(resource)?;
    if source.kind == Kind::Plan
        || replacement == Some(resource)
        || (matches!(reason, Reason::Duplicate | Reason::Superseded) && replacement.is_none())
    {
        return Err(invalid());
    }
    let next = replacement.map(parse_resource).transpose()?;
    if next.as_ref().is_some_and(|next| next.kind != source.kind) {
        return Err(invalid());
    }

    let limit = retention(home, verify)?.max_archived_records;
    authorize(resource, replacement, None)?;
    let project = project_at(root).map_err(storage_error)?;
    let missing = || Error::new("knowledge_missing", "No matching active Knowledge record.");
    let db = ProjectKnowledge::open_existing(root, true)
        .map_err(storage_error)?
        .ok_or_else(missing)?;
    let current = db
        .active_archive_header(&source.key()?)
        .map_err(storage_error)?
        .ok_or_else(missing)?;
    readable_title(&current.title)?;
    let linked_plan = current.linked_plan.map(|slug| format!("plan:{slug}"));
    authorize(resource, replacement, linked_plan.as_deref())?;
    let replacement_revision = match next {
        Some(next) => {
            let header = db
                .active_archive_header(&next.key()?)
                .map_err(storage_error)?
                .ok_or_else(missing)?;
            if header.linked_plan.map(|slug| format!("plan:{slug}")) != linked_plan {
                return Err(Error::new(
                    "knowledge_replacement_scope",
                    "A task replacement must be active in the same plan.",
                ));
            }
            Some(header.revision.as_str().into())
        }
        None => None,
    };
    checked_archive_limit(home, verify, limit)?;
    if !fits_archive(&db, limit, 1).map_err(storage_error)? {
        return Err(archive_full());
    }
    unchanged(root, &project).map_err(storage_error)?;
    Ok(Preview {
        project,
        details: Details {
            resource: resource.into(),
            revision: current.revision.as_str().into(),
            title: current.title,
            reason,
            replacement: replacement.map(str::to_owned),
            replacement_revision,
            linked_plan,
            max_archived_records: limit,
        },
    })
}

pub fn apply_reviewed(
    home: &Path,
    root: &Path,
    reviewed: &Preview,
    verify: &impl Fn() -> Result<(), Error>,
    authorize: &Authorize<'_>,
) -> Result<String, Error> {
    let d = &reviewed.details;
    let check = || {
        checked_archive_limit(home, verify, d.max_archived_records)?;
        authorize(
            &d.resource,
            d.replacement.as_deref(),
            d.linked_plan.as_deref(),
        )?;
        unchanged(root, &reviewed.project).map_err(storage_error)
    };
    check()?;
    let key = parse_resource(&d.resource)?.key()?;
    let expected = Revision::parse(&d.revision).map_err(storage_error)?;
    let mut guards = vec![(key.clone(), expected.clone())];
    if let (Some(next), Some(rev)) = (&d.replacement, &d.replacement_revision) {
        guards.push((
            parse_resource(next)?.key()?,
            Revision::parse(rev).map_err(storage_error)?,
        ));
    }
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
            db.verify_active_revisions(&guards).map_err(|error| {
                if matches!(error, StorageError::EvidenceStale) {
                    StorageError::Conflict
                } else {
                    error
                }
            })?;
            if !fits_archive(&db, d.max_archived_records, 1)? {
                quota_refused = true;
                return Err(StorageError::Limit);
            }
            let revision = db.retire_at(
                &key,
                &expected,
                OffsetDateTime::now_utc().unix_timestamp(),
                d.reason.as_str(),
                d.replacement.as_deref(),
            )?;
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

#[cfg(test)]
mod tests {
    use super::*;
    use harmony_storage::Key;
    use std::{cell::Cell, fs};

    #[test]
    fn replacement_change_and_revocation_leave_the_source_active() {
        let root = std::env::temp_dir().join(format!(
            "harmony-retirement-{}-{}",
            std::process::id(),
            OffsetDateTime::now_utc().unix_timestamp_nanos()
        ));
        fs::create_dir(&root).unwrap();
        let db = ProjectKnowledge::open(&root).unwrap();
        let source = Key::parse("note-old").unwrap();
        let next = Key::parse("note-next").unwrap();
        let original = r#"{"content":{"title":"Old","body":"Keep history"}}"#;
        let original_revision = db.records().put(&source, original, None).unwrap();
        let replacement = db
            .records()
            .put(
                &next,
                r#"{"content":{"title":"New","body":"Replacement"}}"#,
                None,
            )
            .unwrap();
        let verify = || Ok(());
        let authorize = |_: &str, _: Option<&str>, _: Option<&str>| Ok(());
        let review = || {
            preview(
                &root,
                &root,
                "note:old",
                Reason::Superseded,
                Some("note:next"),
                &verify,
                &authorize,
            )
            .unwrap_or_else(|error| panic!("{}", error.code))
        };

        let first = review();
        db.records()
            .put(
                &next,
                r#"{"content":{"title":"Changed","body":"Replacement"}}"#,
                Some(&replacement),
            )
            .unwrap();
        assert!(
            matches!(apply_reviewed(&root, &root, &first, &verify, &authorize),
            Err(error) if error.code == "knowledge_stale")
        );
        assert_eq!(
            db.get_active(&source).unwrap().unwrap().revision,
            original_revision
        );

        let second = review();
        let attempts = Cell::new(0);
        let revoke = |_: &str, _: Option<&str>, _: Option<&str>| {
            attempts.set(attempts.get() + 1);
            if attempts.get() == 3 {
                Err(Error::new("revoked", "Fixture revoked the permission."))
            } else {
                Ok(())
            }
        };
        assert!(
            matches!(apply_reviewed(&root, &root, &second, &verify, &revoke),
            Err(error) if error.code == "revoked")
        );
        assert_eq!(db.get_active(&source).unwrap().unwrap().value, original);
        assert!(db.get_archived(&source).unwrap().is_none());

        apply_reviewed(&root, &root, &second, &verify, &authorize)
            .unwrap_or_else(|error| panic!("{}", error.code));
        let archived = db.archived_details(&source).unwrap().unwrap();
        assert_eq!(archived.retirement_reason.as_deref(), Some("superseded"));
        assert_eq!(archived.replacement.as_deref(), Some("note:next"));
        let family = Key::parse("note-").unwrap();
        db.restore(&source, &archived.entry.revision, &family, 200)
            .unwrap();
        assert_eq!(db.get_active(&source).unwrap().unwrap().value, original);
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }
}
