use harmony_core::knowledge::record_visible;
use std::path::Path;

use harmony_core::Error;
use harmony_storage::{Error as StorageError, Key, ProjectKnowledge, Revision};
use time::OffsetDateTime;

use crate::model::{
    Access, CAPACITY, Draft, Note, NoteId, Origin, Page, Stored, Summary, WARNING_AT, WriteReceipt,
    decode, denied, invalid, missing, storage_error,
};

const PAGE_LIMIT: usize = 32;

/// Construct only from a trusted host. The model cannot select the project,
/// actor or verifier. The verifier checks live project and operation authority.
pub struct Notepad<'a, V> {
    home: &'a Path,
    project: &'a Path,
    actor: Origin,
    verify: V,
    write_guards: &'a [(Key, Revision)],
}

impl<'a, V> Notepad<'a, V>
where
    V: for<'b> Fn(Access<'b>) -> Result<(), Error>,
{
    pub fn new(home: &'a Path, project: &'a Path, actor: Origin, verify: V) -> Self {
        Self {
            home,
            project,
            actor,
            verify,
            write_guards: &[],
        }
    }

    /// Add exact revisions supplied and authorized by the trusted host.
    pub fn with_write_guards(mut self, guards: &'a [(Key, Revision)]) -> Self {
        self.write_guards = guards;
        self
    }

    fn authorize(&self, access: Access<'_>) -> Result<(), Error> {
        if !harmony_storage::load_preferences(Some(self.home))
            .1
            .features
            .knowledge
        {
            return Err(Error::new(
                "knowledge_disabled",
                "Knowledge is disabled in Harmony preferences.",
            ));
        }
        if !self.actor.valid() {
            return Err(denied());
        }
        (self.verify)(access)
    }

    pub fn list(&self, after: Option<&NoteId>, limit: usize) -> Result<Page, Error> {
        if !(1..=PAGE_LIMIT).contains(&limit) {
            return Err(Error::new(
                "notepad_page",
                "A Notepad page must contain 1–32 notes.",
            ));
        }
        self.authorize(Access::List)?;
        let db = ProjectKnowledge::open_existing(self.project, true).map_err(storage_error)?;
        let Some(db) = db else {
            self.authorize(Access::List)?;
            return Ok(Page {
                items: Vec::new(),
                next_after: None,
            });
        };
        let after = after.map(NoteId::key).transpose()?;
        let family = family()?;
        let mut refusal = None;
        let page = db
            .records()
            .snapshot(|| {
                let rows = db.list_visible_family(&family, after.as_ref(), limit + 1, |key| {
                    let id = NoteId::from_key(key).map_err(|_| StorageError::InvalidDatabase)?;
                    let allowed = record_visible((self.verify)(Access::Read(&id)));
                    allowed.map_err(|error| {
                        refusal = Some(error);
                        StorageError::UnsafeLocation
                    })
                })?;
                let has_more = rows.len() > limit;
                let items = db.map_active_notes(&rows[..rows.len().min(limit)], |key, row| {
                    let id = NoteId::from_key(key).map_err(|_| StorageError::InvalidDatabase)?;
                    Ok(project_note(id, row)?.summary)
                })?;
                let next_after = if has_more {
                    items.last().map(|item| item.id.clone())
                } else {
                    None
                };
                Ok(Page { items, next_after })
            })
            .map_err(|error| refusal.unwrap_or_else(|| storage_error(error)))?;
        self.authorize(Access::List)?;
        for item in &page.items {
            (self.verify)(Access::Read(&item.id))?;
        }
        self.authorize(Access::List)?;
        Ok(page)
    }

    pub fn show(&self, id: &NoteId) -> Result<Note, Error> {
        self.authorize(Access::Read(id))?;
        let key = id.key()?;
        let db = ProjectKnowledge::open_existing(self.project, true)
            .map_err(storage_error)?
            .ok_or_else(missing)?;
        let note = load(&db, &key, id.clone()).map_err(storage_error)?;
        self.authorize(Access::Read(id))?;
        note.ok_or_else(missing)
    }

    pub fn create(&self, id: &NoteId, draft: Draft) -> Result<WriteReceipt, Error> {
        self.save(id, draft, None)
    }

    pub fn edit(
        &self,
        id: &NoteId,
        draft: Draft,
        expected: &Revision,
    ) -> Result<WriteReceipt, Error> {
        self.save(id, draft, Some(expected))
    }

    /// A partial edit requires both read and write permission. The final CAS
    /// protects the interval between reading the note and saving the edit.
    pub fn change(
        &self,
        id: &NoteId,
        changes: crate::Changes,
        expected: &Revision,
    ) -> Result<WriteReceipt, Error> {
        self.authorize(Access::Edit(id))?;
        let note = self.show(id)?;
        if &note.summary.revision != expected {
            return Err(storage_error(StorageError::Conflict));
        }
        self.edit(id, changes.apply(note)?, expected)
    }

    fn save(
        &self,
        id: &NoteId,
        draft: Draft,
        expected: Option<&Revision>,
    ) -> Result<WriteReceipt, Error> {
        let access = expected.map_or(Access::Create(id), |_| Access::Edit(id));
        self.authorize(access)?;
        draft.validate()?;
        let key = id.key()?;
        let family = family()?;
        let db = if expected.is_some() || !self.write_guards.is_empty() {
            ProjectKnowledge::open_existing(self.project, false)
                .map_err(storage_error)?
                .ok_or_else(|| {
                    storage_error(if self.write_guards.is_empty() {
                        StorageError::Conflict
                    } else {
                        StorageError::EvidenceStale
                    })
                })?
        } else {
            ProjectKnowledge::open(self.project).map_err(storage_error)?
        };
        let records = db.records();
        let mut refusal = None;
        let receipt = records.atomic(|| {
            let mut stop = |error| {
                refusal = Some(error);
                StorageError::UnsafeLocation
            };
            self.authorize(access).map_err(&mut stop)?;
            db.verify_active_revisions(self.write_guards)?;
            let origin = if let Some(expected) = expected {
                let live = load(&db, &key, id.clone())?.ok_or(StorageError::Conflict)?;
                if &live.summary.revision != expected {
                    return Err(StorageError::Conflict);
                }
                let origin = live.summary.origin.ok_or_else(|| stop(Error::new(
                    "notepad_legacy", "Draft-era notes without verified provenance cannot be edited through Notepad.",
                )))?;
                if !self.actor.may_edit(&origin) {
                    return Err(stop(denied()));
                }
                origin
            } else {
                if records.get(&key)?.is_some() {
                    return Err(StorageError::Conflict);
                }
                if db.active_count(&family)? >= CAPACITY {
                    return Err(StorageError::Limit);
                }
                self.actor.clone()
            };
            let value = serde_json::to_string(&Stored {
                content: draft,
                updated_utc: OffsetDateTime::now_utc().date().to_string(),
                origin,
            }).map_err(|_| StorageError::InvalidDatabase)?;
            self.authorize(access).map_err(&mut stop)?;
            let revision = records.put(&key, &value, expected)?;
            let active_notes = db.active_count(&family)?;
            Ok(WriteReceipt { revision, active_notes, near_capacity: active_notes >= WARNING_AT })
        }).map_err(|error| refusal.unwrap_or_else(|| storage_error(error)))?;
        self.authorize(access).map_err(|_| {
            Error::new(
                "notepad_outcome_unknown",
                "Authority changed after the write. Inspect the original note before retrying.",
            )
        })?;
        Ok(receipt)
    }
}

fn family() -> Result<Key, Error> {
    Key::parse("note-").map_err(|_| invalid())
}

fn load(db: &ProjectKnowledge, key: &Key, id: NoteId) -> harmony_storage::Result<Option<Note>> {
    db.get_active(key)?
        .map(|row| project_note(id, row))
        .transpose()
}

fn project_note(id: NoteId, row: harmony_storage::Record) -> harmony_storage::Result<Note> {
    let (Draft { title, body }, updated_utc, origin) = decode(&row.value)?;
    Ok(Note {
        summary: Summary {
            id,
            title,
            updated_utc,
            origin,
            revision: row.revision,
        },
        body,
    })
}
