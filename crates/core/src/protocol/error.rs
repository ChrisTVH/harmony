//! Structured error shared by all wire adapters.
use serde::Serialize;

#[derive(Serialize)]
pub struct Error {
    pub code: &'static str,
    pub message: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<serde_json::Value>,
}

impl Error {
    pub const fn new(code: &'static str, message: &'static str) -> Self {
        Self {
            code,
            message,
            data: None,
        }
    }
}
