//! Bounded search result projection; project authorization stays in dispatch.
use super::{dispatch::storage_error, model::Id};
use harmony_core::Error;
use harmony_storage::{ProjectKnowledge, SearchQuery};
use serde_json::{Value, json};

pub(super) fn find(db: &ProjectKnowledge, search: &SearchQuery) -> Result<Value, Error> {
    let hits = db.search(search).map_err(storage_error)?;
    let items = hits.into_iter().map(|hit| {
                let id = Id::from_key(&hit.key)?;
                Ok(json!({ "type": id.kind, "id": id.slug, "title": hit.title, "snippet": hit.snippet }))
            }).collect::<Result<Vec<_>, Error>>()?;
    Ok(json!({ "items": items }))
}
