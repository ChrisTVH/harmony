//! Structured operator-stated memory. No arbitrary text, transcript, or tool outputs enter storage.
#![cfg(target_os = "linux")]

mod broker;
mod catalog;
mod documents;

pub use broker::serve;
