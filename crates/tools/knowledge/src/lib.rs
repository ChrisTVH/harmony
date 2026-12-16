//! Operator-reviewed records. The launcher verifies the physical project.
#![cfg(target_os = "linux")]

mod error;
mod lifecycle;
mod project;
mod records;
mod retrieval;

// Keep the established call sites independent of the internal layout.
pub use lifecycle::{cleanup, note_archive, plan_archive, purge_preview, restore, retirement};
pub use records::dispatch::dispatch;
pub use retrieval::{search::search_scoped, search_repair};
