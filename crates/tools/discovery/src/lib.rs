//! Read-only workspace discovery. Each operation owns its transport adapter.
mod find;
mod grep;
#[cfg(target_os = "linux")]
mod linux;
mod list;
#[cfg(target_os = "linux")]
mod scope;
#[cfg(target_os = "linux")]
mod search;

pub use find::{FIND, FIND_CHECK_DELIVERY, find, find_check_delivery};
pub use grep::{GREP, GREP_CAPTURE, GREP_CHECK_DELIVERY, grep, grep_capture, grep_check_delivery};
pub use list::{
    LIST, LIST_APPROVE, LIST_CHECK_DELIVERY, LIST_PREPARE, ListReviews, list, list_check_delivery,
};

pub const SCOPE_ENV: &str = "HARMONY_DISCOVERY_SCOPE";

/// A neutral, scoped subprocess only exposes these read-only operations.
pub fn scoped_operation(operation: &str) -> bool {
    matches!(
        operation,
        "fs.find"
            | "fs.list"
            | "fs.grep_capture"
            | "fs.find_check_delivery"
            | "fs.list_check_delivery"
            | "fs.grep_check_delivery"
    )
}
