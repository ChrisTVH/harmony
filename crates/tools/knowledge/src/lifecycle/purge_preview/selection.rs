//! Read-only selection of eligible and visible archive candidates.
use super::{Candidate, Page, Selection};
use crate::records::model::{Id, Kind, format_resource};
use harmony_storage::{ArchivedEntry, Error as StorageError, Key, ProjectKnowledge};
use time::OffsetDateTime;

const PAGE: usize = 16;
pub(super) const SCAN_PAGE: usize = 64;
pub(super) const SCAN_PAGES: usize = 16;

fn candidate(
    db: &ProjectKnowledge,
    entry: ArchivedEntry,
    visible: &impl Fn(&str) -> bool,
    isolated: bool,
) -> harmony_storage::Result<Option<Candidate>> {
    let Some(label) = format_resource(&entry.key) else {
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

pub(super) fn evaluate(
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
