//! Apply exact text patches only to an explicitly trusted Linux workspace.

mod operation;
mod report;

#[cfg(target_os = "linux")]
mod filesystem;
#[cfg(target_os = "linux")]
mod formatter;
#[cfg(target_os = "linux")]
pub(crate) mod plan;
#[cfg(target_os = "linux")]
pub(crate) mod text;

pub use operation::{CAPABILITY, PREVIEW, TrustedWorkspace, apply, preview};
pub use report::{Applied, Preview};

#[cfg(target_os = "linux")]
pub use operation::operator_snapshots;
