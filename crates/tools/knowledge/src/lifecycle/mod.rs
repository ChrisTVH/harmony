//! Review and apply record transitions; candidate selection never mutates storage.

pub mod cleanup;
pub mod note_archive;
pub mod plan_archive;
pub mod purge_preview;
pub mod restore;
pub(crate) mod retention;
pub mod retirement;
