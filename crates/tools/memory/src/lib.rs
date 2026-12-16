//! Structured operator-stated memory. No arbitrary text, transcript, or tool outputs enter storage.
#![cfg(target_os = "linux")]

mod broker;
mod catalog;
mod documents;
mod provenance;

pub use broker::{serve, serve_project};
