//! Operator-reviewed records. The launcher verifies the physical project.
#![cfg(target_os = "linux")]

pub mod cleanup;
mod dispatch;
mod export;
mod model;
pub mod note_archive;
pub mod plan_archive;
pub mod purge_preview;
pub mod restore;
mod search;
pub mod search_repair;

pub use dispatch::dispatch;

pub use search::search_scoped;
