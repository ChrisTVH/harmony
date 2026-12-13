//! Inspect patch text without opening a workspace or checking file contents.

mod inspection;
mod operation;

pub use inspection::{
    MAX_OPERATIONS, SyntaxAction, SyntaxError, SyntaxOperation, SyntaxReport, inspect,
};
pub use operation::{CAPABILITY, check};
