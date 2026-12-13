//! Apply exact text patches only to an explicitly trusted Linux workspace.

mod operation;
mod report;

#[cfg(target_os = "linux")]
mod filesystem;
#[cfg(target_os = "linux")]
mod plan;
#[cfg(target_os = "linux")]
mod text;

pub use operation::{CAPABILITY, TrustedWorkspace, apply};
pub use report::Applied;
