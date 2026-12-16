//! Patch tools share a grammar while keeping inspection independent of writes.

mod grammar;

pub mod apply;
#[cfg(target_os = "linux")]
pub mod scratch;
pub mod syntax;

#[cfg(target_os = "linux")]
pub mod external;
