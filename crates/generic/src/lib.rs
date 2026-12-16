//! Reusable infrastructure, independent of tool policy and the wire protocol.

pub mod encoding;
pub mod io;
#[cfg(target_os = "linux")]
pub mod linux;
#[cfg(all(target_os = "linux", feature = "process"))]
pub mod process;
