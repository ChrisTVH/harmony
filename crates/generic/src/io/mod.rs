mod bounded;
pub use bounded::{BoundedRead, read_bounded};

#[cfg(target_os = "linux")]
pub mod descriptor;
