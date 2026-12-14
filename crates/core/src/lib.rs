use serde::{Deserialize, Serialize};

pub mod permissions;
pub mod workspace;

pub const PROTOCOL_VERSION: u32 = 1;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub id: String,
    pub version: u32,
    pub operation: String,
    pub params: Option<serde_json::Value>,
    #[serde(default)]
    pub require_policy: bool,
}

#[derive(Serialize)]
pub struct Capability {
    pub operation: &'static str,
    pub summary: &'static str,
    pub permissions: &'static [&'static str],
}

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

#[derive(Serialize)]
pub struct Response<T> {
    pub id: Option<String>,
    #[serde(flatten)]
    pub outcome: Outcome<T>,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum Outcome<T> {
    Ok { result: T },
    Error { error: Error },
}
