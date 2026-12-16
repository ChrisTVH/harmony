//! Shared Knowledge domain errors and storage error mapping.
use harmony_core::Error;

pub(crate) fn unavailable() -> Error {
    Error::new(
        "knowledge_store",
        "Private Knowledge storage is unavailable.",
    )
}
pub(crate) fn storage_error(error: harmony_storage::Error) -> Error {
    match error {
        harmony_storage::Error::MissingFts5 => Error::new(
            "knowledge_fts5",
            "Knowledge needs SQLite with FTS5 and secure-delete support.",
        ),
        harmony_storage::Error::InvalidSearch => Error::new(
            "knowledge_search_invalid",
            "Search requires 1–16 words and at most 512 UTF-8 bytes.",
        ),
        harmony_storage::Error::Conflict => Error::new(
            "knowledge_stale",
            "The record changed. Review it again before writing.",
        ),
        _ => unavailable(),
    }
}
