//! Bounded search result projection; project authorization stays in dispatch.
use crate::{error::storage_error, records::model::Id};
use harmony_core::Error;
use harmony_storage::{Key, ProjectKnowledge, SearchHit, SearchQuery};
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
                        let id = Id::from_key(&row.key).map_err(|err| {
                            refusal = Some(err);
                            harmony_storage::Error::InvalidKey
                        })?;
                        if visible(kind, &id.slug).map_err(|err| {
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
