//! Operator-reviewed records. The launcher verifies the physical project.
#![cfg(target_os = "linux")]

mod dispatch;
mod export;
mod model;
mod search;

pub use dispatch::dispatch;

pub use search::search_scoped;
