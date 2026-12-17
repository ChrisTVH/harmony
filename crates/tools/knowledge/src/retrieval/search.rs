//! Bounded search result projection; project authorization stays in dispatch.
use crate::{error::storage_error, records::model::Id};
use harmony_core::Error;
use harmony_storage::{Key, ProjectKnowledge, SearchHit, SearchQuery};
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::Path;

pub(crate) fn find(db: &ProjectKnowledge, search: &SearchQuery) -> Result<Value, Error> {
    project(db.search(search).map_err(storage_error)?)
}

fn project(hits: Vec<SearchHit>) -> Result<Value, Error> {
    let items = hits.into_iter().map(|hit| {
                let id = Id::from_key(&hit.key)?;
                Ok(json!({ "type": id.kind, "id": id.slug, "title": hit.title, "snippet": hit.snippet }))
            }).collect::<Result<Vec<_>, Error>>()?;
    Ok(json!({ "items": items }))
}

#[derive(Deserialize)]
struct TaskHeader {
    plan: Option<String>,
}

fn readable(
    db: &ProjectKnowledge,
    key: &Key,
    kind: &str,
    visible: &mut impl FnMut(&str, &str) -> Result<bool, Error>,
) -> Result<bool, Error> {
    let id = Id::from_key(key)?;
    let allowed = visible(kind, &id.slug)?;
    if kind != "task" {
        return Ok(allowed);
    }
    // Use Todo's rule inside the FTS snapshot, before ranking or clipping.
    let task = harmony_core::knowledge::visible_task(
        allowed,
        || {
            let header = db
                .active_handoff_header(key)
                .map_err(storage_error)?
                .ok_or_else(crate::error::unavailable)?;
            serde_json::from_str::<TaskHeader>(&header.value)
                .map_err(|_| crate::error::unavailable())
        },
        |task| task.plan.as_deref(),
        |slug| {
            crate::records::model::parse_resource(&format!("plan:{slug}"))?;
            visible("plan", slug)
        },
    )?;
    Ok(task.is_some())
}

/// Search only readable records; a denied key cannot consume a ranked result.
pub fn search_scoped(
    root: &Path,
    query: &str,
    mut visible: impl FnMut(&str, &str) -> Result<bool, Error>,
) -> Result<Value, Error> {
    let query = SearchQuery::parse(query).map_err(storage_error)?;
    let Some(db) = ProjectKnowledge::open_existing(root, true).map_err(storage_error)? else {
        return project(Vec::new());
    };
    let mut refusal = None;
    let output = db
        .records()
        .snapshot(|| {
            let mut keys = Vec::new();
            for (kind, capacity) in [("note", 200), ("task", 500), ("plan", 500)] {
                let family = Key::parse(&format!("{kind}-"))?;
                if db.active_count(&family)? > capacity {
                    return Err(harmony_storage::Error::InvalidDatabase);
                }
                let mut after = None;
                loop {
                    let rows = db.list_active_family(&family, after.as_ref(), 64)?;
                    let complete = rows.len() < 64;
                    after = rows.last().map(|row| row.key.clone());
                    for row in rows {
                        if readable(&db, &row.key, kind, &mut visible).map_err(|err| {
                            refusal = Some(err);
                            harmony_storage::Error::UnsafeLocation
                        })? {
                            keys.push(row.key);
                        }
                    }
                    if complete {
                        break;
                    }
                }
            }
            db.search_visible(&query, &keys)
        })
        .map_err(|error| refusal.unwrap_or_else(|| storage_error(error)))?;
    project(output)
}
