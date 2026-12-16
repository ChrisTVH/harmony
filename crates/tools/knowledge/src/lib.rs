//! Operator-reviewed records. The launcher verifies the physical project.
#![cfg(target_os = "linux")]

pub mod cleanup;
mod dispatch;
mod export;
mod model;
pub mod restore;
mod search;

pub use dispatch::dispatch;

pub use search::search_scoped;
