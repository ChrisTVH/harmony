//! Typed project notes for a verified, trusted caller. No CLI or Pi registration.
#![cfg(target_os = "linux")]

mod model;
mod service;

pub use model::{Access, Changes, Draft, Note, NoteId, Origin, Page, Summary, WriteReceipt};
pub use service::Notepad;
