mod bounded;
mod copy;
pub use bounded::{BoundedRead, read_bounded};
pub use copy::{BoundedCopy, copy_bounded};

#[cfg(target_os = "linux")]
pub use crate::linux::descriptor;
